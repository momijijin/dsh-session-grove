import assert from 'node:assert/strict'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { isEligibleCandidate, selectionError } from '../../src/core/organize-candidates.js'
import { ORGANIZE_STATUS_PATH } from '../../src/host/constants.js'
import { createOrganizeBudget } from '../../src/host/organize-budget.js'
import {
  buildClusterInput,
  buildQuickInput,
  createOrganizeLlm,
  QUICK_SYSTEM_PROMPT,
  SUMMARY_SYSTEM_PROMPT,
} from '../../src/host/organize-llm.js'
import {
  buildDurablePreview,
  comparisonHashes,
  validPreview,
  validRecord,
} from '../../src/host/organize-preview-record.js'
import { organizeDocDigest } from '../../src/host/organize-profile.js'
import { createOrganizeService } from '../../src/host/organize-service.js'
import { createProfileManager } from '../../src/host/profile-manager.js'
import { assignSession, createGroup, emptyDoc, setGroupArchived } from '../../src/shared/model.js'
import {
  estimateOrganizeRun,
  getOrganizeRun,
  makeRequest,
  mountRoutes,
  organizePaths,
  organizePreviewIdentity,
  postOrganize,
  runOrganize,
  writeJsonFile,
} from './helpers.js'

const NOW = 1_800_000_000_000
const MODEL = { provider: 'prov', model: 'model' }
const WIDE = { context: { contextWindow: 65536 }, defaultMaxTokens: 8192 }
const NARROW = { context: { contextWindow: 1350 }, defaultMaxTokens: 128 }
const STOP = { kind: 'stop' }
const FULL_USAGE = { inputTokens: 10, outputTokens: 5, totalTokens: 15 }
const measure = (role, text) => (role === 'system' ? 4 : 8) + Math.ceil(text.length / 2)

const idOf = (doc, name) => {
  const group = doc.groups.find((item) => item.name === name)
  assert.ok(group, `missing group ${name}`)
  return group.id
}

const buildHierarchyDoc = () => {
  let doc = emptyDoc()
  doc = createGroup(doc, { name: 'Alpha' })
  doc = createGroup(doc, { name: 'Beta' })
  doc = createGroup(doc, { name: 'FrozenRoot' })
  const alphaId = idOf(doc, 'Alpha')
  const betaId = idOf(doc, 'Beta')
  const frozenRootId = idOf(doc, 'FrozenRoot')
  doc = createGroup(doc, { name: 'AlphaChild', parentId: alphaId })
  doc = createGroup(doc, { name: 'FrozenChild', parentId: frozenRootId })
  const alphaChildId = idOf(doc, 'AlphaChild')
  const frozenChildId = idOf(doc, 'FrozenChild')
  doc = assignSession(doc, 's-alpha-1', alphaId)
  doc = assignSession(doc, 's-alpha-2', alphaId)
  doc = assignSession(doc, 's-child-1', alphaChildId)
  doc = assignSession(doc, 's-beta-1', betaId)
  doc = assignSession(doc, 's-frozen-root', frozenRootId)
  doc = assignSession(doc, 's-frozen-child', frozenChildId)
  doc = setGroupArchived(doc, frozenRootId, true)
  return {
    doc: { ...doc, revision: 1 },
    ids: { alphaId, alphaChildId, betaId, frozenRootId, frozenChildId },
  }
}

