import assert from 'node:assert/strict'
import test from 'node:test'
import { register, registerHooks } from 'node:module'
import { createApi, ORGANIZE_PROTOCOL } from '../../src/client/api.js'
import { CSS } from '../../src/client/css.js'
import { restoreDraft } from '../../src/client/organize-draft.js'
import { createOrganizeRun } from '../../src/client/organize-run.js'
import { UNGROUPED_NODE_KEY } from '../../src/core/organize-tree.js'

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

const byTestId = (tree, id) => flatten(tree).find((node) => node.props?.['data-testid'] === id)
const allByTestId = (tree, id) => flatten(tree).filter((node) => node.props?.['data-testid'] === id)
const textOf = (node) => {
  if (node == null || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (typeof node === 'object') return textOf(node.props?.children)
  return ''
}

const makeWorkbenchHarness = ({
  previewItems,
  previewGroups,
  docGroups,
} = {}) => {
  const storage = memoryStorage()
  storage.setItem('dsh-session-grove.organize.onboarded.v1.default', '1')
  const groups = docGroups ?? [
    { id: 'g-work', name: 'Work', parentId: null, sessionIds: [] },
    { id: 'g-fe', name: 'Frontend', parentId: 'g-work', sessionIds: ['s-fe1'] },
    { id: 'g-be', name: 'Backend', parentId: 'g-work', sessionIds: ['s-be1', 's-be2'] },
  ]
  const doc = { version: 1, revision: 5, groups, ungrouped: ['s-u1', 's-u2'] }
  const store = {
    getSnapshot: () => ({ doc, revision: 5, docState: 'ready', profileId: 'default', profileEpoch: 0, optimistic: false }),
    subscribe: () => () => {},
    dispatch: () => {},
  }
  const calls = []
  let activeRun = null
  let previewPayload = null
  const lockState = { held: true, mine: true, other: false, releases: 0 }
  const lock = {
    getSnapshot: () => ({ held: lockState.held, mine: lockState.mine, other: lockState.other }),
    ownsEditor: () => lockState.mine,
    acquire: async () => { lockState.held = true; lockState.mine = true; return true },
    release: () => { lockState.releases += 1; lockState.held = false; lockState.mine = false },
    setPhase: () => {},
    subscribe: () => () => {},
    dispose: () => {},
  }
  const api = {
    async organizeStatus() {
      return {
        ok: true,
        enabled: true,
        available: true,
        reason: null,
        model: { provider: 'prov', model: 'model' },
        counts: { eligibleTotal: 5, candidates: 5, empty: 0, unverified: 0, groups: 3, running: 0 },
      }
    },
    async organizeModels() {
      return {
        ok: true,
        catalog: {
          groups: [{
            id: 'prov',
            name: 'Prov',
            models: [
              { id: 'model', name: 'Model', reasoning: { defaultEffort: 'low', efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }] } },
              { id: 'alt', name: 'Alt' },
            ],
          }],
        },
        selection: { provider: 'prov', model: 'model', reasoningEffort: 'low' },
      }
    },
    async organizeCandidates(profileId, options) {
      calls.push({ name: 'candidates', profileId, options })
      return {
        ok: true,
        profileId,
        candidates: [
          { id: 's-u1', title: 'Ungrouped Alpha', cwd: '/w/u1', groupId: null },
          { id: 's-u2', title: 'Ungrouped Beta', cwd: '/w/u2', groupId: null },
          { id: 's-fe1', title: 'UI Button', cwd: '/w/fe', groupId: 'g-fe' },
          { id: 's-be1', title: 'Auth API', cwd: '/w/be', groupId: 'g-be' },
          { id: 's-be2', title: 'Queue Worker', cwd: '/w/be', groupId: 'g-be' },
        ],
        groups: [
          { id: 'g-work', name: 'Work', parentId: null },
          { id: 'g-fe', name: 'Frontend', parentId: 'g-work' },
          { id: 'g-be', name: 'Backend', parentId: 'g-work' },
        ],
      }
    },
    async organizeEstimate(payload) {
      calls.push({ name: 'estimate', payload })
      return {
        ok: true,
        protocol: ORGANIZE_PROTOCOL,
        estimate: { calls: 1, inputTokens: 300, outputTokens: 120, totalTokens: 420, timeMs: 4000 },
        counts: { eligibleTotal: 5, candidates: payload.selectedIds?.length ?? 5, empty: 0, unverified: 0, groups: 3 },
        admission: { token: `tok-${payload.runId}`, hostEpoch: 'ep-1', expiresAt: NOW + 60_000 },
      }
    },
    async organizeStart(payload) {
      calls.push({ name: 'start', payload })
      const baseItems = previewItems ?? [
        { sessionId: 's-u1', title: 'Ungrouped Alpha', updatedAt: NOW - 1000, current: false, running: false, confidence: 'high', selected: true, pending: false, target: { kind: 'new', ref: 'n1' }, warnings: [] },
        { sessionId: 's-fe1', title: 'UI Button', updatedAt: NOW - 2000, current: false, running: false, confidence: 'high', selected: true, pending: false, target: { kind: 'existing', id: 'g-be' }, sourceGroupId: 'g-fe', warnings: [] },
        { sessionId: 's-be1', title: 'Auth API', updatedAt: NOW - 3000, current: false, running: false, confidence: 'high', selected: false, pending: false, target: { kind: 'existing', id: 'g-be' }, sourceGroupId: 'g-be', warnings: [] },
        { sessionId: 's-be2', title: 'Queue Worker', updatedAt: NOW - 4000, current: false, running: false, confidence: 'medium', selected: false, pending: false, target: { kind: 'existing', id: 'g-be' }, sourceGroupId: 'g-be', warnings: [] },
      ]
      const baseGroups = previewGroups ?? [{ ref: 'n1', name: 'Docs', parentId: 'g-work' }]
      activeRun = {
        profileId: payload.profileId,
        runId: payload.runId,
        hostEpoch: 'ep-1',
        planId: 'plan-1',
        seq: 2,
        state: 'ready',
        stage: 'preview',
        updatedAt: NOW,
        expiresAt: null,
        draftRevision: 0,
        applyRevision: 0,
        progress: { total: 4, processed: 4, succeeded: 4, skipped: 0, retrying: 0, counts: { candidates: 4 } },
        usage: { calls: 1, inputTokens: 300, outputTokens: 120, totalTokens: 420, completeness: 'reported' },
        error: null,
      }
      previewPayload = {
        ok: true,
        status: 200,
        protocol: ORGANIZE_PROTOCOL,
        runId: payload.runId,
        run: activeRun,
        planId: 'plan-1',
        snapshot: { profileId: payload.profileId, docRevision: 5, capturedAt: NOW, mode: 'quick', logic: { preset: '', custom: false } },
        items: baseItems,
        groups: baseGroups,
        estimate: { calls: 1, inputTokens: 300, outputTokens: 120, totalTokens: 420, timeMs: 4000 },
        usage: activeRun.usage,
        warnings: [],
        draftRevision: 0,
        applyRevision: 0,
        edits: { groups: null, items: [] },
        editable: true,
      }
      return {
        ok: true,
        status: 202,
        protocol: ORGANIZE_PROTOCOL,
        run: {
          profileId: payload.profileId,
          runId: payload.runId,
          hostEpoch: 'ep-1',
          seq: 1,
          state: 'running',
          stage: 'quick',
          updatedAt: NOW,
          expiresAt: null,
          progress: { total: 4, processed: 0, succeeded: 0, skipped: 0, retrying: 0, counts: { candidates: 4 } },
          usage: null,
          error: null,
        },
      }
    },
    async organizeRunStatus() {
      return { ok: true, status: 200, protocol: ORGANIZE_PROTOCOL, run: activeRun }
    },
    async organizeRunResult() {
      if (!previewPayload) return { ok: false, code: 'organize-run-not-found', status: 404 }
      return previewPayload
    },
    async organizeDraft({ draftRevision, edits }) {
      calls.push({ name: 'draft', draftRevision, edits })
      return { ok: true, status: 200, draftRevision: draftRevision + 1, edits }
    },
    async organizeStop({ action }) {
      calls.push({ name: 'stop', action })
      const closed = { ...activeRun, seq: activeRun.seq + 1, state: 'closed', error: null }
      activeRun = closed
      return { ok: true, status: 200, protocol: ORGANIZE_PROTOCOL, run: closed }
    },
  }
  const run = createOrganizeRun({
    api,
    store,
    storage,
    lock,
    now: () => NOW,
    flush: async () => {},
    getSessions: () => ({
      byId: {
        's-u1': { updatedAt: NOW - 1000, blank: false },
        's-u2': { updatedAt: NOW - 1000, blank: false },
        's-fe1': { updatedAt: NOW - 2000, blank: false },
        's-be1': { updatedAt: NOW - 3000, blank: false },
        's-be2': { updatedAt: NOW - 4000, blank: false },
      },
    }),
    autoProbe: false,
  })
  return { run, store, calls, lockState, setActiveRun: (r) => { activeRun = r } }
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 25))

