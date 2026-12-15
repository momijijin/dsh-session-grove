// tests/client/organize-dialog.test.js
//
// Core Smart Organize controller entry, modal state machine, failure mapping, lock/epoch/profile guards and architecture invariants.

import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createApi, ORGANIZE_PROTOCOL } from '../../src/client/api.js'
import { createOrganizeLock } from '../../src/client/organize-lock.js'
import { createOrganizeRunCoordinator } from '../../src/host/organize-run-coordinator.js'
import { ORGANIZE_LOCK_KEY } from '../../src/client/state/persistence.js'
import {
  NOW,
  memoryStorage,
  baseDoc,
  okStatus,
  okEstimate,
  settleRun,
  makeRunStatus,
  createFakeLock,
  createPausedHeartbeatFixture,
  createHarness,
  skipFirstUse,
  openAndRefresh,
  estimateForConfirmation,
  startQuick,
  confirmCurrentPrompt,
} from './organize-test-helpers.js'

test('entry is disabled until the status probe loads, then follows the matrix', async () => {
  const harness = createHarness()
  assert.deepEqual(harness.run.getSnapshot().entry, { disabled: true, key: 'organize.entry.checking', params: null })
  await harness.run.refreshStatus()
  assert.deepEqual(harness.run.entry(), { disabled: false, key: null, params: null })
  assert.deepEqual(harness.run.getSnapshot().entry, { disabled: false, key: null, params: null })
})

test('entry explains a disabled config, a missing model and a missing host service', async () => {
  const cases = [
    [{ status: () => ({ ok: false, code: 'organize-disabled' }) }, 'organize.disabled.needsEnable', null],
    [{ status: () => okStatus({ available: false, reason: 'no-llm', counts: null }) }, 'organize.disabled.noLlm', null],
    [
      { status: () => okStatus({ available: false, reason: 'no-registry', counts: null }) },
      'organize.disabled.noService',
      { reason: 'no-registry' },
    ],
    [
      { status: () => okStatus({ available: false, reason: 'profile-unavailable', counts: null }) },
      'organize.disabled.noService',
      { reason: 'profile-unavailable' },
    ],
    [{ status: () => ({ ok: false, code: 'not-json' }) }, 'organize.disabled.noService', { reason: 'no-service' }],
    [{ status: () => ({ ok: false, code: 'io' }) }, 'organize.disabled.noService', { reason: 'io' }],
  ]
  for (const [api, key, params] of cases) {
    const harness = createHarness({ api })
    await harness.run.refreshStatus()
    assert.deepEqual(harness.run.getSnapshot().entry, { disabled: true, key, params })
  }
  const throwing = createHarness()
  throwing.api.organizeStatus = async () => {
    throw new Error('down')
  }
  await throwing.run.refreshStatus()
  assert.equal(throwing.run.getSnapshot().entry.key, 'organize.disabled.noService')
})

test('entry is disabled for a foreign lock, a pending write and a non-ready document', async () => {
  const locked = createHarness()
  locked.lock.held = true
  locked.lock.mine = false
  locked.lock.other = true
  await locked.run.refreshStatus()
  assert.equal(locked.run.entry().key, 'organize.lock.heldByOther')

  const pending = createHarness({ isPending: () => true })
  await pending.run.refreshStatus()
  assert.deepEqual(pending.run.entry(), {
    disabled: true,
    key: 'organize.entry.busy',
    params: null,
  })

  const optimistic = createHarness()
  optimistic.store.dispatch('optimistic-doc', { doc: baseDoc() })
  await optimistic.run.refreshStatus()
  assert.deepEqual(optimistic.run.entry(), {
    disabled: true,
    key: 'organize.entry.busy',
    params: null,
  })

  const loading = createHarness()
  loading.store.dispatch('load-start')
  await loading.run.refreshStatus()
  assert.deepEqual(loading.run.entry(), {
    disabled: true,
    key: 'organize.entry.busy',
    params: null,
  })
})

test('a disabled entry refuses to open; an enabled entry dispatches the organize dialog', async () => {
  const disabled = createHarness({ api: { status: () => okStatus({ available: false, reason: 'no-llm' }) } })
  await disabled.run.refreshStatus()
  assert.equal(disabled.run.open(), false)
  assert.equal(disabled.store.getSnapshot().dialog, null)

  const harness = createHarness()
  await openAndRefresh(harness)
  assert.equal(harness.store.getSnapshot().dialog.kind, 'organize')
  assert.equal(harness.store.getSnapshot().dialog.titleKey, 'organize.title')
  assert.equal(harness.run.getSnapshot().open, true)
})

test('first use is per profile, blocks start and is acknowledged once', async () => {
  const harness = createHarness()
  await openAndRefresh(harness)
  assert.equal(harness.run.getSnapshot().firstUse, true)
  assert.equal(await harness.run.start(), false)
  assert.equal(harness.run.getSnapshot().state, 'idle')
  assert.equal(harness.run.ackFirstUse(), true)
  assert.equal(harness.run.getSnapshot().firstUse, false)
  assert.deepEqual(JSON.parse(harness.storage.getItem('dsh-session-grove.organize.onboarded.v1')), { default: true })
  assert.equal(harness.run.ackFirstUse(), false)
  // A different profile sees its own first-use screen (close first so the next
  // open starts from a fresh dialog).
  assert.equal(harness.run.requestClose(), true)
  harness.store.dispatch('load-success', { doc: baseDoc(), revision: 5, profileId: 'work' })
  await harness.run.refreshStatus()
  assert.equal(harness.run.open(), true)
  assert.equal(harness.run.getSnapshot().firstUse, true)
})