const makeWorld = ({ doc, sessionIds, titles = {}, archivedSessionIds = [], script, modelLimits = WIDE } = {}) => {
  const records = sessionIds.map((entry) => (
    typeof entry === 'string'
      ? { header: { id: entry, cwd: `/work/${entry}`, origin: 'user', createdAt: NOW - 5000 }, live: false }
      : entry
  ))
  const currentTitles = { ...titles }
  const calls = []
  let activeDoc = doc
  const services = {
    connection: { requestRejection: () => undefined },
    tokenMeter: {
      estimateMessage({ role, content }) {
        return measure(role, content[0]?.text ?? '')
      },
    },
    llm: {
      listProviders: () => [{ id: MODEL.provider, name: 'Prov' }],
      listModels: async () => [{ provider: MODEL.provider, id: MODEL.model, name: 'Model' }],
      async prepareCall(input, _signal, configure) {
        const { provider, model, ...controls } = input
        const info = Object.freeze({ provider, id: model, name: model, ...modelLimits })
        const config = Object.freeze({ ...(configure?.(Object.freeze(controls), info) ?? controls), provider, model })
        return {
          config,
          async *stream({ system, messages }) {
            const text = messages[0].content[0].text
            const wire = JSON.parse(text.split('\n\nYour previous reply was:')[0])
            const summary = system === SUMMARY_SYSTEM_PROMPT
            const call = { index: calls.length, system, summary, wire, config }
            calls.push(call)
            const answer = (await script?.(call)) ?? (summary
              ? { summary: `Summary for ${String(wire.id)}`, project: 'proj', stage: 'in-progress', topics: ['work'] }
              : {
                  groups: [],
                  assignments: wire.sessions.map(({ id }) => ({ sessionId: id, target: activeDoc.groups[0].id, confidence: 'high' })),
                  unassigned: [],
                })
            yield { type: 'text-delta', index: 0, text: JSON.stringify(answer) }
            yield { type: 'usage', usage: FULL_USAGE }
            yield { type: 'finish', reason: STOP }
          },
        }
      },
    },
    agentDefaultModel: { currentSelection: () => MODEL },
    sessionController: {
      modelCatalog: async () => ({
        groups: [{ id: MODEL.provider, name: 'Prov', models: [{ id: MODEL.model, name: 'Model' }] }],
      }),
    },
    sessionQuery: {
      listSessions: async () => records,
      readSession: async () => null,
      readTitleSnapshots: () => new Map(),
    },
    sessions: { get: () => null },
    sessionProjections: { snapshot: () => undefined, stateOf: () => undefined },
    sessionProjectionCache: {
      cachedSnapshot: ({ id }) => ({
        values: {
          title: currentTitles[id] ?? `Title ${id}`,
          turnOutline: { turns: [{ turn: 1, seq: 1, prompt: `prompt ${id}`, response: `resp ${id}` }] },
          sessionStats: { turns: 1, steps: 2 },
          sessionListMetadata: { blank: false, lastPromptAt: NOW - 1000 },
        },
      }),
      cachedPredecessorTitle: () => undefined,
    },
    sessionPersistence: {
      stat: () => ({ revision: 1, sizeBytes: 64 }),
    },
    workspaceRegistry: { archivedSessionIds },
    agents: { get: () => null },
  }
  const setDoc = (next) => { activeDoc = next }
  const getDoc = () => activeDoc
  return { services, calls, currentTitles, setDoc, getDoc }
}

const mountGroupedHost = async (t, { doc, sessionIds, titles, archivedSessionIds, script, modelLimits } = {}) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsg-grouped-host-'))
  const storageDir = join(dir, 'storages')
  await mkdir(storageDir, { recursive: true })
  await writeJsonFile(join(storageDir, 'dsh-session-grove.json'), doc)
  const profileManager = createProfileManager({ storageDir })
  const world = makeWorld({ doc, sessionIds, titles, archivedSessionIds, script, modelLimits })
  const mounted = await mountRoutes({
    profileManager,
    services: world.services,
    organizeEnabled: true,
    now: () => NOW,
  })
  t.after(async () => {
    await mounted.cleanup()
  })
  return { mounted, profileManager, storageDir, ...world }
}

/* ------------------------------------------- core eligibility & validation */

test('isEligibleCandidate and selectionError enforce grouped-reorganize and archive-freeze rules', () => {
  assert.equal(isEligibleCandidate({ origin: 'user', archived: false, assigned: false }), true)
  assert.equal(isEligibleCandidate({ origin: 'user', archived: false, assigned: true }), false)
  assert.equal(isEligibleCandidate({ origin: 'user', archived: false, assigned: true, includeGrouped: true }), true)
  assert.equal(isEligibleCandidate({ origin: 'user', archived: false, assigned: true, includeGrouped: true, sourceGroupArchived: true }), false)
  assert.equal(isEligibleCandidate({ origin: 'subagent', archived: false, assigned: true, includeGrouped: true }), false)
  assert.equal(isEligibleCandidate({ origin: 'user', archived: true, assigned: true, includeGrouped: true }), false)

  assert.equal(selectionError({ includeGrouped: undefined }), null)
  assert.equal(selectionError({ includeGrouped: false }), null)
  assert.equal(selectionError({ includeGrouped: true }), null)
  for (const bad of ['true', '1', 1, 0, null, {}]) {
    assert.deepEqual(selectionError({ includeGrouped: bad }), {
      reason: 'includeGrouped',
      message: 'includeGrouped must be a boolean',
    })
  }
})

/* ----------------------------- GET /organize/status & service.candidates */

