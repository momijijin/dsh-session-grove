import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createStore } from '../../src/client/state.js'
import { createOrganizeRun } from '../../src/client/organize-run.js'
import { createUndoStore } from '../../src/client/organize-undo.js'
import { createOrganizeRunCoordinator } from '../../src/host/organize-run-coordinator.js'
import { ORGANIZE_LOCK_KEY } from '../../src/client/state/persistence.js'

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------
const NOW = new Date(2026, 10, 17, 12, 0, 0).getTime()

const memoryStorage = () => {
  const map = new Map()
  return {
    map,
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => {
      map.set(key, String(value))
    },
    removeItem: (key) => {
      map.delete(key)
    },
  }
}

const baseDoc = () => ({
  version: 1,
  revision: 5,
  groups: [{ id: 'g-1', name: 'Existing', parentId: null, sessionIds: [], icon: 'hash', color: 'blue' }],
  ungrouped: [],
})

const archivedDoc = () => ({
  version: 1,
  revision: 5,
  groups: [
    { id: 'g-1', name: 'Existing', parentId: null, sessionIds: [], icon: 'hash', color: 'blue' },
    { id: 'g-arch', name: 'Archived', parentId: null, sessionIds: [], icon: 'hash', color: 'blue', archived: true },
  ],
  ungrouped: [],
})

const planItems = () => [
  {
    sessionId: 's-high',
    title: 'High confidence',
    updatedAt: NOW - 1000,
    current: true,
    running: false,
    confidence: 'high',
    selected: true,
    pending: false,
    target: { kind: 'new', ref: 'n1' },
    reason: 'fits',
    warnings: [],
  },
  {
    sessionId: 's-low',
    title: 'Low confidence',
    updatedAt: NOW - 2000,
    current: false,
    running: true,
    confidence: 'low',
    selected: false,
    pending: true,
    target: { kind: 'new', ref: 'n2' },
    reason: '',
    warnings: [],
  },
  {
    sessionId: 's-med',
    title: 'Medium confidence',
    updatedAt: NOW - 3000,
    current: false,
    running: false,
    confidence: 'medium',
    selected: true,
    pending: false,
    target: { kind: 'existing', id: 'g-1' },
    reason: '',
    warnings: [],
  },
  {
    sessionId: 's-none',
    title: 'No target',
    updatedAt: NOW - 4000,
    current: false,
    running: false,
    confidence: 'low',
    selected: false,
    pending: true,
    target: null,
    reason: 'missing',
    warnings: [],
  },
]

const planGroups = () => [
  { ref: 'n1', name: 'New One', parentId: null, sessionIds: ['s-high'] },
  { ref: 'n2', name: 'New Two', parentId: null, sessionIds: ['s-low'] },
]

const sessionRows = () => ({
  byId: {
    's-high': { updatedAt: NOW - 1000, blank: false },
    's-low': { updatedAt: NOW - 2000, blank: false },
    's-med': { updatedAt: NOW - 3000, blank: false },
    's-none': { updatedAt: NOW - 4000, blank: false },
    's-today': { updatedAt: new Date(2026, 10, 17, 9, 0, 0).getTime(), blank: false },
    's-week': { updatedAt: new Date(2026, 10, 16, 9, 0, 0).getTime(), blank: false },
    's-month': { updatedAt: new Date(2026, 10, 2, 9, 0, 0).getTime(), blank: false },
    's-older': { updatedAt: new Date(2026, 9, 2, 9, 0, 0).getTime(), blank: false },
    's-blank': { updatedAt: NOW - 1000, blank: true },
    's-archived': { updatedAt: NOW - 1000, blank: false },
    's-subagent': { updatedAt: NOW - 1000, blank: false, origin: 'subagent' },
  },
  archivedSessionIds: ['s-archived'],
})

const okStatus = (overrides = {}) => ({
  ok: true,
  enabled: true,
  available: true,
  reason: null,
  model: { provider: 'deepseek', model: 'chat' },
  counts: { eligibleTotal: 4, candidates: 4, empty: 0, unverified: 0, running: 1, groups: 1 },
  ...overrides,
})

const okEstimate = (overrides = {}) => ({
  ok: true,
  estimate: { calls: 1, inputTokens: 100, outputTokens: 50, totalTokens: 150, timeMs: 2000 },
  counts: { eligibleTotal: 4, candidates: 4, empty: 0, unverified: 0, groups: 1 },
  admission: { token: 'admission-secret', expiresAt: NOW + 900000, hostEpoch: 'host-fixture' },
  ...overrides,
})

const okPlan = (overrides = {}) => ({
  ok: true,
  planId: 'plan-1',
  snapshot: { profileId: 'default', docRevision: 5, capturedAt: NOW },
  items: planItems(),
  groups: planGroups(),
  estimate: { calls: 1, inputTokens: 100, outputTokens: 50, totalTokens: 150, timeMs: 2000 },
  usage: { calls: 1, inputTokens: 100, outputTokens: 50, totalTokens: 150, timeMs: 2000, source: 'estimated' },
  warnings: [],
  ...overrides,
})

const appliedDoc = () => ({
  version: 1,
  revision: 5,
  groups: [
    { id: 'g-1', name: 'Existing', parentId: null, sessionIds: ['s-med'], icon: 'hash', color: 'blue' },
    { id: 'g-new', name: 'New One', parentId: null, sessionIds: ['s-high'], icon: 'hash', color: 'blue' },
  ],
  ungrouped: [],
})

const appliedEntries = () => [
  { sessionId: 's-high', groupId: 'g-new' },
  { sessionId: 's-med', groupId: 'g-1' },
]

const settleRun = async () => {
  for (let index = 0; index < 24; index += 1) await Promise.resolve()
}

const makeRunStatus = ({ profileId, runId }, state, seq = 1, error = null) => ({
  profileId, runId, state, seq, hostEpoch: 'host-fixture', stage: error?.stage ?? (state === 'ready' ? 'preview' : 'summary'),
  updatedAt: NOW, progress: { total: 4, processed: 4, succeeded: 4, skipped: 0, retrying: 0, counts: okEstimate().counts },
  usage: { calls: 1, inputTokens: 100, outputTokens: 50, totalTokens: 150, completeness: 'reported' },
  error, expiresAt: state === 'ready' ? NOW + 900000 : null,
})

