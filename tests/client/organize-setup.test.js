// tests/client/organize-setup.test.js
//
// Smart Organize setup: mode/logic inputs, estimation/confirmation gates, model/effort selection, candidate picker and time buckets.

import test from 'node:test'
import assert from 'node:assert/strict'
import { ORGANIZE_LOCK_KEY } from '../../src/client/state/persistence.js'
import {
  NOW,
  baseDoc,
  okStatus,
  okEstimate,
  settleRun,
  createPausedHeartbeatFixture,
  createHarness,
  skipFirstUse,
  openAndRefresh,
  estimateForConfirmation,
  startQuick,
  pickerCatalog,
} from './organize-test-helpers.js'

test('initialMode deep selects deep first and still permits switching to quick', async () => {
  const harness = createHarness({ initialMode: 'deep' })
  await openAndRefresh(harness)
  assert.equal(harness.run.getSnapshot().mode, 'deep')
  assert.equal(harness.run.setMode('quick'), true)
  assert.equal(harness.run.getSnapshot().mode, 'quick')
})

test('mode and logic are editable only before a run and logic is remembered per profile', async () => {
  const harness = createHarness()
  skipFirstUse(harness)
  await openAndRefresh(harness)
  assert.equal(harness.run.setMode('deep'), true)
  assert.equal(harness.run.getSnapshot().mode, 'deep')
  assert.equal(harness.run.setLogic({ preset: 'project-stage', text: '  by  stage ' }), true)
  assert.deepEqual(harness.run.getSnapshot().logic, { preset: 'project-stage', text: '  by  stage ' })
  const stored = JSON.parse(harness.storage.getItem('dsh-session-grove.organize.logic.v1'))
  assert.deepEqual(stored.default, { preset: 'project-stage', text: '  by  stage ' })

  // A second instance on the same storage restores the memory on open.
  const second = createHarness({ storage: harness.storage })
  await openAndRefresh(second)
  assert.deepEqual(second.run.getSnapshot().logic, { preset: 'project-stage', text: '  by  stage ' })
  assert.equal(second.run.setLogic({ preset: 'bogus', text: 7 }), true)
  assert.deepEqual(second.run.getSnapshot().logic, { preset: '', text: '' })

  assert.equal(await harness.run.start(), true)
  assert.equal(harness.run.getSnapshot().state, 'confirming')
  const releasesBefore = harness.lock.calls.releases
  assert.equal(harness.run.setMode('quick'), true)
  assert.equal(harness.run.getSnapshot().state, 'idle')
  assert.equal(harness.run.getSnapshot().confirm, null)
  assert.equal(harness.run.getSnapshot().mode, 'quick')
  assert.equal(harness.lock.calls.releases, releasesBefore + 1)
  assert.equal(harness.run.setLogic({ preset: '', text: '' }), true)
  assert.equal(await harness.run.start(), true)
  assert.equal(await harness.run.confirm(), true)
  assert.equal(harness.run.setMode('deep'), false)
  assert.equal(harness.run.setLogic({ preset: 'topic', text: 'late' }), false)
})

