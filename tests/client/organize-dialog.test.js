import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, statSync } from 'node:fs'
import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import { register, syncBuiltinESMExports } from 'node:module'
import { basename, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { createApi, ORGANIZE_PROTOCOL } from '../../src/client/api.js'
import { canonicalGroupDoc } from '../../src/core/organize-canonical.js'
import { createOptimisticQueue } from '../../src/client/optimistic.js'
import { createStore } from '../../src/client/state.js'
import { createOrganizeLock } from '../../src/client/organize-lock.js'
import { createOrganizeRun } from '../../src/client/organize-run.js'
import { createUndoStore } from '../../src/client/organize-undo.js'
import { createOrganizeRunCoordinator } from '../../src/host/organize-run-coordinator.js'
import { openOrganizeRunRecovery } from '../../src/host/organize-run-recovery.js'
import { registryUnhealthyResponse } from '../../src/host/http/respond.js'
import { ORGANIZE_LOCK_KEY } from '../../src/client/state/persistence.js'
import { makeRequest, makeTempStore, mountRoutes, organizePaths } from '../host/helpers.js'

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
    warnings: [],
  },
]

const planGroups = () => [
  { ref: 'n1', name: 'New One', parentId: null },
  { ref: 'n2', name: 'New Two', parentId: null },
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
  snapshot: { profileId: 'default', docRevision: 5, capturedAt: NOW, mode: 'quick', logic: { preset: '', custom: false } },
  items: planItems(),
  groups: planGroups(),
  estimate: { calls: 1, inputTokens: 100, outputTokens: 50, totalTokens: 150, timeMs: 2000 },
  usage: { calls: 1, inputTokens: 100, outputTokens: 50, totalTokens: 150, completeness: 'reported' },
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
  { sessionId: 's-high', groupId: 'g-new', title: 'High confidence' },
  { sessionId: 's-med', groupId: 'g-1', title: 'Medium confidence' },
]

const settleRun = async () => {
  for (let index = 0; index < 24; index += 1) await Promise.resolve()
}

const envelope = (run, status = 200) => ({ ok: true, status, protocol: ORGANIZE_PROTOCOL, run })
const emptyEdits = () => ({ groups: null, items: [] })
const digestDoc = (doc) => createHash('sha256').update(canonicalGroupDoc(doc)).digest('hex')
const makeRunStatus = ({ profileId, runId, draftRevision = 0, applyRevision = 0 }, state, seq = 1, error = null) => ({
  profileId, runId, state, seq, hostEpoch: 'host-fixture', stage: error?.stage ?? (state === 'ready' ? 'preview' : 'summary'),
  updatedAt: NOW, progress: { total: 4, processed: 4, succeeded: 4, skipped: 0, retrying: 0, counts: okEstimate().counts },
  usage: { calls: 1, inputTokens: 100, outputTokens: 50, totalTokens: 150, completeness: 'reported' },
  error, expiresAt: null,
  ...(['ready', 'closed', 'applying', 'apply-unknown', 'preview-unsaved'].includes(state)
    ? { draftRevision: state === 'preview-unsaved' ? null : draftRevision, applyRevision } : {}),
})