const createFakeApi = (overrides = {}) => {
  let active = null
  let seq = 0
  let runState = overrides.runState ?? 'ready'
  const calls = []
  const handlers = {
    status: () => okStatus(),
    estimate: () => okEstimate(),
    plan: () => okPlan(),
    start: (input) => ({ ok: true, status: 202, run: makeRunStatus(input, 'queued', 0) }),
    apply: () => ({
      ok: true,
      doc: appliedDoc(),
      baseRevision: 5,
      applied: appliedEntries(),
      skipped: [],
      groups: [{ ref: 'n1', name: 'New One', parentId: null, sessionIds: ['s-high'] }],
      warnings: [],
    }),
    stop: (input) => ({ ok: true, status: 200, run: makeRunStatus(input, input.action === 'cancel' ? 'cancelling' : 'closed', seq + 1) }),
    ...overrides,
  }
  const facade = {
    calls,
    handlers,
    async organizeStatus() {
      calls.push({ name: 'status' })
      return handlers.status()
    },
    ...(typeof handlers.models === 'function' ? {
      async organizeModels(currentSessionId) {
        calls.push({ name: 'models', currentSessionId })
        return handlers.models()
      },
    } : {}),
    async organizeEstimate(payload) {
      calls.push({ name: 'estimate', payload })
      return handlers.estimate(payload)
    },
    async organizeStart(payload) {
      calls.push({ name: 'start', payload })
      active = { profileId: payload.profileId, runId: payload.runId }
      runState = handlers.runState ?? 'ready'
      return handlers.start(payload)
    },
    async organizeRunStatus(payload) {
      calls.push({ name: 'run-status', payload })
      if (handlers.runStatus) return handlers.runStatus(payload)
      const matches = payload.runId ? active?.runId === payload.runId : ['queued', 'running', 'ready', 'cancelling', 'interrupted'].includes(runState)
      if (active?.profileId === payload.profileId && matches) {
        return { ok: true, status: 200, run: makeRunStatus(active, runState, ++seq, handlers.runError ?? null) }
      }
      return payload.runId ? { ok: false, status: 404, code: 'organize-run-not-found', admissionState: 'closed' } : { ok: true, status: 200, run: null }
    },
    async organizeRunResult(payload) {
      calls.push({ name: 'result', payload })
      const result = await handlers.plan(payload)
      return { ...result, runId: payload.runId }
    },
    async organizeApply(payload) {
      calls.push({ name: 'apply', payload })
      return handlers.apply(payload)
    },
    async organizeStop(payload) {
      calls.push({ name: 'stop', payload })
      const result = await handlers.stop(payload)
      if (result.ok) runState = result.run.state
      return result
    },
  }
  return facade
}

const createFakeLock = (overrides = {}) => {
  const calls = { phases: [], releases: 0, acquires: 0 }
  const lock = {
    calls,
    held: false,
    mine: false,
    other: false,
    acquire: async () => {
      calls.acquires += 1
      if (lock.other || (overrides.acquire && !await overrides.acquire())) return false
      lock.held = true
      lock.mine = true
      return true
    },
    release: () => {
      if (!lock.mine) return false
      calls.releases += 1
      lock.mine = false
      lock.held = lock.other
      return true
    },
    setPhase: (phase) => {
      calls.phases.push(phase)
      return true
    },
    getSnapshot: () => ({ held: lock.held, mine: lock.mine, other: lock.other, phase: null, crashed: false }),
    subscribe: () => () => {},
    takeStealNotice: () => overrides.steal === true,
    dispose: () => {},
  }
  return lock
}

const createHarness = (options = {}) => {
  const storage = Object.hasOwn(options, 'storage') ? options.storage : memoryStorage()
  const store = createStore({ storage: null })
  store.dispatch('load-success', { doc: options.doc ?? baseDoc(), revision: 5, profileId: 'default' })
  const api = createFakeApi(options.api ?? {})
  const calls = { flush: 0, commit: 0, notify: [], order: [], commitOverride: null }
  const lock = options.lock ?? createFakeLock()
  const undo = options.undo ?? createUndoStore()
  let ids = 0
  const commit = async (updater) => {
    calls.commit += 1
    calls.order.push('commit')
    const current = store.getSnapshot()
    const next = typeof updater === 'function' ? updater(current.doc) : updater
    const committed =
      typeof calls.commitOverride === 'function'
        ? calls.commitOverride({ next, current, store })
        : { ...next, revision: current.revision + 1 }
    if (committed instanceof Error) throw committed
    store.dispatch('doc', { doc: committed, revision: committed.revision })
    return committed
  }
  const flush = async () => {
    calls.flush += 1
    calls.order.push('flush')
    if (typeof options.onFlush === 'function') options.onFlush(store)
  }
  const run = createOrganizeRun({
    api,
    store,
    commit,
    flush,
    t: (key, params) => (params ? `${key}|${JSON.stringify(params)}` : key),
    notify: (toast) => calls.notify.push(toast),
    now: options.now ?? (() => NOW),
    timers: options.timers ?? { setTimeout() {}, clearTimeout() {} },
    connectivity: options.connectivity,
    getCurrentSessionId: () => 's-high',
    getSessions: options.getSessions ?? sessionRows,
    lock,
    undo,
    storage,
    isPending: options.isPending ?? (() => false),
    uuid: (prefix) => `${prefix}-${(ids += 1)}`,
    ...(options.initialMode === undefined ? {} : { initialMode: options.initialMode }),
    autoProbe: false,
  })
  return { run, store, api, storage, lock, undo, calls }
}

/** Seed the first-use acknowledgement + a clean logic memory. */
const skipFirstUse = (harness) => {
  harness.storage.setItem('dsh-session-grove.organize.onboarded.v1', JSON.stringify({ default: true }))
}

const openAndRefresh = async (harness) => {
  await harness.run.refreshStatus()
  assert.equal(harness.run.open(), true)
  await settleRun()
}

const startQuick = async (harness) => {
  skipFirstUse(harness)
  await openAndRefresh(harness)
  const started = await harness.run.start()
  await settleRun()
  return started
}

const findItem = (snapshot, sessionId) => snapshot.preview.pending.find((item) => item.sessionId === sessionId) ??
  [...snapshot.preview.groups, ...snapshot.preview.existing].flatMap((section) => section.items).find((item) => item.sessionId === sessionId)