test('quick estimate requires confirmation before admission and reads the cached preview after it', async () => {
  const harness = createHarness()
  skipFirstUse(harness)
  await openAndRefresh(harness)
  assert.equal(await estimateForConfirmation(harness), true)
  assert.deepEqual(harness.run.getSnapshot().confirm, {
    deep: false, overLimit: false, selectedCount: 4, candidateCount: 4,
  })
  assert.equal(await harness.run.confirm(), true)
  await settleRun()
  assert.deepEqual(harness.calls.order, ['flush'])
  const names = harness.api.calls.filter((call) => call.name !== 'status').map((call) => call.name)
  assert.deepEqual(names, ['run-status', 'estimate', 'start', 'run-status', 'result'])
  assert.equal(harness.run.getSnapshot().state, 'ready')
  assert.equal(harness.run.getSnapshot().plan.planId, 'plan-1')
  assert.deepEqual(harness.lock.calls.phases, ['estimating', 'running', 'preview'])
  assert.equal(harness.run.getSnapshot().selectedCount, 2)

  const estimatePayload = harness.api.calls.find((call) => call.name === 'estimate').payload
  assert.equal(estimatePayload.profileId, 'default')
  assert.equal(estimatePayload.mode, 'quick')
  assert.deepEqual(estimatePayload.logic, { preset: '', text: '' })
  assert.equal(estimatePayload.currentSessionId, 's-high')
  assert.equal(estimatePayload.updatedAtById['s-high'], NOW - 1000)
  assert.equal(estimatePayload.updatedAtById['s-archived'], undefined)
  assert.equal(estimatePayload.updatedAtById['s-subagent'], undefined)
  assert.equal(estimatePayload.updatedAtById['s-blank'], undefined)

  const plan = harness.run.getSnapshot().preview
  assert.equal(plan.groups.length, 2, 'unchecked new groups stay visible as dimmed cards')
  assert.equal(plan.groups[0].ref, 'n1')
  assert.equal(plan.groups[0].selectedCount, 1)
  assert.equal(plan.groups[1].ref, 'n2')
  assert.equal(plan.groups[1].selectedCount, 0)
  assert.equal(plan.summary.newGroups, 1, 'summary.newGroups counts only new groups with selectedCount > 0')
  assert.equal(plan.existing.length, 1)
  assert.equal(plan.existing[0].name, 'Existing')
  assert.deepEqual(plan.pending.map((item) => item.sessionId), ['s-none'])
  assert.equal(plan.logicUsed, 'organize.logic.hint')
  assert.equal(harness.run.getSnapshot().canApply, true)
  assert.equal(harness.run.getSnapshot().usage.completeness, 'reported')
})

test('updatedAtById stays within the request budget and excludes non-candidates', async () => {
  const byId = {}
  for (let index = 0; index < 3000; index += 1) {
    byId[`session-${index}`] = { updatedAt: index + 1, blank: false }
  }
  byId['session-archived'] = { updatedAt: 1, blank: false }
  byId['session-subagent'] = { updatedAt: 1, blank: false, origin: 'subagent' }
  const harness = createHarness({
    getSessions: () => ({ byId, archivedSessionIds: ['session-archived'] }),
  })
  await startQuick(harness)
  const estimatePayload = harness.api.calls.find((call) => call.name === 'estimate').payload
  assert.equal(estimatePayload.updatedAtById['session-archived'], undefined)
  assert.equal(estimatePayload.updatedAtById['session-subagent'], undefined)
  assert.ok(Object.keys(estimatePayload.updatedAtById).length < 3000)
  assert.ok(Buffer.byteLength(JSON.stringify(estimatePayload)) < 64 * 1024)
})

test('a deep run stops at the confirmation gate and confirm sends allowOverLimit=false', async () => {
  const harness = createHarness()
  skipFirstUse(harness)
  await openAndRefresh(harness)
  harness.run.setMode('deep')
  assert.equal(await estimateForConfirmation(harness), true)
  assert.deepEqual(harness.run.getSnapshot().confirm, {
    deep: true, overLimit: false, selectedCount: 4, candidateCount: 4,
  })
  assert.equal(harness.api.calls.some((call) => call.name === 'start'), false)
  assert.equal(await harness.run.confirm(), true)
  await settleRun()
  assert.equal(harness.run.getSnapshot().state, 'ready')
  const planPayload = harness.api.calls.find((call) => call.name === 'start').payload
  assert.equal(planPayload.allowOverLimit, false)
  assert.equal(planPayload.confirmDeep, true)
  assert.equal(planPayload.ticket, 'admission-secret')
})