test('estimate/plan failures map to the fixed copy set without new keys', async () => {
  const cases = [
    [{ estimate: () => ({ ok: false, code: 'organize-unavailable', status: 409, reason: 'no-registry' }) }, 'organize.disabled.noService', { reason: 'no-registry' }],
    [{ estimate: () => ({ ok: false, code: 'organize-too-large', status: 409 }) }, 'organize.candidates.tooLarge', null],
    [{ estimate: () => ({ ok: false, code: 'organize-invalid', status: 422, reason: 'logic' }) }, 'organize.failed.body', null],
    [{ estimate: () => ({ ok: false, code: 'organize-disabled', status: 403 }) }, 'organize.disabled.needsEnable', null],
  ]
  for (const [api, key, params] of cases) {
    const harness = createHarness({ api })
    skipFirstUse(harness)
    await openAndRefresh(harness)
    assert.equal(await harness.run.start(), false)
    const snapshot = harness.run.getSnapshot()
    assert.equal(snapshot.state, 'failed')
    assert.equal(snapshot.error.key, key)
    assert.deepEqual(snapshot.error.params, params)
    assert.equal(harness.lock.calls.releases, 1)
  }
})

test('LLM failures map credential/sign-in/auth/quota/parse/partial/unknown reasons', async () => {
  const reasons = [
    ['credential', 'organize.failed.credential'],
    ['sign-in', 'organize.failed.signIn'],
    ['auth', 'organize.failed.auth'],
    ['quota', 'organize.failed.quota'],
    ['format', 'organize.failed.parse'],
    ['empty', 'organize.failed.parse'],
    ['partial', 'organize.failed.partial'],
    ['timeout', 'organize.failed.body'],
    ['aborted', 'organize.failed.body'],
    ['something-unknown', 'organize.failed.body'],
  ]
  for (const [reason, key] of reasons) {
    const harness = createHarness({
      api: { runState: 'failed', runError: { code: 'organize-llm-failed', reason, stage: 'summary' } },
    })
    await startQuick(harness)
    const snapshot = harness.run.getSnapshot()
    assert.equal(snapshot.state, 'failed', reason)
    assert.equal(snapshot.error.key, key, reason)
    assert.equal(snapshot.error.stage, 'summary', reason)
    assert.equal(snapshot.error.params?.reason, reason)
    if (reason === 'partial') {
      assert.deepEqual(snapshot.error.params, { n: 4, reason: 'partial' })
    }
  }
})

test('a truncated LLM failure gets a dedicated message and detail flag', async () => {
  const harness = createHarness({
    api: { runState: 'failed', runError: { code: 'organize-llm-failed', reason: 'truncated', stage: 'cluster' } },
  })
  await startQuick(harness)
  const snapshot = harness.run.getSnapshot()
  assert.equal(snapshot.state, 'failed')
  assert.equal(snapshot.error.key, 'organize.failed.truncated')
  assert.deepEqual(snapshot.error.params, { reason: 'truncated', truncated: true })
  assert.equal(snapshot.error.stage, 'cluster')
})

test('deep organize-too-large falls back to the generic failure body', async () => {
  const harness = createHarness({
    api: { plan: () => ({ ok: false, code: 'organize-too-large', status: 409 }) },
  })
  skipFirstUse(harness)
  await openAndRefresh(harness)
  harness.run.setMode('deep')
  assert.equal(await estimateForConfirmation(harness), true)
  await harness.run.confirm()
  await settleRun()
  assert.equal(harness.run.getSnapshot().state, 'failed')
  assert.equal(harness.run.getSnapshot().error.key, 'organize.failed.body')
})

test('a plan organize-stale returns to the start page with a regenerate hint', async () => {
  const harness = createHarness({
    api: { plan: () => ({ ok: false, code: 'organize-stale', status: 409, docRevision: 6 }) },
  })
  await startQuick(harness)
  const snapshot = harness.run.getSnapshot()
  assert.equal(snapshot.state, 'failed')
  assert.equal(snapshot.error.key, 'organize.apply.stale')
  assert.equal(snapshot.error.code, 'organize-stale')
  assert.equal(snapshot.error.stage, 'preview')
})

test('reopening a rejected or detached run is observation, not another admission', async () => {
  const h = createHarness({ api: { runState: 'running' } })
  await startQuick(h)
  const start = h.api.calls.find((call) => call.name === 'start')
  assert.equal(h.run.requestClose(), true)
  assert.equal(h.run.open(), true)
  await settleRun()
  assert.equal(h.run.getSnapshot().run.runId, start.payload.runId)
  assert.equal(await h.run.start(), false)
  assert.equal(h.api.calls.filter((call) => call.name === 'start').length, 1)
})

test('applyEpoch closes the dialog, clears plan/undo and releases the lock', async () => {
  const harness = createHarness()
  await startQuick(harness)
  await harness.run.apply()
  assert.notEqual(harness.undo.getSnapshot(), null)
  harness.run.applyEpoch()
  const snapshot = harness.run.getSnapshot()
  assert.equal(snapshot.state, 'idle')
  assert.equal(snapshot.open, false)
  assert.equal(snapshot.plan, null)
  assert.equal(harness.store.getSnapshot().dialog, null)
  assert.equal(harness.lock.calls.releases, 1, 'the editor was already released by apply')
  assert.equal(harness.undo.getSnapshot(), null)
})

test('dispose releases the lock and unsubscribes from the store', async () => {
  const harness = createHarness()
  await startQuick(harness)
  harness.run.dispose()
  assert.equal(harness.lock.calls.releases, 1)
  const before = harness.run.getSnapshot()
  harness.store.dispatch('load-start')
  assert.equal(harness.run.getSnapshot(), before, 'no store publish after dispose')
  assert.equal(harness.run.open(), false)
})

