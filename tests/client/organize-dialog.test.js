import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createStore } from '../../src/client/state.js'
import { createOrganizeRun } from '../../src/client/organize-run.js'
import { createUndoStore } from '../../src/client/organize-undo.js'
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

const createFakeApi = (overrides = {}) => {
  const calls = []
  const handlers = {
    status: () => okStatus(),
    estimate: () => okEstimate(),
    plan: () => okPlan(),
    apply: () => ({
      ok: true,
      doc: appliedDoc(),
      baseRevision: 5,
      applied: appliedEntries(),
      skipped: [],
      groups: [{ ref: 'n1', name: 'New One', parentId: null, sessionIds: ['s-high'] }],
      warnings: [],
    }),
    cancel: () => ({ ok: true }),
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
    async organizePlan(payload) {
      calls.push({ name: 'plan', payload })
      return handlers.plan(payload)
    },
    async organizeApply(payload) {
      calls.push({ name: 'apply', payload })
      return handlers.apply(payload)
    },
    async organizeCancel(payload) {
      calls.push({ name: 'cancel', payload })
      return handlers.cancel(payload)
    },
  }
  return facade
}

const createFakeLock = (overrides = {}) => {
  const calls = { phases: [], releases: 0, acquires: 0 }
  const lock = {
    calls,
    held: true,
    mine: true,
    other: false,
    acquire: async () => {
      calls.acquires += 1
      return overrides.acquire ? overrides.acquire() : true
    },
    release: () => {
      calls.releases += 1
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
  const storage = options.storage ?? memoryStorage()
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
    now: () => NOW,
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
}

const startQuick = async (harness) => {
  skipFirstUse(harness)
  await openAndRefresh(harness)
  return harness.run.start()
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
test('quick start flushes, estimates, plans and lands in ready with the preview', async () => {
  const harness = createHarness()
  await startQuick(harness)
  assert.deepEqual(harness.calls.order, ['flush'])
  const names = harness.api.calls.map((call) => call.name)
  assert.deepEqual(names, ['status', 'status', 'estimate', 'plan'])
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
  assert.equal(harness.run.getSnapshot().usage.source, 'estimated')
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
  assert.equal(harness.api.calls.some((call) => call.name === 'plan'), false)
  assert.equal(await harness.run.confirm(), true)
  assert.equal(harness.run.getSnapshot().state, 'ready')
  const planPayload = harness.api.calls.find((call) => call.name === 'plan').payload
  assert.equal(planPayload.allowOverLimit, false)
  assert.equal(planPayload.mode, 'deep')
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
  assert.deepEqual(harness.api.calls.find((call) => call.name === 'plan').payload.modelSelection, selected)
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
  assert.equal(quick.api.calls.find((call) => call.name === 'plan').payload.allowOverLimit, true)

  const deep = createHarness({ api: { estimate: () => over } })
  deep.run.setMode('deep')
  skipFirstUse(deep)
  await openAndRefresh(deep)
  await deep.run.start()
  assert.deepEqual(deep.run.getSnapshot().confirm, { deep: true, overLimit: true })
  await deep.run.confirm()
  assert.equal(deep.api.calls.find((call) => call.name === 'plan').payload.allowOverLimit, true)
})

test('a plan with no candidates is a normal empty preview and can never apply', async () => {
  const emptyEstimate = okEstimate({
    estimate: { calls: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0, timeMs: 0 },
    counts: { eligibleTotal: 2, candidates: 0, empty: 2, unverified: 0, groups: 1 },
  })
  const emptyPlan = okPlan({ planId: null, items: [], groups: [], estimate: emptyEstimate.estimate })
  const harness = createHarness({ api: { estimate: () => emptyEstimate, plan: () => emptyPlan } })
  await startQuick(harness)
  const snapshot = harness.run.getSnapshot()
  assert.equal(snapshot.state, 'ready')
  assert.equal(snapshot.preview.empty, true)
  assert.equal(snapshot.canApply, false)
  assert.equal(await harness.run.apply(), false)
  assert.equal(harness.calls.commit, 0)
  assert.equal(harness.calls.flush, 1, 'only the plan-time flush ran')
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

test('a server organize-stale discards the plan, releases the lock and asks for regeneration', async () => {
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
  assert.equal(harness.lock.calls.releases, 1)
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
  assert.equal(harness.lock.calls.releases, 1)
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
test('closing the preview asks for confirmation, then cancels the plan and releases the lock', async () => {
  const harness = createHarness()
  await startQuick(harness)
  assert.equal(harness.run.requestClose(), false)
  assert.equal(harness.run.getSnapshot().cancelPrompt, true)
  assert.equal(harness.run.getSnapshot().state, 'ready')
  assert.equal(harness.run.dismissCancel(), true)
  assert.equal(harness.run.getSnapshot().cancelPrompt, false)
  assert.equal(harness.run.getSnapshot().state, 'ready', 'dismissing keeps the preview alive')
  assert.notEqual(harness.run.getSnapshot().plan, null)
  assert.equal(harness.run.requestClose(), false)
  assert.equal(harness.run.confirmCancel(), true)
  assert.equal(harness.run.getSnapshot().state, 'cancelled')
  assert.equal(harness.run.getSnapshot().open, false)
  assert.equal(harness.store.getSnapshot().dialog, null)
  assert.equal(harness.lock.calls.releases, 1)
  const cancel = harness.api.calls.find((call) => call.name === 'cancel')
  assert.deepEqual(cancel.payload, { planId: 'plan-1' })
  assert.equal(harness.calls.commit, 0)
})

test('the estimating state is observable and close asks for confirmation before the estimate lands', async () => {
  const harness = createHarness({
    api: {
      estimate: () =>
        new Promise(() => {
          /* never settles: hold the machine in estimating */
        }),
    },
  })
  skipFirstUse(harness)
  await openAndRefresh(harness)
  void harness.run.start()
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(harness.run.getSnapshot().state, 'estimating')
  assert.equal(harness.run.requestClose(), false)
  assert.equal(harness.run.getSnapshot().cancelPrompt, true)
  assert.equal(harness.run.confirmCancel(), true)
  assert.equal(harness.run.getSnapshot().state, 'cancelled')
  assert.equal(harness.lock.calls.releases, 1)
})

test('closing a running run needs the two-step confirmation and writes nothing', async () => {  let releasePlan
  const harness = createHarness({
    api: {
      plan: () =>
        new Promise((resolve) => {
          releasePlan = () => resolve(okPlan())
        }),
    },
  })
  skipFirstUse(harness)
  await openAndRefresh(harness)
  const startPromise = harness.run.start()
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(harness.run.getSnapshot().state, 'running')
  assert.equal(harness.run.requestClose(), false)
  assert.equal(harness.run.getSnapshot().cancelPrompt, true)
  assert.equal(harness.run.getSnapshot().state, 'running')
  assert.equal(harness.run.dismissCancel(), true)
  assert.equal(harness.run.getSnapshot().cancelPrompt, false)
  assert.equal(harness.run.requestClose(), false)
  assert.equal(harness.run.confirmCancel(), true)
  assert.equal(harness.run.getSnapshot().state, 'cancelled')
  assert.equal(harness.lock.calls.releases, 1)
  releasePlan()
  await startPromise
  assert.equal(harness.run.getSnapshot().state, 'cancelled', 'the late plan response is ignored')
  assert.equal(harness.run.getSnapshot().plan, null)
  assert.equal(harness.calls.commit, 0)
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
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(applying.run.getSnapshot().state, 'applying')
  assert.equal(applying.run.requestClose(), false)
  assert.equal(applying.run.confirmCancel(), true, 'confirmCancel still force-closes nothing else')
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
      api: { plan: () => ({ ok: false, code: 'organize-llm-failed', status: 502, reason }) },
    })
    await startQuick(harness)
    const snapshot = harness.run.getSnapshot()
    assert.equal(snapshot.state, 'failed', reason)
    assert.equal(snapshot.error.key, key, reason)
    assert.equal(snapshot.error.stage, 'model', reason)
    assert.equal(snapshot.error.params?.reason, reason)
    if (reason === 'partial') {
      assert.deepEqual(snapshot.error.params, { n: 4, reason: 'partial' })
    }
  }
})

test('a truncated LLM failure gets a dedicated message and detail flag', async () => {
  const harness = createHarness({
    api: { plan: () => ({ ok: false, code: 'organize-llm-failed', status: 502, reason: 'format', truncated: true }) },
  })
  await startQuick(harness)
  const snapshot = harness.run.getSnapshot()
  assert.equal(snapshot.state, 'failed')
  assert.equal(snapshot.error.key, 'organize.failed.truncated')
  assert.deepEqual(snapshot.error.params, { reason: 'format', truncated: true })
  assert.equal(snapshot.error.stage, 'model')
})

test('deep organize-too-large falls back to the generic failure body', async () => {
  const harness = createHarness({
    api: { plan: () => ({ ok: false, code: 'organize-too-large', status: 409 }) },
  })
  harness.run.setMode('deep')
  await startQuick(harness)
  assert.equal(harness.run.getSnapshot().state, 'confirming')
  await harness.run.confirm()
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
test('a failed deep plan retry reuses the runId so the host summary cache survives', async () => {
  let planCalls = 0
  const harness = createHarness({
    api: {
      plan: () => {
        planCalls += 1
        return planCalls === 1
          ? { ok: false, code: 'organize-llm-failed', status: 502, reason: 'timeout' }
          : okPlan()
      },
    },
  })
  harness.run.setMode('deep')
  skipFirstUse(harness)
  await openAndRefresh(harness)
  assert.equal(await harness.run.start(), true)
  assert.equal(harness.run.getSnapshot().state, 'confirming')
  assert.equal(await harness.run.confirm(), false)
  assert.equal(harness.run.getSnapshot().state, 'failed')
  const firstPlan = harness.api.calls.find((call) => call.name === 'plan')
  assert.match(firstPlan.payload.runId, /^orgRun-/)
  // The failed page retry goes through start() again; deep mode confirms first.
  assert.equal(await harness.run.start(), true)
  assert.equal(harness.run.getSnapshot().state, 'confirming')
  assert.equal(await harness.run.confirm(), true)
  const plans = harness.api.calls.filter((call) => call.name === 'plan')
  assert.equal(plans.length, 2)
  assert.equal(plans[1].payload.runId, firstPlan.payload.runId, 'a retry must keep the runId')
  assert.equal(harness.run.getSnapshot().state, 'ready')
})

test('closing and reopening the dialog mints a new runId', async () => {
  const harness = createHarness()
  await startQuick(harness)
  const firstPlan = harness.api.calls.find((call) => call.name === 'plan')
  assert.match(firstPlan.payload.runId, /^orgRun-/)
  assert.equal(harness.run.requestClose(), false, 'the preview needs the cancel confirmation')
  assert.equal(harness.run.confirmCancel(), true)
  assert.equal(harness.run.open(), true)
  assert.equal(await harness.run.start(), true)
  const plans = harness.api.calls.filter((call) => call.name === 'plan')
  assert.equal(plans.length, 2)
  assert.notEqual(plans[1].payload.runId, firstPlan.payload.runId, 'a reopened dialog is a new run')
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
  const plan = harness.api.calls.find((call) => call.name === 'plan').payload
  assert.deepEqual(plan.logic.timeBuckets, buckets)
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
  assert.equal(harness.lock.calls.releases, 2, 'one apply release plus one epoch release')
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
  assert.equal(snapshot.error.key, 'organize.lock.heldByOther')
})

test('regenerate discards the cached plan and starts a fresh run', async () => {
  const harness = createHarness()
  await startQuick(harness)
  const firstPlan = harness.api.calls.find((call) => call.name === 'plan')
  assert.equal(await harness.run.regenerate(), true)
  assert.equal(harness.run.getSnapshot().state, 'ready')
  const cancels = harness.api.calls.filter((call) => call.name === 'cancel')
  assert.equal(cancels.length, 1)
  const plans = harness.api.calls.filter((call) => call.name === 'plan')
  assert.equal(plans.length, 2)
  assert.notEqual(plans[1].payload.runId, firstPlan.payload.runId, 'regenerate is an explicit new run')
  assert.equal(harness.lock.calls.releases, 1, 'the old lock is released before re-acquiring')
  assert.equal(harness.lock.calls.acquires, 2)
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

test('the controller module is React-free and only the lock key is read from storage helpers', () => {
  const source = readFileSync(new URL('../../src/client/organize-run.js', import.meta.url), 'utf8')
  assert.equal(/from 'react'/.test(source), false)
  assert.equal(source.includes('localStorage'), false)
  assert.match(source, /from '\.\.\/core\/organize-apply\.js'/)
  assert.match(source, /from '\.\/state\/persistence\.js'/)
  assert.equal(ORGANIZE_LOCK_KEY.includes('organize.lock'), true)
})