test('organize pins the selected model and effort through estimate and confirmation', async () => {
  const harness = createHarness({ initialMode: 'deep', api: { models: pickerCatalog } })
  skipFirstUse(harness)
  await openAndRefresh(harness)
  await Promise.resolve()
  assert.deepEqual(harness.run.getSnapshot().modelSelection, { provider: 'first', model: 'basic' })
  assert.equal(harness.api.calls.find((call) => call.name === 'models').currentSessionId, 's-high')
  assert.equal(harness.run.setModel('other', 'planner'), true)
  assert.equal(harness.run.setReasoningEffort('unlisted'), false)
  assert.equal(harness.run.setReasoningEffort('max'), true)
  const selected = { provider: 'other', model: 'planner', reasoningEffort: 'max' }
  assert.equal(await estimateForConfirmation(harness), true)
  assert.deepEqual(harness.api.calls.find((call) => call.name === 'estimate').payload.modelSelection, selected)
  const releasesBefore = harness.lock.calls.releases
  assert.equal(harness.run.setModel('first', 'basic'), true)
  assert.equal(harness.run.getSnapshot().state, 'idle')
  assert.equal(harness.run.getSnapshot().confirm, null)
  assert.equal(harness.lock.calls.releases, releasesBefore + 1)
  assert.equal(harness.run.setModel('other', 'planner'), true)
  assert.equal(harness.run.setReasoningEffort('max'), true)
  assert.equal(await estimateForConfirmation(harness), true)
  await harness.run.confirm()
  const payload = harness.api.calls.find((call) => call.name === 'start').payload
  assert.deepEqual(payload, { profileId: 'default', runId: 'orgRun-2', hostEpoch: 'host-fixture', ticket: 'admission-secret', confirmDeep: true, allowOverLimit: false })
  assert.deepEqual(harness.run.getSnapshot().model, selected)
})

test('adjustment and retry send the same selected candidate, batch, model, effort, mode and logic', async () => {
  const h = createHarness({ initialMode: 'deep', api: {
    models: pickerCatalog,
    candidates: (profileId) => ({ ok: true, profileId, candidates: [{ id: 's-high', title: null, cwd: null }] }),
    estimate: () => ({ ok: false, code: 'io' }),
  } })
  skipFirstUse(h)
  await openAndRefresh(h)
  assert.equal(h.run.setModel('other', 'planner'), true)
  assert.equal(h.run.setReasoningEffort('max'), true)
  assert.equal(h.run.setBatchSize(7), true)
  assert.equal(h.run.toggleCandidate('s-high', true), true)
  assert.equal(h.run.setLogic({ preset: 'topic', text: 'picked settings' }), true)
  assert.equal(await h.run.start(), false)
  assert.equal(h.run.getSnapshot().state, 'failed')
  assert.equal(await h.run.start(), false)
  assert.equal(h.run.adjust(), true)
  assert.equal(h.run.getSnapshot().state, 'idle')
  assert.deepEqual(h.run.getSnapshot().candidatePicker.selectedIds, ['s-high'])
  assert.equal(h.run.getSnapshot().candidatePicker.batchSize, 7)
  assert.equal(await h.run.start(), false)
  const [first, ...retries] = h.api.calls.filter(({ name }) => name === 'estimate')
  assert.equal(retries.length, 2)
  for (const { payload } of retries) {
    assert.notEqual(payload.runId, first.payload.runId)
    assert.deepEqual(payload, { ...first.payload, runId: payload.runId })
  }
  assert.equal(h.api.calls.some(({ name }) => name === 'start'), false)
})

