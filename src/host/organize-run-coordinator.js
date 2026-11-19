import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { CONFIRM_TOKEN_LIMIT } from '../core/organize-limits.js'
import { ORGANIZE_PLAN_TTL_MS } from './constants.js'

const ADMISSION_TTL_MS = 15 * 60 * 1000
const MAX_RECORDS = 128
const STAGES = ['accepted', 'preflight', 'scan', 'summary', 'quick', 'cluster', 'validate', 'preview']
const COUNTS = ['eligibleTotal', 'candidates', 'empty', 'unverified', 'excluded', 'groups', 'running']
const COMPLETENESS = new Set(['reported', 'partial', 'unreported'])
const ERROR_CODES = new Set([
  'organize-disabled', 'organize-stale', 'organize-unavailable', 'organize-invalid',
  'organize-too-large', 'organize-llm-failed',
])
// Stable reasons from the organizer's LLM, capability and worker checks.
const ERROR_REASONS = new Set([
  'aborted', 'auth', 'credential', 'empty', 'error', 'format', 'invalid-effort', 'model-unavailable',
  'no-agent', 'no-cache', 'no-llm', 'no-model', 'no-model-catalog', 'no-projections', 'no-provider',
  'no-query', 'no-registry', 'partial', 'profile-unavailable', 'quota', 'sign-in', 'timeBuckets',
  'timeout', 'too-large', 'truncated', 'model-budget-unavailable', 'model-budget-exceeded',
])

const fail = (status, code) => Object.assign(new Error(code), { status, code })
const stale = () => fail(409, 'organize-stale')
const conflict = () => fail(409, 'organize-run-conflict')
const expiredAdmission = () => fail(409, 'organize-admission-expired')
const notFound = () => fail(404, 'organize-run-not-found')
const disposed = () => fail(409, 'organize-run-disposed')
const notReady = () => fail(409, 'organize-run-not-ready')
const io = () => fail(500, 'organize-run-io')
const isCount = (value) => Number.isSafeInteger(value) && value >= 0
const maxCount = (next, previous) => isCount(next) ? Math.max(next, previous ?? 0) : previous
const initialProgress = (counts = {}) => ({ total: null, processed: 0, succeeded: 0, skipped: 0, retrying: 0, counts })
const errorFor = (error, stage) => ({
  code: ERROR_CODES.has(error?.code) ? error.code : 'organize-run-failed',
  ...(ERROR_REASONS.has(error?.reason) ? { reason: error.reason } : {}),
  stage,
})

// schedule must defer the callback and return a function cancelling that turn.
const defer = (callback, delay) => {
  const timer = setTimeout(callback, delay)
  timer.unref?.()
  return () => clearTimeout(timer)
}

const progressFor = (next, previous) => ({
  total: maxCount(next?.total, previous.total),
  processed: maxCount(next?.processed, previous.processed),
  succeeded: maxCount(next?.succeeded, previous.succeeded),
  skipped: maxCount(next?.skipped, previous.skipped),
  retrying: isCount(next?.retrying) ? next.retrying : previous.retrying,
  counts: {
    ...previous.counts,
    ...Object.fromEntries(COUNTS.filter((key) => isCount(next?.counts?.[key])).map((key) => [key, next.counts[key]])),
  },
})

const usageFor = (next, previous) => {
  if (!isCount(next?.calls) || !COMPLETENESS.has(next.completeness) || next.calls < (previous?.calls ?? 0)) return previous
  return {
    calls: next.calls,
    inputTokens: maxCount(next.inputTokens, previous?.inputTokens ?? null),
    outputTokens: maxCount(next.outputTokens, previous?.outputTokens ?? null),
    totalTokens: maxCount(next.totalTokens, previous?.totalTokens ?? null),
    completeness: next.completeness,
  }
}

const markerFor = ({ runId, profileId, hostEpoch, state, updatedAt }) => ({ runId, profileId, hostEpoch, state, updatedAt })
const snapshotFor = (runId, profileId, hostEpoch, state, seq, updatedAt) => ({
  runId, profileId, hostEpoch, seq, state, stage: 'accepted', updatedAt,
  progress: initialProgress(), usage: null, error: null, expiresAt: null,
})