// ---------------------------------------------------------------------------
// Entry matrix
// ---------------------------------------------------------------------------
test('entry is disabled until the status probe loads, then follows the matrix', async () => {
  const harness = createHarness()
  assert.equal(harness.run.getSnapshot().entry.disabled, true)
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
    key: 'organize.disabled.noService',
    params: { reason: 'busy' },
  })

  const optimistic = createHarness()
  optimistic.store.dispatch('optimistic-doc', { doc: baseDoc() })
  await optimistic.run.refreshStatus()
  assert.deepEqual(optimistic.run.entry().params, { reason: 'busy' })

  const loading = createHarness()
  loading.store.dispatch('load-start')
  await loading.run.refreshStatus()
  assert.deepEqual(loading.run.entry().params, { reason: 'busy' })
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

// ---------------------------------------------------------------------------
// Mode / logic input
// ---------------------------------------------------------------------------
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
  assert.equal(harness.run.setMode('quick'), false)
  assert.equal(harness.run.setLogic({ preset: '', text: '' }), false)
})

// ---------------------------------------------------------------------------
// Start / confirm
// ---------------------------------------------------------------------------
test('quick start flushes, estimates, admits and reads the cached preview', async () => {
  const harness = createHarness()
  await startQuick(harness)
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
  assert.equal(plan.groups.length, 1, 'only the group with a selected session is visible')
  assert.equal(plan.groups[0].ref, 'n1')
  assert.equal(plan.existing.length, 1)
  assert.equal(plan.existing[0].name, 'Existing')
  assert.deepEqual(plan.pending.map((item) => item.sessionId), ['s-low', 's-none'])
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
  harness.run.setMode('deep')
  skipFirstUse(harness)
  await openAndRefresh(harness)
  assert.equal(await harness.run.start(), true)
  assert.equal(harness.run.getSnapshot().state, 'confirming')
  assert.deepEqual(harness.run.getSnapshot().confirm, { deep: true, overLimit: false })
  assert.equal(harness.api.calls.some((call) => call.name === 'start'), false)
  assert.equal(await harness.run.confirm(), true)
  await settleRun()
  assert.equal(harness.run.getSnapshot().state, 'ready')
  const planPayload = harness.api.calls.find((call) => call.name === 'start').payload
  assert.equal(planPayload.allowOverLimit, false)
  assert.equal(planPayload.confirmDeep, true)
  assert.equal(planPayload.ticket, 'admission-secret')
})

const pickerCatalog = () => ({ ok: true, selection: { provider: 'first', model: 'basic' }, catalog: { groups: [
  { id: 'first', name: 'First', models: [{ id: 'basic', name: 'Basic' }] },
  { id: 'other', name: 'Other', models: [{ id: 'planner', name: 'Planner', reasoning: {
    defaultEffort: 'minimal', efforts: [{ id: 'minimal', name: 'Minimal' }, { id: 'max', name: 'Maximum' }],
  } }] },
] } })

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
  await harness.run.start()
  assert.deepEqual(harness.api.calls.find((call) => call.name === 'estimate').payload.modelSelection, selected)
  assert.equal(harness.run.setModel('first', 'basic'), false)
  await harness.run.confirm()
  const payload = harness.api.calls.find((call) => call.name === 'start').payload
  assert.deepEqual(payload, { profileId: 'default', runId: 'orgRun-1', ticket: 'admission-secret', confirmDeep: true, allowOverLimit: false })
  assert.deepEqual(harness.run.getSnapshot().model, selected)
})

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
  assert.equal(await quick.run.start(), true)
  assert.equal(quick.run.getSnapshot().state, 'confirming')
  assert.deepEqual(quick.run.getSnapshot().confirm, { deep: false, overLimit: true })
  assert.equal(quick.run.getSnapshot().overLimit, true)
  await quick.run.confirm()
  assert.equal(quick.api.calls.find((call) => call.name === 'start').payload.allowOverLimit, true)

  const deep = createHarness({ api: { estimate: () => over } })
  deep.run.setMode('deep')
  skipFirstUse(deep)
  await openAndRefresh(deep)
  await deep.run.start()
  assert.deepEqual(deep.run.getSnapshot().confirm, { deep: true, overLimit: true })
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

// ---------------------------------------------------------------------------
// Preview editing
// ---------------------------------------------------------------------------

test('confidence defaults: high/medium selected, low pending; current/running are badges only', async () => {
  const harness = createHarness()
  await startQuick(harness)
  const snapshot = harness.run.getSnapshot()
  const high = findItem(snapshot, 's-high')
  const low = findItem(snapshot, 's-low')
  const med = findItem(snapshot, 's-med')
  assert.equal(high.selected, true)
  assert.equal(high.current, true)
  assert.equal(med.selected, true)
  assert.equal(low.selected, false)
  assert.equal(low.pending, true)
  assert.equal(low.running, true)
  assert.equal(low.current, false)
})

test('toggleItem and toggleGroup move items between sections and groups disappear when empty', async () => {
  const harness = createHarness()
  await startQuick(harness)
  // Unchecking the only selected member hides New One; its item joins pending.
  assert.equal(harness.run.toggleItem('s-high'), true)
  let snapshot = harness.run.getSnapshot()
  assert.equal(snapshot.preview.groups.length, 0)
  assert.ok(snapshot.preview.pending.some((item) => item.sessionId === 's-high'))
  assert.equal(snapshot.selectedCount, 1)
  // Re-checking restores the group.
  assert.equal(harness.run.toggleItem('s-high'), true)
  snapshot = harness.run.getSnapshot()
  assert.equal(snapshot.preview.groups.length, 1)
  assert.equal(snapshot.preview.groups[0].ref, 'n1')

  // Group checkbox selects the whole group / clears it.
  assert.equal(harness.run.toggleGroup('new:n1'), true)
  assert.equal(harness.run.getSnapshot().preview.groups.length, 0)
  assert.equal(harness.run.toggleGroup('new:n1'), true, 'the hidden group is re-selectable from pending')
  assert.equal(harness.run.getSnapshot().preview.groups.length, 1)

  // Selecting the low-confidence item shows its group (n2) and clears pending.
  assert.equal(harness.run.toggleItem('s-low'), true)
  snapshot = harness.run.getSnapshot()
  assert.deepEqual(
    snapshot.preview.groups.map((group) => group.ref).sort(),
    ['n1', 'n2'],
  )
  assert.equal(findItem(snapshot, 's-low').pending, false)
  // Group-level toggle covers the existing-group section too.
  assert.equal(harness.run.toggleGroup('existing:g-1'), true)
  snapshot = harness.run.getSnapshot()
  assert.equal(snapshot.preview.existing.length, 0)
  assert.equal(harness.run.toggleGroup('bogus'), false)
})