test('subscribe notifies on controller changes and returns an unsubscribe', async () => {
  const harness = createHarness()
  skipFirstUse(harness)
  const seen = []
  const unsubscribe = harness.run.subscribe((snapshot) => seen.push(snapshot.state))
  await openAndRefresh(harness)
  assert.equal(await estimateForConfirmation(harness), true)
  assert.ok(seen.includes('confirming'))
  assert.equal(await harness.run.confirm(), true)
  await settleRun()
  assert.ok(seen.includes('idle'))
  assert.ok(seen.includes('ready'))
  unsubscribe()
  const count = seen.length
  harness.run.setMode('deep')
  assert.equal(seen.length, count)
})

test('a stolen expired lock notifies once and a failed acquire keeps the failure page', async () => {
  const stolen = createHarness({ lock: createFakeLock({ steal: true }) })
  await startQuick(stolen)
  assert.equal(stolen.calls.notify[0].message, 'organize.lock.crashed')

  const denied = createHarness({ lock: createFakeLock({ acquire: () => false }) })
  skipFirstUse(denied)
  await openAndRefresh(denied)
  assert.equal(await denied.run.start(), false)
  const snapshot = denied.run.getSnapshot()
  assert.equal(snapshot.state, 'failed')
  assert.equal(snapshot.error.key, 'organize.run.editorUnavailable')
})

test('regenerating an existing preview first confirms release and does not automatically post', async () => {
  const h = createHarness()
  await startQuick(h)
  assert.equal(h.run.requestClose(), true)
  assert.equal(h.run.open(), true)
  await settleRun()
  h.store.dispatch('doc', { doc: { ...baseDoc(), revision: 6 }, revision: 6 })
  assert.equal(h.run.getSnapshot().localSetup, false)
  assert.equal(h.run.getSnapshot().canRegenerate, true)
  assert.equal(h.run.regenerate(), true)
  assert.equal(h.run.getSnapshot().cancelPrompt, 'release')
  assert.equal(h.api.calls.filter((call) => call.name === 'start').length, 1)
  h.lock.held = h.lock.other = true
  assert.equal(await confirmCurrentPrompt(h.run), false)
  assert.equal(h.api.calls.some(({ name }) => name === 'stop'), false)
  assert.equal(h.run.getSnapshot().canRegenerate, false)
  h.lock.held = h.lock.other = false
  assert.equal(h.run.regenerate(), true)
  assert.equal(await confirmCurrentPrompt(h.run), true)
  await settleRun()
  assert.equal(h.run.getSnapshot().open, true)
  assert.equal(h.run.getSnapshot().state, 'idle')
  assert.equal(h.api.calls.filter((call) => call.name === 'start').length, 1)
  assert.equal(await estimateForConfirmation(h), true)
  assert.equal(await h.run.confirm(), true)
  await settleRun()
  const posts = h.api.calls.filter((call) => call.name === 'start')
  assert.equal(posts.length, 2)
  assert.notEqual(posts[0].payload.runId, posts[1].payload.runId)
})

test('a read-only stale preview can be deferred or discarded but cannot regenerate', async () => {
  const lock = createFakeLock()
  lock.held = lock.other = true
  const target = { profileId: 'default', runId: 'foreign' }
  const h = createHarness({ lock, api: {
    runStatus: () => ({ ok: true, status: 200, run: makeRunStatus(target, 'ready') }),
    stop: () => ({ ok: true, status: 200, run: makeRunStatus(target, 'closed', 2) }),
  } })
  const stops = () => h.api.calls.filter(({ name }) => name === 'stop').map(({ payload }) => payload)
  assert.equal(h.run.open({ observeOnly: true }), true)
  await settleRun()
  h.store.dispatch('doc', { doc: { ...baseDoc(), revision: 6 }, revision: 6 })
  const stale = h.run.getSnapshot()
  assert.equal(stale.state, 'ready')
  assert.ok(stale.preview.warnings.some(({ key }) => key === 'organize.warning.revision'))
  assert.equal(stale.canRegenerate, false)
  assert.equal(await h.run.regenerate(), false)
  assert.equal(h.run.requestStop('regenerate'), false)
  assert.equal(await h.run.confirmCancel(), false)
  assert.equal(h.run.getSnapshot().plan.planId, stale.plan.planId)
  assert.deepEqual(stops(), [])

  assert.equal(h.run.deferPreview(), true)
  assert.equal(h.run.getSnapshot().open, false)
  assert.deepEqual(stops(), [])
  lock.held = lock.other = false
  assert.equal(h.run.open({ observeOnly: true }), true)
  await settleRun()
  assert.equal(h.run.getSnapshot().canRegenerate, false)
  assert.equal(await h.run.regenerate(), false)
  assert.equal(h.run.requestDismiss(), true)
  assert.equal(await confirmCurrentPrompt(h.run), true)
  assert.equal(h.run.getSnapshot().open, false)
  assert.deepEqual(stops(), [{ ...target, action: 'release', hostEpoch: 'host-fixture', planId: 'plan-1',
    draftRevision: 0, applyRevision: 0, expectedState: 'ready' }])
})

test('an unavailable status blocks start before any HTTP/mutation', async () => {
  const harness = createHarness({ api: { status: () => okStatus({ available: false, reason: 'no-agent' }) } })
  await harness.run.refreshStatus()
  assert.equal(harness.run.open(), false)
  assert.equal(await harness.run.start(), false)
  assert.equal(harness.api.calls.filter((call) => call.name !== 'status').length, 0)
  assert.equal(harness.calls.flush, 0)
  assert.equal(harness.lock.calls.acquires, 0)
})