test('api.organizeCandidates, organizeEstimate and validPreviewItem support includeGrouped, groups and sourceGroupId', async () => {
  const requests = []
  const api = createApi({
    baseURI: 'http://localhost/',
    fetchImpl: async (url, init) => {
      requests.push({ url, body: init?.body ? JSON.parse(init.body) : null })
      const parsed = new URL(url)
      if (parsed.pathname.endsWith('/organize/status')) {
        if (parsed.searchParams.get('includeGrouped') === '1') {
          return {
            ok: true,
            status: 200,
            headers: { get: () => 'application/json' },
            json: async () => ({
              ok: true,
              profileId: 'default',
              candidates: [{ id: 's-1', title: 'A', cwd: '/w', groupId: 'g-1' }],
              groups: [{ id: 'g-1', name: 'Work', parentId: null }],
            }),
          }
        }
        return {
          ok: true,
          status: 200,
          headers: { get: () => 'application/json' },
          json: async () => ({
            ok: true,
            profileId: 'default',
            candidates: [{ id: 's-0', title: 'U', cwd: null }],
          }),
        }
      }
      if (parsed.pathname.endsWith('/organize/estimate')) {
        return {
          ok: true,
          status: 200,
          headers: { get: () => 'application/json' },
          json: async () => ({
            ok: true,
            protocol: ORGANIZE_PROTOCOL,
            admission: { token: 't1', hostEpoch: 'e1', expiresAt: NOW + 1000 },
            estimate: { calls: 1, inputTokens: 10, outputTokens: 5, totalTokens: 15, timeMs: 1000 },
            counts: { eligibleTotal: 1, candidates: 1, empty: 0, unverified: 0, groups: 1 },
          }),
        }
      }
      return {
        ok: true,
        status: 200,
        headers: { get: () => 'application/json' },
        json: async () => ({
          ok: true,
          protocol: ORGANIZE_PROTOCOL,
          runId: 'r1',
          planId: 'p1',
          run: {
            profileId: 'default', runId: 'r1', hostEpoch: 'e1', planId: 'p1', seq: 1,
            state: 'ready', stage: 'preview', updatedAt: NOW, expiresAt: null,
            draftRevision: 0, applyRevision: 0,
            progress: { total: 1, processed: 1, succeeded: 1, skipped: 0, retrying: 0, counts: {} },
            usage: null, error: null,
          },
          snapshot: { profileId: 'default', docRevision: 1, capturedAt: NOW, mode: 'quick', logic: { preset: '', custom: false } },
          items: [{
            sessionId: 's-1', title: 'A', updatedAt: NOW, current: false, running: false,
            confidence: 'high', selected: false, pending: false, target: { kind: 'existing', id: 'g-1' },
            sourceGroupId: 'g-1', warnings: [],
          }],
          groups: [],
          estimate: { calls: 1, inputTokens: 10, outputTokens: 5, totalTokens: 15, timeMs: 1000 },
          usage: null,
          warnings: [],
          draftRevision: 0,
          applyRevision: 0,
          edits: { groups: null, items: [] },
          editable: true,
        }),
      }
    },
  })

  const plain = await api.organizeCandidates('default')
  assert.equal(plain.ok, true)
  assert.equal(requests[0].url.includes('includeGrouped'), false)

  const grouped = await api.organizeCandidates('default', { includeGrouped: true })
  assert.equal(grouped.ok, true)
  assert.equal(requests[1].url.includes('includeGrouped=1'), true)
  assert.equal(grouped.groups.length, 1)
  assert.equal(grouped.candidates[0].groupId, 'g-1')

  await api.organizeEstimate({
    profileId: 'default', mode: 'quick', logic: { preset: '', text: '' }, runId: 'r1',
    modelSelection: { provider: 'p', model: 'm' },
  })
  await api.organizeEstimate({
    profileId: 'default', mode: 'quick', logic: { preset: '', text: '' }, runId: 'r2',
    modelSelection: { provider: 'p', model: 'm' }, includeGrouped: true,
  })
  assert.equal(Object.hasOwn(requests[2].body, 'includeGrouped'), false)
  assert.equal(requests[3].body.includeGrouped, true)

  const result = await api.organizeRunResult({ profileId: 'default', runId: 'r1' })
  assert.equal(result.ok, true)
  assert.equal(result.items[0].sourceGroupId, 'g-1')
})

test('restoreDraft keeps unchanged items non-selectable and non-pending while preserving legacy drafts', () => {
  const original = {
    groups: [{ ref: 'n1', name: 'New', parentId: null }],
    items: [
      {
        sessionId: 's-keep', title: 'Stay', confidence: 'high', selected: false, pending: false,
        skipped: false, wasSelected: false, allowed: false, blocked: false, changed: false,
        selectable: false, target: { kind: 'existing', id: 'g-1' }, sourceGroupId: 'g-1',
      },
      {
        sessionId: 's-legacy', title: 'Legacy', confidence: 'low', selected: false, pending: true,
        skipped: false, wasSelected: false, allowed: false, blocked: false, changed: false,
        selectable: true, target: { kind: 'new', ref: 'n1' },
      },
    ],
  }
  const restored = restoreDraft(original, {
    groups: null,
    items: [
      { sessionId: 's-keep', target: { kind: 'existing', id: 'g-1' }, selected: false, skipped: false, wasSelected: false, allowed: false },
      { sessionId: 's-legacy', target: { kind: 'new', ref: 'n1' }, selected: true, skipped: false, wasSelected: false, allowed: false },
    ],
  })
  assert.equal(restored.items[0].selectable, false)
  assert.equal(restored.items[0].selected, false)
  assert.equal(restored.items[0].pending, false, 'unchanged item must never be coerced into pending=true')
  assert.equal(restored.items[1].selectable, true)
  assert.equal(restored.items[1].selected, true)
  assert.equal(restored.items[1].pending, false)
})