test('skipItem toggles skipping and hides skipped rows from every section', async () => {
  const harness = createHarness()
  await startQuick(harness)
  assert.equal(harness.run.skipItem('s-med'), true)
  let snapshot = harness.run.getSnapshot()
  assert.equal(snapshot.preview.existing.length, 0)
  assert.equal(snapshot.selectedCount, 1)
  assert.equal(findItem(snapshot, 's-med'), undefined)
  assert.equal(harness.run.skipItem('s-med'), true, 'skip toggles back')
  snapshot = harness.run.getSnapshot()
  assert.equal(snapshot.preview.existing.length, 1)
  assert.equal(harness.run.skipItem('missing'), false)
})

test('setTarget switches to existing/new groups and rejects archived or unknown targets', async () => {
  const doc = archivedDoc()
  const harness = createHarness({ doc })
  await startQuick(harness)
  assert.equal(harness.run.setTarget('s-none', { kind: 'existing', id: 'g-1' }), true)
  let snapshot = harness.run.getSnapshot()
  assert.deepEqual(findItem(snapshot, 's-none').target, { kind: 'existing', id: 'g-1' })
  assert.equal(harness.run.setTarget('s-none', { kind: 'existing', id: 'g-arch' }), false)
  assert.equal(harness.run.setTarget('s-none', { kind: 'existing', id: 'missing' }), false)
  assert.equal(harness.run.setTarget('s-none', { kind: 'new', ref: 'n9' }), false)
  assert.equal(
    harness.run.setTarget('s-none', { kind: 'new', ref: 'n9', name: '  New   Nine  ', parentId: 'g-1' }),
    true,
  )
  snapshot = harness.run.getSnapshot()
  assert.deepEqual(findItem(snapshot, 's-none').target, { kind: 'new', ref: 'n9' })
  // Until the item is selected the fresh group stays hidden.
  assert.equal(snapshot.preview.groups.some((group) => group.ref === 'n9'), false)
  assert.equal(harness.run.toggleItem('s-none'), true)
  snapshot = harness.run.getSnapshot()
  assert.equal(snapshot.preview.groups.find((group) => group.ref === 'n9').name, 'New Nine')
  assert.equal(snapshot.preview.groups.find((group) => group.ref === 'n9').parentId, 'g-1')
  assert.equal(harness.run.setTarget('s-none', null), true)
  snapshot = harness.run.getSnapshot()
  assert.equal(findItem(snapshot, 's-none').target, null)
  assert.equal(findItem(snapshot, 's-none').selected, false)
})

test('renameGroup normalizes names, rejects empty ones and setParent only accepts live groups', async () => {
  const harness = createHarness({ doc: archivedDoc() })
  await startQuick(harness)
  assert.equal(harness.run.renameGroup('n1', '  Renamed   Group '), true)
  let snapshot = harness.run.getSnapshot()
  assert.equal(snapshot.preview.groups[0].name, 'Renamed Group')
  assert.equal(harness.run.renameGroup('n1', '   '), false)
  assert.equal(harness.run.renameGroup('missing', 'x'), false)
  assert.equal(harness.run.setParent('n1', 'g-1'), true)
  snapshot = harness.run.getSnapshot()
  assert.equal(snapshot.preview.groups[0].parentId, 'g-1')
  assert.equal(harness.run.setParent('n1', 'g-arch'), true)
  assert.equal(harness.run.getSnapshot().preview.groups[0].parentId, null, 'archived parents degrade to root')
  assert.equal(harness.run.setParent('n1', null), true)
  assert.equal(harness.run.getSnapshot().preview.groups[0].parentId, null)
  assert.equal(harness.run.setParent('missing', null), false)
})

test('mergeGroup retargets items into an existing group or another new group', async () => {
  const harness = createHarness()
  await startQuick(harness)
  assert.equal(harness.run.mergeGroup('n1', { kind: 'existing', id: 'g-1' }), true)
  let snapshot = harness.run.getSnapshot()
  assert.equal(snapshot.preview.groups.length, 0, 'the emptied new group disappears')
  assert.equal(findItem(snapshot, 's-high').target.id, 'g-1')
  assert.equal(snapshot.preview.existing.find((section) => section.id === 'g-1').items.length, 2)

  // Select the low item, then merge its group into the existing one.
  assert.equal(harness.run.toggleItem('s-low'), true)
  assert.equal(harness.run.getSnapshot().preview.groups[0].ref, 'n2')
  assert.equal(harness.run.mergeGroup('n2', { kind: 'existing', id: 'g-1' }), true)
  snapshot = harness.run.getSnapshot()
  assert.equal(snapshot.preview.groups.length, 0)
  assert.equal(snapshot.preview.existing[0].items.length, 3)
  assert.equal(harness.run.mergeGroup('n2', { kind: 'existing', id: 'g-1' }), false, 'the ref is gone')
  assert.equal(harness.run.mergeGroup('n1', { kind: 'new', ref: 'n1' }), false, 'a group cannot merge into itself')
})

test('changed items default to skipped, can be allowed, and blocked items stay unselectable', async () => {
  const changedItems = planItems().map((item) => {
    if (item.sessionId === 's-high') return { ...item, warnings: ['titleChanged'], selected: true }
    if (item.sessionId === 's-med') return { ...item, warnings: ['removed'], selected: true }
    return item
  })
  const harness = createHarness({ api: { plan: () => okPlan({ items: changedItems }) } })
  await startQuick(harness)
  let snapshot = harness.run.getSnapshot()
  const high = findItem(snapshot, 's-high')
  assert.equal(high.selected, false, 'a changed session is never preselected')
  assert.equal(high.changed, true)
  assert.equal(high.selectable, false, 'a changed session must be allowed one by one')
  assert.equal(snapshot.preview.warnings.some((warning) => warning.key === 'organize.warning.titleChanged'), true)
  const med = findItem(snapshot, 's-med')
  assert.equal(med.blocked, true)
  assert.equal(med.selectable, false)
  assert.equal(harness.run.toggleItem('s-high'), false, 'changed rows ignore the row checkbox until allowed')
  assert.equal(harness.run.toggleGroup('new:n1'), false, 'a group holding only a changed row selects nothing')
  assert.equal(harness.run.toggleItem('s-med'), false)
  assert.equal(await harness.run.apply(), false, 'nothing selected yet')
  assert.equal(harness.run.allowChanged('s-high'), true)
  snapshot = harness.run.getSnapshot()
  assert.equal(findItem(snapshot, 's-high').selected, true)
  assert.equal(findItem(snapshot, 's-high').allowed, true)
  assert.equal(findItem(snapshot, 's-high').selectable, true)
  assert.equal(harness.run.allowChanged('s-med'), false, 'blocked items are not "changed"')
  assert.equal(await harness.run.apply(), true)
  const payload = harness.api.calls.find((call) => call.name === 'apply').payload
  assert.deepEqual(payload.allowChanged, ['s-high'])
  assert.deepEqual(payload.assignments.map((entry) => entry.sessionId), ['s-high'])
  assert.equal(payload.groups.length, 1)
})