test('returning to setup keeps selections and requires confirmation of the replacement estimate', async () => {
  const h = createHarness({ api: {
    candidates: (profileId) => ({ ok: true, profileId, candidates: ['s-high', 's-low'].map((id) => ({ id, title: id, cwd: null })) }),
    estimate: ({ runId }) => okEstimate({
      counts: { ...okEstimate().counts, candidates: 1 },
      estimate: { ...okEstimate().estimate, totalTokens: 100_000 },
      admission: { ...okEstimate().admission, token: 'ticket-' + runId },
    }),
  } })
  skipFirstUse(h)
  await openAndRefresh(h)
  assert.equal(h.run.selectCandidates(true), true)
  assert.equal(h.run.setBatchSize(7), true)
  assert.equal(h.run.setLogic({ preset: 'topic', text: 'picked settings' }), true)
  assert.equal(await estimateForConfirmation(h), true)
  assert.deepEqual(h.run.getSnapshot().confirm, {
    deep: false, overLimit: false, selectedCount: 2, candidateCount: 1,
  })
  assert.equal(h.run.adjust(), true)
  assert.equal(await h.run.confirm(), false)
  assert.equal(h.run.getSnapshot().confirm, null)
  assert.equal(await estimateForConfirmation(h), true)
  const [first, replacement] = h.api.calls.filter(({ name }) => name === 'estimate').map(({ payload }) => payload)
  assert.notEqual(first.runId, replacement.runId)
  assert.deepEqual(replacement, { ...first, runId: replacement.runId })
  assert.deepEqual(replacement.selectedIds, ['s-high', 's-low'])
  assert.equal(replacement.batchSize, 7)
  assert.deepEqual(replacement.logic, { preset: 'topic', text: 'picked settings' })
  assert.equal(await h.run.confirm(), true)
  assert.deepEqual(h.api.calls.filter(({ name }) => name === 'start').map(({ payload }) => payload), [{
    profileId: 'default', runId: replacement.runId, hostEpoch: 'host-fixture', ticket: 'ticket-' + replacement.runId, confirmDeep: false, allowOverLimit: false,
  }])
})

for (const { mode, totalTokens, overLimit, adjust } of [
  { mode: 'quick', totalTokens: 100_000, overLimit: false, adjust: true },
  { mode: 'deep', totalTokens: 100_001, overLimit: true, adjust: false },
]) {
  test(`${mode}: expired editor lease lets an unsent estimate be replaced with fresh confirmation`, async (t) => {
    const clock = createPausedHeartbeatFixture()
    const estimate = okEstimate()
    const h = createHarness({ ...clock, initialMode: mode, api: {
      models: pickerCatalog,
      candidates: (profileId) => ({ ok: true, profileId, candidates: ['s-high', 's-low'].map((id) => ({ id, title: id, cwd: null })) }),
      estimate: ({ runId }) => ({
        ...estimate,
        counts: { ...estimate.counts, candidates: 1 },
        estimate: { ...estimate.estimate, totalTokens },
        admission: { ...estimate.admission, token: `ticket-${runId}` },
      }),
    } })
    t.after(() => h.run.dispose())
    skipFirstUse(h)
    await openAndRefresh(h)
    assert.equal(h.run.toggleCandidate('s-high', true), true)
    assert.equal(h.run.setBatchSize(7), true)
    assert.equal(h.run.setModel('other', 'planner'), true)
    assert.equal(h.run.setReasoningEffort('max'), true)
    assert.equal(h.run.setLogic({ preset: 'topic', text: 'picked settings' }), true)

    const deep = mode === 'deep'
    const confirmation = { deep, overLimit, selectedCount: 1, candidateCount: 1 }
    assert.equal(await estimateForConfirmation(h), true)
    assert.deepEqual(h.run.getSnapshot().confirm, confirmation)
    const lease = JSON.parse(clock.storage.getItem(ORGANIZE_LOCK_KEY))
    assert.equal(lease.heartbeatAt, NOW)
    clock.advance(59_999)
    assert.equal(clock.lock.ownsEditor(), true)
    clock.advance(2)
    assert.equal(clock.now() - lease.heartbeatAt, 60_001)
    assert.equal(clock.lock.ownsEditor(), false)
    assert.equal(clock.lock.getSnapshot().other, false)
    assert.ok(clock.now() < estimate.admission.expiresAt, 'the ticket is still valid when the lease expires')

    const posts = () => h.api.calls.filter(({ name }) => name === 'start').map(({ payload }) => payload)
    assert.equal(await h.run.confirm(), false)
    assert.deepEqual(posts(), [])
    assert.equal(clock.storage.getItem('dsh-session-grove.organize.admission.v1'), null)
    const failed = h.run.getSnapshot()
    assert.equal(failed.state, 'failed')
    assert.equal(failed.error?.key, 'organize.run.editorUnavailable')
    assert.equal(failed.confirm, null)
    assert.equal(await h.run.confirm(), false)
    assert.equal(failed.canAdjust, true)
    assert.equal(failed.canStart, true)
    assert.deepEqual(failed.candidatePicker.selectedIds, ['s-high'])
    if (adjust) {
      assert.equal(h.run.adjust(), true)
      assert.equal(h.run.getSnapshot().state, 'idle')
      assert.deepEqual(h.run.getSnapshot().candidatePicker.selectedIds, ['s-high'])
    }

    assert.equal(await estimateForConfirmation(h), true)
    assert.deepEqual(h.run.getSnapshot().confirm, confirmation)
    const [first, replacement] = h.api.calls.filter(({ name }) => name === 'estimate').map(({ payload }) => payload)
    assert.notEqual(replacement.runId, first.runId)
    assert.deepEqual(replacement, { ...first, runId: replacement.runId })
    assert.deepEqual(posts(), [])
    assert.equal(await h.run.confirm(), true)
    assert.deepEqual(posts(), [{
      profileId: 'default', runId: replacement.runId, hostEpoch: 'host-fixture', ticket: `ticket-${replacement.runId}`,
      confirmDeep: deep, allowOverLimit: overLimit,
    }])
  })
}