test('GET /organize/status rejects isolated/invalid includeGrouped and returns non-archived groups when candidates=1&includeGrouped=1', async (t) => {
  const { doc, ids } = buildHierarchyDoc()
  const sessionIds = [
    's-ungrouped-1',
    's-alpha-1',
    's-alpha-2',
    's-child-1',
    's-beta-1',
    's-frozen-root',
    's-frozen-child',
    's-archived-session',
    { header: { id: 's-subagent', cwd: '/work/sub', origin: 'subagent', createdAt: NOW - 5000 }, live: false },
  ]
  const { mounted } = await mountGroupedHost(t, {
    doc,
    sessionIds,
    archivedSessionIds: ['s-archived-session'],
  })

  // Isolated includeGrouped without candidates=1 must return 422, never fall through to status 200.
  for (const url of [
    `${ORGANIZE_STATUS_PATH}?includeGrouped=1`,
    `${ORGANIZE_STATUS_PATH}?includeGrouped=0`,
    `${ORGANIZE_STATUS_PATH}?catalog=1&includeGrouped=1`,
    `${ORGANIZE_STATUS_PATH}?candidates=1&profileId=default&includeGrouped=0`,
    `${ORGANIZE_STATUS_PATH}?candidates=1&profileId=default&includeGrouped=true`,
    `${ORGANIZE_STATUS_PATH}?candidates=1&profileId=default&includeGrouped=`,
    `${ORGANIZE_STATUS_PATH}?candidates=1&profileId=default&includeGrouped=1&includeGrouped=1`,
  ]) {
    const response = await mounted.call(ORGANIZE_STATUS_PATH, makeRequest({ method: 'GET', url }))
    assert.equal(response.res.statusCode, 422, `expected 422 for ${url}`)
    assert.equal(response.json.code, 'organize-invalid')
  }

  // Ordinary status retains includeGrouped: false counts (only s-ungrouped-1).
  const ordinary = await mounted.call(ORGANIZE_STATUS_PATH, makeRequest({ method: 'GET', url: ORGANIZE_STATUS_PATH }))
  assert.equal(ordinary.res.statusCode, 200)
  assert.equal(ordinary.json.available, true)
  assert.equal(ordinary.json.counts.candidates, 1)

  // Legacy candidates=1 (without includeGrouped) keeps exact old response shape.
  const legacy = await mounted.call(
    ORGANIZE_STATUS_PATH,
    makeRequest({ method: 'GET', url: `${ORGANIZE_STATUS_PATH}?candidates=1&profileId=default` }),
  )
  assert.equal(legacy.res.statusCode, 200)
  assert.deepEqual(legacy.json, {
    ok: true,
    profileId: 'default',
    candidates: [{ id: 's-ungrouped-1', title: 'Title s-ungrouped-1', cwd: '/work/s-ungrouped-1' }],
  })
  assert.equal(Object.hasOwn(legacy.json, 'groups'), false)
  assert.equal(Object.hasOwn(legacy.json.candidates[0], 'groupId'), false)

  // candidates=1&includeGrouped=1 returns ungrouped + non-archived grouped candidates and non-archived groups in doc order.
  const grouped = await mounted.call(
    ORGANIZE_STATUS_PATH,
    makeRequest({ method: 'GET', url: `${ORGANIZE_STATUS_PATH}?candidates=1&profileId=default&includeGrouped=1` }),
  )
  assert.equal(grouped.res.statusCode, 200)
  assert.deepEqual(grouped.json.candidates, [
    { id: 's-ungrouped-1', title: 'Title s-ungrouped-1', cwd: '/work/s-ungrouped-1', groupId: null },
    { id: 's-alpha-1', title: 'Title s-alpha-1', cwd: '/work/s-alpha-1', groupId: ids.alphaId },
    { id: 's-alpha-2', title: 'Title s-alpha-2', cwd: '/work/s-alpha-2', groupId: ids.alphaId },
    { id: 's-child-1', title: 'Title s-child-1', cwd: '/work/s-child-1', groupId: ids.alphaChildId },
    { id: 's-beta-1', title: 'Title s-beta-1', cwd: '/work/s-beta-1', groupId: ids.betaId },
  ])
  assert.deepEqual(grouped.json.groups, [
    { id: ids.alphaId, name: 'Alpha', parentId: null },
    { id: ids.betaId, name: 'Beta', parentId: null },
    { id: ids.alphaChildId, name: 'AlphaChild', parentId: ids.alphaId },
  ])
})

/* --------------------- POST /organize/estimate validation & gating */

test('POST /organize/estimate validates includeGrouped and blocks grouped or archived-subtree ids when disallowed', async (t) => {
  const { doc } = buildHierarchyDoc()
  const { mounted } = await mountGroupedHost(t, {
    doc,
    sessionIds: ['s-ungrouped-1', 's-alpha-1', 's-frozen-root', 's-frozen-child'],
  })

  // Non-boolean includeGrouped -> 422 organize-invalid.
  const badType = await estimateOrganizeRun(mounted, { includeGrouped: 'yes', selectedIds: ['s-alpha-1'] })
  assert.equal(badType.res.statusCode, 422)
  assert.equal(badType.json.code, 'organize-invalid')
  assert.equal(badType.json.reason, 'includeGrouped')

  // Grouped session without includeGrouped -> 409 organize-stale.
  const withoutFlag = await estimateOrganizeRun(mounted, { selectedIds: ['s-alpha-1'] })
  assert.equal(withoutFlag.res.statusCode, 409)
  assert.equal(withoutFlag.json.code, 'organize-stale')

  // Archived root or child group session even with includeGrouped: true -> 409 organize-stale.
  for (const frozenId of ['s-frozen-root', 's-frozen-child']) {
    const frozen = await estimateOrganizeRun(mounted, { includeGrouped: true, selectedIds: [frozenId] })
    assert.equal(frozen.res.statusCode, 409)
    assert.equal(frozen.json.code, 'organize-stale')
  }

  // Non-archived grouped + ungrouped with includeGrouped: true -> 200 with admission.
  const ok = await estimateOrganizeRun(mounted, {
    includeGrouped: true,
    selectedIds: ['s-ungrouped-1', 's-alpha-1'],
  })
  assert.equal(ok.res.statusCode, 200)
  assert.equal(ok.json.ok, true)
  assert.equal(ok.json.counts.candidates, 2)
  assert.equal(typeof ok.json.admission?.token, 'string')
})