test('group toggles only flip selectable rows; changed rows enter through allowChanged alone', async () => {
  const changedItems = planItems().map((item) => {
    if (item.sessionId === 's-high') return { ...item, target: { kind: 'new', ref: 'n1' } }
    if (item.sessionId === 's-low') return { ...item, target: { kind: 'new', ref: 'n1' } }
    if (item.sessionId === 's-med') {
      return { ...item, target: { kind: 'new', ref: 'n1' }, selected: true, warnings: ['contentChanged'] }
    }
    return item
  })
  const harness = createHarness({ api: { plan: () => okPlan({ items: changedItems }) } })
  await startQuick(harness)
  let snapshot = harness.run.getSnapshot()
  assert.equal(snapshot.preview.groups.length, 1)
  const changed = findItem(snapshot, 's-med')
  assert.equal(changed.changed, true)
  assert.equal(changed.selected, false, 'a changed row is never preselected')
  assert.equal(changed.selectable, false)
  // The group has a selected member (s-high), so the header checkbox is live;
  // clicking it selects s-low but must leave the changed row untouched.
  assert.equal(harness.run.toggleGroup('new:n1'), true)
  snapshot = harness.run.getSnapshot()
  assert.equal(findItem(snapshot, 's-high').selected, true)
  assert.equal(findItem(snapshot, 's-low').selected, true)
  assert.equal(findItem(snapshot, 's-med').selected, false, 'a group toggle must not release a changed row')
  assert.equal(harness.run.toggleItem('s-med'), false)
  assert.equal(harness.run.allowChanged('s-med'), true)
  snapshot = harness.run.getSnapshot()
  assert.equal(findItem(snapshot, 's-med').selected, true)
  assert.equal(findItem(snapshot, 's-med').selectable, true)
  assert.equal(snapshot.selectedCount, 3)
  assert.equal(await harness.run.apply(), true)
  const payload = harness.api.calls.find((call) => call.name === 'apply').payload
  assert.deepEqual(payload.allowChanged, ['s-med'])
  assert.deepEqual(
    payload.assignments.map((entry) => entry.sessionId).sort(),
    ['s-high', 's-low', 's-med'],
  )
})

test('preview warnings surface the doc revision drift and disable apply', async () => {
  const harness = createHarness()
  await startQuick(harness)
  harness.store.dispatch('doc', { doc: { ...baseDoc(), revision: 6 }, revision: 6 })
  const snapshot = harness.run.getSnapshot()
  assert.equal(snapshot.preview.warnings.some((warning) => warning.key === 'organize.warning.revision'), true)
  assert.equal(snapshot.canApply, false)
  assert.equal(await harness.run.apply(), false)
})

// ---------------------------------------------------------------------------
// Apply chain
// ---------------------------------------------------------------------------
test('apply flushes, posts the selected assignments and commits exactly once', async () => {
  const harness = createHarness()
  await startQuick(harness)
  harness.calls.order.length = 0
  assert.equal(await harness.run.apply(), true)
  assert.deepEqual(harness.calls.order, ['flush', 'commit'])
  assert.equal(harness.calls.commit, 1, 'apply must call the strict commit exactly once')
  const payload = harness.api.calls.find((call) => call.name === 'apply').payload
  assert.equal(payload.planId, 'plan-1')
  assert.equal(payload.baseRevision, 5)
  assert.equal(payload.profileId, 'default')
  assert.deepEqual(payload.groups, [{ ref: 'n1', name: 'New One', parentId: null }])
  assert.deepEqual(payload.assignments, [
    { sessionId: 's-high', target: { kind: 'new', ref: 'n1' } },
    { sessionId: 's-med', target: { kind: 'existing', id: 'g-1' } },
  ])
  const snapshot = harness.run.getSnapshot()
  assert.equal(snapshot.state, 'done')
  assert.equal(snapshot.applied.length, 2)
  assert.equal(snapshot.plan, null)
  assert.equal(harness.lock.calls.releases, 1)
  assert.equal(snapshot.undo.available, true, 'the baseline was captured after a successful post-check')
  assert.equal(harness.undo.getSnapshot().beforeRevision, 5)
  assert.equal(harness.undo.getSnapshot().afterRevision, 6)
})

test('apply refuses to start the POST when a local write moved the plan revision', async () => {
  const harness = createHarness()
  await startQuick(harness)
  harness.store.dispatch('doc', { doc: { ...baseDoc(), revision: 6 }, revision: 6 })
  // The revision warning disables apply, so force the race through the guard:
  const snapshot = harness.run.getSnapshot()
  assert.equal(snapshot.canApply, false)
  assert.equal(await harness.run.apply(), false)
  assert.equal(harness.api.calls.some((call) => call.name === 'apply'), false)
})

test('a server organize-stale invalidates the preview without releasing the host or editor', async () => {
  const stale = { ok: false, code: 'organize-stale', status: 409, docRevision: 6 }
  const harness = createHarness({ api: { apply: () => stale } })
  await startQuick(harness)
  assert.equal(await harness.run.apply(), false)
  const snapshot = harness.run.getSnapshot()
  assert.equal(snapshot.state, 'failed')
  assert.equal(snapshot.error.key, 'organize.apply.stale')
  assert.equal(snapshot.error.stage, 'apply')
  assert.equal(snapshot.plan, null)
  assert.equal(snapshot.canApply, false)
  assert.equal(harness.lock.calls.releases, 0)
  assert.equal(harness.api.calls.some((call) => call.name === 'stop'), false)
  assert.equal(harness.calls.commit, 0)
  assert.equal(harness.undo.getSnapshot(), null)
})