test('controller cascading tree, unified group-name search, includeGrouped flag and inline confirm auto-invalidation', async (t) => {
  const { run, calls, lockState } = makeWorkbenchHarness()
  t.after(() => run.dispose())

  await run.refreshStatus()
  assert.equal(run.open(), true)
  await settle()
  if (run.getSnapshot().firstUse) assert.equal(run.ackFirstUse(), true)

  const candCall = calls.find((c) => c.name === 'candidates')
  assert.deepEqual(candCall.options, { includeGrouped: true })
  let snap = run.getSnapshot()
  assert.equal(snap.candidatePicker.selectedCount, 0)
  assert.equal(snap.candidatePicker.groups.length, 3)
  assert.equal(snap.candidatePicker.ungroupedCount, 2)
  assert.equal(snap.candidatePicker.ungroupedSelectedCount, 0)
  assert.equal(snap.candidatePicker.groupedSelectedCount, 0)

  // Cascading select on parent group g-work selects all 3 descendants
  assert.equal(run.toggleCandidateGroup('g-work'), true)
  snap = run.getSnapshot()
  assert.deepEqual(snap.candidatePicker.selectedIds.sort(), ['s-be1', 's-be2', 's-fe1'])
  assert.equal(snap.candidatePicker.groupedSelectedCount, 3)
  assert.equal(snap.candidatePicker.ungroupedSelectedCount, 0)

  // Uncheck single leaf s-fe1 -> partial, then toggle g-work again -> all 3 selected
  assert.equal(run.toggleCandidate('s-fe1', false), true)
  assert.deepEqual(run.getSnapshot().candidatePicker.selectedIds.sort(), ['s-be1', 's-be2'])
  assert.equal(run.toggleCandidateGroup('g-work'), true)
  assert.deepEqual(run.getSnapshot().candidatePicker.selectedIds.sort(), ['s-be1', 's-be2', 's-fe1'])

  // Unified search by group name "Backend" -> visibleItems, matchCount & selectCandidates(true) agree
  assert.equal(run.selectCandidates(false), true)
  assert.equal(run.setCandidateQuery('Backend'), true)
  snap = run.getSnapshot()
  assert.equal(snap.candidatePicker.matchCount, 2)
  assert.deepEqual(snap.candidatePicker.visibleItems.map((i) => i.id).sort(), ['s-be1', 's-be2'])
  assert.equal(run.selectCandidates(true), true)
  assert.deepEqual(run.getSnapshot().candidatePicker.selectedIds.sort(), ['s-be1', 's-be2'])

  // Clear search, select only ungrouped -> estimate omits includeGrouped
  assert.equal(run.setCandidateQuery(''), true)
  assert.equal(run.selectUngrouped(), true)
  assert.deepEqual(run.getSnapshot().candidatePicker.selectedIds.sort(), ['s-u1', 's-u2'])
  assert.equal(await run.start(), true)
  assert.equal(run.getSnapshot().state, 'confirming')
  const firstEst = calls.filter((c) => c.name === 'estimate').at(-1)
  assert.equal(Object.hasOwn(firstEst.payload, 'includeGrouped'), false)

  // Query filter during confirming does NOT invalidate confirm or release lock
  const releasesAtConfirm = lockState.releases
  assert.equal(run.setCandidateQuery('UI'), true)
  assert.equal(run.getSnapshot().state, 'confirming')
  assert.equal(lockState.releases, releasesAtConfirm)

  // No-op setter during confirming does NOT invalidate
  assert.equal(run.setMode('quick'), true)
  assert.equal(run.getSnapshot().state, 'confirming')
  assert.equal(lockState.releases, releasesAtConfirm)

  // Foreign lock blocks setup changes during confirming
  lockState.other = true
  assert.equal(run.setMode('deep'), false)
  assert.equal(run.getSnapshot().state, 'confirming')
  lockState.other = false

  // Toggling grouped candidate during confirming invalidates, releases lock, returns to idle, and blocks stale confirm
  assert.equal(run.setCandidateQuery(''), true)
  assert.equal(run.toggleCandidateGroup('g-fe'), true)
  assert.equal(run.getSnapshot().state, 'idle')
  assert.equal(run.getSnapshot().confirm, null)
  assert.equal(lockState.releases, releasesAtConfirm + 1)
  assert.equal(await run.confirm(), false)

  // Re-estimate with grouped selection -> sends includeGrouped: true and records runConcurrency
  assert.equal(run.setConcurrency(4), true)
  assert.equal(await run.start(), true)
  const secondEst = calls.filter((c) => c.name === 'estimate').at(-1)
  assert.equal(secondEst.payload.includeGrouped, true)
  assert.equal(secondEst.payload.concurrency, 4)
  assert.equal(run.getSnapshot().runConcurrency, 4)
})

test('controller enforces all four isUnchangedItem guards, preview.summary and reconfigure flow', async (t) => {
  const { run } = makeWorkbenchHarness()
  t.after(() => run.dispose())

  await run.refreshStatus()
  assert.equal(run.open(), true)
  await settle()
  if (run.getSnapshot().firstUse) assert.equal(run.ackFirstUse(), true)
  assert.equal(run.selectCandidates(true), true)
  assert.equal(run.setLogic({ preset: 'topic', text: 'Keep setup' }), true)
  assert.equal(await run.start(), true)
  assert.equal(await run.confirm(), true)
  await settle()

  let snap = run.getSnapshot()
  assert.equal(snap.state, 'ready')
  assert.equal(snap.canReconfigure, true)

  // Guard 4: s-be1 and s-be2 target their own sourceGroupId g-be while s-fe1 moves INTO g-be.
  // s-be1 and s-be2 MUST appear ONLY in preview.unchanged, NEVER duplicated in preview.existing[g-be] or preview.pending.
  assert.deepEqual(snap.preview.existing.map((g) => g.id), ['g-be'])
  assert.deepEqual(snap.preview.existing[0].items.map((i) => i.sessionId), ['s-fe1'])
  assert.deepEqual(snap.preview.unchanged.map((i) => i.sessionId).sort(), ['s-be1', 's-be2'])
  assert.deepEqual(snap.preview.pending, [])
  assert.deepEqual(snap.preview.summary, {
    newGroups: 1,
    moveCount: 2,
    fromUngrouped: 1,
    fromGrouped: 1,
    unchangedCount: 2,
    pendingCount: 0,
    skippedCount: 0,
  })
  assert.equal(snap.preview.existing[0].items[0].sourceGroupId, 'g-fe')

  // Guard 2a: moving an unchanged normal item (s-be1) to g-fe selects it and moves it to active existing
  assert.equal(run.setTarget('s-be1', { kind: 'existing', id: 'g-fe' }), true)
  snap = run.getSnapshot()
  assert.deepEqual(snap.preview.unchanged.map((i) => i.sessionId), ['s-be2'])
  assert.ok(snap.preview.existing.some((g) => g.id === 'g-fe' && g.items.some((i) => i.sessionId === 's-be1' && i.selected)))

  // Guard 2b: moving s-be1 back to its own sourceGroupId g-be resets selected/pending/selectable
  assert.equal(run.setTarget('s-be1', { kind: 'existing', id: 'g-be' }), true)
  snap = run.getSnapshot()
  const restoredUnchanged = snap.preview.unchanged.find((i) => i.sessionId === 's-be1')
  assert.equal(restoredUnchanged.selected, false)
  assert.equal(restoredUnchanged.pending, false)
  assert.equal(restoredUnchanged.selectable, false)

  // Guard 3: skipping and restoring an unchanged item keeps pending=false, selected=false
  assert.equal(run.skipItem('s-be1'), true)
  assert.equal(run.getSnapshot().preview.skipped.some((i) => i.sessionId === 's-be1'), true)
  assert.equal(run.skipItem('s-be1'), true)
  const unskipped = run.getSnapshot().preview.unchanged.find((i) => i.sessionId === 's-be1')
  assert.equal(unskipped.selected, false)
  assert.equal(unskipped.pending, false)

  // Guard 2c: mergeGroup into a session's own sourceGroupId clears selected/pending
  assert.equal(run.setTarget('s-be1', { kind: 'new', ref: 'n1' }), true)
  assert.equal(run.mergeGroup('n1', { kind: 'existing', id: 'g-be' }), true)
  const mergedBack = run.getSnapshot().preview.unchanged.find((i) => i.sessionId === 's-be1')
  assert.equal(mergedBack.selected, false)
  assert.equal(mergedBack.pending, false)
  assert.equal(mergedBack.selectable, false)

  // Reconfigure uses release flow and preserves previous setup (logic & selectedIds)
  assert.equal(run.reconfigure(), true)
  snap = run.getSnapshot()
  assert.equal(snap.cancelPrompt, 'release')
  assert.equal(await run.confirmCancel(snap.cancelPromptToken), true)
  snap = run.getSnapshot()
  assert.equal(snap.state, 'idle')
  assert.deepEqual(snap.logic, { preset: 'topic', text: 'Keep setup' })
  assert.equal(snap.candidatePicker.selectedCount, 5)
})

test('restoreDraft respects changed lock when reassigning an unchanged item away from its sourceGroupId', () => {
  const original = {
    groups: [],
    items: [
      {
        sessionId: 's-changed', title: 'Changed', confidence: 'medium', selected: false, pending: false,
        skipped: false, wasSelected: false, allowed: false, blocked: false, changed: true,
        selectable: false, target: { kind: 'existing', id: 'g-be' }, sourceGroupId: 'g-be',
      },
    ],
  }
  // Moved to g-fe while still unallowed -> stays non-selectable, selected=false, pending=true
  const movedLocked = restoreDraft(original, {
    groups: null,
    items: [{ sessionId: 's-changed', target: { kind: 'existing', id: 'g-fe' }, selected: false, skipped: false, wasSelected: false, allowed: false }],
  })
  assert.equal(movedLocked.items[0].selectable, false)
  assert.equal(movedLocked.items[0].selected, false)
  assert.equal(movedLocked.items[0].pending, true)

  // Allowed while still unchanged -> still non-selectable, selected=false, pending=false
  const allowedUnchanged = restoreDraft(original, {
    groups: null,
    items: [{ sessionId: 's-changed', target: { kind: 'existing', id: 'g-be' }, selected: false, skipped: false, wasSelected: false, allowed: true }],
  })
  assert.equal(allowedUnchanged.items[0].selectable, false)
  assert.equal(allowedUnchanged.items[0].selected, false)
  assert.equal(allowedUnchanged.items[0].pending, false)
})