/* ------------ LLM prompts, Deep estimate/cluster parity & NARROW budget */

test('LLM wire omits currentGroupId/reorganizeRule for ungrouped batches (NARROW 1087 budget safe) and matches Deep estimateFor vs summarize->planCluster', async () => {
  const { doc, ids } = buildHierarchyDoc()

  // 1. QUICK_SYSTEM_PROMPT untouched & ungrouped inputs carry zero extra bytes.
  assert.equal(QUICK_SYSTEM_PROMPT.includes('reorganizeRule'), false)
  const ungroupedQuick = JSON.parse(buildQuickInput({
    doc,
    candidates: [{ id: 's-1', title: 'Alpha', cwd: '/w', updatedAt: NOW, groupId: null }],
    logic: { preset: '', text: '' },
  }))
  assert.equal(Object.hasOwn(ungroupedQuick, 'reorganizeRule'), false)
  assert.equal(Object.hasOwn(ungroupedQuick.sessions[0], 'currentGroupId'), false)

  const ungroupedCluster = JSON.parse(buildClusterInput({
    doc,
    entries: [{ id: 's-1', title: 'Alpha', cwd: '/w', updatedAt: NOW, groupId: null, summary: 'Sum', project: '', stage: '', topics: [], workItem: '' }],
    logic: { preset: '', text: '' },
  }))
  assert.equal(Object.hasOwn(ungroupedCluster, 'reorganizeRule'), false)
  assert.equal(Object.hasOwn(ungroupedCluster.sessions[0], 'currentGroupId'), false)

  // 2. NARROW budget (inputBudget = 1087) zero regression on ungrouped quick planning.
  const narrowBudget = createOrganizeBudget({
    getService: (name) => (name === 'tokenMeter' ? { estimateMessage: ({ role, content }) => measure(role, content[0]?.text ?? '') } : null),
  })
  const narrowLimits = narrowBudget.limitsOf({ modelInfo: NARROW, requestedMaxOutputTokens: 128 })
  assert.equal(narrowLimits.inputBudget, 1087)
  const { services: narrowServices } = makeWorld({
    doc: emptyDoc(),
    sessionIds: ['s-1', 's-2'],
    modelLimits: NARROW,
  })
  const narrowLlm = createOrganizeLlm({ getService: (name) => narrowServices[name] ?? null })
  const plannedNarrow = narrowLlm.planQuick({
    doc: emptyDoc(),
    candidates: [
      { id: 's-1', title: 'One', cwd: '/w', updatedAt: NOW, groupId: null },
      { id: 's-2', title: 'Two', cwd: '/w', updatedAt: NOW, groupId: null },
    ],
    logic: { preset: '', text: '' },
    modelInfo: NARROW,
  })
  assert.equal(plannedNarrow.length, 1)
  assert.ok(plannedNarrow[0].inputTokens <= 1087)
  assert.equal(plannedNarrow[0].user.includes('currentGroupId'), false)
  assert.equal(plannedNarrow[0].user.includes('reorganizeRule'), false)

  // 3. Mixed batch attaches currentGroupId only on grouped sessions and top-level reorganizeRule.
  const mixedQuick = JSON.parse(buildQuickInput({
    doc,
    candidates: [
      { id: 's-ungrouped', title: 'U', cwd: '/w', updatedAt: NOW, groupId: null },
      { id: 's-grouped', title: 'G', cwd: '/w', updatedAt: NOW, groupId: ids.alphaId },
    ],
    logic: { preset: '', text: '' },
  }))
  assert.equal(typeof mixedQuick.reorganizeRule, 'string')
  assert.equal(mixedQuick.reorganizeRule.includes('currentGroupId'), true)
  assert.equal(Object.hasOwn(mixedQuick.sessions[0], 'currentGroupId'), false)
  assert.equal(mixedQuick.sessions[1].currentGroupId, ids.alphaId)

  // 4. Deep mode: llm.summarize forwards groupId and estimateFor matches summarize -> planCluster.
  const { services, calls } = makeWorld({
    doc,
    sessionIds: ['s-ungrouped-1', 's-alpha-1'],
    script: ({ summary, wire }) => {
      if (summary) {
        return {
          summary: 'a'.repeat(160),
          project: '',
          stage: '',
          topics: [],
          workItem: '',
        }
      }
      return {
        groups: [],
        assignments: wire.sessions.map(({ id }) => ({ sessionId: id, target: ids.betaId, confidence: 'high' })),
        unassigned: [],
      }
    },
  })
  const directLlm = createOrganizeLlm({ getService: (name) => services[name] ?? null })
  const directSummary = await directLlm.summarize({
    candidates: [
      { id: 's-ungrouped-1', title: 'Title s-ungrouped-1', cwd: '/work/s-ungrouped-1', updatedAt: NOW - 1000, groupId: null, turns: 1, steps: 2, firstText: 'hi' },
      { id: 's-alpha-1', title: 'Title s-alpha-1', cwd: '/work/s-alpha-1', updatedAt: NOW - 1000, groupId: ids.alphaId, turns: 1, steps: 2, firstText: 'hi' },
    ],
    model: MODEL,
  })
  assert.equal(Object.hasOwn(directSummary.summaries[0], 'groupId'), false)
  assert.equal(directSummary.summaries[1].groupId, ids.alphaId)

  const profileManager = {
    activeId: () => 'default',
    peekFor: async () => ({ kind: 'ok', doc, revision: 1 }),
  }
  const service = createOrganizeService({
    profileManager,
    getService: (name) => services[name] ?? null,
    enabled: () => true,
    now: () => NOW,
  })
  calls.length = 0
  const body = {
    profileId: 'default',
    mode: 'deep',
    logic: { preset: '', text: '' },
    selectedIds: ['s-ungrouped-1', 's-alpha-1'],
    includeGrouped: true,
    modelSelection: MODEL,
  }
  const priced = await service.estimate(body)
  const planned = await service.plan(body)
  const clusterCall = calls.find(({ summary }) => !summary)
  assert.ok(clusterCall)
  assert.equal(typeof clusterCall.wire.reorganizeRule, 'string')
  assert.equal(Object.hasOwn(clusterCall.wire.sessions[0], 'currentGroupId'), false)
  assert.equal(clusterCall.wire.sessions[1].currentGroupId, ids.alphaId)
  // Estimate inputTokens matches actual cluster inputTokens because estimateFor also passes groupId.
  const actualClusterInput = measure('system', QUICK_SYSTEM_PROMPT) + measure('user', JSON.stringify(clusterCall.wire))
  const plannedFromEstimated = directLlm.planCluster({
    doc,
    entries: [
      { id: 's-ungrouped-1', title: 'Title s-ungrouped-1', cwd: '/work/s-ungrouped-1', updatedAt: NOW - 1000, summary: 'a'.repeat(160) },
      { id: 's-alpha-1', title: 'Title s-alpha-1', cwd: '/work/s-alpha-1', updatedAt: NOW - 1000, groupId: ids.alphaId, summary: 'a'.repeat(160) },
    ],
    logic: { preset: '', text: '' },
    modelInfo: WIDE,
  })
  assert.equal(plannedFromEstimated.length, 1)
  assert.equal(plannedFromEstimated[0].inputTokens, actualClusterInput)
  assert.equal(priced.estimate.calls, planned.estimate.calls)
  assert.equal(priced.estimate.inputTokens, planned.estimate.inputTokens)
})

