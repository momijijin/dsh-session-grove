import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { register } from 'node:module'
import { MAX_ORGANIZE_CONCURRENCY, ORGANIZE_DEFAULT_CONCURRENCY } from '../../src/core/organize-limits.js'
import { createApi, ORGANIZE_PROTOCOL } from '../../src/client/api.js'
import { CSS } from '../../src/client/css.js'
import { createOrganizeRun } from '../../src/client/organize-run.js'

register(new URL('../support/react-loader.mjs', import.meta.url))

const NOW = new Date(2026, 11, 14, 12, 0, 0).getTime()

const memoryStorage = () => {
  const map = new Map()
  return {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => { map.set(key, String(value)) },
    removeItem: (key) => { map.delete(key) },
  }
}

const makeRunHarness = () => {
  const storage = memoryStorage()
  storage.setItem('dsh-session-grove.organize.onboarded.v1.default', '1')
  const doc = { version: 1, revision: 5, groups: [], ungrouped: [] }
  const store = {
    getSnapshot: () => ({ doc, revision: 5, docState: 'ready', profileId: 'default', profileEpoch: 0, optimistic: false }),
    subscribe: () => () => {},
    dispatch: () => {},
  }
  const calls = []
  const api = {
    async organizeStatus() {
      return {
        ok: true,
        enabled: true,
        available: true,
        reason: null,
        model: { provider: 'prov', model: 'model' },
        counts: { eligibleTotal: 2, candidates: 2, empty: 0, unverified: 0, groups: 0, running: 0 },
      }
    },
    async organizeModels() {
      return {
        ok: true,
        catalog: {
          groups: [{ id: 'prov', name: 'Prov', models: [{ id: 'model', name: 'Model' }] }],
        },
        selection: { provider: 'prov', model: 'model' },
      }
    },
    async organizeCandidates(profileId) {
      return {
        ok: true,
        profileId,
        candidates: [
          { id: 's-1', title: 'First session', cwd: '/w/a' },
          { id: 's-2', title: 'Second session', cwd: '/w/b' },
        ],
      }
    },
    async organizeEstimate(payload) {
      calls.push({ name: 'estimate', payload })
      return {
        ok: true,
        protocol: ORGANIZE_PROTOCOL,
        estimate: { calls: 2, inputTokens: 200, outputTokens: 80, totalTokens: 280, timeMs: 3000 },
        counts: { eligibleTotal: 2, candidates: payload.selectedIds?.length ?? 2, empty: 0, unverified: 0, groups: 0 },
        admission: { token: `tok-${payload.runId}`, hostEpoch: 'ep-1', expiresAt: NOW + 60_000 },
      }
    },
    async organizeStart(payload) {
      calls.push({ name: 'start', payload })
      return { ok: true, status: 202 }
    },
    async organizeRunStatus() {
      return { ok: true, status: 200, protocol: ORGANIZE_PROTOCOL, run: null }
    },
    async organizeRunResult() {
      return { ok: false, code: 'organize-run-not-found', status: 404 }
    },
  }
  let lockReleases = 0
  const lock = {
    getSnapshot: () => ({ held: true, mine: true, other: false }),
    ownsEditor: () => true,
    acquire: async () => true,
    release: () => { lockReleases += 1 },
    setPhase: () => {},
    subscribe: () => () => {},
    dispose: () => {},
  }
  const run = createOrganizeRun({
    api,
    store,
    storage,
    lock,
    now: () => NOW,
    flush: async () => {},
    getSessions: () => ({ byId: { 's-1': { updatedAt: NOW - 1000, blank: false }, 's-2': { updatedAt: NOW - 2000, blank: false } } }),
    autoProbe: false,
  })
  return { run, store, calls, getLockReleases: () => lockReleases }
}

const flatten = (node, out = []) => {
  if (Array.isArray(node)) {
    for (const child of node) flatten(child, out)
  } else if (node && typeof node === 'object') {
    if (node.type) out.push(node)
    if (node.props && 'children' in node.props) flatten(node.props.children, out)
  }
  return out
}

const expand = (node) => {
  if (Array.isArray(node)) return node.map(expand)
  if (!node || typeof node !== 'object') return node
  if (typeof node.type === 'function') return expand(node.type(node.props))
  if (!node.type) return node
  return { ...node, props: { ...node.props, children: expand(node.props?.children) } }
}