test('the commit updater rejects a between-apply-and-commit write and keeps the preview', async () => {
  const harness = createHarness()
  await startQuick(harness)
  // Another local write lands after the apply response but before the commit.
  harness.api.handlers.apply = () => {
    harness.store.dispatch('doc', { doc: { ...baseDoc(), revision: 6 }, revision: 6 })
    return { ok: true, doc: appliedDoc(), baseRevision: 5, applied: appliedEntries(), skipped: [], groups: [], warnings: [] }
  }
  assert.equal(await harness.run.apply(), false)
  const snapshot = harness.run.getSnapshot()
  assert.equal(snapshot.state, 'ready')
  assert.equal(snapshot.error.key, 'organize.apply.stale')
  assert.notEqual(snapshot.plan, null, 'plan kept for a retry')
  assert.equal(harness.calls.commit, 1)
  assert.equal(harness.undo.getSnapshot(), null)
  assert.equal(snapshot.undo.available, false)
  assert.equal(harness.lock.calls.releases, 0, 'the lock is retained with the preview')
})

test('a conflict doc without revision+1 fails the post-check and keeps plan/lock/preview', async () => {
  const harness = createHarness()
  await startQuick(harness)
  harness.calls.commitOverride = ({ current }) => ({ ...current.doc, revision: current.revision })
  assert.equal(await harness.run.apply(), false)
  const snapshot = harness.run.getSnapshot()
  assert.equal(snapshot.state, 'ready')
  assert.equal(snapshot.error.key, 'organize.apply.stale')
  assert.notEqual(snapshot.plan, null)
  assert.equal(harness.undo.getSnapshot(), null)
  assert.equal(harness.lock.calls.releases, 0)
})

test('a conflict doc that is revision+1 but lacks the applied content is rejected too', async () => {
  const harness = createHarness()
  await startQuick(harness)
  // Another window committed once: revision matches base+1 but the content is not ours.
  harness.calls.commitOverride = ({ current }) => ({ ...baseDoc(), revision: current.revision + 1 })
  assert.equal(await harness.run.apply(), false)
  const snapshot = harness.run.getSnapshot()
  assert.equal(snapshot.state, 'ready')
  assert.equal(snapshot.error.key, 'organize.apply.stale')
  assert.equal(harness.undo.getSnapshot(), null)
})

test('apply failures keep the preview editable and never capture undo', async () => {
  const failing = createHarness({ api: { apply: () => ({ ok: false, code: 'organize-invalid', status: 422, reason: 'doc' }) } })
  await startQuick(failing)
  assert.equal(await failing.run.apply(), false)
  assert.equal(failing.run.getSnapshot().state, 'ready')
  assert.equal(failing.run.getSnapshot().error.key, 'organize.failed.body')
  assert.equal(failing.undo.getSnapshot(), null)
  assert.equal(await failing.run.apply(), false, 'a retry re-posts instead of committing a stale doc')
  assert.equal(failing.api.calls.filter((call) => call.name === 'apply').length, 2)
})

test('apply re-reads the baseline after its own flush and fails when that flush moved the doc', async () => {
  let flushes = 0
  const harness = createHarness({
    onFlush: (store) => {
      flushes += 1
      if (flushes !== 2) return
      // The apply-time flush lands a queued write: the plan snapshot is stale
      // even though nothing else changed, so the POST must never happen.
      store.dispatch('doc', { doc: { ...baseDoc(), revision: 6 }, revision: 6 })
    },
  })
  await startQuick(harness)
  assert.equal(harness.run.getSnapshot().state, 'ready')
  assert.equal(await harness.run.apply(), false)
  const snapshot = harness.run.getSnapshot()
  assert.equal(snapshot.state, 'failed')
  assert.equal(snapshot.error.key, 'organize.apply.stale')
  assert.equal(harness.api.calls.some((call) => call.name === 'apply'), false)
  assert.equal(harness.calls.commit, 0)
  assert.equal(harness.undo.getSnapshot(), null)
  assert.equal(harness.lock.calls.releases, 0)
  assert.equal(harness.api.calls.some((call) => call.name === 'stop'), false)
})

test('apply cannot run outside ready and never writes when nothing is selected', async () => {
  const harness = createHarness()
  assert.equal(await harness.run.apply(), false)
  await openAndRefresh(harness)
  assert.equal(await harness.run.apply(), false)
  assert.equal(harness.calls.commit, 0)
})

// ---------------------------------------------------------------------------
// Cancel / close
// ---------------------------------------------------------------------------
test('closing a preview detaches, and only explicit discard releases it', async () => {
  const h = createHarness()
  await startQuick(h)
  assert.equal(h.run.requestClose(), true)
  assert.equal(h.api.calls.some((call) => call.name === 'stop'), false)
  assert.equal(h.lock.calls.releases, 1)
  assert.equal(h.run.open(), true)
  await settleRun()
  assert.equal(h.run.getSnapshot().state, 'ready')
  assert.equal(h.run.requestStop(), true)
  assert.equal(h.run.getSnapshot().cancelPrompt, 'release')
  assert.equal(h.run.dismissCancel(), true)
  assert.equal(h.api.calls.some((call) => call.name === 'stop'), false)
  assert.equal(h.run.requestStop(), true)
  assert.equal(await h.run.confirmCancel(), true)
  await settleRun()
  assert.equal(h.run.getSnapshot().state, 'closed')
  assert.deepEqual(h.api.calls.find((call) => call.name === 'stop').payload, { profileId: 'default', runId: 'orgRun-1', action: 'release' })
  assert.equal(h.calls.commit, 0)
})

test('closing during estimate detaches and fences a late admission ticket', async () => {
  let resolveEstimate
  const harness = createHarness({ api: { estimate: () => new Promise((resolve) => { resolveEstimate = resolve }) } })
  skipFirstUse(harness)
  await openAndRefresh(harness)
  const starting = harness.run.start()
  await settleRun()
  assert.equal(harness.run.getSnapshot().state, 'estimating')
  assert.equal(harness.run.requestClose(), true)
  resolveEstimate(okEstimate())
  assert.equal(await starting, false)
  assert.equal(harness.api.calls.some((call) => call.name === 'start' || call.name === 'stop'), false)
  assert.equal(harness.lock.calls.releases, 1)
})