/* -------- v1 persistence backward compatibility & keep-in-place preview */

test('validRecord, validPreview and buildDurablePreview preserve v1 compatibility and normalize keep-in-place items', () => {
  const { doc, ids } = buildHierarchyDoc()
  const baselineDigest = organizeDocDigest(doc)
  const marker = { profileId: 'default' }
  const h1 = comparisonHashes({ title: 'Title s-1', fingerprint: 'Title s-1' })

  // 1. Legacy v1 record and preview item (no includeGrouped, no sourceGroupId) remain valid.
  const legacyRecord = {
    planId: 'plan-1',
    profileId: 'default',
    docRevision: 1,
    baselineDigest,
    explicitModel: true,
    sameParentOnly: false,
    mode: 'quick',
    deduplicate: false,
    groupIdNonce: 'nonce-1',
    sessions: [{ id: 's-1', ...h1 }],
  }
  assert.equal(validRecord(legacyRecord, marker), true)

  const legacyPreview = {
    ok: true,
    planId: 'plan-1',
    snapshot: { profileId: 'default', docRevision: 1, capturedAt: NOW, mode: 'quick', logic: { preset: '', custom: false } },
    items: [{
      sessionId: 's-1',
      title: 'Title s-1',
      updatedAt: NOW,
      current: false,
      running: false,
      confidence: 'high',
      selected: true,
      pending: false,
      target: { kind: 'existing', id: ids.alphaId },
      warnings: [],
    }],
    groups: [],
    estimate: { calls: 1, inputTokens: 10, outputTokens: 5, totalTokens: 15, timeMs: 100 },
    usage: null,
    warnings: [],
  }
  assert.equal(validPreview(legacyPreview, legacyRecord), true)

  // 2. New optional fields validate cleanly and reject malformed values.
  const groupedRecord = {
    ...legacyRecord,
    includeGrouped: true,
    sessions: [{ id: 's-1', ...h1, sourceGroupId: ids.alphaId }],
  }
  assert.equal(validRecord(groupedRecord, marker), true)
  assert.equal(validRecord({ ...groupedRecord, includeGrouped: 'yes' }, marker), false)
  assert.equal(validRecord({ ...groupedRecord, sessions: [{ id: 's-1', ...h1, sourceGroupId: '' }] }, marker), false)
  assert.equal(validRecord({ ...groupedRecord, sessions: [{ id: 's-1', ...h1, sourceGroupId: null }] }, marker), true)

  const groupedPreview = {
    ...legacyPreview,
    items: [{ ...legacyPreview.items[0], selected: false, pending: false, sourceGroupId: ids.alphaId }],
  }
  assert.equal(validPreview(groupedPreview, groupedRecord), true)
  assert.equal(validPreview({
    ...groupedPreview,
    items: [{ ...groupedPreview.items[0], sourceGroupId: '' }],
  }, groupedRecord), false)

  // 3. buildDurablePreview normalizes keep-in-place to selected:false, pending:false and omits sourceGroupId/includeGrouped when absent.
  const built = buildDurablePreview(
    {
      ok: true,
      planId: 'plan-2',
      snapshot: { profileId: 'default', docRevision: 1, capturedAt: NOW },
      items: [
        {
          sessionId: 's-stay',
          title: 'Stay',
          updatedAt: NOW,
          current: false,
          running: false,
          confidence: 'high',
          selected: true,
          pending: false,
          target: { kind: 'existing', id: ids.alphaId },
          sourceGroupId: ids.alphaId,
          warnings: [],
        },
        {
          sessionId: 's-move',
          title: 'Move',
          updatedAt: NOW,
          current: false,
          running: false,
          confidence: 'high',
          selected: true,
          pending: false,
          target: { kind: 'existing', id: ids.betaId },
          sourceGroupId: ids.alphaId,
          warnings: [],
        },
        {
          sessionId: 's-ungrouped',
          title: 'Ungrouped',
          updatedAt: NOW,
          current: false,
          running: false,
          confidence: 'high',
          selected: true,
          pending: false,
          target: { kind: 'existing', id: ids.betaId },
          warnings: [],
        },
      ],
      groups: [],
      estimate: { calls: 1, inputTokens: 10, outputTokens: 5, totalTokens: 15, timeMs: 100 },
      usage: null,
      warnings: [],
    },
    {
      doc,
      candidates: [
        { id: 's-stay', title: 'Stay', fingerprint: 'Stay', groupId: ids.alphaId },
        { id: 's-move', title: 'Move', fingerprint: 'Move', groupId: ids.alphaId },
        { id: 's-ungrouped', title: 'Ungrouped', fingerprint: 'Ungrouped', groupId: null },
      ],
    },
    {
      profileId: 'default',
      mode: 'quick',
      logic: { preset: '', text: '' },
      modelSelection: MODEL,
      selectedIds: ['s-stay', 's-move', 's-ungrouped'],
      includeGrouped: true,
    },
    false,
  )
  assert.equal(built.record.includeGrouped, true)
  assert.equal(built.record.sessions[0].sourceGroupId, ids.alphaId)
  assert.equal(Object.hasOwn(built.record.sessions[2], 'sourceGroupId'), false)
  assert.equal(built.items[0].selected, false)
  assert.equal(built.items[0].pending, false)
  assert.deepEqual(built.items[0].target, { kind: 'existing', id: ids.alphaId })
  assert.equal(built.items[0].sourceGroupId, ids.alphaId)
  assert.equal(built.items[1].selected, true)
  assert.equal(built.items[1].sourceGroupId, ids.alphaId)
  assert.equal(Object.hasOwn(built.items[2], 'sourceGroupId'), false)
  assert.equal(validRecord(built.record, marker), true)
  const { record: builtRecord, ...builtPreview } = built
  assert.equal(validPreview(builtPreview, builtRecord), true)
})

