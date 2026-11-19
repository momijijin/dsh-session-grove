import assert from 'node:assert/strict'
import test from 'node:test'
import { createOrganizeRunCoordinator } from '../../src/host/organize-run-coordinator.js'

const TTL = 900_000
const makeDeferred = () => {
  let resolve
  let reject
  const promise = new Promise((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

const plan = (planId = 'plan-1') => ({
  ok: true, planId, snapshot: { profileId: 'p1', docRevision: 4, capturedAt: 100 },
  items: [{ id: 's1', title: 'SYNTHETIC_SESSION_TITLE' }], groups: [],
  estimate: { totalTokens: 12 }, usage: { calls: 1 }, warnings: [],
})

const setup = (overrides = {}) => {
  let at = 100
  const jobs = new Set()
  const markers = []
  const logs = []
  const calls = []
  const model = makeDeferred()
  const executing = makeDeferred()
  const recovery = {
    load: async () => null,
    write: async (marker) => { markers.push(marker) },
    dispose: async () => {},
    ...overrides.recovery,
  }
  const coordinator = createOrganizeRunCoordinator({
    hostEpoch: 'epoch-2', recovery, now: () => at,
    schedule: (fn, delayMs) => {
      overrides.beforeSchedule?.(delayMs)
      const job = { fn, at: at + delayMs }
      jobs.add(job)
      return () => jobs.delete(job)
    },
    log: (event) => logs.push(event),
    validateBaseline: overrides.validateBaseline ?? (() => {}),
    activatePlan: overrides.activatePlan,
    execute: (request, context) => {
      calls.push({ request, context })
      executing.resolve()
      return model.promise
    },
  })
  const advance = async (ms = 0) => {
    at += ms
    const ready = [...jobs].filter((job) => job.at <= at)
    for (const job of ready) jobs.delete(job)
    await Promise.all(ready.map((job) => job.fn()))
  }
  const issue = (runId = 'r1', overrides = {}) => coordinator.issue({
    runId, profileId: 'p1', docRevision: 4,
    request: { mode: 'quick', logic: { preset: 'topic' }, hint: 'SYNTHETIC_PROMPT_SENTINEL' },
    estimate: { totalTokens: 12 }, ...overrides,
  })
  const input = (runId = 'r1', options = {}) => ({
    profileId: options.profileId ?? 'p1', runId,
    ticket: (options.admission ?? issue(runId, options)).token,
    confirmDeep: false, allowOverLimit: false,
  })
  const startExecution = async () => {
    const task = advance()
    await executing.promise
    return { task }
  }
  return { coordinator, advance, issue, input, startExecution, calls, model, markers, logs }
}

const isError = (status, code) => ({ status, code })
const expired = isError(409, 'organize-admission-expired')
const busy = isError(409, 'organize-run-busy')
const conflict = isError(409, 'organize-run-conflict')
const notFound = isError(404, 'organize-run-not-found')
const localIO = isError(500, 'organize-run-io')
const cancel = { profileId: 'p1', runId: 'r1', action: 'cancel' }
const release = { ...cancel, action: 'release' }

test('T5 round 2: reports scoped negative admission across preflight and durable write past TTL', async () => {
  const checking = makeDeferred()
  const finishCheck = makeDeferred()
  const writing = makeDeferred()
  const finishWrite = makeDeferred()
  const h = setup({
    validateBaseline: async () => { checking.resolve(); await finishCheck.promise },
    recovery: { write: async () => { writing.resolve(); await finishWrite.promise } },
  })
  const input = h.input()
  const absent = (profileId, runId, admissionState) => assert.rejects(
    h.coordinator.status(profileId, runId), { ...notFound, admissionState },
  )
  await absent('p1', 'r1', 'unconsumed')
  await absent('other', 'r1', 'closed')
  await absent('other', 'absent', 'closed')
  await assert.rejects(h.coordinator.result('p1', 'r1'), (error) => error.code === notFound.code && !('admissionState' in error))
  const start = h.coordinator.start(input)
  try {
    await checking.promise
    await absent('p1', 'r1', 'accepting')
    finishCheck.resolve()
    await writing.promise
    await h.advance(TTL + 1)
    await absent('p1', 'r1', 'accepting')
    assert.equal(await h.coordinator.status('p1'), null)
    assert.equal(h.calls.length, 0)
  } finally { finishCheck.resolve(); finishWrite.resolve() }
  assert.equal((await start).state, 'queued')
  assert.equal((await h.coordinator.status('p1', 'r1')).state, 'queued')
})

test('T5 round 2: closed evidence cannot be reversed by clock rollback', async () => {
  const h = setup()
  const input = h.input()
  await h.advance(TTL)
  await assert.rejects(h.coordinator.status('p1', 'r1'), { ...notFound, admissionState: 'closed' })
  await h.advance(-TTL)
  await assert.rejects(h.coordinator.start(input), expired)
  await assert.rejects(h.coordinator.status('p1', 'r1'), { ...notFound, admissionState: 'closed' })
  assert.equal(h.calls.length, 0)
})

test('holds fake model behind fast start', async () => {
  const h = setup()
  const queued = await h.coordinator.start(h.input())
  assert.equal(queued.state, 'queued')
  assert.deepEqual(queued, {
    runId: 'r1', profileId: 'p1', hostEpoch: 'epoch-2', seq: 1, state: 'queued', stage: 'accepted',
    updatedAt: 100, progress: { total: null, processed: 0, succeeded: 0, skipped: 0, retrying: 0, counts: {} },
    usage: null, error: null, expiresAt: null,
  })
  assert.deepEqual(h.markers, [{ runId: 'r1', profileId: 'p1', hostEpoch: 'epoch-2', state: 'queued', updatedAt: 100 }])
  assert.deepEqual(await h.coordinator.status('p1'), queued)
  assert.equal(h.calls.length, 0)
  const { task } = await h.startExecution()
  assert.equal((await h.coordinator.status('p1', 'r1')).state, 'running')
  h.calls[0].context.onProgress({ stage: 'quick', progress: { total: 3, processed: 3 } })
  h.model.resolve(plan())
  await task
  const ready = await h.coordinator.status('p1', 'r1')
  assert.equal(ready.stage, 'preview')
  assert.equal(ready.progress.total, null)
  assert.equal((await h.coordinator.result('p1', 'r1')).planId, 'plan-1')
})

test('passes the exact result and revokes activated authority before terminal marker settlement', async () => {
  const entered = makeDeferred()
  const release = makeDeferred()
  const raw = plan()
  let authority
  let revoked = false
  const h = setup({
    activatePlan: (result, controls) => {
      assert.equal(result, raw)
      authority = controls
      return () => { revoked = true }
    },
    recovery: { write: async ({ state }) => {
      if (state === 'closed') { entered.resolve(); await release.promise }
    } },
  })
  await h.coordinator.start(h.input())
  const { task } = await h.startExecution()
  h.model.resolve(raw)
  await task
  const ready = await h.coordinator.status('p1', 'r1')
  assert.equal(ready.expiresAt, authority.readyAt + TTL)
  assert.doesNotThrow(authority.assertReady)
  const closed = h.coordinator.cancel(releaseInput())
  try {
    await entered.promise
    assert.equal(revoked, true)
    assert.throws(authority.assertReady, isError(409, 'organize-run-not-ready'))
    await assert.rejects(h.coordinator.result('p1', 'r1'), isError(409, 'organize-run-not-ready'))
  } finally {
    release.resolve()
  }
  assert.equal((await closed).state, 'closed')
})

const releaseInput = () => ({ profileId: 'p1', runId: 'r1', action: 'release' })

test('a failed expiry installation revokes activation without ever publishing ready', async () => {
  let revoked = false
  const h = setup({
    activatePlan: () => () => { revoked = true },
    beforeSchedule: (delayMs) => { if (delayMs > 0) throw new Error('scheduler failed') },
  })
  await h.coordinator.start(h.input())
  const { task } = await h.startExecution()
  h.model.resolve(plan())
  await task
  assert.equal(revoked, true)
  assert.equal((await h.coordinator.status('p1', 'r1')).state, 'failed')
  assert.equal(h.logs.some(({ state }) => state === 'ready'), false)
})

test('deduplicates in-flight and ready starts', async () => {
  const markerEntered = makeDeferred()
  const markerWrite = makeDeferred()
  const written = []
  const h = setup({ recovery: { write: (marker) => {
    written.push(marker)
    markerEntered.resolve()
    return markerWrite.promise
  } } })
  const request = h.input()
  const first = h.coordinator.start(request)
  await markerEntered.promise
  const replay = h.coordinator.start({ ...request })
  const wrong = assert.rejects(h.coordinator.start({ ...request, confirmDeep: true }), conflict)
  const competitor = assert.rejects(h.coordinator.start(h.input('r2', { profileId: 'p2' })), busy)
  assert.equal(await h.coordinator.status('p1'), null)
  assert.equal(h.calls.length, 0)
  markerWrite.resolve()
  const [queued, duplicate] = await Promise.all([first, replay, wrong, competitor])
  assert.deepEqual(duplicate, queued)
  assert.equal(written.length, 1)
  const { task } = await h.startExecution()
  assert.equal((await h.coordinator.start(request)).state, 'running')
  h.model.resolve(plan())
  await task
  const ready = await h.coordinator.status('p1', 'r1')
  assert.equal(ready.state, 'ready')
  assert.deepEqual(await h.coordinator.start(request), ready)
  await assert.rejects(h.coordinator.start({ ...request, ticket: 'different' }), conflict)
  await assert.rejects(h.coordinator.start({ ...request, profileId: 'p2' }), conflict)
  await assert.rejects(h.coordinator.status('p2', 'r1'), notFound)
  await assert.rejects(h.coordinator.result('p2', 'r1'), notFound)
  await assert.rejects(h.coordinator.cancel({ ...cancel, profileId: 'p2' }), notFound)
  assert.equal(h.calls.length, 1)
})

test('does not replace consumed or expired tickets', async () => {
  const h = setup()
  const admission = h.issue()
  assert.deepEqual(h.issue(), admission)
  assert.equal(admission.expiresAt, 900_100)
  assert.equal(admission.hostEpoch, 'epoch-2')
  assert.throws(() => h.issue('r1', { docRevision: 5 }), conflict)
  const request = h.input('r1', { admission })
  await h.coordinator.start(request)
  assert.throws(() => h.issue(), conflict)
  await h.coordinator.cancel(cancel)
  assert.equal((await h.coordinator.start(request)).state, 'cancelled')
  const unused = h.input('never-started')
  await h.advance(TTL)
  assert.throws(() => h.issue('never-started'), expired)
  assert.throws(() => h.issue(), expired)
  await assert.rejects(h.coordinator.start(unused), expired)
  await assert.rejects(h.coordinator.start(request), expired)
  assert.equal(h.calls.length, 0)
})

test('does not recheck baseline for an accepted exact replay', async () => {
  let valid = true
  const h = setup({ validateBaseline: () => valid ? undefined : false })
  const request = h.input()
  const first = await h.coordinator.start(request)
  valid = false
  assert.deepEqual(await h.coordinator.start(request), first)
  await h.advance()
  assert.equal(h.calls.length, 0)
  assert.deepEqual((await h.coordinator.status('p1', 'r1')).error, { code: 'organize-stale', stage: 'preflight' })
  assert.equal(h.markers.at(-1).state, 'failed')
})

test('requires confirmation on fixed settings, ignores execution overrides, and checks revision', async () => {
  const checks = []
  const h = setup({ validateBaseline: (input) => {
    checks.push(input)
    return input.docRevision === 4
  } })
  const request = { mode: 'deep', logic: { preset: 'topic' }, modelSelection: { provider: 'fake', model: 'fake-1' } }
  const admission = h.issue('r1', { request, estimate: { totalTokens: 100_001 } })
  request.logic.preset = 'mutated'
  request.modelSelection.model = 'mutated'
  const input = h.input('r1', { admission })
  await assert.rejects(h.coordinator.start(input), isError(409, 'organize-confirm-deep-required'))
  await assert.rejects(h.coordinator.start({ ...input, confirmDeep: true }), isError(409, 'organize-too-large'))
  await assert.rejects(h.coordinator.start(h.input('stale', { docRevision: 3 })), isError(409, 'organize-stale'))
  assert.equal(h.markers.length, 0)
  await h.coordinator.start({ ...input, confirmDeep: true, allowOverLimit: true, mode: 'quick', modelSelection: { model: 'other' } })
  const { task } = await h.startExecution()
  assert.deepEqual(h.calls[0].request, {
    mode: 'deep', logic: { preset: 'topic' }, modelSelection: { provider: 'fake', model: 'fake-1' },
    profileId: 'p1', runId: 'r1', docRevision: 4, confirmDeep: true, allowOverLimit: true,
  })
  assert.deepEqual(checks.slice(0, 2), [{ profileId: 'p1', docRevision: 3 }, { profileId: 'p1', docRevision: 4 }])
  h.model.resolve(plan())
  await task
})

test('checks ticket expiry at acceptance rather than when a request entered the lock', async () => {
  const validationEntered = makeDeferred()
  const validation = makeDeferred()
  const h = setup({ validateBaseline: () => { validationEntered.resolve(); return validation.promise } })
  const start = assert.rejects(h.coordinator.start(h.input()), expired)
  await validationEntered.promise
  await h.advance(TTL)
  validation.resolve()
  await start
  assert.deepEqual(h.markers, [])
  assert.deepEqual(h.calls, [])
})

test('keeps slot during late cancellation', async () => {
  const h = setup()
  const input = h.input()
  await h.coordinator.start(input)
  const { task } = await h.startExecution()
  const pending = await h.coordinator.cancel(cancel)
  assert.equal(pending.state, 'cancelling')
  assert.deepEqual(await h.coordinator.cancel(cancel), pending)
  const { signal, assertCurrent, onProgress } = h.calls[0].context
  assert.equal(signal.aborted, true)
  await assert.rejects(assertCurrent(), { name: 'AbortError' })
  onProgress({ stage: 'validate' })
  assert.deepEqual(await h.coordinator.status('p1', 'r1'), pending)
  const next = h.input('r2', { profileId: 'p2' })
  await assert.rejects(h.coordinator.start(next), busy)
  h.model.resolve(plan('late'))
  await task
  const afterCancel = await h.coordinator.status('p1', 'r1')
  assert.notEqual(afterCancel.state, 'ready')
  assert.equal(afterCancel.state, 'cancelled')
  assert.deepEqual(await h.coordinator.start(input), afterCancel)
  await assert.rejects(h.coordinator.result('p1', 'r1'), isError(409, 'organize-run-not-ready'))
  assert.equal(h.markers.at(-1).state, 'cancelled')
  assert.equal((await h.coordinator.start(next)).state, 'queued')
  assert.equal(h.calls.length, 1)
})

test('expires only 15 minutes after ready', async () => {
  const h = setup()
  const input = h.input()
  await h.coordinator.start(input)
  const { task } = await h.startExecution()
  await h.advance(TTL + 30)
  assert.equal((await h.coordinator.status('p1', 'r1')).state, 'running')
  h.model.resolve(plan())
  await task
  const ready = await h.coordinator.status('p1', 'r1')
  assert.equal(ready.expiresAt, 1_800_130)
  const first = await h.coordinator.result('p1', 'r1')
  assert.deepEqual(first, { ...plan(), runId: 'r1' })
  first.items[0].title = 'changed by reader'
  ready.progress.counts.candidates = 100
  await h.advance(TTL - 1)
  assert.deepEqual(await h.coordinator.result('p1', 'r1'), { ...plan(), runId: 'r1' })
  assert.equal((await h.coordinator.start(input)).seq, ready.seq)
  assert.deepEqual((await h.coordinator.status('p1', 'r1')).progress.counts, {})
  await h.advance(1)
  assert.equal(h.markers.at(-1).state, 'expired')
  assert.equal((await h.coordinator.status('p1', 'r1')).state, 'expired')
  assert.equal(await h.coordinator.status('p1'), null)
  await assert.rejects(h.coordinator.result('p1', 'r1'), isError(409, 'organize-plan-expired'))
  assert.equal((await h.coordinator.start(h.input('r2'))).state, 'queued')
  assert.equal(h.calls.length, 1)
})

test('reports plan expiry if the deadline elapses during result validation', async () => {
  const entered = makeDeferred()
  const baseline = makeDeferred()
  let blockResult = false
  const h = setup({ validateBaseline: () => {
    if (blockResult) { entered.resolve(); return baseline.promise }
  } })
  await h.coordinator.start(h.input())
  const { task } = await h.startExecution()
  h.model.resolve(plan())
  await task
  blockResult = true
  const result = assert.rejects(h.coordinator.result('p1', 'r1'), isError(409, 'organize-plan-expired'))
  await entered.promise
  await h.advance(TTL)
  baseline.resolve(false)
  await result
})

test('does not call execute on marker IO', async () => {
  const h = setup({ recovery: { write: async () => { throw new Error('SYNTHETIC_IO_SECRET') } } })
  await assert.rejects(h.coordinator.start(h.input()), localIO)
  await h.advance()
  assert.equal(h.calls.length, 0)
  assert.equal(await h.coordinator.status('p1'), null)
  assert.equal(h.logs.some(({ event, code }) => event === 'io' && code === 'organize-run-io'), true)
  assert.doesNotMatch(JSON.stringify(h.logs), /SYNTHETIC_IO_SECRET/)
})

test('quarantines the slot on terminal IO without retaining the released preview', async () => {
  const written = []
  const h = setup({ recovery: { write: async (marker) => {
    written.push(marker)
    if (marker.state === 'closed') throw new Error('disk')
  } } })
  await h.coordinator.start(h.input())
  const { task } = await h.startExecution()
  h.model.resolve(plan())
  await task
  await assert.rejects(h.coordinator.cancel(cancel), isError(409, 'organize-run-not-running'))
  await assert.rejects(h.coordinator.cancel(release), localIO)
  const closed = await h.coordinator.status('p1', 'r1')
  assert.equal(closed.state, 'closed')
  assert.equal(closed.error.code, 'organize-run-io')
  assert.deepEqual(await h.coordinator.cancel(release), closed)
  await assert.rejects(h.coordinator.result('p1', 'r1'), isError(409, 'organize-run-not-ready'))
  await assert.rejects(h.coordinator.start(h.input('r2')), localIO)
  assert.deepEqual(written.map(({ state }) => state), ['queued', 'closed'])
})

test('keeps an empty run pollable while its terminal marker is pending', async () => {
  const entered = makeDeferred()
  const write = makeDeferred()
  const h = setup({ recovery: { write: async ({ state }) => {
    if (state === 'empty') { entered.resolve(); await write.promise }
  } } })
  await h.coordinator.start(h.input())
  const { task } = await h.startExecution()
  const running = await h.coordinator.status('p1', 'r1')
  h.model.resolve({ ...plan(null), items: [] })
  await entered.promise
  let started = false
  const next = h.coordinator.start(h.input('r2')).then((snapshot) => { started = true; return snapshot })
  h.calls[0].context.onProgress({ stage: 'validate' })
  assert.deepEqual(await h.coordinator.status('p1', 'r1'), running)
  assert.equal(started, false)
  assert.equal(h.calls.length, 1)
  write.resolve()
  await task
  assert.equal((await next).state, 'queued')
  const empty = await h.coordinator.status('p1', 'r1')
  assert.equal(empty.state, 'empty')
  assert.equal(empty.seq, running.seq + 1)
  assert.equal(empty.error, null)
  await assert.rejects(h.coordinator.result('p1', 'r1'), isError(409, 'organize-run-not-ready'))
})

test('publishes cancelled with IO on the first terminal observation if its marker fails', async () => {
  const entered = makeDeferred()
  const write = makeDeferred()
  const h = setup({ recovery: { write: async ({ state }) => {
    if (state === 'cancelled') { entered.resolve(); await write.promise }
  } } })
  await h.coordinator.start(h.input())
  const { task } = await h.startExecution()
  const cancelling = await h.coordinator.cancel(cancel)
  h.model.resolve(plan('late'))
  await entered.promise
  const blocked = assert.rejects(h.coordinator.start(h.input('r2')), localIO)
  assert.deepEqual(await h.coordinator.status('p1', 'r1'), cancelling)
  await assert.rejects(h.coordinator.result('p1', 'r1'), isError(409, 'organize-run-not-ready'))
  write.reject(new Error('SYNTHETIC_IO_SECRET'))
  await task
  const cancelled = await h.coordinator.status('p1', 'r1')
  assert.deepEqual(cancelled, { ...cancelling, seq: cancelling.seq + 1, state: 'cancelled',
    error: { code: 'organize-run-io', stage: 'preflight' } })
  await blocked
  await h.advance()
  assert.equal(h.calls.length, 1)
})

for (const [action, terminal, code] of [
  ['release', 'closed', 'organize-run-not-ready'],
  ['expiry', 'expired', 'organize-plan-expired'],
]) {
  test(`denies preview during pending ${action} without delaying status`, async () => {
    const entered = makeDeferred()
    const write = makeDeferred()
    const validating = makeDeferred()
    const baseline = makeDeferred()
    let blockResult = false
    const h = setup({
      recovery: { write: async ({ state }) => {
        if (state === terminal) { entered.resolve(); await write.promise }
      } },
      validateBaseline: () => {
        if (blockResult) { validating.resolve(); return baseline.promise }
      },
    })
    await h.coordinator.start(h.input())
    const { task } = await h.startExecution()
    h.model.resolve(plan())
    await task
    const ready = await h.coordinator.status('p1', 'r1')
    blockResult = true
    const earlier = h.coordinator.result('p1', 'r1')
    await validating.promise
    const closing = action === 'release' ? h.coordinator.cancel(release) : h.advance(TTL)
    await entered.promise
    assert.deepEqual(await h.coordinator.status('p1', 'r1'), ready)
    await assert.rejects(h.coordinator.result('p1', 'r1'), isError(409, code))
    baseline.resolve(false)
    await assert.rejects(earlier, isError(409, code))
    write.resolve()
    await closing
    const final = await h.coordinator.status('p1', 'r1')
    assert.equal(final.state, terminal)
    assert.equal(final.seq, ready.seq + 1)
    assert.equal(final.error, null)
    assert.equal(h.calls.length, 1)
  })
}

test('exposes monotone stage and usage snapshots without model or request content', async () => {
  const h = setup()
  const input = h.input()
  await h.coordinator.start(input)
  const { task } = await h.startExecution()
  const { onProgress } = h.calls[0].context
  const usage = { calls: 2, inputTokens: 5, outputTokens: null, totalTokens: null, completeness: 'partial' }
  onProgress({ stage: 'scan', progress: { counts: { candidates: 47 } } })
  onProgress({ stage: 'quick', progress: { total: 3, processed: 2, succeeded: 2, retrying: 1,
    counts: { SYNTHETIC_SESSION_TITLE: 20 } }, usage, raw: 'SYNTHETIC_MODEL_OUTPUT' })
  const latest = await h.coordinator.status('p1', 'r1')
  assert.deepEqual(latest.progress, { total: 3, processed: 2, succeeded: 2, skipped: 0, retrying: 1, counts: { candidates: 47 } })
  assert.deepEqual(latest.usage, usage)
  onProgress({ stage: 'scan', progress: { processed: 1 }, usage: { ...usage, calls: 1 } })
  onProgress({ stage: 'quick', progress: { processed: 1 }, usage: { ...usage, calls: 1 } })
  assert.deepEqual(await h.coordinator.status('p1', 'r1'), latest)
  onProgress({ stage: 'validate' })
  const nextStage = await h.coordinator.status('p1', 'r1')
  assert.ok(nextStage.seq > latest.seq)
  assert.equal(nextStage.progress.total, null)
  assert.deepEqual(nextStage.usage, usage)
  h.model.reject(Object.assign(new Error('SYNTHETIC_MODEL_OUTPUT'), {
    code: 'organize-llm-failed', reason: 'SYNTHETIC_ERROR_REASON',
  }))
  await task
  const failed = await h.coordinator.status('p1', 'r1')
  assert.equal(failed.state, 'failed')
  assert.deepEqual(failed.error, { code: 'organize-llm-failed', stage: 'validate' })
  assert.deepEqual(failed.usage, usage)
  assert.doesNotMatch(JSON.stringify({ failed, logs: h.logs, markers: h.markers }), /SYNTHETIC_|"ticket"/)
  assert.equal(JSON.stringify(h.logs).includes(input.ticket), false)
})

for (const [code, reasons] of [
  ['organize-llm-failed', ['credential', 'sign-in', 'auth', 'quota']],
  ['organize-unavailable', ['no-provider', 'no-cache', 'no-projections', 'no-agent']],
  ['organize-invalid', ['timeBuckets']],
  ['SYNTHETIC_UNKNOWN_CODE', ['SYNTHETIC_UNKNOWN_REASON']],
]) {
  for (const reason of reasons) {
    test(`projects safe worker error metadata: ${reason}`, async () => {
      const h = setup()
      const input = h.input()
      await h.coordinator.start(input)
      const { task } = await h.startExecution()
      h.model.reject(Object.assign(new Error('SYNTHETIC_WORKER_MESSAGE'), { code, reason }))
      await task
      const failed = await h.coordinator.status('p1', 'r1')
      const expectedError = code === 'SYNTHETIC_UNKNOWN_CODE'
        ? { code: 'organize-run-failed', stage: 'preflight' }
        : { code, reason, stage: 'preflight' }
      assert.equal(failed.state, 'failed')
      assert.deepEqual(failed.error, expectedError)
      assert.deepEqual(h.logs.find(({ event, state }) => event === 'state' && state === 'failed')?.error, expectedError)
      const metadata = JSON.stringify({ failed, logs: h.logs, markers: h.markers })
      assert.doesNotMatch(metadata, /SYNTHETIC_/)
      assert.equal(metadata.includes(input.ticket), false)
    })
  }
}

test('does not publish or return a preview for a changed baseline', async () => {
  let valid = true
  const h = setup({ validateBaseline: () => valid })
  await h.coordinator.start(h.input())
  const { task } = await h.startExecution()
  valid = false
  h.model.resolve(plan())
  await task
  assert.equal((await h.coordinator.status('p1', 'r1')).state, 'failed')
  await assert.rejects(h.coordinator.result('p1', 'r1'), isError(409, 'organize-run-not-ready'))

  const second = setup({ validateBaseline: () => valid })
  valid = true
  await second.coordinator.start(second.input())
  const ready = await second.startExecution()
  second.model.resolve(plan())
  await ready.task
  valid = false
  await assert.rejects(second.coordinator.result('p1', 'r1'), isError(409, 'organize-stale'))
  assert.equal((await second.coordinator.status('p1', 'r1')).state, 'ready')
})

test('reports matching interrupted recovery under the new host epoch without accepting an old ticket', async () => {
  const interrupted = makeDeferred()
  const h = setup({ recovery: { load: () => interrupted.promise } })
  const status = h.coordinator.status('p1')
  const old = h.coordinator.start({ profileId: 'p1', runId: 'old', ticket: 'old-ticket', confirmDeep: false, allowOverLimit: false })
  interrupted.resolve({ runId: 'old', profileId: 'p1', hostEpoch: 'epoch-1', state: 'interrupted', updatedAt: 90 })
  await assert.rejects(old, expired)
  const first = await status
  assert.equal(first.hostEpoch, 'epoch-2')
  assert.equal(first.seq, 0)
  assert.equal(first.state, 'interrupted')
  assert.equal(first.updatedAt, 90)
  assert.deepEqual(await h.coordinator.status('p1', 'old'), first)
  assert.equal(await h.coordinator.status('p2'), null)
  await assert.rejects(h.coordinator.status('p2', 'old'), notFound)
  assert.throws(() => h.issue('old'), conflict)
  assert.equal(h.calls.length, 0)
  await h.coordinator.start(h.input('fresh', { profileId: 'p2' }))
  assert.equal(await h.coordinator.status('p1'), null)
})

test('surfaces hydration failure in readers and start without an unhandled rejection', async () => {
  const h = setup({ recovery: { load: async () => { throw new Error('bad recovery') } } })
  await new Promise((resolve) => setImmediate(resolve))
  await assert.rejects(h.coordinator.status('p1'), localIO)
  await assert.rejects(h.coordinator.start(h.input()), localIO)
  assert.equal(h.calls.length, 0)
})

test('finishes durable acceptance racing disposal without dispatch or a replacement claim', async () => {
  const markerEntered = makeDeferred()
  const markerWrite = makeDeferred()
  let disposed = false
  const h = setup({ recovery: {
    write: () => { markerEntered.resolve(); return markerWrite.promise },
    dispose: async () => { disposed = true },
  } })
  const input = h.input()
  const started = h.coordinator.start(input)
  await markerEntered.promise
  const stopping = h.coordinator.dispose()
  assert.equal(disposed, false)
  markerWrite.resolve()
  assert.equal((await started).state, 'queued')
  await stopping
  await h.advance()
  assert.equal(disposed, true)
  assert.equal(h.calls.length, 0)
})

test('dispose fences admission, waits for execution, and retries the same recovery handle', async () => {
  let disposals = 0
  const failure = new Error('claim delete failed')
  const h = setup({ recovery: { dispose: async () => { if (++disposals === 1) throw failure } } })
  const input = h.input()
  const next = h.input('next')
  await h.coordinator.start(input)
  const { task } = await h.startExecution()
  const stop = h.coordinator.dispose()
  assert.equal(h.coordinator.dispose(), stop)
  const rejected = assert.rejects(stop, failure)
  assert.equal(h.calls[0].context.signal.aborted, true)
  await assert.rejects(h.coordinator.start(next), isError(409, 'organize-run-disposed'))
  assert.throws(() => h.issue('new'), isError(409, 'organize-run-disposed'))
  assert.equal(disposals, 0)
  h.model.resolve(plan('late'))
  await task
  await rejected
  assert.equal(disposals, 1)
  assert.deepEqual(h.markers.map(({ state }) => state), ['queued'])
  await assert.rejects(h.coordinator.result('p1', 'r1'), isError(409, 'organize-run-disposed'))
  await h.coordinator.dispose()
  await h.coordinator.dispose()
  assert.equal(disposals, 2)
  await assert.rejects(h.coordinator.start(next), isError(409, 'organize-run-disposed'))
})

test('bounds ticket storage without evicting active claims or live tickets', async () => {
  const h = setup()
  const active = h.input()
  await h.coordinator.start(active)
  const preserved = h.input('preserved')
  for (let index = 0; index < 126; index += 1) h.issue(`other-${index}`)
  assert.throws(() => h.issue('over-cap'), isError(409, 'organize-admission-capacity'))
  await assert.rejects(h.coordinator.start(preserved), busy)
  const { task } = await h.startExecution()
  await h.advance(TTL)
  h.issue('over-cap')
  assert.equal((await h.coordinator.start(active)).state, 'running')
  h.model.resolve(plan())
  await task
})

// The only asynchronous boundaries are controlled dependencies; the deadline
// assertions above never sleep or use wall-clock scheduler time.
