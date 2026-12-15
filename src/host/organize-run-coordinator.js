import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { CONFIRM_TOKEN_LIMIT } from '../core/organize-limits.js'
import { organizeErrorCode, organizeErrorReason } from './organize-run-diagnostics.js'
import { backgroundProtocol, initialEdits, token } from './organize-preview-record.js'

const ADMISSION_TTL_MS = 15 * 60 * 1000
const MAX_RECORDS = 128
const MAX_ATTEMPTS = 256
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
const io = () => fail(503, 'organize-run-io')
const recoveryError = (code) => code === 'organize-run-recovery-invalid' ? fail(503, code) : io()
const unsaved = () => fail(503, 'organize-preview-unsaved')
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

const inFlightFor = (next, previous) => {
  if (isCount(next?.inFlight)) return next.inFlight > 0 ? next.inFlight : undefined
  if (isCount(next?.processed) && isCount(next?.succeeded) && isCount(next?.skipped) && isCount(next?.retrying)) {
    return undefined
  }
  return isCount(previous?.inFlight) && previous.inFlight > 0 ? previous.inFlight : undefined
}

const progressFor = (next, previous) => {
  const inFlight = inFlightFor(next, previous)
  return {
    total: maxCount(next?.total, previous.total),
    processed: maxCount(next?.processed, previous.processed),
    succeeded: maxCount(next?.succeeded, previous.succeeded),
    skipped: maxCount(next?.skipped, previous.skipped),
    retrying: isCount(next?.retrying) ? next.retrying : previous.retrying,
    ...(inFlight === undefined ? {} : { inFlight }),
    counts: {
      ...previous.counts,
      ...Object.fromEntries(COUNTS.filter((key) => isCount(next?.counts?.[key])).map((key) => [key, next.counts[key]])),
    },
  }
}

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
  captureBaseline = () => () => {}, execute, validateDraft, prepareApply, commitApply, notify,
}) => {
  const records = new Map()
  let slot = null
  let recovered
  let recoveredDiscard
  let lastSuccess
  let durable = null
  let uncertain = false
  let pending = Promise.resolve()
  let loadError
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

  const makeRun = (marker) => ({
    snapshot: snapshotFor(marker.runId, marker.profileId, hostEpoch, marker.state, 1, marker.updatedAt),
    profileId: marker.profileId, request: null, controller: new AbortController(), attempts: new Map(),
  })
  const successFor = ({ receipt, applyRevision, updatedAt }) => ({
    profileId: receipt.profileId,
    receipt,
    snapshot: {
      ...snapshotFor(receipt.runId, receipt.profileId, hostEpoch, 'closed', 1, updatedAt),
      stage: 'preview', planId: receipt.planId, draftRevision: receipt.draftRevision, applyRevision,
      attemptId: receipt.attemptId, applyOutcome: 'success',
    },
  })
  const hydrated = Promise.resolve().then(async () => {
    try {
      return await recovery.load()
    } catch (error) {
      if (error?.code !== 'organize-run-recovery-invalid' || typeof recovery.quarantineCorrupt !== 'function') {
        throw error
      }
      const quarantined = await recovery.quarantineCorrupt()
      emit('io', null, {
        operation: 'load',
        code: 'organize-run-recovery-invalid',
        quarantinedTo: quarantined?.quarantinedTo ?? null,
      })
      return quarantined?.record ?? { version: 1, active: null, lastReceipt: null }
    }
  }).then((data) => {
    durable = data
    if (data?.lastReceipt) lastSuccess = successFor(data.lastReceipt)
    const marker = data?.version === 1 ? data.active : data
    if (!marker) return
    if (marker.preview) {
      const state = marker.state === 'ready' ? 'ready' : 'apply-unknown'
      const run = makeRun({ ...marker, state })
      const { preview, record, edits, draftRevision, applyRevision, lastRejection, intent } = marker
      Object.assign(run, { preview, record, edits, lastRejection, intent })
      Object.assign(run.snapshot, { stage: 'preview', planId: preview.planId, draftRevision, applyRevision, usage: preview.usage,
        ...(intent ? { attemptId: intent.attemptId, applyOutcome: 'unknown' }
          : lastRejection ? { attemptId: lastRejection.attemptId, applyOutcome: 'rejected' } : {}),
      })
      slot = run
      return
    }
    const state = ['queued', 'running', 'cancelling', 'ready'].includes(marker.state) ? 'interrupted' : marker.state
    recovered = makeRun({ ...marker, state })
    recovered.snapshot.seq = 0
    records.delete(marker.runId)
  }).catch((error) => {
    loadError = recoveryError(error?.code)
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

  const persistRecord = async (next, verify, expected = durable) => {
    let disposition
    try {
      disposition = await recovery.write(next, expected, verify)
    } catch (error) {
      if (error?.beforeRecoveryWrite === true) return recoveryError(error.code).code
      if (organizeErrorCode(error?.code) && Number.isInteger(error?.status)) throw error
      // A rejected acknowledgement is ambiguous until the same claimant reads.
      const confirmation = await recovery.load().then((value) => ({ value }), () => null)
      if (confirmation && isDeepStrictEqual(confirmation.value, next)) disposition = 'written'
      else if (confirmation && isDeepStrictEqual(confirmation.value, expected)) disposition = 'unchanged'
      else disposition = 'unknown'
    }
    uncertain = disposition === 'unknown'
    if (disposition === 'written') durable = next
    else emit('io', next.active, { operation: 'write', code: io().code })
    return disposition
  }
  const recoveryRecord = (active, lastReceipt = durable?.lastReceipt ?? null) => ({ version: 1, active, lastReceipt })
  const persist = (active, lastReceipt, verify) => persistRecord(recoveryRecord(active, lastReceipt), verify)

  const persistPreview = async (run, active, verify) => {
    const previous = durable
    const next = recoveryRecord(active)
    const disposition = await persistRecord(next, verify)
    // Keep the exact alternatives for an explicit discard of this preview.
    if (disposition === 'unknown') run.unconfirmedPreviewWrite = { previous, next }
    else if (disposition === 'written' || disposition === 'unchanged') run.unconfirmedPreviewWrite = null
    return disposition
  }

  const readRecovery = async () => {
    try {
      return await recovery.load()
    } catch (error) {
      throw recoveryError(error?.code)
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

  const checkBaseline = async ({ profileId, docRevision, baselineDigest }) => {
    const verify = captureBaseline(profileId)
    if ((await validateBaseline({ profileId, docRevision, baselineDigest })) === false) throw stale()
    verify()
    return verify
  }

  const unschedule = (run) => {
    run.stopTimer?.()
    run.stopTimer = null
  }

  const backgroundError = (run) => {
    emit('io', run?.snapshot, { operation: 'background', code: io().code })
  }

  const clearPreview = (run) => {
    run.preview = null
    run.record = null
    run.edits = null
    run.readyCandidate = null
    run.unconfirmedPreviewWrite = null
    run.unconfirmedDraft = null
    run.intent = null
    run.verifyAdmission = null
  }

  const finishRun = (run, state, error = null) => {
    clearPreview(run)
    update(run, { state, error })
    slot = null
  }

  const finish = async (run, state, error = null) => {
    unschedule(run)
    run.request = null
    run.finalizing = true
    try {
      const marker = markerFor({ ...run.snapshot, state, updatedAt: now() })
      // Keep both exact records so the claimant can confirm or retry this transition.
      return await settle(run, { terminal: { previous: durable, next: recoveryRecord(marker), error } })
    } finally {
      run.finalizing = false
    }
  }

  const completeDiscard = (run, discard) => {
    run.pendingDiscard = null
    run.discard = discard.input
    // One preview can be restored at mount. Its closed status has no admission record.
    if (records.get(run.snapshot.runId)?.run !== run) recoveredDiscard = run
    finishRun(run, 'closed')
  }

  const assertDiscardSource = (write, current) => {
    if (!isDeepStrictEqual(current, write.previous) && !isDeepStrictEqual(current, write.next)) throw io()
  }

  const confirmDiscard = async (run) => {
    const discard = run.pendingDiscard
    const current = await readRecovery()
    if (!discard.close) {
      assertDiscardSource(discard.previewWrite, current)
      return false
    }
    if (isDeepStrictEqual(current, discard.close.next)) {
      durable = current
      uncertain = false
      completeDiscard(run, discard)
      return true
    }
    if (isDeepStrictEqual(current, discard.close.previous)) return false
    throw io()
  }

  const observePendingWrite = (run, authority) => {
    if (!run.pendingDiscard && !(authority && run.unconfirmedDraft)) return
    return serialize(async () => {
      if (closing || slot !== run) return
      // An observation can publish a confirmed write. Only a POST can retry it.
      if (run.pendingDiscard) {
        await confirmDiscard(run)
      } else if (authority && run.unconfirmedDraft) {
        authority.verifyRegistry()
        await confirmReadyDraft(run, authority.recheckRegistry)
      }
    })
  }

  const assertReadyState = (run) => {
    if (closing) throw disposed()
    if (slot !== run || run.controller.signal.aborted || run.finalizing || run.snapshot.state !== 'ready') throw notReady()
  }

  const previewMarker = (run, state, patch) => ({
    ...markerFor({ ...run.snapshot, state, updatedAt: now() }),
    preview: run.preview, record: run.record, edits: run.edits,
    draftRevision: run.snapshot.draftRevision ?? 0, applyRevision: run.snapshot.applyRevision,
    intent: run.intent ?? null, lastRejection: run.lastRejection ?? null, ...patch,
  })
  const publishReady = (run, written) => update(run, {
    state: written ? 'ready' : 'preview-unsaved',
    planId: run.preview.planId,
    draftRevision: written ? 0 : null,
  })

  const saveReady = async (run, verify) => {
    run.readyCandidate ??= previewMarker(run, 'ready')
    const disposition = await persistPreview(run, run.readyCandidate, verify)
    publishReady(run, disposition === 'written')
    if (disposition === 'written') run.readyCandidate = null
    return disposition
  }

  const worker = async (run) => {
    if (closing || slot !== run || run.snapshot.state !== 'queued') return
    const { signal } = run.controller
    const assertCurrent = async (onAbort) => {
      const checkSignal = () => {
        try {
          signal.throwIfAborted()
        } catch (error) {
          onAbort?.()
          throw error
        }
      }
      checkSignal()
      run.verifyAdmission?.()
      const verify = await checkBaseline(run)
      const assertLive = () => {
        checkSignal()
        if (closing || slot !== run || run.snapshot.state !== 'running') throw notReady()
        run.verifyAdmission?.()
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
    let record
    let verify
    let problem
    try {
      await assertCurrent()
      const result = await execute(run.request, { signal, assertCurrent, onProgress })
      verify = await assertCurrent()
      if (!result || result.ok !== true || (result.planId !== null && !token(result.planId))) {
        throw new Error('Invalid organize plan result')
      }
      const { record: privateRecord, ...payload } = result
      record = privateRecord
      preview = structuredClone(payload)
    } catch (error) {
      problem = errorFor(error, run.snapshot.stage)
    }
    await serialize(async () => {
      if (closing || slot !== run) return
      if (signal.aborted) return finish(run, 'cancelled')
      if (problem) return finish(run, 'failed', problem)
      try {
        verify()
        if (preview.planId === null) return finish(run, 'empty')
        run.request = null
        run.preview = preview
        run.record = record
        run.edits = initialEdits
        const { stage, progress, usage } = run.snapshot
        update(run, {
          stage: 'preview', applyRevision: 0,
          progress: stage === 'preview' ? progress : initialProgress(progress.counts),
          usage: usageFor(preview.usage, usage),
        })
        await saveReady(run, verify)
      } catch (error) {
        if (run.preview) {
          publishReady(run, false)
          return
        }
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
          if (closing || slot !== run || run.finalizing || run.settlement) return
          return finish(run, 'failed', { code: io().code, stage: run.snapshot.stage })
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

  const issue = ({ runId, profileId, docRevision, baselineDigest, protocol, request, estimate }) => {
    if (closing) throw disposed()
    const at = now()
    const previous = records.get(runId)
    if (previous) {
      if (pastAdmission(previous, at)) throw expiredAdmission()
      if (previous.run || previous.profileId !== profileId || previous.docRevision !== docRevision ||
          previous.baselineDigest !== baselineDigest || previous.protocol !== protocol ||
          !isDeepStrictEqual(previous.request, request) || !isDeepStrictEqual(previous.estimate, estimate)) throw conflict()
      return { ...previous.admission }
    }
    if ([recovered, recoveredDiscard, slot, lastSuccess].some((run) => run?.snapshot.runId === runId)) throw conflict()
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
    records.set(runId, { profileId, docRevision, baselineDigest, protocol, request: structuredClone(request), estimate: structuredClone(estimate), admission })
    return { ...admission }
  }

  const start = async ({ profileId, runId, protocol, ticket, confirmDeep, allowOverLimit, requestDigest }, authority) => {
    if (closing) throw disposed()
    return serialize(async () => {
      await awaitRecovery()
      if (closing) throw disposed()
      const record = records.get(runId)
      const run = record?.run
      authority?.verifyRegistry()
      if (run && (slot === run || record.admission.expiresAt > now())) {
        if (record.profileId !== profileId || record.protocol !== protocol || record.admission.token !== ticket ||
            record.confirmDeep !== confirmDeep || record.allowOverLimit !== allowOverLimit || record.requestDigest !== requestDigest) throw conflict()
        emit('replay', run.snapshot)
        return structuredClone(run.snapshot)
      }
      if (uncertain) throw io()
      if (!record || pastAdmission(record)) throw expiredAdmission()
      if (record.profileId !== profileId || record.protocol !== protocol) throw conflict()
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
        const verifyAcceptance = async () => {
          await authority?.recheckRegistry()
          verify()
          return verify
        }
        await verifyAcceptance()
        const queued = makeRun({ runId, profileId, state: 'queued', updatedAt: now() })
        const { snapshot } = queued
        if (await persist(markerFor(snapshot), undefined, verifyAcceptance) !== 'written') throw io()

        // The write is the acceptance point. Even if expiry/teardown arrived
        // during it, publish the accepted identity; teardown suppresses dispatch.
        snapshot.acceptedAt = now()
        const request = { ...record.request, profileId, runId, docRevision: record.docRevision,
          ...(record.baselineDigest === undefined ? {} : { baselineDigest: record.baselineDigest }), confirmDeep, allowOverLimit }
        slot = Object.assign(queued, { request, docRevision: record.docRevision, baselineDigest: record.baselineDigest,
          verifyAdmission: verify })
        Object.assign(record, { run: slot, confirmDeep, allowOverLimit, requestDigest, request: null, estimate: null })
        recovered = undefined
        emit('accepted', snapshot)
        if (!closing) enqueueWorker(slot)
        return structuredClone(snapshot)
      } finally {
        record.accepting = false
      }
    })
  }

  const lookup = (profileId, runId) => {
    for (const run of [slot, records.get(runId)?.run, lastSuccess, recovered, recoveredDiscard]) {
      if (run && run.profileId === profileId && run.snapshot.runId === runId) return run
    }
    throw notFound()
  }

  const status = async (profileId, runId, authority) => {
    await awaitRecovery()
    if (slot && slot.profileId === profileId && (runId === undefined || slot.snapshot.runId === runId)) {
      const observation = observePendingWrite(slot, authority)
      if (observation) await observation
    }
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
      triggerSettlement(run)
      return structuredClone(run.snapshot)
    }
    if (slot) {
      if (slot.profileId !== profileId) throw fail(409, 'organize-run-busy')
      triggerSettlement(slot)
      return structuredClone(slot.snapshot)
    }
    const recent = [lastSuccess, recovered?.snapshot.state === 'interrupted' ? recovered : undefined]
      .filter((run) => run?.profileId === profileId).sort((a, b) => b.snapshot.updatedAt - a.snapshot.updatedAt)[0]
    return recent ? structuredClone(recent.snapshot) : null
  }

  const resultEnvelope = (run) => ({ ok: true, protocol: backgroundProtocol, runId: run.snapshot.runId, receipt: structuredClone(run.receipt) })
  const result = async (profileId, runId, observe = () => {}, authority) => {
    if (closing) throw disposed()
    await awaitRecovery()
    const run = lookup(profileId, runId)
    const observation = observePendingWrite(run, authority)
    if (observation) await observation
    observe(run.snapshot)
    triggerSettlement(run)
    if (run.receipt) return resultEnvelope(run)
    if (!run.preview || run.finalizing || !['ready', 'preview-unsaved', 'applying', 'apply-unknown'].includes(run.snapshot.state)) throw notReady()
    let code
    let docRevision
    const current = run.snapshot
    if (current.state === 'preview-unsaved') code = unsaved().code
    if (current.state === 'ready') {
      try {
        await checkBaseline(run.record)
        if (run.pendingDiscard || uncertain) code = io().code
      } catch (error) {
        code = organizeErrorCode(error?.code) ?? io().code
        docRevision = error?.docRevision
      }
    }
    if (run.snapshot !== current) return result(profileId, runId, observe, authority)
    if (run.finalizing || !run.preview) throw notReady()
    return structuredClone({
      ...run.preview, protocol: backgroundProtocol, runId, run: current, edits: run.edits,
      draftRevision: current.draftRevision, applyRevision: current.applyRevision, editable: current.state === 'ready' && !code,
      ...(code ? { code } : {}), ...(isCount(docRevision) ? { docRevision } : {}),
    })
  }

  const logWorker = (event) => {
    if (slot && slot.snapshot.runId === event.runId) {
      const { event: name, runId: _run, ...details } = event
      emit(name, slot.snapshot, details)
    }
  }

  const authorizeMutation = (run, input) => {
    if (closing) throw disposed()
    if (input.hostEpoch !== hostEpoch || (input.planId !== undefined && input.planId !== run.preview?.planId)) throw conflict()
  }

  const publishDraft = (run, { edits, draftRevision }) => {
    run.edits = edits
    update(run, { draftRevision })
  }

  const confirmReadyDraft = async (run, verify) => {
    const pendingDraft = run.unconfirmedDraft
    const current = await readRecovery()
    const check = await verify?.()
    check?.()
    assertReadyState(run)
    if (pendingDraft && isDeepStrictEqual(current, pendingDraft.next)) {
      durable = current
      run.unconfirmedDraft = null
      uncertain = false
      publishDraft(run, current.active)
      return true
    }
    if (!isDeepStrictEqual(current, pendingDraft ? pendingDraft.previous : durable)) throw io()
    // Keep the exact Draft retry reserved while the previous revision is authoritative.
    if (!pendingDraft) uncertain = false
    return false
  }

  const draft = (input, authority) => serialize(async () => {
    await awaitRecovery()
    const run = lookup(input.profileId, input.runId)
    authorizeMutation(run, input)
    const verify = async () => {
      await authority?.recheckRegistry()
      return checkBaseline(run.record)
    }
    const response = () => ({ ok: true, draftRevision: run.snapshot.draftRevision, edits: structuredClone(run.edits) })
    if (input.action === 'retryReady') {
      if (run.pendingDiscard) throw io()
      if (run.finalizing || !['ready', 'preview-unsaved'].includes(run.snapshot.state)) throw notReady()
      if (run.snapshot.state === 'preview-unsaved') {
        await verify()
        // A damaged or unreadable authority has its own classification.
        await readRecovery()
        const disposition = await saveReady(run, verify)
        if (disposition !== 'written') {
          if (disposition !== 'unchanged' && disposition !== 'unknown') throw recoveryError(disposition)
          if (run.unconfirmedPreviewWrite) await readRecovery()
          throw unsaved()
        }
      } else if (uncertain) {
        await confirmReadyDraft(run, authority?.recheckRegistry)
      }
      return { ...response(), run: structuredClone(run.snapshot) }
    }
    assertReadyState(run)
    const pendingDraft = run.unconfirmedDraft
    if (run.pendingDiscard || (uncertain && (!pendingDraft || !isDeepStrictEqual(input, pendingDraft.input)))) throw io()
    await authority?.recheckRegistry()
    if (pendingDraft && await confirmReadyDraft(run, authority?.recheckRegistry)) return response()
    const { draftRevision } = run.snapshot
    if (input.draftRevision <= draftRevision && isDeepStrictEqual(input.edits, run.edits)) return response()
    if (input.draftRevision !== draftRevision) throw Object.assign(fail(409, 'organize-draft-conflict'), { draftRevision })
    const previous = pendingDraft ? pendingDraft.previous : durable
    let next
    let disposition
    try {
      const baseline = await verify()
      const edits = await validateDraft(run, input.edits)
      baseline()
      const nextRevision = draftRevision + 1
      if (!isCount(nextRevision)) throw io()
      const verifyWrite = async () => { await verify(); baseline(); return baseline }
      next = pendingDraft?.next ?? recoveryRecord(previewMarker(run, 'ready', { edits, draftRevision: nextRevision }))
      disposition = await persistRecord(next, verifyWrite, previous)
    } catch (error) {
      if (pendingDraft && error?.status === 409 && error.code === 'organize-stale') {
        const check = await authority?.recheckRegistry()
        check?.()
        // The exact replay confirmed the old marker. A stale write guard is
        // propagated by recovery only if its read-back still matches it.
        run.unconfirmedDraft = null
        uncertain = false
      }
      throw error
    }
    if (disposition !== 'written') {
      if (disposition === 'unknown' || pendingDraft) {
        run.unconfirmedDraft = pendingDraft ?? { input, previous, next }
        uncertain = true
      }
      throw recoveryError(disposition)
    }
    run.unconfirmedDraft = null
    publishDraft(run, next.active)
    return response()
  })

  const settlementDelay = 1000
  const settle = async (run, settlement = run.settlement) => {
    if (!settlement) return
    const { active, receipt, terminal } = settlement
    const disposition = terminal ? await persistRecord(terminal.next, undefined, terminal.previous) : await persist(active, receipt)
    if (disposition !== 'written') {
      run.settlement = settlement
      if (terminal && !run.preview) {
        update(run, { state: terminal.next.active.state, error: { code: io().code, stage: run.snapshot.stage } })
      }
      run.nextSettlementAt = now() + settlementDelay
      triggerSettlement(run)
      return false
    }
    run.settlement = null
    run.nextSettlementAt = null
    unschedule(run)
    if (terminal) {
      finishRun(run, terminal.next.active.state, terminal.error)
    } else if (run.receipt) {
      clearPreview(run)
      slot = null
      update(run, { settling: false })
    } else {
      run.intent = null
      update(run, { state: 'ready', settling: false })
    }
    return true
  }

  const triggerSettlement = (run) => {
    const settlement = run.settlement
    if (closing || slot !== run || !settlement || run.nextSettlementAt == null || run.stopTimer) return
    const stopTimer = schedule(() => serialize(async () => {
      if (run.stopTimer !== stopTimer) return
      // Hold ownership through the write. An exact Cancel ahead of this turn may move the deadline.
      try {
        if (!closing && slot === run && run.settlement === settlement && now() >= run.nextSettlementAt) {
          await settle(run, settlement)
        }
      } finally {
        if (run.stopTimer === stopTimer) run.stopTimer = null
      }
      triggerSettlement(run)
    }).catch(() => backgroundError(run)), Math.max(0, run.nextSettlementAt - now()))
    run.stopTimer = stopTimer
  }

  const rejectionFor = (input, error, revision) => ({
    attemptId: input.attemptId, applyRevision: revision, status: error.status, code: error.code,
    ...(organizeErrorReason(error.reason) ? { reason: error.reason } : {}),
    ...(isCount(error.docRevision) ? { docRevision: error.docRevision } : {}),
  })
  const throwRejection = (run, attempt) => {
    const { status, code, ...details } = attempt.rejection
    throw Object.assign(fail(status, code), details, {
      draftRevision: attempt.draftRevision, applyOutcome: 'rejected',
      ...(run.settlement && run.lastRejection === attempt.rejection ? { settling: true } : {}),
    })
  }
  const rejectAttempt = async (run, attempt, error, intentWritten = false) => {
    const nextRevision = run.snapshot.applyRevision + 1
    const rejection = rejectionFor(attempt.input, error, nextRevision)
    attempt.rejection = rejection
    run.lastRejection = rejection
    const patch = { attemptId: attempt.input.attemptId, applyRevision: nextRevision, applyOutcome: 'rejected' }
    if (intentWritten) {
      run.settlement = { active: previewMarker(run, 'ready', { applyRevision: nextRevision, intent: null, lastRejection: rejection }) }
      update(run, { ...patch, settling: true })
      await settle(run)
    } else {
      // Intent was never durable. The old ready record is authoritative and no
      // CAS has started. Retire this identity for the remainder of this epoch.
      run.intent = null
      update(run, patch)
    }
    return throwRejection(run, attempt)
  }
  const unknown = (run) => Object.assign(fail(409, 'organize-apply-unknown'), {
    attemptId: run.snapshot.attemptId, applyRevision: run.snapshot.applyRevision, applyOutcome: 'unknown',
  })
  const commitError = (outcome) => {
    if (outcome?.kind === 'rejected' && organizeErrorCode(outcome.error?.code) &&
        Number.isInteger(outcome.error.status) && outcome.error.status >= 400 && outcome.error.status <= 599) return outcome.error
    if (outcome?.kind === 'conflict' && isCount(outcome.revision)) return Object.assign(stale(), { docRevision: outcome.revision })
    if (outcome?.kind === 'archive-frozen') return Object.assign(fail(422, 'organize-invalid'), { reason: 'archive' })
    if (outcome?.kind === 'invalid') return Object.assign(fail(422, 'organize-invalid'), { reason: 'doc' })
    return null
  }

  const apply = (input, authority) => serialize(async () => {
    await awaitRecovery()
    if (closing) throw disposed()
    const run = lookup(input.profileId, input.runId)
    if (input.hostEpoch !== hostEpoch) throw conflict()
    await authority?.recheckRegistry()
    const prior = run.attempts?.get(input.attemptId)
    if (prior) {
      if (!isDeepStrictEqual(prior.input, input)) throw conflict()
      triggerSettlement(run)
      if (prior.rejection) return throwRejection(run, prior)
      if (run.receipt) return resultEnvelope(run)
      throw unknown(run)
    }
    authorizeMutation(run, input)
    assertReadyState(run)
    if (run.pendingDiscard || uncertain) throw io()
    if (input.applyRevision !== run.snapshot.applyRevision || !isCount(input.applyRevision + 1)) throw conflict()
    const attempt = { input: structuredClone(input), draftRevision: run.snapshot.draftRevision }
    while (run.attempts.size >= MAX_ATTEMPTS) {
      const oldestKey = run.attempts.keys().next().value
      if (oldestKey === undefined) break
      run.attempts.delete(oldestKey)
    }
    run.attempts.set(input.attemptId, attempt)
    let verifyBaseline
    try {
      if (input.draftRevision !== run.snapshot.draftRevision) {
        throw fail(409, 'organize-draft-conflict')
      }
      if (input.baseRevision !== run.record.docRevision) throw stale()
      verifyBaseline = await checkBaseline(run.record)
      await authority?.recheckRegistry()
      verifyBaseline()
    } catch (error) {
      return rejectAttempt(run, attempt, organizeErrorCode(error?.code) && error.status ? error : io())
    }
    const intent = {
      attemptId: input.attemptId, applyRevision: input.applyRevision, draftRevision: input.draftRevision,
      baseRevision: input.baseRevision, baselineDigest: run.record.baselineDigest,
    }
    const verifyIntent = async () => {
      await authority?.recheckRegistry()
      verifyBaseline()
      return verifyBaseline
    }
    let disposition
    try {
      disposition = await persistPreview(run, previewMarker(run, 'applying', { intent }), verifyIntent)
    } catch (error) {
      return rejectAttempt(run, attempt, error)
    }
    if (disposition !== 'written' && disposition !== 'unknown') return rejectAttempt(run, attempt, recoveryError(disposition))
    run.intent = intent
    if (disposition === 'unknown') {
      update(run, { state: 'apply-unknown', attemptId: input.attemptId, applyOutcome: 'unknown' })
      throw unknown(run)
    }
    update(run, { state: 'applying', attemptId: input.attemptId, applyOutcome: 'applying', settling: false })
    let built
    try {
      await verifyIntent()
      built = await prepareApply(run, input, verifyIntent)
      await verifyIntent()
    } catch (error) {
      return rejectAttempt(run, attempt, organizeErrorCode(error?.code) && error.status ? error : io(), true)
    }
    let outcome
    try {
      outcome = await commitApply(run, built, authority, verifyBaseline)
    } catch {
      outcome = { kind: 'unknown' }
    }
    const committed = outcome?.kind === 'ok' && outcome.revision === input.baseRevision + 1 && isCount(outcome.revision)
    const rejection = commitError(outcome)
    if (!committed && !rejection) {
      update(run, { state: 'apply-unknown', applyOutcome: 'unknown' })
      throw unknown(run)
    }
    if (rejection) return rejectAttempt(run, attempt, rejection, true)

    const titles = new Map(run.preview.items.map(({ sessionId, title }) => [sessionId, title]))
    const { applyRevision, ...receiptIdentity } = intent
    const receipt = {
      ...receiptIdentity, runId: input.runId, profileId: input.profileId, planId: input.planId, afterRevision: outcome.revision,
      applied: built.applied.map(({ sessionId, groupId }) => ({ sessionId, groupId, title: titles.get(sessionId) ?? null })),
      skipped: built.skipped.map(({ sessionId, reason }) => ({ sessionId, reason, title: titles.get(sessionId) ?? null })),
    }
    run.receipt = receipt
    update(run, { state: 'closed', applyOutcome: 'success', settling: true })
    lastSuccess = run
    try { notify?.(outcome.revision, input.profileId) } catch { /* Notification is independent from the document write. */ }
    run.settlement = { active: null, receipt: { receipt, applyRevision, updatedAt: run.snapshot.updatedAt } }
    await settle(run)
    return resultEnvelope(run)
  })

  const discardPreview = async (run, input, verify) => {
    const { state, draftRevision, applyRevision } = run.snapshot
    if (state !== input.expectedState || draftRevision !== input.draftRevision || applyRevision !== input.applyRevision) throw conflict()
    if (!['ready', 'preview-unsaved', 'apply-unknown'].includes(state) || slot !== run || run.finalizing) throw notReady()

    let discard = run.pendingDiscard
    if (discard) {
      if (!isDeepStrictEqual(input, discard.input)) throw conflict()
      if (discard.close && await confirmDiscard(run)) return
    } else {
      // If the Draft won, the caller confirmed the previous revision and must confirm again.
      if (run.unconfirmedDraft && await confirmReadyDraft(run, verify)) throw conflict()
      const previewWrite = uncertain ? run.unconfirmedPreviewWrite : null
      if (uncertain && !previewWrite && !run.unconfirmedDraft) throw notReady()
      const active = markerFor({ ...run.snapshot, state: 'closed', updatedAt: now() })
      discard = { input, active, previewWrite, close: null }
      // Reserve the exact release before reading the outcome of the earlier write.
      if (previewWrite) run.pendingDiscard = discard
    }

    if (!discard.close) {
      let previous = durable
      if (discard.previewWrite) {
        previous = await readRecovery()
        assertDiscardSource(discard.previewWrite, previous)
      }
      discard.close = { previous, next: recoveryRecord(discard.active, previous?.lastReceipt ?? null) }
    }

    const { next, previous } = discard.close
    run.finalizing = true
    try {
      const disposition = await persistRecord(next, verify, previous)
      if (disposition === 'written') return completeDiscard(run, discard)
      if (disposition === 'unknown' || run.pendingDiscard) {
        // Even a confirmed old record leaves an ambiguous release reserved for its exact replay.
        run.pendingDiscard = discard
      }
      uncertain = Boolean(run.pendingDiscard || run.unconfirmedPreviewWrite || run.unconfirmedDraft)
      throw recoveryError(disposition)
    } finally {
      run.finalizing = false
    }
  }

  const cancel = async ({ profileId, runId, action, ...input }, authority) => {
    if (closing) throw disposed()
    return serialize(async () => {
      await awaitRecovery()
      if (closing) throw disposed()
      const run = lookup(profileId, runId)
      authorizeMutation(run, { ...input, planId: action === 'release' && run.snapshot.state !== 'closed' ? input.planId : undefined })
      const { state } = run.snapshot
      const verify = authority?.recheckRegistry
      const check = await verify?.()
      check?.()
      if (action === 'release') {
        if (run.discard) {
          if (!isDeepStrictEqual(input, run.discard)) throw conflict()
          return structuredClone(run.snapshot)
        }
        await discardPreview(run, input, verify)
      } else if (action === 'cancel') {
        if (!['queued', 'running', 'cancelling', 'cancelled'].includes(state)) throw fail(409, 'organize-run-not-running')
        if (state === 'queued' || state === 'running') {
          unschedule(run)
          update(run, { state: 'cancelling' })
          run.controller.abort()
          if (state === 'queued' && !(await finish(run, 'cancelled'))) throw io()
        } else if (state === 'cancelled' && run.settlement?.terminal && !(await settle(run))) {
          throw io()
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
      slot.controller.abort()
    }
    // Never enqueue a wait for the worker on its own finalization queue. Leave
    // an unreleased marker intact for the next epoch to classify interrupted.
    disposal ??= Promise.all([hydrated, pending]).then(async () => {
      await slot?.task
      slot = null
      recovered = undefined
      recoveredDiscard = undefined
      lastSuccess = undefined
      records.clear()
      await recovery.dispose()
    }).catch((error) => {
      disposal = undefined
      throw error
    })
    return disposal
  }

  return { initialize: awaitRecovery, issue, start, status, result, draft, apply, cancel, dispose, logWorker }
}