/* ------------------- end-to-end durable flow & disk recovery compatibility */

test('durable background reorganize applies cross-group moves, preserves empty source groups, ignores keep-in-place no-ops and samples grouped titles', async (t) => {
  const { doc, ids } = buildHierarchyDoc()
  const { mounted, profileManager, currentTitles } = await mountGroupedHost(t, {
    doc,
    sessionIds: ['s-ungrouped-1', 's-alpha-1', 's-alpha-2', 's-beta-1'],
    script: () => ({
      groups: [{ ref: 'n1', name: 'NewBucket', parentId: null }],
      assignments: [
        { sessionId: 's-alpha-1', target: ids.alphaId, confidence: 'high' }, // keep in place
        { sessionId: 's-alpha-2', target: ids.betaId, confidence: 'high' }, // move existing -> existing
        { sessionId: 's-beta-1', target: 'n1', confidence: 'high' }, // move existing -> new
        { sessionId: 's-ungrouped-1', target: ids.alphaId, confidence: 'high' }, // ungrouped -> existing
      ],
      unassigned: [],
    }),
  })

  const ready = await runOrganize(mounted, {
    mode: 'quick',
    includeGrouped: true,
    selectedIds: ['s-ungrouped-1', 's-alpha-1', 's-alpha-2', 's-beta-1'],
  })
  assert.equal(ready.res.statusCode, 200)
  const byId = new Map(ready.json.items.map((item) => [item.sessionId, item]))
  assert.equal(byId.get('s-alpha-1').sourceGroupId, ids.alphaId)
  assert.equal(byId.get('s-alpha-1').selected, false)
  assert.equal(byId.get('s-alpha-1').pending, false)
  assert.deepEqual(byId.get('s-alpha-1').target, { kind: 'existing', id: ids.alphaId })
  assert.equal(byId.get('s-alpha-2').sourceGroupId, ids.alphaId)
  assert.equal(byId.get('s-alpha-2').selected, true)
  assert.equal(byId.get('s-beta-1').sourceGroupId, ids.betaId)
  assert.equal(Object.hasOwn(byId.get('s-ungrouped-1'), 'sourceGroupId'), false)

  // Even if a draft explicitly marks the keep-in-place item selected, buildApplyPlan no-op guard ignores it.
  const identity = organizePreviewIdentity(ready.json)
  const edited = await postOrganize(mounted, organizePaths.draft, {
    ...identity,
    draftRevision: ready.json.draftRevision,
    edits: {
      groups: null,
      items: [{
        sessionId: 's-alpha-1',
        target: { kind: 'existing', id: ids.alphaId },
        selected: true,
        skipped: false,
        wasSelected: false,
        allowed: false,
      }],
    },
  })
  assert.equal(edited.res.statusCode, 200)

  // Rename s-alpha-2 before apply so prepareApply must sample grouped titles (includeGrouped: true) and detect titleChanged.
  currentTitles['s-alpha-2'] = 'Renamed Alpha 2'
  const applied = await postOrganize(mounted, organizePaths.apply, {
    ...identity,
    draftRevision: edited.json.draftRevision,
    baseRevision: ready.json.snapshot.docRevision,
    attemptId: 'attempt-1',
    applyRevision: ready.json.applyRevision,
  })
  assert.equal(applied.res.statusCode, 200)
  assert.deepEqual(
    applied.json.receipt.applied.map(({ sessionId }) => sessionId).sort(),
    ['s-beta-1', 's-ungrouped-1'],
  )
  assert.deepEqual(applied.json.receipt.skipped, [
    { sessionId: 's-alpha-2', reason: 'titleChanged', title: 'Title s-alpha-2' },
  ])
  // Verify committed doc: Alpha keeps s-alpha-1 first (no-op did not reorder), then s-alpha-2 (skipped), then s-ungrouped-1 (applied).
  const committed = await profileManager.peekFor('default')
  assert.equal(committed.kind, 'ok')
  assert.deepEqual(
    committed.doc.groups.find((group) => group.id === ids.alphaId).sessionIds,
    ['s-alpha-1', 's-alpha-2', 's-ungrouped-1'],
  )
  // Beta container stays intact even though s-beta-1 moved to NewBucket and left Beta empty.
  assert.deepEqual(committed.doc.groups.find((group) => group.id === ids.betaId).sessionIds, [])
  const newBucket = committed.doc.groups.find((group) => group.name === 'NewBucket')
  assert.deepEqual(newBucket.sessionIds, ['s-beta-1'])
})