test('closing while applying is refused and closing a done run keeps the terminal state', async () => {
  const applying = createHarness({
    api: {
      apply: () =>
        new Promise(() => {
          /* never settles */
        }),
    },
  })
  await startQuick(applying)
  void applying.run.apply()
  await settleRun()
  assert.equal(applying.run.getSnapshot().state, 'applying')
  assert.equal(applying.run.requestClose(), false)
  assert.equal(await applying.run.confirmCancel(), false, 'there is no live cancellation confirmation')
  assert.equal(applying.calls.commit, 0)

  const done = createHarness()
  await startQuick(done)
  await done.run.apply()
  assert.equal(done.run.requestClose(), true)
  assert.equal(done.run.getSnapshot().state, 'done')
  assert.equal(done.run.getSnapshot().open, false)
})

// ---------------------------------------------------------------------------
// Undo through the controller
// ---------------------------------------------------------------------------
test('undo from the controller clears the snapshot on success and keeps it on conflict', async () => {
  const harness = createHarness()
  await startQuick(harness)
  await harness.run.apply()
  assert.equal(harness.run.getSnapshot().undo.available, true)
  assert.equal(await harness.run.undo(), true)
  assert.equal(harness.undo.getSnapshot(), null)
  assert.equal(harness.calls.notify.at(-1).message, 'organize.undo.done')

  const conflict = createHarness()
  await startQuick(conflict)
  await conflict.run.apply()
  conflict.calls.commitOverride = ({ current }) => ({ ...current.doc, revision: current.revision })
  assert.equal(await conflict.run.undo(), false)
  assert.notEqual(conflict.undo.getSnapshot(), null)
  assert.equal(conflict.calls.notify.at(-1).message, 'organize.undo.failed')
})

test('starting a new run drops the previous undo snapshot (spec §3.11)', async () => {
  const harness = createHarness()
  await startQuick(harness)
  await harness.run.apply()
  assert.notEqual(harness.undo.getSnapshot(), null)
  assert.equal(harness.run.requestClose(), true)
  assert.equal(harness.run.open(), true)
  await settleRun()
  assert.equal(await harness.run.start(), true)
  assert.equal(harness.undo.getSnapshot(), null)
})

test('undo is unavailable without a snapshot and after the document revision moves', async () => {
  const harness = createHarness()
  assert.equal(await harness.run.undo(), false)
  assert.equal(harness.calls.notify.at(-1).message, 'organize.undoUnavailable')
  await startQuick(harness)
  await harness.run.apply()
  harness.store.dispatch('doc', { doc: { ...baseDoc(), revision: 7 }, revision: 7 })
  assert.equal(harness.run.getSnapshot().undo.available, false)
  assert.equal(await harness.run.undo(), false)
  assert.equal(harness.calls.notify.at(-1).message, 'organize.undoUnavailable')
})

// ---------------------------------------------------------------------------
// Failure mapping
// ---------------------------------------------------------------------------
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
  harness.run.setMode('deep')
  await startQuick(harness)
  assert.equal(harness.run.getSnapshot().state, 'confirming')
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

// ---------------------------------------------------------------------------
// Run id (spec §3.4.1): one id per dialog, reused by failed-page retries
// ---------------------------------------------------------------------------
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

// ---------------------------------------------------------------------------
// Time buckets
// ---------------------------------------------------------------------------

test('the time preset sends the four fixed buckets for locally eligible sessions only', async () => {
  const harness = createHarness()
  harness.run.setLogic({ preset: 'time', text: '' })
  skipFirstUse(harness)
  await openAndRefresh(harness)
  await harness.run.start()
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
  harness.run.setLogic({ preset: 'time', text: 'by recency' })
  skipFirstUse(harness)
  await openAndRefresh(harness)
  assert.equal(await harness.run.start(), true)
  const estimates = harness.api.calls.filter((call) => call.name === 'estimate')
  assert.equal(estimates.length, 2)
  assert.notEqual(estimates[0].payload.logic.timeBuckets, undefined)
  assert.equal(estimates[1].payload.logic.timeBuckets, undefined)
  await settleRun()
  assert.equal(harness.run.getSnapshot().state, 'ready')
})

// ---------------------------------------------------------------------------
// Epoch / dispose / lifecycle
// ---------------------------------------------------------------------------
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
  await harness.run.start()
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
  assert.equal(h.run.regenerate(), true)
  assert.equal(h.run.getSnapshot().cancelPrompt, 'release')
  assert.equal(h.api.calls.filter((call) => call.name === 'start').length, 1)
  assert.equal(await h.run.confirmCancel(), true)
  await settleRun()
  assert.equal(h.run.getSnapshot().state, 'closed')
  assert.equal(h.api.calls.filter((call) => call.name === 'start').length, 1)
  assert.equal(await h.run.start(), true)
  await settleRun()
  const posts = h.api.calls.filter((call) => call.name === 'start')
  assert.equal(posts.length, 2)
  assert.notEqual(posts[0].payload.runId, posts[1].payload.runId)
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
  void h.run.start()
  await settleRun()
  assert.equal(h.run.getSnapshot().state, 'ready')
  assert.equal(h.api.calls.filter((call) => call.name === 'start').length, 1)
  assert.equal(h.api.calls.filter((call) => call.name === 'result').length, 1)
})

test('an uncertain start needs authoritative named not-found and a manual exact admission replay', async () => {
  const harness = createHarness({ api: {
    start: () => ({ ok: false, code: 'network' }),
    runStatus: (input) => input.runId ? { ok: false, code: 'organize-run-not-found', status: 404, admissionState: 'unconsumed' } : { ok: true, run: null },
  } })
  await startQuick(harness)
  assert.equal(harness.run.getSnapshot().state, 'retry-admission')
  assert.equal(await harness.run.start(), false)
  assert.equal(harness.run.setLogic({ preset: 'topic' }), false)
  const output = () => harness.api.calls.filter((call) => call.name === 'start').map((call) => call.payload)
  assert.equal(output().length, 1)
  await harness.run.confirm()
  assert.equal(output().length, 2)
  assert.deepEqual(output()[0], output()[1])
  harness.run.dispose()
})