test('loses start ACK but reads the same job without re-posting it', async () => {
  const harness = createHarness({ api: { start: () => ({ ok: false, code: 'network' }) } })
  await startQuick(harness)
  const posts = harness.api.calls.filter((call) => call.name === 'start')
  const reads = harness.api.calls.filter((call) => call.name === 'run-status' && call.payload.runId)
  assert.equal(posts.length, 1)
  assert.deepEqual(reads[0].payload, { profileId: 'default', runId: posts[0].payload.runId })
  assert.equal(harness.run.getSnapshot().plan.planId, 'plan-1')
  assert.equal(harness.run.getSnapshot().error, null)
  assert.equal(harness.api.calls.filter((call) => call.name === 'result').length, 1)
  harness.run.dispose()
})

test('a held start response does not block reads of the accepted run', async () => {
  const h = createHarness({ api: { start: () => new Promise(() => {}) } })
  skipFirstUse(h)
  await openAndRefresh(h)
  assert.equal(await estimateForConfirmation(h), true)
  void h.run.confirm()
  assert.equal(await h.run.confirm(), false, 'a second click while the first POST is held must not send')
  await settleRun()
  assert.equal(h.run.getSnapshot().state, 'ready')
  assert.equal(h.api.calls.filter((call) => call.name === 'start').length, 1)
  assert.equal(h.api.calls.filter((call) => call.name === 'result').length, 1)
})

test('an uncertain start needs authoritative named not-found and manual replay of the same HTTP bytes', async (t) => {
  const clock = createPausedHeartbeatFixture()
  const h = createHarness({ ...clock, api: {
    runStatus: (input) => input.runId ? { ok: false, status: 404, code: 'organize-run-not-found', admissionState: 'unconsumed' } : { ok: true, status: 200, run: null },
  } })
  t.after(() => h.run.dispose())
  const bodies = []
  h.api.organizeStart = createApi({ fetchImpl: async (_url, init) => {
    bodies.push(Buffer.from(init.body, 'utf8'))
    throw new TypeError('start response lost')
  } }).organizeStart
  skipFirstUse(h)
  await openAndRefresh(h)
  assert.equal(await estimateForConfirmation(h), true)
  assert.equal(bodies.length, 0)
  assert.equal(await h.run.confirm(), true)
  await settleRun()
  assert.equal(h.run.getSnapshot().state, 'retry-admission')
  assert.equal(clock.lock.ownsEditor(), true)
  clock.advance(60_001)
  assert.equal(clock.lock.ownsEditor(), false)
  assert.equal(clock.lock.getSnapshot().other, false)
  assert.equal(h.run.adjust(), false)
  assert.equal(await h.run.start(), false)
  assert.equal(h.run.setLogic({ preset: 'topic' }), false)
  assert.equal(bodies.length, 1)
  assert.deepEqual(JSON.parse(bodies[0]), {
    protocol: ORGANIZE_PROTOCOL, profileId: 'default', runId: 'orgRun-1',
    ticket: 'admission-secret', confirmDeep: false, allowOverLimit: false,
  })
  assert.equal(await h.run.confirm(), true)
  assert.equal(clock.lock.ownsEditor(), true)
  assert.equal(bodies.length, 2)
  assert.deepEqual(bodies[1], bodies[0])
  assert.equal(h.api.calls.filter(({ name }) => name === 'estimate').length, 1)
})

test('an inconclusive status cannot unlock either exact replay or replacement admission', async () => {
  const h = createHarness({ api: {
    start: () => ({ ok: false, code: 'network' }),
    runStatus: (input) => input.runId ? { ok: false, code: 'not-json', status: 404 } : { ok: true, status: 200, run: null },
  } })
  await startQuick(h)
  assert.notEqual(h.run.getSnapshot().state, 'retry-admission')
  assert.equal(await h.run.confirm(), false)
  assert.equal(await h.run.start(), false)
  assert.equal(h.api.calls.filter((call) => call.name === 'start').length, 1)
})

test('dispose does not cancel and explicit cancel does', async () => {
  const harness = createHarness({ api: { runState: 'running' } })
  await startQuick(harness)
  assert.equal(harness.run.getSnapshot().run.state, 'running')
  assert.equal(harness.run.requestClose(), true)
  assert.equal(harness.api.calls.some((call) => call.name === 'stop'), false)
  assert.equal(harness.run.open(), true)
  await settleRun()
  assert.equal(harness.run.requestStop(), true)
  assert.equal(await confirmCurrentPrompt(harness.run), true)
  assert.deepEqual(harness.api.calls.find((call) => call.name === 'stop').payload, {
    profileId: 'default', runId: harness.api.calls.find((call) => call.name === 'start').payload.runId, hostEpoch: 'host-fixture', action: 'cancel',
  })
  await settleRun()
  assert.equal(harness.run.getSnapshot().run.state, 'cancelling')
  harness.run.dispose()
  assert.equal(harness.api.calls.filter((call) => call.name === 'stop').length, 1)
})

test('no ticket after reload requires fresh confirmation even for quick mode', async () => {
  const old = createHarness({ api: {
    start: () => ({ ok: false, code: 'network' }),
    runStatus: (input) => input.runId ? { ok: false, code: 'network' } : { ok: true, status: 200, run: null },
  } })
  await startQuick(old)
  old.run.dispose()
  const next = createHarness({ storage: old.storage })
  await openAndRefresh(next)
  assert.equal(next.run.getSnapshot().state, 'missing')
  assert.equal(await next.run.start(), true)
  assert.equal(next.run.getSnapshot().state, 'confirming')
  assert.equal(next.run.adjust(), true)
  assert.equal(await next.run.confirm(), false)
  assert.equal(await next.run.start(), true)
  assert.equal(next.run.getSnapshot().state, 'confirming', 'returning to setup keeps the fresh-confirm constraint')
  assert.equal(next.api.calls.some((call) => call.name === 'start'), false)
})