test('organize waits for the user when the original model is not routable', async () => {
  const harness = createHarness({ api: { models: () => ({ ...pickerCatalog(), selection: null }) } })
  skipFirstUse(harness)
  await openAndRefresh(harness)
  await Promise.resolve()
  assert.equal(await harness.run.start(), false)
  assert.equal(harness.api.calls.some((call) => call.name === 'estimate'), false)
})

test('the 100k gate combines with the mode confirmation and passes allowOverLimit on confirm', async () => {
  const over = okEstimate({
    estimate: { calls: 3, inputTokens: 80_000, outputTokens: 30_000, totalTokens: 110_000, timeMs: 30_000 },
  })
  const quick = createHarness({ api: { estimate: () => over } })
  skipFirstUse(quick)
  await openAndRefresh(quick)
  assert.equal(await estimateForConfirmation(quick), true)
  assert.deepEqual(quick.run.getSnapshot().confirm, {
    deep: false, overLimit: true, selectedCount: 4, candidateCount: 4,
  })
  assert.equal(quick.run.getSnapshot().overLimit, true)
  await quick.run.confirm()
  assert.equal(quick.api.calls.find((call) => call.name === 'start').payload.allowOverLimit, true)

  const deep = createHarness({ api: { estimate: () => over } })
  skipFirstUse(deep)
  await openAndRefresh(deep)
  deep.run.setMode('deep')
  assert.equal(await estimateForConfirmation(deep), true)
  assert.deepEqual(deep.run.getSnapshot().confirm, {
    deep: true, overLimit: true, selectedCount: 4, candidateCount: 4,
  })
  await deep.run.confirm()
  assert.equal(deep.api.calls.find((call) => call.name === 'start').payload.allowOverLimit, true)
})

test('an empty host run never fetches or applies a preview', async () => {
  const harness = createHarness({ api: { runState: 'empty' } })
  await startQuick(harness)
  assert.equal(harness.run.getSnapshot().state, 'empty')
  assert.equal(harness.run.getSnapshot().plan, null)
  assert.equal(harness.run.getSnapshot().canApply, false)
  assert.equal(await harness.run.apply(), false)
  assert.equal(harness.api.calls.some((call) => call.name === 'result' || call.name === 'stop'), false)
  assert.equal(harness.calls.commit, 0)
})