test('organize-run defaults concurrency to 3, validates setConcurrency, forwards to estimate, preserves on adjust, resets on epoch', async (t) => {
  const { run, calls, getLockReleases } = makeRunHarness()
  t.after(() => run.dispose())

  await run.refreshStatus()
  assert.equal(run.open(), true)
  await new Promise((resolve) => setTimeout(resolve, 20))
  if (run.getSnapshot().firstUse) assert.equal(run.ackFirstUse(), true)
  await run.refreshCandidates()

  assert.equal(run.getSnapshot().candidatePicker.concurrency, ORGANIZE_DEFAULT_CONCURRENCY)
  assert.equal(run.getSnapshot().candidatePicker.concurrency, 3)

  // Reject invalid values without mutating state.
  for (const bad of [0, -1, MAX_ORGANIZE_CONCURRENCY + 1, 1.5, '5', null, undefined, NaN]) {
    assert.equal(run.setConcurrency(bad), false)
    assert.equal(run.getSnapshot().candidatePicker.concurrency, 3)
  }

  let notified = 0
  const unsub = run.subscribe(() => { notified += 1 })
  assert.equal(run.setConcurrency(5), true)
  unsub()
  assert.equal(run.getSnapshot().candidatePicker.concurrency, 5)
  assert.ok(notified >= 1)

  // Start flows concurrency into organizeEstimate payload.
  assert.equal(run.selectCandidates(true), true)
  assert.equal(await run.start(), true)
  assert.equal(run.getSnapshot().state, 'confirming')
  const estimateCall = calls.find((entry) => entry.name === 'estimate')
  assert.equal(estimateCall.payload.concurrency, 5)
  assert.deepEqual(estimateCall.payload.selectedIds, ['s-1', 's-2'])

  // Confirming state accepts setConcurrency, invalidates the old estimate, releases the lock, and returns to idle.
  const releasesBefore = getLockReleases()
  assert.equal(run.setConcurrency(7), true)
  assert.equal(run.getSnapshot().state, 'idle')
  assert.equal(run.getSnapshot().confirm, null)
  assert.equal(run.getSnapshot().candidatePicker.concurrency, 7)
  assert.equal(getLockReleases(), releasesBefore + 1)

  // Re-estimate with concurrency=7 and verify adjust() preserves it.
  assert.equal(await run.start(), true)
  assert.equal(run.getSnapshot().state, 'confirming')
  assert.equal(calls.filter((entry) => entry.name === 'estimate').at(-1).payload.concurrency, 7)
  assert.equal(run.adjust(), true)
  assert.equal(run.getSnapshot().state, 'idle')
  assert.equal(run.getSnapshot().candidatePicker.concurrency, 7)

  // applyEpoch() calls resetCandidates() and resets concurrency to 3.
  run.applyEpoch()
  assert.equal(run.getSnapshot().candidatePicker.concurrency, ORGANIZE_DEFAULT_CONCURRENCY)

  // Without candidatePicker capability on api, setConcurrency returns false.
  const minimal = createOrganizeRun({
    api: { organizeStatus: async () => ({ ok: true, enabled: true, available: true, reason: null, model: null, counts: null }) },
    store: {
      getSnapshot: () => ({ doc: { version: 1, revision: 1, groups: [], ungrouped: [] }, revision: 1, docState: 'ready', profileId: 'default', profileEpoch: 0, optimistic: false }),
      subscribe: () => () => {},
      dispatch: () => {},
    },
    autoProbe: false,
  })
  t.after(() => minimal.dispose())
  assert.equal(minimal.getSnapshot().candidatePicker, null)
  assert.equal(minimal.setConcurrency(4), false)
})

test('api.organizeEstimate forwards concurrency when provided and omits it when undefined', async () => {
  const bodies = []
  const api = createApi({
    baseURI: 'http://localhost/',
    fetchImpl: async (_url, init) => {
      bodies.push(JSON.parse(init.body))
      return {
        ok: true,
        status: 200,
        headers: { get: () => 'application/json' },
        json: async () => ({
          ok: true,
          protocol: ORGANIZE_PROTOCOL,
          admission: { token: 't1', hostEpoch: 'e1', expiresAt: NOW + 1000 },
          estimate: { calls: 1, inputTokens: 10, outputTokens: 5, totalTokens: 15, timeMs: 1000 },
          counts: { eligibleTotal: 1, candidates: 1, empty: 0, unverified: 0, groups: 0 },
        }),
      }
    },
  })
  const base = {
    profileId: 'default',
    mode: 'quick',
    logic: { preset: '', text: '' },
    runId: 'r1',
    modelSelection: { provider: 'prov', model: 'model' },
  }
  await api.organizeEstimate(base)
  await api.organizeEstimate({ ...base, runId: 'r2', concurrency: 4 })
  assert.equal(Object.hasOwn(bodies[0], 'concurrency'), false)
  assert.equal(bodies[1].concurrency, 4)
})