for (const expiry of ['local', 'host']) {
  test(`mandatory fresh confirmation survives ${expiry} ticket expiry after returning to setup`, async () => {
    const old = createHarness({ api: {
      start: () => ({ ok: false, code: 'network' }),
      runStatus: ({ runId }) => runId ? { ok: false, code: 'network' } : { ok: true, status: 200, run: null },
    } })
    await startQuick(old)
    old.run.dispose()

    let now = NOW
    let rejectedId = null
    let accepted = null
    const next = createHarness({ storage: old.storage, now: () => now, api: {
      estimate: ({ runId }) => okEstimate({ admission: { token: `ticket-${runId}`, expiresAt: now + 2000, hostEpoch: 'host-fixture' } }),
      start(input) {
        if (expiry === 'host' && rejectedId === null) {
          rejectedId = input.runId
          return { ok: false, status: 409, code: 'organize-admission-expired' }
        }
        accepted = makeRunStatus(input, 'ready')
        return { ok: true, status: 202, run: accepted }
      },
      runStatus({ runId }) {
        if (runId && accepted?.runId === runId) return { ok: true, status: 200, run: accepted }
        if (runId) return { ok: false, status: 404, code: 'organize-run-not-found', admissionState: runId === rejectedId ? 'unconsumed' : 'closed' }
        return { ok: true, status: 200, run: null }
      },
    } })
    assert.equal(await next.run.start(), false)
    await openAndRefresh(next)
    const posts = () => next.api.calls.filter(({ name }) => name === 'start').map(({ payload }) => payload)
    assert.equal(next.run.getSnapshot().state, 'missing')
    assert.equal(await next.run.start(), true)
    assert.equal(next.run.getSnapshot().state, 'confirming')
    assert.equal(next.run.adjust(), true)
    assert.equal(await next.run.start(), true)
    assert.equal(next.run.getSnapshot().state, 'confirming')
    assert.equal(posts().length, 0)
    if (expiry === 'local') now += 2000
    assert.equal(await next.run.confirm(), false)
    await settleRun()
    assert.equal(next.run.getSnapshot().error?.code, 'organize-admission-expired')
    const refusedPosts = posts()
    assert.equal(refusedPosts.length, expiry === 'host' ? 1 : 0)
    assert.equal(await next.run.start(), true)
    assert.equal(next.run.getSnapshot().state, 'confirming')
    assert.deepEqual(posts(), refusedPosts, 'retry must wait for confirmation of the replacement ticket')
    assert.equal(await next.run.confirm(), true)
    await settleRun()
    assert.equal(next.run.getSnapshot().state, 'ready')
    assert.deepEqual(posts().map(({ ticket }) => ticket), expiry === 'host'
      ? ['ticket-orgRun-2', 'ticket-orgRun-3'] : ['ticket-orgRun-3'])
  })
}

test('a foreign editor and disabled capability never block read-only discovery', async () => {
  const lock = createFakeLock()
  lock.held = lock.other = true
  const h = createHarness({ storage: null, lock, api: {
    status: () => okStatus({ enabled: false, available: false }),
    runStatus: (input) => ({ ok: true, status: 200, run: makeRunStatus({ ...input, runId: 'foreign' }, 'ready') }),
  } })
  await h.run.refreshStatus()
  assert.equal(h.run.entry().disabled, true)
  assert.equal(h.run.open({ observeOnly: true }), true)
  await settleRun()
  assert.equal(h.run.getSnapshot().state, 'ready')
  assert.equal(h.run.getSnapshot().canEdit, false)
  assert.equal(h.run.toggleItem('s-high'), false)
  assert.equal(await h.run.apply(), false)
  assert.equal(h.lock.calls.acquires, 0)
  lock.held = lock.other = false
  assert.equal(await h.run.claimEditor(), true)
  assert.equal(h.run.toggleItem('s-high'), true)
})

test('budget failures use specific codes and retain terminal usage, even on cancelled', async () => {
  const h = createHarness({ api: { runState: 'cancelled', runError: {
    code: 'organize-too-large', reason: 'model-budget-exceeded', stage: 'cluster',
  } } })
  await startQuick(h)
  assert.equal(h.run.getSnapshot().state, 'cancelled')
  assert.equal(h.run.getSnapshot().error.key, 'organize.failed.budgetExceeded')
  assert.equal(h.run.getSnapshot().error.stage, 'cluster')
  assert.equal(h.run.getSnapshot().usage.completeness, 'reported')
  assert.equal(h.api.calls.filter((call) => call.name === 'start').length, 1)
  const noBudget = createHarness({ api: { estimate: () => ({
    ok: false, code: 'organize-unavailable', reason: 'model-budget-unavailable',
  }) } })
  await startQuick(noBudget)
  assert.equal(noBudget.run.getSnapshot().error.key, 'organize.failed.budgetUnavailable')
  assert.equal(noBudget.api.calls.some((call) => call.name === 'start'), false)
})

test('review fix: opaque POST 404 and detach never unlock a replacement admission', async () => {
  let finishPost
  let finishRead
  let named = 0
  const gone = { ok: false, status: 404, code: 'organize-run-not-found', admissionState: 'unconsumed' }
  const h = createHarness({ api: {
    start: () => new Promise((resolve) => { finishPost = resolve }),
    runStatus: ({ runId }) => runId
      ? (++named === 1 ? gone : new Promise((resolve) => { finishRead = resolve }))
      : { ok: true, status: 200, run: null },
  } })
  skipFirstUse(h)
  await openAndRefresh(h)
  assert.equal(await estimateForConfirmation(h), true)
  const posting = h.run.confirm()
  await settleRun()
  assert.equal(h.run.requestClose(), true)
  assert.equal(h.run.open(), true)
  await settleRun()
  assert.equal(h.run.getSnapshot().canStart, false, 'the still-open POST is pinned across detach')
  assert.equal(await h.run.start(), false)
  assert.equal(h.run.getSnapshot().state === 'retry-admission', false)
  finishPost({ ok: false, status: 404, code: 'not-json' })
  await posting
  await settleRun()
  assert.equal(await h.run.start(), false, 'opaque 404 and a held named GET are not authority')
  assert.equal(h.run.getSnapshot().state === 'retry-admission', false)
  finishRead(gone)
  await settleRun()
  finishRead(gone)
  await settleRun()
  assert.equal(h.run.getSnapshot().state, 'retry-admission')
  assert.equal(await h.run.start(), false)
  const original = h.api.calls.find((call) => call.name === 'start').payload
  void h.run.confirm()
  await settleRun()
  const posts = h.api.calls.filter((call) => call.name === 'start')
  assert.equal(posts.length, 2)
  assert.deepEqual(posts[1].payload, original)
  assert.equal([...h.storage.map.values()].join(' ').includes(original.ticket), false)
})