test('candidate picker fails closed on old status and refresh preserves only current selections', async () => {
  const rows = (ids) => ids.map((id) => ({ id, title: id, cwd: '/workspace' }))
  let reply = okStatus()
  const harness = createHarness({ api: { candidates: () => reply } })
  const { run, api } = harness
  skipFirstUse(harness)
  await openAndRefresh(harness)
  assert.equal(run.getSnapshot().editable, true)
  assert.equal(run.getSnapshot().candidatePicker.state, 'error')
  assert.equal(run.selectCandidates(true), false)
  assert.equal(await run.start(), false)
  assert.equal(api.calls.some(({ name }) => name === 'estimate'), false)

  reply = { ok: true, profileId: 'default', candidates: rows(['s-high', 's-week']) }
  assert.equal(await run.refreshCandidates(), true)
  assert.deepEqual(run.getSnapshot().candidatePicker.selectedIds, [])
  assert.equal(run.selectCandidates(true), true)
  reply = { ...reply, candidates: rows(['s-week', 's-month']) }
  assert.equal(await run.refreshCandidates(), true)
  assert.deepEqual(run.getSnapshot().candidatePicker.selectedIds, ['s-week'])
  assert.equal(run.getSnapshot().candidatePicker.missing, true)
  assert.equal(await run.start(), false)
  assert.equal(api.calls.some(({ name }) => name === 'estimate'), false)
  assert.equal(run.toggleCandidate('s-week', true), true)
  assert.equal(run.getSnapshot().candidatePicker.missing, false)
  assert.equal(run.setBatchSize(1), true)
  assert.equal(run.setLogic({ preset: 'time', text: '' }), true)
  assert.equal(await run.start(), true)
  const { payload } = api.calls.find(({ name }) => name === 'estimate')
  assert.deepEqual(payload.selectedIds, ['s-week'])
  assert.equal(payload.batchSize, 1)
  assert.deepEqual(payload.logic.timeBuckets, { 's-week': 'this-week' })
  assert.deepEqual(Object.keys(payload.updatedAtById), ['s-week'])
})

test('late candidate responses cannot replace a newer list or cross dialog and profile boundaries', async () => {
  const pending = []
  const harness = createHarness({ api: { candidates: () => new Promise((resolve) => pending.push(resolve)) } })
  const { run } = harness
  const list = (id) => ({ ok: true, profileId: 'default', candidates: [{ id, title: null, cwd: null }] })
  skipFirstUse(harness)
  await openAndRefresh(harness)
  const refreshed = run.refreshCandidates()
  pending[1](list('current'))
  assert.equal(await refreshed, true)
  pending[0](list('stale'))
  await settleRun()
  assert.deepEqual(run.getSnapshot().candidatePicker.items.map(({ id }) => id), ['current'])
  assert.equal(run.toggleCandidate('current', true), true)

  const previousOpen = run.refreshCandidates()
  run.close()
  await openAndRefresh(harness)
  pending[3](list('reopened'))
  pending[2](list('previous-open'))
  assert.equal(await previousOpen, false)
  await settleRun()
  const picker = run.getSnapshot().candidatePicker
  assert.deepEqual(picker.items.map(({ id }) => id), ['reopened'])
  assert.deepEqual(picker.selectedIds, [])
  assert.equal(run.getSnapshot().canStart, false)

  run.selectCandidates(true)
  const oldProfile = run.refreshCandidates()
  harness.store.dispatch('load-success', { doc: baseDoc(), revision: 5, profileId: 'work' })
  await openAndRefresh(harness)
  pending[4](list('previous-profile'))
  assert.equal(await oldProfile, false)
  pending[5]({ ...list('work-list'), profileId: 'work' })
  await settleRun()
  assert.deepEqual(run.getSnapshot().candidatePicker.items.map(({ id }) => id), ['work-list'])
  assert.deepEqual(run.getSnapshot().candidatePicker.selectedIds, [])
})

test('the time preset sends the four fixed buckets for locally eligible sessions only', async () => {
  const harness = createHarness()
  skipFirstUse(harness)
  await openAndRefresh(harness)
  harness.run.setLogic({ preset: 'time', text: '' })
  assert.equal(await estimateForConfirmation(harness), true)
  assert.equal(await harness.run.confirm(), true)
  const estimate = harness.api.calls.find((call) => call.name === 'estimate').payload
  const buckets = estimate.logic.timeBuckets
  assert.deepEqual(Object.keys(buckets).sort(), ['s-high', 's-low', 's-med', 's-month', 's-none', 's-older', 's-today', 's-week'])
  assert.equal(buckets['s-today'], 'today')
  assert.equal(buckets['s-week'], 'this-week')
  assert.equal(buckets['s-month'], 'this-month')
  assert.equal(buckets['s-older'], 'older')
  assert.equal('s-archived' in buckets, false)
  assert.equal('s-subagent' in buckets, false)
  assert.equal('s-blank' in buckets, false)
  const start = harness.api.calls.find((call) => call.name === 'start').payload
  assert.equal(Object.hasOwn(start, 'logic'), false, 'the ticket binds the estimated buckets')
})