test('an inconclusive status cannot unlock either exact replay or replacement admission', async () => {
  const h = createHarness({ api: {
    start: () => ({ ok: false, code: 'network' }),
    runStatus: (input) => input.runId ? { ok: false, code: 'not-json', status: 404 } : { ok: true, run: null },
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
  assert.equal(await harness.run.confirmCancel(), true)
  assert.deepEqual(harness.api.calls.find((call) => call.name === 'stop').payload, {
    profileId: 'default', runId: harness.api.calls.find((call) => call.name === 'start').payload.runId, action: 'cancel',
  })
  await settleRun()
  assert.equal(harness.run.getSnapshot().run.state, 'cancelling')
  harness.run.dispose()
  assert.equal(harness.api.calls.filter((call) => call.name === 'stop').length, 1)
})

test('failed apply never releases and successful CAS stays pinned when release fails', async () => {
  const failing = createHarness()
  await startQuick(failing)
  failing.calls.commitOverride = () => Object.assign(Error('conflict'), { code: 'conflict' })
  assert.equal(await failing.run.apply(), false)
  assert.equal(failing.calls.commit, 1)
  assert.equal(failing.api.calls.some((call) => call.name === 'stop'), false)
  assert.equal(failing.undo.getSnapshot(), null)
  failing.run.dispose()

  const completed = createHarness({ api: { stop: () => ({ ok: false, code: 'network' }) } })
  await startQuick(completed)
  assert.deepEqual(await Promise.all([completed.run.apply(), completed.run.apply()]), [true, false])
  assert.equal(completed.run.getSnapshot().state, 'done')
  assert.equal(await completed.run.apply(), false)
  completed.run.requestClose()
  assert.equal(completed.run.open(), true)
  await settleRun()
  assert.equal(completed.run.getSnapshot().state, 'done')
  assert.equal(await completed.run.apply(), false)
  assert.equal(completed.calls.commit, 1)
  assert.equal(completed.api.calls.filter((call) => call.name === 'stop').length, 1)
  completed.run.dispose()
})

test('a confirmed CAS returns done while the release response is still pending', async () => {
  const h = createHarness({ api: { stop: () => new Promise(() => {}) } })
  await startQuick(h)
  let outcome
  void h.run.apply().then((value) => { outcome = value })
  await settleRun()
  assert.equal(outcome, true)
  assert.equal(h.run.getSnapshot().state, 'done')
  assert.equal(await h.run.apply(), false)
  assert.equal(h.calls.commit, 1)
})

test('no ticket after reload requires fresh confirmation even for quick mode', async () => {
  const old = createHarness({ api: {
    start: () => ({ ok: false, code: 'network' }),
    runStatus: (input) => input.runId ? { ok: false, code: 'network' } : { ok: true, run: null },
  } })
  await startQuick(old)
  old.run.dispose()
  const next = createHarness({ storage: old.storage })
  await openAndRefresh(next)
  assert.equal(next.run.getSnapshot().state, 'missing')
  assert.equal(await next.run.start(), true)
  assert.equal(next.run.getSnapshot().state, 'confirming')
  assert.equal(next.api.calls.some((call) => call.name === 'start'), false)
})

test('a foreign editor and disabled capability never block read-only discovery', async () => {
  const lock = createFakeLock()
  lock.held = lock.other = true
  const h = createHarness({ storage: null, lock, api: {
    status: () => okStatus({ enabled: false, available: false }),
    runStatus: (input) => ({ ok: true, run: makeRunStatus({ ...input, runId: 'foreign' }, 'ready') }),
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
  const posting = h.run.start()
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

test('review fix: ambiguous CAS retains preview but blocks any further CAS or release', async () => {
  const h = createHarness()
  await startQuick(h)
  h.calls.commitOverride = () => Object.assign(new Error('response dropped'), { code: 'network' })
  assert.equal(await h.run.apply(), false)
  assert.equal(h.run.getSnapshot().plan.planId, 'plan-1')
  assert.equal(h.run.getSnapshot().canApply, false)
  assert.equal(await h.run.apply(), false)
  assert.equal(h.run.requestStop(), false)
  assert.equal(h.run.requestClose(), true)
  assert.equal(h.run.open(), true)
  await settleRun()
  assert.equal(await h.run.claimEditor(), true)
  assert.equal(await h.run.apply(), false)
  assert.equal(h.calls.commit, 1)
  assert.equal(h.api.calls.some((call) => call.name === 'stop'), false)
  assert.equal(h.undo.getSnapshot(), null)
  const pointer = { profileId: 'default', runId: 'orgRun-1' }
  assert.deepEqual(JSON.parse(h.storage.getItem('dsh-session-grove.organize.commit.v1')), pointer)
  h.run.dispose()
  const afterReload = createHarness({ storage: h.storage, api: { runStatus: () => ({
    ok: true, status: 200, run: makeRunStatus(pointer, 'ready'),
  }) } })
  await openAndRefresh(afterReload)
  assert.equal(afterReload.run.getSnapshot().applyUnknown, true)
  assert.equal(afterReload.run.requestStop(), false)
  assert.equal(await afterReload.run.apply(), false)
  assert.equal(afterReload.calls.commit, 0)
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
  const posting = h.run.start()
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
    await h.run.start()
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
    recovery: { load: async () => null, write: async () => {}, dispose: async () => {} },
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
  await h.run.start()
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
  await coordinator.cancel({ ...competitor, action: 'cancel' })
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
  const posting = h.run.start()
  await settleRun()
  assert.equal(h.run.getSnapshot().state, 'missing')
  assert.equal(h.storage.getItem('dsh-session-grove.organize.admission.v1'), null)
  assert.equal(await h.run.confirm(), false)
  assert.equal(await h.run.start(), true)
  assert.equal(h.run.getSnapshot().state, 'confirming')
  assert.equal(h.api.calls.filter(({ name }) => name === 'start').length, 1)
  acknowledgment.resolve({ ok: false, status: 409, code: 'organize-admission-expired' })
  assert.equal(await posting, false)
  assert.equal(h.run.getSnapshot().state, 'confirming')
})

test('the controller module is React-free and only the lock key is read from storage helpers', () => {
  const source = readFileSync(new URL('../../src/client/organize-run.js', import.meta.url), 'utf8')
  assert.equal(/from 'react'/.test(source), false)
  assert.equal(source.includes('localStorage'), false)
  assert.match(source, /from '\.\.\/core\/organize-apply\.js'/)
  assert.match(source, /from '\.\/state\/persistence\.js'/)
  assert.equal(ORGANIZE_LOCK_KEY.includes('organize.lock'), true)
})