test('review fix: fatal status preserves last real progress but exposes read failure', async () => {
  let callback
  let at = NOW
  let started = false
  let reads = 0
  const h = createHarness({ now: () => at, timers: {
    setTimeout(fn) { callback = fn; return fn }, clearTimeout() {},
  }, api: {
    start: (input) => { started = true; return { ok: true, status: 202, run: makeRunStatus(input, 'queued', 0) } },
    runStatus: (input) => started
      ? (++reads === 1 ? { ok: true, status: 200, run: makeRunStatus(input, 'running') } : { ok: false, status: 403, code: 'fence-unavailable' })
      : { ok: true, status: 200, run: null },
  } })
  await startQuick(h)
  at += 2000
  callback()
  await settleRun()
  const snapshot = h.run.getSnapshot()
  assert.equal(snapshot.state, 'running')
  assert.equal(snapshot.run.progress.processed, 4)
  assert.equal(snapshot.connection, 'unavailable')
  assert.equal(snapshot.statusError.code, 'fence-unavailable')
  assert.equal(snapshot.error, null)
})

test('review fix: profile change neutralizes capabilities before the new probe settles', async () => {
  const h = createHarness()
  await h.run.refreshStatus()
  h.api.handlers.status = () => new Promise(() => {})
  h.store.dispatch('load-success', { doc: baseDoc(), revision: 5, profileId: 'work' })
  assert.equal(h.run.getSnapshot().capability.loaded, false)
  assert.equal(h.run.entry().disabled, true)
})

test('T5 round 2: returning A to B to A can manually replay the originally packed admission only', async () => {
  const h = createHarness({ api: {
    start: () => ({ ok: false, code: 'not-json', status: 404 }),
    runStatus: ({ runId }) => runId
      ? { ok: false, status: 404, code: 'organize-run-not-found', admissionState: 'unconsumed' }
      : { ok: true, status: 200, run: null },
  } })
  await startQuick(h)
  const original = h.api.calls.find(({ name }) => name === 'start').payload
  h.store.dispatch('load-success', { doc: baseDoc(), revision: 5, profileId: 'work' })
  await h.run.refreshStatus()
  assert.equal(h.run.open(), true)
  await settleRun()
  assert.equal(h.run.getSnapshot().canStart, false)
  h.store.dispatch('load-success', { doc: baseDoc(), revision: 5, profileId: 'default' })
  await openAndRefresh(h)
  assert.equal(h.run.getSnapshot().state, 'retry-admission')
  assert.equal(await h.run.start(), false)
  await h.run.confirm()
  await settleRun()
  assert.deepEqual(h.api.calls.filter(({ name }) => name === 'start').map(({ payload }) => payload), [original, original])
  assert.equal(h.api.calls.filter(({ name }) => name === 'estimate').length, 1)
})

test('T5 round 2: late definitive A rejection republishes open B without A error', async () => {
  let rejectA
  const h = createHarness({ api: {
    start: () => new Promise((resolve) => { rejectA = resolve }),
    runStatus: () => ({ ok: true, status: 200, run: null }),
  } })
  skipFirstUse(h)
  h.storage.setItem('dsh-session-grove.organize.onboarded.v1', JSON.stringify({ default: true, work: true }))
  await openAndRefresh(h)
  assert.equal(await estimateForConfirmation(h), true)
  const posting = h.run.confirm()
  await settleRun()
  h.store.dispatch('load-success', { doc: baseDoc(), revision: 5, profileId: 'work' })
  await openAndRefresh(h)
  assert.equal(h.run.getSnapshot().canStart, false)
  rejectA({ ok: false, status: 409, code: 'organize-stale' })
  await posting
  assert.equal(h.run.getSnapshot().canStart, true)
  assert.equal(h.run.getSnapshot().error, null)
  assert.equal(h.api.calls.filter(({ name }) => name === 'start').length, 1)
})

for (const admissionState of [undefined, 'bogus', 'accepting', 'unconsumed']) {
  test(`T5 round 2: cold reload cannot replace an unresolved ID (${admissionState})`, async () => {
    const storage = memoryStorage()
    const original = { profileId: 'default', runId: 'previous-window' }
    if (admissionState === 'unconsumed') {
      storage.setItem('dsh-session-grove.organize.admission.v1', JSON.stringify(original))
      const otherObservation = { profileId: 'default', runId: 'advisory-overwrite' }
      storage.setItem('dsh-session-grove.organize.run.v1', JSON.stringify(otherObservation))
    } else storage.setItem('dsh-session-grove.organize.run.v1', JSON.stringify(original))
    const h = createHarness({ storage, api: { runStatus: ({ runId }) => runId
      ? { ok: false, status: 404, code: 'organize-run-not-found', admissionState }
      : { ok: true, status: 200, run: null },
    } })
    skipFirstUse(h)
    await openAndRefresh(h)
    assert.equal(h.run.getSnapshot().canStart, false)
    assert.equal(await h.run.start(), false)
    assert.equal(h.run.getSnapshot().state === 'retry-admission', false)
    assert.deepEqual(h.api.calls.filter(({ name }) => name === 'run-status').map(({ payload }) => payload), [
      { profileId: 'default', runId: 'previous-window' },
    ])
  })
}