/**
 * Own one local run slot, including ready previews. Recovery is an already
 * opened handle, never reacquired here. Worker progress/usage is cumulative;
 * validateBaseline({ profileId, docRevision }) throws (or returns false) if stale.
 * Host methods return plain status/result data; coded errors carry HTTP status
 * for the routing layer. issue is synchronous; all other operations are async.
 */
export const createOrganizeRunCoordinator = ({
  hostEpoch, recovery, now = Date.now, schedule = defer, log = () => {}, validateBaseline,
  captureBaseline = () => () => {}, activatePlan, execute,
}) => {
  const records = new Map()
  let slot = null
  let interrupted = null
  let pending = Promise.resolve()
  let loadError
  let writeError
  let closing = false
  let disposal

  const emit = (event, snapshot, details = {}) => {
    const { runId, profileId, seq, state, stage } = snapshot ?? {}
    try {
      log({ event, runId, profileId, hostEpoch, seq, state, stage, ...details })
    } catch {
      // A diagnostic failure cannot affect the lifecycle or settlement.
    }
  }

  const hydrated = Promise.resolve().then(() => recovery.load()).then((marker) => {
    if (marker?.state !== 'interrupted') return
    interrupted = snapshotFor(marker.runId, marker.profileId, hostEpoch, 'interrupted', 0, marker.updatedAt)
    records.delete(marker.runId)
  }).catch(() => {
    loadError = io()
    emit('io', null, { operation: 'load', code: loadError.code })
  })

  const awaitRecovery = async () => {
    await hydrated
    if (loadError) throw loadError
  }

  const serialize = (operation) => {
    const result = pending.then(operation)
    pending = result.catch(() => undefined)
    return result
  }

  const persist = async (snapshot) => {
    try {
      await recovery.write(markerFor(snapshot))
      return true
    } catch {
      // A write can fail after a rename. Do not overwrite an uncertain marker
      // or trust another admission until this generation is disposed.
      writeError = io()
      emit('io', snapshot, { operation: 'write', code: writeError.code })
      return false
    }
  }

  const update = (run, patch, event = 'state') => {
    const previous = run.snapshot
    if (Object.keys(patch).every((key) => isDeepStrictEqual(patch[key], previous[key]))) return
    run.snapshot = { ...previous, ...patch, seq: previous.seq + 1, updatedAt: Math.max(now(), previous.updatedAt) }
    const { progress, usage, error } = run.snapshot
    emit(event, run.snapshot, {
      progress: structuredClone(progress), usage: structuredClone(usage), ...(error ? { error: { ...error } } : {}),
    })
  }

  const checkBaseline = async ({ profileId, docRevision }) => {
    const verify = captureBaseline(profileId)
    if ((await validateBaseline({ profileId, docRevision })) === false) throw stale()
    verify()
    return verify
  }

  const unschedule = (run) => {
    run.stopTimer?.()
    run.stopTimer = null
  }

  const revokePreview = (run) => {
    run.preview = null
    const revoke = run.revoke
    run.revoke = null
    revoke?.()
  }

  // Called under serialize, after execute settles (or before it ever starts).
  // Revoke the preview immediately, but keep pollers on the prior snapshot
  // until the durable outcome (including any IO error) is known.
  const finish = async (run, state, error = null) => {
    run.finalizing = state
    unschedule(run)
    revokePreview(run)
    run.request = null
    const previous = run.snapshot
    const terminal = { ...previous, state, error, seq: previous.seq + 1, updatedAt: Math.max(now(), previous.updatedAt) }
    const written = await persist(terminal)
    update(run, { state, error: written ? terminal.error : { code: writeError.code, stage: terminal.stage } })
    run.finalizing = null
    if (written) slot = null
    return written
  }

  const backgroundError = (run) => {
    writeError = io()
    emit('io', run?.snapshot, { operation: 'background', code: writeError.code })
  }

  const isDue = (run) => run?.snapshot.state === 'ready' && !run.finalizing && (run.expiryObserved || now() >= run.snapshot.expiresAt)
  const expireDue = () => !closing && isDue(slot) ? finish(slot, 'expired') : undefined
  const latchExpiry = (run) => {
    if (run.expiryObserved || !isDue(run)) return
    run.expiryObserved = true
    unschedule(run)
    revokePreview(run)
    void serialize(expireDue).catch(() => backgroundError(run))
  }
  const assertReady = (run) => {
    if (closing) throw disposed()
    latchExpiry(run)
    if (run.expiryObserved || run.snapshot.state === 'expired' || run.finalizing === 'expired') {
      throw fail(409, 'organize-plan-expired')
    }
    if (slot !== run || run.controller.signal.aborted || run.finalizing || run.snapshot.state !== 'ready') throw notReady()
  }
  const armExpiry = (run, expiresAt = run.snapshot.expiresAt) => {
    run.stopTimer = schedule(() => serialize(() => {
      if (closing || slot !== run || run.snapshot.state !== 'ready' || run.finalizing) return
      // Once due is observed, go straight to revocation; don't sample again.
      return isDue(run) ? finish(run, 'expired') : armExpiry(run)
    }).catch(() => backgroundError(run)), Math.max(0, expiresAt - now()))
  }

  const worker = async (run) => {
    if (closing || slot !== run || run.snapshot.state !== 'queued') return
    const { signal } = run.controller
    const assertCurrent = async () => {
      signal.throwIfAborted()
      const verify = await checkBaseline(run)
      const assertLive = () => {
        signal.throwIfAborted()
        if (closing || slot !== run || run.snapshot.state !== 'running') throw notReady()
        verify()
      }
      assertLive()
      return assertLive
    }
    const onProgress = ({ stage, progress, usage }) => {
      if (closing || slot !== run || run.finalizing) return
      const previous = run.snapshot
      if (previous.state === 'cancelling') {
        update(run, { usage: usageFor(usage, previous.usage) }, 'progress')
        return
      }
      if (signal.aborted || previous.state !== 'running') return
      if (STAGES.indexOf(stage) < STAGES.indexOf(previous.stage)) return
      const countsBase = stage === previous.stage ? previous.progress : initialProgress(previous.progress.counts)
      update(run, { stage, progress: progressFor(progress, countsBase), usage: usageFor(usage, previous.usage) }, 'progress')
    }
    update(run, { state: 'running', stage: 'preflight' })
    let preview
    let rawResult
    let verify
    let problem
    try {
      await assertCurrent()
      const result = await execute(run.request, { signal, assertCurrent, onProgress })
      verify = await assertCurrent()
      rawResult = result
      if (!result || result.ok !== true || (result.planId !== null && typeof result.planId !== 'string')) {
        throw new Error('Invalid organize plan result')
      }
      // The worker supplies the existing cleaned PlanResult. Retain only its
      // contract fields; the public objects never alias the worker or readers.
      const { ok, planId, snapshot, items, groups, estimate, usage, warnings } = result
      preview = structuredClone({ ok, planId, snapshot, items, groups, estimate, usage, warnings, runId: run.snapshot.runId })
    } catch (error) {
      problem = errorFor(error, run.snapshot.stage)
    }
    await serialize(() => {
      if (closing || slot !== run) return
      if (signal.aborted) return finish(run, 'cancelled')
      if (problem) return finish(run, 'failed', problem)
      try {
        verify()
        if (preview.planId === null) return finish(run, 'empty')
        const readyAt = now()
        const expiresAt = readyAt + ORGANIZE_PLAN_TTL_MS
        run.revoke = activatePlan?.(rawResult, { readyAt, assertReady: () => assertReady(run) })
        armExpiry(run, expiresAt)
        run.request = null
        run.preview = preview
        const { stage, progress, usage } = run.snapshot
        update(run, {
          state: 'ready', stage: 'preview', expiresAt,
          progress: stage === 'preview' ? progress : initialProgress(progress.counts),
          usage: usageFor(preview.usage, usage),
        })
      } catch (error) {
        return finish(run, 'failed', errorFor(error, run.snapshot.stage))
      }
    })
  }

  const enqueueWorker = (run) => {
    run.stopTimer = schedule(() => {
      run.stopTimer = null
      run.task = worker(run).catch(async () => {
        backgroundError(run)
        await serialize(() => {
          if (closing || slot !== run || run.finalizing) return
          return finish(run, 'failed', { code: writeError.code, stage: run.snapshot.stage })
        }).catch(() => backgroundError(run))
      })
      return run.task
    }, 0)
  }

  // Once a credential was observed expired it cannot become usable again if
  // the clock rolls back. This does not revoke a durable write already started.
  const pastAdmission = (record, at = now()) => {
    if (record.admission.expiresAt <= at) record.admissionClosed = true
    return record.admissionClosed === true
  }

  const issue = ({ runId, profileId, docRevision, request, estimate }) => {
    if (closing) throw disposed()
    const at = now()
    const previous = records.get(runId)
    if (previous) {
      if (pastAdmission(previous, at)) throw expiredAdmission()
      if (previous.run || previous.profileId !== profileId || previous.docRevision !== docRevision ||
          !isDeepStrictEqual(previous.request, request) || !isDeepStrictEqual(previous.estimate, estimate)) throw conflict()
      return { ...previous.admission }
    }
    if (interrupted?.runId === runId) throw conflict()
    if (records.size >= MAX_RECORDS) {
      // Only an expired entry can be evicted, and never the reserved/active run.
      // At capacity with live credentials, reject instead of opening a replay gap.
      for (const [id, record] of records) {
        if ((!record.run || record.run !== slot) && !record.accepting && pastAdmission(record, at)) {
          records.delete(id)
          break
        }
      }
      if (records.size >= MAX_RECORDS) throw fail(409, 'organize-admission-capacity')
    }
    const admission = { token: randomUUID(), expiresAt: at + ADMISSION_TTL_MS, hostEpoch }
    records.set(runId, { profileId, docRevision, request: structuredClone(request), estimate: structuredClone(estimate), admission })
    return { ...admission }
  }

  const start = async ({ profileId, runId, ticket, confirmDeep, allowOverLimit }) => {
    if (closing) throw disposed()
    return serialize(async () => {
      await awaitRecovery()
      if (closing) throw disposed()
      await expireDue()
      if (closing) throw disposed()
      const record = records.get(runId)
      const run = record?.run
      if (run && (slot === run || record.admission.expiresAt > now())) {
        if (record.profileId !== profileId || record.admission.token !== ticket ||
            record.confirmDeep !== confirmDeep || record.allowOverLimit !== allowOverLimit) throw conflict()
        emit('replay', run.snapshot)
        return structuredClone(run.snapshot)
      }
      if (writeError) throw writeError
      if (!record || pastAdmission(record)) throw expiredAdmission()
      if (record.profileId !== profileId) throw conflict()
      if (record.admission.token !== ticket) throw expiredAdmission()
      if (slot) throw fail(409, 'organize-run-busy')
      if (typeof confirmDeep !== 'boolean' || typeof allowOverLimit !== 'boolean') throw fail(422, 'organize-invalid')
      if (record.request.mode === 'deep' && !confirmDeep) throw fail(409, 'organize-confirm-deep-required')
      if (record.estimate.totalTokens > CONFIRM_TOKEN_LIMIT && !allowOverLimit) throw fail(409, 'organize-too-large')

      record.accepting = true
      try {
        const verify = await checkBaseline(record)
        if (closing) throw disposed()
        if (pastAdmission(record)) throw expiredAdmission()
        verify()
        const snapshot = snapshotFor(runId, profileId, hostEpoch, 'queued', 1, now())
        if (!(await persist(snapshot))) throw writeError

        // The write is the acceptance point. Even if expiry/teardown arrived
        // during it, publish the accepted identity; teardown suppresses dispatch.
        const request = { ...record.request, profileId, runId, docRevision: record.docRevision, confirmDeep, allowOverLimit }
        slot = { snapshot, request, profileId, docRevision: record.docRevision, controller: new AbortController() }
        Object.assign(record, { run: slot, confirmDeep, allowOverLimit, request: null, estimate: null })
        interrupted = null
        emit('accepted', snapshot)
        if (!closing) enqueueWorker(slot)
        return structuredClone(snapshot)
      } finally {
        record.accepting = false
      }
    })
  }

  const lookup = (profileId, runId) => {
    const run = records.get(runId)?.run
    if (run && run.profileId === profileId) return run
    if (interrupted && interrupted.profileId === profileId && interrupted.runId === runId) return { snapshot: interrupted }
    throw notFound()
  }

  const status = async (profileId, runId) => {
    await awaitRecovery()
    if (runId !== undefined) {
      let run
      try { run = lookup(profileId, runId) } catch (error) {
        const record = records.get(runId)
        // Foreign and absent IDs are indistinguishable; never serialize a
        // record, token, timestamp, baseline or private settings here.
        error.admissionState = record?.profileId !== profileId ? 'closed' : record.accepting ? 'accepting'
          : pastAdmission(record) ? 'closed' : 'unconsumed'
        throw error
      }
      if (!closing) latchExpiry(run)
      return structuredClone(run.snapshot)
    }
    if (slot?.profileId === profileId && ['queued', 'running', 'cancelling', 'ready'].includes(slot.snapshot.state)) {
      if (!closing) latchExpiry(slot)
      return structuredClone(slot.snapshot)
    }
    return interrupted?.profileId === profileId ? structuredClone(interrupted) : null
  }

  const result = async (profileId, runId, publish = (preview) => preview, observe = () => {}) => {
    if (closing) throw disposed()
    await awaitRecovery()
    const run = lookup(profileId, runId)
    observe(run.snapshot)
    assertReady(run)
    let verify
    try {
      verify = await checkBaseline(run)
    } finally {
      // A release/deadline during validation takes precedence over its outcome.
      assertReady(run)
    }
    verify()
    return publish(structuredClone(run.preview), run.snapshot)
  }

  const logWorker = (event) => {
    if (slot && slot.snapshot.runId === event.runId) {
      const { event: name, runId: _run, ...details } = event
      emit(name, slot.snapshot, details)
    }
  }

  const cancel = async ({ profileId, runId, action }) => {
    if (closing) throw disposed()
    return serialize(async () => {
      await awaitRecovery()
      if (closing) throw disposed()
      await expireDue()
      if (closing) throw disposed()
      const run = lookup(profileId, runId)
      const { state } = run.snapshot
      if (action === 'release') {
        if (state === 'queued' || state === 'running' || state === 'cancelling') throw notReady()
        if (state === 'ready' && !(await finish(run, 'closed'))) throw writeError
      } else if (action === 'cancel') {
        if (state === 'ready') throw fail(409, 'organize-run-not-running')
        if (state === 'queued' || state === 'running') {
          unschedule(run)
          update(run, { state: 'cancelling' })
          run.controller.abort()
          if (state === 'queued' && !(await finish(run, 'cancelled'))) throw writeError
        }
      } else {
        throw fail(422, 'organize-invalid')
      }
      return structuredClone(run.snapshot)
    })
  }

  const dispose = () => {
    closing = true
    if (slot) {
      unschedule(slot)
      revokePreview(slot)
      slot.controller.abort()
    }
    // Never enqueue a wait for the worker on its own finalization queue. Leave
    // an unreleased marker intact for the next epoch to classify interrupted.
    disposal ??= Promise.all([hydrated, pending]).then(async () => {
      await slot?.task
      slot = null
      interrupted = null
      records.clear()
      await recovery.dispose()
    }).catch((error) => {
      disposal = undefined
      throw error
    })
    return disposal
  }

  return { initialize: awaitRecovery, issue, start, status, result, cancel, dispose, logWorker }
}
