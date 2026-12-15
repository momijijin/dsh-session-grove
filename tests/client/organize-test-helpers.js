// tests/client/organize-test-helpers.js
//
// Shared fixtures, fake API/lock/harness factories and routed preview helpers
// for the split Smart Organize client test suites. Contains NO test() calls.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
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
import { makeRequest, makeTempStore, mountRoutes, organizePaths } from '../host/helpers.js'

export const NOW = new Date(2026, 10, 17, 12, 0, 0).getTime()

export const memoryStorage = () => {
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

export const baseDoc = () => ({
  version: 1,
  revision: 5,
  groups: [{ id: 'g-1', name: 'Existing', parentId: null, sessionIds: [], icon: 'hash', color: 'blue' }],
  ungrouped: [],
})

export const archivedDoc = () => ({
  version: 1,
  revision: 5,
  groups: [
    { id: 'g-1', name: 'Existing', parentId: null, sessionIds: [], icon: 'hash', color: 'blue' },
    { id: 'g-arch', name: 'Archived', parentId: null, sessionIds: [], icon: 'hash', color: 'blue', archived: true },
  ],
  ungrouped: [],
})

export const planItems = () => [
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

export const planGroups = () => [
  { ref: 'n1', name: 'New One', parentId: null },
  { ref: 'n2', name: 'New Two', parentId: null },
]

export const sessionRows = () => ({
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

export const okStatus = (overrides = {}) => ({
  ok: true,
  enabled: true,
  available: true,
  reason: null,
  model: { provider: 'deepseek', model: 'chat' },
  counts: { eligibleTotal: 4, candidates: 4, empty: 0, unverified: 0, running: 1, groups: 1 },
  ...overrides,
})

export const okEstimate = (overrides = {}) => ({
  ok: true,
  estimate: { calls: 1, inputTokens: 100, outputTokens: 50, totalTokens: 150, timeMs: 2000 },
  counts: { eligibleTotal: 4, candidates: 4, empty: 0, unverified: 0, groups: 1 },
  admission: { token: 'admission-secret', expiresAt: NOW + 900000, hostEpoch: 'host-fixture' },
  ...overrides,
})

export const okPlan = (overrides = {}) => ({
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

export const appliedDoc = () => ({
  version: 1,
  revision: 5,
  groups: [
    { id: 'g-1', name: 'Existing', parentId: null, sessionIds: ['s-med'], icon: 'hash', color: 'blue' },
    { id: 'g-new', name: 'New One', parentId: null, sessionIds: ['s-high'], icon: 'hash', color: 'blue' },
  ],
  ungrouped: [],
})

export const appliedEntries = () => [
  { sessionId: 's-high', groupId: 'g-new', title: 'High confidence' },
  { sessionId: 's-med', groupId: 'g-1', title: 'Medium confidence' },
]

export const settleRun = async () => {
  for (let index = 0; index < 24; index += 1) await Promise.resolve()
}

export const envelope = (run, status = 200) => ({ ok: true, status, protocol: ORGANIZE_PROTOCOL, run })

export const emptyEdits = () => ({ groups: null, items: [] })

export const digestDoc = (doc) => createHash('sha256').update(canonicalGroupDoc(doc)).digest('hex')

export const makeRunStatus = ({ profileId, runId, draftRevision = 0, applyRevision = 0 }, state, seq = 1, error = null) => ({
  profileId, runId, state, seq, hostEpoch: 'host-fixture', stage: error?.stage ?? (state === 'ready' ? 'preview' : 'summary'),
  updatedAt: NOW, progress: { total: 4, processed: 4, succeeded: 4, skipped: 0, retrying: 0, counts: okEstimate().counts },
  usage: { calls: 1, inputTokens: 100, outputTokens: 50, totalTokens: 150, completeness: 'reported' },
  error, expiresAt: null,
  ...(['ready', 'closed', 'applying', 'apply-unknown', 'preview-unsaved'].includes(state)
    ? { draftRevision: state === 'preview-unsaved' ? null : draftRevision, applyRevision } : {}),
})

export const createFakeApi = (overrides = {}, { readDocument, onApply }) => {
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

export const createFakeLock = (overrides = {}) => {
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

export const createPausedHeartbeatFixture = () => {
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

export const createHarness = (options = {}) => {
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
export const skipFirstUse = (harness) => {
  harness.storage.setItem('dsh-session-grove.organize.onboarded.v1', JSON.stringify({ default: true }))
}

export const openAndRefresh = async (harness) => {
  await harness.run.refreshStatus()
  assert.equal(harness.run.open(), true)
  await settleRun()
}

export const estimateForConfirmation = async (harness) => {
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

export const startQuick = async (harness) => {
  skipFirstUse(harness)
  await openAndRefresh(harness)
  if (!await estimateForConfirmation(harness)) return false
  const admitted = await harness.run.confirm()
  await settleRun()
  return admitted
}

export const confirmCurrentPrompt = (run) => {
  const promptToken = run.getSnapshot().cancelPromptToken
  assert.ok(promptToken)
  return run.confirmCancel(promptToken)
}

export const findItem = (snapshot, sessionId) => snapshot.preview.pending.find((item) => item.sessionId === sessionId) ??
  [...snapshot.preview.groups, ...snapshot.preview.existing].flatMap((section) => section.items).find((item) => item.sessionId === sessionId)

export const pickerCatalog = () => ({ ok: true, selection: { provider: 'first', model: 'basic' }, catalog: { groups: [
  { id: 'first', name: 'First', models: [{ id: 'basic', name: 'Basic' }] },
  { id: 'other', name: 'Other', models: [{ id: 'planner', name: 'Planner', reasoning: {
    defaultEffort: 'minimal', efforts: [{ id: 'minimal', name: 'Minimal' }, { id: 'max', name: 'Maximum' }],
  } }] },
] } })

export const renameEdits = (name) => ({
  groups: planGroups().map((group) => group.ref === 'n1' ? { ...group, name } : group),
  items: [],
})

export const retargetEdits = () => ({
  groups: null,
  items: [{ sessionId: 's-med', target: { kind: 'new', ref: 'n1' }, selected: true,
    skipped: false, wasSelected: false, allowed: false }],
})

export const holdApplyDigest = (t) => {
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

export const applyPosts = (h) => h.api.calls.filter(({ name }) => name === 'apply').map(({ payload }) => payload)

export const waitForController = async (h, predicate) => {
  const deadline = performance.now() + 5000
  while (!predicate(h.run.getSnapshot()) && performance.now() < deadline) await delay(5)
  const snapshot = h.run.getSnapshot()
  assert.ok(predicate(snapshot), JSON.stringify({
    state: snapshot.state, run: snapshot.run, connection: snapshot.connection, stopPending: snapshot.stopPending,
  }))
  return snapshot
}

export const createRoutedPreview = async (t, { initialDraftRevision = 2, initialEdits = emptyEdits() } = {}) => {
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

export const findTestProps = (node, testId, type) => {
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

export const findTestButton = (node, testId) => findTestProps(node, testId, 'button')

let organizeDialogModule

export const loadOrganizeDialog = () => {
  if (!organizeDialogModule) {
    register(new URL('../support/react-loader.mjs', import.meta.url))
    organizeDialogModule = import('../../src/client/organize-dialog.js')
  }
  return organizeDialogModule
}

export const stopPosts = (h) => h.api.calls.filter(({ name }) => name === 'stop').map(({ payload }) => payload)

export const receiptFor = (run, planId, attemptId) => ({
  profileId: run.profileId, runId: run.runId, planId, attemptId,
  draftRevision: run.draftRevision, baseRevision: 5, afterRevision: 6, baselineDigest: digestDoc(baseDoc()),
  applied: appliedEntries(), skipped: [],
})

export const createApplySettlementFixture = async (t, initialStatus = {}, initialResult = null, {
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

export const rejectedStatus = (input, draftRevision = input.draftRevision) => ({
  state: 'applying', settling: true, applyOutcome: 'rejected', attemptId: input.attemptId,
  applyRevision: input.applyRevision + 1, draftRevision,
})

export const refusedApply = (input, code, draftRevision, settling = true) => Response.json({
  ok: false, code, message: 'Apply rejected', ...Object.fromEntries(
    Object.entries({ attemptId: input.attemptId, applyRevision: input.applyRevision + 1,
      applyOutcome: 'rejected', draftRevision, settling }).filter(([, value]) => value !== undefined)),
}, { status: 409 })

export const deniedResult = () => Response.json({ ok: false, code: 'forbidden', message: 'Forbidden' }, { status: 403 })

export const renderedText = (node) => {
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(renderedText).join(' ')
  if (typeof node?.type === 'function') return renderedText(node.type(node.props))
  return node?.props ? renderedText(node.props.children) : ''
}

export const successfulApply = (input, overrides = {}) => Response.json({
  protocol: ORGANIZE_PROTOCOL, ok: true, runId: input.runId,
  receipt: {
    ...receiptFor(input, input.planId, input.attemptId),
    applied: [{ sessionId: 's-high', groupId: 'g-1', title: 'High confidence' }],
    skipped: [{ sessionId: 's-skipped', title: 'Skipped session', reason: 'titleChanged' }],
    ...overrides,
  },
})