for (const refusal of [
  { ok: false, status: 409, code: 'organize-run-busy' },
  { ok: false, status: 409, code: 'organize-stale' },
  { ok: false, status: 403, code: 'organize-disabled' },
]) {
  test(`T5 round 3: replay ${refusal.code} cannot discharge the earlier unsettled host delivery`, async () => {
    const originalIngress = Promise.withResolvers()
    const originalRegistered = Promise.withResolvers()
    let original
    let active
    let posts = 0
    const h = createHarness({ api: {
      start(input) {
        if (++posts > 1) return refusal
        original = input
        void originalIngress.promise.then(() => {
          active = makeRunStatus(input, 'running')
          originalRegistered.resolve()
        })
        return { ok: false, code: 'network' }
      },
      runStatus({ profileId, runId }) {
        if (active?.profileId === profileId && (!runId || active.runId === runId)) return { ok: true, status: 200, run: active }
        if (runId) return { ok: false, status: 404, code: 'organize-run-not-found', admissionState: 'unconsumed' }
        return { ok: true, status: 200, run: null }
      },
    } })
    h.storage.setItem('dsh-session-grove.organize.onboarded.v1', JSON.stringify({ default: true, work: true }))
    await openAndRefresh(h)
    assert.equal(await estimateForConfirmation(h), true)
    assert.equal(await h.run.confirm(), true)
    await settleRun()
    assert.equal(h.run.getSnapshot().state, 'retry-admission')
    await h.run.confirm()
    await settleRun()
    h.store.dispatch('load-success', { doc: baseDoc(), revision: 5, profileId: 'work' })
    await openAndRefresh(h)
    assert.equal(h.run.getSnapshot().canStart, false, 'a different POST attempt cannot prove the original will not land')
    assert.deepEqual(JSON.parse(h.storage.getItem('dsh-session-grove.organize.admission.v1')), {
      profileId: 'default', runId: original.runId,
    })
    assert.equal(await h.run.start(), false)
    originalIngress.resolve()
    await originalRegistered.promise
    h.store.dispatch('load-success', { doc: baseDoc(), revision: 5, profileId: 'default' })
    await openAndRefresh(h)
    assert.equal(h.run.getSnapshot().run.runId, original.runId)
    assert.equal(h.storage.getItem('dsh-session-grove.organize.admission.v1'), null)
    assert.deepEqual(h.api.calls.filter(({ name }) => name === 'start').map(({ payload }) => payload), [original, original])
  })
}

test('T5 round 3: exact replay sees real coordinator busy while original is still before ingress', async (t) => {
  const ingress = Promise.withResolvers()
  let original
  let deliveries = 0
  const coordinator = createOrganizeRunCoordinator({
    hostEpoch: 'host-fixture', now: () => NOW, validateBaseline: () => true,
    recovery: { load: async () => null, write: async () => 'written', dispose: async () => {} },
    schedule: () => () => {}, execute: () => assert.fail('no worker dispatch in this fixture'),
  })
  t.after(() => coordinator.dispose())
  const issue = (input) => coordinator.issue({
    profileId: input.profileId, runId: input.runId, docRevision: 5, request: { mode: 'quick' }, estimate: { totalTokens: 10 },
  })
  const failed = (error) => ({ ok: false, code: error.code, status: error.status, admissionState: error.admissionState })
  const h = createHarness({ api: {
    estimate: (input) => ({ ...okEstimate(), admission: issue(input) }),
    async start(input) {
      deliveries += 1
      if (deliveries === 1) {
        original = ingress.promise.then(() => coordinator.start(input))
        return { ok: false, code: 'network' }
      }
      try { return { ok: true, status: 202, run: await coordinator.start(input) } } catch (error) { return failed(error) }
    },
    async runStatus({ profileId, runId }) {
      try { return { ok: true, status: 200, run: await coordinator.status(profileId, runId) } } catch (error) { return failed(error) }
    },
  } })
  h.storage.setItem('dsh-session-grove.organize.onboarded.v1', JSON.stringify({ default: true, work: true }))
  await openAndRefresh(h)
  assert.equal(await estimateForConfirmation(h), true)
  assert.equal(await h.run.confirm(), true)
  await settleRun()
  assert.equal(h.run.getSnapshot().state, 'retry-admission')
  const competitor = { profileId: 'third-profile', runId: 'competitor' }
  const ticket = issue(competitor).token
  assert.equal((await coordinator.start({ ...competitor, ticket, confirmDeep: false, allowOverLimit: false })).state, 'queued')
  assert.equal(await h.run.confirm(), false)
  await settleRun()
  h.store.dispatch('load-success', { doc: baseDoc(), revision: 5, profileId: 'work' })
  await openAndRefresh(h)
  assert.equal(h.run.getSnapshot().canStart, false)
  assert.ok(h.storage.getItem('dsh-session-grove.organize.admission.v1'))
  await coordinator.cancel({ ...competitor, hostEpoch: 'host-fixture', action: 'cancel' })
  ingress.resolve()
  assert.equal((await original).state, 'queued')
  h.store.dispatch('load-success', { doc: baseDoc(), revision: 5, profileId: 'default' })
  await openAndRefresh(h)
  assert.equal(h.run.getSnapshot().run.state, 'queued')
  assert.equal(h.storage.getItem('dsh-session-grove.organize.admission.v1'), null)
  assert.equal(deliveries, 2)
})