test('coordinator recovers and applies a legacy version: 1 disk draft without includeGrouped or sourceGroupId', async (t) => {
  const { doc, ids } = buildHierarchyDoc()
  const dir = await mkdtemp(join(tmpdir(), 'dsg-legacy-v1-recovery-'))
  const storageDir = join(dir, 'storages')
  await mkdir(storageDir, { recursive: true })
  await writeJsonFile(join(storageDir, 'dsh-session-grove.json'), doc)

  const baselineDigest = organizeDocDigest(doc)
  const hashes = comparisonHashes({ title: 'Title s-ungrouped-1', fingerprint: 'Title s-ungrouped-1' })
  await writeFile(join(storageDir, 'organize-run-recovery.json'), JSON.stringify({
    version: 1,
    active: {
      runId: 'legacy-run-1',
      profileId: 'default',
      hostEpoch: 'old-epoch',
      state: 'ready',
      updatedAt: NOW - 1000,
      draftRevision: 0,
      applyRevision: 0,
      intent: null,
      lastRejection: null,
      record: {
        planId: 'legacy-plan-1',
        profileId: 'default',
        docRevision: 1,
        baselineDigest,
        explicitModel: true,
        sameParentOnly: false,
        mode: 'quick',
        deduplicate: false,
        groupIdNonce: 'legacy-nonce-1',
        sessions: [{ id: 's-ungrouped-1', ...hashes }],
      },
      preview: {
        ok: true,
        planId: 'legacy-plan-1',
        snapshot: { profileId: 'default', docRevision: 1, capturedAt: NOW - 1000, mode: 'quick', logic: { preset: '', custom: false } },
        items: [{
          sessionId: 's-ungrouped-1',
          title: 'Title s-ungrouped-1',
          updatedAt: NOW - 1000,
          current: false,
          running: false,
          confidence: 'high',
          selected: true,
          pending: false,
          target: { kind: 'existing', id: ids.betaId },
          warnings: [],
        }],
        groups: [],
        estimate: { calls: 1, inputTokens: 10, outputTokens: 5, totalTokens: 15, timeMs: 100 },
        usage: null,
        warnings: [],
      },
      edits: { groups: null, items: [] },
    },
    lastReceipt: null,
  }))

  const profileManager = createProfileManager({ storageDir })
  const world = makeWorld({ doc, sessionIds: ['s-ungrouped-1', 's-alpha-1'] })
  const mounted = await mountRoutes({
    profileManager,
    services: world.services,
    organizeEnabled: true,
    now: () => NOW,
  })
  t.after(async () => {
    await mounted.cleanup()
  })

  const status = await getOrganizeRun(mounted, organizePaths.status, { profileId: 'default', runId: 'legacy-run-1' })
  assert.equal(status.res.statusCode, 200)
  assert.equal(status.json.run.state, 'ready')

  const result = await getOrganizeRun(mounted, organizePaths.result, { profileId: 'default', runId: 'legacy-run-1' })
  assert.equal(result.res.statusCode, 200)
  const applied = await postOrganize(mounted, organizePaths.apply, {
    ...organizePreviewIdentity(result.json),
    draftRevision: result.json.draftRevision,
    baseRevision: 1,
    attemptId: 'legacy-attempt-1',
    applyRevision: result.json.applyRevision,
  })
  assert.equal(applied.res.statusCode, 200)
  assert.deepEqual(applied.json.receipt.applied, [
    { sessionId: 's-ungrouped-1', groupId: ids.betaId, title: 'Title s-ungrouped-1' },
  ])
})