const createFakeApi = (overrides = {}, { readDocument, onApply }) => {
  let active = null
  let seq = 0
  let runState = overrides.runState ?? 'ready'
  let draftRevision = 0
  let edits = emptyEdits()
  let applyRevision = 0
  let hostEpoch = 'host-fixture'
  let outcome = null
  let receipt = null
  let settling = false
  let lastRun = null
  let lastPreview = null
  const hostWrites = []
  const statusOf = (target, state, error = null) => ({
    ...makeRunStatus(target, state, seq, error),
    hostEpoch,
    ...(['ready', 'closed', 'applying', 'apply-unknown', 'preview-unsaved'].includes(state)
      ? { draftRevision: state === 'preview-unsaved' ? null : draftRevision, applyRevision,
          ...(overrides.planId ? { planId: overrides.planId } : {}) } : {}),
    ...(outcome ?? {}),
    ...(settling ? { settling } : {}),
  })
  const resultOf = (runId, value) => ({ ok: true, status: 200, protocol: ORGANIZE_PROTOCOL, runId, receipt: value })
  const calls = []
  const handlers = {
    status: () => okStatus(),
    estimate: () => okEstimate(),
    plan: () => okPlan(),
    start: (input) => envelope(makeRunStatus(input, 'queued', 0), 202),
    stop: (input) => envelope({ ...statusOf(input, input.action === 'cancel' ? 'cancelling' : 'closed'),
      ...(input.action === 'release' ? { draftRevision: input.draftRevision, applyRevision: input.applyRevision } : {}) }),
    ...overrides,
  }
  const facade = {
    calls,
    handlers,
    hostWrites,
    setRunState: (state) => { runState = state },
    setSettling: (value) => { settling = value },
    setOutcome: (value) => { outcome = value },
    setHostEpoch: (value) => { hostEpoch = value },
    setDraft: (revision, value) => { draftRevision = revision; edits = structuredClone(value) },
    setApplyRevision: (revision) => { applyRevision = revision },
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
    ...(typeof handlers.candidates === 'function' ? {
      async organizeCandidates(profileId) {
        calls.push({ name: 'candidates', profileId })
        return handlers.candidates(profileId)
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
      draftRevision = 0
      edits = emptyEdits()
      applyRevision = 0
      outcome = null
      receipt = null
      return handlers.start(payload)
    },
    async organizeRunStatus(payload) {
      calls.push({ name: 'run-status', payload })
      if (handlers.runStatus) {
        const reply = await handlers.runStatus(payload)
        lastRun = reply.run ?? null
        return reply.ok === true && reply.status === 200 ? { protocol: ORGANIZE_PROTOCOL, ...reply } : reply
      }
      const matches = payload.runId ? active?.runId === payload.runId :
        ['queued', 'running', 'ready', 'cancelling', 'interrupted', 'preview-unsaved', 'apply-unknown'].includes(runState) || receipt !== null
      if (active?.profileId === payload.profileId && matches) {
        seq += 1
        lastRun = statusOf(active, runState, handlers.runError ?? null)
        return envelope(lastRun)
      }
      return payload.runId ? { ok: false, status: 404, code: 'organize-run-not-found', admissionState: 'closed' } : envelope(null)
    },
    async organizeRunResult(payload) {
      calls.push({ name: 'result', payload })
      if (handlers.runResult) return handlers.runResult(payload)
      if (receipt?.runId === payload.runId && runState === 'closed') return resultOf(payload.runId, receipt)
      const result = await handlers.plan(payload)
      if (result.ok !== true) return result
      lastPreview = result
      const run = facade.organizeRunStatus === standardStatus ? lastRun : (await facade.organizeRunStatus(payload))?.run
      return { ...result, ok: true, status: 200, protocol: ORGANIZE_PROTOCOL, runId: payload.runId, run,
        draftRevision: run?.draftRevision, applyRevision: run?.applyRevision, edits,
        editable: run?.state === 'ready' && !result.code,
        ...(run?.state === 'preview-unsaved' ? { code: 'organize-preview-unsaved' } : {}) }
    },
    async organizeDraft(payload) {
      calls.push({ name: 'draft', payload })
      if (handlers.draft) return handlers.draft(payload)
      if (payload.action === 'retryReady') {
        runState = 'ready'
        return { ok: true, status: 200, draftRevision, edits, run: statusOf(payload, 'ready') }
      }
      if (JSON.stringify(payload.edits) !== JSON.stringify(edits)) {
        if (payload.draftRevision !== draftRevision) return { ok: false, status: 409, code: 'organize-draft-conflict', draftRevision }
        edits = structuredClone(payload.edits)
        draftRevision += 1
      }
      return { ok: true, status: 200, draftRevision, edits }
    },
    async organizeApply(payload) {
      calls.push({ name: 'apply', payload })
      const reject = (code = 'organize-invalid') => {
        applyRevision = payload.applyRevision + 1
        outcome = { attemptId: payload.attemptId, applyOutcome: 'rejected' }
        return { ok: false, status: 409, code, ...outcome, applyRevision }
      }
      const succeed = (patch = {}, doc = appliedDoc()) => {
        const changed = new Map(edits.items.map((item) => [item.sessionId, item]))
        const groups = new Map((edits.groups ?? lastPreview.groups).map((group) => [group.ref, group]))
        const selected = lastPreview.items.map((item) => ({ ...item, ...changed.get(item.sessionId) }))
          .filter((item) => item.selected && item.target && !item.skipped &&
            (!item.warnings.length || item.allowed && item.warnings.every((code) => ['titleChanged', 'contentChanged'].includes(code))))
        hostWrites.push({ input: payload, assignments: selected.map(({ sessionId, target }) => ({ sessionId, target })),
          groups: [...new Set(selected.filter(({ target }) => target.kind === 'new').map(({ target }) => target.ref))]
            .map((ref) => groups.get(ref)) })
        receipt = { profileId: payload.profileId, runId: payload.runId, planId: payload.planId,
          attemptId: payload.attemptId, draftRevision: payload.draftRevision,
          baseRevision: payload.baseRevision, afterRevision: payload.baseRevision + 1,
          baselineDigest: digestDoc(readDocument()), applied: selected.map(({ sessionId, target, title }) => ({
            sessionId, groupId: target.kind === 'existing' ? target.id : target.ref === 'n1' ? 'g-new' : target.ref, title,
          })), skipped: [], ...patch }
        onApply({ ...doc, revision: receipt.afterRevision })
        outcome = { attemptId: payload.attemptId, applyOutcome: 'success' }
        runState = 'closed'
        return resultOf(payload.runId, receipt)
      }
      return handlers.apply ? handlers.apply(payload, { reject, succeed }) : succeed()
    },
    async organizeStop(payload) {
      calls.push({ name: 'stop', payload })
      seq += 1
      const result = await handlers.stop(payload)
      if (result.ok) runState = result.run.state
      return result.ok ? { protocol: ORGANIZE_PROTOCOL, ...result } : result
    },
  }
  const standardStatus = facade.organizeRunStatus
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

const createPausedHeartbeatFixture = () => {
  const storage = memoryStorage()
  let at = NOW
  let ids = 0
  const now = () => at
  const lock = createOrganizeLock({
    storage,
    now,
    wait: async () => {},
    random: () => 0,
    uuid: (prefix) => `${prefix}-${++ids}`,
    // The window's clock advances while its scheduled heartbeat is suspended.
    setIntervalImpl: () => 1,
    clearIntervalImpl: () => {},
    windowRef: {},
    documentRef: {},
  })
  return { storage, lock, now, advance: (ms) => { at += ms } }
}

const createHarness = (options = {}) => {
  const storage = Object.hasOwn(options, 'storage') ? options.storage : memoryStorage()
  const store = createStore({ storage: null })
  let hostDoc = options.doc ?? baseDoc()
  store.dispatch('load-success', { doc: hostDoc, revision: hostDoc.revision, profileId: 'default' })
  const api = createFakeApi(options.api ?? {}, {
    readDocument: () => hostDoc,
    onApply: (doc) => { hostDoc = doc; options.onHostApply?.(doc) },
  })
  const calls = { flush: 0, commit: 0, notify: [], order: [], commitOverride: null }
  const lock = options.lock ?? createFakeLock()
  const undo = options.undo ?? createUndoStore()
  let ids = 0
  const commit = options.commit?.(store) ?? (async (updater) => {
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
  })
  const flush = async () => {
    calls.flush += 1
    calls.order.push('flush')
    if (typeof options.onFlush === 'function') await options.onFlush(store)
  }
  const refreshDocument = async () => {
    calls.order.push('refresh')
    if (options.refreshDocument) return options.refreshDocument(store)
    if (store.getSnapshot().revision < hostDoc.revision) {
      store.dispatch('doc', { doc: hostDoc, revision: hostDoc.revision })
    }
  }
  const run = createOrganizeRun({
    api,
    store,
    commit,
    flush,
    refreshDocument,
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

const estimateForConfirmation = async (harness) => {
  const executionCalls = () => harness.api.calls.filter(({ name }) => ['start', 'result', 'apply', 'stop'].includes(name))
  const before = executionCalls()
  const commits = harness.calls.commit
  const estimated = await harness.run.start()
  await settleRun()
  assert.deepEqual(executionCalls(), before, 'estimate must not start or mutate a run')
  assert.equal(harness.calls.commit, commits)
  if (estimated) assert.equal(harness.run.getSnapshot().state, 'confirming')
  return estimated
}

const startQuick = async (harness) => {
  skipFirstUse(harness)
  await openAndRefresh(harness)
  if (!await estimateForConfirmation(harness)) return false
  const admitted = await harness.run.confirm()
  await settleRun()
  return admitted
}

const confirmCurrentPrompt = (run) => {
  const promptToken = run.getSnapshot().cancelPromptToken
  assert.ok(promptToken)
  return run.confirmCancel(promptToken)
}

const findItem = (snapshot, sessionId) => snapshot.preview.pending.find((item) => item.sessionId === sessionId) ??
  [...snapshot.preview.groups, ...snapshot.preview.existing].flatMap((section) => section.items).find((item) => item.sessionId === sessionId)

// ---------------------------------------------------------------------------
// Entry matrix
// ---------------------------------------------------------------------------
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

// ---------------------------------------------------------------------------
// Start / confirm
// ---------------------------------------------------------------------------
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

test('toggleItem and toggleGroup retain unchecked group cards in place and update summary.newGroups', async () => {
  const harness = createHarness()
  await startQuick(harness)
  // Unchecking the only selected member keeps New One as a dimmed card (selectedCount === 0) instead of moving it to pending.
  assert.equal(harness.run.toggleItem('s-high'), true)
  let snapshot = harness.run.getSnapshot()
  assert.equal(snapshot.preview.groups.length, 2)
  assert.equal(snapshot.preview.groups.find((group) => group.ref === 'n1').selectedCount, 0)
  assert.equal(snapshot.preview.summary.newGroups, 0)
  assert.equal(snapshot.preview.pending.some((item) => item.sessionId === 's-high'), false)
  assert.equal(snapshot.selectedCount, 1)
  // Re-checking restores selectedCount on n1.
  assert.equal(harness.run.toggleItem('s-high'), true)
  snapshot = harness.run.getSnapshot()
  assert.equal(snapshot.preview.groups.find((group) => group.ref === 'n1').selectedCount, 1)
  assert.equal(snapshot.preview.summary.newGroups, 1)

  // Group checkbox selects the whole group / clears it while keeping the card in place.
  assert.equal(harness.run.toggleGroup('new:n1'), true)
  assert.equal(harness.run.getSnapshot().preview.groups.find((group) => group.ref === 'n1').selectedCount, 0)
  assert.equal(harness.run.getSnapshot().preview.summary.newGroups, 0)
  assert.equal(harness.run.toggleGroup('new:n1'), true, 'the unchecked group card is re-selectable in place')
  assert.equal(harness.run.getSnapshot().preview.groups.find((group) => group.ref === 'n1').selectedCount, 1)
  assert.equal(harness.run.getSnapshot().preview.summary.newGroups, 1)

  // Selecting the low-confidence item activates its group (n2) and clears pending flag.
  assert.equal(harness.run.toggleItem('s-low'), true)
  snapshot = harness.run.getSnapshot()
  assert.deepEqual(
    snapshot.preview.groups.map((group) => group.ref).sort(),
    ['n1', 'n2'],
  )
  assert.equal(snapshot.preview.groups.find((group) => group.ref === 'n2').selectedCount, 1)
  assert.equal(snapshot.preview.summary.newGroups, 2)
  assert.equal(findItem(snapshot, 's-low').pending, false)
  // Group-level toggle covers the existing-group section too, keeping the card visible with selectedCount === 0.
  assert.equal(harness.run.toggleGroup('existing:g-1'), true)
  snapshot = harness.run.getSnapshot()
  assert.equal(snapshot.preview.existing.length, 1)
  assert.equal(snapshot.preview.existing[0].selectedCount, 0)
  assert.equal(harness.run.toggleGroup('bogus'), false)
})

test('skipped rows expose copies, restore prior selection, and stay out of Apply', async () => {
  const h = createHarness()
  const apply = h.api.handlers.apply
  await startQuick(h)
  assert.deepEqual(h.run.getSnapshot().preview.skipped, [])
  assert.equal(h.run.skipItem('s-med'), true)
  assert.equal(h.run.getSnapshot().preview.existing.length, 0)
  assert.equal(findItem(h.run.getSnapshot(), 's-med'), undefined)
  assert.equal(h.run.skipItem('s-med'), true)
  assert.equal(h.run.getSnapshot().preview.existing.length, 1)
  assert.equal(h.run.skipItem('s-high'), true)
  assert.equal(h.run.skipItem('s-low'), true)
  let snapshot = h.run.getSnapshot()
  assert.equal(snapshot.preview.groups.length, 0)
  assert.equal(snapshot.selectedCount, 1)
  assert.equal(findItem(snapshot, 's-high'), undefined)
  assert.equal(findItem(snapshot, 's-low'), undefined)
  assert.deepEqual(snapshot.preview.skipped.map(({ sessionId, title, selected, wasSelected }) => ({ sessionId, title, selected, wasSelected })), [
    { sessionId: 's-high', title: 'High confidence', selected: false, wasSelected: true },
    { sessionId: 's-low', title: 'Low confidence', selected: false, wasSelected: false },
  ])
  snapshot.preview.skipped[0].target.ref = 'tampered'
  snapshot.preview.skipped[0].warnings.length = 0

  h.api.handlers.apply = (_input, { reject }) => reject('organize-run-io')
  assert.equal(await h.run.apply(), false)
  await settleRun()
  const writes = () => h.api.calls.filter(({ name }) => name === 'apply').map(({ payload }) => payload)
  assert.deepEqual(writes(), [{
    profileId: 'default', runId: 'orgRun-1', hostEpoch: 'host-fixture', planId: 'plan-1',
    baseRevision: 5, draftRevision: 1, applyRevision: 0, attemptId: 'orgApply-2',
  }])
  assert.deepEqual(h.api.calls.find(({ name }) => name === 'draft').payload.edits.items, [
    { sessionId: 's-high', target: { kind: 'new', ref: 'n1' }, selected: false, skipped: true, wasSelected: true, allowed: false },
    { sessionId: 's-low', target: { kind: 'new', ref: 'n2' }, selected: false, skipped: true, wasSelected: false, allowed: false },
  ])
  assert.equal(h.api.hostWrites.length, 0)
  assert.equal(h.calls.commit, 0)
  assert.deepEqual(h.run.getSnapshot().preview.skipped[0].target, { kind: 'new', ref: 'n1' })

  assert.equal(h.run.skipItem('s-high'), true)
  assert.equal(h.run.skipItem('s-low'), true)
  assert.equal(h.run.skipItem('missing'), false)
  snapshot = h.run.getSnapshot()
  assert.deepEqual(snapshot.preview.skipped, [])
  assert.equal(findItem(snapshot, 's-high').selected, true)
  assert.equal(findItem(snapshot, 's-low').selected, false)
  assert.equal(findItem(snapshot, 's-low').pending, true)
  h.api.handlers.apply = apply
  assert.equal(await h.run.apply(), true)
  assert.deepEqual(writes()[1], {
    profileId: 'default', runId: 'orgRun-1', hostEpoch: 'host-fixture', planId: 'plan-1',
    baseRevision: 5, draftRevision: 2, applyRevision: 1, attemptId: 'orgApply-3',
  })
  assert.deepEqual(h.api.hostWrites[0].assignments, [
    { sessionId: 's-high', target: { kind: 'new', ref: 'n1' } },
    { sessionId: 's-med', target: { kind: 'existing', id: 'g-1' } },
  ])
  assert.deepEqual(h.api.calls.filter(({ name }) => name === 'draft').at(-1).payload.edits, emptyEdits())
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
  // The fresh group renders immediately as an unchecked card (selectedCount === 0) without inflating summary.newGroups.
  assert.equal(snapshot.preview.groups.find((group) => group.ref === 'n9').selectedCount, 0)
  assert.equal(snapshot.preview.summary.newGroups, 1)
  assert.equal(harness.run.toggleItem('s-none'), true)
  snapshot = harness.run.getSnapshot()
  assert.equal(snapshot.preview.groups.find((group) => group.ref === 'n9').name, 'New Nine')
  assert.equal(snapshot.preview.groups.find((group) => group.ref === 'n9').parentId, 'g-1')
  assert.equal(snapshot.preview.groups.find((group) => group.ref === 'n9').selectedCount, 1)
  assert.equal(snapshot.preview.summary.newGroups, 2)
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
  assert.deepEqual(snapshot.preview.groups.map((group) => group.ref), ['n2'], 'the merged group n1 disappears while n2 stays')
  assert.equal(snapshot.preview.summary.newGroups, 0)
  assert.equal(findItem(snapshot, 's-high').target.id, 'g-1')
  assert.equal(snapshot.preview.existing.find((section) => section.id === 'g-1').items.length, 2)

  // Select the low item, then merge its group into the existing one.
  assert.equal(harness.run.toggleItem('s-low'), true)
  assert.equal(harness.run.getSnapshot().preview.groups[0].ref, 'n2')
  assert.equal(harness.run.getSnapshot().preview.summary.newGroups, 1)
  assert.equal(harness.run.mergeGroup('n2', { kind: 'existing', id: 'g-1' }), true)
  snapshot = harness.run.getSnapshot()
  assert.equal(snapshot.preview.groups.length, 0)
  assert.equal(snapshot.preview.existing[0].items.length, 3)
  assert.equal(harness.run.mergeGroup('n2', { kind: 'existing', id: 'g-1' }), false, 'the ref is gone')
  assert.equal(harness.run.mergeGroup('n1', { kind: 'new', ref: 'n1' }), false, 'a group cannot merge into itself')
})

test('v2 Apply shows titled skips for changes and removal that happened after the preview', async () => {
  const changed = [
    { sessionId: 's-high', reason: 'titleChanged', title: 'High confidence' },
    { sessionId: 's-med', reason: 'removed', title: 'Medium confidence' },
  ]
  const h = createHarness({ api: { apply: (_input, { succeed }) => succeed({ applied: [], skipped: changed }, baseDoc()) } })
  await startQuick(h)
  assert.equal(h.run.getSnapshot().selectedCount, 2)
  assert.equal(h.run.allowChanged('s-high'), false, 'a durable preview does not authorize racing changes')
  assert.equal(h.run.allowChanged('s-med'), false)
  assert.equal(await h.run.apply(), true)
  assert.deepEqual(h.run.getSnapshot().applied, [])
  assert.deepEqual(h.run.getSnapshot().skipped, changed)
  assert.deepEqual(h.store.getSnapshot().doc, { ...baseDoc(), revision: 6 })
  assert.equal(h.api.hostWrites.length, 1)
  assert.equal(h.calls.commit, 0)
})

test('group and pending toggles only flip selectable rows in the v2 draft', async () => {
  const items = planItems().map((item) => item.sessionId === 's-low'
    ? { ...item, target: { kind: 'new', ref: 'n1' } }
    : item.sessionId === 's-med' ? { ...item, target: null, selected: false, pending: true } : item)
  const h = createHarness({ api: { plan: () => okPlan({ items }) } })
  await startQuick(h)
  assert.equal(h.run.getSnapshot().preview.groups.length, 1)
  assert.equal(h.run.toggleGroup('new:n1'), true)
  const snapshot = h.run.getSnapshot()
  assert.equal(findItem(snapshot, 's-high').selected, true)
  assert.equal(findItem(snapshot, 's-low').selected, true)
  assert.equal(findItem(snapshot, 's-med').selected, false)
  assert.equal(findItem(snapshot, 's-med').selectable, false)
  assert.equal(h.run.toggleItem('s-med'), false)
  assert.equal(h.run.toggleGroup('pending'), false)
  assert.equal(h.run.allowChanged('s-med'), false)
  assert.equal(snapshot.selectedCount, 2)
  assert.equal(await h.run.apply(), true)
  assert.deepEqual(h.api.calls.find(({ name }) => name === 'draft').payload.edits.items, [
    { sessionId: 's-low', target: { kind: 'new', ref: 'n1' }, selected: true, skipped: false, wasSelected: false, allowed: false },
  ])
  assert.deepEqual(h.api.hostWrites[0].assignments.map(({ sessionId }) => sessionId), ['s-high', 's-low'])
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
test('apply flushes, sends the exact draft identity and performs only one host write', async () => {
  const harness = createHarness()
  await startQuick(harness)
  harness.calls.order.length = 0
  assert.equal(await harness.run.apply(), true)
  assert.deepEqual(harness.calls.order, ['flush', 'refresh'])
  assert.equal(harness.calls.commit, 0, 'only Undo uses the generic strict commit')
  assert.equal(harness.api.hostWrites.length, 1)
  const payload = harness.api.calls.find((call) => call.name === 'apply').payload
  assert.deepEqual(payload, { profileId: 'default', runId: 'orgRun-1', hostEpoch: 'host-fixture', planId: 'plan-1',
    baseRevision: 5, draftRevision: 0, applyRevision: 0, attemptId: 'orgApply-2' })
  assert.deepEqual(harness.api.hostWrites[0].groups, [planGroups()[0]])
  assert.deepEqual(harness.api.hostWrites[0].assignments, [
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

test('a definite server stale result preserves a read-only preview without releasing the host or editor', async () => {
  let stale = false
  const harness = createHarness({ api: {
    plan: () => okPlan(stale ? { code: 'organize-stale', docRevision: 6 } : {}),
    apply: (_input, { reject }) => {
      stale = true
      return { ...reject('organize-stale'), docRevision: 6 }
    },
  } })
  await startQuick(harness)
  assert.equal(await harness.run.apply(), false)
  await settleRun()
  const snapshot = harness.run.getSnapshot()
  assert.equal(snapshot.state, 'ready')
  assert.equal(snapshot.error.key, 'organize.apply.stale')
  assert.equal(snapshot.error.stage, 'apply')
  assert.equal(snapshot.plan.planId, 'plan-1')
  assert.equal(snapshot.canEdit, false)
  assert.equal(snapshot.canRegenerate, true)
  assert.equal(snapshot.canApply, false)
  assert.equal(harness.lock.calls.releases, 0)
  assert.equal(harness.api.calls.some((call) => call.name === 'stop'), false)
  assert.equal(harness.calls.commit, 0)
  assert.equal(harness.undo.getSnapshot(), null)
})

test('host baseline rejection after a competing write keeps the preview and sends no generic commit', async () => {
  const harness = createHarness()
  await startQuick(harness)
  harness.api.handlers.apply = (_input, { reject }) => {
    harness.store.dispatch('doc', { doc: { ...baseDoc(), revision: 6 }, revision: 6 })
    return reject('organize-stale')
  }
  assert.equal(await harness.run.apply(), false)
  const awaiting = harness.run.getSnapshot()
  assert.equal(awaiting.canDeferPreview, false)
  assert.equal(awaiting.canApply, false)
  await settleRun()
  const snapshot = harness.run.getSnapshot()
  assert.equal(snapshot.state, 'ready')
  assert.equal(snapshot.error.key, 'organize.apply.stale')
  assert.notEqual(snapshot.plan, null, 'plan kept for a retry')
  assert.equal(harness.calls.commit, 0)
  assert.equal(harness.api.hostWrites.length, 0)
  assert.equal(harness.undo.getSnapshot(), null)
  assert.equal(snapshot.undo.available, false)
  assert.equal(harness.lock.calls.releases, 0, 'the lock is retained with the preview')
})

test('an old candidate-document response cannot authorize a write or discard', async () => {
  const harness = createHarness()
  await startQuick(harness)
  harness.api.handlers.apply = () => ({ ok: true, status: 200, doc: appliedDoc(), baseRevision: 5, applied: appliedEntries() })
  assert.equal(await harness.run.apply(), false)
  const snapshot = harness.run.getSnapshot()
  assert.equal(snapshot.state, 'ready')
  assert.equal(snapshot.applyUnknown, true)
  assert.equal(harness.run.requestStop(), false)
  assert.equal(harness.calls.commit, 0)
  assert.notEqual(snapshot.plan, null)
  assert.equal(harness.undo.getSnapshot(), null)
  assert.equal(harness.lock.calls.releases, 0)
})

test('a competing document at base+1 is never proof of this Apply', async () => {
  const harness = createHarness()
  await startQuick(harness)
  // Another window committed once: revision matches base+1 but the content is not ours.
  harness.api.handlers.apply = () => {
    harness.store.dispatch('doc', { doc: { ...baseDoc(), revision: 6 }, revision: 6 })
    return { ok: false, status: 409, code: 'conflict' }
  }
  assert.equal(await harness.run.apply(), false)
  const snapshot = harness.run.getSnapshot()
  assert.equal(snapshot.state, 'ready')
  assert.equal(snapshot.applyUnknown, true)
  assert.equal(harness.undo.getSnapshot(), null)
})

test('apply failures keep the preview editable and never capture undo', async () => {
  const failing = createHarness({ api: { apply: (_input, { reject }) => reject() } })
  await startQuick(failing)
  assert.equal(await failing.run.apply(), false)
  await settleRun()
  assert.equal(failing.run.getSnapshot().state, 'ready')
  assert.equal(failing.run.getSnapshot().error.key, 'organize.failed.body')
  assert.equal(failing.undo.getSnapshot(), null)
  assert.equal(await failing.run.apply(), false, 'a retry re-posts instead of committing a stale doc')
  assert.equal(failing.api.calls.filter((call) => call.name === 'apply').length, 2)
  const [first, second] = failing.api.calls.filter(({ name }) => name === 'apply').map(({ payload }) => payload)
  assert.equal(second.applyRevision, first.applyRevision + 1)
  assert.notEqual(second.attemptId, first.attemptId)
  assert.equal(failing.calls.commit, 0)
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
  assert.equal(snapshot.state, 'ready')
  assert.equal(snapshot.plan.planId, 'plan-1')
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

for (const boundary of ['document flush', 'draft ACK']) {
  test(`Apply refuses a different same-revision GroupDoc during ${boundary}`, async (t) => {
    const gate = Promise.withResolvers()
    const entered = Promise.withResolvers()
    let applyClick = false
    const h = createHarness({
      onFlush: () => {
        if (!applyClick || boundary !== 'document flush') return
        entered.resolve()
        return gate.promise
      },
    })
    t.after(() => h.run.dispose())
    await startQuick(h)
    if (boundary === 'draft ACK') {
      assert.equal(h.run.setTarget('s-med', { kind: 'new', ref: 'n1' }), true)
      h.api.handlers.draft = async ({ edits }) => {
        h.api.setDraft(1, edits)
        entered.resolve()
        await gate.promise
        return { ok: true, status: 200, draftRevision: 1, edits }
      }
    }
    applyClick = true
    const applying = h.run.apply()
    await entered.promise
    assert.deepEqual(applyPosts(h), [])
    const replacement = baseDoc()
    replacement.groups[0].name = 'Same revision, different document'
    h.store.dispatch('doc', { doc: replacement, revision: replacement.revision })
    assert.deepEqual(h.store.getSnapshot().doc, replacement)
    gate.resolve()
    assert.equal(await applying, false)
    assert.deepEqual(applyPosts(h), [])
    assert.equal(h.api.hostWrites.length, 0)
    assert.equal(h.calls.commit, 0)
    const snapshot = h.run.getSnapshot()
    assert.equal(snapshot.state, 'ready')
    assert.equal(snapshot.error.key, 'organize.apply.stale')
    assert.equal(h.undo.getSnapshot(), null)
    if (boundary === 'draft ACK') {
      assert.equal(snapshot.draftStatus.kind, 'saved')
      assert.equal(snapshot.draftStatus.draftRevision, 1)
      assert.equal(findItem(snapshot, 's-med').target.ref, 'n1')
    }
  })
}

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
  const firstPrompt = h.run.getSnapshot().cancelPromptToken
  assert.equal(h.run.dismissCancel(firstPrompt), true)
  assert.equal(h.api.calls.some((call) => call.name === 'stop'), false)
  assert.equal(h.run.requestStop(), true)
  assert.equal(await h.run.confirmCancel(firstPrompt), false)
  assert.equal(h.run.dismissCancel(firstPrompt), false)
  assert.equal(h.run.getSnapshot().cancelPrompt, 'release')
  assert.equal(h.api.calls.some((call) => call.name === 'stop'), false)
  assert.equal(await confirmCurrentPrompt(h.run), true)
  await settleRun()
  assert.equal(h.run.getSnapshot().open, false)
  assert.deepEqual(h.api.calls.find((call) => call.name === 'stop').payload, { profileId: 'default', runId: 'orgRun-1', hostEpoch: 'host-fixture', action: 'release', planId: 'plan-1', draftRevision: 0, applyRevision: 0, expectedState: 'ready' })
  assert.equal(h.calls.commit, 0)
})

test('a release prompt expires across a profile round trip even if the same preview returns', async (t) => {
  const h = createHarness()
  t.after(() => h.run.dispose())
  await startQuick(h)
  assert.equal(h.run.requestStop(), true)
  const original = h.run.getSnapshot().cancelPromptToken
  h.store.dispatch('load-success', { doc: baseDoc(), revision: 5, profileId: 'work' })
  h.store.dispatch('load-success', { doc: baseDoc(), revision: 5, profileId: 'default' })
  await openAndRefresh(h)
  assert.equal(h.run.requestStop(), true)
  assert.equal(await h.run.confirmCancel(original), false)
  assert.equal(h.api.calls.some(({ name }) => name === 'stop'), false)
  assert.equal(await confirmCurrentPrompt(h.run), true)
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

test('release losing the expiry race unlocks the UI and preserves the actual terminal state', async () => {
  let finishStop
  const h = createHarness({ api: { stop: () => new Promise((resolve) => { finishStop = resolve }) } })
  await startQuick(h)
  const target = h.run.getSnapshot().run
  assert.equal(h.run.requestDismiss(), true)
  assert.equal(h.run.getSnapshot().cancelPrompt, 'release')
  assert.equal(await h.run.apply(), false)
  const promptToken = h.run.getSnapshot().cancelPromptToken
  const stopping = h.run.confirmCancel(promptToken)
  assert.equal(h.run.getSnapshot().stopPending, 'release')
  assert.equal(await h.run.confirmCancel(promptToken), false)
  assert.equal(await h.run.apply(), false)
  finishStop({ ok: true, status: 200, run: makeRunStatus(target, 'expired', target.seq + 1) })
  assert.equal(await stopping, false)
  assert.equal(h.run.getSnapshot().stopPending, null)
  assert.equal(h.run.getSnapshot().state, 'expired')
  assert.deepEqual(h.run.getSnapshot().stopError, { code: 'expired', key: 'organize.run.releaseFailed' })
  assert.equal(h.run.getSnapshot().open, true)
  assert.equal(h.run.requestDismiss(), true)
  assert.equal(h.calls.commit, 0)
  assert.equal(h.api.calls.filter(({ name }) => name === 'stop').length, 1)
})

test('a stop response for another host epoch cannot close the preview', async () => {
  const h = createHarness({ api: { stop: (input) => ({
    ok: true, status: 200, run: { ...makeRunStatus(input, 'closed', 99), hostEpoch: 'old-host' },
  }) } })
  await startQuick(h)
  // Keep the authoritative status in the current epoch regardless of the POST reply.
  const target = h.run.getSnapshot().run
  h.api.organizeRunStatus = async () => envelope(target)
  h.run.requestDismiss()
  assert.equal(await confirmCurrentPrompt(h.run), false)
  await settleRun()
  assert.equal(h.run.getSnapshot().open, true)
  assert.equal(h.run.getSnapshot().state, 'ready')
  assert.equal(h.run.getSnapshot().stopPending, 'release')
  assert.equal(h.run.getSnapshot().canApply, false)
  assert.deepEqual(h.run.getSnapshot().stopError, { code: 'organize-run-changed', key: 'organize.run.releaseFailed' })
  assert.equal(h.run.requestClose(), true, 'the explicit close still detaches')
  assert.equal(h.run.getSnapshot().open, false)
})

test('only an authoritative restart interruption retires a pending cancel before its late reply', async () => {
  let now = NOW
  let poll
  const stop = Promise.withResolvers()
  const h = createHarness({ api: { runState: 'running', stop: () => stop.promise }, now: () => now, timers: {
    setTimeout(fn) { poll = fn; return fn }, clearTimeout() {},
  } })
  await startQuick(h)
  const target = h.run.getSnapshot().run
  const interrupted = { ...makeRunStatus(target, 'interrupted', 0), hostEpoch: 'restarted-host' }
  assert.equal(h.run.requestDismiss(), true)
  const stopping = confirmCurrentPrompt(h.run)

  let status
  h.api.organizeRunStatus = async () => envelope(status)
  const receiveStatus = async (run) => {
    status = run
    now += 10000
    poll()
    await settleRun()
  }
  for (const run of [null, { ...interrupted, progress: null }, { ...interrupted, runId: 'another-run' }]) {
    await receiveStatus(run)
    assert.equal(h.run.getSnapshot().run, target)
    assert.equal(h.run.getSnapshot().stopPending, 'cancel')
    assert.equal(h.run.getSnapshot().canAdjust, false)
  }

  await receiveStatus(interrupted)
  const snapshot = h.run.getSnapshot()
  assert.equal(snapshot.run, interrupted)
  assert.equal(snapshot.state, 'interrupted')
  assert.equal(snapshot.stopPending, null)
  assert.equal(snapshot.connection, 'connected')
  assert.equal(snapshot.open, true)
  assert.equal(snapshot.canAdjust, true)
  assert.equal(snapshot.canStart, true)

  stop.resolve({ ok: true, status: 200, run: makeRunStatus(target, 'cancelled', target.seq + 1) })
  assert.equal(await stopping, false)
  assert.equal(h.run.getSnapshot(), snapshot)
})

test('unusable stop responses keep the preview fenced until a matching terminal status arrives', async (t) => {
  const hostRejection = { ok: false, code: 'organize-run-not-found', message: 'organize-run-not-found' }
  const cases = [
    ['HTML 404', () => new Response('<h1>Not found</h1>', { status: 404, headers: { 'content-type': 'text/html' } })],
    ['JSON carried as HTML', () => new Response(JSON.stringify(hostRejection), { status: 404, headers: { 'content-type': 'text/html' } })],
    ['unknown JSON rejection', () => Response.json({ ...hostRejection, code: 'not-found' }, { status: 404 })],
    ['malformed host rejection', () => Response.json({ ...hostRejection, ok: null }, { status: 404 })],
    ['missing terminal snapshot fields', (run) => Response.json({ ok: true, protocol: ORGANIZE_PROTOCOL, run: { ...run, stage: null } })],
    ['malformed terminal progress', (run) => Response.json({ ok: true, protocol: ORGANIZE_PROTOCOL, run: { ...run, progress: true } })],
    ['malformed terminal error', (run) => Response.json({ ok: true, protocol: ORGANIZE_PROTOCOL, run: { ...run, error: false } })],
    ['verified host rejection', () => Response.json(hostRejection, { status: 404 }), true],
  ]
  for (const [name, respond, rejected = false] of cases) {
    await t.test(name, async () => {
      const h = createHarness({ api: { planId: 'plan-1' } })
      await startQuick(h)
      const target = h.run.getSnapshot().run
      const terminal = { ...target, state: 'closed', seq: target.seq + 1 }
      const status = Promise.withResolvers()
      h.api.organizeRunStatus = () => status.promise
      h.api.organizeStop = createApi({ fetchImpl: async () => respond(terminal) }).organizeStop
      assert.equal(h.run.requestDismiss(), true)
      assert.equal(await confirmCurrentPrompt(h.run), false)
      assert.equal(h.run.getSnapshot().open, true)
      assert.equal(h.run.getSnapshot().stopPending, rejected ? null : 'release')
      assert.equal(h.run.getSnapshot().canApply, rejected)
      if (!rejected) {
        assert.equal(await h.run.apply(), false)
        assert.equal(h.api.calls.some(({ name }) => name === 'apply'), false)
      }
      status.resolve(envelope(terminal))
      await settleRun()
      assert.equal(h.run.getSnapshot().open, rejected, 'only pending discard intent closes on the later terminal read')
      assert.equal(h.calls.commit, 0)
    })
  }
})

test('confirmed cancel and release use their own error key for explicit and opaque v2 failures', async (t) => {
  for (const action of ['cancel', 'release']) {
    for (const [status, code] of [[409, 'organize-run-conflict'], [503, 'organize-run-io']]) {
      await t.test(`${action} ${status}`, async (t) => {
        const h = createHarness({ api: { planId: 'plan-1', runState: action === 'cancel' ? 'running' : 'ready' } })
        t.after(() => h.run.dispose())
        await startQuick(h)
        const writes = []
        const api = createApi({ fetchImpl: async (url, init) => {
          assert.equal(new URL(url).pathname, organizePaths.cancel)
          assert.equal(init.method, 'POST')
          writes.push(JSON.parse(init.body))
          return Response.json({ ok: false, code, message: code }, { status })
        } })
        h.api.organizeStop = api.organizeStop
        assert.equal(h.run.requestDismiss(), true)
        assert.equal(h.run.getSnapshot().cancelPrompt, action)
        assert.equal(await confirmCurrentPrompt(h.run), false)
        await settleRun()
        const { open, stopPending, stopError } = h.run.getSnapshot()
        assert.equal(open, true)
        assert.equal(stopPending, status === 409 ? null : action)
        assert.deepEqual(stopError, { code, key: action === 'release' ? 'organize.run.releaseFailed' : 'organize.run.stopFailed' })
        assert.deepEqual(writes.map((write) => write.action), [action])
        assert.equal(h.calls.commit, 0)
      })
    }
  }
})

test('a cancel prompt cannot release a preview that becomes ready while it is open', async () => {
  let at = NOW
  let tick
  const h = createHarness({ api: { runState: 'running' }, now: () => at, timers: {
    setTimeout(fn) { tick = fn; return fn }, clearTimeout() {},
  } })
  await startQuick(h)
  const target = h.run.getSnapshot().run
  assert.equal(h.run.requestDismiss(), true)
  assert.equal(h.run.getSnapshot().cancelPrompt, 'cancel')
  const cancelToken = h.run.getSnapshot().cancelPromptToken
  h.api.organizeRunStatus = async () => envelope(makeRunStatus(target, 'ready', target.seq + 1))
  at += 2500
  tick()
  await settleRun()
  assert.equal(h.run.getSnapshot().state, 'ready')
  assert.equal(h.run.getSnapshot().cancelPrompt, false)
  assert.equal(await h.run.confirmCancel(cancelToken), false)
  assert.equal(h.run.requestDismiss(), true)
  assert.equal(h.run.getSnapshot().cancelPrompt, 'release')
  assert.equal(await h.run.confirmCancel(cancelToken), false)
  assert.equal(h.api.calls.some(({ name }) => name === 'stop'), false)
})

test('only authoritative ready retires an opaque cancel and allows a new release', async () => {
  let now = NOW
  let poll
  const h = createHarness({ api: { runState: 'running' }, now: () => now, timers: {
    setTimeout(fn) { poll = fn; return fn }, clearTimeout() {},
  } })
  await startQuick(h)
  const target = h.run.getSnapshot().run
  const ready = makeRunStatus(target, 'ready', target.seq + 1)
  const closed = { ...ready, state: 'closed', seq: ready.seq + 1 }
  let status = { ...ready, progress: { counts: {} } }
  const writes = []
  const api = createApi({ fetchImpl: async (url, init) => {
    if (init.method === 'GET') {
      assert.equal(new URL(url).searchParams.get('runId'), target.runId)
      return Response.json({ ok: true, protocol: ORGANIZE_PROTOCOL, run: status })
    }
    writes.push(JSON.parse(init.body).action)
    return writes.length === 1 ? new Response('<h1>Not found</h1>', { status: 404, headers: { 'content-type': 'text/html' } })
      : Response.json({ ok: true, protocol: ORGANIZE_PROTOCOL, run: closed })
  } })
  h.api.organizeRunStatus = api.organizeRunStatus
  h.api.organizeStop = api.organizeStop
  assert.equal(h.run.requestDismiss(), true)
  assert.equal(h.run.getSnapshot().cancelPrompt, 'cancel')
  assert.equal(await confirmCurrentPrompt(h.run), false)
  await settleRun()
  assert.equal(h.run.getSnapshot().run.state, 'running')
  assert.equal(h.run.getSnapshot().stopPending, 'cancel')
  assert.equal(h.run.getSnapshot().connection, 'reconnecting')
  assert.equal(h.run.requestDismiss(), false)
  assert.equal(h.api.calls.some(({ name }) => name === 'result'), false)

  status = ready
  now += 10000
  poll()
  await settleRun()
  assert.equal(h.run.getSnapshot().state, 'ready')
  assert.equal(h.run.getSnapshot().stopPending, null)
  assert.equal(h.run.getSnapshot().canApply, true)
  assert.equal(h.run.getSnapshot().open, true)
  assert.deepEqual(writes, ['cancel'])
  assert.equal(h.run.requestDismiss(), true)
  assert.equal(h.run.getSnapshot().cancelPrompt, 'release')
  assert.equal(await confirmCurrentPrompt(h.run), true)
  assert.equal(h.run.getSnapshot().open, false)
  assert.deepEqual(writes, ['cancel', 'release'])
  assert.equal(h.calls.commit, 0)
})

test('a lost stop response can be completed by polling the same run', async () => {
  const h = createHarness({ api: { runState: 'running', stop: () => ({ ok: false, code: 'network' }) } })
  await startQuick(h)
  const target = h.run.getSnapshot().run
  h.api.organizeRunStatus = async () => envelope(makeRunStatus(target, 'cancelled', target.seq + 1))
  assert.equal(h.run.requestDismiss(), true)
  await confirmCurrentPrompt(h.run)
  await settleRun()
  assert.equal(h.run.getSnapshot().open, false)
  assert.equal(h.api.calls.filter(({ name }) => name === 'stop').length, 1)
  assert.equal(h.calls.commit, 0)
})

test('a matching terminal stop reply with an error never counts as a successful discard', async () => {
  const error = { code: 'organize-run-io', stage: 'summary' }
  const h = createHarness({ api: { runState: 'running', stop: (input) => ({
    ok: true, status: 200, run: makeRunStatus(input, 'cancelled', 99, error),
  }) } })
  await startQuick(h)
  assert.equal(h.run.requestDismiss(), true)
  assert.equal(await confirmCurrentPrompt(h.run), false)
  assert.equal(h.run.getSnapshot().open, true)
  assert.equal(h.run.getSnapshot().state, 'cancelled')
  assert.equal(h.run.getSnapshot().stopPending, null)
  assert.deepEqual(h.run.getSnapshot().stopError, { code: error.code, key: 'organize.run.stopFailed' })
})

test('dirty preview deferral preserves edits on Escape and only detaches on acceptance', async () => {
  const h = createHarness()
  await startQuick(h)
  assert.equal(h.run.getSnapshot().previewDirty, false)
  assert.equal(h.run.renameGroup('n1', '   New  One   '), true)
  assert.equal(h.run.getSnapshot().previewDirty, false)
  assert.equal(h.run.renameGroup('n1', 'Custom'), true)
  assert.equal(h.run.getSnapshot().previewDirty, true)
  assert.equal(h.run.deferPreview(), true)
  assert.equal(h.run.getSnapshot().cancelPrompt, 'later')
  const firstPrompt = h.run.getSnapshot().cancelPromptToken
  assert.equal(await h.run.apply(), false)
  assert.equal(h.run.requestDismiss(), true)
  assert.equal(h.run.getSnapshot().preview.groups[0].name, 'Custom')
  assert.equal(h.run.deferPreview(), true)
  assert.equal(await h.run.confirmCancel(firstPrompt), false)
  assert.equal(h.api.calls.some(({ name }) => name === 'draft'), false)
  assert.equal(await confirmCurrentPrompt(h.run), true)
  assert.equal(h.run.getSnapshot().open, false)
  assert.equal(h.api.calls.some(({ name }) => name === 'stop'), false)
  assert.equal(h.calls.commit, 0)
  assert.equal(h.run.open(), true)
  await settleRun()
  assert.equal(h.run.getSnapshot().preview.groups[0].name, 'Custom')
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
  assert.equal(harness.run.getSnapshot().undoOutcome, 'organize.undo.done')
  assert.deepEqual(harness.run.getSnapshot().applied, [])

  const conflict = createHarness()
  await startQuick(conflict)
  await conflict.run.apply()
  conflict.calls.commitOverride = () => Object.assign(new Error('conflict'), { code: 'conflict', definitive: true })
  assert.equal(await conflict.run.undo(), false)
  assert.notEqual(conflict.undo.getSnapshot(), null)
  assert.equal(conflict.calls.notify.at(-1).message, 'organize.undo.failed')
})

for (const lostReply of [true, false]) {
  test('reopening a retained result restores the undo outcome (lost reply=' + lostReply + ')', async () => {
    let hostDoc = baseDoc()
    const h = createHarness({
      onHostApply: (doc) => { hostDoc = doc },
      commit: (store) => {
        const api = createApi({ fetchImpl: async (_url, init) => {
          const request = JSON.parse(init.body)
          assert.equal(request.baseRevision, hostDoc.revision)
          const revision = request.baseRevision + 1
          hostDoc = { ...request.doc, revision }
          if (lostReply && revision === 7) throw new TypeError('undo response lost')
          return Response.json({ ok: true, profileId: request.profileId, revision, doc: hostDoc })
        } })
        return createOptimisticQueue({ store, commit: api.commit }).commitStrict
      },
    })
    await startQuick(h)
    assert.equal(await h.run.apply(), true)
    const target = h.run.getSnapshot().run
    const baseline = h.undo.getSnapshot().beforeDoc
    assert.equal(await h.run.undo(), !lostReply)
    assert.deepEqual(hostDoc, { ...baseline, revision: 7 })
    const outcome = lostReply ? 'organize.undo.unknown' : 'organize.undo.done'
    assert.equal(h.run.getSnapshot().undoOutcome, outcome)

    assert.equal(h.run.requestClose(), true)
    assert.equal(h.run.open(), true)
    await settleRun()
    const reopened = h.run.getSnapshot()
    assert.equal(reopened.state, 'done')
    assert.equal(reopened.run.runId, target.runId)
    assert.equal(reopened.run.hostEpoch, target.hostEpoch)
    assert.equal(reopened.undoOutcome, outcome)
    assert.deepEqual(reopened.applied, lostReply ? appliedEntries() : [])
    assert.equal(reopened.undo.reason, lostReply ? 'unknown' : 'empty')
    assert.equal(reopened.undo.available, false)
    assert.equal(reopened.canApply, false)

    if (lostReply) {
      h.store.dispatch('load-success', { doc: baseDoc(), revision: 5, profileId: 'work' })
      h.store.dispatch('load-success', { doc: hostDoc, revision: 7, profileId: 'default' })
      assert.equal(h.run.open({ observeOnly: true }), true)
      await settleRun()
      const newEpoch = h.run.getSnapshot()
      assert.equal(newEpoch.run.runId, target.runId)
      assert.equal(newEpoch.undoOutcome, null)
      assert.deepEqual(newEpoch.applied, appliedEntries())
      assert.equal(newEpoch.applyUnknown, false)
      assert.equal(newEpoch.undo.available, false)
      assert.equal(newEpoch.canApply, false)
    }
  })
}

for (const lostReply of [false, true]) {
  for (const reopenBeforeReply of [false, true]) {
    test(`menu undo survives closing the checking view (lost reply=${lostReply}, early reopen=${reopenBeforeReply})`, async () => {
      let hostDoc = baseDoc()
      const undoWritten = Promise.withResolvers()
      const reply = Promise.withResolvers()
      const h = createHarness({
        onHostApply: (doc) => { hostDoc = doc },
        commit: (store) => {
          const api = createApi({ fetchImpl: async (_url, init) => {
            const request = JSON.parse(init.body)
            assert.equal(request.baseRevision, hostDoc.revision)
            const revision = request.baseRevision + 1
            hostDoc = { ...request.doc, revision }
            if (revision === 7) {
              undoWritten.resolve()
              await reply.promise
              if (lostReply) throw new TypeError('undo response lost')
            }
            return Response.json({ ok: true, profileId: request.profileId, revision, doc: hostDoc })
          } })
          return createOptimisticQueue({ store, commit: api.commit }).commitStrict
        },
      })
      await startQuick(h)
      assert.equal(await h.run.apply(), true)
      const target = h.run.getSnapshot().run
      const baseline = h.undo.getSnapshot().beforeDoc
      assert.equal(h.run.requestClose(), true)
      const undo = h.run.undo()
      await undoWritten.promise
      assert.deepEqual(hostDoc, { ...baseline, revision: 7 })

      assert.equal(h.run.open({ observeOnly: true }), true)
      assert.equal(h.run.getSnapshot().state, 'checking')
      assert.equal(h.run.requestClose(), true)
      if (reopenBeforeReply) {
        assert.equal(h.run.open({ observeOnly: true }), true)
        await settleRun()
        assert.equal(h.run.getSnapshot().state, 'done')
        assert.equal(h.run.getSnapshot().undo.reason, 'pending')
      }

      reply.resolve()
      assert.equal(await undo, !lostReply)
      assert.deepEqual(h.calls.notify, [], 'the closed view does not send a late toast')
      if (!reopenBeforeReply) {
        assert.equal(h.run.open({ observeOnly: true }), true)
        await settleRun()
      }
      const reopened = h.run.getSnapshot()
      assert.equal(reopened.state, 'done')
      assert.equal(reopened.run.runId, target.runId)
      assert.equal(reopened.run.hostEpoch, target.hostEpoch)
      assert.equal(reopened.undoOutcome, lostReply ? 'organize.undo.unknown' : 'organize.undo.done')
      assert.deepEqual(reopened.applied, lostReply ? appliedEntries() : [])
      assert.deepEqual(reopened.undo, { available: false, reason: lostReply ? 'unknown' : 'empty' })
      assert.equal(reopened.canApply, false)
    })
  }
}

test('result undo can retry a verified pre-CAS rejection after recovery', async (t) => {
  const { status, body } = registryUnhealthyResponse()
  const fence = { ok: false, code: 'fence-unavailable', message: 'connection.requestRejection is unavailable; refusing to serve group routes' }
  const cases = [
    ['verified registry 409', () => Response.json(body, { status }), true],
    ['generic 409', () => Response.json({ ok: false, message: 'Conflict' }, { status })],
    ['non-JSON 409', () => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'text/html' } })],
    ['malformed registry rejection', () => Response.json({ ...body, message: null }, { status })],
    ['verified fence 503', () => Response.json(fence, { status: 503 }), true],
    ['generic 503', () => Response.json({ ok: false, message: 'Unavailable' }, { status: 503 })],
    ['I/O 503', () => Response.json({ ...fence, code: 'io' }, { status: 503 })],
    ['non-JSON 503', () => new Response(JSON.stringify(fence), { status: 503, headers: { 'content-type': 'text/html' } })],
    ['malformed fence rejection', () => Response.json({ ...fence, message: ' ' }, { status: 503 })],
    ['fence rejection at wrong HTTP status', () => Response.json(fence, { status: 409 })],
    ['registry rejection at wrong HTTP status', () => Response.json(body, { status: 503 })],
  ]
  for (const [name, rejectUndo, definitive = false] of cases) {
    await t.test(name, async () => {
      let available = true
      const attempted = []
      const h = createHarness({ commit: (store) => {
        const api = createApi({ fetchImpl: async (url, init) => {
          assert.equal(new URL(url).pathname, '/dsh-session-grove/commit')
          assert.equal(init.method, 'POST')
          const request = JSON.parse(init.body)
          attempted.push(request)
          if (!available) return rejectUndo()
          const revision = request.baseRevision + 1
          return Response.json({ ok: true, profileId: request.profileId, revision, doc: { ...request.doc, revision } })
        } })
        return createOptimisticQueue({ store, commit: api.commit }).commitStrict
      } })
      await startQuick(h)
      assert.equal(await h.run.apply(), true)
      const applied = h.store.getSnapshot().doc
      const undo = h.undo.getSnapshot()
      available = false
      assert.equal(await h.run.undo(), false)
      assert.deepEqual(h.store.getSnapshot().doc, applied)
      assert.deepEqual(h.run.getSnapshot().applied, appliedEntries())
      assert.equal(h.run.getSnapshot().undoOutcome, definitive ? 'organize.undo.failed' : 'organize.undo.unknown')
      assert.equal(h.run.getSnapshot().undo.available, definitive)
      assert.deepEqual(h.undo.getSnapshot(), definitive ? undo : { ...undo, unknown: true })

      available = true
      assert.equal(await h.run.undo(), definitive)
      assert.deepEqual(attempted, Array(definitive ? 2 : 1).fill({
        profileId: 'default', baseRevision: applied.revision, doc: undo.beforeDoc,
      }))
      assert.deepEqual(h.store.getSnapshot().doc, definitive ? { ...undo.beforeDoc, revision: applied.revision + 1 } : applied)
      assert.equal(h.run.getSnapshot().undoOutcome, definitive ? 'organize.undo.done' : 'organize.undo.unknown')
    })
  }
})

for (const returnToOriginal of [false, true]) {
  test('queued undo sends no CAS after a same-revision profile change (return=' + returnToOriginal + ')', async () => {
    const writes = []
    let resume
    const wait = new Promise((resolve) => { resume = resolve })
    const h = createHarness({ commit: (store) => {
      const queue = createOptimisticQueue({ store, commit: async (candidate, revision, profileId, options) => {
        writes.push({ candidate, revision, profileId, options })
        const doc = { ...candidate, revision: revision + 1 }
        return { ok: true, commitEnvelope: 'accepted', profileId, revision: doc.revision, doc }
      } })
      return async (updater, options) => {
        await wait
        return queue.commitStrict(updater, options)
      }
    } })
    await startQuick(h)
    assert.equal(await h.run.apply(), true)
    assert.equal(writes.length, 0)
    const applied = h.store.getSnapshot().doc
    const queued = h.run.undo()
    assert.equal(h.run.getSnapshot().undoOutcome, 'pending')
    assert.equal(await h.run.undo(), false)
    assert.equal(h.run.requestClose(), false)
    h.store.dispatch('load-success', { doc: applied, revision: applied.revision, profileId: 'work' })
    if (returnToOriginal) h.store.dispatch('load-success', { doc: applied, revision: applied.revision, profileId: 'default' })
    resume()
    assert.equal(await queued, false)
    assert.equal(writes.length, 0, 'no undo commit HTTP call after the profile epoch changed')
    assert.deepEqual(h.store.getSnapshot().doc, applied)
    assert.deepEqual(h.calls.notify, [])
  })
}

test('previous Undo survives preparation, failures, and background observation until a new Apply succeeds', async () => {
  const h = createHarness()
  await startQuick(h)
  assert.equal(await h.run.apply(), true)
  const previousUndo = h.undo.getSnapshot()
  assert.ok(previousUndo)
  const checkPreviousUndo = () => {
    assert.deepEqual(h.undo.getSnapshot(), previousUndo)
    assert.deepEqual(h.run.getSnapshot().undo, { available: true, reason: null })
  }
  assert.equal(h.run.requestClose(), true)
  assert.equal(h.run.open(), true)
  await settleRun()
  checkPreviousUndo()
  assert.equal(h.run.getSnapshot().canAdjust, true)
  assert.equal(h.run.adjust(), true)
  checkPreviousUndo()

  const estimate = Promise.withResolvers()
  h.api.handlers.estimate = () => estimate.promise
  const estimating = estimateForConfirmation(h)
  await settleRun()
  assert.equal(h.run.getSnapshot().state, 'estimating')
  checkPreviousUndo()
  estimate.resolve({ ok: false, code: 'io' })
  assert.equal(await estimating, false)
  assert.equal(h.run.getSnapshot().state, 'failed')
  checkPreviousUndo()

  h.api.handlers.estimate = () => okEstimate()
  h.api.handlers.runState = 'failed'
  h.api.handlers.runError = { code: 'organize-llm-failed', reason: 'timeout', stage: 'cluster' }
  assert.equal(await estimateForConfirmation(h), true)
  checkPreviousUndo()
  assert.equal(await h.run.confirm(), true)
  await settleRun()
  assert.equal(h.run.getSnapshot().state, 'failed')
  checkPreviousUndo()

  h.api.handlers.runState = 'running'
  h.api.handlers.runError = null
  assert.equal(await estimateForConfirmation(h), true)
  assert.equal(await h.run.confirm(), true)
  await settleRun()
  assert.equal(h.run.getSnapshot().state, 'running')
  assert.equal(h.run.requestClose(), true)
  checkPreviousUndo()
  assert.equal(h.run.open(), true)
  await settleRun()
  assert.equal(h.run.getSnapshot().state, 'running')
  checkPreviousUndo()
  assert.equal(h.api.calls.filter(({ name }) => name === 'start').length, 3)

  const { runId } = h.run.getSnapshot().run
  const beforeDoc = h.store.getSnapshot().doc
  h.api.handlers.plan = () => okPlan({
    planId: 'plan-2',
    snapshot: { ...okPlan().snapshot, docRevision: 6 },
    items: [{
      ...planItems()[1], confidence: 'medium', selected: true, pending: false, target: { kind: 'existing', id: 'g-1' },
    }],
    groups: [],
  })
  h.api.setRunState('ready')
  assert.equal(h.run.requestClose(), true)
  assert.equal(h.run.open(), true)
  await settleRun()
  assert.equal(h.run.getSnapshot().state, 'ready')
  assert.equal(await h.run.claimEditor(), true)
  h.api.handlers.apply = (_input, { reject }) => reject('organize-run-io')
  assert.equal(await h.run.apply(), false)
  await settleRun()
  checkPreviousUndo()
  const nextDoc = {
    ...beforeDoc,
    groups: beforeDoc.groups.map((group) => group.id === 'g-1' ? { ...group, sessionIds: [...group.sessionIds, 's-low'] } : group),
  }
  h.api.handlers.apply = (_input, { reject }) => reject('organize-run-io')
  assert.equal(await h.run.apply(), false)
  await settleRun()
  checkPreviousUndo()
  h.api.handlers.apply = (_input, { succeed }) => succeed({}, nextDoc)
  assert.equal(await h.run.apply(), true)
  const replacement = h.undo.getSnapshot()
  assert.equal(replacement.runId, runId)
  assert.notEqual(replacement.runId, previousUndo.runId)
  assert.equal(replacement.beforeRevision, 6)
  assert.equal(replacement.afterRevision, 7)
  assert.deepEqual(replacement.beforeDoc, beforeDoc)
  assert.equal(h.run.getSnapshot().undo.available, true)
  assert.equal(await h.run.undo(), true)
  assert.deepEqual(h.store.getSnapshot().doc, { ...beforeDoc, revision: 8 })
})

test('undo is unavailable without a snapshot and after the document revision moves', async () => {
  const harness = createHarness()
  assert.equal(await harness.run.undo(), false)
  assert.equal(harness.calls.notify.at(-1).message, 'organize.undoUnavailable')
  await startQuick(harness)
  await harness.run.apply()
  assert.equal(harness.run.requestClose(), true)
  assert.equal(harness.run.open(), true)
  await settleRun()
  assert.equal(harness.run.adjust(), true)
  assert.equal(await estimateForConfirmation(harness), true)
  assert.equal(harness.run.getSnapshot().undo.available, true)
  harness.store.dispatch('doc', { doc: { ...baseDoc(), revision: 7 }, revision: 7 })
  assert.deepEqual(harness.run.getSnapshot().undo, { available: false, reason: 'revision' })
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

test('failed apply never releases and successful CAS stays pinned when release fails', async () => {
  const failing = createHarness()
  await startQuick(failing)
  failing.api.handlers.apply = (_input, { reject }) => reject('organize-run-io')
  assert.equal(await failing.run.apply(), false)
  assert.equal(failing.calls.commit, 0)
  assert.equal(failing.api.hostWrites.length, 0)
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
  assert.equal(completed.calls.commit, 0)
  assert.equal(completed.api.hostWrites.length, 1)
  assert.equal(completed.api.calls.filter((call) => call.name === 'stop').length, 0)
  completed.run.dispose()
})

test('a confirmed CAS returns done while the host terminal write is settling', async () => {
  const h = createHarness()
  h.api.handlers.apply = (_input, { succeed }) => {
    h.api.setSettling(true)
    return succeed()
  }
  await startQuick(h)
  assert.equal(await h.run.apply(), true)
  await settleRun()
  assert.equal(h.run.getSnapshot().state, 'done')
  assert.equal(h.run.getSnapshot().run.settling, true)
  assert.equal(await h.run.apply(), false)
  assert.equal(h.api.hostWrites.length, 1)
  assert.equal(h.calls.commit, 0)
  assert.equal(h.api.calls.filter(({ name }) => name === 'stop').length, 0)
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

test('review fix: ambiguous CAS retains preview but blocks any further CAS or release', async () => {
  const h = createHarness()
  await startQuick(h)
  h.api.handlers.apply = () => { throw new TypeError('response dropped') }
  assert.equal(await h.run.apply(), false)
  assert.equal(h.run.getSnapshot().plan.planId, 'plan-1')
  assert.equal(h.run.getSnapshot().canApply, false)
  assert.equal(await h.run.apply(), false)
  assert.equal(h.run.requestStop(), false)
  assert.equal(h.run.requestClose(), true)
  assert.equal(h.run.open(), true)
  await settleRun()
  assert.equal(await h.run.claimEditor(), false)
  assert.equal(await h.run.apply(), false)
  assert.equal(h.calls.commit, 0)
  assert.equal(h.api.calls.filter(({ name }) => name === 'apply').length, 1)
  assert.equal(h.api.calls.some((call) => call.name === 'stop'), false)
  assert.equal(h.undo.getSnapshot(), null)
  const pointer = { profileId: 'default', runId: 'orgRun-1' }
  assert.deepEqual(JSON.parse(h.storage.getItem('dsh-session-grove.organize.commit.v1')), {
    ...pointer, input: h.api.calls.find(({ name }) => name === 'apply').payload,
  })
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

for (const withAdmission of [false, true]) {
  test(`Apply recovery after reload requires named closure (${withAdmission ? 'matching admission' : 'commit only'})`, async () => {
    const storage = memoryStorage()
    const pointer = { profileId: 'default', runId: 'previous-window' }
    const commitKey = 'dsh-session-grove.organize.commit.v1'
    storage.setItem(commitKey, JSON.stringify(pointer))
    if (withAdmission) storage.setItem('dsh-session-grove.organize.admission.v1', JSON.stringify(pointer))
    let namedReply = { ok: false, status: 404, code: 'not-json' }
    const h = createHarness({ storage, api: {
      runStatus: ({ runId }) => runId ? namedReply : { ok: true, status: 200, run: null },
      candidates: (profileId) => ({ ok: true, profileId, candidates: [{ id: 's-high', title: null, cwd: null }] }),
    } })
    skipFirstUse(h)
    await openAndRefresh(h)
    assert.equal(h.run.getSnapshot().editable, false)
    assert.deepEqual(JSON.parse(storage.getItem(commitKey)), pointer)
    assert.equal(await h.run.start(), false)
    assert.equal(h.api.calls.some(({ name }) => ['candidates', 'estimate', 'start'].includes(name)), false)
    assert.deepEqual(h.api.calls.filter(({ name }) => name === 'run-status').map(({ payload }) => payload), [pointer])

    assert.equal(h.run.requestClose(), true)
    namedReply = { ok: false, status: 404, code: 'organize-run-not-found', admissionState: 'closed' }
    assert.equal(h.run.open(), true)
    await settleRun()
    assert.equal(storage.getItem(commitKey), null)
    assert.deepEqual(h.api.calls.filter(({ name }) => name === 'run-status').map(({ payload }) => payload), [
      pointer, pointer, { profileId: 'default' },
    ])
    assert.equal(h.run.getSnapshot().candidatePicker.state, 'ready')
    assert.equal(h.run.selectCandidates(true), true)
    assert.equal(await h.run.start(), true)
    assert.deepEqual(h.api.calls.find(({ name }) => name === 'estimate').payload.selectedIds, ['s-high'])
    assert.equal(h.api.calls.some(({ name }) => name === 'start'), false)
  })
}

test('Apply recovery waits for active lookup after a named closed run before enabling candidates', async () => {
  const storage = memoryStorage()
  const closed = { profileId: 'default', runId: 'previous-apply' }
  const queued = { profileId: 'default', runId: 'other-window' }
  const commitKey = 'dsh-session-grove.organize.commit.v1'
  storage.setItem(commitKey, JSON.stringify(closed))
  const activeLookup = Promise.withResolvers()
  const h = createHarness({ storage, api: {
    runStatus: ({ runId }) => runId
      ? { ok: true, status: 200, run: makeRunStatus(closed, 'closed') }
      : activeLookup.promise,
    candidates: (profileId) => ({ ok: true, profileId, candidates: [{ id: 's-high', title: null, cwd: null }] }),
  } })
  skipFirstUse(h)
  await openAndRefresh(h)

  assert.equal(storage.getItem(commitKey), null)
  assert.equal(h.run.getSnapshot().checkingRun, true, 'the active lookup has not settled')
  assert.equal(h.run.getSnapshot().editable, false)
  assert.equal(h.run.getSnapshot().canStart, false)
  assert.equal(h.run.getSnapshot().candidatePicker.state, 'idle')
  assert.deepEqual(h.api.calls.filter(({ name }) => name === 'run-status').map(({ payload }) => payload), [
    closed, { profileId: 'default' },
  ])

  activeLookup.resolve({ ok: true, status: 200, run: makeRunStatus(queued, 'queued') })
  await settleRun()
  const snapshot = h.run.getSnapshot()
  assert.equal(snapshot.checkingRun, false)
  assert.equal(snapshot.run.runId, queued.runId)
  assert.equal(snapshot.run.state, 'queued')
  assert.equal(snapshot.editable, false)
  assert.equal(snapshot.canStart, false)
  assert.equal(h.api.calls.every(({ name }) => ['status', 'run-status'].includes(name)), true)
})

test('Apply recovery discovers the active run after an observed ready run closes', async () => {
  const storage = memoryStorage()
  const previous = { profileId: 'default', runId: 'previous-apply' }
  const queued = { profileId: 'default', runId: 'other-window' }
  const commitKey = 'dsh-session-grove.organize.commit.v1'
  storage.setItem(commitKey, JSON.stringify(previous))
  const activeLookup = Promise.withResolvers()
  let namedRun = makeRunStatus(previous, 'ready')
  let at = NOW
  let poll
  const h = createHarness({ storage, now: () => at, timers: {
    setTimeout(fn) { poll = fn; return fn }, clearTimeout() {},
  }, api: {
    runStatus: ({ runId }) => runId ? { ok: true, status: 200, run: namedRun } : activeLookup.promise,
    candidates: (profileId) => ({ ok: true, profileId, candidates: [{ id: 's-high', title: null, cwd: null }] }),
  } })
  const queries = () => h.api.calls.filter(({ name }) => name === 'run-status').map(({ payload }) => payload)
  skipFirstUse(h)
  await openAndRefresh(h)

  assert.equal(h.run.getSnapshot().run.state, 'ready')
  assert.equal(h.run.getSnapshot().editable, false)
  assert.deepEqual(JSON.parse(storage.getItem(commitKey)), previous)
  assert.deepEqual(queries(), [previous])

  namedRun = makeRunStatus(previous, 'closed', 2)
  at += 2000
  poll()
  await settleRun()

  assert.deepEqual(queries(), [previous, previous, { profileId: 'default' }])
  assert.equal(storage.getItem(commitKey), null)
  assert.equal(h.run.getSnapshot().checkingRun, true)
  assert.equal(h.run.getSnapshot().editable, false)
  assert.equal(h.run.getSnapshot().canStart, false)
  assert.equal(h.run.getSnapshot().candidatePicker.state, 'idle')

  activeLookup.resolve({ ok: true, status: 200, run: makeRunStatus(queued, 'queued') })
  await settleRun()
  const snapshot = h.run.getSnapshot()
  assert.equal(snapshot.checkingRun, false)
  assert.equal(snapshot.run.runId, queued.runId)
  assert.equal(snapshot.run.state, 'queued')
  assert.equal(snapshot.editable, false)
  assert.equal(snapshot.canStart, false)
  assert.deepEqual(queries(), [previous, previous, { profileId: 'default' }])
  assert.equal(h.api.calls.some(({ name }) => ['candidates', 'estimate', 'start'].includes(name)), false)
})

test('Apply recovery keeps a different admission as the first named query', async () => {
  const storage = memoryStorage()
  const commitKey = 'dsh-session-grove.organize.commit.v1'
  const admissionKey = 'dsh-session-grove.organize.admission.v1'
  const committing = { profileId: 'default', runId: 'previous-apply' }
  const posted = { profileId: 'default', runId: 'new-admission' }
  storage.setItem(commitKey, JSON.stringify(committing))
  storage.setItem(admissionKey, JSON.stringify(posted))
  const h = createHarness({ storage, api: {
    runStatus: ({ runId }) => {
      if (runId === posted.runId) return { ok: false, status: 404, code: 'organize-run-not-found', admissionState: 'closed' }
      if (runId === committing.runId) return { ok: true, status: 200, run: makeRunStatus(committing, 'closed') }
      return { ok: true, status: 200, run: null }
    },
  } })
  skipFirstUse(h)
  await openAndRefresh(h)
  assert.deepEqual(h.api.calls.filter(({ name }) => name === 'run-status').map(({ payload }) => payload), [
    posted, { profileId: 'default' },
  ])
  assert.equal(storage.getItem(admissionKey), null)
  assert.deepEqual(JSON.parse(storage.getItem(commitKey)), committing)
  assert.equal(await h.run.start(), false)

  assert.equal(h.run.requestClose(), true)
  assert.equal(h.run.open(), true)
  await settleRun()
  assert.deepEqual(h.api.calls.filter(({ name }) => name === 'run-status').map(({ payload }) => payload), [
    posted, { profileId: 'default' }, committing, { profileId: 'default' },
  ])
  assert.equal(storage.getItem(commitKey), null)
  assert.equal(h.run.getSnapshot().canStart, true)
  assert.equal(h.api.calls.some(({ name }) => name === 'start'), false)
})

test('Apply recovery can observe an in-memory attempt after closing before terminal status', async () => {
  const storage = memoryStorage()
  const { setItem } = storage
  const commitKey = 'dsh-session-grove.organize.commit.v1'
  storage.setItem = (key, value) => { if (key !== commitKey) setItem(key, value) }
  const h = createHarness({ storage, api: { apply: () => ({ ok: false, code: 'network' }) } })
  await startQuick(h)
  assert.equal(await h.run.apply(), false)
  assert.equal(h.run.requestClose(), true)
  assert.equal(storage.getItem(commitKey), null)
  assert.equal(storage.getItem('dsh-session-grove.organize.admission.v1'), null)
  storage.removeItem('dsh-session-grove.organize.run.v1')
  h.api.calls.length = 0
  h.api.handlers.runStatus = ({ runId }) => runId
    ? { ok: false, status: 404, code: 'organize-run-not-found', admissionState: 'closed' }
    : { ok: true, status: 200, run: null }

  assert.equal(h.run.open(), true)
  await settleRun()
  assert.deepEqual(h.api.calls.filter(({ name }) => name === 'run-status').map(({ payload }) => payload), [
    { profileId: 'default', runId: 'orgRun-1' }, { profileId: 'default' },
  ])
  assert.equal(h.run.getSnapshot().canStart, true)
  assert.equal(h.api.calls.some(({ name }) => name === 'start'), false)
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

test('an unresolved local Apply blocks old Undo until exact rejection', async () => {
  const delivery = Promise.withResolvers()
  const entered = Promise.withResolvers()
  const h = createHarness({ api: { async apply(input, { reject }) {
    entered.resolve(input)
    await delivery.promise
    return reject()
  } } })
  await startQuick(h)
  h.undo.capture({ profileId: 'default', beforeDoc: baseDoc(), beforeRevision: 4, afterRevision: 5 })
  const applying = h.run.apply()
  await entered.promise
  assert.equal(h.run.getSnapshot().undo.available, false)
  assert.equal(await h.run.undo(), false)
  assert.equal(h.calls.commit, 0)
  delivery.resolve()
  assert.equal(await applying, false)
  assert.equal(h.run.getSnapshot().undo.available, true)
  assert.equal(await h.run.undo(), true)
  assert.equal(h.calls.commit, 1)
})

const renameEdits = (name) => ({
  groups: planGroups().map((group) => group.ref === 'n1' ? { ...group, name } : group),
  items: [],
})

const retargetEdits = () => ({
  groups: null,
  items: [{ sessionId: 's-med', target: { kind: 'new', ref: 'n1' }, selected: true,
    skipped: false, wasSelected: false, allowed: false }],
})

const holdApplyDigest = (t) => {
  const entered = Promise.withResolvers()
  const held = Promise.withResolvers()
  const digest = crypto.subtle.digest.bind(crypto.subtle)
  t.mock.method(crypto.subtle, 'digest', async (...args) => {
    entered.resolve()
    await held.promise
    return digest(...args)
  })
  return { entered: entered.promise, release: held.resolve }
}

const applyPosts = (h) => h.api.calls.filter(({ name }) => name === 'apply').map(({ payload }) => payload)

test('Apply accepts the confirmed canonical document when it is restored at the same revision before posting', async (t) => {
  const digest = holdApplyDigest(t)
  const h = createHarness()
  t.after(() => { digest.release(); h.run.dispose() })
  await startQuick(h)
  const before = h.store.getSnapshot().doc
  const applying = h.run.apply()
  await digest.entered
  assert.deepEqual(applyPosts(h), [])

  const changed = structuredClone(before)
  changed.groups[0].name = 'Temporary replacement'
  h.store.dispatch('doc', { doc: changed, revision: before.revision })
  assert.notEqual(canonicalGroupDoc(h.store.getSnapshot().doc), canonicalGroupDoc(before))
  h.store.dispatch('doc', { doc: structuredClone(before), revision: before.revision })
  digest.release()

  assert.equal(await applying, true)
  assert.deepEqual(applyPosts(h).map(({ baseRevision }) => baseRevision), [before.revision])
  assert.equal(h.api.hostWrites.length, 1)
  assert.equal(h.calls.commit, 0)
})

for (const change of ['different content', 'different revision', 'equivalent copy', 'lost editor lock']) {
  test(`Apply checks the last synchronous notification before the first POST: ${change}`, async (t) => {
    const digest = holdApplyDigest(t)
    const h = createHarness()
    t.after(() => { digest.release(); h.run.dispose() })
    await startQuick(h)
    const before = h.store.getSnapshot().doc
    h.undo.capture({ profileId: 'default', beforeDoc: { ...baseDoc(), revision: 4 }, beforeRevision: 4, afterRevision: 5 })
    const oldUndo = h.undo.getSnapshot()
    const applying = h.run.apply()
    await digest.entered

    const replacement = structuredClone(before)
    if (change === 'different content') replacement.groups[0].name = 'Changed in the last notification'
    if (change === 'different revision') replacement.revision += 1
    let postsAtNotification
    const unsubscribe = h.run.subscribe((snapshot) => {
      if (snapshot.state !== 'applying' || postsAtNotification !== undefined) return
      postsAtNotification = applyPosts(h).length
      if (change === 'lost editor lock') {
        h.lock.mine = false
        h.lock.other = true
      } else {
        h.store.dispatch('doc', { doc: replacement, revision: replacement.revision })
      }
    })
    t.after(unsubscribe)
    digest.release()

    const outcome = await applying
    assert.equal(postsAtNotification, 0, 'the subscriber runs before the first transport call')
    if (change === 'equivalent copy') {
      assert.equal(outcome, true)
      assert.deepEqual(applyPosts(h).map(({ baseRevision }) => baseRevision), [before.revision])
      assert.equal(h.api.hostWrites.length, 1)
      return
    }
    assert.deepEqual(applyPosts(h), [])
    assert.equal(outcome, false)
    assert.equal(h.api.hostWrites.length, 0)
    assert.equal(h.calls.commit, 0)
    assert.equal(h.storage.getItem('dsh-session-grove.organize.commit.v1'), null)
    assert.equal(await h.run.retryApply(), false)
    const snapshot = h.run.getSnapshot()
    assert.equal(snapshot.state, 'ready')
    assert.equal(snapshot.applyUnknown, false)
    assert.deepEqual(h.undo.getSnapshot(), oldUndo)
    assert.deepEqual(snapshot.undo, change === 'different revision'
      ? { available: false, reason: 'revision' } : { available: true, reason: null })
    if (change === 'different content') assert.equal(snapshot.error.key, 'organize.apply.stale')
    else assert.equal(snapshot.canApply, false)
  })
}

for (const { update, revision, applyRevision, changedContent } of [
  { update: 'new target', revision: 1, applyRevision: 0, changedContent: true },
  { update: 'Result held', revision: 1, applyRevision: 0, changedContent: true },
  { update: 'different edits at the same revision', revision: 0, applyRevision: 0, changedContent: true },
  { update: 'same edits at a newer revision', revision: 1, applyRevision: 0, changedContent: false },
  { update: 'same draft at a newer Apply revision', revision: 0, applyRevision: 1, changedContent: false },
]) {
  test(`Apply requires a new click when draft authority changes during digest: ${update}`, async (t) => {
    const digest = holdApplyDigest(t)
    const h = createHarness()
    await startQuick(h)
    const initial = h.run.getSnapshot()
    assert.deepEqual(findItem(initial, 's-med').target, { kind: 'existing', id: 'g-1' })
    assert.equal(initial.canApply, true)

    const applying = h.run.apply()
    await digest.entered
    const result = Promise.withResolvers()
    const readResult = h.api.organizeRunResult
    if (update === 'Result held') {
      h.api.organizeRunResult = async (input) => {
        await result.promise
        return readResult(input)
      }
    }
    h.api.setDraft(revision, changedContent ? retargetEdits() : emptyEdits())
    h.api.setApplyRevision(applyRevision)
    h.run.retryObservation()
    await settleRun()
    const updated = h.run.getSnapshot()
    assert.equal(updated.run.runId, initial.run.runId)
    assert.equal(updated.run.hostEpoch, initial.run.hostEpoch)
    assert.equal(updated.plan.planId, initial.plan.planId)
    assert.equal(updated.run.draftRevision, revision)
    assert.equal(updated.run.applyRevision, applyRevision)
    assert.equal(updated.draftStatus.draftRevision, update === 'Result held' ? 0 : revision)
    const currentTarget = changedContent ? { kind: 'new', ref: 'n1' } : { kind: 'existing', id: 'g-1' }
    if (update !== 'Result held') assert.deepEqual(findItem(updated, 's-med').target, currentTarget)

    digest.release()
    const outcome = await applying
    assert.deepEqual(applyPosts(h), [], 'the first click must issue zero Apply POSTs')
    assert.equal(h.api.hostWrites.length, 0)
    assert.equal(h.calls.commit, 0)
    assert.equal(outcome, false)
    assert.equal(await h.run.retryApply(), false)
    if (update === 'Result held') assert.equal(h.run.getSnapshot().canApply, false)
    result.resolve()
    await settleRun()

    const current = h.run.getSnapshot()
    assert.equal(current.open, true)
    assert.equal(current.state, 'ready')
    assert.equal(current.canApply, true)
    assert.equal(current.canRegenerate, false)
    assert.deepEqual(findItem(current, 's-med').target, currentTarget)
    assert.equal(await h.run.apply(), true)
    assert.deepEqual(applyPosts(h).map((post) => [post.draftRevision, post.applyRevision]), [[revision, applyRevision]])
    assert.equal(h.api.hostWrites.length, 1)
    assert.deepEqual(h.api.hostWrites[0].assignments.find(({ sessionId }) => sessionId === 's-med')?.target, currentTarget)
  })
}

test('a foreign window Apply guard arriving during digest cannot be overwritten by this click', async (t) => {
  const digest = holdApplyDigest(t)
  const h = createHarness()
  await startQuick(h)
  const applying = h.run.apply()
  await digest.entered
  const { profileId, runId, hostEpoch, draftRevision, applyRevision } = h.run.getSnapshot().run
  const input = { profileId, runId, hostEpoch, planId: 'plan-1', draftRevision, applyRevision,
    attemptId: 'other-window', baseRevision: 5 }
  const key = 'dsh-session-grove.organize.commit.v1'
  const marker = JSON.stringify({ profileId, runId, input })
  h.storage.setItem(key, marker)
  digest.release()

  const outcome = await applying
  assert.deepEqual(applyPosts(h), [])
  assert.equal(h.api.hostWrites.length, 0)
  assert.equal(h.calls.commit, 0)
  assert.equal(outcome, false)
  assert.equal(h.storage.getItem(key), marker)
  assert.equal(h.run.getSnapshot().canApply, false)
  assert.equal(await h.run.retryApply(), false)
})

for (const proof of ['ACK', 'Result']) {
  test(`Apply commits the clicked dirty draft when its own save is confirmed by ${proof}`, async () => {
    const h = createHarness()
    const ack = Promise.withResolvers()
    await startQuick(h)
    h.api.handlers.draft = (input) => {
      assert.equal(input.draftRevision, 0)
      assert.deepEqual(input.edits, retargetEdits())
      h.api.setDraft(1, input.edits)
      return ack.promise
    }
    assert.equal(h.run.setTarget('s-med', { kind: 'new', ref: 'n1' }), true)
    const applying = h.run.apply()
    await settleRun()
    assert.equal(h.api.calls.filter(({ name }) => name === 'draft').length, 1)
    assert.deepEqual(applyPosts(h), [])
    if (proof === 'ACK') ack.resolve({ ok: true, status: 200, draftRevision: 1, edits: retargetEdits() })
    else h.run.retryObservation()

    assert.equal(await applying, true)
    assert.deepEqual(applyPosts(h).map(({ draftRevision }) => draftRevision), [1])
    assert.equal(h.api.hostWrites.length, 1)
    assert.deepEqual(h.api.hostWrites[0].assignments.find(({ sessionId }) => sessionId === 's-med')?.target,
      { kind: 'new', ref: 'n1' })
    if (proof === 'Result') ack.resolve({ ok: false, code: 'network' })
    await settleRun()
    assert.equal(h.run.getSnapshot().state, 'done')
    assert.equal(applyPosts(h).length, 1)
  })

  test(`Apply rejects a save ${proof} that only confirms the clicked edits at a later revision`, async () => {
    const h = createHarness()
    const ack = Promise.withResolvers()
    await startQuick(h)
    h.api.handlers.draft = (input) => {
      assert.equal(input.draftRevision, 0)
      assert.deepEqual(input.edits, retargetEdits())
      h.api.setDraft(2, input.edits)
      return ack.promise
    }
    assert.equal(h.run.setTarget('s-med', { kind: 'new', ref: 'n1' }), true)
    const applying = h.run.apply()
    await settleRun()
    assert.equal(h.api.calls.filter(({ name }) => name === 'draft').length, 1)
    if (proof === 'ACK') ack.resolve({ ok: true, status: 200, draftRevision: 2, edits: retargetEdits() })
    else h.run.retryObservation()

    const outcome = await applying
    assert.deepEqual(applyPosts(h), [])
    assert.equal(h.api.hostWrites.length, 0)
    assert.equal(h.calls.commit, 0)
    assert.equal(outcome, false)
    assert.equal(await h.run.retryApply(), false)
    ack.resolve({ ok: false, code: 'network' })
    await settleRun()
    const current = h.run.getSnapshot()
    assert.equal(current.state, 'ready')
    assert.equal(current.draftStatus.draftRevision, 2)
    assert.equal(current.canApply, true)
    assert.deepEqual(findItem(current, 's-med').target, { kind: 'new', ref: 'n1' })
    assert.equal(await h.run.apply(), true)
    assert.deepEqual(applyPosts(h).map(({ draftRevision }) => draftRevision), [2])
    assert.equal(h.api.hostWrites.length, 1)
  })
}

test('Apply saves the clicked edit after an earlier autosave is confirmed', async () => {
  const ack = Promise.withResolvers()
  let save
  const h = createHarness({ timers: {
    setTimeout(callback, ms) { if (ms === 250) save = callback },
    clearTimeout() {},
  } })
  await startQuick(h)
  h.api.handlers.draft = (input) => {
    h.api.handlers.draft = null
    h.api.setDraft(1, input.edits)
    return ack.promise
  }
  assert.equal(h.run.renameGroup('n1', 'Earlier edit'), true)
  save()
  assert.equal(h.run.renameGroup('n1', 'Clicked edit'), true)
  const applying = h.run.apply()
  await settleRun()
  const draftPosts = () => h.api.calls.filter(({ name }) => name === 'draft').map(({ payload }) => payload)
  assert.deepEqual(draftPosts().map(({ edits }) => edits), [renameEdits('Earlier edit')])
  assert.deepEqual(applyPosts(h), [])
  ack.resolve({ ok: true, status: 200, draftRevision: 1, edits: renameEdits('Earlier edit') })

  assert.equal(await applying, true)
  assert.deepEqual(draftPosts().map(({ draftRevision }) => draftRevision), [0, 1])
  assert.deepEqual(draftPosts().map(({ edits }) => edits), [renameEdits('Earlier edit'), renameEdits('Clicked edit')])
  assert.deepEqual(applyPosts(h).map(({ draftRevision }) => draftRevision), [2])
  assert.equal(h.api.hostWrites.length, 1)
  assert.equal(h.api.hostWrites[0].groups.find(({ ref }) => ref === 'n1')?.name, 'Clicked edit')
})

test('Apply does not borrow a later revision after Result confirms its own draft and the ACK is late', async (t) => {
  const digest = holdApplyDigest(t)
  const h = createHarness()
  const ack = Promise.withResolvers()
  await startQuick(h)
  h.api.handlers.draft = (input) => {
    h.api.setDraft(1, input.edits)
    return ack.promise
  }
  assert.equal(h.run.renameGroup('n2', 'Local rename'), true)
  const applying = h.run.apply()
  await settleRun()
  h.run.retryObservation()
  await digest.entered
  assert.equal(h.run.getSnapshot().draftStatus.draftRevision, 1)

  const remote = { ...renameEdits('External rename'), items: retargetEdits().items }
  h.api.setDraft(2, remote)
  h.run.retryObservation()
  await settleRun()
  assert.equal(h.run.getSnapshot().draftStatus.draftRevision, 2)
  assert.deepEqual(findItem(h.run.getSnapshot(), 's-med').target, { kind: 'new', ref: 'n1' })
  ack.resolve({ ok: true, status: 200, draftRevision: 1, edits: {
    groups: planGroups().map((group) => group.ref === 'n2' ? { ...group, name: 'Local rename' } : group),
    items: [],
  } })
  digest.release()

  const outcome = await applying
  assert.deepEqual(applyPosts(h), [])
  assert.equal(h.api.hostWrites.length, 0)
  assert.equal(outcome, false)
  assert.equal(h.run.getSnapshot().draftStatus.draftRevision, 2)
  assert.equal(h.run.getSnapshot().canApply, true)
})

test('a conflicting Result keeps Apply blocked even after a delayed successful save ACK', async () => {
  const h = createHarness()
  const ack = Promise.withResolvers()
  await startQuick(h)
  h.api.handlers.draft = () => ack.promise
  assert.equal(h.run.renameGroup('n1', 'Local rename'), true)
  const applying = h.run.apply()
  await settleRun()
  assert.equal(h.api.calls.filter(({ name }) => name === 'draft').length, 1)

  h.api.setDraft(2, retargetEdits())
  h.run.retryObservation()
  await settleRun()
  assert.equal(await applying, false)
  ack.resolve({ ok: true, status: 200, draftRevision: 1, edits: renameEdits('Local rename') })
  await settleRun()
  const conflict = h.run.getSnapshot()
  assert.equal(conflict.state, 'ready')
  assert.equal(conflict.preview.groups[0].name, 'Local rename')
  assert.deepEqual(findItem(conflict, 's-med').target, { kind: 'existing', id: 'g-1' })
  assert.equal(conflict.draftStatus.kind, 'conflict')
  assert.deepEqual(conflict.draftStatus.authority, { hostEpoch: 'host-fixture', draftRevision: 2 })
  assert.equal(conflict.canApply, false)
  assert.equal(await h.run.apply(), false)
  assert.equal(await h.run.retryApply(), false)
  assert.deepEqual(applyPosts(h), [])
  assert.equal(h.api.hostWrites.length, 0)
  assert.equal(h.run.resolveDraftConflict('authority', conflict.draftStatus.authority), true)
  assert.deepEqual(findItem(h.run.getSnapshot(), 's-med').target, { kind: 'new', ref: 'n1' })
  assert.equal(await h.run.apply(), true)
  assert.deepEqual(applyPosts(h).map(({ draftRevision }) => draftRevision), [2])
})

test('a failed save keeps a dirty preview open and the retry sends the same draft', async () => {
  const h = createHarness()
  await startQuick(h)
  const calls = () => h.api.calls.filter(({ name }) => name === 'draft').map(({ payload }) => payload)
  h.api.handlers.draft = () => ({ ok: false, status: 503, code: 'organize-run-io' })
  assert.equal(h.run.renameGroup('n1', 'Save me'), true)
  assert.equal(h.run.deferPreview(), true)
  assert.equal(await confirmCurrentPrompt(h.run), false)
  await settleRun()
  assert.equal(h.run.getSnapshot().open, true)
  assert.equal(h.run.getSnapshot().preview.groups[0].name, 'Save me')
  assert.equal(h.run.getSnapshot().draftStatus.kind, 'error')
  assert.equal(h.run.getSnapshot().canApply, false)
  assert.deepEqual(calls(), [{ profileId: 'default', runId: 'orgRun-1', hostEpoch: 'host-fixture',
    planId: 'plan-1', draftRevision: 0, edits: renameEdits('Save me') }])
  h.api.handlers.draft = null
  assert.equal(await h.run.retryDraft(h.run.getSnapshot().draftStatus.retryToken), true)
  assert.deepEqual(calls()[1], calls()[0])
  assert.equal(h.run.getSnapshot().draftStatus.draftRevision, 1)
  assert.equal(h.run.deferPreview(), true)
  assert.equal(h.run.getSnapshot().open, false)
  assert.equal(h.run.open(), true)
  await settleRun()
  assert.equal(h.run.getSnapshot().preview.groups[0].name, 'Save me')
  assert.equal(calls().length, 2, 'reopening and leaving a saved preview perform no additional write')
  assert.equal(h.api.hostWrites.length, 0)
})

test('autosave coalesces rapid edits and uses a second CAS for edits made during the first save', async () => {
  let at = NOW
  let next = 0
  const tasks = new Map()
  const h = createHarness({ now: () => at, timers: {
    setTimeout(callback, ms) { const id = ++next; tasks.set(id, { callback, due: at + ms }); return id },
    clearTimeout(id) { tasks.delete(id) },
  } })
  const advance = async (ms) => {
    at += ms
    for (const [id, { callback, due }] of tasks) {
      if (due > at) continue
      tasks.delete(id)
      callback()
    }
    await settleRun()
  }
  const held = Promise.withResolvers()
  await startQuick(h)
  h.api.handlers.draft = (input) => {
    h.api.handlers.draft = null
    h.api.setDraft(1, input.edits)
    return held.promise
  }
  assert.equal(h.run.renameGroup('n1', 'First'), true)
  assert.equal(h.run.renameGroup('n1', 'Coalesced'), true)
  await advance(249)
  const calls = () => h.api.calls.filter(({ name }) => name === 'draft').map(({ payload }) => payload)
  assert.equal(calls().length, 0)
  await advance(1)
  assert.equal(calls().length, 1)
  assert.deepEqual(calls()[0].edits, renameEdits('Coalesced'))
  assert.equal(h.run.renameGroup('n1', 'Later edit'), true)
  assert.equal(calls().length, 1)
  held.resolve({ ok: true, status: 200, draftRevision: 1, edits: renameEdits('Coalesced') })
  await settleRun()
  assert.deepEqual(calls().map(({ draftRevision }) => draftRevision), [0, 1])
  assert.deepEqual(calls()[1].edits, renameEdits('Later edit'))
  assert.equal(h.run.getSnapshot().draftStatus.kind, 'saved')
  assert.equal(h.run.getSnapshot().draftStatus.draftRevision, 2)
})

test('Result proves a draft was stored even while its POST acknowledgement hangs', async () => {
  const h = createHarness()
  const held = Promise.withResolvers()
  await startQuick(h)
  h.api.handlers.draft = (input) => {
    h.api.setDraft(1, input.edits)
    return held.promise
  }
  assert.equal(h.run.renameGroup('n1', 'Durable'), true)
  assert.equal(h.run.deferPreview(), true)
  const deferred = confirmCurrentPrompt(h.run)
  assert.equal(h.run.getSnapshot().open, true)
  await settleRun()
  h.run.retryObservation()
  await settleRun()
  assert.equal(await deferred, true)
  assert.equal(h.run.getSnapshot().open, false)
  held.resolve({ ok: false, code: 'network' })
  assert.equal(h.run.open(), true)
  await settleRun()
  assert.equal(h.run.getSnapshot().preview.groups[0].name, 'Durable')
  assert.equal(h.api.calls.filter(({ name }) => name === 'draft').length, 1)
})

test('draft conflict keeps local edits and rejects any resolution made against an older authority', async () => {
  const h = createHarness()
  await startQuick(h)
  assert.equal(h.run.renameGroup('n1', 'Mine'), true)
  h.api.setDraft(1, renameEdits('Theirs'))
  assert.equal(h.run.deferPreview(), true)
  assert.equal(await confirmCurrentPrompt(h.run), false)
  await settleRun()
  const conflict = h.run.getSnapshot()
  assert.equal(conflict.preview.groups[0].name, 'Mine')
  assert.equal(conflict.draftStatus.kind, 'conflict')
  assert.equal(conflict.canApply, false)
  assert.deepEqual(conflict.draftStatus.authority, { hostEpoch: 'host-fixture', draftRevision: 1 })

  h.api.setDraft(2, renameEdits('Newer'))
  h.run.retryObservation()
  await settleRun()
  const current = h.run.getSnapshot().draftStatus.authority
  assert.deepEqual(current, { hostEpoch: 'host-fixture', draftRevision: 2 })
  assert.equal(await h.run.resolveDraftConflict('local', conflict.draftStatus.authority), false)
  assert.equal(h.api.calls.filter(({ name }) => name === 'draft').length, 1)
  assert.equal(await h.run.resolveDraftConflict('local', current), true)
  const [before, after] = h.api.calls.filter(({ name }) => name === 'draft').map(({ payload }) => payload)
  assert.equal(before.draftRevision, 0)
  assert.equal(after.draftRevision, 2)
  assert.deepEqual(after.edits, renameEdits('Mine'))
  assert.equal(h.run.getSnapshot().draftStatus.draftRevision, 3)
})

test('a matching interim Result keeps the local draft available throughout a conflict', async (t) => {
  const h = createHarness()
  t.after(() => h.run.dispose())
  await startQuick(h)
  assert.equal(h.run.renameGroup('n1', 'Mine'), true)
  h.api.setDraft(1, renameEdits('Theirs'))
  assert.equal(h.run.deferPreview(), true)
  assert.equal(await confirmCurrentPrompt(h.run), false)

  const observeConflict = async (revision) => {
    const snapshot = await waitForController(h, ({ draftStatus }) =>
      draftStatus?.authorityReady && draftStatus.authority.draftRevision === revision)
    assert.equal(snapshot.draftStatus.kind, 'conflict')
    assert.equal(snapshot.preview.groups[0].name, 'Mine')
    assert.equal(snapshot.canApply, false)
    return snapshot.draftStatus.authority
  }
  const first = await observeConflict(1)
  h.api.setDraft(2, renameEdits('Mine'))
  h.run.retryObservation()
  const interim = await observeConflict(2)
  h.api.setDraft(3, renameEdits('Newer'))
  h.run.retryObservation()
  const current = await observeConflict(3)

  assert.deepEqual(current, { hostEpoch: 'host-fixture', draftRevision: 3 })
  assert.equal(await h.run.resolveDraftConflict('local', first), false)
  assert.equal(await h.run.resolveDraftConflict('local', interim), false)
  const draftPosts = () => h.api.calls.filter(({ name }) => name === 'draft').map(({ payload }) => payload)
  assert.deepEqual(draftPosts().map(({ draftRevision }) => draftRevision), [0])
  assert.equal(await h.run.resolveDraftConflict('local', current), true)
  assert.deepEqual(draftPosts().map(({ draftRevision, edits }) => [draftRevision, edits]),
    [[0, renameEdits('Mine')], [3, renameEdits('Mine')]])
  const saved = h.run.getSnapshot()
  assert.equal(saved.draftStatus.kind, 'saved')
  assert.equal(saved.draftStatus.draftRevision, 4)
  assert.equal(saved.preview.groups[0].name, 'Mine')
  assert.equal(saved.canApply, true)
})

for (const replacement of ['different run', 'same run with a new plan']) {
  for (const choice of ['authority', 'local']) {
    test(`draft conflict rejects stale ${choice} for a ${replacement} at the same epoch and revision`, async (t) => {
      const h = createHarness()
      t.after(() => h.run.dispose())
      const runA = { ...makeRunStatus({ profileId: 'default', runId: 'run-a' }, 'ready'), planId: 'plan-1' }
      const runB = { ...runA, runId: replacement === 'different run' ? 'run-b' : runA.runId, planId: 'plan-2' }
      let current = runA
      h.storage.setItem('dsh-session-grove.organize.run.v1', JSON.stringify({ profileId: runA.profileId, runId: runA.runId }))
      h.api.handlers.runStatus = ({ runId }) => !runId || runId === current.runId ? envelope(current)
        : { ok: false, status: 404, code: 'organize-run-not-found', admissionState: 'closed' }
      h.api.handlers.plan = () => okPlan({ planId: current.planId })

      const conflictFor = async (label) => {
        const planId = current.planId
        await waitForController(h, (snapshot) => snapshot.plan?.planId === planId && snapshot.canClaimEditor)
        assert.equal(await h.run.claimEditor(), true)
        assert.equal(h.run.renameGroup('n1', `Local ${label}`), true)
        h.api.setDraft(1, renameEdits(`Saved ${label}`))
        current = { ...current, seq: current.seq + 1, draftRevision: 1 }
        h.run.retryObservation()
        return waitForController(h, (snapshot) => snapshot.draftStatus?.kind === 'conflict' &&
          snapshot.draftStatus.authorityReady)
      }
      await openAndRefresh(h)
      const a = await conflictFor('A')
      current = runB
      h.api.setDraft(0, emptyEdits())
      h.run.retryObservation()
      const b = await conflictFor('B')
      assert.equal(a.run.runId, runA.runId)
      assert.equal(b.run.runId, runB.runId)
      assert.equal(a.run.hostEpoch, b.run.hostEpoch)
      assert.equal(a.draftStatus.authority.draftRevision, b.draftStatus.authority.draftRevision)
      assert.equal(b.draftStatus.authority.draftRevision, 1)
      assert.equal(b.preview.groups[0].name, 'Local B')

      if (choice === 'local') assert.equal(await h.run.claimEditor(), true)
      assert.equal(await h.run.resolveDraftConflict(choice, a.draftStatus.authority), false)
      assert.equal(h.run.getSnapshot().draftStatus.kind, 'conflict')
      assert.equal(h.run.getSnapshot().preview.groups[0].name, 'Local B')
      const draftPosts = () => h.api.calls.filter(({ name }) => name === 'draft').map(({ payload }) => payload)
      assert.deepEqual(draftPosts(), [])

      const resultReads = () => h.api.calls.filter(({ name }) => name === 'result').length
      const readsBeforeRefresh = resultReads()
      h.run.retryObservation()
      await settleRun()
      assert.ok(resultReads() > readsBeforeRefresh)
      assert.equal(await h.run.resolveDraftConflict(choice, b.draftStatus.authority), true)
      assert.equal(h.run.getSnapshot().draftStatus.kind, 'saved')
      assert.equal(h.run.getSnapshot().preview.groups[0].name, choice === 'authority' ? 'Saved B' : 'Local B')
      assert.deepEqual(draftPosts(), choice === 'authority' ? [] : [{
        profileId: runB.profileId, runId: runB.runId, hostEpoch: runB.hostEpoch,
        planId: runB.planId, draftRevision: 1, edits: renameEdits('Local B'),
      }])
    })
  }
}

test('an unconfirmed draft across a host epoch needs explicit resolution and ignores the old ACK', async () => {
  const h = createHarness()
  const oldReply = Promise.withResolvers()
  await startQuick(h)
  h.api.handlers.draft = () => oldReply.promise
  assert.equal(h.run.renameGroup('n1', 'Old local edit'), true)
  assert.equal(h.run.deferPreview(), true)
  const deferred = confirmCurrentPrompt(h.run)
  h.api.setHostEpoch('new-host')
  h.api.setDraft(0, emptyEdits())
  h.run.retryObservation()
  await settleRun()
  assert.equal(await deferred, false)
  let snapshot = h.run.getSnapshot()
  assert.equal(snapshot.draftStatus.kind, 'conflict')
  assert.equal(snapshot.preview.groups[0].name, 'Old local edit')
  oldReply.resolve({ ok: true, status: 200, draftRevision: 1, edits: renameEdits('Old local edit') })
  await settleRun()
  snapshot = h.run.getSnapshot()
  assert.deepEqual(snapshot.draftStatus.authority, { hostEpoch: 'new-host', draftRevision: 0 })
  assert.equal(h.run.resolveDraftConflict('authority', snapshot.draftStatus.authority), true)
  assert.equal(h.run.getSnapshot().preview.groups[0].name, 'New One')
  assert.equal(h.api.calls.filter(({ name }) => name === 'draft').length, 1)
})

test('an unsaved initial preview is read-only and can retry the same run without a model call', async () => {
  const h = createHarness({ api: { runState: 'preview-unsaved' } })
  await startQuick(h)
  assert.equal(h.run.getSnapshot().draftStatus.kind, 'unsaved')
  assert.equal(h.run.getSnapshot().canEdit, false)
  assert.equal(h.run.getSnapshot().canClaimEditor, false)
  assert.equal(await h.run.apply(), false)
  assert.equal(await h.run.retryDraft(h.run.getSnapshot().draftStatus.retryToken), true)
  await settleRun()
  assert.equal(h.run.getSnapshot().run.state, 'ready')
  assert.equal(h.run.getSnapshot().draftStatus.kind, 'saved')
  assert.equal(h.run.getSnapshot().canEdit, true)
  assert.deepEqual(h.api.calls.filter(({ name }) => name === 'draft').map(({ payload }) => payload), [
    { profileId: 'default', runId: 'orgRun-1', hostEpoch: 'host-fixture', planId: 'plan-1', action: 'retryReady' },
  ])
  assert.equal(h.api.calls.filter(({ name }) => name === 'start').length, 1)
})

test('a stale release prompt cannot discard a concurrent draft version', async () => {
  const h = createHarness()
  await startQuick(h)
  assert.equal(h.run.requestDismiss(), true)
  const oldPrompt = h.run.getSnapshot().cancelPromptToken
  h.api.setDraft(1, renameEdits('Other window'))
  h.run.retryObservation()
  await settleRun()
  assert.equal(await h.run.confirmCancel(oldPrompt), false)
  assert.equal(h.run.getSnapshot().preview.groups[0].name, 'Other window')
  assert.equal(h.run.requestDismiss(), true)
  assert.equal(await h.run.confirmCancel(oldPrompt), false)
  assert.equal(h.api.calls.filter(({ name }) => name === 'stop').length, 0)
  assert.equal(await confirmCurrentPrompt(h.run), true)
  assert.deepEqual(h.api.calls.filter(({ name }) => name === 'stop').map(({ payload }) => payload), [{
    profileId: 'default', runId: 'orgRun-1', hostEpoch: 'host-fixture', action: 'release',
    planId: 'plan-1', draftRevision: 1, applyRevision: 0, expectedState: 'ready',
  }])
})

test('an unresolved Apply replays only its original bytes and ignores a same-revision document hint', async () => {
  const h = createHarness()
  await startQuick(h)
  let first = true
  h.api.handlers.apply = (input, { succeed }) => {
    if (first) {
      first = false
      return { ok: false, code: 'network' }
    }
    return succeed()
  }
  assert.equal(await h.run.apply(), false)
  assert.equal(h.run.getSnapshot().canRetryApply, true)
  assert.equal(h.run.getSnapshot().applyUnknown, true)
  assert.equal(await h.run.apply(), false)
  assert.equal(h.run.requestDismiss(), false)
  assert.equal(await h.run.retryApply(), true)
  const [initial, replay] = h.api.calls.filter(({ name }) => name === 'apply').map(({ payload }) => JSON.stringify(payload))
  assert.equal(replay, initial)
  assert.equal(h.api.hostWrites.length, 1)
  assert.equal(h.calls.commit, 0)
  assert.equal(h.run.getSnapshot().undo.available, true)
})

test('a named receipt recovers a lost Apply ACK, forces refresh, and captures exactly one Undo', async () => {
  const undo = createUndoStore()
  const capture = undo.capture
  let captures = 0
  undo.capture = (entry) => { captures += 1; return capture(entry) }
  const h = createHarness({ undo, api: { apply(_input, { succeed }) {
    succeed()
    return { ok: false, code: 'network' }
  } } })
  await startQuick(h)
  await h.run.apply()
  await settleRun()
  assert.equal(h.run.getSnapshot().state, 'done')
  assert.equal(h.store.getSnapshot().revision, 6, 'the fake sent no document notification')
  assert.equal(h.calls.order.filter((step) => step === 'refresh').length, 1)
  assert.equal(h.api.hostWrites.length, 1)
  assert.equal(h.calls.commit, 0)
  const read = h.api.calls.filter(({ name }) => name === 'result').at(-1).payload
  assert.deepEqual(read, { profileId: 'default', runId: 'orgRun-1' })
  h.run.retryObservation()
  await settleRun()
  assert.equal(captures, 1)
  assert.equal(h.run.getSnapshot().undo.available, true)
})

test('an accepted 202 pins Apply while a queued status read still says ready', async () => {
  const h = createHarness()
  await startQuick(h)
  const old = h.run.getSnapshot().run
  h.api.organizeRunStatus = async () => envelope(old)
  h.api.handlers.apply = (input) => envelope({
    ...makeRunStatus(input, 'applying', old.seq + 1), attemptId: input.attemptId, applyOutcome: 'applying',
  }, 202)
  await h.run.apply()
  await settleRun()
  assert.equal(h.run.getSnapshot().state, 'applying')
  assert.equal(h.run.getSnapshot().undo.available, false)
  assert.equal(h.run.requestClose(), false)
  assert.equal(await h.run.apply(), false)
  assert.equal(await h.run.retryApply(), false)
  assert.equal(h.api.calls.filter(({ name }) => name === 'apply').length, 1)
  assert.equal(h.calls.commit, 0)
})

for (const reason of ['different baseline digest', 'later document revision']) {
  test(`a matching attempt receipt is visible but cannot supply Undo with a ${reason}`, async () => {
    const h = createHarness({ api: { apply(_input, { succeed }) {
      if (reason === 'later document revision') {
        const result = succeed()
        h.store.dispatch('doc', { doc: { ...baseDoc(), revision: 7 }, revision: 7 })
        return result
      }
      return succeed({ baselineDigest: '0'.repeat(64) })
    } } })
    await startQuick(h)
    assert.equal(await h.run.apply(), true)
    assert.equal(h.run.getSnapshot().state, 'done')
    assert.deepEqual(h.run.getSnapshot().applied, appliedEntries())
    assert.equal(h.run.getSnapshot().undo.available, false)
    assert.equal(h.undo.getSnapshot(), null)
    assert.equal(await h.run.undo(), false)
    assert.equal(h.calls.order.filter((step) => step === 'refresh').length, 1)
    assert.equal(h.calls.commit, 0)
  })
}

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

test('an authoritative unknown preview permits inspection and exact discard with no document writes', async () => {
  const h = createHarness()
  await startQuick(h)
  h.api.handlers.apply = (input) => {
    h.api.setOutcome({ attemptId: input.attemptId, applyOutcome: 'unknown' })
    h.api.setRunState('apply-unknown')
    return { ok: false, status: 409, code: 'organize-apply-unknown',
      attemptId: input.attemptId, applyOutcome: 'unknown', applyRevision: input.applyRevision }
  }
  assert.equal(await h.run.apply(), false)
  await settleRun()
  const snapshot = h.run.getSnapshot()
  assert.equal(snapshot.run.state, 'apply-unknown')
  assert.equal(snapshot.applyUnknown, true)
  assert.equal(snapshot.canRetryApply, false)
  assert.equal(snapshot.canEdit, false)
  assert.equal(snapshot.canApply, false)
  assert.equal(await h.run.checkDocument(), true)
  assert.equal(h.calls.order.filter((step) => step === 'refresh').length, 1)
  assert.equal(h.run.requestDismiss(), true)
  assert.equal(await confirmCurrentPrompt(h.run), true)
  assert.equal(h.run.getSnapshot().open, false)
  assert.equal(h.api.calls.find(({ name }) => name === 'stop').payload.expectedState, 'apply-unknown')
  assert.equal(h.calls.commit, 0)
  assert.equal(h.api.hostWrites.length, 0)
})

test('matching local Apply uncertainty can detach without translating it into a Later save', async (t) => {
  const entered = Promise.withResolvers()
  const reply = Promise.withResolvers()
  const h = createHarness({ api: { apply: () => {
    entered.resolve()
    return reply.promise
  } } })
  t.after(() => h.run.dispose())
  await startQuick(h)
  assert.equal(h.run.getSnapshot().canCloseAndKeepRun, false)
  assert.equal(h.run.requestCloseAndKeepRun(true), false)
  const applying = h.run.apply()
  await entered.promise
  assert.equal(h.run.getSnapshot().state, 'applying')
  assert.equal(h.run.requestCloseAndKeepRun(), false)
  reply.reject(new TypeError('Apply acknowledgement lost'))
  assert.equal(await applying, false)
  await settleRun()

  const { run, canCloseAndKeepRun } = h.run.getSnapshot()
  assert.equal(run.state, 'ready', 'the host has yet to confirm Unknown')
  assert.equal(canCloseAndKeepRun, true)
  assert.equal(h.run.deferPreview(), false)
  assert.equal(h.run.requestCloseAndKeepRun(true), true)
  assert.equal(h.run.getSnapshot().cancelPrompt, 'detach')
  const token = h.run.getSnapshot().cancelPromptToken
  h.run.retryObservation()
  await settleRun()
  assert.equal(h.run.getSnapshot().cancelPromptToken, token, 'equivalent status and result keep the prompt')

  h.api.setDraft(run.draftRevision + 1, emptyEdits())
  h.run.retryObservation()
  await settleRun()
  assert.equal(h.run.getSnapshot().cancelPrompt, false)
  assert.equal(h.run.getSnapshot().canCloseAndKeepRun, false, 'the guard belongs to an older draft')
  assert.equal(await h.run.confirmCancel(token), false)
  assert.equal(h.run.dismissCancel(token), false)
  assert.equal(h.run.getSnapshot().open, true)
  assert.deepEqual(h.api.calls.filter(({ name }) => ['draft', 'stop', 'apply'].includes(name)).map(({ name }) => name), ['apply'])
  assert.deepEqual(h.api.hostWrites, [])
  assert.equal(h.calls.commit, 0)
})

test('the local Unknown guard survives detach and only an exact reopened preview offers the action', async (t) => {
  const h = createHarness({ api: { apply: () => { throw new TypeError('Apply acknowledgement lost') } } })
  t.after(() => h.run.dispose())
  await startQuick(h)
  const guardKey = 'dsh-session-grove.organize.commit.v1'
  assert.equal(await h.run.apply(), false)
  await settleRun()
  const guard = h.storage.getItem(guardKey)
  assert.ok(guard)
  assert.equal(h.run.requestCloseAndKeepRun(), true)
  assert.equal(h.run.getSnapshot().open, false)
  assert.equal(h.storage.getItem(guardKey), guard)
  assert.equal(h.run.open(), true)
  await settleRun()
  assert.equal(h.run.getSnapshot().canCloseAndKeepRun, true)
  assert.equal(h.run.getSnapshot().canApply, false)
  assert.equal(h.run.requestCloseAndKeepRun(), true)
  assert.equal(h.storage.getItem(guardKey), guard)

  const { profileId, runId } = JSON.parse(guard)
  const markerOnly = createHarness({ storage: h.storage })
  t.after(() => markerOnly.run.dispose())
  h.storage.setItem(guardKey, JSON.stringify({ profileId, runId }))
  markerOnly.api.organizeRunStatus = h.api.organizeRunStatus
  markerOnly.api.organizeRunResult = h.api.organizeRunResult
  await openAndRefresh(markerOnly)
  const view = markerOnly.run.getSnapshot()
  assert.equal(view.state, 'ready')
  assert.equal(view.applyUnknown, true, 'the run marker still fences writes')
  assert.equal(view.canCloseAndKeepRun, false, 'the marker lacks an exact attempt identity')
  assert.equal(markerOnly.run.requestCloseAndKeepRun(), false)
  assert.deepEqual(h.api.calls.filter(({ name }) => ['draft', 'stop', 'apply'].includes(name)).map(({ name }) => name), ['apply'])
  assert.deepEqual(h.api.hostWrites, [])
  assert.equal(h.calls.commit, 0)
})

test('Unknown close confirmation expires on incompatible host or profile authority', async (t) => {
  const changes = {
    'attempt': (h) => h.api.setOutcome({ attemptId: 'replacement-attempt', applyOutcome: 'unknown' }),
    'draft revision': (h, run) => h.api.setDraft(run.draftRevision + 1, emptyEdits()),
    'apply revision': (h, run) => h.api.setApplyRevision(run.applyRevision + 1),
    'host epoch': (h) => h.api.setHostEpoch('replacement-host'),
    'plan': (h, _run, api) => {
      api.planId = 'replacement-plan'
      h.api.handlers.plan = () => okPlan({ planId: api.planId })
    },
    'actual applying': (h) => {
      h.api.setOutcome({ attemptId: 'in-flight', applyOutcome: 'applying' })
      h.api.setRunState('applying')
    },
    'definitive rejection': (h, run) => {
      h.api.setOutcome({ attemptId: run.attemptId, applyOutcome: 'rejected' })
      h.api.setApplyRevision(run.applyRevision + 1)
      h.api.setRunState('ready')
    },
    'profile': (h) => h.store.dispatch('load-success', { doc: baseDoc(), revision: 5, profileId: 'work' }),
  }
  for (const [label, change] of Object.entries(changes)) {
    await t.test(label, async (t) => {
      const api = { planId: 'plan-1' }
      const h = createHarness({ api })
      t.after(() => h.run.dispose())
      await startQuick(h)
      h.api.setOutcome({ attemptId: 'foreign-attempt', applyOutcome: 'unknown' })
      h.api.setRunState('apply-unknown')
      h.run.retryObservation()
      await settleRun()
      const { run } = h.run.getSnapshot()
      assert.equal(run.state, 'apply-unknown')
      assert.equal(h.run.requestCloseAndKeepRun(true), true)
      const token = h.run.getSnapshot().cancelPromptToken

      change(h, run, api)
      h.run.retryObservation()
      await settleRun()
      const current = h.run.getSnapshot()
      assert.equal(current.cancelPrompt, false)
      assert.equal(current.open, label !== 'profile')
      assert.equal(current.canCloseAndKeepRun, ['attempt', 'draft revision', 'apply revision', 'host epoch', 'plan'].includes(label))
      assert.equal(await h.run.confirmCancel(token), false)
      assert.equal(h.run.dismissCancel(token), false)
      assert.deepEqual(h.api.calls.filter(({ name }) => ['draft', 'stop', 'apply'].includes(name)), [])
      assert.deepEqual(h.api.hostWrites, [])
      assert.equal(h.calls.commit, 0)
    })
  }
})

test('dedicated Unknown close leaves an exact in-flight discard to settle', async (t) => {
  const reply = Promise.withResolvers()
  const h = createHarness({ api: { stop: () => reply.promise } })
  t.after(() => h.run.dispose())
  await startQuick(h)
  h.api.setOutcome({ attemptId: 'foreign-attempt', applyOutcome: 'unknown' })
  h.api.setRunState('apply-unknown')
  h.run.retryObservation()
  await settleRun()
  const { run } = h.run.getSnapshot()
  assert.equal(h.run.getSnapshot().canCloseAndKeepRun, true)
  assert.equal(h.run.requestDismiss(), true)
  const discard = confirmCurrentPrompt(h.run)
  assert.equal(h.run.getSnapshot().stopPending, 'release')
  assert.equal(h.run.getSnapshot().canCloseAndKeepRun, false)
  assert.equal(h.run.requestCloseAndKeepRun(true), false)
  reply.resolve(envelope({ ...run, state: 'closed', seq: run.seq + 1 }))
  assert.equal(await discard, true)
  assert.equal(h.run.getSnapshot().open, false)
  assert.deepEqual(h.api.calls.filter(({ name }) => ['draft', 'stop', 'apply'].includes(name)).map(({ name }) => name), ['stop'])
  assert.deepEqual(h.api.hostWrites, [])
  assert.equal(h.calls.commit, 0)
})

test('verified Unknown Status renders a local close independently of Result', async (t) => {
  const { OrganizeDialog } = await loadOrganizeDialog()
  for (const oldPreview of [false, true]) {
    for (const denied of [false, true]) {
      await t.test(`${oldPreview ? 'dirty old preview' : 'no preview'}, Result ${denied ? '403' : 'pending'}`, async (t) => {
        const h = createHarness({ api: { planId: 'plan-1' } })
        const resultEntered = Promise.withResolvers()
        const resultReply = Promise.withResolvers()
        t.after(() => { h.run.dispose(); resultReply.resolve(okPlan()) })
        const markUnknown = () => {
          h.api.setOutcome({ attemptId: 'foreign-attempt', applyOutcome: 'unknown' })
          h.api.setRunState('apply-unknown')
        }
        const holdResult = () => {
          h.api.handlers.plan = () => {
            resultEntered.resolve()
            return denied ? { ok: false, status: 403, code: 'forbidden' } : resultReply.promise
          }
        }
        if (oldPreview) {
          await startQuick(h)
          assert.equal(h.run.renameGroup('n1', 'Only in this window'), true)
          assert.equal(h.run.deferPreview(), true)
          holdResult()
          markUnknown()
          h.run.retryObservation()
        } else {
          holdResult()
          h.api.handlers.start = (input) => {
            markUnknown()
            return envelope(makeRunStatus(input, 'queued', 0), 202)
          }
          await startQuick(h)
        }
        await resultEntered.promise
        await settleRun()
        const snapshot = h.run.getSnapshot()
        assert.equal(snapshot.run.state, 'apply-unknown')
        assert.equal(snapshot.run.planId, 'plan-1')
        assert.equal(snapshot.error?.key ?? null, denied ? 'organize.run.statusUnavailable' : null)
        assert.equal(snapshot.cancelPrompt, false)
        assert.equal(snapshot.previewDirty, oldPreview)
        assert.equal(snapshot.canCloseAndKeepRun, true)
        assert.equal(snapshot.stopAction, null, 'Status alone cannot authorize discard')

        const button = (id) => findTestButton(OrganizeDialog({
          controller: h.run, store: h.store.getSnapshot(), renderTitlebar: (_title, close) => close,
        }), `session-groups-organize-${id}`)
        const close = button('cancel')
        assert.equal(close?.children, 'organize.run.detach')
        assert.equal(Boolean(button('request-close')), !oldPreview && denied, 'the existing generic titlebar close remains available on failure')
        const requestsBeforeClose = h.api.calls.slice()
        assert.equal(await close.onClick(), true)
        if (oldPreview) {
          assert.equal(h.run.getSnapshot().cancelPrompt, 'detach')
          assert.equal(h.run.getSnapshot().preview.groups[0].name, 'Only in this window')
          assert.equal(await button('cancel-confirm').onClick(), true)
        }
        assert.equal(h.run.getSnapshot().cancelPrompt, false)
        assert.equal(h.run.getSnapshot().open, false)
        resultReply.resolve(okPlan())
        await settleRun()
        assert.equal(h.run.getSnapshot().open, false)
        assert.deepEqual(h.api.calls, requestsBeforeClose)
        assert.deepEqual(h.api.calls.filter(({ name }) => ['draft', 'stop', 'apply'].includes(name)), [])
        assert.deepEqual(h.api.hostWrites, [])
        assert.equal(h.calls.commit, 0)
      })
    }
  }
})

test('a matching Ready Result after restart permits local detach and replaces the old confirmation', async (t) => {
  const h = createHarness({ api: { planId: 'plan-1', apply: () => { throw new TypeError('Apply POST was not delivered') } } })
  t.after(() => h.run.dispose())
  await startQuick(h)
  h.undo.capture({ profileId: 'default', beforeDoc: { ...baseDoc(), revision: 4 }, beforeRevision: 4, afterRevision: 5 })
  const priorUndo = h.undo.getSnapshot()
  h.api.setDraft(1, renameEdits('Saved draft'))
  h.run.retryObservation()
  await settleRun()
  assert.equal(h.run.getSnapshot().preview.groups[0].name, 'Saved draft')
  assert.equal(await h.run.apply(), false)
  await settleRun()
  const guardKey = 'dsh-session-grove.organize.commit.v1'
  const guard = h.storage.getItem(guardKey)
  assert.ok(guard)
  assert.equal(h.run.requestCloseAndKeepRun(true), true)
  const oldPrompt = h.run.getSnapshot().cancelPromptToken

  const entered = Promise.withResolvers()
  const resume = Promise.withResolvers()
  const readResult = h.api.organizeRunResult
  h.api.organizeRunResult = async (input) => {
    const result = await readResult(input)
    entered.resolve(result)
    await resume.promise
    return result
  }
  t.after(() => resume.resolve())
  h.api.setHostEpoch('restarted-host')
  h.run.retryObservation()
  const result = await entered.promise
  assert.equal(result.run.hostEpoch, 'restarted-host')
  const pending = h.run.getSnapshot()
  assert.equal(pending.run.hostEpoch, result.run.hostEpoch)
  assert.equal(pending.cancelPrompt, false)
  assert.equal(pending.canCloseAndKeepRun, false, 'the old Result cannot authorize detach in the new epoch')
  assert.equal(h.run.requestCloseAndKeepRun(true), false)
  assert.equal(await h.run.confirmCancel(oldPrompt), false)
  resume.resolve()
  await settleRun()

  const recovered = h.run.getSnapshot()
  assert.equal(recovered.canCloseAndKeepRun, true)
  assert.equal(recovered.stopAction, 'release')
  assert.equal(recovered.canEdit, false)
  assert.equal(recovered.canApply, false)
  assert.equal(recovered.canRetryApply, false)
  assert.deepEqual(recovered.undo, { available: false, reason: 'pending' })
  assert.equal(await h.run.retryApply(), false)
  assert.equal(h.run.requestCloseAndKeepRun(true), true)
  const newPrompt = h.run.getSnapshot().cancelPromptToken
  assert.notEqual(newPrompt, oldPrompt)
  assert.equal(await h.run.confirmCancel(oldPrompt), false)
  assert.equal(h.run.getSnapshot().cancelPromptToken, newPrompt)
  assert.equal(await h.run.confirmCancel(newPrompt), true)
  assert.equal(h.run.getSnapshot().open, false)
  assert.equal(h.storage.getItem(guardKey), guard)
  assert.deepEqual(h.undo.getSnapshot(), priorUndo)
  assert.equal(await h.run.undo(), false)

  await openAndRefresh(h)
  const reopened = h.run.getSnapshot()
  assert.equal(reopened.run.hostEpoch, 'restarted-host')
  assert.equal(reopened.preview.groups[0].name, 'Saved draft')
  assert.equal(reopened.previewDirty, false)
  assert.equal(reopened.canEdit, false)
  assert.equal(reopened.canApply, false)
  assert.deepEqual(reopened.undo, { available: false, reason: 'pending' })
  assert.equal(h.run.requestCloseAndKeepRun(), true)
  assert.equal(h.run.getSnapshot().open, false)
  assert.deepEqual(h.api.calls.filter(({ name }) => ['draft', 'stop', 'apply'].includes(name)).map(({ name }) => name), ['apply'])
  assert.deepEqual(h.api.hostWrites, [])
  assert.equal(h.calls.commit, 0)
})

test('a recovered ready preview stays read-only and requires discard confirmation for its current epoch and revisions', async () => {
  const h = createHarness({ api: { apply: () => ({ ok: false, code: 'network' }) } })
  await startQuick(h)
  const initial = h.run.getSnapshot().run
  assert.equal(await h.run.apply(), false)
  assert.equal(h.run.getSnapshot().stopAction, null)
  assert.equal(await h.run.checkDocument(), true)
  assert.equal(h.run.getSnapshot().applyUnknown, true, 'the unchanged document gives no attempt outcome')

  const previewReply = Promise.withResolvers()
  const readPreview = h.api.organizeRunResult
  h.api.organizeRunResult = async (input) => {
    await previewReply.promise
    return readPreview(input)
  }
  h.api.setHostEpoch('restarted-host')
  h.run.retryObservation()
  await settleRun()
  assert.equal(h.run.getSnapshot().run.hostEpoch, 'restarted-host')
  assert.equal(h.run.getSnapshot().stopAction, null, 'the new status alone has no matching preview identity')
  assert.equal(h.run.requestDismiss(), false)
  previewReply.resolve()
  await settleRun()
  const recovered = h.run.getSnapshot()
  assert.equal(recovered.run.runId, initial.runId)
  assert.equal(recovered.run.state, 'ready')
  assert.equal(recovered.run.hostEpoch, 'restarted-host')
  assert.equal(recovered.applyUnknown, true)
  assert.equal(recovered.canRetryApply, false)
  assert.equal(recovered.canClaimEditor, false)
  assert.equal(recovered.canApply, false)
  assert.equal(recovered.stopAction, 'release')
  assert.equal(await h.run.retryApply(), false)
  assert.equal(h.run.renameGroup('n1', 'Must not save'), false)
  assert.equal(h.run.requestDismiss(), true)
  const oldEpochPrompt = h.run.getSnapshot().cancelPromptToken

  h.api.setHostEpoch('latest-host')
  h.run.retryObservation()
  await settleRun()
  assert.equal(await h.run.confirmCancel(oldEpochPrompt), false, 'a confirmation from a retired epoch must not issue a request')
  assert.equal(h.run.requestDismiss(), true)
  const oldDraftPrompt = h.run.getSnapshot().cancelPromptToken

  h.api.setDraft(1, renameEdits('Saved by another viewer'))
  h.run.retryObservation()
  await settleRun()
  assert.equal(await h.run.confirmCancel(oldDraftPrompt), false, 'a confirmation for an older draft must not issue a request')
  assert.equal(h.run.getSnapshot().preview.groups[0].name, 'Saved by another viewer')
  assert.equal(h.run.getSnapshot().canCloseAndKeepRun, false, 'the recovered draft does not match the local Apply intent')
  assert.equal(h.run.requestDismiss(), true)
  assert.equal(await confirmCurrentPrompt(h.run), true)
  assert.equal(h.run.getSnapshot().open, false)
  assert.deepEqual(h.api.calls.filter(({ name }) => name === 'stop').map(({ payload }) => payload), [{
    profileId: 'default', runId: initial.runId, hostEpoch: 'latest-host', action: 'release',
    planId: 'plan-1', draftRevision: 1, applyRevision: 0, expectedState: 'ready',
  }])
  assert.equal(h.api.calls.filter(({ name }) => name === 'apply').length, 1)
  assert.equal(h.api.calls.filter(({ name }) => name === 'draft').length, 0)
  assert.equal(h.api.hostWrites.length, 0)
  assert.equal(h.calls.commit, 0)
})

test('a same-version unknown state supersedes a ready discard whose conflict response was lost', async () => {
  const oldReply = Promise.withResolvers()
  const newReply = Promise.withResolvers()
  const h = createHarness({ api: { stop: ({ expectedState }) =>
    expectedState === 'ready' ? oldReply.promise : newReply.promise,
  } })
  await startQuick(h)
  const initial = h.run.getSnapshot().run
  assert.equal(h.run.requestDismiss(), true)
  const oldPrompt = h.run.getSnapshot().cancelPromptToken
  const oldStop = h.run.confirmCancel(oldPrompt)
  assert.equal(h.run.getSnapshot().stopPending, 'release')

  h.api.setOutcome({ attemptId: 'other-attempt', applyOutcome: 'unknown' })
  h.api.setRunState('apply-unknown')
  h.run.retryObservation()
  await settleRun()
  const current = h.run.getSnapshot()
  assert.equal(current.run.draftRevision, initial.draftRevision)
  assert.equal(current.run.applyRevision, initial.applyRevision)
  assert.equal(current.applyUnknown, true)
  assert.equal(current.stopPending, null)
  assert.equal(current.stopAction, 'release')
  assert.equal(await h.run.confirmCancel(oldPrompt), false)
  assert.equal(h.run.requestDismiss(), true)
  const newStop = confirmCurrentPrompt(h.run)
  oldReply.reject(new TypeError('discard conflict acknowledgement lost'))
  assert.equal(await oldStop, false)
  assert.equal(h.run.getSnapshot().stopPending, 'release')
  assert.equal(h.run.getSnapshot().stopError, null)
  assert.equal(h.run.getSnapshot().open, true)
  newReply.resolve(envelope({ ...current.run, state: 'closed', seq: current.run.seq + 2 }))
  assert.equal(await newStop, true)
  assert.equal(h.run.getSnapshot().open, false)
  assert.deepEqual(h.api.calls.filter(({ name }) => name === 'stop').map(({ payload }) => payload.expectedState),
    ['ready', 'apply-unknown'])
  assert.equal(h.api.hostWrites.length, 0)
  assert.equal(h.calls.commit, 0)
})

test('a local unknown Apply pauses old Undo until confirmed discard, then uses its original revision guard', async (t) => {
  for (const changesRevision of [false, true]) {
    await t.test(changesRevision ? 'revision moves independently' : 'revision unchanged', async () => {
      const discard = Promise.withResolvers()
      const h = createHarness({ api: { stop: () => discard.promise } })
      await startQuick(h)
      h.undo.capture({ profileId: 'default', beforeDoc: { ...baseDoc(), revision: 4 }, beforeRevision: 4, afterRevision: 5 })
      const priorUndo = h.undo.getSnapshot()
      h.api.handlers.apply = (input) => {
        h.api.setOutcome({ attemptId: input.attemptId, applyOutcome: 'unknown' })
        h.api.setRunState('apply-unknown')
        return { ok: false, code: 'network' }
      }
      assert.equal(await h.run.apply(), false)
      await settleRun()
      const authority = h.run.getSnapshot().run
      assert.equal(authority.state, 'apply-unknown')
      assert.deepEqual(h.undo.getSnapshot(), priorUndo)
      assert.deepEqual(h.run.getSnapshot().undo, { available: false, reason: 'pending' })
      assert.equal(await h.run.undo(), false)
      if (changesRevision) h.store.dispatch('doc', { doc: { ...baseDoc(), revision: 6 }, revision: 6 })
      assert.equal(h.run.requestDismiss(), true)
      const stopping = confirmCurrentPrompt(h.run)
      assert.deepEqual(h.run.getSnapshot().undo, { available: false, reason: 'pending' })
      discard.resolve(envelope({ ...authority, state: 'closed', seq: authority.seq + 2 }))
      assert.equal(await stopping, true)
      assert.equal(h.run.getSnapshot().open, false)
      assert.deepEqual(h.undo.getSnapshot(), priorUndo)
      assert.deepEqual(h.run.getSnapshot().undo, changesRevision
        ? { available: false, reason: 'revision' } : { available: true, reason: null })
      assert.equal(h.calls.commit, 0)
      assert.equal(h.api.hostWrites.length, 0)
      assert.equal(await h.run.undo(), !changesRevision)
      assert.equal(h.calls.commit, changesRevision ? 0 : 1)
    })
  }
})

const waitForController = async (h, predicate) => {
  const deadline = performance.now() + 5000
  while (!predicate(h.run.getSnapshot()) && performance.now() < deadline) await delay(5)
  const snapshot = h.run.getSnapshot()
  assert.ok(predicate(snapshot), JSON.stringify({
    state: snapshot.state, run: snapshot.run, connection: snapshot.connection, stopPending: snapshot.stopPending,
  }))
  return snapshot
}

const createRoutedPreview = async (t, { initialDraftRevision = 2, initialEdits = emptyEdits() } = {}) => {
  const temp = await makeTempStore()
  const { doc } = await temp.store.commit(0, baseDoc())
  const cas = t.mock.method(temp.store, 'commitOrganize')
  const profileId = 'default'
  const runId = 'routed-preview'
  const preview = okPlan({ snapshot: { ...okPlan().snapshot, docRevision: doc.revision } })
  const baselineDigest = digestDoc(doc)
  const record = {
    profileId, planId: preview.planId, docRevision: doc.revision, baselineDigest, explicitModel: true,
    sameParentOnly: false, deduplicate: true, mode: 'quick', groupIdNonce: 'routed-nonce',
    sessions: preview.items.map(({ sessionId }) => ({ id: sessionId, title: baselineDigest, fingerprint: baselineDigest })),
  }
  let mounted
  t.after(async () => { await mounted?.cleanup(); await temp.cleanup() })
  const seed = async (input) => {
    const hostEpoch = 'fixture-writer'
    const disk = await openOrganizeRunRecovery({ storageDir: temp.storages, hostEpoch })
    try {
      const draftRevision = input?.draftRevision ?? initialDraftRevision
      const applyRevision = input?.applyRevision ?? 3
      const intent = input && { attemptId: input.attemptId, baseRevision: input.baseRevision, draftRevision, applyRevision, baselineDigest }
      const active = {
        profileId, runId, hostEpoch, updatedAt: NOW, state: intent ? 'applying' : 'ready', preview, record,
        draftRevision, applyRevision, edits: initialEdits, intent, lastRejection: null,
      }
      assert.equal(await disk.write({ version: 1, active, lastReceipt: null }, await disk.load()), 'written')
    } finally { await disk.dispose() }
  }
  const mount = async () => {
    mounted = await mountRoutes({
      store: temp.store, dir: temp.dir, filePath: temp.filePath, organizeEnabled: true, now: () => NOW,
      connection: { requestRejection: () => undefined },
    })
  }
  const remount = async (input = null) => {
    await mounted.cleanup()
    if (input) await seed(input)
    await mount()
  }
  await seed(null)
  await mount()
  const requests = []
  const window = ({ undo, intercept = (_request, send) => send(), storage } = {}) => {
    const h = createHarness({ doc, undo, ...(storage && { storage }) })
    const api = createApi({
      baseURI: 'http://127.0.0.1:4400/',
      fetchImpl: (url, init) => {
        const { pathname, search } = new URL(url)
        const request = { path: pathname, query: new URLSearchParams(search), body: init?.body && JSON.parse(init.body) }
        requests.push(request)
        return intercept(request, async () => {
          const { res } = await mounted.call(pathname, makeRequest({
            method: init?.method, url: pathname + search, headers: init?.headers, body: init?.body,
          }))
          return new Response(res.body, { status: res.statusCode, headers: res.headers })
        })
      },
    })
    Object.assign(h.api, {
      organizeRunStatus: api.organizeRunStatus, organizeRunResult: api.organizeRunResult,
      organizeDraft: api.organizeDraft, organizeStop: api.organizeStop, organizeApply: api.organizeApply,
    })
    t.after(() => h.run.dispose())
    return h
  }
  const assertNoWrites = async (...windows) => {
    assert.equal(cas.mock.callCount(), 0, 'organize document CAS')
    assert.equal((await temp.store.peek()).revision, 1)
    for (const h of windows) assert.equal(h.calls.commit, 0, 'generic Undo CAS')
  }
  const readRecovery = () => {
    const path = join(temp.storages, 'organize-run-recovery.json')
    const { ino, mtimeNs } = statSync(path, { bigint: true })
    return { bytes: readFileSync(path), ino, mtimeNs }
  }
  return { window, remount, requests, assertNoWrites, readRecovery, runId }
}

const findTestProps = (node, testId, type) => {
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findTestProps(child, testId, type)
      if (found) return found
    }
    return null
  }
  if (typeof node?.type === 'function') return findTestProps(node.type(node.props), testId, type)
  if (node?.props?.['data-testid'] === testId && (type === undefined || node.type === type)) return node.props
  return node?.props ? findTestProps(node.props.children, testId, type) : null
}
const findTestButton = (node, testId) => findTestProps(node, testId, 'button')

let organizeDialogModule
const loadOrganizeDialog = () => {
  if (!organizeDialogModule) {
    register(new URL('../support/react-loader.mjs', import.meta.url))
    organizeDialogModule = import('../../src/client/organize-dialog.js')
  }
  return organizeDialogModule
}

test('stale document revision disables initial Retry Save and invalidates its rendered action', async (t) => {
  const { OrganizeDialog } = await loadOrganizeDialog()
  const h = createHarness({ api: { runState: 'preview-unsaved' } })
  t.after(() => h.run.dispose())
  const retryButton = () => findTestButton(OrganizeDialog({ controller: h.run, store: h.store.getSnapshot() }),
    'session-groups-organize-draft-retry')
  await startQuick(h)
  const oldRetry = retryButton()
  assert.equal(oldRetry.disabled, false)
  const profileId = h.store.getSnapshot().profileId
  h.store.dispatch('doc', { doc: { ...baseDoc(), revision: 6 }, revision: 6 })
  assert.equal(h.store.getSnapshot().profileId, profileId)
  assert.equal(h.store.getSnapshot().revision, 6)

  const stale = h.run.getSnapshot()
  assert.equal(stale.state, 'ready')
  assert.equal(stale.run.state, 'preview-unsaved')
  assert.equal(stale.preview.groups[0].name, 'New One')
  assert.ok(stale.preview.warnings.some(({ key }) => key === 'organize.warning.revision'))
  assert.equal(stale.canEdit, false)
  assert.equal(stale.canApply, false)
  assert.equal(stale.stopAction, 'release')

  h.api.handlers.draft = () => ({ ok: false, status: 503, code: 'organize-preview-unsaved' })
  const renderedDisabled = retryButton().disabled
  assert.equal(await oldRetry.onClick(), false)
  assert.equal(await retryButton().onClick(), false)
  assert.deepEqual({
    renderedDisabled,
    retryToken: h.run.getSnapshot().draftStatus.retryToken,
    posts: h.api.calls.filter(({ name }) => name === 'draft').map(({ payload }) => payload.action),
  }, { renderedDisabled: true, retryToken: null, posts: [] })

  assert.deepEqual(stopPosts(h), [])
  assert.equal(h.run.requestDismiss(), true)
  assert.deepEqual(stopPosts(h), [])
  assert.equal(await confirmCurrentPrompt(h.run), true)
  assert.deepEqual(stopPosts(h), [{
    profileId, runId: 'orgRun-1', hostEpoch: 'host-fixture', planId: 'plan-1',
    action: 'release', expectedState: 'preview-unsaved', draftRevision: null, applyRevision: 0,
  }])
})

test('an older load cannot restore Initial Save after observing a newer document revision', async (t) => {
  const { OrganizeDialog } = await loadOrganizeDialog()
  const h = createHarness({ api: { runState: 'preview-unsaved' } })
  t.after(() => h.run.dispose())
  const retryButton = () => findTestButton(OrganizeDialog({ controller: h.run, store: h.store.getSnapshot() }),
    'session-groups-organize-draft-retry')
  await startQuick(h)
  const oldAction = retryButton()
  assert.equal(oldAction.disabled, false)
  const { profileId, profileEpoch } = h.store.getSnapshot()
  const newer = { ...baseDoc(), revision: 6 }
  h.store.dispatch('doc', { doc: newer, revision: newer.revision })
  assert.equal(retryButton().disabled, true)

  h.store.dispatch('load-success', { doc: baseDoc(), revision: 5, profileId })
  assert.equal(h.store.getSnapshot().revision, 5)
  assert.equal(h.store.getSnapshot().profileEpoch, profileEpoch)
  h.run.retryObservation()
  await settleRun()
  const stale = h.run.getSnapshot()
  const stillStale = retryButton()
  assert.equal(stale.run.state, 'preview-unsaved')
  assert.equal(stale.canEdit, false)
  assert.equal(stale.canApply, false)
  assert.equal(stale.stopAction, 'release')
  assert.ok(stale.preview.warnings.some(({ key }) => key === 'organize.warning.revision'))
  assert.equal(stillStale.disabled, true)
  assert.equal(await oldAction.onClick(), false)
  assert.equal(await stillStale.onClick(), false)
  assert.deepEqual(h.api.calls.filter(({ name }) => name === 'draft'), [])

  h.api.setRunState('ready')
  h.run.retryObservation()
  await settleRun()
  assert.equal(h.run.getSnapshot().canEdit, true)
  assert.equal(h.run.getSnapshot().draftStatus.kind, 'saved')
  assert.equal(retryButton(), null)
  assert.equal(h.run.getSnapshot().preview.warnings.some(({ key }) => key === 'organize.warning.revision'), false)
  assert.deepEqual(h.api.calls.filter(({ name }) => name === 'draft'), [])
})

test('initial Draft baseline evidence survives delayed Result and Ready status', async (t) => {
  for (const order of ['before first Result', 'while awaiting Ready Result', 'older initial load']) {
    await t.test(order, async (t) => {
      const first = Promise.withResolvers()
      const ready = Promise.withResolvers()
      const h = createHarness({ api: { runState: 'preview-unsaved', planId: 'plan-1',
        plan: () => order === 'before first Result' ? first.promise : okPlan(),
      } })
      t.after(() => { first.resolve(okPlan()); ready.resolve(okPlan()); h.run.dispose() })
      const warning = (snapshot) => snapshot.preview.warnings.some(({ key }) => key === 'organize.warning.revision')
      const draftPosts = () => h.api.calls.filter(({ name }) => name === 'draft')
      const { profileId, profileEpoch } = h.store.getSnapshot()
      const load = (revision) => h.store.dispatch('load-success', { doc: { ...baseDoc(), revision }, revision, profileId })
      if (order === 'older initial load') load(4)
      await startQuick(h)
      if (order === 'before first Result') {
        assert.equal(h.run.getSnapshot().run.state, 'preview-unsaved')
        assert.equal(h.run.getSnapshot().plan, null)
        load(6)
        load(5)
        first.resolve(okPlan())
      }
      const initial = await waitForController(h, ({ draftStatus }) => draftStatus?.kind === 'unsaved')
      if (order === 'older initial load') {
        assert.equal(warning(initial), true)
        assert.equal(initial.draftStatus.retryToken, null)
        load(5)
        const current = h.run.getSnapshot()
        assert.equal(warning(current), false)
        assert.ok(current.draftStatus.retryToken)
        assert.deepEqual(draftPosts(), [])
        return
      }
      if (order === 'while awaiting Ready Result') {
        assert.ok(initial.draftStatus.retryToken)
        load(6)
      }
      assert.equal(warning(h.run.getSnapshot()), true)
      assert.equal(h.run.getSnapshot().draftStatus.retryToken, null)
      assert.equal(h.run.getSnapshot().stopAction, 'release')

      h.api.handlers.plan = () => ready.promise
      h.api.setRunState('ready')
      h.run.retryObservation()
      await waitForController(h, ({ run }) => run?.state === 'ready')
      load(5)
      assert.equal(h.store.getSnapshot().profileEpoch, profileEpoch)
      const waiting = h.run.getSnapshot()
      assert.equal(waiting.draftStatus.draftRevision, null)
      assert.equal(warning(waiting), true)
      assert.equal(waiting.draftStatus.retryToken, null)
      assert.equal(waiting.canEdit, false)
      assert.equal(waiting.canApply, false)
      assert.equal(await h.run.retryDraft(initial.draftStatus.retryToken), false)
      assert.deepEqual(draftPosts(), [])

      ready.resolve(okPlan({ code: 'organize-run-io' }))
      const readOnly = await waitForController(h, ({ draftStatus }) => draftStatus?.draftRevision === 0)
      assert.equal(warning(readOnly), true)
      assert.equal(readOnly.draftStatus.code, 'organize-run-io')
      assert.equal(readOnly.canEdit, false)
      assert.equal(readOnly.canApply, false)
      assert.equal(readOnly.draftStatus.retryToken, null)

      h.api.handlers.plan = () => okPlan()
      h.run.retryObservation()
      const confirmed = await waitForController(h, ({ canEdit }) => canEdit)
      assert.equal(warning(confirmed), false)
      assert.equal(confirmed.draftStatus.kind, 'saved')
      assert.deepEqual(draftPosts(), [])
    })
  }
})

test('initial Draft baseline evidence is scoped to the observed host and open view', async (t) => {
  for (const replacement of ['host epoch', 'view']) {
    await t.test(replacement, async (t) => {
      const h = createHarness({ api: { runState: 'preview-unsaved', planId: 'plan-1' } })
      t.after(() => h.run.dispose())
      const load = (revision) => h.store.dispatch('load-success', { doc: { ...baseDoc(), revision }, revision, profileId: 'default' })
      await startQuick(h)
      load(6)
      load(5)
      assert.equal(h.run.getSnapshot().draftStatus.retryToken, null)

      if (replacement === 'host epoch') {
        h.api.setHostEpoch('replacement-host')
        h.run.retryObservation()
      } else {
        assert.equal(h.run.deferPreview(), true)
        assert.equal(h.run.getSnapshot().open, false)
        assert.equal(h.run.open(), true)
      }
      const fresh = await waitForController(h, ({ draftStatus }) => draftStatus?.retryToken != null)
      assert.equal(fresh.draftStatus.kind, 'unsaved')
      assert.equal(fresh.preview.warnings.some(({ key }) => key === 'organize.warning.revision'), false)
      assert.deepEqual(h.api.calls.filter(({ name }) => name === 'draft'), [])
    })
  }
})

test('initial Retry Save retains host baseline rejection through equivalent unsaved reads', async (t) => {
  const { OrganizeDialog } = await loadOrganizeDialog()
  const h = createHarness({ api: { runState: 'preview-unsaved' } })
  t.after(() => h.run.dispose())
  const retryButton = () => findTestButton(OrganizeDialog({ controller: h.run, store: h.store.getSnapshot() }),
    'session-groups-organize-draft-retry')
  const posts = () => h.api.calls.filter(({ name }) => name === 'draft').map(({ payload }) => payload.action)
  await startQuick(h)
  const initial = h.run.getSnapshot()
  assert.equal(h.store.getSnapshot().revision, initial.plan.snapshot.docRevision)
  const retry = retryButton()
  assert.equal(retry.disabled, false)
  h.api.handlers.draft = () => ({ ok: false, status: 409, code: 'organize-stale' })
  assert.equal(await retry.onClick(), false)
  const hasWarning = () => h.run.getSnapshot().preview.warnings.some(({ key }) => key === 'organize.warning.revision')
  const warningOnReply = hasWarning()
  const readsBeforeRefresh = h.api.calls.filter(({ name }) => name === 'result').length
  h.run.retryObservation()
  await settleRun()
  assert.ok(h.api.calls.filter(({ name }) => name === 'result').length > readsBeforeRefresh)

  const stale = h.run.getSnapshot()
  const warningAfterRead = hasWarning()
  const newRetry = retryButton()
  assert.equal(stale.state, 'ready')
  assert.equal(stale.run.state, 'preview-unsaved')
  assert.equal(stale.draftStatus.kind, 'unsaved')
  assert.equal(stale.draftStatus.code, 'organize-stale')
  assert.equal(stale.canEdit, false)
  assert.equal(stale.canApply, false)
  assert.equal(stale.stopAction, 'release')
  assert.equal(await retry.onClick(), false)
  assert.equal(await newRetry.onClick(), false)
  assert.deepEqual({ warningOnReply, warningAfterRead, disabled: newRetry.disabled, posts: posts() },
    { warningOnReply: true, warningAfterRead: true, disabled: true, posts: ['retryReady'] })

  h.api.setRunState('ready')
  h.api.handlers.plan = () => okPlan({ code: 'organize-run-io' })
  h.run.retryObservation()
  const readOnly = await waitForController(h, ({ draftStatus }) => draftStatus?.draftRevision === 0)
  assert.equal(hasWarning(), true)
  assert.equal(readOnly.draftStatus.code, 'organize-run-io')
  assert.equal(readOnly.canEdit, false)
  assert.equal(readOnly.canApply, false)

  h.api.handlers.plan = () => okPlan()
  h.run.retryObservation()
  const ready = await waitForController(h, ({ canEdit }) => canEdit)
  assert.equal(ready.draftStatus.kind, 'saved')
  assert.equal(ready.canEdit, true)
  assert.equal(hasWarning(), false)
  assert.equal(retryButton(), null)
  assert.equal(await newRetry.onClick(), false)
  assert.deepEqual(posts(), ['retryReady'])
})

test('rendered initial Retry Save preserves a concurrently saved draft', async (t) => {
  const { OrganizeDialog } = await loadOrganizeDialog()
  for (const outcome of ['late 503', 'network timeout', 'stale ready acknowledgement']) {
    await t.test(outcome, { timeout: 10000 }, async (t) => {
      const deadlines = new Set()
      const h = createHarness({ api: { runState: 'preview-unsaved', planId: 'plan-1' }, timers: {
        setTimeout(callback, ms) {
          if (ms !== 15000) return
          deadlines.add(callback)
          return callback
        },
        clearTimeout: (callback) => deadlines.delete(callback),
      } })
      const held = Promise.withResolvers()
      t.after(() => { held.resolve(); h.run.dispose() })
      const button = (id) => findTestButton(
        OrganizeDialog({ controller: h.run, store: h.store.getSnapshot() }), `session-groups-organize-${id}`)
      const saveOnHost = h.api.organizeDraft.bind(h.api)
      const posted = []
      const unsaved = { ok: false, status: 503, code: 'organize-preview-unsaved' }
      const draftClient = (intercept) => createApi({
        baseURI: 'http://127.0.0.1:4400/',
        fetchImpl: async (url, { method, body }) => {
          assert.equal(new URL(url).pathname, organizePaths.draft)
          assert.equal(method, 'POST')
          const input = JSON.parse(body)
          const { status, ...reply } = await intercept(input)
          return new Response(JSON.stringify(reply), { status, headers: { 'content-type': 'application/json' } })
        },
      })
      h.api.organizeDraft = draftClient((input) => {
        posted.push(input)
        return posted.length === 1 ? held.promise : saveOnHost(input)
      }).organizeDraft
      const writer = draftClient(saveOnHost)
      await startQuick(h)
      const initial = h.run.getSnapshot()
      assert.equal(initial.run.state, 'preview-unsaved')
      assert.equal(initial.draftStatus.kind, 'unsaved')
      h.undo.capture({ profileId: 'default', beforeDoc: { ...baseDoc(), revision: 4 }, beforeRevision: 4, afterRevision: 5 })
      h.run.retryObservation()
      assert.equal(h.run.getSnapshot().undo.available, true)

      const retry = button('draft-retry')
      assert.equal(retry.children, 'organize.draft.retry')
      assert.equal(retry.disabled, false)
      const retrying = retry.onClick()
      const { profileId, runId, hostEpoch } = initial.run
      const identity = { profileId, runId, hostEpoch, planId: initial.plan.planId }
      const retryReady = { ...identity, action: 'retryReady' }
      assert.deepEqual(posted, [{ protocol: ORGANIZE_PROTOCOL, ...retryReady }])
      const readyZero = await writer.organizeDraft(retryReady)
      assert.equal(readyZero.status, 200)
      assert.equal(readyZero.run.state, 'ready')
      assert.equal(readyZero.run.draftRevision, 0)
      const edits = renameEdits('Other window edit')
      const remote = await writer.organizeDraft({ ...identity, draftRevision: 0, edits })
      assert.equal(remote.status, 200)
      assert.equal(remote.draftRevision, 1)
      h.run.retryObservation()
      const observed = await waitForController(h, ({ run, draftStatus }) =>
        run?.state === 'ready' && run.draftRevision === 1 && draftStatus?.draftRevision === 1)
      assert.equal(observed.draftStatus.kind, 'saving')
      assert.equal(observed.canApply, false)
      assert.equal(observed.canEdit, false)
      assert.equal(observed.canClaimEditor, false)
      assert.equal(observed.canDismiss, false)
      assert.equal(observed.stopAction, null)
      assert.deepEqual(observed.undo, { available: false, reason: 'pending' })
      assert.equal(await h.run.undo(), false)
      assert.equal(await retry.onClick(), false)

      if (outcome === 'network timeout') {
        assert.equal(deadlines.size, 1)
        for (const timeout of deadlines) timeout()
      } else {
        held.resolve(outcome === 'late 503' ? unsaved : readyZero)
      }
      assert.equal(await retrying, outcome === 'stale ready acknowledgement')
      held.resolve(unsaved)
      await settleRun()

      // Exercise both the newly rendered action, if any, and the stale callback.
      const renderedRetry = button('draft-retry')
      if (renderedRetry) await renderedRetry.onClick()
      await retry.onClick()
      const hostStatus = await h.api.organizeRunStatus({ profileId, runId })
      const hostResult = await h.api.organizeRunResult({ profileId, runId })
      assert.deepEqual({ posted, revision: hostStatus.run.draftRevision, edits: hostResult.edits },
        { posted: [{ protocol: ORGANIZE_PROTOCOL, ...retryReady }], revision: 1, edits },
        'Retry Save must never post ordinary empty edits against the other window’s revision')
      const conflict = await waitForController(h, ({ draftStatus }) => draftStatus?.authorityReady)
      assert.equal(conflict.draftStatus.kind, 'conflict')
      assert.deepEqual(conflict.draftStatus.authority, { hostEpoch, draftRevision: 1 })
      assert.equal(conflict.preview.groups[0].name, 'New One')
      assert.equal(conflict.canApply, false)
      assert.equal(conflict.undo.available, true)
      assert.equal(h.run.deferPreview(), true)
      assert.equal(await confirmCurrentPrompt(h.run), false)
      assert.equal(posted.length, 1)
      assert.equal(button('draft-use-saved').onClick(), true)
      assert.equal(h.run.getSnapshot().draftStatus.kind, 'saved')
      assert.equal(h.run.getSnapshot().preview.groups[0].name, 'Other window edit')
      assert.equal(await retry.onClick(), false)
      assert.equal(posted.length, 1)

      h.api.handlers.draft = () => ({ ok: false, status: 503, code: 'organize-run-io' })
      assert.equal(h.run.renameGroup('n1', 'Local edit after recovery'), true)
      assert.equal(h.run.deferPreview(), true)
      assert.equal(await confirmCurrentPrompt(h.run), false)
      assert.equal(h.run.getSnapshot().draftStatus.kind, 'error')
      const ordinaryRetry = button('draft-retry')
      assert.equal(ordinaryRetry.disabled, false)
      const ordinaryInput = { protocol: ORGANIZE_PROTOCOL, ...identity, draftRevision: 1,
        edits: renameEdits('Local edit after recovery') }
      assert.deepEqual(posted, [{ protocol: ORGANIZE_PROTOCOL, ...retryReady }, ordinaryInput])
      h.api.handlers.draft = null
      assert.equal(await retry.onClick(), false, 'the retired initial button cannot retry the ordinary save')
      assert.equal(await h.run.retryDraft(), false, 'missing render authority cannot write the draft')
      assert.equal(posted.length, 2)
      assert.equal(await ordinaryRetry.onClick(), true)
      assert.deepEqual(posted, [{ protocol: ORGANIZE_PROTOCOL, ...retryReady }, ordinaryInput, ordinaryInput])
      assert.equal(h.run.getSnapshot().draftStatus.draftRevision, 2)
      assert.equal(h.run.getSnapshot().preview.groups[0].name, 'Local edit after recovery')
      assert.equal(h.calls.commit, 0)
      assert.deepEqual(applyPosts(h), [])
      assert.deepEqual(stopPosts(h), [])
    })
  }
})

test('rendered initial Retry Save recovers from a real unsaved failure when ready Result arrives later',
  { timeout: 10000 }, async (t) => {
    const { OrganizeDialog } = await loadOrganizeDialog()
    const h = createHarness({ api: { runState: 'preview-unsaved' } })
    const readyRead = Promise.withResolvers()
    const deliver = Promise.withResolvers()
    t.after(() => { deliver.resolve(); h.run.dispose() })
    const retryButton = () => findTestButton(OrganizeDialog({ controller: h.run, store: h.store.getSnapshot() }),
      'session-groups-organize-draft-retry')
    const posts = () => h.api.calls.filter(({ name }) => name === 'draft').map(({ payload }) => payload)
    await startQuick(h)
    const retry = retryButton()
    h.api.handlers.draft = () => ({ ok: false, status: 503, code: 'organize-preview-unsaved' })
    assert.equal(await retry.onClick(), false)
    assert.equal(h.run.getSnapshot().draftStatus.kind, 'unsaved')
    assert.equal(retryButton().disabled, false)
    assert.equal(await retry.onClick(), false, 'an initial failure grants a fresh rendered attempt')
    assert.equal(posts().length, 1)
    assert.equal(h.run.getSnapshot().canEdit, false)

    h.api.handlers.draft = () => ({ ok: false, code: 'network' })
    assert.equal(await retryButton().onClick(), false)
    assert.equal(h.run.getSnapshot().draftStatus.kind, 'unsaved')
    assert.equal(h.run.getSnapshot().draftStatus.code, 'network')
    assert.equal(h.run.getSnapshot().preview.warnings.some(({ key }) => key === 'organize.warning.revision'), false)
    assert.equal(retryButton().disabled, false)
    assert.equal(posts().length, 2)

    h.api.handlers.draft = null
    const read = h.api.organizeRunResult.bind(h.api)
    h.api.organizeRunResult = async (input) => {
      const result = await read(input)
      if (result.run.state === 'ready') {
        readyRead.resolve()
        await deliver.promise
      }
      return result
    }
    assert.equal(await retryButton().onClick(), true)
    await readyRead.promise
    assert.equal(h.run.getSnapshot().run.state, 'ready')
    assert.equal(h.run.getSnapshot().draftStatus.draftRevision, null)
    assert.equal(h.run.getSnapshot().draftStatus.kind, 'saving')
    assert.equal(h.run.getSnapshot().canEdit, false)
    deliver.resolve()
    const ready = await waitForController(h, ({ draftStatus }) => draftStatus?.draftRevision === 0)
    assert.equal(ready.draftStatus.kind, 'saved')
    assert.equal(ready.canEdit, true)
    assert.equal(retryButton(), null)
    assert.equal(await retry.onClick(), false)
    assert.deepEqual(posts(), Array.from({ length: 3 }, () => ({
      profileId: 'default', runId: 'orgRun-1', hostEpoch: 'host-fixture', planId: 'plan-1', action: 'retryReady',
    })))
    assert.equal(h.api.calls.filter(({ name }) => name === 'start').length, 1)
  })

test('acknowledged initial Retry Save waits through stale reads and a delayed authoritative Result',
  { timeout: 10000 }, async (t) => {
    const { OrganizeDialog } = await loadOrganizeDialog()
    const h = createHarness()
    const preview = okPlan()
    const runId = 'initial-save'
    const identity = { profileId: 'default', runId, hostEpoch: 'host-fixture', planId: preview.planId }
    const { profileId, hostEpoch } = identity
    const deliverAck = Promise.withResolvers()
    const readyRead = Promise.withResolvers()
    const deliverResult = Promise.withResolvers()
    let stored = null
    let failInitialSave = true
    let staleReads = true
    const host = createOrganizeRunCoordinator({
      hostEpoch, now: () => NOW, validateBaseline: () => true, validateDraft: (_run, edits) => edits,
      execute: () => ({ ...preview, record: { profileId, planId: preview.planId, docRevision: 5 } }),
      recovery: {
        load: async () => stored,
        write: async (next, _previous, verify) => {
          await verify?.()
          if (next.active?.state === 'ready' && failInitialSave) {
            failInitialSave = false
            return 'unchanged'
          }
          stored = next
          return 'written'
        },
        dispose: async () => {},
      },
    })
    t.after(async () => {
      deliverAck.resolve()
      deliverResult.resolve()
      h.run.dispose()
      await host.dispose()
    })
    const admission = host.issue({ profileId, runId, docRevision: 5, request: { mode: 'quick' }, estimate: preview.estimate })
    await host.start({ profileId, runId, ticket: admission.token, confirmDeep: false, allowOverLimit: false })
    let staleStatus
    do {
      await delay(5)
      staleStatus = await host.status(profileId, runId)
    } while (['queued', 'running'].includes(staleStatus.state))
    assert.equal(staleStatus.state, 'preview-unsaved')
    const staleResult = await host.result(profileId, runId)
    const posts = []
    const api = createApi({ baseURI: 'http://127.0.0.1:4400/', fetchImpl: async (url, init) => {
      const { pathname } = new URL(url)
      if (pathname === organizePaths.status) {
        return Response.json({ ok: true, protocol: ORGANIZE_PROTOCOL,
          run: staleReads ? staleStatus : await host.status(profileId, runId) })
      }
      if (pathname === organizePaths.result) {
        if (staleReads) return Response.json(staleResult)
        readyRead.resolve()
        await deliverResult.promise
        return Response.json(await host.result(profileId, runId))
      }
      assert.equal(pathname, organizePaths.draft)
      assert.equal(init.method, 'POST')
      const body = JSON.parse(init.body)
      posts.push(body)
      const reply = await host.draft(body)
      assert.equal(reply.run.state, 'ready')
      assert.equal(reply.draftRevision, 0)
      await deliverAck.promise
      return Response.json(reply, { status: 200 })
    } })
    Object.assign(h.api, {
      organizeRunStatus: api.organizeRunStatus, organizeRunResult: api.organizeRunResult, organizeDraft: api.organizeDraft,
    })
    const retryButton = () => findTestButton(OrganizeDialog({ controller: h.run, store: h.store.getSnapshot() }),
      'session-groups-organize-draft-retry')
    await openAndRefresh(h)
    const retry = retryButton()
    assert.equal(retry.disabled, false)
    const retrying = retry.onClick()
    assert.equal(h.run.deferPreview(), false)
    deliverAck.resolve()
    assert.equal(await retrying, true)
    const expectedPosts = [{ protocol: ORGANIZE_PROTOCOL, ...identity, action: 'retryReady' }]
    const assertWaiting = async () => {
      const current = h.run.getSnapshot()
      assert.equal(current.draftStatus.kind, 'saving')
      assert.equal(current.draftStatus.retryToken, null)
      assert.equal(current.stopAction, null)
      assert.equal(current.canClaimEditor, false)
      assert.equal(current.canEdit, false)
      assert.equal(current.canApply, false)
      assert.equal(current.canDeferPreview, true)
      assert.equal(retryButton(), null)
      assert.equal(await retry.onClick(), false)
      assert.equal(h.run.requestStop(), false)
      assert.equal(await h.run.claimEditor(), false)
      assert.equal(await h.run.apply(), false)
      assert.deepEqual(posts, expectedPosts)
    }
    await assertWaiting()
    for (let index = 0; index < 2; index += 1) {
      h.run.retryObservation()
      await settleRun()
      assert.equal(h.run.getSnapshot().run.state, 'preview-unsaved')
      await assertWaiting()
    }
    const edits = renameEdits('Other window edit')
    assert.equal((await host.draft({ ...identity, draftRevision: 0, edits })).draftRevision, 1)
    staleReads = false
    h.run.retryObservation()
    await readyRead.promise
    assert.equal(h.run.getSnapshot().run.draftRevision, 1)
    await assertWaiting()
    deliverResult.resolve()
    const ready = await waitForController(h, ({ draftStatus }) => draftStatus?.draftRevision === 1)
    assert.equal(ready.draftStatus.kind, 'saved')
    assert.equal(ready.preview.groups[0].name, 'Other window edit')
    assert.equal(ready.canDeferPreview, true)
    assert.equal(ready.stopAction, 'release')
    assert.equal(ready.canClaimEditor, true)
    assert.equal(await h.run.claimEditor(), true)
    assert.equal(h.run.getSnapshot().canApply, true)
    assert.equal(await retry.onClick(), false)
    assert.equal(h.run.deferPreview(), true)
    assert.equal(h.run.getSnapshot().open, false)
    assert.deepEqual(posts, expectedPosts)
    assert.deepEqual(stopPosts(h), [])
    assert.deepEqual(applyPosts(h), [])
  })

test('an acknowledged initial save retires with its host epoch or view', async (t) => {
  for (const boundary of ['host epoch', 'safe close after a failed Result read']) {
    await t.test(boundary, async (t) => {
      const h = createHarness({ api: { runState: 'preview-unsaved', planId: 'plan-1' } })
      const save = h.api.organizeDraft.bind(h.api)
      t.after(() => h.run.dispose())
      await startQuick(h)
      const original = h.run.getSnapshot()
      const initialRetry = () => h.run.retryDraft(original.draftStatus.retryToken)
      h.api.organizeDraft = async (input) => {
        const reply = await save(input)
        h.api.setRunState('preview-unsaved')
        return reply
      }
      assert.equal(await initialRetry(), true)
      assert.equal(h.run.getSnapshot().draftStatus.kind, 'saving')
      if (boundary === 'host epoch') {
        h.api.setHostEpoch('replacement-host')
        h.run.retryObservation()
      } else {
        h.api.handlers.plan = () => ({ ok: false, status: 409, code: 'organize-run-recovery-invalid' })
        h.run.retryObservation()
        const failed = await waitForController(h, ({ error }) => error?.code === 'organize-run-recovery-invalid')
        assert.equal(failed.canDismiss, true)
        assert.equal(failed.canDeferPreview, true)
        assert.equal(failed.stopAction, null)
        assert.equal(failed.draftStatus.retryToken, null)
        assert.equal(h.run.requestDismiss(), true)
        assert.equal(h.run.getSnapshot().open, false)
        h.api.handlers.plan = () => okPlan()
        assert.equal(h.run.open(), true)
      }
      const fresh = await waitForController(h, ({ draftStatus }) => draftStatus?.retryToken != null)
      assert.equal(fresh.draftStatus.kind, 'unsaved')
      assert.equal(fresh.stopAction, 'release')
      assert.equal(await initialRetry(), false)
      assert.equal(h.api.calls.filter(({ name }) => name === 'draft').length, 1)
      assert.deepEqual(stopPosts(h), [])
    })
  }
})

test('rendered ordinary Draft Retry belongs to one failed attempt across equivalent reads', async (t) => {
  const { OrganizeDialog } = await loadOrganizeDialog()
  const h = createHarness()
  t.after(() => h.run.dispose())
  const retryButton = () => findTestButton(OrganizeDialog({ controller: h.run, store: h.store.getSnapshot() }),
    'session-groups-organize-draft-retry')
  const requests = () => h.api.calls.filter(({ name }) => name === 'draft').map(({ payload }) => payload)

  await startQuick(h)
  h.api.handlers.draft = () => ({ ok: false, status: 503, code: 'organize-run-io' })
  assert.equal(h.run.renameGroup('n1', 'Retry exactly this edit'), true)
  assert.equal(h.run.deferPreview(), true)
  assert.equal(await confirmCurrentPrompt(h.run), false)
  const firstRender = retryButton()
  h.run.retryObservation()
  await settleRun()
  const sameAction = retryButton()
  assert.equal(firstRender.disabled, false)
  assert.equal(sameAction.disabled, false)
  const [input] = requests()
  assert.equal(input.draftRevision, 0)
  assert.deepEqual(input.edits, renameEdits('Retry exactly this edit'))
  assert.equal(await firstRender.onClick(), false)
  assert.deepEqual(requests(), [input, input], 'equivalent reads preserve the original action')

  h.api.handlers.draft = null
  assert.equal(await sameAction.onClick(), false, 'the earlier render cannot act on a new failure with identical inputs')
  assert.equal(await h.run.retryDraft(Symbol()), false)
  assert.deepEqual(requests(), [input, input])
  const current = retryButton()
  assert.equal(current.disabled, false)
  const released = Promise.withResolvers()
  t.after(() => released.resolve())
  const save = h.api.organizeDraft.bind(h.api)
  h.api.organizeDraft = async (payload) => {
    await released.promise
    return save(payload)
  }
  assert.equal(h.run.getSnapshot().canDeferPreview, true)
  const retrying = current.onClick()
  assert.equal(h.run.getSnapshot().canDeferPreview, false)
  assert.equal(h.run.deferPreview(), false)
  assert.equal(await current.onClick(), false, 'the same action is consumed before the POST can settle')
  released.resolve()
  assert.equal(await retrying, true)
  assert.deepEqual(requests(), [input, input, input])
  assert.equal(h.run.getSnapshot().draftStatus.kind, 'saved')
  assert.equal(h.run.getSnapshot().draftStatus.draftRevision, 1)
  assert.equal(h.run.getSnapshot().canDeferPreview, true)
  assert.equal(h.run.deferPreview(), true)
  assert.equal(h.run.getSnapshot().open, false)
  assert.equal(h.run.getSnapshot().canDeferPreview, false)
})

test('ordinary Draft Retry replays the exact request after a routed recovery fault', { timeout: 10000 }, async (t) => {
  const { OrganizeDialog } = await loadOrganizeDialog()
  const host = await createRoutedPreview(t, { initialDraftRevision: 0 })
  const { open, rename } = fs
  let marker
  let unreadable = 0
  let renameAttempts = 0
  const io = () => Object.assign(new Error('synthetic recovery I/O failure'), { code: 'EIO' })
  const mocks = [
    t.mock.method(fs, 'rename', async (from, to) => {
      if (basename(to) === 'organize-run-recovery.json' &&
          JSON.parse(readFileSync(from, 'utf8')).active.runId === host.runId && ++renameAttempts === 1) {
        marker = to
        unreadable = 2
        throw io()
      }
      return rename(from, to)
    }),
    t.mock.method(fs, 'open', async (path, ...args) => {
      if (path === marker && unreadable > 0) {
        unreadable -= 1
        throw io()
      }
      return open(path, ...args)
    }),
  ]
  syncBuiltinESMExports()
  t.after(() => {
    for (const mock of mocks) mock.mock.restore()
    syncBuiltinESMExports()
  })

  const posts = () => host.requests.filter(({ path, body }) => path === organizePaths.draft && body).map(({ body }) => body)
  const before = host.readRecovery()
  const h = host.window()
  const retryButton = () => findTestButton(OrganizeDialog({ controller: h.run, store: h.store.getSnapshot() }),
    'session-groups-organize-draft-retry')
  await openAndRefresh(h)
  const original = await waitForController(h, ({ canClaimEditor }) => canClaimEditor)
  assert.equal(await h.run.claimEditor(), true)
  assert.equal(h.run.renameGroup('n1', 'Keep my unsaved edit'), true)
  assert.equal(h.run.deferPreview(), true)
  assert.equal(await confirmCurrentPrompt(h.run), false)
  assert.equal(unreadable, 0)
  const guarded = await waitForController(h, ({ canEdit, canClaimEditor, draftStatus }) =>
    !canEdit && !canClaimEditor && draftStatus?.code === 'organize-run-io')
  assert.equal(guarded.run.state, 'ready')
  assert.equal(guarded.canApply, false)
  assert.equal(guarded.preview.groups[0].name, 'Keep my unsaved edit')
  assert.deepEqual(host.readRecovery(), before)
  const submitted = {
    protocol: ORGANIZE_PROTOCOL, profileId: original.run.profileId, runId: original.run.runId,
    hostEpoch: original.run.hostEpoch, planId: original.run.planId, draftRevision: 0, edits: renameEdits('Keep my unsaved edit'),
  }
  assert.deepEqual(posts(), [submitted])
  assert.equal(h.run.renameGroup('n1', 'Cannot edit while guarded'), false)
  assert.equal(await h.run.apply(), false)
  assert.equal(h.run.deferPreview(), true)
  assert.equal(await confirmCurrentPrompt(h.run), false)
  assert.deepEqual(posts(), [submitted], 'Later cannot authorize a guarded replay')

  const reader = host.window()
  await openAndRefresh(reader)
  await waitForController(reader, ({ draftStatus }) => draftStatus?.code === 'organize-run-io')
  assert.equal(await reader.run.retryDraft(guarded.draftStatus.retryToken), false)
  assert.deepEqual(posts(), [submitted], 'a separate window owns no request to replay')

  const retry = retryButton()
  assert.equal(retry.disabled, false)
  const retrying = retry.onClick()
  assert.equal(await retry.onClick(), false)
  assert.equal(await retrying, true)
  assert.deepEqual(posts(), [submitted, submitted])
  assert.equal(renameAttempts, 2)
  const saved = await waitForController(h, ({ canEdit, draftStatus }) => canEdit && draftStatus?.kind === 'saved')
  assert.equal(saved.draftStatus.draftRevision, 1)
  assert.deepEqual(JSON.parse(host.readRecovery().bytes).active.edits, submitted.edits)
  assert.equal(h.run.deferPreview(), true)
  assert.equal(h.run.getSnapshot().open, false)
  assert.deepEqual(posts(), [submitted, submitted])
  assert.deepEqual(host.requests.filter(({ path, body }) => body && path !== organizePaths.draft), [])
  await host.assertNoWrites(h, reader)
})

test('guarded ordinary Draft Retry cannot send a mismatched or stale request', async (t) => {
  const { OrganizeDialog } = await loadOrganizeDialog()
  for (const boundary of ['other read-only code', 'no retained request', 'new draft revision',
    'new apply revision', 'stale baseline', 'new host epoch', 'new profile']) {
    await t.test(boundary, async (t) => {
      const h = createHarness({ api: { planId: 'plan-1' } })
      t.after(() => h.run.dispose())
      const retryButton = () => findTestButton(OrganizeDialog({ controller: h.run, store: h.store.getSnapshot() }),
        'session-groups-organize-draft-retry')
      const posts = () => h.api.calls.filter(({ name }) => name === 'draft').map(({ payload }) => payload)
      await startQuick(h)
      h.api.handlers.draft = boundary === 'no retained request'
        ? () => ({ ok: false, status: 400, code: 'organize-invalid' })
        : () => ({ ok: false, status: 503, code: 'organize-run-io' })
      h.api.handlers.plan = () => okPlan({ code: 'organize-run-io' })
      assert.equal(h.run.renameGroup('n1', 'Local failed save'), true)
      assert.equal(h.run.deferPreview(), true)
      assert.equal(await confirmCurrentPrompt(h.run), false)
      await settleRun()
      assert.equal(h.run.getSnapshot().canEdit, false)
      const oldAction = retryButton()
      assert.ok(oldAction)
      const before = posts()
      assert.equal(before.length, 1)

      if (boundary === 'other read-only code') {
        h.api.handlers.plan = () => okPlan({ code: 'organize-run-recovery-invalid' })
        h.run.retryObservation()
      } else if (boundary === 'new draft revision') {
        h.api.setDraft(1, renameEdits('Elsewhere'))
        h.run.retryObservation()
      } else if (boundary === 'new apply revision') {
        h.api.setApplyRevision(1)
        h.run.retryObservation()
      } else if (boundary === 'stale baseline') {
        h.store.dispatch('doc', { doc: { ...baseDoc(), revision: 6 }, revision: 6 })
      } else if (boundary === 'new host epoch') {
        h.api.setHostEpoch('new-host')
        h.run.retryObservation()
      } else if (boundary === 'new profile') {
        h.store.dispatch('load-success', { doc: baseDoc(), revision: baseDoc().revision, profileId: 'other' })
      }
      await settleRun()

      assert.equal(await oldAction.onClick(), false)
      const currentAction = retryButton()
      if (currentAction) assert.equal(await currentAction.onClick(), false)
      await settleRun()
      assert.deepEqual(posts(), before)
    })
  }
})

test('a guarded ordinary Draft replay keeps later edits until normal write authority returns', async (t) => {
  let save
  const h = createHarness({ timers: {
    setTimeout(callback, ms) { if (ms === 250) save = callback },
    clearTimeout() {},
  } })
  t.after(() => h.run.dispose())
  const first = Promise.withResolvers()
  const posts = () => h.api.calls.filter(({ name }) => name === 'draft').map(({ payload }) => payload)
  await startQuick(h)
  h.api.handlers.draft = () => first.promise
  assert.equal(h.run.renameGroup('n1', 'First edit'), true)
  save()
  assert.equal(posts().length, 1)
  assert.equal(h.run.renameGroup('n1', 'Later edit'), true)
  h.api.handlers.plan = () => okPlan({ code: 'organize-run-io' })
  first.resolve({ ok: false, status: 503, code: 'organize-run-io' })
  await settleRun()
  assert.equal(h.run.getSnapshot().canEdit, false)
  const [original] = posts()
  assert.deepEqual(original.edits, renameEdits('First edit'))

  h.api.handlers.draft = null
  assert.equal(await h.run.retryDraft(h.run.getSnapshot().draftStatus.retryToken), true)
  await settleRun()
  assert.deepEqual(posts(), [original, original])
  assert.equal(h.run.getSnapshot().preview.groups[0].name, 'Later edit')
  assert.equal(h.run.getSnapshot().canEdit, false)
  assert.equal(h.run.deferPreview(), true)
  assert.equal(await confirmCurrentPrompt(h.run), false)
  assert.deepEqual(posts(), [original, original])

  h.api.handlers.plan = () => okPlan()
  h.run.retryObservation()
  await settleRun()
  assert.equal(h.run.getSnapshot().canEdit, true)
  assert.equal(await h.run.retryDraft(h.run.getSnapshot().draftStatus.retryToken), true)
  assert.deepEqual(posts(), [original, original,
    { ...original, draftRevision: 1, edits: renameEdits('Later edit') }])
  assert.equal(h.run.deferPreview(), true)
  assert.equal(h.run.getSnapshot().open, false)
})

test('guarded Draft replay preserves a newer edit that reverted to the previous durable value', async (t) => {
  let save
  const h = createHarness({ api: { planId: 'plan-1' }, timers: {
    setTimeout(callback, ms) {
      if (ms !== 250) return
      save = callback
      return callback
    },
    clearTimeout(callback) { if (save === callback) save = null },
  } })
  const held = Promise.withResolvers()
  const io = { ok: false, status: 503, code: 'organize-run-io' }
  t.after(() => { held.resolve(io); h.run.dispose() })
  const posts = () => h.api.calls.filter(({ name }) => name === 'draft').map(({ payload }) => payload)
  const fireSave = () => {
    assert.equal(typeof save, 'function')
    const callback = save
    save = null
    callback()
  }
  await startQuick(h)
  h.api.handlers.draft = () => held.promise
  assert.equal(h.run.renameGroup('n1', 'Attempted edit'), true)
  fireSave()
  const [original] = posts()
  assert.deepEqual(original.edits, renameEdits('Attempted edit'))
  assert.equal(h.run.renameGroup('n1', 'New One'), true)
  assert.equal(h.run.getSnapshot().previewDirty, false)

  h.api.handlers.plan = () => okPlan({ code: 'organize-run-io' })
  h.run.retryObservation()
  await settleRun()
  assert.equal(h.run.getSnapshot().draftStatus.kind, 'saving')
  assert.equal(h.run.getSnapshot().canEdit, false)
  assert.deepEqual(posts(), [original])
  held.resolve(io)
  await settleRun()
  const guarded = h.run.getSnapshot()
  assert.equal(guarded.canEdit, false)
  assert.equal(guarded.draftStatus.kind, 'error')
  assert.equal(guarded.draftStatus.code, 'organize-run-io')
  assert.ok(guarded.draftStatus.retryToken)
  assert.equal(guarded.preview.groups[0].name, 'New One')
  assert.equal(h.run.deferPreview(), true)
  assert.equal(h.run.getSnapshot().cancelPrompt, 'later')
  assert.equal(await confirmCurrentPrompt(h.run), false)
  assert.equal(h.run.getSnapshot().open, true)
  assert.deepEqual(posts(), [original])
  assert.equal(save, null)

  h.api.handlers.draft = null
  assert.equal(await h.run.retryDraft(h.run.getSnapshot().draftStatus.retryToken), true)
  await settleRun()
  assert.deepEqual(posts(), [original, original])
  assert.equal(h.run.getSnapshot().canEdit, false)
  assert.equal(h.run.getSnapshot().previewDirty, true)
  assert.equal(h.run.getSnapshot().preview.groups[0].name, 'New One')
  assert.equal(save, null)

  h.api.handlers.plan = () => okPlan()
  h.run.retryObservation()
  await settleRun()
  assert.equal(h.run.getSnapshot().canEdit, true)
  assert.deepEqual(posts(), [original, original])
  fireSave()
  await settleRun()
  assert.deepEqual(posts(), [original, original, { ...original, draftRevision: 1, edits: emptyEdits() }])
  const saved = h.run.getSnapshot()
  assert.equal(saved.draftStatus.kind, 'saved')
  assert.equal(saved.draftStatus.draftRevision, 2)
  assert.equal(saved.preview.groups[0].name, 'New One')
  assert.deepEqual(applyPosts(h), [])
  assert.deepEqual(stopPosts(h), [])
  assert.equal(h.calls.commit, 0)
})

test('rendered Draft Check Status cannot replay a later ordinary save', { timeout: 10000 }, async (t) => {
  const { OrganizeDialog } = await loadOrganizeDialog()
  const h = createHarness()
  const deliver = Promise.withResolvers()
  t.after(() => { deliver.resolve(); h.run.dispose() })
  const button = (id) => findTestButton(
    OrganizeDialog({ controller: h.run, store: h.store.getSnapshot() }), `session-groups-organize-${id}`)
  const requests = () => h.api.calls.filter(({ name }) => name === 'draft').map(({ payload }) => payload)
  await startQuick(h)
  const read = h.api.organizeRunResult.bind(h.api)
  h.api.organizeRunResult = async (input) => {
    const result = await read(input)
    if (result.draftRevision === 1) await deliver.promise
    return result
  }
  assert.equal(h.run.renameGroup('n1', 'Local before conflict'), true)
  h.api.setDraft(1, renameEdits('Other window'))
  assert.equal(h.run.deferPreview(), true)
  assert.equal(await confirmCurrentPrompt(h.run), false)
  const checkStatus = button('draft-retry')
  assert.equal(checkStatus.children, 'organize.run.checkStatus')
  assert.equal(checkStatus.disabled, false)

  deliver.resolve()
  await waitForController(h, ({ draftStatus }) => draftStatus?.authorityReady)
  assert.equal(button('draft-use-saved').onClick(), true)
  assert.equal(h.run.renameGroup('n1', 'Local after conflict'), true)
  h.api.handlers.draft = () => ({ ok: false, status: 503, code: 'organize-run-io' })
  assert.equal(h.run.deferPreview(), true)
  assert.equal(await confirmCurrentPrompt(h.run), false)
  const ordinaryRetry = button('draft-retry')
  assert.equal(ordinaryRetry.children, 'organize.draft.retry')
  const beforeRetry = requests()
  assert.deepEqual(beforeRetry.map(({ draftRevision, edits }) => [draftRevision, edits]),
    [[0, renameEdits('Local before conflict')], [1, renameEdits('Local after conflict')]])

  h.api.handlers.draft = null
  assert.equal(await checkStatus.onClick(), false)
  assert.deepEqual(requests(), beforeRetry)
  assert.equal(await ordinaryRetry.onClick(), true)
  assert.deepEqual(requests(), [...beforeRetry, beforeRetry[1]])
})

test('Keep Mine confirms rendered equal edits through the Draft route', async (t) => {
  const { OrganizeDialog } = await loadOrganizeDialog()

  const cases = [
    { name: 'host has Newer at revision 3', advanced: true },
    { name: 'host still has Mine at revision 2' },
    { name: 'an equal confirmation pauses mutations until Retry is acknowledged', replay: 'success' },
    { name: 'a failed Retry retains the exact request for another click', replay: 'failure' },
    { name: 'switching profiles cancels Retry and ignores its late acknowledgement', replay: 'profile-switch' },
  ]
  for (const { name, advanced, replay } of cases) {
    await t.test(name, { timeout: 10000 }, async (t) => {
      const host = await createRoutedPreview(t, { initialDraftRevision: 0 })
      const posted = []
      const statuses = []
      const delivery = Promise.withResolvers()
      const replayDelivery = Promise.withResolvers()
      const replayResponse = Promise.withResolvers()
      let reread = Promise.withResolvers()
      const h = host.window({ intercept: async (request, send) => {
        if (request.path === organizePaths.draft) {
          posted.push(request.body)
          if (posted.length === 1) {
            await delivery.promise
            if (replay) throw new Error('fixture delivery failed')
          } else if (replay && posted.length === 2) {
            await replayDelivery.promise
            if (replay === 'failure') throw new Error('fixture replay failed')
          }
          const response = await send()
          statuses.push(response.status)
          replayResponse.resolve()
          return response
        }
        const response = await send()
        if (posted.length && request.path === organizePaths.result) reread.resolve()
        return response
      } })
      t.after(() => {
        delivery.resolve()
        replayDelivery.resolve()
      })
      const writer = host.window()
      await openAndRefresh(h)
      const ready = await waitForController(h, (snapshot) => snapshot.canClaimEditor)
      assert.equal(await h.run.claimEditor(), true)
      assert.equal(h.run.renameGroup('n1', 'Mine'), true)
      const { profileId, runId, hostEpoch } = ready.run
      const identity = { profileId, runId, hostEpoch, planId: ready.plan.planId }
      const write = (draftRevision, name) => writer.api.organizeDraft({ ...identity, draftRevision, edits: renameEdits(name) })
      const observeConflict = async (revision) => {
        h.run.retryObservation()
        const snapshot = await waitForController(h, ({ draftStatus }) =>
          draftStatus?.authority?.draftRevision === revision)
        assert.equal(snapshot.draftStatus.kind, 'conflict')
        assert.equal(snapshot.preview.groups[0].name, 'Mine')
        assert.equal(snapshot.canApply, false)
        return snapshot
      }

      assert.equal((await write(0, 'Theirs')).draftRevision, 1)
      await observeConflict(1)
      assert.equal((await write(1, 'Mine')).draftRevision, 2)
      const shown = await observeConflict(2)
      const draftButton = (action) => findTestButton(
        OrganizeDialog({ controller: h.run, store: h.store.getSnapshot() }), `session-groups-organize-draft-${action}`)
      const button = draftButton('keep-local')
      assert.ok(button)
      assert.equal(button.disabled, false)
      if (advanced) assert.equal((await write(2, 'Newer')).draftRevision, 3)
      const before = host.readRecovery()
      assert.equal(h.run.getSnapshot().draftStatus.authority, shown.draftStatus.authority)

      const keeping = button.onClick()
      await settleRun()
      if (advanced) {
        delivery.resolve()
        assert.equal(await keeping, false, 'a stale rendered choice must report the Draft conflict')
      }
      assert.deepEqual(posted, [{ protocol: ORGANIZE_PROTOCOL, ...identity, draftRevision: 2, edits: renameEdits('Mine') }])
      if (!advanced) {
        h.run.retryObservation()
        await reread.promise
        await settleRun()
        assert.equal(h.run.getSnapshot().draftStatus.kind, 'saving', 'the old equal Result cannot settle the POST')
        assert.equal(h.run.getSnapshot().canApply, false)
        reread = Promise.withResolvers()
        delivery.resolve()
        assert.equal(await keeping, !replay)
        if (replay) {
          await reread.promise
          await settleRun()
          assert.equal(h.run.getSnapshot().draftStatus.kind, 'error')
          assert.equal(h.run.getSnapshot().canApply, false)
          h.undo.capture({ profileId, beforeDoc: { ...h.store.getSnapshot().doc, revision: 0 },
            beforeRevision: 0, afterRevision: 1 })
          h.run.retryObservation()
          assert.equal(h.run.getSnapshot().undo.available, true)
          const retryButton = draftButton('retry')
          assert.ok(retryButton)
          assert.equal(retryButton.disabled, false)
          const snapshots = []
          let racedApply
          const unsubscribe = h.run.subscribe((snapshot) => {
            snapshots.push(snapshot)
            if (snapshot.canApply && !racedApply) racedApply = h.run.apply()
          })
          const claiming = h.run.claimEditor()
          reread = Promise.withResolvers()
          const retrying = retryButton.onClick()
          h.run.retryObservation()
          await reread.promise
          await settleRun()
          assert.ok(snapshots.length > 0)
          assert.deepEqual([...new Set(snapshots.map(({ draftStatus }) => draftStatus.kind))], ['saving'])
          assert.ok(snapshots.every(({ canApply, canEdit, canClaimEditor, stopAction, undo }) =>
            !canApply && !canEdit && !canClaimEditor && stopAction === null && !undo.available))
          assert.equal(racedApply, undefined, 'a synchronous subscriber must not be authorized to Apply')
          assert.equal(await claiming, false)
          assert.equal(h.lock.mine, true, 'a claim finishing during Retry must keep the existing editor lock')
          assert.equal(await h.run.apply(), false)
          assert.equal(await h.run.undo(), false)
          assert.equal(h.run.requestStop(), false)
          assert.equal(await retryButton.onClick(), false, 'the old Retry button cannot send a concurrent POST')
          assert.deepEqual(posted, [posted[0], posted[0]])
          unsubscribe()
          assert.deepEqual(host.requests.filter(({ path, body }) => body &&
            (path === organizePaths.apply || path === organizePaths.stop)), [])

          if (replay === 'profile-switch') {
            h.store.dispatch('load-success', { doc: h.store.getSnapshot().doc, revision: 1, profileId: 'work' })
            assert.equal(await retrying, false)
            replayDelivery.resolve()
            await replayResponse.promise
            await settleRun()
            const current = h.run.getSnapshot()
            assert.equal(current.profileId, 'work')
            assert.equal(current.state, 'idle')
            assert.equal(current.draftStatus, null)
            assert.equal(current.canApply, false)
            assert.equal(h.lock.mine, false)
            assert.equal(posted.length, 2)
            assert.deepEqual(statuses, [200])
            await host.assertNoWrites(h)
            return
          }

          replayDelivery.resolve()
          assert.equal(await retrying, replay === 'success')
          if (replay === 'failure') {
            assert.equal(h.run.getSnapshot().draftStatus.kind, 'error')
            assert.equal(h.run.getSnapshot().canApply, false)
            assert.equal(await draftButton('retry').onClick(), true)
            assert.deepEqual(posted, [posted[0], posted[0], posted[0]])
          }
          assert.equal(h.run.getSnapshot().canApply, true)
          assert.equal(h.run.getSnapshot().undo.available, true)
        }
      }
      assert.deepEqual(statuses, [advanced ? 409 : 200])
      assert.deepEqual(host.readRecovery(), before, 'the first click did not replace the saved record')

      if (advanced) {
        await observeConflict(3)
        assert.equal(await button.onClick(), false, 'the old rendered choice is spent')
        assert.equal(posted.length, 1)
        assert.equal(await draftButton('keep-local').onClick(), true)
        assert.deepEqual(posted.map(({ draftRevision }) => draftRevision), [2, 3])
      } else {
        assert.equal(h.run.getSnapshot().draftStatus.draftRevision, 2)
        assert.equal(h.run.deferPreview(), true)
        assert.equal(h.run.getSnapshot().open, false)
        const expectedPosts = replay === 'failure' ? 3 : replay === 'success' ? 2 : 1
        assert.equal(posted.length, expectedPosts, 'a normal no-change flush sends no Draft POST')
        assert.deepEqual(host.readRecovery(), before)
        assert.equal(h.run.open(), true)
      }
      const saved = await waitForController(h, ({ draftStatus }) =>
        draftStatus?.kind === 'saved' && draftStatus.draftRevision === (advanced ? 4 : 2))
      assert.equal(saved.preview.groups[0].name, 'Mine')
      await host.assertNoWrites(h)
    })
  }
})

test('explicit Draft Retry owns the exact replay and queued save as one transaction', async (t) => {
  const { OrganizeDialog } = await loadOrganizeDialog()
  for (const outcome of ['success', 'network failure', 'conflict', 'timeout', 'profile change', 'host change']) {
    await t.test(outcome, { timeout: 10000 }, async (t) => {
      const deadlines = new Set()
      const h = createHarness({ api: { planId: 'plan-1' }, timers: {
        setTimeout(callback, ms) {
          if (ms !== 15000) return
          deadlines.add(callback)
          return callback
        },
        clearTimeout: (callback) => deadlines.delete(callback),
      } })
      t.after(() => h.run.dispose())
      const button = (id) => findTestButton(
        OrganizeDialog({ controller: h.run, store: h.store.getSnapshot(), renderTitlebar: (_title, close) => close }),
        `session-groups-organize-${id}`)
      const posts = () => h.api.calls.filter(({ name }) => name === 'draft').map(({ payload }) => payload)
      const noWrites = () => {
        assert.deepEqual(applyPosts(h), [])
        assert.deepEqual(stopPosts(h), [])
        assert.deepEqual(h.api.hostWrites, [])
        assert.equal(h.calls.commit, 0)
      }
      const locked = ({ canApply, canEdit, canClaimEditor, canDismiss, stopAction, cancelPrompt, undo, draftStatus }) =>
        !canApply && !canEdit && !canClaimEditor && !canDismiss && stopAction === null && cancelPrompt === false &&
        !undo.available && undo.reason === 'pending' && draftStatus?.kind === 'saving'
      const success = (revision, name) => {
        const edits = renameEdits(name)
        h.api.setDraft(revision, edits)
        return { ok: true, status: 200, draftRevision: revision, edits }
      }
      const network = { ok: false, code: 'network' }
      await startQuick(h)
      assert.equal(await h.run.claimEditor(), true)
      await waitForController(h, (snapshot) => snapshot.stopAction === 'release')
      const staleDismiss = button('request-close')
      assert.ok(staleDismiss)
      assert.equal(h.run.renameGroup('n1', 'Mine'), true)
      for (const [revision, name] of [[1, 'Theirs'], [2, 'Mine']]) {
        h.api.setDraft(revision, renameEdits(name))
        h.run.retryObservation()
        await waitForController(h, ({ draftStatus }) => draftStatus?.authority?.draftRevision === revision)
      }
      h.api.handlers.draft = () => network
      assert.equal(await button('draft-keep-local').onClick(), false)
      assert.equal(h.run.getSnapshot().draftStatus.kind, 'error')
      assert.equal(h.run.renameGroup('n1', 'Later'), true)
      h.undo.capture({ profileId: 'default', beforeDoc: { ...baseDoc(), revision: 4 }, beforeRevision: 4, afterRevision: 5 })
      const originalUndo = h.undo.getSnapshot()
      h.run.retryObservation()
      assert.equal(h.run.getSnapshot().undo.available, true)

      const retry = button('draft-retry')
      assert.equal(retry.disabled, false)
      const staleLater = button('later')
      const staleApply = button('apply')
      const replay = Promise.withResolvers()
      const queued = Promise.withResolvers()
      const queuedStarted = Promise.withResolvers()
      t.after(() => { replay.resolve(network); queued.resolve(network) })
      h.api.handlers.draft = (input) => {
        if (posts().length === 2) return replay.promise
        queuedStarted.resolve(input)
        return queued.promise
      }
      const snapshots = []
      let settling = false
      let racedApply
      const unsubscribe = h.run.subscribe((snapshot) => {
        snapshots.push(snapshot)
        if (!settling && snapshot.canApply && racedApply === undefined) {
          racedApply = button('apply').onClick()
        }
      })
      t.after(unsubscribe)
      const assertCallbacksBlocked = async () => {
        assert.equal(await staleApply.onClick(), false)
        assert.equal(await staleLater.onClick(), false)
        assert.equal(await staleDismiss.onClick(), false)
        assert.equal(await h.run.requestClose(), false)
        assert.equal(await h.run.requestStop(), false)
        assert.equal(await h.run.undo(), false)
        assert.equal(h.run.renameGroup('n1', 'Racing edit'), false)
        assert.equal(await h.run.claimEditor(), false)
        assert.equal(await retry.onClick(), false)
      }
      const retrying = retry.onClick()
      h.run.retryObservation()
      await settleRun()
      assert.deepEqual(posts(), [posts()[0], posts()[0]])
      assert.deepEqual(posts()[0].edits, renameEdits('Mine'))
      assert.equal(posts()[0].draftRevision, 2)
      replay.resolve(success(2, 'Mine'))
      const next = await Promise.race([queuedStarted.promise, retrying])
      assert.ok(snapshots.length > 1)
      assert.ok(snapshots.every(locked), 'every snapshot through the second POST must keep the Retry guard')
      assert.equal(racedApply, undefined)
      assert.deepEqual(next, { ...posts()[0], edits: renameEdits('Later') })
      await assertCallbacksBlocked()
      assert.deepEqual(posts(), [posts()[0], posts()[0], next])
      assert.equal(h.lock.mine, true)
      assert.deepEqual(h.undo.getSnapshot(), originalUndo)
      noWrites()

      settling = true
      if (outcome === 'profile change') {
        h.store.dispatch('load-success', { doc: baseDoc(), revision: 5, profileId: 'work' })
        assert.equal(await retrying, false)
        assert.equal(h.run.getSnapshot().profileId, 'work')
        assert.equal(h.run.getSnapshot().draftStatus, null)
        assert.equal(h.lock.mine, false)

        // Return to the same preview under a new profile epoch and start a new Retry.
        h.store.dispatch('load-success', { doc: baseDoc(), revision: 5, profileId: 'default' })
        h.api.handlers.draft = () => network
        await openAndRefresh(h)
        await waitForController(h, (snapshot) => snapshot.canClaimEditor)
        assert.equal(await h.run.claimEditor(), true)
        assert.equal(h.run.renameGroup('n1', 'New owner'), true)
        assert.equal(h.run.deferPreview(), true)
        assert.equal(await confirmCurrentPrompt(h.run), false)
        const newReply = Promise.withResolvers()
        t.after(() => newReply.resolve(network))
        h.api.handlers.draft = () => newReply.promise
        const newRetry = button('draft-retry')
        const beforeStale = posts()
        assert.equal(await retry.onClick(), false, 'returning to the same profile does not revive its old Retry')
        assert.deepEqual(posts(), beforeStale)
        const saving = newRetry.onClick()
        await settleRun()
        const beforeLateAck = h.run.getSnapshot()
        assert.ok(locked(beforeLateAck))
        const postsBeforeLateAck = posts()
        queued.resolve({ ok: true, status: 200, draftRevision: 3, edits: renameEdits('Later') })
        await settleRun()
        assert.equal(h.run.getSnapshot(), beforeLateAck, 'the old reply cannot publish or unlock the new owner')
        assert.equal(await newRetry.onClick(), false)
        assert.equal(await h.run.apply(), false)
        assert.deepEqual(posts(), postsBeforeLateAck)
        newReply.resolve(success(3, 'New owner'))
        assert.equal(await saving, true)
        assert.equal(h.run.getSnapshot().preview.groups[0].name, 'New owner')
      } else if (outcome === 'host change') {
        h.api.setHostEpoch('replacement-host')
        h.api.setDraft(3, renameEdits('Recovered'))
        h.run.retryObservation()
        assert.equal(await retrying, false)
        const recovered = await waitForController(h, ({ draftStatus }) => draftStatus?.authorityReady)
        assert.deepEqual(recovered.draftStatus.authority, { hostEpoch: 'replacement-host', draftRevision: 3 })
        assert.equal(recovered.preview.groups[0].name, 'Later')
        assert.equal(recovered.canApply, false)
        queued.resolve({ ok: false, status: 409, code: 'organize-draft-conflict', draftRevision: 4 })
        await settleRun()
        assert.equal(h.run.getSnapshot(), recovered, 'the retired host response cannot change current authority')
        assert.equal(button('draft-use-saved').onClick(), true)
        assert.equal(h.run.getSnapshot().preview.groups[0].name, 'Recovered')
        assert.deepEqual(posts(), [posts()[0], posts()[0], next])
      } else {
        if (outcome === 'success') queued.resolve(success(3, 'Later'))
        else if (outcome === 'conflict') {
          h.api.setDraft(3, renameEdits('Remote'))
          queued.resolve({ ok: false, status: 409, code: 'organize-draft-conflict', draftRevision: 3 })
        } else if (outcome === 'timeout') {
          assert.equal(deadlines.size, 1, 'only the current Draft ACK deadline is active')
          const [expire] = deadlines
          expire()
        } else queued.resolve(network)
        assert.equal(await retrying, outcome === 'success')
        const finalKind = outcome === 'success' ? 'saved' : outcome === 'conflict' ? 'conflict' : 'error'
        const final = snapshots.findIndex(({ draftStatus }) => draftStatus?.kind === finalKind)
        assert.ok(final > 0)
        assert.ok(snapshots.slice(0, final).every(locked), 'the final POST acknowledgement must hand off to Retry completion')
        assert.ok(snapshots.slice(final).every(({ draftStatus }) => draftStatus?.kind === finalKind))
        unsubscribe()
        const current = h.run.getSnapshot()
        assert.equal(current.preview.groups[0].name, 'Later')
        assert.equal(current.canApply, outcome === 'success')
        assert.equal(current.undo.available, true)
        assert.deepEqual(h.undo.getSnapshot(), originalUndo)
        if (outcome === 'timeout') {
          assert.equal(deadlines.size, 0)
          await settleRun()
          const timedOut = h.run.getSnapshot()
          assert.equal(timedOut.draftStatus.code, 'network')
          queued.resolve({ ok: false, status: 409, code: 'organize-draft-conflict', draftRevision: 3 })
          await settleRun()
          assert.equal(h.run.getSnapshot(), timedOut, 'the timed out flight ignores its late conflict')
        }
        if (outcome === 'network failure' || outcome === 'timeout') {
          const delivery = Promise.withResolvers()
          t.after(() => delivery.resolve(network))
          h.api.handlers.draft = (input) => {
            h.api.setDraft(3, input.edits)
            return delivery.promise
          }
          const replaying = button('draft-retry').onClick()
          h.run.retryObservation()
          const matching = await waitForController(h, ({ draftStatus }) => draftStatus?.draftRevision === 3)
          assert.ok(locked(matching), 'a matching Result cannot settle the exact replay with different starting edits')
          delivery.resolve(success(3, 'Later'))
          assert.equal(await replaying, true)
          assert.deepEqual(posts(), [posts()[0], posts()[0], next, next])
          assert.equal(h.run.getSnapshot().draftStatus.draftRevision, 3)
        }
        if (outcome === 'conflict') {
          const conflict = await waitForController(h, ({ draftStatus }) => draftStatus?.authorityReady)
          assert.deepEqual(conflict.draftStatus.authority, { hostEpoch: 'host-fixture', draftRevision: 3 })
          assert.equal(button('draft-use-saved').onClick(), true)
          assert.equal(h.run.getSnapshot().preview.groups[0].name, 'Remote')
          assert.equal(posts().length, 3)
        }
      }
      assert.equal(h.run.getSnapshot().draftStatus.kind, 'saved')
      assert.equal(h.run.getSnapshot().canApply, true)
      assert.equal(h.run.getSnapshot().stopAction, 'release')
      assert.equal(h.lock.mine, true)
      noWrites()
    })
  }
})

test('a matching read from another window cannot settle a queued explicit Draft Retry save', { timeout: 10000 }, async (t) => {
  const { OrganizeDialog } = await loadOrganizeDialog()
  const host = await createRoutedPreview(t, { initialDraftRevision: 0 })
  const posted = []
  const queued = Promise.withResolvers()
  const sendQueued = Promise.withResolvers()
  const conflictReceived = Promise.withResolvers()
  const deliverConflict = Promise.withResolvers()
  t.after(() => { sendQueued.resolve(); deliverConflict.resolve() })
  const h = host.window({ intercept: async (request, send) => {
    if (request.path !== organizePaths.draft) return send()
    posted.push(request.body)
    if (posted.length === 1) throw new TypeError('initial Draft transport failed')
    if (posted.length !== 3) return send()
    queued.resolve()
    await sendQueued.promise
    const reply = await send()
    conflictReceived.resolve({ status: reply.status, body: await reply.clone().json() })
    await deliverConflict.promise
    return reply
  } })
  const writer = host.window()
  const button = (id) => findTestButton(
    OrganizeDialog({ controller: h.run, store: h.store.getSnapshot() }), `session-groups-organize-${id}`)

  await openAndRefresh(h)
  const ready = await waitForController(h, ({ canClaimEditor }) => canClaimEditor)
  assert.equal(await h.run.claimEditor(), true)
  assert.equal(h.run.renameGroup('n1', 'Earlier Mine'), true)
  const { profileId, runId, hostEpoch } = ready.run
  const identity = { profileId, runId, hostEpoch, planId: ready.plan.planId }
  const write = async (revision, name) => {
    const result = await writer.api.organizeDraft({ ...identity, draftRevision: revision, edits: renameEdits(name) })
    assert.equal(result.status, 200)
    assert.equal(result.draftRevision, revision + 1)
  }
  const observe = (revision) => {
    h.run.retryObservation()
    return waitForController(h, ({ draftStatus }) => draftStatus?.draftRevision === revision)
  }
  await write(0, 'Theirs')
  await observe(1)
  await write(1, 'Earlier Mine')
  assert.equal((await observe(2)).draftStatus.authorityReady, true)
  assert.equal(await button('draft-keep-local').onClick(), false)
  assert.equal(h.run.getSnapshot().draftStatus.kind, 'error')
  assert.equal(h.run.renameGroup('n1', 'Mine'), true)
  h.undo.capture({ profileId, beforeDoc: { ...baseDoc(), revision: 0 }, beforeRevision: 0, afterRevision: 1 })
  h.run.retryObservation()
  assert.equal(h.run.getSnapshot().undo.available, true)

  const retry = button('draft-retry')
  const apply = button('apply')
  const later = button('later')
  assert.equal(retry.disabled, false)
  const snapshots = []
  t.after(h.run.subscribe((snapshot) => snapshots.push(snapshot)))
  let outcome
  const retrying = retry.onClick().then((result) => { outcome = result; return result })
  await Promise.race([queued.promise, retrying])
  assert.deepEqual(posted, [posted[0], posted[0], { ...posted[0], edits: renameEdits('Mine') }])
  assert.equal(posted[2].draftRevision, 2)
  await write(2, 'Remote')
  sendQueued.resolve()
  const rejected = await conflictReceived.promise
  assert.equal(rejected.status, 409)
  assert.equal(rejected.body.code, 'organize-draft-conflict')
  assert.equal(rejected.body.draftRevision, 3)
  await write(3, 'Mine')
  const equal = await observe(4)

  assert.equal(equal.draftStatus.kind, 'saving')
  assert.equal(equal.preview.groups[0].name, 'Mine')
  assert.equal(outcome, undefined)
  assert.equal(await retry.onClick(), false)
  assert.equal(await apply.onClick(), false)
  assert.equal(await later.onClick(), false)
  assert.equal(await h.run.undo(), false)
  assert.equal(h.run.requestDismiss(), false)

  deliverConflict.resolve()
  assert.equal(await retrying, false)
  const conflict = await waitForController(h, ({ draftStatus }) => draftStatus?.authorityReady)
  assert.deepEqual(conflict.draftStatus.authority, { hostEpoch, draftRevision: 4 })
  assert.equal(conflict.draftStatus.kind, 'conflict')
  assert.equal(conflict.preview.groups[0].name, 'Mine')
  assert.equal(conflict.undo.available, true)
  const terminal = snapshots.findIndex(({ draftStatus }) => draftStatus?.kind === 'conflict')
  assert.ok(terminal > 0)
  assert.ok(snapshots.slice(0, terminal).every(({ draftStatus, canEdit, canClaimEditor, canDismiss, stopAction, undo }) =>
    draftStatus?.kind === 'saving' && !canEdit && !canClaimEditor && !canDismiss && stopAction === null && undo.reason === 'pending'))
  assert.ok(snapshots.slice(terminal).every(({ draftStatus }) => draftStatus?.kind === 'conflict'))
  assert.ok(snapshots.every(({ canApply }) => !canApply))

  await write(4, 'Newest')
  const updated = await observe(5)
  assert.deepEqual(updated.draftStatus.authority, { hostEpoch, draftRevision: 5 })
  assert.equal(updated.preview.groups[0].name, 'Mine', 'a later divergent read proves the local draft was retained')
  assert.equal(posted.length, 3)
  assert.deepEqual(host.requests.filter(({ path, body }) => body && [organizePaths.apply, organizePaths.stop].includes(path)), [])
  await host.assertNoWrites(h, writer)
})

test('rendered Draft Retry respects a previously started strict Undo', async (t) => {
  const { OrganizeDialog } = await loadOrganizeDialog()
  for (const accepted of [false, true]) {
    await t.test(accepted ? 'late Undo acceptance' : 'late Undo rejection', { timeout: 10000 }, async (t) => {
      const entered = Promise.withResolvers()
      const reply = Promise.withResolvers()
      const h = createHarness({ commit: (store) => createOptimisticQueue({
        store,
        commit: (doc, revision, profileId, options) => {
          entered.resolve({ doc, revision, profileId, options })
          return reply.promise
        },
      }).commitStrict })
      const rejected = { ok: false, code: 'fence-unavailable', commitEnvelope: 'fence-unavailable' }
      t.after(() => { reply.resolve(rejected); h.run.dispose() })
      const retryButton = () => findTestButton(OrganizeDialog({ controller: h.run, store: h.store.getSnapshot() }),
        'session-groups-organize-draft-retry')
      const posts = () => h.api.calls.filter(({ name }) => name === 'draft').map(({ payload }) => payload)

      await startQuick(h)
      assert.equal(h.run.renameGroup('n1', 'Mine'), true)
      h.api.handlers.draft = () => ({ ok: false, code: 'network' })
      assert.equal(h.run.deferPreview(), true)
      assert.equal(await confirmCurrentPrompt(h.run), false)
      const failed = posts()
      assert.equal(failed.length, 1)
      h.api.handlers.draft = null
      const beforeDoc = { ...baseDoc(), revision: 4 }
      h.undo.capture({ profileId: 'default', beforeDoc, beforeRevision: 4, afterRevision: 5 })
      h.run.retryObservation()
      const retry = retryButton()
      assert.equal(retry.disabled, false)

      const undoing = h.run.undo()
      const request = await Promise.race([entered.promise, undoing])
      assert.deepEqual(request, { doc: beforeDoc, revision: 5, profileId: 'default', options: { strictEnvelope: true } })
      assert.deepEqual(h.run.getSnapshot().undo, { available: false, reason: 'pending' })
      const pending = retryButton()
      assert.equal(await retry.onClick(), false, 'a stale enabled button rechecks pending Undo')
      assert.equal(pending.disabled, true)
      assert.equal(await pending.onClick(), false, 'the controller also rejects the disabled button callback')
      assert.deepEqual(posts(), failed)

      const doc = { ...beforeDoc, revision: 6 }
      reply.resolve(accepted ? { ok: true, commitEnvelope: 'accepted', profileId: 'default', revision: 6, doc } : rejected)
      assert.equal(await undoing, accepted)
      assert.equal(h.run.getSnapshot().preview.groups[0].name, 'Mine')
      assert.equal(h.run.getSnapshot().draftStatus.kind, 'error')
      assert.deepEqual(posts(), failed, 'Undo completion never schedules a Draft Retry')
      if (accepted) {
        assert.deepEqual(h.store.getSnapshot().doc, doc)
        assert.equal(await retryButton().onClick(), false, 'the previous Draft baseline is stale')
        assert.deepEqual(posts(), failed)
      } else {
        const current = retryButton()
        assert.equal(current.disabled, false)
        assert.equal(await current.onClick(), true)
        assert.deepEqual(posts(), [failed[0], failed[0]])
        assert.equal(h.run.getSnapshot().draftStatus.kind, 'saved')
        assert.equal(h.run.getSnapshot().canApply, true)
        assert.equal(h.run.getSnapshot().undo.available, true)
      }
      assert.deepEqual(applyPosts(h), [])
      assert.deepEqual(stopPosts(h), [])
      assert.deepEqual(h.api.hostWrites, [])
    })
  }
})

test('a ready regenerate does not consume a same-version unknown discard from another window', async (t) => {
  const profileId = 'default'
  const runId = 'release-source'
  const hostEpoch = 'host-fixture'
  const preview = okPlan()
  const { planId } = preview
  const draftRevision = 2
  const applyRevision = 3
  const version = { profileId, runId, hostEpoch, planId, draftRevision, applyRevision }
  const execute = t.mock.fn()
  const commitApply = t.mock.fn()
  let stored = {
    version: 1, lastReceipt: null,
    active: {
      ...version, state: 'ready', updatedAt: NOW, preview, edits: emptyEdits(), intent: null, lastRejection: null,
      record: { profileId, planId, docRevision: 5, baselineDigest: digestDoc(baseDoc()) },
    },
  }
  const recovery = {
    load: async () => stored,
    write: async (next) => {
      // Lose certainty while persisting B's Apply intent, before document CAS.
      if (next.active.state === 'applying') return 'unknown'
      stored = next
      return 'written'
    },
    dispose: async () => {},
  }
  const host = createOrganizeRunCoordinator({ hostEpoch, recovery, validateBaseline: () => true, now: () => NOW,
    execute, commitApply })
  t.after(() => host.dispose())

  const openWindow = async (stop, readStates) => {
    const h = createHarness({ api: {
      runStatus: async ({ profileId, runId }) => {
        const run = await host.status(profileId, runId)
        readStates?.push(run.state)
        return envelope(run)
      },
      runResult: async ({ profileId, runId }) => ({ ...await host.result(profileId, runId), status: 200 }),
      stop,
    } })
    t.after(() => h.run.dispose())
    await openAndRefresh(h)
    return h
  }
  const aReads = []
  const oldReply = Promise.withResolvers()
  const a = await openWindow(() => oldReply.promise, aReads)
  const ready = await waitForController(a, (snapshot) => snapshot.stopAction === 'release')
  assert.equal(ready.run.state, 'ready')
  assert.equal(a.run.regenerate(), true)
  const stopping = confirmCurrentPrompt(a.run)
  assert.equal(a.run.getSnapshot().stopPending, 'release')
  const releases = (h) => h.api.calls.filter(({ name }) => name === 'stop').map(({ payload }) => payload)
  assert.deepEqual(releases(a), [{ ...version, action: 'release', expectedState: 'ready' }])

  const attemptId = 'other-attempt'
  await assert.rejects(host.apply({ ...version, attemptId, baseRevision: 5 }),
    { status: 409, code: 'organize-apply-unknown' })
  const b = await openWindow(async (input) => envelope(await host.cancel(input)))
  const unknown = await waitForController(b, (snapshot) => snapshot.stopAction === 'release')
  assert.equal(unknown.run.state, 'apply-unknown')
  const rejection = await host.cancel(releases(a)[0]).then(
    () => assert.fail('the coordinator accepted an outdated ready release'),
    ({ status, code }) => ({ ok: false, status, code, stopRejected: true }),
  )
  assert.deepEqual(rejection, { ok: false, status: 409, code: 'organize-run-conflict', stopRejected: true })
  assert.equal(b.run.requestDismiss(), true)
  assert.equal(await confirmCurrentPrompt(b.run), true)
  assert.equal(b.run.getSnapshot().open, false)
  assert.deepEqual(releases(b), [{ ...version, action: 'release', expectedState: 'apply-unknown' }])

  assert.deepEqual(aReads, ['ready'])
  a.run.retryObservation()
  await settleRun()
  assert.deepEqual(aReads, ['ready', 'closed'])
  const closed = a.run.getSnapshot()
  assert.equal(closed.state, 'closed')
  assert.equal(closed.run.state, 'closed')
  assert.equal(closed.run.profileId, profileId)
  assert.equal(closed.run.runId, runId)
  assert.equal(closed.run.hostEpoch, hostEpoch)
  assert.equal(closed.run.draftRevision, draftRevision)
  assert.equal(closed.run.applyRevision, applyRevision)
  assert.equal(closed.run.applyOutcome, 'unknown')
  assert.equal(closed.run.attemptId, attemptId)
  assert.equal(closed.open, true)
  assert.equal(closed.stopPending, null)
  assert.equal(closed.canDismiss, true)

  oldReply.resolve(rejection)
  assert.equal(await stopping, false)
  assert.equal(a.run.getSnapshot(), closed, 'a late rejection cannot republish or return A to setup')
  assert.equal(stored.active.state, 'closed')
  assert.equal(execute.mock.callCount(), 0)
  assert.equal(commitApply.mock.callCount(), 0)
  for (const h of [a, b]) {
    assert.deepEqual(h.api.calls.filter(({ name }) => ['estimate', 'start', 'apply', 'draft', 'stop'].includes(name))
      .map(({ name }) => name), ['stop'])
    assert.equal(h.calls.commit, 0)
  }
})

test('polling a matching release terminal completes the original confirmation', async (t) => {
  for (const [expectedState, applyOutcome] of [
    ['ready', undefined], ['ready', 'rejected'], ['apply-unknown', 'unknown'], ['preview-unsaved', undefined],
  ]) {
    await t.test(applyOutcome ?? expectedState, async (t) => {
      const reply = Promise.withResolvers()
      const runState = expectedState === 'preview-unsaved' ? expectedState : 'ready'
      const h = createHarness({ api: { runState, planId: 'plan-1', stop: () => reply.promise } })
      t.after(() => h.run.dispose())
      assert.equal(await startQuick(h), true)
      if (applyOutcome !== undefined) {
        h.api.setRunState(expectedState)
        h.api.setOutcome({ attemptId: 'observed-attempt', applyOutcome })
        h.run.retryObservation()
        await settleRun()
      }
      const current = h.run.getSnapshot()
      assert.equal(current.run.state, expectedState)
      assert.equal(current.run.applyOutcome, applyOutcome)
      assert.equal(current.run.draftRevision, expectedState === 'preview-unsaved' ? null : 0)
      const regenerate = expectedState === 'ready'
      assert.equal(regenerate ? h.run.regenerate() : h.run.requestDismiss(), true)
      const stopping = confirmCurrentPrompt(h.run)
      assert.equal(h.run.getSnapshot().stopPending, 'release')
      const { profileId, runId, hostEpoch, draftRevision, applyRevision } = current.run
      const terminal = { ...current.run, state: 'closed', seq: current.run.seq + 1 }
      h.api.handlers.runStatus = () => envelope(terminal)
      h.run.retryObservation()
      await settleRun()

      const completed = h.run.getSnapshot()
      assert.equal(completed.open, regenerate)
      if (regenerate) assert.equal(completed.state, 'idle')
      assert.equal(completed.stopPending, null)
      assert.equal(completed.stopError, null)
      reply.resolve(envelope(terminal))
      assert.equal(await stopping, true)
      assert.equal(h.run.getSnapshot(), completed, 'the late ACK cannot republish the completed confirmation')
      assert.deepEqual(h.api.calls.filter(({ name }) => ['estimate', 'start', 'apply', 'draft', 'stop'].includes(name))
        .map(({ name }) => name), ['estimate', 'start', 'stop'])
      assert.deepEqual(h.api.calls.find(({ name }) => name === 'stop').payload,
        { profileId, runId, hostEpoch, draftRevision, applyRevision, action: 'release', planId: current.plan.planId, expectedState })
      assert.equal(h.api.hostWrites.length, 0)
      assert.equal(h.calls.commit, 0)
    })
  }
})

test('R6 release uses the write deadline and requires fresh named proof after each ambiguous or rejected send', async (t) => {
  const timeouts = new Set()
  const first = Promise.withResolvers()
  const second = Promise.withResolvers()
  const h = createHarness({
    timers: {
      setTimeout(callback, ms) {
        const timer = { callback, ms }
        timeouts.add(timer)
        return timer
      },
      clearTimeout: (timer) => timeouts.delete(timer),
    },
    api: { planId: 'plan-1', stop: () => stopPosts(h).length === 1 ? first.promise : second.promise },
  })
  t.after(() => h.run.dispose())
  await startQuick(h)
  const ready = h.run.getSnapshot().run
  const inFlight = Promise.withResolvers()
  const later = Promise.withResolvers()
  h.api.handlers.runStatus = () => inFlight.promise
  h.run.retryObservation()
  assert.equal(h.run.requestDismiss(), true)
  const promptToken = h.run.getSnapshot().cancelPromptToken
  const stopping = h.run.confirmCancel(promptToken)
  assert.equal(h.run.getSnapshot().canRetryRelease, false)
  assert.equal(h.run.getSnapshot().retryReleaseToken, null)
  assert.equal(await h.run.confirmCancel(promptToken), false)
  assert.equal(await h.run.retryRelease(), false)
  const deadlines = [...timeouts].filter(({ ms }) => ms === 15000)
  assert.equal(deadlines.length, 1)
  h.api.handlers.runStatus = () => later.promise
  deadlines[0].callback()
  assert.equal(await stopping, false)
  assert.equal(h.run.getSnapshot().stopPending, 'release')
  inFlight.resolve(envelope(ready))
  await settleRun()
  assert.equal(h.run.getSnapshot().canRetryRelease, false, 'read began before the write failed')
  assert.equal(h.run.getSnapshot().retryReleaseToken, null)
  assert.equal(stopPosts(h).length, 1)
  later.resolve(envelope(ready))
  await settleRun()
  assert.equal(h.run.getSnapshot().canRetryRelease, true, 'same host sequence can have fresh read evidence')
  const firstToken = h.run.getSnapshot().retryReleaseToken
  assert.ok(firstToken)
  assert.equal(h.run.retryRelease(), false, 'the current grant still requires its token')
  assert.equal(h.run.retryRelease({}), false, 'the token must be the published identity')
  assert.equal(stopPosts(h).length, 1)

  const fresh = Promise.withResolvers()
  h.api.handlers.runStatus = () => fresh.promise
  h.run.retryObservation()
  assert.equal(h.run.getSnapshot().retryReleaseToken, firstToken, 'a cached emit preserves the current grant')
  fresh.resolve(envelope(ready))
  await settleRun()
  const token = h.run.getSnapshot().retryReleaseToken
  assert.equal(h.run.getSnapshot().canRetryRelease, true)
  assert.ok(token)
  assert.notEqual(token, firstToken, 'another named read has its own grant for the same plan')
  assert.equal(h.run.retryRelease(firstToken), false)
  assert.equal(stopPosts(h).length, 1)
  const retry = h.run.retryRelease(token)
  assert.equal(h.run.retryRelease(token), false, 'an immediate second click cannot send another write')
  assert.equal(h.run.getSnapshot().canRetryRelease, false)
  assert.equal(h.run.getSnapshot().retryReleaseToken, null)
  assert.deepEqual(stopPosts(h), [stopPosts(h)[0], stopPosts(h)[0]])

  const afterRetry = Promise.withResolvers()
  h.api.handlers.runStatus = () => afterRetry.promise
  second.resolve({ ok: false, status: 409, code: 'organize-run-conflict', stopRejected: true })
  assert.equal(await retry, false)
  assert.equal(h.run.getSnapshot().stopPending, 'release')
  assert.deepEqual(h.run.getSnapshot().stopError, { code: 'organize-run-conflict', key: 'organize.run.releaseFailed' })
  assert.equal(h.run.getSnapshot().canRetryRelease, false)
  assert.equal(h.run.getSnapshot().retryReleaseToken, null)
  assert.equal(h.run.getSnapshot().canApply, false)
  assert.equal(h.run.retryRelease(token), false)
  const terminal = { ...ready, state: 'closed', seq: ready.seq + 1 }
  first.resolve(envelope(terminal))
  await settleRun()
  assert.equal(h.run.getSnapshot().open, true, 'a late write response cannot settle the view')
  afterRetry.resolve(envelope(terminal))
  await settleRun()
  assert.equal(h.run.getSnapshot().open, false, 'polling can still attribute the original successful write')
  assert.equal(stopPosts(h).length, 2)
  assert.deepEqual(applyPosts(h), [])
  assert.equal(h.calls.commit, 0)
})

const stopPosts = (h) => h.api.calls.filter(({ name }) => name === 'stop').map(({ payload }) => payload)

test('R6 a retry token from A cannot post for a qualified replacement B on the v2 wire', async (t) => {
  const h = createHarness()
  const runA = { ...makeRunStatus({ profileId: 'default', runId: 'reused-run' }, 'ready', 4), planId: 'plan-1' }
  const runB = { ...runA, planId: 'plan-2', seq: 0 }
  let current = runA
  const writes = []
  const finishRetry = Promise.withResolvers()
  t.after(() => {
    h.run.dispose()
    finishRetry.resolve()
  })
  const api = createApi({ fetchImpl: async (url, init) => {
    const { pathname, searchParams } = new URL(url)
    if (pathname === organizePaths.status) {
      assert.equal(searchParams.get('profileId'), current.profileId)
      if (searchParams.has('runId')) assert.equal(searchParams.get('runId'), current.runId)
      return Response.json({ ok: true, protocol: ORGANIZE_PROTOCOL, run: current })
    }
    if (pathname === organizePaths.result) {
      assert.equal(searchParams.get('runId'), current.runId)
      return Response.json({
        ...okPlan({ planId: current.planId }), protocol: ORGANIZE_PROTOCOL, runId: current.runId, run: current,
        draftRevision: current.draftRevision, applyRevision: current.applyRevision, edits: emptyEdits(), editable: true,
      })
    }
    assert.equal(pathname, organizePaths.cancel)
    assert.equal(init.method, 'POST')
    writes.push(JSON.parse(init.body))
    if (writes.length <= 2) {
      return Response.json({ ok: false, code: 'organize-run-io', message: 'organize-run-io' }, { status: 503 })
    }
    await finishRetry.promise
    return Response.json({ ok: true, protocol: ORGANIZE_PROTOCOL, run: { ...runB, state: 'closed', seq: 1 } })
  } })
  Object.assign(h.api, {
    organizeRunStatus: api.organizeRunStatus, organizeRunResult: api.organizeRunResult, organizeStop: api.organizeStop,
  })
  const confirmRelease = async (planId) => {
    await waitForController(h, (snapshot) => snapshot.plan?.planId === planId && snapshot.stopAction === 'release')
    assert.equal(h.run.requestDismiss(), true)
    assert.equal(await confirmCurrentPrompt(h.run), false)
    return waitForController(h, (snapshot) => snapshot.canRetryRelease && snapshot.run?.planId === planId)
  }
  const payload = (planId) => ({
    protocol: ORGANIZE_PROTOCOL, profileId: runA.profileId, runId: runA.runId, hostEpoch: runA.hostEpoch,
    action: 'release', planId, expectedState: 'ready', draftRevision: runA.draftRevision, applyRevision: runA.applyRevision,
  })

  await openAndRefresh(h)
  const a = await confirmRelease(runA.planId)
  const retryFromA = () => h.run.retryRelease(a.retryReleaseToken)
  current = runB
  h.run.retryObservation()
  const b = await confirmRelease(runB.planId)

  const stale = retryFromA()
  assert.deepEqual(writes, [payload(runA.planId), payload(runB.planId)], 'A makes zero POSTs after B qualifies')
  assert.equal(stale, false)
  assert.equal(h.run.retryRelease(), false)
  assert.equal(writes.length, 2)
  assert.ok(a.retryReleaseToken)
  assert.ok(b.retryReleaseToken)
  assert.notEqual(a.retryReleaseToken, b.retryReleaseToken)
  assert.equal(h.run.getSnapshot().retryReleaseToken, b.retryReleaseToken, 'invalid clicks do not consume B')
  h.run.retryObservation()
  const reread = await waitForController(h, (snapshot) =>
    snapshot.canRetryRelease && snapshot.retryReleaseToken !== b.retryReleaseToken)
  assert.deepEqual(reread.run, b.run)
  assert.equal(h.run.retryRelease(b.retryReleaseToken), false, 'B also needs the token for its latest named read')
  assert.equal(writes.length, 2)
  const retry = h.run.retryRelease(reread.retryReleaseToken)
  assert.equal(h.run.retryRelease(reread.retryReleaseToken), false)
  assert.equal(h.run.getSnapshot().retryReleaseToken, null)
  assert.deepEqual(writes, [payload(runA.planId), payload(runB.planId), payload(runB.planId)])
  finishRetry.resolve()
  assert.equal(await retry, true)
  assert.equal(h.run.getSnapshot().open, false)
  assert.equal(h.run.getSnapshot().retryReleaseToken, null)
  assert.deepEqual(applyPosts(h), [])
  assert.equal(h.calls.commit, 0)
})

test('R6 release loses retry authority on hidden, disconnected and invalid reads', async (t) => {
  let visible = true
  let online = true
  const listeners = new Set()
  const notifyConnectivity = () => { for (const listener of listeners) listener() }
  const h = createHarness({
    api: { planId: 'plan-1', stop: () => ({ ok: false, code: 'network' }) },
    connectivity: {
      visible: () => visible,
      online: () => online,
      subscribe: (listener) => { listeners.add(listener); return () => listeners.delete(listener) },
    },
  })
  t.after(() => h.run.dispose())
  await startQuick(h)
  const ready = h.run.getSnapshot().run
  let previousToken = null
  const check = async (reply, expected) => {
    h.api.handlers.runStatus = () => reply
    h.run.retryObservation()
    await settleRun()
    const snapshot = h.run.getSnapshot()
    assert.equal(snapshot.canRetryRelease, expected)
    assert.equal(Boolean(snapshot.retryReleaseToken), expected)
    assert.equal(h.run.retryRelease(previousToken), false)
    if (expected) previousToken = snapshot.retryReleaseToken
    assert.equal(snapshot.stopPending, 'release')
    assert.equal(stopPosts(h).length, 1)
  }
  assert.equal(h.run.requestDismiss(), true)
  assert.equal(await confirmCurrentPrompt(h.run), false)
  await settleRun()
  assert.equal(h.run.getSnapshot().canRetryRelease, true)
  const beforeHidden = h.run.getSnapshot().retryReleaseToken
  assert.ok(beforeHidden)

  const heldVisible = Promise.withResolvers()
  h.api.handlers.runStatus = () => heldVisible.promise
  visible = false
  notifyConnectivity()
  assert.equal(h.run.getSnapshot().canRetryRelease, false)
  assert.equal(h.run.getSnapshot().retryReleaseToken, null)
  assert.equal(h.run.retryRelease(beforeHidden), false)
  visible = true
  notifyConnectivity()
  assert.equal(h.run.retryRelease(beforeHidden), false, 'visibility alone cannot restore a previous read')
  const current = h.run.getSnapshot().run
  heldVisible.resolve(envelope(current))
  await settleRun()
  assert.equal(h.run.getSnapshot().canRetryRelease, true)
  const beforeOffline = h.run.getSnapshot().retryReleaseToken
  assert.ok(beforeOffline)
  assert.notEqual(beforeOffline, beforeHidden)
  assert.equal(h.run.retryRelease(beforeHidden), false, 'new visibility proof cannot restore the old token')

  const heldOnline = Promise.withResolvers()
  h.api.handlers.runStatus = () => heldOnline.promise
  online = false
  notifyConnectivity()
  assert.equal(h.run.getSnapshot().canRetryRelease, false)
  assert.equal(h.run.getSnapshot().retryReleaseToken, null)
  online = true
  notifyConnectivity()
  assert.equal(h.run.retryRelease(beforeOffline), false, 'connected cache is insufficient')
  heldOnline.resolve(envelope(current))
  await settleRun()
  assert.equal(h.run.getSnapshot().canRetryRelease, true)
  previousToken = h.run.getSnapshot().retryReleaseToken
  assert.ok(previousToken)
  assert.notEqual(previousToken, beforeOffline)
  assert.equal(h.run.retryRelease(beforeOffline), false)

  await check(envelope({ ...current, seq: ready.seq }), false)
  await check(envelope(current), true)
  await check(envelope({ ...current, draftRevision: current.draftRevision + 1 }), false)
  await check(envelope(current), true)
  await check(envelope({ ...current, profileId: 'foreign' }), false)
  await check({ ok: false, status: 404, code: 'organize-run-not-found', admissionState: 'unconsumed' }, false)
  await check(envelope(current), true)
  assert.deepEqual(applyPosts(h), [])
  assert.equal(h.calls.commit, 0)
})

for (const boundary of ['draft revision', 'Apply revision', 'host epoch', 'profile', 'close', 'dispose']) {
  test(`R6 a pending release cannot be retried after changing ${boundary}`, async (t) => {
    const h = createHarness({ api: { planId: 'plan-1', stop: () => ({ ok: false, code: 'network' }) } })
    t.after(() => h.run.dispose())
    await startQuick(h)
    assert.equal(h.run.requestDismiss(), true)
    assert.equal(await confirmCurrentPrompt(h.run), false)
    await settleRun()
    assert.equal(h.run.getSnapshot().canRetryRelease, true)
    const token = h.run.getSnapshot().retryReleaseToken
    assert.ok(token)
    if (boundary === 'profile') {
      h.store.dispatch('load-success', { doc: baseDoc(), revision: 5, profileId: 'different' })
    } else if (boundary === 'close') {
      assert.equal(h.run.requestClose(), true)
    } else if (boundary === 'dispose') {
      h.run.dispose()
    } else {
      const next = { ...h.run.getSnapshot().run }
      next.seq += 1
      if (boundary === 'host epoch') {
        next.hostEpoch = 'host-restarted'
        next.seq = 0
      } else if (boundary === 'draft revision') next.draftRevision += 1
      else next.applyRevision += 1
      h.api.handlers.runStatus = () => envelope(next)
      h.run.retryObservation()
      await settleRun()
      assert.deepEqual(h.run.getSnapshot().run, next)
      assert.equal(h.run.getSnapshot().stopAction, 'release', 'new view can confirm its own discard')
    }
    assert.equal(h.run.getSnapshot().canRetryRelease, false)
    assert.equal(h.run.getSnapshot().retryReleaseToken, null)
    if (boundary !== 'dispose') assert.equal(h.run.getSnapshot().stopPending, null)
    assert.equal(h.run.retryRelease(token), false)
    assert.equal(stopPosts(h).length, 1)
    assert.deepEqual(applyPosts(h), [])
    assert.equal(h.calls.commit, 0)
  })
}

for (const observation of ['new plan at lower seq', 'new plan at equal seq', 'new plan at higher seq',
  'cancelled without plan', 'named closed missing', 'legacy closed without plan']) {
  test(`R6 release retires without executing its old intent after ${observation}`, async (t) => {
    const response = Promise.withResolvers()
    const h = createHarness({ api: {
      ...(observation === 'legacy closed without plan' ? {} : { planId: 'plan-1' }),
      stop: () => response.promise,
    } })
    t.after(() => h.run.dispose())
    await startQuick(h)
    const ready = h.run.getSnapshot().run
    assert.equal(h.run.regenerate(), true)
    const stopping = confirmCurrentPrompt(h.run)
    assert.equal(h.run.getSnapshot().stopPending, 'release')
    const anonymous = Promise.withResolvers()
    const terminal = { ...ready, state: 'closed', seq: ready.seq + 1 }
    if (observation.startsWith('new plan')) {
      terminal.planId = 'plan-2'
      terminal.seq = ready.seq + (observation.includes('lower') ? -1 : observation.includes('equal') ? 0 : 1)
    } else if (observation === 'cancelled without plan') {
      terminal.state = 'cancelled'
      terminal.seq = ready.seq - 1
      delete terminal.planId
      delete terminal.draftRevision
      delete terminal.applyRevision
    }
    h.api.handlers.runStatus = ({ runId }) => !runId ? anonymous.promise : observation === 'named closed missing'
      ? { ok: false, status: 404, code: 'organize-run-not-found', admissionState: 'closed' } : envelope(terminal)
    h.run.retryObservation()
    await settleRun()
    const stopped = h.run.getSnapshot()
    assert.equal(stopped.open, true)
    assert.equal(stopped.canDismiss, true)
    assert.equal(stopped.stopPending, null)
    assert.equal(stopped.canRetryRelease, false)
    assert.notEqual(stopped.state, 'idle', 'do not run the old regenerate intent')
    assert.equal(await h.run.retryRelease?.(), false)
    response.resolve(envelope({ ...ready, state: 'closed', seq: ready.seq + 1 }))
    assert.equal(await stopping, false)
    assert.equal(h.run.getSnapshot(), stopped)
    assert.equal(h.run.requestDismiss(), true)
    assert.equal(h.run.getSnapshot().open, false)
    anonymous.resolve(envelope(null))
    assert.equal(stopPosts(h).length, 1)
    assert.deepEqual(applyPosts(h), [])
    assert.equal(h.calls.commit, 0)
  })
}

test('R6 a confirmed Cancel owns its ACK through same-ID observation changes', async (t) => {
  for (const scenario of ['ordinary ACK after newer cancelling Status', 'ordinary terminal ACK with a foreign plan']) {
    await t.test(scenario, async (t) => {
      const reply = Promise.withResolvers()
      const h = createHarness({ api: { runState: 'running', stop: () => reply.promise } })
      t.after(() => h.run.dispose())
      await startQuick(h)
      const running = h.run.getSnapshot().run
      assert.equal(running.planId, undefined)
      const cancelling = { ...running, state: 'cancelling', seq: running.seq + 1, updatedAt: NOW + 1 }
      const newer = { ...cancelling, seq: cancelling.seq + 1, updatedAt: NOW + 2 }
      const cancelled = { ...newer, state: 'cancelled', seq: newer.seq + 1, updatedAt: NOW + 3 }
      const foreign = scenario === 'ordinary terminal ACK with a foreign plan'

      assert.equal(h.run.requestDismiss(), true)
      const stopping = confirmCurrentPrompt(h.run)
      const { profileId, runId, hostEpoch } = running
      assert.deepEqual(stopPosts(h), [{ profileId, runId, hostEpoch, action: 'cancel' }])
      h.api.handlers.runStatus = () => envelope(foreign ? running : newer)
      h.run.retryObservation()
      await settleRun()
      assert.deepEqual(h.run.getSnapshot().run, foreign ? running : newer)

      const named = Promise.withResolvers()
      h.api.handlers.runStatus = () => named.promise
      reply.resolve(envelope(foreign ? { ...cancelled, planId: 'foreign-plan' } : cancelling))
      assert.equal(await stopping, !foreign)
      const checked = h.run.getSnapshot()
      assert.equal(checked.open, true)
      assert.deepEqual(checked.run, foreign ? running : newer)
      assert.equal(checked.stopPending, 'cancel')
      assert.deepEqual(checked.stopError, foreign ? { code: 'organize-run-changed', key: 'organize.run.stopFailed' } : null)
      named.resolve(envelope(cancelled))
      await settleRun()
      assert.equal(h.run.getSnapshot().open, false)
      assert.equal(stopPosts(h).length, 1)
    })
  }

  for (const ordering of ['replayed anonymous close', 'newer cancelling', 'terminal ACK', 'stale admission ACK',
    'ACK predates confirmation', 'crossed admission', 'foreign named cancellation',
    'replayed close while confirmation is open', 'invalid status while confirmation is open']) {
    await t.test(ordering, async (t) => {
      const releaseReply = Promise.withResolvers()
      const cancelReply = Promise.withResolvers()
      const h = createHarness({ api: { planId: 'plan-1', stop: () => releaseReply.promise } })
      t.after(() => h.run.dispose())
      await startQuick(h)
      const a = h.run.getSnapshot().run
      const oldClose = { ...makeRunStatus(a, 'closed', a.seq + 1), acceptedAt: NOW }
      const b = { ...makeRunStatus(a, 'running', 1), acceptedAt: NOW + 2, updatedAt: NOW + 3 }
      const cancelling = { ...b, state: 'cancelling', seq: 2, updatedAt: NOW + 4 }
      const cancelled = { ...cancelling, state: 'cancelled', seq: 4, updatedAt: NOW + 6 }
      const { profileId, runId, hostEpoch } = b
      const poll = async (run) => {
        h.api.handlers.runStatus = () => envelope(structuredClone(run))
        h.run.retryObservation()
        await settleRun()
      }

      assert.equal(h.run.regenerate(), true)
      const oldStop = confirmCurrentPrompt(h.run)
      assert.equal(h.run.getSnapshot().stopPending, 'release')
      const readsBefore = h.api.calls.length
      h.api.handlers.runStatus = ({ runId }) =>
        envelope(structuredClone(!runId || h.api.calls.slice(readsBefore)
          .some(({ name, payload }) => name === 'run-status' && !payload.runId) ? b : oldClose))
      h.run.retryObservation()
      await settleRun()
      assert.deepEqual(h.api.calls.slice(readsBefore).filter(({ name }) => name === 'run-status').map(({ payload }) => payload),
        [{ profileId, runId }, { profileId }, { profileId, runId }])
      assert.deepEqual(h.run.getSnapshot().run, b)
      assert.equal(h.run.getSnapshot().stopAction, 'cancel')
      const writes = []
      const cancelApi = createApi({ fetchImpl: async (url, init) => {
        assert.equal(new URL(url).pathname, organizePaths.cancel)
        assert.equal(init.method, 'POST')
        writes.push(JSON.parse(init.body))
        return Response.json({ ok: true, protocol: ORGANIZE_PROTOCOL, run: await cancelReply.promise })
      } })
      h.api.organizeStop = cancelApi.organizeStop
      assert.equal(h.run.requestDismiss(), true)
      if (ordering === 'replayed close while confirmation is open') {
        const token = h.run.getSnapshot().cancelPromptToken
        await poll(oldClose)
        assert.deepEqual(h.run.getSnapshot().run, b)
        assert.equal(h.run.getSnapshot().cancelPromptToken, token)
        assert.deepEqual(writes, [])
      }
      if (ordering === 'invalid status while confirmation is open') {
        const token = h.run.getSnapshot().cancelPromptToken
        await poll({ ...b, progress: null })
        const unavailable = h.run.getSnapshot()
        assert.equal(unavailable.cancelPrompt, false)
        assert.equal(unavailable.stopAction, null)
        assert.equal(unavailable.connection, 'reconnecting')
        assert.equal(unavailable.stopError?.key, 'organize.run.stopFailed')
        assert.equal(await h.run.confirmCancel(token), false)
        assert.deepEqual(writes, [])
        await poll(b)
        assert.equal(h.run.requestDismiss(), true)
        assert.notEqual(h.run.getSnapshot().cancelPromptToken, token)
      }
      const stopping = confirmCurrentPrompt(h.run)
      assert.equal(h.run.getSnapshot().stopPending, 'cancel')
      assert.deepEqual(writes, [{ protocol: ORGANIZE_PROTOCOL, profileId, runId, hostEpoch, action: 'cancel' }])

      const beforeLateRelease = h.run.getSnapshot()
      releaseReply.resolve(envelope({ ...a, state: 'closed', seq: a.seq + 1 }))
      assert.equal(await oldStop, false)
      assert.equal(h.run.getSnapshot(), beforeLateRelease, 'A cannot settle B’s pending Cancel')

      const foreign = { ...cancelling, acceptedAt: NOW + 5, seq: 3, updatedAt: NOW + 5 }
      if (ordering === 'replayed anonymous close') await poll(oldClose)
      if (ordering === 'newer cancelling') await poll({ ...cancelling, seq: 3, updatedAt: NOW + 5 })
      if (ordering === 'crossed admission') await poll(foreign)
      if (ordering === 'foreign named cancellation') await poll({ ...foreign, state: 'cancelled' })
      const beforeAck = h.run.getSnapshot()
      assert.equal(beforeAck.open, true)
      if (ordering === 'newer cancelling') assert.equal(beforeAck.run.seq, 3)
      if (ordering === 'replayed anonymous close') assert.deepEqual(beforeAck.run, b)

      const nextRead = Promise.withResolvers()
      h.api.handlers.runStatus = () => nextRead.promise
      const crossed = ordering === 'crossed admission' || ordering === 'foreign named cancellation'
      const invalid = ordering === 'stale admission ACK' || ordering === 'ACK predates confirmation'
      cancelReply.resolve(ordering === 'stale admission ACK' ? { ...cancelling, acceptedAt: oldClose.acceptedAt }
        : ordering === 'ACK predates confirmation' ? { ...cancelling, seq: b.seq }
          : ordering === 'terminal ACK' ? cancelled : cancelling)
      assert.equal(await stopping, !crossed && !invalid)
      const afterAck = h.run.getSnapshot()
      assert.equal(afterAck.open, true)
      assert.deepEqual(afterAck.run, beforeAck.run, 'the ACK cannot publish or rewind progress')
      assert.equal(afterAck.stopAction, beforeAck.stopAction)
      assert.equal(afterAck.stopPending, crossed ? null : 'cancel')
      if (crossed) assert.equal(afterAck, beforeAck, 'the retired Cancel callback has no effect')
      else {
        assert.deepEqual(afterAck.stopError, invalid ? { code: 'organize-run-changed', key: 'organize.run.stopFailed' } : null)
        nextRead.resolve(envelope(cancelled))
        await settleRun()
        assert.equal(h.run.getSnapshot().open, false, 'only the current named cancellation completes the intent')
      }
      assert.deepEqual(stopPosts(h).map(({ action }) => action), ['release'])
      assert.equal(writes.length, 1)
      assert.deepEqual(applyPosts(h), [])
      assert.equal(h.calls.commit, 0)
    })
  }
})

test('R6 a direct affirmative legacy v2 ACK can still complete its own release', async () => {
  const h = createHarness()
  await startQuick(h)
  assert.equal(h.run.getSnapshot().run.planId, undefined)
  assert.equal(h.run.requestDismiss(), true)
  assert.equal(await confirmCurrentPrompt(h.run), true)
  assert.equal(h.run.getSnapshot().open, false)
  assert.equal(stopPosts(h).length, 1)
})

test('R6 a new plan can complete its own exact release when the direct ACK omits planId', async (t) => {
  const h = createHarness({ api: { planId: 'plan-1' } })
  t.after(() => h.run.dispose())
  await startQuick(h)
  const next = { ...h.run.getSnapshot().run, planId: 'plan-2', seq: 0 }
  h.api.handlers.runStatus = () => envelope(next)
  h.api.handlers.plan = () => okPlan({ planId: next.planId })
  h.run.retryObservation()
  await settleRun()
  assert.equal(h.run.getSnapshot().plan.planId, 'plan-2')
  h.api.handlers.stop = () => {
    const { planId, ...withoutPlan } = next
    return envelope({ ...withoutPlan, state: 'closed', seq: next.seq + 1 })
  }
  assert.equal(h.run.requestDismiss(), true)
  assert.equal(await confirmCurrentPrompt(h.run), true)
  assert.equal(h.run.getSnapshot().open, false)
  assert.deepEqual(stopPosts(h).map(({ planId }) => planId), ['plan-2'])
  assert.deepEqual(applyPosts(h), [])
  assert.equal(h.calls.commit, 0)
})

for (const pending of ['confirmation', 'draft ACK', 'Apply ACK']) {
  test(`R6 plan change revokes the old ${pending} before making the replacement editable`, async (t) => {
    const late = Promise.withResolvers()
    const entered = Promise.withResolvers()
    const h = createHarness({ api: { planId: 'plan-1' } })
    t.after(() => h.run.dispose())
    await startQuick(h)
    const ready = h.run.getSnapshot().run
    let applying
    if (pending === 'confirmation') assert.equal(h.run.requestDismiss(), true)
    if (pending === 'draft ACK') {
      h.api.handlers.draft = (input) => { entered.resolve(input); return late.promise }
      assert.equal(h.run.renameGroup('n1', 'private edits from A'), true)
      applying = h.run.apply()
      await entered.promise
    }
    if (pending === 'Apply ACK') {
      h.api.handlers.apply = (input) => { entered.resolve(input); return late.promise }
      applying = h.run.apply()
      await entered.promise
    }
    h.undo.capture({ profileId: 'default', beforeDoc: { ...baseDoc(), revision: 4 }, beforeRevision: 4, afterRevision: 5 })
    const priorUndo = h.undo.getSnapshot()
    const replacement = { ...ready, planId: 'plan-2', seq: 0 }
    h.api.handlers.runStatus = () => envelope(replacement)
    h.run.retryObservation()
    await settleRun()
    assert.equal(h.run.getSnapshot().run.planId, 'plan-2')
    assert.equal(h.run.getSnapshot().plan, null, 'A Result paired with B Status is unusable')
    assert.equal(h.run.getSnapshot().canApply, false)
    assert.equal(h.run.getSnapshot().stopAction, null)
    assert.equal(h.run.getSnapshot().cancelPrompt, false)
    assert.equal(await h.run.confirmCancel(), false)
    assert.equal(await h.run.retryRelease(), false)
    assert.equal(await h.run.retryApply(), false)

    h.api.handlers.plan = () => okPlan({ planId: 'plan-2' })
    h.run.retryObservation()
    await settleRun()
    assert.equal(h.run.getSnapshot().plan.planId, 'plan-2')
    assert.equal(h.run.getSnapshot().canClaimEditor, true)
    assert.equal(h.run.getSnapshot().canApply, false)
    if (pending === 'draft ACK') {
      late.resolve({ ok: true, status: 200, draftRevision: 1, edits: (await entered.promise).edits })
    }
    if (pending === 'Apply ACK') {
      const input = await entered.promise
      late.resolve({ ok: true, status: 200, protocol: ORGANIZE_PROTOCOL, runId: input.runId, receipt: {
        ...receiptFor(ready, 'plan-1', input.attemptId),
      } })
    }
    if (applying) assert.equal(await applying, false)
    await settleRun()
    assert.equal(h.run.getSnapshot().state, 'ready')
    assert.equal(h.run.getSnapshot().plan.planId, 'plan-2')
    assert.equal(h.run.getSnapshot().preview.groups[0].name, planGroups()[0].name)
    assert.equal(h.run.getSnapshot().draftStatus.draftRevision, 0)
    assert.deepEqual(h.undo.getSnapshot(), priorUndo)
    assert.equal(h.calls.order.filter((step) => step === 'refresh').length, 0)
    assert.equal(await h.run.claimEditor(), true)
    assert.equal(h.run.getSnapshot().canApply, true)
    assert.equal(stopPosts(h).length, 0)
    assert.equal(applyPosts(h).length, pending === 'Apply ACK' ? 1 : 0)
    assert.equal(h.api.hostWrites.length, 0)
    assert.equal(h.calls.commit, 0)
  })
}

const receiptFor = (run, planId, attemptId) => ({
  profileId: run.profileId, runId: run.runId, planId, attemptId,
  draftRevision: run.draftRevision, baseRevision: 5, afterRevision: 6, baselineDigest: digestDoc(baseDoc()),
  applied: appliedEntries(), skipped: [],
})

test('R6 a Result held across plan replacement cannot restore the old preview', async (t) => {
  const h = createHarness({ api: { planId: 'plan-1' } })
  t.after(() => h.run.dispose())
  await startQuick(h)
  const ready = h.run.getSnapshot().run
  const oldResult = await h.api.organizeRunResult(ready)
  const held = Promise.withResolvers()
  const entered = Promise.withResolvers()
  h.api.handlers.runResult = () => { entered.resolve(); return held.promise }
  h.run.retryObservation()
  await entered.promise
  const newStatus = { ...ready, planId: 'plan-2', seq: 0 }
  h.api.handlers.runStatus = () => envelope(newStatus)
  h.run.retryObservation()
  await settleRun()
  assert.equal(h.run.getSnapshot().run.planId, 'plan-2')
  assert.equal(h.run.getSnapshot().plan, null)
  assert.equal(h.run.getSnapshot().canEdit, false)
  assert.equal(h.run.getSnapshot().stopAction, null)

  delete h.api.handlers.runResult
  h.api.handlers.plan = () => okPlan({ planId: 'plan-2' })
  const presented = new Set()
  const unsubscribe = h.run.subscribe(() => presented.add(h.run.getSnapshot().plan?.planId))
  t.after(unsubscribe)
  held.resolve(oldResult)
  await settleRun()
  assert.equal(presented.has('plan-1'), false)
  assert.equal(h.run.getSnapshot().plan.planId, 'plan-2')
  assert.equal(h.run.getSnapshot().canClaimEditor, true)
  assert.equal(h.run.getSnapshot().canApply, false)
  assert.deepEqual(stopPosts(h), [])
  assert.deepEqual(applyPosts(h), [])
  assert.equal(h.calls.commit, 0)
})

for (const [currentPlan, foreignPlan] of [['plan-1', 'plan-2'], ['plan-2', 'plan-1']]) {
  test(`R6 refuses receipt for ${foreignPlan} while waiting for the matching ${currentPlan} receipt`, async (t) => {
    const h = createHarness({ api: { planId: currentPlan, plan: () => okPlan({ planId: currentPlan }) } })
    t.after(() => h.run.dispose())
    await startQuick(h)
    h.undo.capture({ profileId: 'default', beforeDoc: { ...baseDoc(), revision: 4 }, beforeRevision: 4, afterRevision: 5 })
    const priorUndo = h.undo.getSnapshot()
    const run = h.run.getSnapshot().run
    const success = { ...run, state: 'closed', seq: run.seq + 1, applyOutcome: 'success', attemptId: 'same-attempt' }
    h.api.handlers.runStatus = () => envelope(success)
    let receipt = receiptFor(success, foreignPlan, success.attemptId)
    h.api.handlers.runResult = () => ({ ok: true, status: 200, protocol: ORGANIZE_PROTOCOL, runId: success.runId, receipt })
    h.run.retryObservation()
    await settleRun()
    assert.equal(h.run.getSnapshot().state, 'applying')
    assert.deepEqual(h.run.getSnapshot().applied, [])
    assert.deepEqual(h.undo.getSnapshot(), priorUndo)
    assert.equal(h.calls.order.filter((step) => step === 'refresh').length, 0)

    receipt = { ...receipt, planId: currentPlan }
    h.run.retryObservation()
    await settleRun()
    assert.equal(h.run.getSnapshot().state, 'done')
    assert.deepEqual(h.run.getSnapshot().applied, receipt.applied)
    assert.equal(h.undo.getSnapshot(), null, 'a foreign Apply cannot supply its previous document for Undo')
    h.run.retryObservation()
    await settleRun()
    assert.equal(h.calls.order.filter((step) => step === 'refresh').length, 1)
    assert.deepEqual(applyPosts(h), [])
    assert.equal(h.calls.commit, 0)
  })
}

test('the same routed controller retires Later, then detaches without changing the Unknown recovery record', async (t) => {
  const host = await createRoutedPreview(t, { initialEdits: renameEdits('Saved on host') })
  let deliveredApply
  const h = host.window()
  const other = host.window({ intercept: (request, send) => {
    if (request.path !== organizePaths.apply) return send()
    deliveredApply = request.body
    throw new TypeError('synthetic Apply response loss')
  } })
  h.undo.capture({ profileId: 'default', beforeDoc: { ...baseDoc(), revision: 0 }, beforeRevision: 0, afterRevision: 1 })
  const priorUndo = h.undo.getSnapshot()
  await openAndRefresh(h)
  await waitForController(h, (snapshot) => snapshot.state === 'ready')
  assert.equal(h.run.getSnapshot().preview.groups[0].name, 'Saved on host')
  assert.equal(await h.run.claimEditor(), true)
  assert.equal(h.run.renameGroup('n1', 'Only in this window'), true)
  assert.equal(h.run.deferPreview(), true)
  assert.equal(h.run.getSnapshot().cancelPrompt, 'later')
  const later = h.run.getSnapshot().cancelPromptToken

  await openAndRefresh(other)
  await waitForController(other, (snapshot) => snapshot.state === 'ready')
  assert.equal(await other.run.claimEditor(), true)
  assert.equal(await other.run.apply(), false)
  assert.ok(deliveredApply)
  await host.remount(deliveredApply)
  h.run.retryObservation()
  const unknown = await waitForController(h, (snapshot) => snapshot.run?.state === 'apply-unknown' && snapshot.stopAction === 'release')
  assert.equal(unknown.canCloseAndKeepRun, true)
  assert.equal(unknown.cancelPrompt, false)
  assert.equal(unknown.previewDirty, true)
  assert.equal(unknown.preview.groups[0].name, 'Only in this window')
  assert.deepEqual(unknown.undo, { available: false, reason: 'pending' })
  const recovery = host.readRecovery()
  const posts = () => host.requests.filter(({ body }) => body)
  assert.deepEqual(posts().map(({ path }) => path), [organizePaths.apply])
  const requestsBeforeClose = host.requests.slice()
  assert.equal(await h.run.confirmCancel(later), false)
  assert.equal(h.run.deferPreview(), false)
  assert.equal(h.run.requestCloseAndKeepRun(), true)
  assert.equal(h.run.getSnapshot().cancelPrompt, 'detach')
  const first = h.run.getSnapshot().cancelPromptToken
  assert.equal(h.run.dismissCancel(first), true)
  assert.equal(h.run.getSnapshot().preview.groups[0].name, 'Only in this window')
  assert.equal(h.run.requestCloseAndKeepRun(), true)
  assert.notEqual(h.run.getSnapshot().cancelPromptToken, first)
  assert.equal(await h.run.confirmCancel(first), false)
  assert.equal(await confirmCurrentPrompt(h.run), true)
  assert.equal(h.run.getSnapshot().open, false)
  assert.equal(h.run.getSnapshot().canCloseAndKeepRun, false)
  assert.equal(h.lock.mine, false)
  assert.deepEqual(host.requests, requestsBeforeClose)
  assert.deepEqual(host.readRecovery(), recovery)
  assert.deepEqual(h.undo.getSnapshot(), priorUndo)
  assert.equal(await h.run.undo(), false)

  assert.equal(h.run.open(), true)
  const reopened = await waitForController(h, (snapshot) => snapshot.run?.state === 'apply-unknown' && snapshot.stopAction === 'release')
  assert.equal(reopened.run.runId, unknown.run.runId)
  assert.equal(reopened.run.hostEpoch, unknown.run.hostEpoch)
  assert.equal(reopened.run.draftRevision, unknown.run.draftRevision)
  assert.equal(reopened.run.applyRevision, unknown.run.applyRevision)
  assert.equal(reopened.preview.groups[0].name, 'Saved on host')
  assert.equal(reopened.previewDirty, false)
  assert.equal(reopened.canEdit, false)
  assert.equal(reopened.canApply, false)
  assert.equal(reopened.undo.reason, 'pending')
  assert.equal(h.run.requestCloseAndKeepRun(), true, 'a clean preview detaches immediately')
  assert.equal(h.run.getSnapshot().open, false)
  assert.equal(h.run.getSnapshot().cancelPrompt, false)
  assert.deepEqual(host.readRecovery(), recovery)
  assert.deepEqual(posts().map(({ path }) => path), [organizePaths.apply])
  assert.deepEqual([h, other].flatMap(({ api }) => api.calls.filter(({ name }) => name !== 'status')), [])
  await host.assertNoWrites(h, other)
})

test('cross-window unknown Apply keeps old Undo through authoritative v2 discard', async (t) => {
  for (const localApply of [false, true]) {
    await t.test(localApply ? 'local Apply, other window discards' : 'other window Apply, local discard', async (t) => {
      const host = await createRoutedPreview(t)
      const storage = memoryStorage()
      let deliveredApply
      const intercept = (request, send) => {
        if (request.path !== organizePaths.apply) return send()
        deliveredApply = request.body
        throw new TypeError('synthetic Apply response loss')
      }
      const h = host.window({ storage, ...(localApply && { intercept }) })
      // Exercise a foreign unknown even when this page has no stored Apply marker.
      const other = host.window(localApply ? { storage } : { intercept })
      h.undo.capture({ profileId: 'default', beforeDoc: { ...baseDoc(), revision: 0 }, beforeRevision: 0, afterRevision: 1 })
      const priorUndo = h.undo.getSnapshot()
      const assertPaused = async () => {
        assert.deepEqual(h.undo.getSnapshot(), priorUndo)
        assert.deepEqual(h.run.getSnapshot().undo, { available: false, reason: 'pending' })
        assert.equal(await h.run.undo(), false)
        await host.assertNoWrites(h, other)
      }
      const applying = localApply ? h : other
      await openAndRefresh(applying)
      await waitForController(applying, (snapshot) => snapshot.stopAction === 'release' && snapshot.state === 'ready')
      assert.equal(await applying.run.claimEditor(), true)
      assert.equal(await applying.run.apply(), false)
      assert.equal(deliveredApply.protocol, ORGANIZE_PROTOCOL)
      // Model a crash after the Apply intent became durable and before the document CAS.
      await host.remount(deliveredApply)
      if (localApply) h.run.retryObservation()
      else await openAndRefresh(h)
      await waitForController(h, (snapshot) => snapshot.run?.state === 'apply-unknown' && snapshot.stopAction === 'release')
      await assertPaused()

      const discarding = localApply ? other : h
      if (localApply) {
        await openAndRefresh(other)
        await waitForController(other, (snapshot) => snapshot.stopAction === 'release')
      } else {
        assert.equal(h.run.requestClose(), true)
        await assertPaused()
        assert.equal(h.run.open(), true)
        await waitForController(h, (snapshot) => snapshot.stopAction === 'release')
      }
      assert.equal(discarding.run.requestDismiss(), true)
      assert.equal(await confirmCurrentPrompt(discarding.run), true)
      assert.equal(discarding.run.getSnapshot().open, false)
      if (localApply) {
        await assertPaused()
        h.run.retryObservation()
        await waitForController(h, (snapshot) => snapshot.run?.state === 'closed')
      }
      assert.deepEqual(h.undo.getSnapshot(), priorUndo)
      assert.deepEqual(h.run.getSnapshot().undo, { available: true, reason: null })
      const release = host.requests.filter(({ path }) => path === organizePaths.cancel)
      assert.equal(release.length, 1)
      assert.equal(release[0].body.expectedState, 'apply-unknown')
      await host.assertNoWrites(h, other)
    })
  }
})

test('a foreign successful Apply pauses old Undo until its receipt is read', async () => {
  const h = createHarness()
  await startQuick(h)
  h.undo.capture({ profileId: 'default', beforeDoc: { ...baseDoc(), revision: 4 }, beforeRevision: 4, afterRevision: 5 })
  const priorUndo = h.undo.getSnapshot()
  const run = h.run.getSnapshot().run
  const result = Promise.withResolvers()
  h.api.handlers.runResult = () => result.promise
  h.api.setOutcome({ attemptId: 'foreign-success', applyOutcome: 'success' })
  h.api.setRunState('closed')
  h.run.retryObservation()
  await settleRun()
  assert.equal(h.run.getSnapshot().state, 'applying')
  assert.deepEqual(h.undo.getSnapshot(), priorUndo)
  assert.deepEqual(h.run.getSnapshot().undo, { available: false, reason: 'pending' })
  assert.equal(await h.run.undo(), false)
  assert.equal(h.calls.commit, 0)

  result.resolve({
    ok: true, status: 200, protocol: ORGANIZE_PROTOCOL, runId: run.runId,
    receipt: {
      profileId: run.profileId, runId: run.runId, planId: 'plan-1', attemptId: 'foreign-success',
      draftRevision: run.draftRevision, baseRevision: 5, afterRevision: 6, baselineDigest: digestDoc(baseDoc()),
      applied: appliedEntries(), skipped: [],
    },
  })
  await settleRun()
  assert.equal(h.run.getSnapshot().state, 'done')
  assert.equal(h.undo.getSnapshot(), null)
  assert.deepEqual(h.run.getSnapshot().undo, { available: false, reason: 'empty' })
  assert.equal(h.calls.order.filter((step) => step === 'refresh').length, 1)
})

test('a restarted v2 closed run retires an opaque release and fences its late reply', async (t) => {
  for (const delayedReply of [false, true]) {
    await t.test(delayedReply ? 'late success after an old regenerate' : 'lost response after discard', async (t) => {
      const host = await createRoutedPreview(t)
      const closedOnHost = Promise.withResolvers()
      const finishReply = Promise.withResolvers()
      let blockOldStatus = false
      const h = host.window({
        intercept: async ({ path }, send) => {
          if (blockOldStatus && path === organizePaths.status) throw new TypeError('old host disconnected')
          const response = await send()
          if (path !== organizePaths.cancel) return response
          blockOldStatus = true
          closedOnHost.resolve(response.status)
          if (delayedReply) {
            await finishReply.promise
            return response
          }
          throw new TypeError('synthetic release response loss')
        },
      })
      if (delayedReply) {
        h.storage.setItem('dsh-session-grove.organize.run.v1', JSON.stringify({ profileId: 'default', runId: host.runId }))
      }
      await openAndRefresh(h)
      const ready = await waitForController(h, (snapshot) => snapshot.stopAction === 'release')
      assert.equal(ready.run.draftRevision, 2)
      assert.equal(ready.run.applyRevision, 3)
      assert.equal(delayedReply ? h.run.regenerate() : h.run.requestDismiss(), true)
      const stopping = confirmCurrentPrompt(h.run)
      assert.equal(await closedOnHost.promise, 200)
      assert.equal(h.run.getSnapshot().stopPending, 'release')
      if (!delayedReply) assert.equal(await stopping, false)
      await host.remount()
      blockOldStatus = false
      h.run.retryObservation()
      const closed = await waitForController(h, (snapshot) => !snapshot.checkingRun && snapshot.run?.state === 'closed' &&
        snapshot.run.hostEpoch !== ready.run.hostEpoch)
      assert.equal(closed.run.runId, host.runId)
      assert.equal(closed.run.seq, 0)
      assert.ok(closed.run.seq < ready.run.seq)
      assert.equal(closed.run.draftRevision, undefined)
      assert.equal(closed.run.applyRevision, undefined)
      assert.equal(closed.stopPending, null)
      assert.equal(closed.stopError, null)
      assert.equal(closed.state, 'closed')
      assert.equal(closed.open, true)
      assert.equal(closed.canDismiss, true)
      assert.equal(h.run.requestDismiss(), true)
      assert.equal(h.run.getSnapshot().open, false)

      if (delayedReply) {
        skipFirstUse(h)
        await openAndRefresh(h)
        await waitForController(h, (snapshot) => snapshot.canStart)
        assert.equal(await estimateForConfirmation(h), true)
        const newer = h.run.getSnapshot()
        finishReply.resolve()
        assert.equal(await stopping, false)
        assert.equal(h.run.getSnapshot(), newer)
      }
      assert.deepEqual(host.requests.filter(({ path }) => path === organizePaths.cancel).map(({ body }) => body), [{
        protocol: ORGANIZE_PROTOCOL, profileId: ready.run.profileId, runId: ready.run.runId,
        hostEpoch: ready.run.hostEpoch, action: 'release', planId: ready.plan.planId, expectedState: 'ready',
        draftRevision: ready.run.draftRevision, applyRevision: ready.run.applyRevision,
      }])
      assert.equal(h.api.calls.some(({ name }) => name === 'start'), false)
      await host.assertNoWrites(h)
    })
  }
})

test('the controller module is React-free and only the lock key is read from storage helpers', () => {
  const source = readFileSync(new URL('../../src/client/organize-run.js', import.meta.url), 'utf8')
  assert.equal(/from 'react'/.test(source), false)
  assert.equal(source.includes('localStorage'), false)
  assert.match(source, /from '\.\.\/core\/organize-canonical\.js'/)
  assert.match(source, /from '\.\/state\/persistence\.js'/)
  assert.equal(ORGANIZE_LOCK_KEY.includes('organize.lock'), true)
})

const createApplySettlementFixture = async (t, initialStatus = {}, initialResult = null, {
  lock, claimEditor = true, refreshDocument,
} = {}) => {
  const { OrganizeDialog } = await loadOrganizeDialog()
  let now = NOW
  const timers = new Map()
  const h = createHarness({ lock, refreshDocument, now: () => now, timers: {
    setTimeout(callback, ms) {
      const id = Symbol()
      timers.set(id, { callback, at: now + ms })
      return id
    },
    clearTimeout: (id) => timers.delete(id),
  } })
  const identity = { profileId: 'default', runId: 'settlement-run', planId: 'plan-1' }
  const initial = { ...makeRunStatus({ ...identity, draftRevision: 2 }, 'ready'), ...identity, ...initialStatus }
  let status = initial
  let heldStatus
  let readResult = initialResult
  let edits = emptyEdits()
  const posts = []
  const replies = []
  const reads = { status: 0, result: 0 }
  const previewResponse = () => Response.json({
    ...okPlan(), ok: true, protocol: ORGANIZE_PROTOCOL, run: status, runId: status.runId,
    draftRevision: status.draftRevision, applyRevision: status.applyRevision, edits, editable: status.state === 'ready',
  })
  const api = createApi({ baseURI: 'http://127.0.0.1:4400/', fetchImpl: async (url, init) => {
    const { pathname } = new URL(url)
    if (init?.method === 'POST') {
      const input = JSON.parse(init.body)
      posts.push({ path: pathname, input })
      assert.ok([organizePaths.apply, organizePaths.draft].includes(pathname))
      const reply = Promise.withResolvers()
      replies.push({ ...reply, input })
      return reply.promise
    }
    if (pathname === organizePaths.status) {
      reads.status += 1
      return heldStatus?.promise ?? Response.json({ protocol: ORGANIZE_PROTOCOL, ok: true, run: status })
    }
    assert.equal(pathname, organizePaths.result)
    reads.result += 1
    return readResult ? readResult(previewResponse) : previewResponse()
  } })
  for (const method of ['organizeRunStatus', 'organizeRunResult', 'organizeApply', 'organizeDraft', 'organizeStop']) {
    h.api[method] = api[method]
  }
  const frames = []
  h.run.subscribe((frame) => frames.push(frame))
  t.after(() => {
    h.run.dispose()
    heldStatus?.resolve(deniedResult())
    for (const reply of replies) reply.resolve(Response.json({ ok: false }, { status: 403 }))
  })
  skipFirstUse(h)
  await openAndRefresh(h)
  if (initial.state === 'ready') {
    await waitForController(h, (frame) => frame.plan?.planId === 'plan-1')
    if (claimEditor) assert.equal(await h.run.claimEditor(), true)
  }
  const advance = (ms) => {
    now += ms
    for (const [id, { callback, at }] of [...timers]) {
      if (now < at || !timers.delete(id)) continue
      callback()
    }
  }
  const render = (t = (key) => key) => OrganizeDialog({
    controller: h.run, store: h.store.getSnapshot(), t, renderTitlebar: (_title, close) => close,
  })
  const view = (id, type) => findTestProps(render(), 'session-groups-organize-' + id, type)
  return {
    ...h, frames, posts, replies, reads, advance, render, view,
    holdStatus: () => (heldStatus = Promise.withResolvers()),
    button: (id) => view(id, 'button'),
    post: async () => {
      const index = replies.length
      const finished = h.run.apply()
      await waitForController(h, () => replies.length > index)
      return { ...replies[index], finished }
    },
    poll: async (overrides, nextResult = null, nextEdits = edits, { refresh = true } = {}) => {
      status = { ...initial, ...overrides, seq: status.seq + 1 }
      edits = nextEdits
      readResult = nextResult
      if (refresh) h.run.retryObservation()
      else advance(2000)
      await settleRun()
    },
  }
}

const rejectedStatus = (input, draftRevision = input.draftRevision) => ({
  state: 'applying', settling: true, applyOutcome: 'rejected', attemptId: input.attemptId,
  applyRevision: input.applyRevision + 1, draftRevision,
})
const refusedApply = (input, code, draftRevision, settling = true) => Response.json({
  ok: false, code, message: 'Apply rejected', ...Object.fromEntries(
    Object.entries({ attemptId: input.attemptId, applyRevision: input.applyRevision + 1,
      applyOutcome: 'rejected', draftRevision, settling }).filter(([, value]) => value !== undefined)),
}, { status: 409 })
const deniedResult = () => Response.json({ ok: false, code: 'forbidden', message: 'Forbidden' }, { status: 403 })

const renderedText = (node) => {
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(renderedText).join(' ')
  if (typeof node?.type === 'function') return renderedText(node.type(node.props))
  return node?.props ? renderedText(node.props.children) : ''
}

const successfulApply = (input, overrides = {}) => Response.json({
  protocol: ORGANIZE_PROTOCOL, ok: true, runId: input.runId,
  receipt: {
    ...receiptFor(input, input.planId, input.attemptId),
    applied: [{ sessionId: 's-high', groupId: 'g-1', title: 'High confidence' }],
    skipped: [{ sessionId: 's-skipped', title: 'Skipped session', reason: 'titleChanged' }],
    ...overrides,
  },
})

test('exact Apply receipt takes precedence over cached Applying in the wizard', async (t) => {
  for (const scenario of ['held Status', 'forbidden Status', 'missing matching Undo', 'different Applying attempt']) {
    await t.test(scenario, async (t) => {
      const before = baseDoc()
      const after = { ...before, revision: 6, groups: [{ ...before.groups[0], sessionIds: ['s-high'] }] }
      const h = await createApplySettlementFixture(t, {}, null, {
        refreshDocument: async (store) => store.dispatch('doc', { doc: after, revision: after.revision }),
      })
      const { input, resolve, finished } = await h.post()
      const applying = { state: 'applying', stage: 'apply', attemptId: input.attemptId, applyOutcome: 'applying' }
      await h.poll(applying, deniedResult)
      assert.equal(h.run.getSnapshot().run.attemptId, input.attemptId)
      assert.equal(h.run.getSnapshot().run.state, 'applying')
      assert.ok(h.view('applying', 'div'))
      assert.equal(h.run.requestClose(), false)
      assert.deepEqual(h.run.getSnapshot().undo, { available: false, reason: 'pending' })

      const nextRead = h.reads.status + 1
      const status = scenario === 'different Applying attempt' ? null : h.holdStatus()
      const noUndo = scenario === 'missing matching Undo'
      resolve(successfulApply(input, noUndo ? { baselineDigest: '0'.repeat(64) } : {}))
      assert.equal(await finished, true)
      await waitForController(h, () => h.reads.status >= nextRead)
      if (scenario === 'forbidden Status') {
        status.resolve(deniedResult())
        await waitForController(h, (frame) => frame.statusError?.code === 'forbidden')
      }
      const complete = h.run.getSnapshot()
      assert.equal(complete.state, 'done')
      assert.equal(complete.run.state, 'applying', 'the cached Status is still Applying')
      assert.equal(complete.run.attemptId, input.attemptId)
      assert.deepEqual(h.store.getSnapshot().doc, after)
      assert.equal(h.calls.order.filter((step) => step === 'refresh').length, 1)
      if (scenario === 'forbidden Status') assert.deepEqual(complete.undo, { available: true, reason: null })
      const tree = h.render((key, params) => params ? key + ' ' + Object.values(params).join(' ') : key)
      assert.equal(findTestProps(tree, 'session-groups-organize-done', 'div')?.children, 'organize.done.summary 1')
      assert.match(renderedText(tree), /Skipped session.*organize\.apply\.skipped organize\.warning\.titleChanged/)
      assert.equal(findTestProps(tree, 'session-groups-organize-applying'), null)
      assert.equal(h.button('close').disabled, false)
      assert.equal(h.button('undo').disabled, noUndo)

      if (scenario === 'different Applying attempt') {
        await h.poll({ ...applying, attemptId: 'another-attempt', applyRevision: input.applyRevision + 1 }, deniedResult)
        assert.equal(h.run.getSnapshot().run.attemptId, 'another-attempt')
        assert.ok(h.view('applying', 'div'))
        assert.deepEqual(h.run.getSnapshot().undo, { available: false, reason: 'pending' })
        assert.equal(h.run.requestClose(), false)
        assert.equal(await h.run.undo(), false)
        assert.equal(h.calls.commit, 0)
      } else if (scenario === 'held Status') {
        assert.equal(h.button('close').onClick(), true)
        assert.equal(h.run.getSnapshot().open, false)
        assert.equal(await h.run.undo(), true)
        assert.equal(await h.run.undo(), false)
        assert.deepEqual(h.store.getSnapshot().doc, { ...before, revision: 7 })
        assert.equal(h.calls.commit, 1)
      } else {
        assert.equal(await h.button('undo').onClick(), !noUndo)
        assert.equal(await h.run.undo(), false)
        assert.deepEqual(h.store.getSnapshot().doc, noUndo ? after : { ...before, revision: 7 })
        assert.equal(h.calls.commit, noUndo ? 0 : 1)
        assert.equal(h.button('close').onClick(), true)
        assert.equal(h.run.getSnapshot().open, false)
      }
      assert.deepEqual(h.posts.map(({ path }) => path), [organizePaths.apply])
    })
  }
})

test('a late successful Apply ACK cannot replace the current Applying attempt', async (t) => {
  const h = await createApplySettlementFixture(t)
  const { input, resolve, finished } = await h.post()
  await h.poll({
    state: 'applying', attemptId: 'new-attempt', applyOutcome: 'applying', applyRevision: input.applyRevision + 1,
  }, deniedResult)
  const { run } = h.run.getSnapshot()
  assert.equal(run.attemptId, 'new-attempt')
  resolve(successfulApply(input))
  await finished
  assert.equal(h.run.getSnapshot().state, 'applying')
  assert.deepEqual(h.run.getSnapshot().applied, [])
  assert.equal(h.run.getSnapshot().run, run)
  assert.deepEqual(h.run.getSnapshot().undo, { available: false, reason: 'pending' })
  assert.equal(h.run.requestClose(), false)
  assert.equal(h.calls.order.includes('refresh'), false)
  assert.equal(h.calls.commit, 0)
})

test('R3 Apply settlement locks a draft-advanced predecessor through the exact rejection and Result', async (t) => {
  for (const resultBeforeAck of [false, true]) {
    await t.test(resultBeforeAck ? 'predecessor Result before ACK' : 'predecessor Result after ACK', async (t) => {
      const h = await createApplySettlementFixture(t)
      const oldLater = h.button('later').onClick
      const oldApply = h.button('apply').onClick
      const oldRelease = h.button('request-close').onClick
      const frameStart = h.frames.length
      const { input, finished, resolve } = await h.post()
      assert.equal(input.draftRevision, 2)
      assert.equal(input.applyRevision, 0)
      const saved = { items: [], groups: planGroups().map((group) => group.ref === 'n1'
        ? { ...group, name: 'Host revision 6' } : group) }
      const predecessor = Promise.withResolvers()
      const settledRead = Promise.withResolvers()
      t.after(() => {
        predecessor.resolve()
        settledRead.resolve()
      })
      const readsBefore = h.reads.result
      await h.poll({ draftRevision: 6 }, (respond) => {
        const captured = respond()
        return predecessor.promise.then(() => captured)
      }, saved)
      assert.equal(h.reads.result, readsBefore + 1)
      const advanced = h.run.getSnapshot()
      assert.deepEqual([advanced.run.state, advanced.run.draftRevision, advanced.run.applyRevision], ['ready', 6, 0])
      if (resultBeforeAck) {
        predecessor.resolve()
        await waitForController(h, (frame) => frame.draftStatus?.draftRevision === 6)
      } else {
        assert.equal(advanced.draftStatus.draftRevision, 2)
      }

      resolve(refusedApply(input, 'organize-draft-conflict', 6, false))
      assert.equal(await finished, false)
      assert.equal(h.storage.getItem('dsh-session-grove.organize.commit.v1'), null)
      predecessor.resolve()
      await waitForController(h, (frame) => frame.draftStatus?.draftRevision === 6)

      const rejected = { ...rejectedStatus(input, 6), state: 'ready', settling: false }
      const predecessorFrames = h.frames.slice(frameStart)
      assert.ok(predecessorFrames.some((frame) => frame.run?.draftRevision === 6 && frame.run.applyRevision === 0))
      await h.poll(rejected, (respond) => {
        const captured = respond()
        return settledRead.promise.then(() => captured)
      })
      const waiting = h.run.getSnapshot()
      assert.deepEqual([waiting.run.attemptId, waiting.run.applyRevision], [input.attemptId, 1])
      const locked = (frame) => [frame.state, frame.canDeferPreview, frame.canEdit, frame.canApply,
        frame.canClaimEditor, frame.canDismiss, frame.canRetryApply, frame.canRetryRelease, frame.canCloseAndKeepRun,
        frame.stopAction]
      const protectedActions = ['applying', false, false, false, false, false, false, false, false, null]
      for (const frame of h.frames.slice(frameStart)) {
        assert.deepEqual(locked(frame), protectedActions)
        if (frame.run?.applyRevision === 1) assert.equal(frame.applyRejected, true)
      }
      assert.ok(predecessorFrames.some((frame) => frame.run?.applyRevision === 0 && frame.applyRejected))
      assert.equal(waiting.error?.key, 'organize.failed.body')
      assert.deepEqual([oldLater(), await oldApply(), oldRelease(), h.run.requestClose(),
        h.run.renameGroup('n1', 'unsafe'), await h.run.retryApply(), await h.run.retryRelease(), h.run.requestCloseAndKeepRun()],
      [false, false, false, false, false, false, false, false])

      settledRead.resolve()
      const ready = await waitForController(h, (frame) => frame.canApply)
      assert.deepEqual([ready.state, ready.canDeferPreview, ready.canEdit, ready.stopAction], ['ready', true, true, 'release'])
      assert.equal(ready.draftStatus.draftRevision, 6)
      assert.equal(ready.preview.groups.find(({ ref }) => ref === 'n1').name, 'Host revision 6')
      assert.deepEqual(h.posts.map(({ path }) => path), [organizePaths.apply])
      assert.equal(h.calls.commit, 0)
    })
  }
})

test('R3 Apply settlement publishes rejection and protected actions in every frame', async (t) => {
  for (const statusFirst of [false, true]) {
    for (const conflict of [false, true]) {
      await t.test(`${statusFirst ? 'Status' : 'ACK'} first, ${conflict ? 'draft conflict rev2 to rev6' : 'stale baseline'}`, async (t) => {
        const h = await createApplySettlementFixture(t)
        const oldLater = h.button('later').onClick
        const oldApply = h.button('apply').onClick
        const oldRelease = h.button('request-close').onClick
        const { input, finished, resolve } = await h.post()
        assert.equal(input.draftRevision, 2)
        assert.equal(input.applyRevision, 0)
        const revision = conflict ? 6 : 2
        const rejected = rejectedStatus(input, revision)
        const code = conflict ? 'organize-draft-conflict' : 'organize-stale'
        const key = conflict ? 'organize.failed.body' : 'organize.apply.stale'
        const frameStart = h.frames.length
        const deny = Promise.withResolvers()
        t.after(() => deny.resolve(deniedResult()))
        let beforeAck
        if (statusFirst) {
          await h.poll(rejected, deniedResult)
          const snapshot = await waitForController(h, (frame) => frame.run?.applyOutcome === 'rejected')
          assert.equal(snapshot.error?.key, 'organize.failed.body')
          assert.equal(snapshot.applyResultError?.code, 'forbidden')
          beforeAck = snapshot
          assert.equal(h.storage.getItem('dsh-session-grove.organize.commit.v1'), null)
        }
        resolve(refusedApply(input, code, conflict ? 6 : undefined))
        assert.equal(await finished, false)
        if (statusFirst) assert.notEqual(h.run.getSnapshot(), beforeAck, 'the exact ACK supplements the current rejection')
        assert.equal(h.run.getSnapshot().error?.key, key)
        assert.equal(h.storage.getItem('dsh-session-grove.organize.commit.v1'), null)
        assert.ok(h.frames.slice(frameStart).every((frame) => frame.state === 'applying' && !frame.canDeferPreview),
          'rejection cannot publish a transient ready frame')
        if (!statusFirst) {
          if (conflict) {
            // This read captured the newer draft before the host advanced the Apply revision.
            await h.poll({ state: 'ready', draftRevision: 6 }, deniedResult)
            assert.equal(h.run.getSnapshot().state, 'applying')
            assert.equal(h.run.getSnapshot().canDeferPreview, false)
          }
          await h.poll(rejected, deniedResult)
        }
        assert.equal(h.run.getSnapshot().applyResultError?.code, 'forbidden')

        const next = { ...rejected, state: 'ready', settling: false }
        await h.poll(next, () => deny.promise)
        const awaiting = h.run.getSnapshot()
        assert.equal(awaiting.applyResultError?.code, 'forbidden', 'retry does not imply Result success')
        assert.equal(awaiting.run.draftRevision, revision)
        assert.ok(h.button('check-status'))
        assert.equal(h.button('applying'), null)
        assert.equal(h.button('later'), null)
        assert.equal(h.button('request-close'), null)
        assert.deepEqual([oldLater(), await oldApply(), oldRelease(), h.run.requestClose(),
          h.run.renameGroup('n1', 'unsafe'), await h.run.retryApply(), h.run.requestCloseAndKeepRun()],
        [false, false, false, false, false, false, false])
        assert.ok(h.frames.length > frameStart)
        for (const frame of h.frames.slice(frameStart)) {
          assert.equal(frame.state, 'applying')
          assert.deepEqual([frame.canDeferPreview, frame.canEdit, frame.canApply, frame.canDismiss,
            frame.canRetryApply, frame.canRetryRelease, frame.canCloseAndKeepRun, frame.stopAction],
          [false, false, false, false, false, false, false, null])
        }
        deny.resolve(deniedResult())
        await settleRun()

        const saved = { items: [], groups: planGroups().map((group) => group.ref === 'n1'
          ? { ...group, name: 'Host revision' } : group) }
        await h.poll(next, null, saved)
        const settled = await waitForController(h, (frame) => frame.state === 'ready' && frame.canDeferPreview)
        assert.equal(settled.error?.key, key)
        assert.equal(settled.applyResultError, null)
        assert.equal(settled.draftStatus.draftRevision, revision)
        assert.equal(settled.preview.groups.find(({ ref }) => ref === 'n1').name, 'Host revision')
        assert.deepEqual(h.posts.map(({ path }) => path), [organizePaths.apply])
        assert.equal(h.calls.commit, 0)
      })
    }
  }
})

test('R3 Apply settlement stays complete after an acknowledged draft advances ahead of Result', async (t) => {
  const h = await createApplySettlementFixture(t, { draftRevision: 6 })
  const { input, finished, resolve } = await h.post()
  assert.equal(input.draftRevision, 6)
  const rejected = rejectedStatus(input)
  const ready = { ...rejected, state: 'ready', settling: false }
  const firstResult = Promise.withResolvers()
  const nextResult = Promise.withResolvers()
  t.after(() => { firstResult.resolve(); nextResult.resolve() })

  resolve(refusedApply(input, 'organize-stale', 6))
  assert.equal(await finished, false)
  await h.poll(rejected)
  await h.poll(ready, (respond) => {
    const captured = respond()
    return firstResult.promise.then(() => captured)
  })
  const waiting = h.run.getSnapshot()
  assert.deepEqual([waiting.run.state, waiting.state, waiting.canEdit, waiting.canApply, waiting.canDeferPreview],
    ['ready', 'applying', false, false, false])
  assert.equal(waiting.error?.key, 'organize.apply.stale')

  firstResult.resolve()
  const settled = await waitForController(h, (frame) => frame.canApply)
  assert.equal(settled.draftStatus.draftRevision, 6)
  assert.equal(settled.error?.key, 'organize.apply.stale')
  assert.equal(h.run.renameGroup('n1', 'Saved from this window'), true)
  h.advance(250)
  assert.deepEqual(h.posts.map(({ path }) => path), [organizePaths.apply, organizePaths.draft])
  const save = h.replies[1]
  const edits = renameEdits('Saved from this window')
  assert.equal(save.input.draftRevision, 6)
  assert.deepEqual(save.input.edits, edits)
  save.resolve(Response.json({ ok: true, draftRevision: 7, edits }))
  const acknowledged = await waitForController(h, (frame) =>
    frame.draftStatus?.kind === 'saved' && frame.draftStatus.draftRevision === 7)
  assert.equal(acknowledged.run.draftRevision, 6, 'the save ACK precedes the updated Status')

  const readsBefore = h.reads.result
  const frameStart = h.frames.length
  await h.poll({ ...ready, draftRevision: 7 }, (respond) => {
    const captured = respond()
    return nextResult.promise.then(() => captured)
  }, edits)
  assert.equal(h.reads.result, readsBefore + 1)
  const advanced = h.run.getSnapshot()
  assert.deepEqual([advanced.run.state, advanced.run.draftRevision, advanced.run.attemptId, advanced.run.applyOutcome],
    ['ready', 7, input.attemptId, 'rejected'])
  assert.equal(advanced.state, 'ready', 'a newer draft awaiting Result cannot reopen a completed rejection')
  const advancedFrames = h.frames.slice(frameStart).filter((frame) => frame.run?.draftRevision === 7)
  assert.ok(advancedFrames.length > 0)
  for (const frame of advancedFrames) {
    assert.deepEqual([frame.state, frame.canEdit, frame.canApply, frame.canDeferPreview], ['ready', true, true, true])
    assert.equal(frame.applyRejected, false)
    assert.equal(frame.error, null)
  }
  assert.equal(h.button('apply')?.disabled, false)
  assert.equal(h.button('later')?.disabled, false)

  nextResult.resolve()
  await settleRun()
  assert.equal(h.run.getSnapshot().preview.groups.find(({ ref }) => ref === 'n1').name, 'Saved from this window')
  assert.deepEqual(h.posts.map(({ path }) => path), [organizePaths.apply, organizePaths.draft])
  assert.equal(h.calls.commit, 0)
})

test('R3 Apply settlement ignores obsolete ACKs after draft advance or a different attempt', async (t) => {
  await t.test('a different applying attempt at the same revision owns the view', async (t) => {
    const h = await createApplySettlementFixture(t)
    const a = await h.post()
    await h.poll({ state: 'applying', attemptId: 'other-attempt', applyOutcome: 'applying',
      draftRevision: 6, applyRevision: a.input.applyRevision })
    const before = h.run.getSnapshot()
    assert.equal(before.run.attemptId, 'other-attempt')
    assert.equal(before.state, 'applying')
    assert.equal(before.applyRejected, false)
    a.resolve(refusedApply(a.input, 'organize-draft-conflict', 6, false))
    assert.equal(await a.finished, false)
    assert.equal(h.run.getSnapshot(), before)
    assert.equal(h.posts.length, 1)
  })

  for (const change of ['newer draft', 'different attempt', 'legacy ACK with missing draft revision',
    'ready Result already verified', 'success']) {
    await t.test(change, async (t) => {
      const h = await createApplySettlementFixture(t)
      const a = await h.post()
      const newerDraft = change === 'newer draft' || change === 'legacy ACK with missing draft revision'
      const rejected = rejectedStatus(a.input, newerDraft ? 6 : 2)
      const ready = { ...rejected, state: 'ready', settling: false }
      if (change === 'different attempt') {
        await h.poll({ ...rejected, applyOutcome: 'applying', settling: false, attemptId: 'attempt-b' })
      } else if (change === 'success') {
        await h.poll({ ...rejected, state: 'closed', settling: false, applyOutcome: 'success' }, deniedResult)
      } else if (newerDraft) {
        await h.poll(rejected)
        if (change === 'newer draft') await h.poll({ ...ready, draftRevision: 7 })
      } else {
        // Status skipped the settling phase and its ready Result already authorizes this view.
        await h.poll(ready)
        assert.equal(h.run.getSnapshot().canDeferPreview, true)
        assert.equal(h.run.getSnapshot().error?.key, 'organize.failed.body')
      }
      const before = h.run.getSnapshot()
      a.resolve(refusedApply(a.input, newerDraft ? 'organize-draft-conflict' : 'organize-stale',
        change === 'legacy ACK with missing draft revision' ? undefined : newerDraft ? 6 : 2))
      assert.equal(await a.finished, false)
      await settleRun()
      const after = h.run.getSnapshot()
      if (change === 'ready Result already verified') {
        assert.equal(after.error?.key, 'organize.apply.stale')
        assert.equal(after.state, 'ready')
        assert.equal(after.canDeferPreview, true)
        assert.equal(after.canEdit, before.canEdit)
        assert.equal(after.canApply, before.canApply)
        assert.ok(h.button('apply'))
      } else {
        assert.equal(after, before)
        assert.equal(after.error?.key ?? null,
          change === 'legacy ACK with missing draft revision' ? 'organize.failed.body' : null)
      }
      assert.equal(h.storage.getItem('dsh-session-grove.organize.commit.v1'), null)
      assert.equal(h.posts.length, 1)
    })
  }

  await t.test('a local B posts from a ready A marker before the late A ACK', async (t) => {
    const h = await createApplySettlementFixture(t)
    const a = await h.post()
    const history = { ...rejectedStatus(a.input), state: 'ready', settling: false }
    await h.poll(history)
    assert.equal(h.run.getSnapshot().canApply, true)
    const b = await h.post()
    assert.equal(b.input.applyRevision, a.input.applyRevision + 1)
    assert.notEqual(b.input.attemptId, a.input.attemptId)
    const marker = 'dsh-session-grove.organize.commit.v1'
    const bGuard = h.storage.getItem(marker)
    assert.equal(JSON.parse(bGuard).input.attemptId, b.input.attemptId)
    const before = h.run.getSnapshot()
    a.resolve(refusedApply(a.input, 'organize-stale', 2))
    assert.equal(await a.finished, false)
    assert.equal(h.run.getSnapshot(), before)
    assert.equal(h.storage.getItem(marker), bGuard)

    await h.poll({ state: 'applying', attemptId: b.input.attemptId,
      applyRevision: b.input.applyRevision, applyOutcome: 'applying' })
    assert.equal(h.run.getSnapshot().error, null)
    b.resolve(refusedApply(b.input, 'organize-stale', 2))
    assert.equal(await b.finished, false)
    assert.equal(h.run.getSnapshot().error?.key, 'organize.apply.stale')
    assert.equal(h.run.getSnapshot().canDeferPreview, false)
    assert.equal(h.storage.getItem(marker), null)
    await h.poll({ ...rejectedStatus(b.input), state: 'ready', settling: false })
    assert.equal(h.run.getSnapshot().canApply, true)
    assert.deepEqual(h.posts.map(({ input }) => input.attemptId), [a.input.attemptId, b.input.attemptId])
  })

  await t.test('a reopened view cannot be updated by the old view ACK', async (t) => {
    const h = await createApplySettlementFixture(t)
    const a = await h.post()
    await h.poll({ ...rejectedStatus(a.input), state: 'ready', settling: false })
    assert.equal(h.run.deferPreview(), true)
    await openAndRefresh(h)
    await waitForController(h, (frame) => frame.plan?.planId === 'plan-1')
    const before = h.run.getSnapshot()
    assert.equal(before.error, null)
    a.resolve(refusedApply(a.input, 'organize-stale', undefined))
    assert.equal(await a.finished, false)
    assert.equal(h.run.getSnapshot(), before)
    assert.equal(h.posts.length, 1)
  })

  await t.test('Status learns the plan before a matching ready Result arrives', async (t) => {
    const rejected = { state: 'applying', applyOutcome: 'rejected', settling: true, attemptId: 'observed-rejection', applyRevision: 1 }
    const h = await createApplySettlementFixture(t, { ...rejected, planId: undefined }, deniedResult)
    await waitForController(h, (frame) => frame.applyResultError?.code === 'forbidden')
    const held = Promise.withResolvers()
    t.after(() => held.resolve(deniedResult()))
    const ready = { ...rejected, state: 'ready', settling: false, planId: 'plan-1' }
    await h.poll(ready, () => held.promise)
    assert.equal(h.run.getSnapshot().run.planId, 'plan-1')
    assert.equal(h.run.getSnapshot().state, 'applying')
    assert.equal(h.run.getSnapshot().error?.key, 'organize.failed.body')
    assert.equal(h.run.getSnapshot().canDeferPreview, false)
    held.resolve(deniedResult())
    await settleRun()
    await h.poll(ready)
    assert.equal(h.run.getSnapshot().state, 'ready')
    assert.equal(h.run.getSnapshot().canDeferPreview, true)
    assert.equal(h.run.getSnapshot().applyResultError, null)
    assert.deepEqual(h.posts, [])
  })

  await t.test('initial recovered ready with historical rejection', async (t) => {
    const h = await createApplySettlementFixture(t, { applyOutcome: 'rejected', attemptId: 'historical', applyRevision: 1 })
    const snapshot = h.run.getSnapshot()
    assert.equal(snapshot.error, null)
    assert.equal(snapshot.canApply, true)
    assert.deepEqual(h.posts, [])
  })
})

test('R3 Apply settlement keeps Result reads independent across retry, polling and attempt changes', async (t) => {
  await t.test('a Result notice follows the observed draft revision through rereads', async (t) => {
    const rejected = { state: 'applying', settling: true, attemptId: 'live-a', applyOutcome: 'rejected',
      draftRevision: 6, applyRevision: 1 }
    const h = await createApplySettlementFixture(t, rejected, deniedResult)
    const denied = await waitForController(h, (frame) => frame.applyResultError?.code === 'forbidden')
    const reread = Promise.withResolvers()
    const advanced = Promise.withResolvers()
    t.after(() => {
      reread.resolve()
      advanced.resolve()
    })
    await h.poll(rejected, () => reread.promise.then(deniedResult))
    assert.deepEqual(h.run.getSnapshot().applyResultError, denied.applyResultError)
    reread.resolve()
    await settleRun()

    const frameStart = h.frames.length
    await h.poll({ ...rejected, draftRevision: 7 }, (respond) => {
      const captured = respond()
      return advanced.promise.then(() => captured)
    })
    const atNewDraft = h.frames.slice(frameStart).filter((frame) => frame.run?.draftRevision === 7)
    assert.ok(atNewDraft.length > 0)
    for (const frame of atNewDraft) {
      assert.equal(frame.applyResultError, null)
      assert.equal(frame.applyRejected, true)
      assert.equal(frame.canDeferPreview, false)
    }
    assert.equal(h.button('check-status'), null)

    advanced.resolve()
    const loaded = await waitForController(h, (frame) => frame.draftStatus?.draftRevision === 7)
    assert.equal(loaded.applyResultError, null)
    assert.deepEqual(h.posts, [])
  })

  await t.test('compatibility Result without a cached preview', async (t) => {
    const code = 'organize-client-refresh-required'
    const h = await createApplySettlementFixture(t, { state: 'applying', attemptId: 'live-a', applyOutcome: 'applying' },
      () => Response.json({ ok: false, code, message: 'Refresh client' }, { status: 409 }))
    const applying = await waitForController(h, (frame) => h.reads.result > 0 && frame.state === 'applying')
    assert.equal(applying.plan, null)
    assert.equal(applying.error, null)
    assert.deepEqual(applying.applyResultError, { code, key: 'organize.run.refreshRequired' })
    assert.ok(h.button('applying'))
    assert.equal(h.button('check-status'), null)
    assert.deepEqual(h.posts, [])
  })
  await t.test('an unresolved local attempt keeps its notice after a new host epoch', async (t) => {
    const h = await createApplySettlementFixture(t)
    const attempt = await h.post()
    attempt.resolve(Response.json({
      ok: false, code: 'organize-apply-unknown', message: 'Unknown Apply', applyOutcome: 'unknown',
      attemptId: attempt.input.attemptId, applyRevision: attempt.input.applyRevision,
    }, { status: 409 }))
    assert.equal(await attempt.finished, false)
    const code = 'organize-client-refresh-required'
    await h.poll({ hostEpoch: 'next-host' }, () => Response.json({ ok: false, code, message: 'Refresh client' }, { status: 409 }))
    const snapshot = h.run.getSnapshot()
    assert.equal(snapshot.applyUnknown, true)
    assert.equal(snapshot.error?.key, 'organize.apply.unknown')
    assert.deepEqual(snapshot.applyResultError, { code, key: 'organize.run.refreshRequired' })
    assert.equal(snapshot.canApply, false)
    assert.equal(snapshot.canRetryApply, false)
    assert.equal(h.posts.length, 1)
  })
  for (const code of ['forbidden', 'organize-client-refresh-required', 'not-json']) {
    await t.test(code, async (t) => {
      const h = await createApplySettlementFixture(t)
      const applies = { state: 'applying', attemptId: 'live-a', applyOutcome: 'applying' }
      const fails = code === 'not-json' ? () => new Response('<html>Missing</html>', { status: 404 })
        : () => Response.json({ ok: false, code, message: 'Result failed' }, { status: code === 'forbidden' ? 403 : 409 })
      const key = code === 'forbidden' ? 'organize.run.statusUnavailable' : 'organize.run.refreshRequired'
      await h.poll(applies, fails)
      const snapshot = h.run.getSnapshot()
      assert.equal(snapshot.state, 'applying')
      assert.equal(snapshot.error, null)
      assert.deepEqual(snapshot.applyResultError, { code, key })
      const deniedAt = { ...h.reads }
      await h.poll(applies, fails, undefined, { refresh: false })
      assert.deepEqual(h.reads, { status: deniedAt.status + 1, result: deniedAt.result })
      assert.deepEqual(h.run.getSnapshot().applyResultError, { code, key })
      const next = Promise.withResolvers()
      t.after(() => next.resolve(fails()))
      await h.poll(applies, () => next.promise)
      assert.deepEqual(h.run.getSnapshot().applyResultError, { code, key })
      next.resolve(fails())
      await settleRun()

      const unknown = { state: 'apply-unknown', attemptId: 'live-a', applyOutcome: 'unknown' }
      await h.poll(unknown, fails)
      assert.equal(h.run.getSnapshot().canCloseAndKeepRun, true, 'R2 Status can authorize read-only close')
      assert.equal(h.run.getSnapshot().applyUnknown, true)
      assert.deepEqual(h.run.getSnapshot().applyResultError, { code, key })

      const held = Promise.withResolvers()
      t.after(() => held.resolve(fails()))
      await h.poll({ ...applies, attemptId: 'live-b', applyRevision: 1 }, () => held.promise)
      assert.equal(h.run.getSnapshot().applyResultError, null)
      await h.poll({ ...applies, attemptId: 'live-b', applyRevision: 1 }, fails)
      held.resolve(fails())
      await waitForController(h, (frame) => frame.applyResultError?.code === code)
      await h.poll({ ...applies, attemptId: 'live-b', applyRevision: 1 })
      assert.equal(h.run.getSnapshot().applyResultError, null)
      assert.deepEqual(h.posts, [])
    })
  }
})

test('R3 Apply settlement renders another window applying after a failed editor claim and denied Result', async (t) => {
  const lock = createFakeLock({ acquire: () => false })
  const h = await createApplySettlementFixture(t, {}, null, { lock, claimEditor: false })
  const edit = h.button('edit')
  assert.equal(edit?.disabled, false)
  assert.equal(await edit.onClick(), false)
  assert.equal(h.run.getSnapshot().error?.code, 'organize-lock')
  assert.equal(h.view('error')?.children, 'organize.run.editorUnavailable')

  await h.poll({ state: 'applying', attemptId: 'other-window', applyOutcome: 'applying' }, deniedResult)
  const frame = h.run.getSnapshot()
  assert.deepEqual([frame.run.state, frame.state, frame.applyRejected], ['applying', 'applying', false])
  assert.deepEqual([frame.canEdit, frame.canApply, frame.canDeferPreview, frame.canDismiss], [false, false, false, false])
  assert.equal(h.view('applying', 'div')?.children.at(-1).props.children, 'organize.applying')
  assert.equal(h.button('applying')?.children, 'organize.applying')
  assert.equal(h.button('applying')?.disabled, true)
  assert.equal(h.view('status-error')?.children, 'organize.run.statusUnavailable')
  assert.equal(h.view('status-error')?.['data-error-code'], 'forbidden')
  assert.equal(h.view('stage-preview')?.['data-state'], 'done')
  assert.equal(h.view('stage-apply')?.['data-state'], 'active')
  assert.equal(h.view('stages')?.['data-failed'], 'false')
  assert.equal(h.view('failed'), null)
  assert.equal(h.view('error'), null)
  for (const id of ['apply', 'edit', 'later', 'request-close']) assert.equal(h.button(id), null, id)
  assert.deepEqual(h.posts, [])
  assert.equal(h.calls.commit, 0)
})

test('R3 Apply settlement shows a new editor claim error after a previous rejection settles', async (t) => {
  let allowAcquire = true
  const lock = createFakeLock({ acquire: () => allowAcquire })
  const h = await createApplySettlementFixture(t, {}, null, { lock })
  const { input, finished, resolve } = await h.post()
  const rejected = rejectedStatus(input)
  await h.poll(rejected, deniedResult)
  resolve(refusedApply(input, 'organize-stale', input.draftRevision))
  assert.equal(await finished, false)
  assert.equal(h.view('stage-apply')?.['data-state'], 'failed')
  assert.equal(h.view('failed')?.children, 'organize.apply.stale')
  assert.equal(h.view('status-error')?.['data-error-code'], 'forbidden')
  assert.equal(h.button('applying'), null)
  assert.equal(h.button('later'), null)

  await h.poll({ ...rejected, state: 'ready', settling: false })
  const settled = h.run.getSnapshot()
  assert.deepEqual([settled.state, settled.canEdit, settled.canApply, settled.canDeferPreview, settled.stopAction],
    ['ready', true, true, true, 'release'])
  assert.equal(h.view('error')?.children, 'organize.apply.stale')
  assert.equal(h.view('status-error'), null)

  assert.equal(lock.release(), true)
  allowAcquire = false
  const callsBeforeClaim = lock.calls.acquires
  assert.equal(await h.run.claimEditor(), false)
  assert.equal(lock.calls.acquires, callsBeforeClaim + 1)
  const denied = h.run.getSnapshot()
  assert.deepEqual([denied.state, denied.canEdit, denied.canApply, denied.canDeferPreview, denied.stopAction],
    ['ready', false, false, true, 'release'])
  assert.equal(h.view('error')?.children, 'organize.run.editorUnavailable')
  assert.equal(denied.error?.code, 'organize-lock')
  assert.equal(h.view('preview-editor')?.disabled, true)
  assert.equal(h.button('apply'), null)
  assert.equal(h.button('later')?.disabled, false)
  assert.ok(h.button('request-close'))

  allowAcquire = true
  assert.equal(await h.button('edit').onClick(), true)
  assert.equal(h.view('preview-editor')?.disabled, false)
  assert.equal(h.button('apply')?.disabled, false)
  assert.equal(h.button('later').onClick(), true)
  assert.equal(h.run.getSnapshot().open, false)
  assert.deepEqual(h.posts.map(({ path }) => path), [organizePaths.apply])
  assert.equal(h.calls.commit, 0)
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