test('T5 round 3: definitive named closure can retire a hung first POST but needs fresh explicit confirmation', async () => {
  const acknowledgment = Promise.withResolvers()
  const h = createHarness({ api: {
    start: () => acknowledgment.promise,
    runStatus: ({ runId }) => runId
      ? { ok: false, status: 404, code: 'organize-run-not-found', admissionState: 'closed' }
      : { ok: true, status: 200, run: null },
  } })
  skipFirstUse(h)
  await openAndRefresh(h)
  assert.equal(await estimateForConfirmation(h), true)
  const posting = h.run.confirm()
  await settleRun()
  assert.equal(h.run.getSnapshot().state, 'missing')
  assert.equal(h.storage.getItem('dsh-session-grove.organize.admission.v1'), null)
  assert.equal(await h.run.confirm(), false)
  assert.equal(await estimateForConfirmation(h), true)
  assert.equal(h.api.calls.filter(({ name }) => name === 'start').length, 1)
  acknowledgment.resolve({ ok: false, status: 409, code: 'organize-admission-expired' })
  assert.equal(await posting, false)
  assert.equal(h.run.getSnapshot().state, 'confirming')
})

test('foreign editor disables confirmation while returning keeps local setup', async () => {
  const h = createHarness()
  skipFirstUse(h)
  await openAndRefresh(h)
  assert.equal(await estimateForConfirmation(h), true)
  h.lock.mine = false
  h.lock.other = true
  await h.run.refreshStatus()
  assert.equal(h.run.getSnapshot().editorBlocked, true)
  assert.equal(h.run.getSnapshot().canConfirm, false)
  assert.equal(await h.run.confirm(), false)
  assert.equal(h.api.calls.filter(({ name }) => name === 'start').length, 0)
  assert.equal(h.run.adjust(), true)
  assert.equal(h.run.getSnapshot().state, 'idle')
})

test('a foreign profile occupying the host exposes busy without preview metadata or mutations', async () => {
  const h = createHarness({ api: { runStatus: () => ({ ok: false, status: 409, code: 'organize-run-busy' }) } })
  skipFirstUse(h)
  await openAndRefresh(h)
  const found = h.run.getSnapshot()
  assert.deepEqual(found.statusError, { code: 'organize-run-busy', key: 'organize.run.busy' })
  assert.equal(found.run, null)
  assert.equal(found.canStart, false)
  assert.equal(found.canDismiss, true)
  assert.equal(await h.run.start(), false)
  assert.equal(h.run.requestDismiss(), true)
  assert.equal(h.api.calls.every(({ name }) => ['status', 'run-status'].includes(name)), true)
})

test('the controller module is React-free and only the lock key is read from storage helpers', () => {
  const source = readFileSync(new URL('../../src/client/organize-run.js', import.meta.url), 'utf8')
  assert.equal(/from 'react'/.test(source), false)
  assert.equal(source.includes('localStorage'), false)
  assert.match(source, /from '\.\.\/core\/organize-canonical\.js'/)
  assert.match(source, /from '\.\/state\/persistence\.js'/)
  assert.equal(ORGANIZE_LOCK_KEY.includes('organize.lock'), true)
})

test('degraded single-window organize lock under blocked storage completes full organize flow', async () => {
  const blockedStorage = {
    getItem: () => { throw new Error('storage-blocked') },
    setItem: () => { throw new Error('storage-blocked') },
    removeItem: () => { throw new Error('storage-blocked') },
  }
  const lock = createOrganizeLock({
    storage: blockedStorage,
    now: () => NOW,
    wait: async () => {},
    random: () => 0,
    uuid: (prefix) => `${prefix}-degraded`,
    setIntervalImpl: () => ({ unref: () => {} }),
    clearIntervalImpl: () => {},
    windowRef: {},
    documentRef: {},
  })
  const harness = createHarness({ storage: blockedStorage, lock })
  await openAndRefresh(harness)
  assert.equal(harness.run.getSnapshot().firstUse, true)
  assert.equal(harness.run.ackFirstUse(), true)
  assert.equal(await estimateForConfirmation(harness), true)
  assert.equal(lock.ownsEditor(), true)
  assert.equal(await harness.run.confirm(), true)
  await settleRun()
  assert.equal(harness.run.getSnapshot().state, 'ready')
  assert.equal(harness.run.getSnapshot().canEdit, true)
  assert.equal(harness.run.getSnapshot().canApply, true)
  assert.equal(await harness.run.apply(), true)
  await settleRun()
  assert.equal(harness.run.getSnapshot().state, 'done')
  harness.run.dispose()
})

test('closed idle organize controller skips unnecessary publish on store changes but reacts to profile epoch changes', async () => {
  const harness = createHarness()
  await harness.run.refreshStatus()
  let publishCount = 0
  const unsubscribe = harness.run.subscribe(() => {
    publishCount += 1
  })
  assert.equal(harness.run.getSnapshot().open, false)
  assert.equal(harness.run.getSnapshot().state, 'idle')
  assert.equal(harness.run.getSnapshot().run, null)

  // Normal document mutations while the organize dialog is closed & idle must not trigger publish().
  const nextDoc = { ...baseDoc(), revision: 6 }
  harness.store.dispatch('doc', { doc: nextDoc, revision: 6 })
  harness.store.dispatch('optimistic-doc', { doc: { ...nextDoc, groups: [] } })
  harness.store.dispatch('optimistic-rollback', { code: null })
  assert.equal(publishCount, 0, 'closed idle controller must skip publish on ordinary store changes')

  // Switching profiles changes profileEpoch and MUST still trigger applyEpoch() -> publish().
  harness.store.dispatch('load-success', { doc: { ...baseDoc(), revision: 1 }, revision: 1, profileId: 'work-2' })
  assert.ok(publishCount >= 1, 'profile epoch change still triggers applyEpoch and publish')
  unsubscribe()
  harness.run.dispose()
})