test('OrganizeDialog renders cascading tree, inline confirm, determinate progress, explicit stop, preview filters, unchanged section, reconfigure and done StageBar', async () => {
  const { OrganizeDialog } = await import('../../src/client/organize-dialog.js')
  const { OrganizePreview } = await import('../../src/client/organize-preview.js')
  const t = (key, params) => params ? `T:${key}:${JSON.stringify(params)}` : `T:${key}`
  const calls = []
  const makeController = (snapshot) => ({
    subscribe: () => () => {},
    getSnapshot: () => snapshot,
    selectUngrouped: () => calls.push('selectUngrouped'),
    toggleCandidateGroup: (key) => calls.push(['toggleGroup', key]),
    requestDismiss: () => calls.push('requestDismiss'),
    reconfigure: () => calls.push('reconfigure'),
  })

  const baseSnapshot = {
    state: 'idle',
    open: true,
    firstUse: false,
    editable: true,
    mode: 'quick',
    logic: { preset: '', text: '' },
    entry: { disabled: false, key: null, params: null },
    model: { provider: 'prov', model: 'model' },
    modelSelection: { provider: 'prov', model: 'model' },
    modelPicker: { state: 'ready', groups: [{ id: 'prov', name: 'Prov', models: [{ id: 'model', name: 'Model' }] }] },
    candidatePicker: {
      state: 'ready',
      items: [
        { id: 's-u1', title: 'Loose', cwd: '/u', groupId: null },
        { id: 's-g1', title: 'Task 1', cwd: '/g', groupId: 'g-1' },
        { id: 's-g2', title: 'Task 2', cwd: '/g', groupId: 'g-1' },
      ],
      groups: [{ id: 'g-1', name: 'Project', parentId: null }],
      query: '',
      visibleItems: [
        { id: 's-u1', title: 'Loose', cwd: '/u', groupId: null },
        { id: 's-g1', title: 'Task 1', cwd: '/g', groupId: 'g-1' },
        { id: 's-g2', title: 'Task 2', cwd: '/g', groupId: 'g-1' },
      ],
      matchCount: 3,
      selectedCount: 1,
      selectedIds: ['s-g1'],
      ungroupedCount: 1,
      ungroupedSelectedCount: 0,
      groupedSelectedCount: 1,
      missing: false,
      batchSize: 16,
      concurrency: 3,
    },
    counts: null,
    estimate: null,
    usage: null,
    overLimit: false,
    confirm: null,
    plan: null,
    preview: { groups: [], existing: [], pending: [], unchanged: [], skipped: [], warnings: [], empty: false, logicUsed: '', limitHint: false },
    applied: [],
    skipped: [],
    error: null,
    undo: { available: false, reason: null },
    cancelPrompt: false,
    cancelPromptToken: null,
    canCloseAndKeepRun: false,
    canReconfigure: false,
    runConcurrency: null,
    canApply: false,
    canStart: true,
    canDismiss: true,
    selectedCount: 0,
  }

  // Stage 1: Workbench with tri-state tree & 3-row textarea
  const idleTree = expand(OrganizeDialog({ controller: makeController(baseSnapshot), t }))
  assert.ok(byTestId(idleTree, 'session-groups-organize-workbench'))
  assert.equal(byTestId(idleTree, 'session-groups-organize-logic-text').type, 'textarea')
  assert.equal(byTestId(idleTree, 'session-groups-organize-logic-text').props.rows, 3)
  assert.ok(textOf(byTestId(idleTree, 'session-groups-organize-candidates-count')).includes('organize.candidates.breakdown'))
  const groupChecks = allByTestId(idleTree, 'session-groups-organize-tree-group-check')
  const ungroupedCheck = groupChecks.find((c) => c.props['data-group-key'] === UNGROUPED_NODE_KEY)
  const projectCheck = groupChecks.find((c) => c.props['data-group-key'] === 'g-1')
  assert.equal(ungroupedCheck.props['aria-checked'], 'false')
  assert.equal(projectCheck.props['aria-checked'], 'mixed')
  projectCheck.props.onChange()
  byTestId(idleTree, 'session-groups-organize-candidates-ungrouped').props.onClick()
  assert.deepEqual(calls, [['toggleGroup', 'g-1'], 'selectUngrouped'])

  // Stage 1 estimating: workbench fieldset disabled + inline progress card with scan stage
  const estTree = expand(OrganizeDialog({ controller: makeController({ ...baseSnapshot, state: 'estimating', startedAt: NOW - 1000 }), t }))
  assert.equal(byTestId(estTree, 'session-groups-organize-setup').props.disabled, true)
  assert.equal(byTestId(estTree, 'session-groups-organize-progress').props['data-stage'], 'scan')

  // Stage 1 confirming: inline confirm bar + enabled workbench + no start button
  const confTree = expand(OrganizeDialog({
    controller: makeController({
      ...baseSnapshot,
      state: 'confirming',
      canConfirm: true,
      confirm: { deep: false, overLimit: false, selectedCount: 1, candidateCount: 1 },
      estimate: { calls: 1, inputTokens: 100, outputTokens: 50, totalTokens: 150, timeMs: 2000 },
    }),
    t,
  }))
  assert.equal(byTestId(confTree, 'session-groups-organize-setup').props.disabled, false)
  assert.ok(byTestId(confTree, 'session-groups-organize-confirm-bar'))
  assert.equal(byTestId(confTree, 'session-groups-organize-start'), undefined)

  // Stage 2 running: determinate progressbar + run pills + explicit Stop organizing button
  calls.length = 0
  const runTree = expand(OrganizeDialog({
    controller: makeController({
      ...baseSnapshot,
      state: 'running',
      connection: 'connected',
      stopAction: 'cancel',
      runConcurrency: 4,
      run: {
        state: 'running',
        stage: 'quick',
        progress: { total: 4, processed: 2, succeeded: 2, skipped: 0, retrying: 0, counts: {} },
      },
    }),
    t,
  }))
  const bar = byTestId(runTree, 'session-groups-organize-progressbar')
  assert.equal(bar.props.role, 'progressbar')
  assert.equal(bar.props['data-percent'], 50)
  assert.ok(textOf(byTestId(runTree, 'session-groups-organize-run-pills')).includes('organize.run.concurrency:{"n":4}'))
  const stopBtn = byTestId(runTree, 'session-groups-organize-stop')
  assert.ok(stopBtn)
  stopBtn.props.onClick()
  assert.deepEqual(calls, ['requestDismiss'])

  // Stage 3 ready: Reconfigure button shown when canReconfigure && !canRegenerate
  calls.length = 0
  const readyTree = expand(OrganizeDialog({
    controller: makeController({
      ...baseSnapshot,
      state: 'ready',
      canReconfigure: true,
      canRegenerate: false,
      canApply: true,
      canDeferPreview: true,
    }),
    t,
  }))
  const reconfBtn = byTestId(readyTree, 'session-groups-organize-reconfigure')
  assert.ok(reconfBtn)
  reconfBtn.props.onClick()
  assert.deepEqual(calls, ['reconfigure'])
  assert.equal(byTestId(readyTree, 'session-groups-organize-tab-preview'), undefined)
  assert.ok(byTestId(readyTree, 'session-groups-organize-preview-toolbar'))

  // Stage 3 preview component: source group path, parent badge, filter, and collapsible unchanged section
  const doc = {
    groups: [
      { id: 'g-work', name: 'Work', parentId: null, sessionIds: [] },
      { id: 'g-fe', name: 'Frontend', parentId: 'g-work', sessionIds: ['s-fe1'] },
      { id: 'g-be', name: 'Backend', parentId: 'g-work', sessionIds: ['s-be1'] },
    ],
  }
  const previewSnap = {
    preview: {
      groups: [{
        ref: 'n1', name: 'New Docs', parentId: 'g-work', singleSession: false, selectedCount: 1,
        items: [{ sessionId: 's-fe1', title: 'UI', confidence: 'high', selected: true, pending: false, selectable: true, target: { kind: 'new', ref: 'n1' }, sourceGroupId: 'g-fe', warnings: [] }],
      }],
      existing: [],
      pending: [{ sessionId: 's-low', title: 'Uncertain', confidence: 'low', selected: false, pending: true, selectable: true, target: null, sourceGroupId: null, warnings: [] }],
      unchanged: [{ sessionId: 's-be1', title: 'Stay API', confidence: 'high', selected: false, pending: false, selectable: false, target: { kind: 'existing', id: 'g-be' }, sourceGroupId: 'g-be', warnings: [] }],
      skipped: [],
      warnings: [],
      empty: false,
    },
  }
  const prevCollapsed = expand(OrganizePreview({ store: { doc }, t, snapshot: previewSnap, handlers: {}, unchangedOpen: false }))
  assert.equal(textOf(byTestId(prevCollapsed, 'session-groups-organize-group-parent-badge')), 'Work')
  assert.ok(textOf(byTestId(prevCollapsed, 'session-groups-organize-source-group')).includes('Work / Frontend'))
  assert.equal(byTestId(prevCollapsed, 'session-groups-organize-unchanged').props['data-expanded'], 'false')
  assert.equal(allByTestId(prevCollapsed, 'session-groups-organize-item').some((n) => n.props['data-session-id'] === 's-be1'), false)

  const prevExpanded = expand(OrganizePreview({ store: { doc }, t, snapshot: previewSnap, handlers: {}, unchangedOpen: true }))
  assert.equal(allByTestId(prevExpanded, 'session-groups-organize-item').some((n) => n.props['data-session-id'] === 's-be1'), true)

  const prevChanges = expand(OrganizePreview({ store: { doc }, t, snapshot: previewSnap, handlers: {}, filter: 'changes' }))
  assert.equal(byTestId(prevChanges, 'session-groups-organize-pending'), undefined)
  assert.equal(byTestId(prevChanges, 'session-groups-organize-unchanged'), undefined)

  // Stage 4 done: StageBar marks all 4 steps done
  const doneTree = expand(OrganizeDialog({
    controller: makeController({ ...baseSnapshot, state: 'done', applied: [{ sessionId: 's-1', groupId: 'g-1', title: 'T' }] }),
    t,
  }))
  assert.equal(byTestId(doneTree, 'session-groups-organize-stages').props['data-stage'], 'done')
  for (const step of ['scan', 'model', 'preview', 'apply']) {
    assert.equal(byTestId(doneTree, `session-groups-organize-stage-${step}`).props['data-state'], 'done', step)
  }

  // CSS contracts for workbench, hidden tools, thin scrollbars, RTL arrows, select chevron alignment, and 2x2 settings grid
  assert.match(CSS, /@container \(min-width: 680px\)/)
  assert.match(CSS, /\.dsg-organize-group-tools\[hidden\] \{ display: none; \}/)
  assert.match(CSS, /\.dsg-organize-dialog \.dsg-organize-content,/)
  assert.match(CSS, /\.dsg-organize-backdrop\[dir="rtl"\] \.dsg-organize-flow-arrow/)
  assert.match(CSS, /\.dsg-organize-select-wrap\s*\{[^}]*align-items:\s*center;[^}]*block-size:\s*30px;/)
  assert.match(CSS, /label\.dsg-organize-logic-field\s*>\s*\.dsg-organize-select-wrap\s*\{\s*width:\s*100%;\s*\}/)
  assert.match(CSS, /\.dsg-organize-logic-row\s*\{[^}]*flex-direction:\s*column;[^}]*align-items:\s*stretch;/)
  assert.match(CSS, /\.dsg-organize-logic-text\s*\{[^}]*flex:\s*0 0 auto;[^}]*width:\s*100%;/)
  assert.doesNotMatch(CSS, /flex:\s*1 1 120px;/)
  assert.match(CSS, /@container \(max-width: 420px\)\s*\{[\s\S]*?\.dsg-organize-logic-row\s*>\s*\.dsg-organize-select-wrap\s*\{\s*flex:\s*none;\s*align-self:\s*stretch;\s*width:\s*100%;\s*\}/)
  assert.match(CSS, /@container \(min-width: 680px\)\s*\{[\s\S]*?\.dsg-organize-model-settings\s*>\s*:first-child:not\(:only-child\):not\(label\)\s*\{\s*flex:\s*1 0 100%;\s*\}/)
  assert.match(CSS, /@container \(min-width: 680px\)\s*\{[\s\S]*?\.dsg-organize-model-settings\s*>\s*label\s*\{\s*flex:\s*1 1 calc\(50% - 4px\);\s*min-inline-size:\s*0;\s*\}/)
  assert.match(CSS, /\.dsg-organize-substeps\s*\{/)
  assert.match(CSS, /\.dsg-organize-substep\[data-state="active"\]/)
  assert.match(CSS, /\.dsg-organize-tail-hint\s*\{/)
  assert.doesNotMatch(CSS, /--dsw-elevation-surface/)
})

test('RunningBody renders mode-specific substeps, inFlight counter, and tail waiting hints with cancelling suppression', async () => {
  const { OrganizeDialog } = await import('../../src/client/organize-dialog.js')
  const t = (key, params) => params ? `T:${key}:${JSON.stringify(params)}` : `T:${key}`
  const renderRunning = (overrides) => {
    const snapshot = {
      state: 'running',
      open: true,
      firstUse: false,
      editable: false,
      mode: 'deep',
      logic: { preset: '', text: '' },
      entry: { disabled: false, key: null, params: null },
      model: { provider: 'prov', model: 'model' },
      counts: null,
      estimate: null,
      usage: null,
      overLimit: false,
      confirm: null,
      plan: null,
      preview: { groups: [], existing: [], pending: [], unchanged: [], skipped: [], warnings: [], empty: false, logicUsed: '', limitHint: false },
      applied: [],
      skipped: [],
      error: null,
      undo: { available: false, reason: null },
      cancelPrompt: false,
      cancelPromptToken: null,
      canCloseAndKeepRun: true,
      canReconfigure: false,
      runConcurrency: 3,
      canApply: false,
      selectedCount: 0,
      connection: 'connected',
      stopAction: 'cancel',
      ...overrides,
    }
    const controller = { subscribe: () => () => {}, getSnapshot: () => snapshot }
    return expand(OrganizeDialog({ controller, t }))
  }

  // Deep mode cluster tail (23/24 with inFlight=1): 3 substeps (done/active/pending), inFlight=1, tailWaiting remaining=1
  const clusterTail = renderRunning({
    mode: 'deep',
    run: {
      state: 'running',
      stage: 'cluster',
      progress: { total: 24, processed: 23, succeeded: 23, skipped: 0, retrying: 0, inFlight: 1, counts: {} },
    },
  })
  const substeps = byTestId(clusterTail, 'session-groups-organize-substeps')
  assert.equal(substeps.props['data-mode'], 'deep')
  assert.equal(byTestId(clusterTail, 'session-groups-organize-substep-summary').props['data-state'], 'done')
  assert.equal(byTestId(clusterTail, 'session-groups-organize-substep-cluster').props['data-state'], 'active')
  assert.equal(byTestId(clusterTail, 'session-groups-organize-substep-validate').props['data-state'], 'pending')
  assert.equal(byTestId(clusterTail, 'session-groups-organize-substep-quick'), undefined)
  assert.equal(
    textOf(byTestId(clusterTail, 'session-groups-organize-inflight')),
    'T:organize.run.inFlight:{"count":1}',
  )
  assert.equal(
    textOf(byTestId(clusterTail, 'session-groups-organize-tail-hint')),
    'T:organize.run.tailWaiting:{"remaining":1}',
  )
  // First role="status" inside progress card MUST remain the progress title
  const progressCard = byTestId(clusterTail, 'session-groups-organize-progress')
  assert.equal(
    textOf(flatten(progressCard).find((node) => node.props?.role === 'status')),
    'T:organize.run.cluster',
  )

  // Deep mode summary tail (48/50 with inFlight=2): uses tailWaitingSessions
  const summaryTail = renderRunning({
    mode: 'deep',
    run: {
      state: 'running',
      stage: 'summary',
      progress: { total: 50, processed: 48, succeeded: 47, skipped: 1, retrying: 0, inFlight: 2, counts: {} },
    },
  })
  assert.equal(byTestId(summaryTail, 'session-groups-organize-substep-summary').props['data-state'], 'active')
  assert.equal(byTestId(summaryTail, 'session-groups-organize-substep-cluster').props['data-state'], 'pending')
  assert.equal(byTestId(summaryTail, 'session-groups-organize-substep-validate').props['data-state'], 'pending')
  assert.equal(
    textOf(byTestId(summaryTail, 'session-groups-organize-tail-hint')),
    'T:organize.run.tailWaitingSessions:{"remaining":2}',
  )

  // Deep mode validate phase: summary=done, cluster=done, validate=active; no inFlight or tail hint
  const deepValidate = renderRunning({
    mode: 'deep',
    run: {
      state: 'running',
      stage: 'validate',
      progress: { total: null, processed: 0, succeeded: 0, skipped: 0, retrying: 0, counts: {} },
    },
  })
  assert.equal(byTestId(deepValidate, 'session-groups-organize-substep-summary').props['data-state'], 'done')
  assert.equal(byTestId(deepValidate, 'session-groups-organize-substep-cluster').props['data-state'], 'done')
  assert.equal(byTestId(deepValidate, 'session-groups-organize-substep-validate').props['data-state'], 'active')
  assert.equal(byTestId(deepValidate, 'session-groups-organize-inflight'), undefined)
  assert.equal(byTestId(deepValidate, 'session-groups-organize-tail-hint'), undefined)

  // Quick mode quick -> validate: 2 substeps, no tail hint when queued work remains (processed + inFlight < total)
  const quickMid = renderRunning({
    mode: 'quick',
    run: {
      state: 'running',
      stage: 'quick',
      progress: { total: 6, processed: 2, succeeded: 2, skipped: 0, retrying: 0, inFlight: 2, counts: {} },
    },
  })
  assert.equal(byTestId(quickMid, 'session-groups-organize-substeps').props['data-mode'], 'quick')
  assert.equal(byTestId(quickMid, 'session-groups-organize-substep-quick').props['data-state'], 'active')
  assert.equal(byTestId(quickMid, 'session-groups-organize-substep-validate').props['data-state'], 'pending')
  assert.equal(byTestId(quickMid, 'session-groups-organize-substep-summary'), undefined)
  assert.equal(
    textOf(byTestId(quickMid, 'session-groups-organize-inflight')),
    'T:organize.run.inFlight:{"count":2}',
  )
  assert.equal(byTestId(quickMid, 'session-groups-organize-tail-hint'), undefined)

  const quickValidate = renderRunning({
    mode: 'quick',
    run: {
      state: 'running',
      stage: 'validate',
      progress: { total: null, processed: 0, succeeded: 0, skipped: 0, retrying: 0, counts: {} },
    },
  })
  assert.equal(byTestId(quickValidate, 'session-groups-organize-substep-quick').props['data-state'], 'done')
  assert.equal(byTestId(quickValidate, 'session-groups-organize-substep-validate').props['data-state'], 'active')

  // Cancelling state suppresses tail waiting hint even when processed + inFlight >= total
  const cancellingTail = renderRunning({
    mode: 'deep',
    run: {
      state: 'cancelling',
      stage: 'cluster',
      progress: { total: 24, processed: 23, succeeded: 23, skipped: 0, retrying: 0, inFlight: 1, counts: {} },
    },
  })
  assert.equal(byTestId(cancellingTail, 'session-groups-organize-tail-hint'), undefined)

  // Pre-model stages (scan) omit substeps and tail hint
  const scanStage = renderRunning({
    mode: 'deep',
    run: {
      state: 'running',
      stage: 'scan',
      progress: { total: null, processed: 0, succeeded: 0, skipped: 0, retrying: 0, counts: {} },
    },
  })
  assert.equal(byTestId(scanStage, 'session-groups-organize-substeps'), undefined)
  assert.equal(byTestId(scanStage, 'session-groups-organize-tail-hint'), undefined)
})

test('H4: candidate tree virtualizes >80 rows, renders empty-search notice, pins confirm dock and memoizes filteredCandidateTree', async (t) => {
  const { OrganizeDialog } = await import('../../src/client/organize-dialog.js')
  const { OrganizePreview } = await import('../../src/client/organize-preview.js')
  const tt = (key, params) => params ? `T:${key}:${JSON.stringify(params)}` : `T:${key}`

  // 1. Controller memoizes filteredCandidateTree across checkbox toggles and scopes filtered clear to matched items.
  const { run } = makeWorkbenchHarness()
  t.after(() => run.dispose())
  await run.refreshStatus()
  assert.equal(run.open(), true)
  await settle()
  if (run.getSnapshot().firstUse) assert.equal(run.ackFirstUse(), true)
  const treeBefore = run.getSnapshot().candidatePicker.filteredCandidateTree
  assert.ok(treeBefore)
  assert.equal(run.toggleCandidate('s-u1', true), true)
  const treeAfterToggle = run.getSnapshot().candidatePicker.filteredCandidateTree
  assert.equal(treeAfterToggle, treeBefore, 'checkbox toggle must reuse memoized filteredCandidateTree')

  // Select s-be1 as well, filter by "Backend", then clear -> deselects only s-be1, preserving s-u1.
  assert.equal(run.toggleCandidate('s-be1', true), true)
  assert.equal(run.setCandidateQuery('Backend'), true)
  assert.notEqual(run.getSnapshot().candidatePicker.filteredCandidateTree, treeBefore)
  assert.equal(run.selectCandidates(false), true)
  assert.deepEqual(run.getSnapshot().candidatePicker.selectedIds, ['s-u1'])

  // 2. Candidate tree > 80 rows virtualizes with spacer, <= 80 renders flat.
  const manyItems = Array.from({ length: 120 }, (_, i) => ({
    id: `s-${i}`, title: `Session ${i}`, cwd: `/w/${i}`, groupId: null,
  }))
  const makeSnap = (overrides = {}) => ({
    state: 'idle',
    open: true,
    firstUse: false,
    editable: true,
    mode: 'quick',
    logic: { preset: '', text: '' },
    entry: { disabled: false, key: null, params: null },
    model: { provider: 'prov', model: 'model' },
    modelSelection: { provider: 'prov', model: 'model' },
    modelPicker: { state: 'ready', groups: [{ id: 'prov', name: 'Prov', models: [{ id: 'model', name: 'Model' }] }] },
    candidatePicker: {
      state: 'ready',
      items: manyItems,
      groups: [],
      query: '',
      visibleItems: manyItems,
      matchCount: manyItems.length,
      selectedCount: 0,
      selectedIds: [],
      ungroupedCount: manyItems.length,
      ungroupedSelectedCount: 0,
      groupedSelectedCount: 0,
      missing: false,
      batchSize: 16,
      concurrency: 3,
    },
    counts: null,
    estimate: null,
    usage: null,
    overLimit: false,
    confirm: null,
    plan: null,
    preview: { groups: [], existing: [], pending: [], unchanged: [], skipped: [], warnings: [], empty: false, logicUsed: '', limitHint: false },
    applied: [],
    skipped: [],
    error: null,
    undo: { available: false, reason: null },
    cancelPrompt: false,
    cancelPromptToken: null,
    canCloseAndKeepRun: false,
    canReconfigure: false,
    runConcurrency: null,
    canApply: false,
    canStart: true,
    canDismiss: true,
    selectedCount: 0,
    ...overrides,
  })
  const makeCtrl = (snapshot, extra = {}) => ({
    subscribe: () => () => {},
    getSnapshot: () => snapshot,
    ...extra,
  })

  const virtualTree = expand(OrganizeDialog({ controller: makeCtrl(makeSnap()), t: tt }))
  const listNode = byTestId(virtualTree, 'session-groups-organize-candidate-list')
  assert.equal(listNode.props['data-virtualized'], 'true')
  const renderedCandidates = allByTestId(virtualTree, 'session-groups-organize-candidate')
  assert.ok(renderedCandidates.length > 0 && renderedCandidates.length < 40, `expected windowed rows, got ${renderedCandidates.length}`)
  assert.ok(byTestId(virtualTree, 'session-groups-organize-candidates-spacer-bottom'))

  // 3. Empty search renders explicit empty-search notice + Clear search button.
  const queries = []
  const emptySearchTree = expand(OrganizeDialog({
    controller: makeCtrl(makeSnap({
      candidatePicker: {
        ...makeSnap().candidatePicker,
        query: 'nonexistent',
        visibleItems: [],
        matchCount: 0,
        selectedCount: 2,
        selectedIds: ['s-0', 's-1'],
      },
    }), { setCandidateQuery: (q) => queries.push(q) }),
    t: tt,
  }))
  const emptyNotice = byTestId(emptySearchTree, 'session-groups-organize-candidates-empty-search')
  assert.ok(emptyNotice)
  assert.ok(textOf(emptyNotice).includes('T:organize.candidates.noMatches'))
  assert.equal(byTestId(emptySearchTree, 'session-groups-organize-candidates-clear').props.disabled, true)
  byTestId(emptySearchTree, 'session-groups-organize-candidates-clear-search').props.onClick()
  assert.deepEqual(queries, [''])

  // 4. Confirming & estimating bars render inside pinned .dsg-organize-dock OUTSIDE scrollable .dsg-organize-content.
  const confirmTree = expand(OrganizeDialog({
    controller: makeCtrl(makeSnap({
      state: 'confirming',
      canConfirm: true,
      confirm: { deep: false, overLimit: false, selectedCount: 2, candidateCount: 120 },
      estimate: { calls: 1, inputTokens: 100, outputTokens: 50, totalTokens: 150, timeMs: 2000 },
    })),
    t: tt,
  }))
  const dock = byTestId(confirmTree, 'session-groups-organize-dock')
  assert.ok(dock)
  assert.ok(byTestId(dock, 'session-groups-organize-confirm-bar'))
  const scrollContent = flatten(confirmTree).find((n) => typeof n.props?.class === 'string' && n.props.class.includes('dsg-organize-content'))
  assert.equal(byTestId(scrollContent, 'session-groups-organize-confirm-bar'), undefined, 'confirm bar must sit outside scrollable content')

  const estTree = expand(OrganizeDialog({
    controller: makeCtrl(makeSnap({ state: 'estimating', startedAt: NOW - 500 })),
    t: tt,
  }))
  const estDock = byTestId(estTree, 'session-groups-organize-dock')
  assert.ok(estDock)
  assert.ok(byTestId(estDock, 'session-groups-organize-progress'))

  // 5. Large preview (> 80 items) virtualizes AND keeps static <option> count at 0 for target pickers.
  const previewItems500 = Array.from({ length: 500 }, (_, i) => ({
    sessionId: `p-${i}`,
    title: `Preview ${i}`,
    confidence: 'high',
    selected: true,
    pending: false,
    selectable: true,
    target: { kind: 'new', ref: 'n1' },
    sourceGroupId: null,
    warnings: [],
  }))
  const previewTree = expand(OrganizePreview({
    store: { doc: { groups: Array.from({ length: 20 }, (_, i) => ({ id: `g-${i}`, name: `G${i}`, parentId: null })) } },
    t: tt,
    snapshot: {
      preview: {
        groups: [{ ref: 'n1', name: 'Big Group', parentId: null, singleSession: false, selectedCount: 500, items: previewItems500 }],
        existing: [],
        pending: [],
        unchanged: [],
        skipped: [],
        warnings: [],
        empty: false,
      },
    },
    handlers: {},
  }))
  assert.ok(byTestId(previewTree, 'session-groups-organize-preview-virtual'))
  const renderedPreviewItems = allByTestId(previewTree, 'session-groups-organize-item')
  assert.ok(renderedPreviewItems.length > 0 && renderedPreviewItems.length < 40)
  // Static target pickers must render buttons with 0 <option> elements inside preview item rows.
  const targetOptionsInRows = renderedPreviewItems.flatMap((row) => flatten(row).filter((n) => n.type === 'option'))
  assert.equal(targetOptionsInRows.length, 0)

  // 6. CSS contracts for H4 dock, responsive narrow preview, and unclipped scope pane.
  assert.match(CSS, /\.dsg-organize-dock\s*\{/)
  assert.doesNotMatch(CSS, /\.dsg-organize-pane-scope\s*\{\s*overflow:\s*hidden;\s*\}/)
  const narrow520Match = /@container \(max-width: 520px\)\s*\{(?:[^{}]|\{[^{}]*\})*\}/.exec(CSS)
  assert.ok(narrow520Match, 'stylesheet must define @container (max-width: 520px)')
  const narrow520Block = narrow520Match[0]
  const narrow520Idx = narrow520Match.index
  assert.match(narrow520Block, /\.dsg-organize-group-tools\s*\{\s*grid-template-columns:\s*minmax\(0,\s*1fr\);\s*\}/)
  assert.match(narrow520Block, /\.dsg-organize-item\s*\{\s*flex-wrap:\s*wrap;\s*\}/)
  assert.match(narrow520Block, /\.dsg-organize-item-actions\s*\{\s*flex-wrap:\s*wrap;\s*max-inline-size:\s*100%;\s*\}/)
  const baseGroupToolsIdx = CSS.indexOf('.dsg-organize-group-tools {')
  const baseItemIdx = CSS.indexOf('.dsg-organize-item {')
  const baseItemActionsIdx = CSS.indexOf('.dsg-organize-item-actions {')
  assert.ok(baseGroupToolsIdx !== -1 && narrow520Idx > baseGroupToolsIdx, '@container (max-width: 520px) must follow base .dsg-organize-group-tools')
  assert.ok(baseItemIdx !== -1 && narrow520Idx > baseItemIdx, '@container (max-width: 520px) must follow base .dsg-organize-item')
  assert.ok(baseItemActionsIdx !== -1 && narrow520Idx > baseItemActionsIdx, '@container (max-width: 520px) must follow base .dsg-organize-item-actions')
  const afterNarrow520 = CSS.slice(narrow520Idx + narrow520Block.length)
  assert.doesNotMatch(afterNarrow520, /\.dsg-organize-(?:group-tools|item|item-actions)\s*\{/, 'no later rule may override @container (max-width: 520px)')
  assert.doesNotMatch(CSS, /\.dsg-organize-item-actions\s*\{[^}]*max-inline-size:\s*52%/, 'narrow rules must not re-clamp .dsg-organize-item-actions to 52%')
})

const createStatefulModuleHarness = async (relativePath, tag) => {
  const targetUrl = new URL(`${relativePath}?${tag}`, import.meta.url).href
  const stubUrl = new URL('../support/react-runtime.mjs', import.meta.url).href
  const peerSource = [
    'export * from ' + JSON.stringify(stubUrl),
    'export let useState',
    'export const setUseState = (hook) => { useState = hook }',
  ].join('\n')
  const peerUrl = 'data:text/javascript,' + encodeURIComponent(peerSource)
  const hook = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === 'react' && context.parentURL === targetUrl) {
        return { url: peerUrl, shortCircuit: true }
      }
      return nextResolve(specifier, context)
    },
  })
  let mod
  let setUseState
  try {
    ;({ setUseState } = await import(peerUrl))
    mod = await import(targetUrl)
  } finally {
    hook.deregister()
  }

  let instances = new Map()
  const render = (rootElement) => {
    const nextInstances = new Map()
    const reconcile = (node, path) => {
      if (Array.isArray(node)) {
        return node.map((child, index) => {
          const childKey = child && typeof child === 'object' && child.props?.key !== undefined
            ? `k:${String(child.props.key)}`
            : `i:${index}`
          return reconcile(child, `${path}/${childKey}`)
        })
      }
      if (!node || typeof node !== 'object') return node
      if (typeof node.type === 'function') {
        const key = node.props?.key ?? null
        const prev = instances.get(path)
        const state = prev && prev.type === node.type && prev.key === key ? prev.state : []
        nextInstances.set(path, { type: node.type, key, state })
        let slot = 0
        setUseState((initial) => {
          const idx = slot++
          if (!(idx in state)) state[idx] = typeof initial === 'function' ? initial() : initial
          return [state[idx], (updater) => {
            state[idx] = typeof updater === 'function' ? updater(state[idx]) : updater
          }]
        })
        let output
        try {
          output = node.type(node.props)
        } finally {
          setUseState(undefined)
        }
        return reconcile(output, `${path}>fn`)
      }
      if (!node.type) return node
      const nextChildren = 'children' in (node.props ?? {})
        ? reconcile(node.props.children, `${path}>ch`)
        : undefined
      return { ...node, props: { ...node.props, ...(nextChildren !== undefined ? { children: nextChildren } : {}) } }
    }
    const rendered = reconcile(rootElement, 'root')
    instances = nextInstances
    return rendered
  }

  return { mod, render }
}

test('H4 regression: CandidateList advances spacer-top onScroll and resets scrollTop across >80/<=80 threshold and query changes', async () => {
  const { mod: { SetupFields }, render } = await createStatefulModuleHarness('../../src/client/organize-dialog-setup.js', 'h4-cand-virt')
  const tt = (key, params) => params ? `T:${key}:${JSON.stringify(params)}` : `T:${key}`
  const makeItems = (count, prefix = 's') => Array.from({ length: count }, (_, i) => ({
    id: `${prefix}-${i}`,
    title: `${prefix === 'alpha' ? 'Alpha' : 'Session'} ${i}`,
    cwd: `/w/${i}`,
    groupId: null,
  }))
  const renderSetup = ({ items, query = '' }) => render({
    type: SetupFields,
    props: {
      t: tt,
      snapshot: {
        mode: 'quick',
        logic: { preset: '', text: '' },
        modelPicker: null,
        candidatePicker: {
          state: 'ready',
          items,
          groups: [],
          query,
          visibleItems: items,
          matchCount: items.length,
          selectedCount: 0,
          selectedIds: [],
          ungroupedCount: items.length,
          ungroupedSelectedCount: 0,
          groupedSelectedCount: 0,
          missing: false,
          batchSize: 16,
          concurrency: 3,
        },
      },
      handlers: {
        setMode: () => {},
        setLogic: () => {},
        setBatchSize: () => {},
        setConcurrency: () => {},
        setCandidateQuery: () => {},
        selectCandidates: () => {},
        selectUngrouped: () => {},
        refreshCandidates: () => {},
        toggleCandidate: () => {},
        toggleCandidateGroup: () => {},
      },
      treeExpanded: {},
      onToggleNode: () => {},
      onSetTreeExpanded: () => {},
    },
  })

  const fullItems = makeItems(120, 's')
  let tree = renderSetup({ items: fullItems, query: '' })
  let list = byTestId(tree, 'session-groups-organize-candidate-list')
  assert.equal(list.props['data-virtualized'], 'true')
  assert.equal(byTestId(tree, 'session-groups-organize-candidates-spacer-top'), undefined)
  assert.ok(byTestId(tree, 'session-groups-organize-candidates-spacer-bottom'))
  assert.equal(allByTestId(tree, 'session-groups-organize-candidate')[0].props.value, 's-0')

  // Scroll down -> spacer-top advances and first-screen row s-0 scrolls out of the window.
  list.props.onScroll({ currentTarget: { scrollTop: 1800, clientHeight: 320 } })
  tree = renderSetup({ items: fullItems, query: '' })
  const scrolledTop = byTestId(tree, 'session-groups-organize-candidates-spacer-top')
  assert.ok(scrolledTop, 'spacer-top must appear after scrolling down')
  assert.equal(scrolledTop.props.style.height, '1512px')
  const scrolledIds = allByTestId(tree, 'session-groups-organize-candidate').map((n) => n.props.value)
  assert.equal(scrolledIds.includes('s-0'), false)
  assert.equal(scrolledIds.includes('s-50'), true)

  // Crossing >80 -> <=80 -> >80 with the same query unmounts and remounts the virtualized view with topPad === 0.
  tree = renderSetup({ items: fullItems.slice(0, 20), query: '' })
  assert.equal(byTestId(tree, 'session-groups-organize-candidate-list').props['data-virtualized'], 'false')
  assert.equal(byTestId(tree, 'session-groups-organize-candidates-spacer-top'), undefined)
  assert.equal(allByTestId(tree, 'session-groups-organize-candidate').length, 20)

  tree = renderSetup({ items: fullItems, query: '' })
  list = byTestId(tree, 'session-groups-organize-candidate-list')
  assert.equal(list.props['data-virtualized'], 'true')
  assert.equal(byTestId(tree, 'session-groups-organize-candidates-spacer-top'), undefined, 'topPad must reset to 0 after <=80 -> >80')
  assert.equal(allByTestId(tree, 'session-groups-organize-candidate')[0].props.value, 's-0')

  // Staying >80 -> >80 while changing query remounts by key (`virt:${query}`) and resets topPad to 0.
  list.props.onScroll({ currentTarget: { scrollTop: 1800, clientHeight: 320 } })
  tree = renderSetup({ items: fullItems, query: '' })
  assert.equal(byTestId(tree, 'session-groups-organize-candidates-spacer-top')?.props.style.height, '1512px')

  const alphaItems = makeItems(95, 'alpha')
  tree = renderSetup({ items: alphaItems, query: 'Alpha' })
  assert.equal(byTestId(tree, 'session-groups-organize-candidate-list').props['data-virtualized'], 'true')
  assert.equal(byTestId(tree, 'session-groups-organize-candidates-spacer-top'), undefined, 'topPad must reset to 0 when query changes')
  assert.equal(allByTestId(tree, 'session-groups-organize-candidate')[0].props.value, 'alpha-0')
})

test('H4 regression: PreviewItemList advances spacer-top onScroll and resets scrollTop across >80/<=80 threshold and filter changes', async () => {
  const { mod: { OrganizePreview }, render } = await createStatefulModuleHarness('../../src/client/organize-preview.js', 'h4-prev-virt')
  const tt = (key, params) => params ? `T:${key}:${JSON.stringify(params)}` : `T:${key}`
  const makePreviewItems = (count, selectedCount = count) => Array.from({ length: count }, (_, i) => ({
    sessionId: `p-${i}`,
    title: `Preview ${i}`,
    confidence: 'high',
    selected: i < selectedCount,
    pending: false,
    selectable: true,
    target: { kind: 'new', ref: 'n1' },
    sourceGroupId: null,
    warnings: [],
  }))
  const renderPreview = ({ items, filter = 'all', pending = [] }) => render({
    type: OrganizePreview,
    props: {
      store: { doc: { groups: [] } },
      t: tt,
      filter,
      snapshot: {
        preview: {
          groups: [{ ref: 'n1', name: 'Big Group', parentId: null, singleSession: false, selectedCount: items.filter((i) => i.selected).length, items }],
          existing: [],
          pending,
          unchanged: [],
          skipped: [],
          warnings: [],
          empty: false,
        },
      },
      handlers: {},
    },
  })

  const items150 = makePreviewItems(150, 110)
  let tree = renderPreview({ items: items150, filter: 'all' })
  let virt = byTestId(tree, 'session-groups-organize-preview-virtual')
  assert.ok(virt)
  assert.equal(virt.props['data-virtualized'], 'true')
  assert.equal(byTestId(tree, 'session-groups-organize-preview-spacer-top'), undefined)
  assert.ok(byTestId(tree, 'session-groups-organize-preview-spacer-bottom'))
  assert.equal(allByTestId(tree, 'session-groups-organize-item')[0].props['data-session-id'], 'p-0')

  // Scroll down -> spacer-top advances and first-screen item p-0 leaves the window.
  virt.props.onScroll({ currentTarget: { scrollTop: 3000, clientHeight: 440 } })
  tree = renderPreview({ items: items150, filter: 'all' })
  const scrolledTop = byTestId(tree, 'session-groups-organize-preview-spacer-top')
  assert.ok(scrolledTop, 'spacer-top must appear after scrolling down')
  assert.equal(scrolledTop.props.style.height, '2520px')
  const scrolledIds = allByTestId(tree, 'session-groups-organize-item').map((n) => n.props['data-session-id'])
  assert.equal(scrolledIds.includes('p-0'), false)
  assert.equal(scrolledIds.includes('p-50'), true)

  // Crossing >80 -> <=80 -> >80 with the same filter unmounts and remounts with topPad === 0.
  tree = renderPreview({ items: items150.slice(0, 20), filter: 'all' })
  assert.equal(byTestId(tree, 'session-groups-organize-preview-virtual'), undefined)
  assert.equal(allByTestId(tree, 'session-groups-organize-item').length, 20)

  tree = renderPreview({ items: items150, filter: 'all' })
  virt = byTestId(tree, 'session-groups-organize-preview-virtual')
  assert.ok(virt)
  assert.equal(byTestId(tree, 'session-groups-organize-preview-spacer-top'), undefined, 'topPad must reset to 0 after <=80 -> >80')
  assert.equal(allByTestId(tree, 'session-groups-organize-item')[0].props['data-session-id'], 'p-0')

  // Staying >80 -> >80 while switching filter pill ('all' -> 'changes', 110 selected) resets topPad to 0.
  virt.props.onScroll({ currentTarget: { scrollTop: 3000, clientHeight: 440 } })
  tree = renderPreview({ items: items150, filter: 'all' })
  assert.equal(byTestId(tree, 'session-groups-organize-preview-spacer-top')?.props.style.height, '2520px')

  tree = renderPreview({ items: items150, filter: 'changes' })
  assert.ok(byTestId(tree, 'session-groups-organize-preview-virtual'))
  assert.equal(byTestId(tree, 'session-groups-organize-preview-spacer-top'), undefined, 'topPad must reset to 0 when filter changes')
  assert.equal(allByTestId(tree, 'session-groups-organize-item')[0].props['data-session-id'], 'p-0')
})