/* ------------------- legacy service.plan() -> service.apply() path */

test('legacy service.plan and service.apply support grouped reorganize, no-op keep-in-place, drift and archive skips', async () => {
  const { doc, ids } = buildHierarchyDoc()
  let activeDoc = doc
  const { services } = makeWorld({
    doc,
    sessionIds: ['s-alpha-1', 's-alpha-2', 's-beta-1', 's-child-1'],
    script: () => ({
      groups: [],
      assignments: [
        { sessionId: 's-alpha-1', target: ids.alphaId, confidence: 'high' }, // keep in place
        { sessionId: 's-alpha-2', target: ids.betaId, confidence: 'high' }, // move
        { sessionId: 's-beta-1', target: ids.alphaId, confidence: 'high' }, // will drift before apply
        { sessionId: 's-child-1', target: ids.betaId, confidence: 'high' }, // source group archived before apply
      ],
      unassigned: [],
    }),
  })
  const profileManager = {
    activeId: () => 'default',
    peekFor: async () => ({ kind: 'ok', doc: activeDoc, revision: activeDoc.revision }),
  }
  const service = createOrganizeService({
    profileManager,
    getService: (name) => services[name] ?? null,
    enabled: () => true,
    now: () => NOW,
  })

  const planned = await service.plan({
    profileId: 'default',
    mode: 'quick',
    logic: { preset: '', text: '' },
    selectedIds: ['s-alpha-1', 's-alpha-2', 's-beta-1', 's-child-1'],
    includeGrouped: true,
    modelSelection: MODEL,
  })
  const planById = new Map(planned.items.map((item) => [item.sessionId, item]))
  assert.equal(planById.get('s-alpha-1').selected, false)
  assert.equal(planById.get('s-alpha-1').pending, false)
  assert.equal(planById.get('s-alpha-1').sourceGroupId, ids.alphaId)
  assert.equal(planById.get('s-alpha-2').selected, true)
  assert.equal(planById.get('s-alpha-2').sourceGroupId, ids.alphaId)

  // Mutate activeDoc without bumping revision to exercise reconcile + buildApplyPlan defense in depth:
  // 1) s-beta-1 manually ungrouped -> groupedElsewhere
  // 2) AlphaChild archived -> archived
  let drifted = assignSession(activeDoc, 's-beta-1', null)
  drifted = setGroupArchived(drifted, ids.alphaChildId, true)
  activeDoc = { ...drifted, revision: 1 }

  const applied = await service.apply({
    planId: planned.planId,
    profileId: 'default',
    baseRevision: 1,
    groups: [],
    assignments: [
      { sessionId: 's-alpha-1', target: { kind: 'existing', id: ids.alphaId } },
      { sessionId: 's-alpha-2', target: { kind: 'existing', id: ids.betaId } },
      { sessionId: 's-beta-1', target: { kind: 'existing', id: ids.alphaId } },
      { sessionId: 's-child-1', target: { kind: 'existing', id: ids.betaId } },
    ],
    allowChanged: [],
  })
  assert.deepEqual(applied.applied, [{ sessionId: 's-alpha-2', groupId: ids.betaId }])
  assert.deepEqual(applied.skipped, [
    { sessionId: 's-beta-1', reason: 'groupedElsewhere' },
    { sessionId: 's-child-1', reason: 'archived' },
  ])
  assert.deepEqual(applied.doc.groups.find((group) => group.id === ids.alphaId).sessionIds, ['s-alpha-1'])
  assert.deepEqual(applied.doc.groups.find((group) => group.id === ids.betaId).sessionIds, ['s-alpha-2'])
})