test('a host timeBuckets rejection retries once without the buckets', async () => {
  let estimateCalls = 0
  const harness = createHarness({
    api: {
      estimate: () => {
        estimateCalls += 1
        return estimateCalls === 1
          ? { ok: false, code: 'organize-invalid', status: 422, reason: 'timeBuckets' }
          : okEstimate()
      },
    },
  })
  skipFirstUse(harness)
  await openAndRefresh(harness)
  harness.run.setLogic({ preset: 'time', text: 'by recency' })
  assert.equal(await estimateForConfirmation(harness), true)
  const estimates = harness.api.calls.filter((call) => call.name === 'estimate')
  assert.equal(estimates.length, 2)
  assert.notEqual(estimates[0].payload.logic.timeBuckets, undefined)
  assert.equal(estimates[1].payload.logic.timeBuckets, undefined)
  assert.equal(await harness.run.confirm(), true)
  await settleRun()
  assert.equal(harness.run.getSnapshot().state, 'ready')
})

test('250-candidate filtered selection uses exact IDs and never starts the model', async () => {
  const named = [
    { id: 'A', title: 'Pinned', cwd: 'original' },
    { id: 'B', title: 'Duplicate', cwd: 'Target' },
    { id: 'C', title: 'Duplicate', cwd: 'unrelated' },
    { id: 'D', title: 'Fourth', cwd: 'Target' },
  ]
  const candidates = [...named, ...Array.from({ length: 246 }, (_, index) => ({
    id: `s-${index}`, title: 'Other', cwd: 'other',
  }))]
  const h = createHarness({ api: { candidates: () => ({ ok: true, profileId: 'default', candidates }) } })
  skipFirstUse(h)
  await openAndRefresh(h)
  assert.equal(h.run.toggleCandidate('A', true), true)
  assert.equal(h.run.setCandidateQuery(' target '), true)
  assert.deepEqual(h.run.getSnapshot().candidatePicker.visibleItems, [named[1], named[3]])
  assert.equal(h.run.selectCandidates(true), true)
  assert.equal(h.run.setCandidateQuery('DUPLICATE'), true)
  assert.deepEqual(h.run.getSnapshot().candidatePicker.visibleItems, [named[1], named[2]])
  assert.equal(h.run.setCandidateQuery('no match'), true)
  assert.equal(h.run.getSnapshot().candidatePicker.matchCount, 0)
  assert.equal(h.run.getSnapshot().candidatePicker.selectedCount, 3)
  assert.equal(h.run.selectCandidates(true), false)
  assert.equal(await estimateForConfirmation(h), true)
  assert.deepEqual(h.api.calls.find(({ name }) => name === 'estimate').payload.selectedIds, ['A', 'B', 'D'])
  assert.equal(h.api.calls.filter(({ name }) => name === 'start').length, 0)
  assert.equal(h.run.adjust(), true)
  // Filtered clear when 0 matches returns false and keeps existing selections intact.
  assert.equal(h.run.selectCandidates(false), false)
  assert.equal(h.run.getSnapshot().candidatePicker.selectedCount, 3)
  // Filtered clear when query matches B & C deselects ONLY B, preserving unmatched A & D.
  assert.equal(h.run.setCandidateQuery('DUPLICATE'), true)
  assert.equal(h.run.selectCandidates(false), true)
  assert.deepEqual(h.run.getSnapshot().candidatePicker.selectedIds, ['A', 'D'])
  // Unfiltered clear clears all remaining selections.
  assert.equal(h.run.setCandidateQuery(''), true)
  assert.equal(h.run.selectCandidates(false), true)
  assert.equal(h.run.getSnapshot().candidatePicker.selectedCount, 0)
  assert.equal(h.run.getSnapshot().canStart, false)
})