test('OrganizeDialog renders concurrency select (1..8) after batchSize, handles legacy missing field and locale copy', async () => {
  const { OrganizeDialog } = await import('../../src/client/organize-dialog.js')
  const zh = JSON.parse(readFileSync(resolve(import.meta.dirname, '..', '..', 'locale', 'zh.json'), 'utf8'))
  const en = JSON.parse(readFileSync(resolve(import.meta.dirname, '..', '..', 'locale', 'en.json'), 'utf8'))
  assert.equal(zh['organize.candidates.concurrency'], '同时进行的模型请求数')
  assert.equal(en['organize.candidates.concurrency'], 'Concurrent model requests')

  const picked = []
  const makeSnapshot = (pickerExtra) => ({
    state: 'idle',
    open: true,
    firstUse: false,
    editable: true,
    mode: 'deep',
    logic: { preset: '', text: '' },
    entry: { disabled: false, key: null, params: null },
    model: { provider: 'prov', model: 'model' },
    modelSelection: { provider: 'prov', model: 'model' },
    modelPicker: { state: 'ready', groups: [{ id: 'prov', name: 'Prov', models: [{ id: 'model', name: 'Model' }] }] },
    candidatePicker: {
      state: 'ready',
      items: [{ id: 's-1', title: 'S1', cwd: '/w' }],
      query: '',
      visibleItems: [{ id: 's-1', title: 'S1', cwd: '/w' }],
      matchCount: 1,
      selectedCount: 1,
      selectedIds: ['s-1'],
      missing: false,
      batchSize: 16,
      ...pickerExtra,
    },
    counts: null,
    estimate: null,
    usage: null,
    overLimit: false,
    confirm: null,
    plan: null,
    preview: { groups: [], existing: [], pending: [], skipped: [], warnings: [], empty: false, logicUsed: '', limitHint: false },
    applied: [],
    skipped: [],
    error: null,
    undo: { available: false, reason: null },
    cancelPrompt: false,
    cancelPromptToken: null,
    canCloseAndKeepRun: false,
    canApply: false,
    canStart: true,
    canDismiss: true,
    selectedCount: 0,
  })

  const renderWith = (snapshot, dict) => {
    const controller = {
      subscribe: () => () => {},
      getSnapshot: () => snapshot,
      setConcurrency: (value) => { picked.push(value); return true },
    }
    return expand(OrganizeDialog({
      controller,
      t: (key) => dict[key] ?? key,
    }))
  }

  // Explicit concurrency=6
  const tree = renderWith(makeSnapshot({ concurrency: 6 }), zh)
  const nodes = flatten(tree)
  const batchIdx = nodes.findIndex((node) => node.props?.['data-testid'] === 'session-groups-organize-batch-size')
  const concIdx = nodes.findIndex((node) => node.props?.['data-testid'] === 'session-groups-organize-concurrency')
  assert.ok(batchIdx >= 0, 'batchSize select should render')
  assert.ok(concIdx > batchIdx, 'concurrency select should render immediately after batchSize')
  const concSelect = nodes[concIdx]
  assert.equal(concSelect.props.value, '6')
  const options = flatten(concSelect.props.children).filter((node) => node.type === 'option')
  assert.deepEqual(options.map((opt) => opt.props.value), ['1', '2', '3', '4', '5', '6', '7', '8'])
  const labelNode = nodes.find((node) => node.type === 'span' && node.props?.class === 'dsg-organize-label' &&
    node.props?.children === '同时进行的模型请求数')
  assert.ok(labelNode, 'should render zh label for concurrency')

  concSelect.props.onChange({ target: { value: '4' } })
  assert.deepEqual(picked, [4])

  // Legacy fixture omitting candidatePicker.concurrency falls back to 3.
  const legacyTree = renderWith(makeSnapshot({}), en)
  const legacySelect = flatten(legacyTree).find((node) => node.props?.['data-testid'] === 'session-groups-organize-concurrency')
  assert.equal(legacySelect.props.value, String(ORGANIZE_DEFAULT_CONCURRENCY))

  // CSS wrap & flexible first-child contract.
  assert.match(CSS, /\.dsg-organize-model-settings\s*\{[^}]*flex-wrap:\s*wrap;/)
  assert.match(CSS, /\.dsg-organize-model-settings\s*>\s*:first-child:not\(:only-child\)\s*\{[^}]*flex:\s*1 1 220px;/)
})
