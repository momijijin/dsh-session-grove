/**
 * Organizer HTTP transactions and the candidate planner's reconciliation,
 * normalization, and archive invariants.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { join } from 'node:path'
import { buildApplyPlan } from '../../src/core/organize-apply.js'
import { reconcile } from '../../src/core/organize-reconcile.js'
import {
  ORGANIZE_CANCEL_PATH,
  COMMIT_PATH,
  MAX_ORGANIZE_BODY_BYTES,
} from '../../src/host/constants.js'
import { SUMMARY_SYSTEM_PROMPT } from '../../src/host/organize-llm.js'
import { assertCandidateDoc } from '../../src/host/organize-service.js'
import { findArchiveViolation } from '../../src/shared/archive.js'
import { validateDoc } from '../../src/shared/model.js'
import { createTestProfileManager, estimateOrganizeRun, getOrganizeRun, makeRequest, makeResponse, makeTempProfileHome, makeTempStore,
  mountRoutes, organizePaths, organizePreviewIdentity, PROFILE_ID, postOrganize, releaseOrganizePreview, runOrganize } from './helpers.js'

const NOW = 1_800_000_000_000
const openConnection = () => ({ requestRejection: () => undefined })
const jsonHeaders = { 'content-type': 'application/json' }
const post = (mounted, path, body) =>
  mounted.call(path, makeRequest({ method: 'POST', headers: jsonHeaders, body: JSON.stringify(body) }))

const session = (id, overrides = {}) => ({
  id,
  title: `标题-${id}`,
  live: false,
  origin: 'user',
  cwd: '/w/a',
  blank: false,
  outline: [`提示-${id}`],
  stats: { turns: 2, steps: 4 },
  lastPromptAt: NOW - 1000,
  revision: 3,
  sizeBytes: 1000,
  ...overrides,
})

const makeWorld = (options = {}) => ({
  sessions: options.sessions ?? [session('s-1'), session('s-2')],
  clusterReply: options.clusterReply,
  archived: new Set(options.archived ?? []),
  running: new Set(options.running ?? []),
  clock: { value: NOW },
  counters: {
    listSessions: 0,
    readTitleSnapshots: 0,
    readSession: 0,
    openRead: 0,
    prepares: 0,
    streams: 0,
  },
})

const projectionOf = (entry) => {
  const values = {}
  if (entry.title !== null) values.title = entry.title
  if (entry.outline !== null) {
    values.turnOutline = {
      turns: (entry.outline ?? []).map((prompt, index) => ({
        turn: index + 1,
        seq: index + 1,
        prompt,
        response: `回应${String(index + 1)}`,
      })),
    }
  }
  if (entry.stats !== null) values.sessionStats = entry.stats
  if (entry.blank !== undefined) {
    values.sessionListMetadata = { blank: entry.blank, lastPromptAt: entry.lastPromptAt }
  }
  return { values }
}

/** Scripted LLM: summaries for the deep phase, one new group for the cluster. */
const makeFakeLlm = (world) => {
  const fake = {
    resolveModelInfo: async () => ({}),
    listProviders: () => [{ id: 'prov', name: 'Prov' }],
    listModels: async () => [{ provider: 'prov', id: 'model', name: 'Model' }],
    prepareCall: async (config, signal, configure) => {
      world.counters.prepares += 1
      const { provider, model, ...controls } = config
      const info = { provider, id: model, name: model, context: { contextWindow: 65536 }, defaultMaxTokens: 8192 }
      const resolved = { ...(configure?.(controls, info) ?? controls), provider, model }
      return {
        config: resolved,
        retryPolicy: {},
        stream(streamOptions) {
          world.counters.streams += 1
          const input = JSON.parse(streamOptions.messages[0].content[0].text)
          const scripted = input.sessions && world.clusterReply?.(input)
          const text =
            streamOptions.system === SUMMARY_SYSTEM_PROMPT
              ? JSON.stringify({ summary: `${String(input.title)} 摘要`, project: 'p', stage: 's', topics: ['t'] })
              : JSON.stringify(scripted?.value ?? {
                  version: 1,
                  groups: [{ ref: 'n1', name: '整理组', parentId: null }],
                  assignments: input.sessions.map((entry) => ({
                    sessionId: entry.id,
                    target: 'n1',
                    confidence: 'high',
                    reason: 'r',
                  })),
                  unassigned: [],
                })
          return (async function* stream() {
            yield { type: 'text-delta', index: 0, text }
            yield { type: 'usage', usage: { inputTokens: 50, outputTokens: 10, totalTokens: 60 } }
            yield { type: 'finish', reason: { kind: scripted?.finish ?? 'stop' } }
          })()
        },
      }
    },
  }
  return fake
}

const makeServices = (world, llm) => {
  const liveById = new Map(
    world.sessions
      .filter((entry) => entry.live === true)
      .map((entry) => [entry.id, { id: entry.id, seq: entry.seq ?? 7 }]),
  )
  const byId = () => new Map(world.sessions.map((entry) => [entry.id, entry]))
  const registry = {}
  // Live view: archiving a session after planning must be visible at apply time.
  Object.defineProperty(registry, 'archivedSessionIds', { get: () => [...world.archived] })
  return {
    llm,
    tokenMeter: { estimateMessage: ({ content }) => 4 + (content[0]?.text.length ?? 0) },
    agentDefaultModel: { currentSelection: () => ({ provider: 'prov', model: 'model' }) },
    sessionQuery: {
      listSessions: async () => {
        world.counters.listSessions += 1
        return world.sessions.map((entry) => ({
          header: {
            id: entry.id,
            origin: entry.origin ?? 'user',
            cwd: entry.cwd ?? '/w',
            createdAt: entry.createdAt ?? NOW - 5000,
          },
          live: entry.live === true,
          persisted: true,
        }))
      },
      readTitleSnapshots: async () => {
        world.counters.readTitleSnapshots += 1
        throw new Error('readTitleSnapshots must never run')
      },
      readSession: async () => {
        world.counters.readSession += 1
        throw new Error('readSession must never run')
      },
    },
    sessionProjectionCache: {
      cachedSnapshot: (header) => projectionOf(byId().get(header.id)),
      cachedPredecessorTitle: () => undefined,
    },
    sessionProjections: {
      snapshot: (liveSession) => projectionOf(byId().get(liveSession.id)),
      stateOf: (liveSession, key) => {
        if (key !== 'titleInput') return undefined
        const entry = byId().get(liveSession.id)
        return entry?.firstText === undefined ? undefined : { first: { seq: 1, text: entry.firstText } }
      },
    },
    agents: { get: (sessionId) => ({ status: world.running.has(sessionId) ? 'running' : 'idle' }) },
    workspaceRegistry: registry,
    sessions: { get: (sessionId) => liveById.get(sessionId) ?? null },
    sessionTitle: { get: () => undefined },
    sessionPersistence: {
      stat: (sessionId) => {
        const entry = byId().get(sessionId)
        if (entry?.statMissing === true) return undefined
        return { revision: entry?.revision ?? 3, sizeBytes: entry?.sizeBytes ?? 1000, header: { id: sessionId } }
      },
      open: () => {
        world.counters.openRead += 1
        return { read: () => { world.counters.openRead += 1 } }
      },
      write: () => {
        throw new Error('the organizer never writes session logs')
      },
    },
  }
}

const makeMounted = async (options = {}) => {
  const world = options.world ?? makeWorld(options)
  const llm = makeFakeLlm(world)
  const temp = await makeTempStore()
  const group = {
    id: 'g-1',
    name: '既有组',
    icon: 'folder',
    parentId: null,
    sessionIds: options.assigned ?? [],
  }
  const archivedGroup = options.archivedGroup === true
    ? { id: 'g-arch', name: '归档组', icon: 'folder', parentId: null, archived: true, sessionIds: [] }
    : null
  const baseDoc = {
    version: 1,
    groups: [group, ...(archivedGroup === null ? [] : [archivedGroup]), ...(options.extraGroups ?? [])],
    ungrouped: options.ungrouped ?? [],
  }
  await temp.store.commit(0, baseDoc)
  const mounted = await mountRoutes({
    store: temp.store,
    dir: temp.dir,
    filePath: temp.filePath,
    connection: openConnection(),
    services: makeServices(world, llm),
    organizeEnabled: true,
    now: () => world.clock.value,
    changeHub: options.changeHub,
  })
  const commits = { count: 0, organize: 0 }
  const originalCommit = temp.store.commit
  temp.store.commit = (...args) => {
    commits.count += 1
    return originalCommit.apply(temp.store, args)
  }
  const commitOrganize = temp.store.commitOrganize
  temp.store.commitOrganize = (...args) => {
    commits.organize += 1
    return commitOrganize(...args)
  }
  return {
    world,
    llm,
    temp,
    store: temp.store,
    mounted,
    commits,
    baseDoc,
    cleanup: async () => {
      await mounted.cleanup()
      await temp.cleanup()
    },
  }
}

const planQuick = (host, overrides = {}) =>
  runOrganize(host.mounted, {
    profileId: 'default',
    mode: 'quick',
    logic: { preset: 'topic', text: '' },
    allowOverLimit: false,
    ...overrides,
  })

const planDeep = (host, overrides = {}, waitOptions) =>
  runOrganize(host.mounted, {
    profileId: 'default',
    mode: 'deep',
    logic: { preset: 'topic', text: '' },
    allowOverLimit: true,
    ...overrides,
  }, waitOptions)

const applyBody = (planId, overrides = {}) => ({
  profileId: 'default',
  planId,
  baseRevision: 1,
  groups: [{ ref: 'n1', name: '整理组', parentId: null }],
  assignments: [
    { sessionId: 's-1', target: { kind: 'new', ref: 'n1' } },
    { sessionId: 's-2', target: { kind: 'new', ref: 'n1' } },
  ],
  allowChanged: [],
  ...overrides,
})

const newGroupOf = (doc) => doc.groups.find((group) => group.id !== 'g-1' && group.id !== 'g-arch')

const applyInput = (preview, overrides = {}) => ({
  ...organizePreviewIdentity(preview), baseRevision: preview.snapshot.docRevision, draftRevision: preview.draftRevision,
  applyRevision: preview.applyRevision, attemptId: 'apply-one', ...overrides,
})
const applyPreview = (host, preview, overrides, response) =>
  postOrganize(host.mounted, organizePaths.apply, applyInput(preview, overrides), response)
const saveEdits = (host, preview, edits) => postOrganize(host.mounted, organizePaths.draft, {
  ...organizePreviewIdentity(preview), draftRevision: preview.draftRevision, edits,
})
const editItem = ({ sessionId, target, selected }, overrides = {}) => ({
  sessionId, target, selected, skipped: false, wasSelected: false, allowed: false, ...overrides,
})
const prepared = async (host, input) => ({
  baseRevision: input.baseRevision,
  ...buildApplyPlan({
    doc: (await host.store.peek()).doc, ...input,
    allocateGroupId: ({ name, parentId }) => `g-${createHash('sha256').update(JSON.stringify([name, parentId])).digest('hex').slice(0, 12)}`,
  }),
})

const storedGroup = (id, name, parentId = null, archived = false) => ({
  id, name, parentId, icon: 'folder', sessionIds: [], ...(archived ? { archived } : {}),
})

/* ------------------------------------------------------------- happy path */

test('Apply commits once and returns a receipt without a candidate document', async (t) => {
  const notifications = []
  const host = await makeMounted({ changeHub: { publish: (...event) => notifications.push(event) } })
  t.after(host.cleanup)
  const { json: plan } = await planQuick(host)
  const { res, json } = await applyPreview(host, plan)
  assert.equal(res.statusCode, 200, JSON.stringify(json))
  assert.equal(json.protocol, 'background-v2')
  assert.equal('doc' in json, false)
  assert.equal(json.receipt.baseRevision, 1)
  assert.equal(json.receipt.afterRevision, 2)
  assert.match(json.receipt.baselineDigest, /^[0-9a-f]{64}$/)
  const { doc } = await host.store.peek()
  const group = newGroupOf(doc)
  assert.equal(group.name, '整理组')
  assert.equal(group.parentId, null)
  assert.deepEqual(group.sessionIds, ['s-1', 's-2'])
  assert.deepEqual(json.receipt.applied, ['s-1', 's-2'].map((sessionId) => ({
    sessionId, groupId: group.id, title: `标题-${sessionId}`,
  })))
  assert.deepEqual(json.receipt.skipped, [])
  assert.equal(validateDoc(doc).ok, true)
  assert.equal(findArchiveViolation(host.baseDoc, doc), null)
  assert.deepEqual(host.commits, { count: 0, organize: 1 })
  assert.deepEqual(notifications, [[2, 'organize-apply', 'default']])
  assert.equal(host.world.counters.openRead, 0)
  assert.equal(host.world.counters.readSession, 0)
  assert.equal(host.world.counters.readTitleSnapshots, 0)
})

test('scoped deep preview and mounted Apply keep batch refs, archived IDs and sibling names separate', async (t) => {
  const longRef = 'r'.repeat(128)
  const controlRef = 'b\u0001review'
  const assign = (number, target) => ({ sessionId: `s-${number}`, target, confidence: 'high' })
  const extraGroups = [
    storedGroup('c0', 'Hidden ID', null, true), storedGroup('c1', 'A'), storedGroup('b', 'B'),
    storedGroup('keep', 'Keep', 'c1'), storedGroup('arch-parent', 'Hidden Parent', null, true),
    storedGroup('arch-review', 'Review', 'b', true),
  ]
  const host = await makeMounted({
    extraGroups,
    sessions: Array.from({ length: 22 }, (_, index) => session(`s-${index + 1}`)),
    clusterReply: ({ sessions }) => ({ value: sessions[0].id === 's-1' ? {
      groups: [
        { ref: longRef, name: 'Review', parentId: 'c1' },
        { ref: controlRef, name: 'Review', parentId: 'b' },
        { ref: 'c1', name: 'Local shadow' },
        { ref: 'child', name: 'Child', parentId: 'c1' },
        { ref: 'local-parent', name: 'Local parent' },
        { ref: 'invalid-parent', name: 'Repaired root', parentId: 'local-parent' },
        { ref: 'archived-parent', name: 'Repaired root', parentId: 'arch-parent' },
      ],
      assignments: [assign(1, longRef), assign(2, controlRef), assign(3, 'c1'), assign(4, 'child'),
        assign(5, 'A / Keep'), assign(6, 'keep'), assign(7, 'invalid-parent'), assign(8, 'archived-parent'),
        assign(9, 'arch-parent'), assign(17, longRef)],
      unassigned: [{ sessionId: 's-18', reason: 'forged cross-batch row' }],
    } : {
      groups: [
        { ref: longRef, name: '  Review  ', parentId: 'c1' },
        { ref: 'reuse', name: 'Keep', parentId: 'c1' },
        { ref: 'unmapped-parent', name: 'Other root', parentId: 'c3' },
      ],
      assignments: [assign(17, 'reuse'), assign(19, longRef), assign(20, ' c2 '), assign(21, 'c1'), assign(22, 'unmapped-parent')],
    } }),
  })
  t.after(host.cleanup)
  const { res, json: plan } = await planDeep(host)
  assert.equal(res.statusCode, 200)
  const preview = (id) => plan.items.find(({ sessionId }) => sessionId === `s-${id}`)
  const groupOf = (item) => plan.groups.find(({ ref }) => ref === item.target.ref)
  const members = (item) => plan.items.filter(({ target }) => target?.ref === item.target.ref).map(({ sessionId }) => sessionId)
  assert.deepEqual(members(preview(1)), ['s-1', 's-19'])
  assert.equal(groupOf(preview(1)).parentId, 'c1')
  assert.equal(groupOf(preview(2)).parentId, 'b')
  assert.equal(groupOf(preview(3)).name, 'Local shadow', 'assignments prefer a declared local ref')
  assert.equal(groupOf(preview(4)).parentId, 'c1', 'parents prefer an exact stored ID')
  assert.deepEqual(members(preview(7)), ['s-7', 's-8'])
  assert.equal(groupOf(preview(7)).parentId, null)
  for (const id of [5, 6, 17]) assert.deepEqual(preview(id).target, { kind: 'existing', id: 'keep' })
  assert.deepEqual(preview(21).target, { kind: 'existing', id: 'c1' })
  for (const id of [9, 20]) {
    assert.equal(preview(id).target, null)
    assert.equal('reason' in preview(id), false)
  }
  assert.equal(preview(18).target, null)
  assert.equal(preview(18).pending, true)
  assert.equal(groupOf(preview(22)).parentId, null)
  assert.deepEqual(plan.warnings.filter(({ code }) => code === 'unknown-session').map(({ sessionId }) => sessionId), ['s-17', 's-18'])
  for (const { ref } of plan.groups) {
    assert.match(ref, /^[\x21-\x7e]{1,16}$/)
    assert.ok(!['c0', 'c1', 'c2', 'c3'].includes(ref))
  }
  assert.equal(new Set(plan.groups.map(({ ref }) => ref)).size, plan.groups.length)
  assert.equal(host.world.counters.streams, 24)

  const applied = await applyPreview(host, plan)
  assert.equal(applied.res.statusCode, 200)
  const { doc } = await host.store.peek()
  assert.equal(validateDoc(doc).ok, true)
  assert.deepEqual(applied.json.receipt.skipped, [])
  const owner = (id) => doc.groups.find(({ sessionIds }) => sessionIds.includes(`s-${id}`))
  assert.equal(owner(1).id, owner(19).id)
  assert.deepEqual([owner(1).name, owner(1).parentId], ['Review', 'c1'])
  assert.deepEqual([owner(2).name, owner(2).parentId], ['Review', 'b'])
  assert.notEqual(owner(2).id, owner(1).id)
  assert.equal(owner(7).id, owner(8).id)
  assert.equal(owner(7).parentId, null)
  for (const id of [5, 6, 17]) assert.equal(owner(id).id, 'keep')
  assert.equal(owner(21).id, 'c1')
  assert.equal(findArchiveViolation(host.baseDoc, doc), null)
  assert.deepEqual(host.commits, { count: 0, organize: 1 })
})

test('300 UUIDs and 150 Unicode group edits resume exactly and apply once', async (t) => {
  const ids = Array.from({ length: 300 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`)
  const groupName = (index, suffix = '整') => String.fromCharCode(0x4e00 + index) + suffix.repeat(79)
  const host = await makeMounted({
    sessions: ids.map((id) => session(id)),
    clusterReply: ({ sessions }) => {
      const indices = sessions.map(({ id }) => Math.floor(Number(id.slice(-12)) / 2))
      return { value: {
        groups: [...new Set(indices)].map((index) => ({ ref: `pair-${index}`, name: groupName(index), parentId: 'g-1' })),
        assignments: sessions.map(({ id }, index) => ({ sessionId: id, target: `pair-${indices[index]}`, confidence: 'high' })),
      } }
    },
  })
  t.after(host.cleanup)
  const before = await fs.readFile(host.temp.filePath)
  const { res, json: plan } = await planDeep(host, {}, { timeoutMs: 15_000 })
  assert.equal(res.statusCode, 200)
  assert.equal(plan.groups.length, 150)
  assert.equal(plan.items.length, 300)
  const edits = {
    groups: plan.groups.map((group, index) => ({ ...group, name: groupName(index, '新') })),
    items: plan.items.map((item) => editItem(item, { allowed: true })),
  }
  assert.ok(Buffer.byteLength(JSON.stringify(edits)) > MAX_ORGANIZE_BODY_BYTES)
  const saved = await saveEdits(host, plan, edits)
  assert.equal(saved.res.statusCode, 200, JSON.stringify(saved.json))
  assert.equal(saved.json.draftRevision, 1)
  assert.deepEqual(saved.json.edits, edits)
  const oversized = { ...edits, groups: [{ ...edits.groups[0], name: '整'.repeat(1024 * 1024) }] }
  const rejected = await saveEdits(host, plan, oversized)
  assert.equal(rejected.res.statusCode, 413)
  assert.equal(rejected.json.code, 'payload-too-large')
  assert.deepEqual(await fs.readFile(host.temp.filePath), before)

  await host.mounted.cleanup()
  const reopened = await mountRoutes({
    store: host.store, dir: host.temp.dir, filePath: host.temp.filePath, connection: openConnection(),
    services: makeServices(host.world, host.llm), organizeEnabled: true, now: () => host.world.clock.value,
  })
  t.after(() => reopened.cleanup())
  host.world.clock.value += 8 * 60 * 60 * 1000
  const restored = await getOrganizeRun(reopened, organizePaths.result, { profileId: 'default', runId: plan.runId })
  assert.equal(restored.res.statusCode, 200)
  assert.notEqual(restored.json.run.hostEpoch, plan.run.hostEpoch)
  assert.deepEqual(restored.json.edits, edits)
  assert.deepEqual(restored.json.items, plan.items)
  assert.deepEqual(restored.json.groups, plan.groups)
  assert.equal(host.world.counters.streams, 319)
  const applied = await applyPreview({ mounted: reopened }, restored.json)
  assert.equal(applied.res.statusCode, 200)
  assert.deepEqual(applied.json.receipt.skipped, [])
  assert.deepEqual(applied.json.receipt.applied.map(({ sessionId }) => sessionId), ids)
  const { doc } = await host.store.peek()
  assert.equal(validateDoc(doc).ok, true)
  assert.deepEqual(doc.groups.filter(({ parentId }) => parentId === 'g-1').map(({ name, sessionIds }) => [name, sessionIds]),
    Array.from({ length: 150 }, (_, index) => [groupName(index, '新'), ids.slice(index * 2, index * 2 + 2)]))
  assert.deepEqual(host.commits, { count: 0, organize: 1 })
  assert.equal(host.world.counters.streams, 319)
})

test('a truncated second cluster stops a deep run before more streams or any applicable result', async (t) => {
  const batches = []
  const host = await makeMounted({
    sessions: Array.from({ length: 53 }, (_, index) => session(`s-${index + 1}`)),
    clusterReply: ({ sessions }) => {
      batches.push(sessions.map(({ id }) => id))
      return batches.length === 2 ? { finish: 'max-tokens' } : undefined
    },
  })
  t.after(host.cleanup)
  const before = await fs.readFile(host.temp.filePath)
  const failed = await planDeep(host, { runId: 'cluster-truncation' })
  assert.equal(failed.json.run.state, 'failed')
  assert.deepEqual(failed.json.run.error, { code: 'organize-llm-failed', reason: 'truncated', stage: 'cluster' })
  assert.deepEqual(batches.map((ids) => ids.length), [16, 16])
  assert.equal(failed.json.run.usage.calls, 55)
  const result = await getOrganizeRun(host.mounted, organizePaths.result, { profileId: 'default', runId: 'cluster-truncation' })
  assert.equal(result.json.code, 'organize-run-not-ready')
  const replay = await postOrganize(host.mounted, organizePaths.start, failed.startInput)
  assert.equal(replay.json.run.state, 'failed')
  assert.equal(host.world.counters.streams, 55)
  assert.equal(host.commits.count, 0)
  assert.deepEqual(await fs.readFile(host.temp.filePath), before)
})

test('an exact Apply replay uses the same receipt without rereading native state', async (t) => {
  const host = await makeMounted()
  t.after(host.cleanup)
  const { json: plan } = await planQuick(host)
  const first = await applyPreview(host, plan)
  assert.equal(first.res.statusCode, 200)
  const counters = { ...host.world.counters }
  const second = await applyPreview(host, plan)
  assert.equal(second.res.statusCode, 200)
  assert.deepEqual(second.json, first.json)
  assert.match(first.json.receipt.applied[0].groupId, /^g-[0-9a-f]{12}$/)
  assert.deepEqual(host.world.counters, counters)
  assert.deepEqual(host.commits, { count: 0, organize: 1 })
})

test('a lost Apply response can be recovered by name and never binds later edits', async (t) => {
  const host = await makeMounted()
  t.after(host.cleanup)
  const { json: plan } = await planQuick(host)
  let undelivered
  const lost = makeResponse()
  lost.end = (chunk) => { undelivered = JSON.parse(chunk); lost.emit('close') }
  const first = await applyPreview(host, plan, {}, lost)
  assert.equal(first.res.statusCode, 200)
  assert.equal(first.json, undefined)
  const originalId = undelivered.receipt.applied[0].groupId
  const stored = await fs.readFile(host.temp.filePath)
  const counters = { ...host.world.counters }

  host.world.sessions[1].title = 'title after response loss'
  const changed = await saveEdits(host, plan, { groups: [{ ...plan.groups[0], name: 'New choice' }], items: [] })
  assert.equal(changed.res.statusCode, 409)
  const collision = await applyPreview(host, plan, { draftRevision: 1 })
  assert.equal(collision.json.code, 'organize-run-conflict')
  assert.equal('applyOutcome' in collision.json, false)
  assert.deepEqual((await applyPreview(host, plan)).json, undelivered)
  const query = { profileId: 'default', runId: plan.runId }
  assert.deepEqual((await getOrganizeRun(host.mounted, organizePaths.result, query)).json, undelivered)
  assert.equal(newGroupOf((await host.store.peek()).doc).id, originalId)
  assert.deepEqual(host.world.counters, counters)
  assert.deepEqual(host.commits, { count: 0, organize: 1 })
  assert.deepEqual(await fs.readFile(host.temp.filePath), stored)
})

test('candidate planner gives names that differ only at the length cap one canonical group ID', async (t) => {
  const host = await makeMounted()
  t.after(host.cleanup)
  const storedName = 'a'.repeat(79)
  const overlongName = 'a'.repeat(79) + ' b'
  const groups = [{ ref: 'n1', name: overlongName, parentId: 'g-1' }]
  const draft = applyBody(null, { groups })
  const { streams, prepares, listSessions } = host.world.counters
  const before = await fs.readFile(host.temp.filePath)
  const apply = async (body) => {
    const json = await prepared(host, body)
    assert.equal(json.baseRevision, draft.baseRevision)
    return json
  }
  const first = await apply(draft)
  const exact = await apply(draft)
  const equivalent = await apply({ ...draft, groups: [{ ...groups[0], name: storedName }] })
  const firstGroup = newGroupOf(first.doc)
  assert.equal(firstGroup.name, storedName)
  assert.equal(newGroupOf(equivalent.doc).name, storedName)
  assert.equal(firstGroup.parentId, 'g-1')
  assert.deepEqual(exact, first)
  assert.equal(newGroupOf(equivalent.doc).id, firstGroup.id, 'identical stored name and parent must allocate the same ID')
  assert.deepEqual(equivalent, first)

  const combined = await apply({ ...draft,
    groups: [...groups, { ref: 'alias', name: storedName, parentId: 'g-1' }, { ref: 'old-alias', name: storedName, parentId: 'g-1' }],
    assignments: [draft.assignments[0], { sessionId: 's-2', target: { kind: 'new', ref: 'old-alias' } }],
  })
  assert.equal(combined.doc.groups.length, 2, 'equivalent names in one candidate cannot create duplicate siblings')
  assert.deepEqual(combined.applied, first.applied, 'the legacy alias still reaches the first survivor')
  assert.deepEqual(combined.groups, first.groups)
  const otherParent = await apply({ ...draft, groups: [{ ...groups[0], name: storedName, parentId: null }] })
  assert.equal(newGroupOf(otherParent.doc).parentId, null)
  assert.notEqual(newGroupOf(otherParent.doc).id, firstGroup.id)

  assert.equal(host.world.counters.listSessions, listSessions)
  assert.equal(host.world.counters.streams, streams)
  assert.equal(host.world.counters.prepares, prepares)
  assert.equal(host.commits.count, 0)
  assert.deepEqual(await fs.readFile(host.temp.filePath), before)
})

test('candidate planner separates cap-equivalent new names by legalized parent', async (t) => {
  const parent = { id: 'g-parent', name: 'Parent', icon: 'folder', parentId: null, sessionIds: [] }
  const host = await makeMounted({ extraGroups: [parent] })
  t.after(host.cleanup)
  const storedName = 'b'.repeat(79)
  const groups = [
    { ref: 'n1', name: 'b'.repeat(79) + ' c', parentId: 'g-parent' },
    { ref: 'n2', name: storedName, parentId: null },
  ]
  const draft = applyBody(null, {
    groups, assignments: ['n1', 'n2'].map((ref, index) => ({ sessionId: `s-${index + 1}`, target: { kind: 'new', ref } })),
  })
  const before = await fs.readFile(host.temp.filePath)
  const counters = { ...host.world.counters }
  const apply = async (input) => {
    const json = await prepared(host, input)
    assert.equal(json.baseRevision, draft.baseRevision)
    assert.deepEqual(json.skipped, [])
    return json
  }
  const split = await apply(draft)
  assert.deepEqual(split.groups, [
    { ref: 'n1', name: storedName, parentId: 'g-parent', sessionIds: ['s-1'] },
    { ref: 'n2', name: storedName, parentId: null, sessionIds: ['s-2'] },
  ])
  const [child, root] = split.applied.map(({ groupId }) => split.doc.groups.find(({ id }) => id === groupId))
  assert.deepEqual([child.name, child.parentId, child.sessionIds], [storedName, 'g-parent', ['s-1']])
  assert.deepEqual([root.name, root.parentId, root.sessionIds], [storedName, null, ['s-2']])
  assert.notEqual(child.id, root.id)
  assert.deepEqual(await apply(draft), split)

  const repaired = await apply({ ...draft, groups: [{ ...groups[0], parentId: 'missing-parent' }, groups[1]] })
  assert.deepEqual(repaired.groups, [{ ref: 'n1', name: storedName, parentId: null, sessionIds: ['s-1', 's-2'] }])
  assert.deepEqual(repaired.applied.map(({ groupId }) => groupId), [root.id, root.id])
  assert.deepEqual(repaired.warnings, [{ code: 'parent-repaired', ref: 'n1' }, { code: 'merged-duplicate', ref: 'n2' }])

  const legacy = await apply({ ...draft, groups: [{ ...groups[0], name: storedName }, groups[1]] })
  assert.deepEqual(legacy.groups, [{ ref: 'n1', name: storedName, parentId: 'g-parent', sessionIds: ['s-1', 's-2'] }])
  assert.deepEqual(legacy.applied.map(({ groupId }) => groupId), [child.id, child.id], 'legacy equal normalized names still merge first-wins')
  assert.deepEqual(host.world.counters, { ...counters, listSessions: counters.listSessions })
  assert.equal(host.commits.count, 0)
  assert.deepEqual(await fs.readFile(host.temp.filePath), before)
})

test('candidate planner reuses an eligible stored sibling for a cap-only alias', async (t) => {
  const storedName = 'a'.repeat(79)
  const parent = { id: 'g-parent', name: 'Parent', icon: 'folder', parentId: null, sessionIds: [] }
  const existing = { id: 'g-existing', name: storedName, icon: 'folder', parentId: 'g-parent', sessionIds: [] }
  const sessions = ['s-1', 's-2', 's-3', 's-4'].map((id) => session(id))
  const host = await makeMounted({ extraGroups: [parent, existing], sessions })
  t.after(host.cleanup)
  const long = { ref: 'long', name: storedName + ' b', parentId: 'g-parent' }
  const short = { ref: 'short', name: storedName, parentId: 'g-parent' }
  const before = await fs.readFile(host.temp.filePath)
  const counters = { ...host.world.counters }
  const apply = async (groups, refs) => {
    const json = await prepared(host, applyBody(null, {
      groups, assignments: refs.map((ref, index) => ({ sessionId: sessions[index].id, target: { kind: 'new', ref } })),
    }))
    assert.equal(json.baseRevision, 1)
    assert.deepEqual(json.skipped, [])
    return json
  }
  const assertExisting = (result, ids) => {
    assert.deepEqual(result.applied, ids.map((sessionId) => ({ sessionId, groupId: 'g-existing' })))
    assert.deepEqual(result.groups, [])
    assert.equal(result.doc.groups.length, 3)
    assert.deepEqual(result.doc.groups.find(({ id }) => id === 'g-existing').sessionIds, ids)
  }
  const longOnly = await apply([long], ['long'])
  const shortOnly = await apply([short], ['short'])
  for (const result of [longOnly, shortOnly]) assertExisting(result, ['s-1'])
  assert.deepEqual(longOnly.doc, shortOnly.doc)
  assert.deepEqual(await apply([long], ['long']), longOnly)

  const mixed = await apply([long, short, { ...long, ref: 'long-alias' }, { ...short, ref: 'short-alias' }],
    ['long', 'short', 'long-alias', 'short-alias'])
  assertExisting(mixed, sessions.map(({ id }) => id))

  const collision = await apply([long, { ref: 'g-existing', name: 'New destination', parentId: null }], ['long', 'g-existing'])
  const unrelated = collision.doc.groups.find(({ name }) => name === 'New destination')
  assert.notEqual(unrelated.id, 'g-existing')
  assert.deepEqual(collision.applied, [{ sessionId: 's-1', groupId: 'g-existing' }, { sessionId: 's-2', groupId: unrelated.id }])

  const rootLong = { ...long, parentId: null }
  const otherParent = await apply([rootLong], ['long'])
  const root = otherParent.doc.groups.find(({ name, parentId }) => name === storedName && parentId === null)
  assert.notEqual(root.id, 'g-existing')
  assert.deepEqual(otherParent.applied, [{ sessionId: 's-1', groupId: root.id }])
  assert.deepEqual(otherParent.doc.groups.find(({ id }) => id === 'g-existing').sessionIds, [])
  assert.deepEqual(await apply([rootLong], ['long']), otherParent)
  assertExisting(await apply([{ ...short, parentId: null }], ['short']), ['s-1'])

  assert.deepEqual(host.world.counters, { ...counters, listSessions: counters.listSessions })
  assert.equal(host.commits.count, 0)
  assert.deepEqual(await fs.readFile(host.temp.filePath), before)
})

test('candidate planner keeps a legacy existing-ID chain separate from a cap-alias ref', async (t) => {
  const storedName = 'a'.repeat(79)
  const extraGroups = [
    { id: 'g-left', name: 'Left', parentId: null },
    { id: 'g-left-existing', name: storedName, parentId: 'g-left' },
    { id: 'g-right', name: 'Right', parentId: null },
    { id: 'g-right-existing', name: storedName, parentId: 'g-right' },
  ].map((group) => ({ ...group, icon: 'folder', sessionIds: [] }))
  const sessions = ['s-1', 's-2', 's-3'].map((id) => session(id))
  const host = await makeMounted({ extraGroups, sessions })
  t.after(host.cleanup)
  const groups = [
    { ref: 'g-left-existing', name: storedName + ' b', parentId: 'g-right' },
    { ref: 'short', name: storedName, parentId: 'g-left' },
    { ref: 'short-chain', name: storedName, parentId: 'g-left' },
  ]
  const draft = applyBody(null, {
    groups, assignments: groups.map(({ ref }, index) => ({ sessionId: sessions[index].id, target: { kind: 'new', ref } })),
  })
  const before = await fs.readFile(host.temp.filePath)
  const counters = { ...host.world.counters }
  const apply = async () => {
    const json = await prepared(host, draft)
    assert.equal(json.baseRevision, 1)
    return json
  }
  const result = await apply()
  assert.deepEqual(result.applied, [
    { sessionId: 's-1', groupId: 'g-right-existing' },
    { sessionId: 's-2', groupId: 'g-left-existing' },
    { sessionId: 's-3', groupId: 'g-left-existing' },
  ])
  assert.deepEqual(result.doc.groups.find(({ id }) => id === 'g-left-existing').sessionIds, ['s-2', 's-3'])
  assert.deepEqual(result.doc.groups.find(({ id }) => id === 'g-right-existing').sessionIds, ['s-1'])
  assert.deepEqual(result.groups, [])
  assert.deepEqual(result.skipped, [])
  assert.deepEqual(await apply(), result)
  assert.deepEqual(host.world.counters, { ...counters, listSessions: counters.listSessions })
  assert.equal(host.commits.count, 0)
  assert.deepEqual(await fs.readFile(host.temp.filePath), before)
})

for (const archivedByParent of [false, true]) {
  test(`candidate planner excludes a cap-equivalent ${archivedByParent ? 'effectively archived' : 'archived'} target`, async (t) => {
    const storedName = 'a'.repeat(79)
    const parent = { id: 'g-parent', name: 'Parent', icon: 'folder', parentId: null, sessionIds: [], archived: archivedByParent }
    const existing = { id: 'g-existing', name: storedName, icon: 'folder', parentId: 'g-parent', sessionIds: [], archived: !archivedByParent }
    const host = await makeMounted({ extraGroups: [parent, existing] })
    t.after(host.cleanup)
    const before = await fs.readFile(host.temp.filePath)
    const counters = { ...host.world.counters }
    const apply = async (name) => {
      const json = await prepared(host, applyBody(null, { groups: [{ ref: 'n1', name, parentId: 'g-parent' }] }))
      assert.deepEqual(json.skipped, [])
      assert.equal(findArchiveViolation(host.baseDoc, json.doc), null)
      assert.deepEqual(json.doc.groups.find(({ id }) => id === 'g-existing').sessionIds, [])
      assert.equal(json.applied.length, 2)
      assert.ok(json.applied.every(({ groupId }) => groupId !== 'g-existing'))
      assert.deepEqual(json.groups, [{ ref: 'n1', name: storedName, parentId: archivedByParent ? null : 'g-parent', sessionIds: ['s-1', 's-2'] }])
      return json
    }
    const longOnly = await apply(storedName + ' b')
    const shortOnly = await apply(storedName)
    assert.deepEqual(longOnly.doc, shortOnly.doc)
    assert.deepEqual(longOnly.applied, shortOnly.applied)
    assert.ok(shortOnly.warnings.some(({ code }) => code === 'archived-skip'))
    assert.deepEqual(host.world.counters, { ...counters, listSessions: counters.listSessions })
    assert.equal(host.commits.count, 0)
    assert.deepEqual(await fs.readFile(host.temp.filePath), before)
  })
}

test('deep Apply reconciles native archive, title and content changes after planning', async (t) => {
  const host = await makeMounted({ sessions: ['s-1', 's-2', 's-3', 's-4'].map((id) => session(id)) })
  t.after(host.cleanup)
  const { json: plan } = await planDeep(host)
  const { streams, prepares, listSessions } = host.world.counters
  host.world.archived.add('s-2')
  host.world.sessions[2].title = 'new title'
  host.world.sessions[3].revision += 1
  const result = await applyPreview(host, plan)
  assert.equal(result.res.statusCode, 200)
  assert.deepEqual(result.json.receipt.skipped, [
    { sessionId: 's-2', reason: 'archived', title: '标题-s-2' },
    { sessionId: 's-3', reason: 'titleChanged', title: '标题-s-3' },
    { sessionId: 's-4', reason: 'contentChanged', title: '标题-s-4' },
  ])
  assert.deepEqual(result.json.receipt.applied.map(({ sessionId }) => sessionId), ['s-1'])
  assert.deepEqual((await applyPreview(host, plan)).json, result.json)
  assert.equal(host.world.counters.listSessions, listSessions + 1)
  assert.equal(host.world.counters.streams, streams)
  assert.equal(host.world.counters.prepares, prepares)
  assert.deepEqual(host.commits, { count: 0, organize: 1 })
})

test('deep content change produces an enum receipt even for a native ID equal to an object property', async (t) => {
  const host = await makeMounted({ sessions: [session('__proto__'), session('s-2')] })
  t.after(host.cleanup)
  const { json: plan } = await planDeep(host)
  assert.equal(plan.items[0].sessionId, '__proto__')
  host.world.sessions[0].revision += 1
  const applied = await applyPreview(host, plan)
  assert.equal(applied.res.statusCode, 200)
  assert.deepEqual(applied.json.receipt.skipped, [{
    sessionId: '__proto__', reason: 'contentChanged', title: '标题-__proto__',
  }])
  const stored = await getOrganizeRun(host.mounted, organizePaths.result, { profileId: 'default', runId: plan.runId })
  assert.deepEqual(stored.json, applied.json)
})

test('allowing metadata changes does not restore eligibility for a native subagent', async (t) => {
  const host = await makeMounted()
  t.after(host.cleanup)
  const { json: plan } = await planQuick(host)
  host.world.sessions[1].origin = 'subagent'
  const saved = await saveEdits(host, plan, { groups: null, items: [editItem(plan.items[1], { allowed: true })] })
  assert.equal(saved.res.statusCode, 200)
  const applied = await applyPreview(host, { ...plan, ...saved.json })
  assert.equal(applied.res.statusCode, 200)
  assert.deepEqual(applied.json.receipt.applied.map(({ sessionId }) => sessionId), ['s-1'])
  assert.deepEqual(applied.json.receipt.skipped, [{ sessionId: 's-2', reason: 'removed', title: '标题-s-2' }])
})

test('a restored backup with the same revision and different content cannot be applied over', async (t) => {
  const host = await makeMounted()
  t.after(host.cleanup)
  const { json: plan } = await planQuick(host)
  const replacement = { ...(await host.store.peek()).doc, ungrouped: ['restored-backup-content'] }
  await fs.writeFile(host.temp.filePath, JSON.stringify(replacement))
  const before = await fs.readFile(host.temp.filePath)
  const result = await getOrganizeRun(host.mounted, organizePaths.result, { profileId: 'default', runId: plan.runId })
  assert.equal(result.res.statusCode, 200)
  assert.equal(result.json.code, 'organize-stale')
  assert.equal(result.json.editable, false)
  assert.deepEqual(result.json.items, plan.items)
  const rejected = await applyPreview(host, plan)
  assert.equal(rejected.res.statusCode, 409)
  assert.equal(rejected.json.code, 'organize-stale')
  assert.equal(rejected.json.docRevision, replacement.revision)
  assert.equal(rejected.json.applyOutcome, 'rejected')
  assert.equal(rejected.json.applyRevision, 1)
  assert.deepEqual((await applyPreview(host, plan)).json, rejected.json)
  assert.deepEqual(host.commits, { count: 0, organize: 0 })
  assert.deepEqual(await fs.readFile(host.temp.filePath), before)
})

test('the locked CAS checks a same-revision backup replacement after preparation', async (t) => {
  const host = await makeMounted()
  t.after(host.cleanup)
  const { json: plan } = await planQuick(host)
  const commit = host.store.commitOrganize
  const replacement = { ...(await host.store.peek()).doc, ungrouped: ['just-restored'] }
  const bytes = JSON.stringify(replacement)
  host.store.commitOrganize = async (input) => {
    await fs.writeFile(host.temp.filePath, bytes)
    return commit(input)
  }
  const { res, json } = await applyPreview(host, plan)
  assert.equal(res.statusCode, 409)
  assert.equal(json.code, 'organize-stale')
  assert.equal(json.applyOutcome, 'rejected')
  assert.equal(json.docRevision, replacement.revision)
  assert.deepEqual(host.commits, { count: 0, organize: 1 })
  assert.equal(await fs.readFile(host.temp.filePath, 'utf8'), bytes)
})

test('a document digest covers revision and array order while ignoring property insertion order', async () => {
  const { canonicalGroupDoc } = await import('../../src/core/organize-canonical.js')
  const { organizeDocDigest } = await import('../../src/host/organize-profile.js')
  const doc = { version: 1, revision: 2, groups: [], ungrouped: ['先', '后'] }
  const reordered = { ungrouped: doc.ungrouped, groups: doc.groups, revision: doc.revision, version: doc.version }
  assert.equal(canonicalGroupDoc(doc), canonicalGroupDoc(reordered))
  assert.notEqual(organizeDocDigest(doc), organizeDocDigest({ ...doc, revision: 3 }))
  assert.notEqual(organizeDocDigest(doc), organizeDocDigest({ ...doc, ungrouped: [...doc.ungrouped].reverse() }))
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonicalGroupDoc(doc)))
  assert.equal(Buffer.from(digest).toString('hex'), organizeDocDigest(doc))
})

test('an ambiguous document rename never re-enters CAS and explicit discard leaves the document intact', async (t) => {
  const notifications = []
  const host = await makeMounted({ changeHub: { publish: (...args) => notifications.push(args) } })
  t.after(host.cleanup)
  const { json: plan } = await planQuick(host)
  const rename = fs.rename
  t.mock.method(fs, 'rename', async (from, to) => {
    await rename(from, to)
    if (to === host.temp.filePath) throw Object.assign(new Error('lost rename ACK'), { code: 'EIO' })
  })
  syncBuiltinESMExports()
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports() })
  const first = await applyPreview(host, plan)
  assert.equal(first.res.statusCode, 409)
  assert.deepEqual(first.json, { ok: false, code: 'organize-apply-unknown', message: 'organize-apply-unknown',
    attemptId: 'apply-one', applyOutcome: 'unknown', applyRevision: 0 })
  assert.deepEqual((await applyPreview(host, plan)).json, first.json)
  const bytes = await fs.readFile(host.temp.filePath)
  assert.equal((await host.store.peek()).revision, 2)
  const latest = await getOrganizeRun(host.mounted, organizePaths.result, { profileId: 'default', runId: plan.runId })
  assert.equal(latest.json.run.state, 'apply-unknown')
  assert.equal(latest.json.editable, false)
  assert.deepEqual(latest.json.items, plan.items)
  assert.equal((await saveEdits(host, latest.json, { groups: null, items: [] })).res.statusCode, 409)
  const discarded = await postOrganize(host.mounted, organizePaths.cancel, releaseOrganizePreview(latest.json))
  assert.equal(discarded.res.statusCode, 200)
  assert.equal(discarded.json.run.state, 'closed')
  assert.deepEqual(await fs.readFile(host.temp.filePath), bytes)
  assert.deepEqual(host.commits, { count: 0, organize: 1 })
  assert.deepEqual(notifications, [])
})

test('a registry ABA before the document rename rejects the pinned store write', async (t) => {
  const home = await makeTempProfileHome()
  const manager = createTestProfileManager(home)
  const writer = createTestProfileManager(home)
  const world = makeWorld()
  const base = { version: 1, groups: [], ungrouped: [] }
  await manager.storeFor('default').commit(0, base)
  await manager.storeFor(PROFILE_ID).commit(0, base)
  assert.equal((await writer.registry.createProfile({ baseRevision: 0, id: PROFILE_ID, name: 'Other' })).kind, 'ok')
  assert.equal((await writer.registry.activateProfile({ id: 'default', expectedRegistryRevision: 1 })).kind, 'ok')
  const mounted = await mountRoutes({ profileManager: manager, connection: openConnection(),
    services: makeServices(world, makeFakeLlm(world)), organizeEnabled: true })
  t.after(async () => { await mounted.cleanup(); await home.cleanup() })
  const { json: plan } = await planQuick({ mounted })
  const copyFile = fs.copyFile
  const entered = Promise.withResolvers()
  const unblock = Promise.withResolvers()
  t.mock.method(fs, 'copyFile', async (from, to) => {
    if (from === manager.defaultFilePath && to === `${from}.bak`) {
      entered.resolve()
      await unblock.promise
    }
    return copyFile(from, to)
  })
  syncBuiltinESMExports()
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports() })
  const applying = applyPreview({ mounted }, plan)
  try {
    assert.equal(await Promise.race([entered.promise.then(() => true), applying.then(() => false)]), true)
    assert.equal((await writer.registry.activateProfile({ id: PROFILE_ID, expectedRegistryRevision: 2 })).kind, 'ok')
    assert.equal((await writer.registry.activateProfile({ id: 'default', expectedRegistryRevision: 3 })).kind, 'ok')
  } finally { unblock.resolve() }
  const rejected = await applying
  assert.equal(rejected.res.statusCode, 409)
  assert.equal(rejected.json.code, 'organize-stale')
  const replay = await applyPreview({ mounted }, plan)
  assert.equal(replay.json.applyOutcome, 'rejected')
  assert.equal(replay.json.attemptId, 'apply-one')
  assert.equal(replay.json.applyRevision, 1)
  assert.equal((await manager.peekFor('default')).revision, 1)
  assert.equal((await manager.peekFor(PROFILE_ID)).revision, 1)
})

for (const change of ['native archive during baseline', 'stale discard', 'disable', 'managed commit', 'profile ABA']) {
  test(`Apply fences ${change} while a native metadata read is pending`, async (t) => {
    const home = await makeTempProfileHome()
    const manager = createTestProfileManager(home)
    const writer = createTestProfileManager(home)
    const world = makeWorld()
    const services = makeServices(world, makeFakeLlm(world))
    const base = { version: 1, groups: [], ungrouped: [] }
    await writer.storeFor('default').commit(0, base)
    await writer.storeFor(PROFILE_ID).commit(0, base)
    assert.equal((await writer.registry.createProfile({ baseRevision: 0, id: PROFILE_ID, name: 'Other' })).kind, 'ok')
    assert.equal((await writer.registry.activateProfile({ id: 'default', expectedRegistryRevision: 1 })).kind, 'ok')
    let enabled = true
    const mounted = await mountRoutes({ profileManager: manager, connection: openConnection(), services, organizeEnabled: () => enabled })
    t.after(async () => { await mounted.cleanup(); await home.cleanup() })
    const { json: plan } = await planQuick({ mounted })
    const entered = Promise.withResolvers()
    const unblock = Promise.withResolvers()
    const listSessions = services.sessionQuery.listSessions
    services.sessionQuery.listSessions = async () => {
      entered.resolve()
      await unblock.promise
      return listSessions()
    }
    const pending = applyPreview({ mounted }, plan)
    let discard
    try {
      assert.equal(await Promise.race([entered.promise.then(() => true), pending.then(() => false)]), true)
      const status = await getOrganizeRun(mounted, organizePaths.status, { profileId: 'default', runId: plan.runId })
      assert.equal(status.json.run.state, 'applying')
      assert.equal(status.json.run.attemptId, 'apply-one')
      if (change === 'stale discard') {
        discard = postOrganize(mounted, organizePaths.cancel, releaseOrganizePreview(plan))
      } else if (change === 'disable') {
        enabled = false
      } else if (change === 'managed commit') {
        assert.equal((await writer.storeFor('default').commit(1, { ...base, ungrouped: ['winning'] })).kind, 'ok')
      } else if (change === 'profile ABA') {
        assert.equal((await writer.registry.activateProfile({ id: PROFILE_ID, expectedRegistryRevision: 2 })).kind, 'ok')
        assert.equal((await writer.registry.activateProfile({ id: 'default', expectedRegistryRevision: 3 })).kind, 'ok')
      } else {
        world.archived.add('s-2')
      }
    } finally { unblock.resolve() }
    const result = await pending
    const stored = await manager.peekFor('default')
    if (change === 'native archive during baseline' || change === 'stale discard') {
      assert.equal(result.res.statusCode, 200)
      assert.equal(stored.revision, 2)
      if (discard) {
        assert.equal((await discard).json.code, 'organize-run-conflict')
        assert.equal(result.json.receipt.applied.length, 2)
      } else {
        assert.deepEqual(result.json.receipt.applied.map(({ sessionId }) => sessionId), ['s-1'])
        assert.deepEqual(result.json.receipt.skipped, [{ sessionId: 's-2', reason: 'archived', title: '标题-s-2' }])
      }
    } else {
      assert.equal(result.json.code, change === 'disable' ? 'organize-disabled' : 'organize-stale')
      assert.equal('doc' in result.json, false)
      assert.deepEqual(stored.doc.groups, [])
      assert.equal(stored.revision, change === 'managed commit' ? 2 : 1)
    }
    assert.equal(world.counters.streams, 1)
  })
}

test('profile, epoch and plan mismatches do not acknowledge an attempt; a wrong base does', async (t) => {
  const host = await makeMounted()
  t.after(host.cleanup)
  const { json: plan } = await planQuick(host)
  for (const [overrides, code] of [
    [{ profileId: 'p-other' }, 'organize-stale'], [{ hostEpoch: 'old' }, 'organize-run-conflict'],
    [{ planId: 'other' }, 'organize-run-conflict'],
  ]) {
    const mismatch = await applyPreview(host, plan, overrides)
    assert.equal(mismatch.res.statusCode, 409)
    assert.equal(mismatch.json.code, code)
    assert.equal('applyOutcome' in mismatch.json, false)
    assert.equal('docRevision' in mismatch.json, false)
  }
  const rejected = await applyPreview(host, plan, { baseRevision: 0 })
  assert.deepEqual(rejected.json, { ok: false, code: 'organize-stale', message: 'organize-stale', draftRevision: 0,
    applyOutcome: 'rejected', attemptId: 'apply-one', applyRevision: 1 })
  assert.deepEqual((await applyPreview(host, plan, { baseRevision: 0 })).json, rejected.json)
  assert.equal((await applyPreview(host, plan)).json.code, 'organize-run-conflict')
  assert.deepEqual(host.commits, { count: 0, organize: 0 })
})

test('a document revision that moved after planning makes the plan stale', async (t) => {
  const host = await makeMounted()
  t.after(host.cleanup)
  const { json: plan } = await planQuick(host)
  await host.store.commit(1, { version: 1, groups: [], ungrouped: [] })
  const { res, json } = await applyPreview(host, plan)
  assert.equal(res.statusCode, 409)
  assert.equal(json.code, 'organize-stale')
  assert.equal(json.docRevision, 2)
  assert.equal(json.applyOutcome, 'rejected')
  assert.deepEqual(host.commits, { count: 1, organize: 0 })
})

test('missing registry and document authorize a read-only default without healing; bad registries fail closed', async (t) => {
  const home = await makeTempProfileHome()
  const manager = createTestProfileManager(home)
  manager.activeId = () => { throw new Error('the organizer must use a read-only registry peek') }
  const world = makeWorld()
  const mounted = await mountRoutes({ profileManager: manager, connection: openConnection(),
    services: makeServices(world, makeFakeLlm(world)), organizeEnabled: true })
  t.after(async () => { await mounted.cleanup(); await home.cleanup() })
  const price = await estimateOrganizeRun(mounted)
  assert.equal(price.res.statusCode, 200)
  assert.equal(world.counters.streams, 0)
  const { json: plan } = await planQuick({ mounted })
  assert.equal(plan.snapshot.docRevision, 0)
  assert.equal(plan.editable, true)
  for (const path of [manager.defaultFilePath, manager.registryFilePath]) await assert.rejects(fs.readFile(path), { code: 'ENOENT' })
  for (const bytes of ['{corrupt', '{"version":99,"revision":100,"activeId":"default","profiles":[]}']) {
    await fs.writeFile(manager.registryFilePath, bytes)
    const result = await getOrganizeRun(mounted, organizePaths.result, { profileId: 'default', runId: plan.runId })
    assert.equal(result.res.statusCode, 409)
    assert.equal(result.json.reason, 'profile-unavailable')
    assert.equal('items' in result.json, false)
    const blocked = await applyPreview({ mounted }, plan)
    assert.equal(blocked.json.reason, 'profile-unavailable')
    assert.equal('attemptId' in blocked.json, false)
    assert.equal(await fs.readFile(manager.registryFilePath, 'utf8'), bytes)
    await assert.rejects(fs.readFile(manager.defaultFilePath), { code: 'ENOENT' })
  }
  assert.equal(world.counters.streams, 1)
})

test('foreign active profile cannot see a durable preview or its later receipt', async (t) => {
  const home = await makeTempProfileHome()
  const manager = createTestProfileManager(home)
  const world = makeWorld()
  const mounted = await mountRoutes({ profileManager: manager, connection: openConnection(),
    services: makeServices(world, makeFakeLlm(world)), organizeEnabled: true })
  t.after(async () => { await mounted.cleanup(); await home.cleanup() })
  const { json: plan } = await planQuick({ mounted })
  assert.equal(plan.editable, true)
  assert.equal((await manager.registry.createProfile({ baseRevision: 0, id: PROFILE_ID, name: 'Other' })).kind, 'ok')
  const unopened = await getOrganizeRun(mounted, organizePaths.status, { profileId: PROFILE_ID })
  assert.equal(unopened.json.reason, 'profile-unavailable')
  assert.equal((await manager.peekFor(PROFILE_ID)).kind, 'missing')
  await manager.storeFor(PROFILE_ID).commit(0, { version: 1, groups: [], ungrouped: [] })
  const busy = await getOrganizeRun(mounted, organizePaths.status, { profileId: PROFILE_ID })
  assert.deepEqual(busy.json, { ok: false, code: 'organize-run-busy', message: 'organize-run-busy' })
  const foreign = { profileId: PROFILE_ID, runId: plan.runId }
  const hidden = await getOrganizeRun(mounted, organizePaths.result, foreign)
  assert.equal(hidden.json.code, 'organize-run-not-found')
  const inactive = await getOrganizeRun(mounted, organizePaths.result, { ...foreign, profileId: 'default' })
  assert.equal(inactive.json.code, 'organize-stale')
  assert.equal('items' in inactive.json, false)
  const price = await estimateOrganizeRun(mounted, { profileId: PROFILE_ID, runId: 'foreign-run' })
  assert.equal(price.res.statusCode, 200)
  const blocked = await postOrganize(mounted, organizePaths.start, {
    profileId: PROFILE_ID, runId: 'foreign-run', ticket: price.json.admission.token,
    confirmDeep: false, allowOverLimit: false,
  })
  assert.equal(blocked.json.code, 'organize-run-busy')
  assert.equal('run' in blocked.json, false)

  assert.equal((await manager.registry.activateProfile({ id: 'default', expectedRegistryRevision: 1 })).kind, 'ok')
  const applied = await applyPreview({ mounted }, plan)
  assert.equal(applied.res.statusCode, 200)
  assert.equal(applied.json.receipt.afterRevision, 1)
  assert.equal((await manager.registry.activateProfile({ id: PROFILE_ID, expectedRegistryRevision: 2 })).kind, 'ok')
  assert.equal((await getOrganizeRun(mounted, organizePaths.result, foreign)).json.code, 'organize-run-not-found')
  const discover = await getOrganizeRun(mounted, organizePaths.status, { profileId: PROFILE_ID })
  assert.equal(discover.json.run, null)
  assert.equal((await manager.peekFor(PROFILE_ID)).revision, 1)
  assert.equal(world.counters.streams, 1)
})

test('v1 cancellation cannot drop a ready plan; explicit v2 release revokes it', async (t) => {
  const host = await makeMounted()
  t.after(host.cleanup)
  const { json: plan } = await planQuick(host)
  const cancelled = await post(host.mounted, ORGANIZE_CANCEL_PATH, { planId: plan.planId })
  assert.equal(cancelled.json.code, 'organize-client-refresh-required')
  const query = { profileId: 'default', runId: plan.runId }
  assert.equal((await getOrganizeRun(host.mounted, organizePaths.result, query)).json.editable, true)
  const released = await postOrganize(host.mounted, ORGANIZE_CANCEL_PATH, releaseOrganizePreview(plan))
  assert.equal(released.json.run.state, 'closed')
  assert.equal((await applyPreview(host, plan)).json.code, 'organize-run-conflict')
  assert.deepEqual(host.commits, { count: 0, organize: 0 })
})

for (const firstRead of ['apply', 'result']) {
  test(`time jump and rollback leave ${firstRead} available for a durable preview`, async (t) => {
    const host = await makeMounted()
    t.after(host.cleanup)
    const { json: plan } = await planQuick(host)
    const query = { profileId: 'default', runId: plan.runId }
    assert.equal(plan.run.expiresAt, null)
    host.world.clock.value += 10 * 60 * 60 * 1000
    if (firstRead === 'result') {
      const restored = await getOrganizeRun(host.mounted, organizePaths.result, query)
      assert.deepEqual(restored.json.items, plan.items)
      assert.equal(restored.json.editable, true)
    }
    const success = await applyPreview(host, plan)
    assert.equal(success.res.statusCode, 200)
    host.world.clock.value = NOW
    assert.deepEqual((await getOrganizeRun(host.mounted, organizePaths.result, query)).json, success.json)
    assert.deepEqual((await applyPreview(host, plan)).json, success.json)
    assert.deepEqual(host.commits, { count: 0, organize: 1 })
  })
}

for (const { gate, alias } of [
  { gate: 'document peek after capture' },
  { gate: 'final active profile check' },
  { gate: 'document peek after capture', alias: true },
]) {
  test(`managed commit ${alias ? 'through a directory alias ' : ''}during ${gate} blocks stale Apply`, async (t) => {
    const home = await makeTempProfileHome()
    const manager = createTestProfileManager(home)
    const aliasDir = join(home.dir, 'storage-alias')
    if (alias) await fs.symlink(home.storageDir, aliasDir, process.platform === 'win32' ? 'junction' : 'dir')
    // Use an independent managed writer instance, not the reader's object.
    const writer = createTestProfileManager(home, alias ? { storageDir: aliasDir } : undefined)
    const world = makeWorld()
    const mounted = await mountRoutes({ profileManager: manager, connection: openConnection(),
      services: makeServices(world, makeFakeLlm(world)), organizeEnabled: true })
    const writerMount = await mountRoutes({ profileManager: writer, connection: openConnection() })
    t.after(async () => { await mounted.cleanup(); await writerMount.cleanup(); await home.cleanup() })
    const commit = (baseRevision, doc) => post(writerMount, COMMIT_PATH, { baseRevision, doc, profileId: 'default' })
    const base = { version: 1, groups: [], ungrouped: [] }
    assert.equal((await commit(0, base)).res.statusCode, 200)
    const plan = await planQuick({ mounted })
    assert.equal(plan.res.statusCode, 200)
    const issuedBeforeUpgrade = (await manager.peekFor('default')).doc
    assert.equal(issuedBeforeUpgrade.revision, 1)

    const captured = Promise.withResolvers()
    const released = Promise.withResolvers()
    if (gate === 'document peek after capture') {
      const peek = manager.peekFor
      manager.peekFor = async (id) => {
        const snapshot = await peek(id)
        captured.resolve()
        await released.promise
        return snapshot
      }
    } else {
      const peekRegistry = manager.peekRegistry
      let reads = 0
      manager.peekRegistry = async () => {
        const snapshot = await peekRegistry()
        if (++reads === 2) { captured.resolve(); await released.promise }
        return snapshot
      }
    }
    const replay = applyPreview({ mounted }, plan.json)
    try {
      // Don't leave a blocked fixture if the handler failed before the barrier.
      assert.equal(await Promise.race([captured.promise.then(() => true), replay.then(() => false)]), true)
      const winning = await commit(1, { ...base, ungrouped: ['managed'] })
      assert.equal(winning.res.statusCode, 200)
      assert.equal(winning.json.revision, 2)
    } finally {
      released.resolve()
    }
    const stale = await replay
    const rejected = await commit(issuedBeforeUpgrade.revision, issuedBeforeUpgrade)
    assert.equal(rejected.res.statusCode, 409, 'existing CAS rejects the already issued candidate')
    assert.equal(rejected.json.code, 'conflict')
    assert.deepEqual((await writer.peekFor('default')).doc.ungrouped, ['managed'])
    assert.equal(stale.res.statusCode, 409)
    assert.equal(stale.json.code, 'organize-stale')
    assert.equal('doc' in stale.json, false)
  })
}

for (const phase of ['initial document read', 'model metadata read']) {
  test(`v2 estimate rejects a profile switch during the ${phase} without issuing admission`, async (t) => {
    const home = await makeTempProfileHome()
    const manager = createTestProfileManager(home)
    const writer = createTestProfileManager(home)
    const world = makeWorld()
    const llm = makeFakeLlm(world)
    const base = { version: 1, groups: [], ungrouped: [] }
    await manager.storeFor('default').save(base)
    await writer.storeFor(PROFILE_ID).save({ ...base, groups: [{ id: 'other', name: 'Other', icon: 'folder', parentId: null, sessionIds: [] }] })
    assert.equal((await writer.registry.createProfile({ baseRevision: 0, id: PROFILE_ID, name: 'Other' })).kind, 'ok')
    assert.equal((await writer.registry.activateProfile({ id: 'default', expectedRegistryRevision: 1 })).kind, 'ok')
    const mounted = await mountRoutes({ profileManager: manager, connection: openConnection(),
      services: makeServices(world, llm), organizeEnabled: true })
    t.after(async () => { await mounted.cleanup(); await home.cleanup() })
    const estimate = () => estimateOrganizeRun(mounted)
    const control = await estimate()
    assert.equal(control.res.statusCode, 200)
    assert.equal(control.json.counts.groups, 0)
    assert.equal(typeof control.json.admission.token, 'string')
    const captured = Promise.withResolvers()
    const unblock = Promise.withResolvers()
    const deferRead = (read) => async (...args) => {
      const sampled = await read(...args)
      captured.resolve()
      await unblock.promise
      return sampled
    }
    if (phase === 'initial document read') manager.peekFor = deferRead(manager.peekFor)
    else llm.prepareCall = deferRead(llm.prepareCall)
    const pending = estimate()
    try {
      assert.equal(await Promise.race([captured.promise.then(() => true), pending.then(() => false)]), true)
      assert.equal((await writer.registry.activateProfile({ id: PROFILE_ID, expectedRegistryRevision: 2 })).kind, 'ok')
    } finally {
      unblock.resolve()
    }
    const rejected = await pending
    assert.equal(world.counters.streams, 0)
    assert.equal((await fs.readdir(home.storageDir)).filter((name) => name.startsWith('organize-run-claim-')).length, 1)
    assert.equal(rejected.res.statusCode, 409)
    assert.equal(rejected.json.code, 'organize-stale')
    assert.equal('admission' in rejected.json || 'counts' in rejected.json, false)
  })
}

for (const profileABA of [false, true]) {
  test(`review fix: held capability probe rejects ${profileABA ? 'profile ABA' : 'mixed profile'} and does not poison cache`, async (t) => {
    const home = await makeTempProfileHome()
    const manager = createTestProfileManager(home)
    const writer = createTestProfileManager(home)
    const world = makeWorld()
    const llm = makeFakeLlm(world)
    const base = { version: 1, groups: [], ungrouped: [] }
    await manager.storeFor('default').save(base)
    await writer.storeFor(PROFILE_ID).save({ ...base, groups: [{ id: 'other', name: 'Other', icon: 'folder', parentId: null, sessionIds: [] }] })
    assert.equal((await writer.registry.createProfile({ baseRevision: 0, id: PROFILE_ID, name: 'Other' })).kind, 'ok')
    assert.equal((await writer.registry.activateProfile({ id: 'default', expectedRegistryRevision: 1 })).kind, 'ok')
    const entered = Promise.withResolvers()
    const unblock = Promise.withResolvers()
    const services = makeServices(world, llm)
    const listModels = llm.listModels
    llm.listModels = async (...args) => {
      llm.listModels = listModels
      entered.resolve()
      await unblock.promise
      return listModels(...args)
    }
    const mounted = await mountRoutes({ profileManager: manager, connection: openConnection(), services, organizeEnabled: true })
    t.after(async () => { await mounted.cleanup(); await home.cleanup() })
    const read = () => mounted.call('/dsh-session-grove/organize/status', makeRequest({ method: 'GET' }))
    const pending = read()
    try {
      assert.equal(await Promise.race([entered.promise.then(() => true), pending.then(() => false)]), true)
      assert.equal((await writer.registry.activateProfile({ id: PROFILE_ID, expectedRegistryRevision: 2 })).kind, 'ok')
      if (profileABA) assert.equal((await writer.registry.activateProfile({ id: 'default', expectedRegistryRevision: 3 })).kind, 'ok')
    } finally { unblock.resolve() }
    const rejected = await pending
    if (!profileABA) assert.equal((await writer.registry.activateProfile({ id: 'default', expectedRegistryRevision: 3 })).kind, 'ok')
    assert.equal(rejected.res.statusCode, 409)
    assert.equal(rejected.json.code, 'organize-stale')
    assert.equal('counts' in rejected.json, false)
    const current = await read()
    assert.equal(current.res.statusCode, 200)
    assert.equal(current.json.counts.groups, 0)
    assert.equal(world.counters.streams, 0)
  })
}

test('result rejects an overlapping managed profile switch even after the same profile is active again', async (t) => {
  const home = await makeTempProfileHome()
  const manager = createTestProfileManager(home)
  const writer = createTestProfileManager(home)
  const world = makeWorld()
  await manager.storeFor('default').commit(0, { version: 1, groups: [], ungrouped: [] })
  assert.equal((await writer.registry.createProfile({ baseRevision: 0, id: PROFILE_ID, name: 'Other' })).kind, 'ok')
  assert.equal((await writer.registry.activateProfile({ id: 'default', expectedRegistryRevision: 1 })).kind, 'ok')
  const mounted = await mountRoutes({ profileManager: manager, connection: openConnection(),
    services: makeServices(world, makeFakeLlm(world)), organizeEnabled: true })
  t.after(async () => { await mounted.cleanup(); await home.cleanup() })
  const plan = await planQuick({ mounted })
  assert.equal(plan.res.statusCode, 200)
  const captured = Promise.withResolvers()
  const unblock = Promise.withResolvers()
  const peekRegistry = manager.peekRegistry
  manager.peekRegistry = async () => {
    const snapshot = await peekRegistry()
    captured.resolve()
    await unblock.promise
    return snapshot
  }
  const result = getOrganizeRun(mounted, organizePaths.result, { profileId: 'default', runId: plan.json.runId })
  try {
    assert.equal(await Promise.race([captured.promise.then(() => true), result.then(() => false)]), true)
    assert.equal((await writer.registry.activateProfile({ id: PROFILE_ID, expectedRegistryRevision: 2 })).kind, 'ok')
    assert.equal((await writer.registry.activateProfile({ id: 'default', expectedRegistryRevision: 3 })).kind, 'ok')
  } finally {
    unblock.resolve()
  }
  const response = await result
  assert.equal(response.res.statusCode, 409)
  assert.equal(response.json.code, 'organize-stale')
  assert.equal('planId' in response.json, false)
})

test('result fails closed while a managed CAS is still in flight and has not changed the visible revision', async (t) => {
  const host = await makeMounted()
  t.after(host.cleanup)
  const plan = await planQuick(host)
  assert.equal(plan.res.statusCode, 200)
  const entered = Promise.withResolvers()
  const unblock = Promise.withResolvers()
  const rename = fs.rename
  t.mock.method(fs, 'rename', async (from, to) => {
    if (to === host.temp.filePath) { entered.resolve(); await unblock.promise }
    return rename(from, to)
  })
  syncBuiltinESMExports()
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports() })
  const writing = post(host.mounted, COMMIT_PATH, { profileId: 'default', baseRevision: 1, doc: host.baseDoc })
  try {
    assert.equal(await Promise.race([entered.promise.then(() => true), writing.then(() => false)]), true)
    assert.equal((await host.store.peek()).revision, 1)
    const response = await getOrganizeRun(host.mounted, organizePaths.result, { profileId: 'default', runId: plan.json.runId })
    assert.equal(response.res.statusCode, 200)
    assert.equal(response.json.code, 'organize-stale')
    assert.equal(response.json.editable, false)
    assert.equal(response.json.planId, plan.json.planId)
  } finally {
    unblock.resolve()
    assert.equal((await writing).res.statusCode, 200)
  }
})

test('a managed commit during the final baseline prevents ready activation', async (t) => {
  const home = await makeTempProfileHome()
  const manager = createTestProfileManager(home)
  const writer = createTestProfileManager(home)
  const world = makeWorld()
  const base = { version: 1, groups: [], ungrouped: [] }
  await manager.storeFor('default').commit(0, base)
  const mounted = await mountRoutes({ profileManager: manager, connection: openConnection(),
    services: makeServices(world, makeFakeLlm(world)), organizeEnabled: true })
  t.after(async () => { await mounted.cleanup(); await home.cleanup() })
  const captured = Promise.withResolvers()
  const unblock = Promise.withResolvers()
  const query = { profileId: 'default', runId: 'stale-before-ready' }
  const peek = manager.peekFor
  let validationReads = 0
  manager.peekFor = async (id) => {
    const snapshot = await peek(id)
    const status = await getOrganizeRun(mounted, organizePaths.status, query)
    if (status.json.run?.stage === 'validate' && ++validationReads === 2) {
      captured.resolve()
      await unblock.promise
    }
    return snapshot
  }
  const running = planQuick({ mounted }, query)
  try {
    assert.equal(await Promise.race([captured.promise.then(() => true), running.then(() => false)]), true)
    assert.equal((await writer.storeFor('default').commit(1, { ...base, ungrouped: ['winning'] })).kind, 'ok')
  } finally {
    unblock.resolve()
  }
  await running
  const settled = await getOrganizeRun(mounted, organizePaths.status, query)
  assert.equal(settled.json.run.state, 'failed')
  assert.equal(settled.json.run.error.code, 'organize-stale')
  assert.equal((await getOrganizeRun(mounted, organizePaths.result, query)).json.code, 'organize-run-not-ready')
  assert.equal(world.counters.streams, 1)
})

/* --------------------------------------------------- forged-body guard (R8) */

test('draft refuses invented and duplicate candidates before document application', async (t) => {
  const host = await makeMounted()
  t.after(host.cleanup)
  const { json: plan } = await planQuick(host)
  const item = editItem(plan.items[0], { target: { kind: 'existing', id: 'g-1' } })
  for (const items of [[item, { ...item, sessionId: 's-ghost' }], [item, item]]) {
    const saved = await saveEdits(host, plan, { groups: null, items })
    assert.equal(saved.res.statusCode, 422)
    assert.equal(saved.json.reason, 'edits')
  }
  const result = await getOrganizeRun(host.mounted, organizePaths.result, { profileId: 'default', runId: plan.runId })
  assert.deepEqual(result.json.edits, { groups: null, items: [] })
  assert.equal((await host.store.peek()).revision, 1)
  assert.deepEqual(host.commits, { count: 0, organize: 0 })
})

test('unknown existing targets and undeclared new targets cannot enter an acknowledged draft', async (t) => {
  const host = await makeMounted()
  t.after(host.cleanup)
  const { json: plan } = await planQuick(host)
  for (const target of [{ kind: 'existing', id: 'g-404' }, { kind: 'new', ref: 'n-missing' }]) {
    const edited = await saveEdits(host, plan, { groups: null, items: [editItem(plan.items[0], { target })] })
    assert.equal(edited.res.statusCode, 422)
    assert.equal(edited.json.reason, 'edits')
  }
  assert.equal(newGroupOf((await host.store.peek()).doc), undefined)
  assert.deepEqual(host.commits, { count: 0, organize: 0 })
})

for (const [mode, reason, change] of [
  ['quick', 'titleChanged', (entry) => { entry.title = '改过的标题' }],
  ['deep', 'contentChanged', (entry) => { entry.sizeBytes += 400 }],
]) {
  for (const allow of [false, true]) {
    test(`${mode} Apply ${allow ? 'honors explicitly allowed' : 'skips'} ${reason}`, async (t) => {
      const host = await makeMounted()
      t.after(host.cleanup)
      let { json: plan } = await (mode === 'quick' ? planQuick(host) : planDeep(host))
      change(host.world.sessions[1])
      if (allow) {
        const saved = await saveEdits(host, plan, { groups: null, items: [editItem(plan.items[1], { allowed: true })] })
        assert.equal(saved.res.statusCode, 200)
        plan = { ...plan, ...saved.json }
      }
      const { res, json } = await applyPreview(host, plan)
      assert.equal(res.statusCode, 200)
      assert.deepEqual(json.receipt.applied.map(({ sessionId }) => sessionId), allow ? ['s-1', 's-2'] : ['s-1'])
      assert.deepEqual(json.receipt.skipped, allow ? [] : [{ sessionId: 's-2', reason, title: '标题-s-2' }])
      assert.equal(host.commits.organize, 1)
    })
  }
}

for (const reason of ['removed', 'archived']) {
  test(`a newly ${reason} session is skipped at Apply`, async (t) => {
    const host = await makeMounted()
    t.after(host.cleanup)
    const { json: plan } = await planQuick(host)
    if (reason === 'removed') host.world.sessions = host.world.sessions.filter(({ id }) => id !== 's-2')
    else host.world.archived.add('s-2')
    const { res, json } = await applyPreview(host, plan)
    assert.equal(res.statusCode, 200)
    assert.deepEqual(json.receipt.skipped, [{ sessionId: 's-2', reason, title: '标题-s-2' }])
    assert.deepEqual(json.receipt.applied.map(({ sessionId }) => sessionId), ['s-1'])
  })
}

test('pure Apply keeps a persisted ID distinct from an equally spelled fresh ref', () => {
  const storedName = 'a'.repeat(79)
  const doc = { version: 1, revision: 1, groups: [
    { id: 'g-existing', name: storedName, icon: 'folder', parentId: null, sessionIds: [] },
  ], ungrouped: [] }
  const before = structuredClone(doc)
  const groups = [
    { ref: 'g-existing', name: 'Independent', parentId: null },
    { ref: 'legacy', name: storedName, parentId: null },
    { ref: 'cap', name: storedName + ' b', parentId: null },
  ]
  const allocated = []
  const result = buildApplyPlan({
    doc, groups,
    assignments: ['legacy', 'cap', 'g-existing'].map((ref, index) => ({ sessionId: `s-${index + 1}`, target: { kind: 'new', ref } })),
    allocateGroupId: (target) => { allocated.push(target); return 'g-fresh' },
  })
  assert.deepEqual(result.applied, [
    { sessionId: 's-1', groupId: 'g-existing' },
    { sessionId: 's-2', groupId: 'g-existing' },
    { sessionId: 's-3', groupId: 'g-fresh' },
  ])
  assert.deepEqual(allocated, [{ name: 'Independent', parentId: null }])
  assert.deepEqual(result.doc.groups.map(({ id, sessionIds }) => [id, sessionIds]), [
    ['g-existing', ['s-1', 's-2']], ['g-fresh', ['s-3']],
  ])
  assert.deepEqual(doc, before)
})

test('the pure reconciliation matrix classifies grouped/archived/changed sessions once', () => {
  const snapshot = {
    mode: 'quick',
    sessions: [
      { id: 's-grouped', title: 'a', fingerprint: 'a' },
      { id: 's-archived', title: 'b', fingerprint: 'b' },
      { id: 's-unchanged', title: 'c', fingerprint: 'c' },
      { id: 's-changed', title: 'd', fingerprint: 'd' },
      { id: 's-removed', title: 'e', fingerprint: 'e' },
    ],
  }
  const current = new Map([
    ['s-grouped', { exists: true, groupId: 'g-1', archived: false, title: 'a', fingerprint: 'a' }],
    ['s-archived', { exists: true, groupId: null, archived: true, title: 'b', fingerprint: 'b' }],
    ['s-unchanged', { exists: true, groupId: null, archived: false, title: 'c', fingerprint: 'c' }],
    ['s-changed', { exists: true, groupId: null, archived: false, title: 'CHANGED', fingerprint: 'd' }],
  ])
  const result = reconcile({ snapshot, current, allowChanged: [] })
  assert.deepEqual(result.groupedElsewhere, ['s-grouped'])
  assert.deepEqual(result.archived, ['s-archived'])
  assert.deepEqual(result.unchanged, ['s-unchanged'])
  assert.deepEqual(result.changed, ['s-changed'])
  assert.deepEqual(result.removed, ['s-removed'])
  assert.equal(result.changedReasons['s-changed'], 'titleChanged')

  const built = buildApplyPlan({
    doc: { version: 1, revision: 1, groups: [], ungrouped: [] },
    groups: [{ ref: 'n1', name: '新组', parentId: null }],
    assignments: snapshot.sessions.map((entry) => ({
      sessionId: entry.id,
      target: { kind: 'new', ref: 'n1' },
    })),
    allowChanged: [],
    reconcile: result,
  })
  assert.deepEqual(
    built.skipped.map((entry) => `${entry.sessionId}:${entry.reason}`).sort(),
    ['s-archived:archived', 's-changed:titleChanged', 's-grouped:groupedElsewhere', 's-removed:removed'],
  )
  assert.deepEqual(built.applied.map((entry) => entry.sessionId), ['s-unchanged'])
})

test('current and running badges never affect apply', async (t) => {
  const world = makeWorld({ running: ['s-1'] })
  const host = await makeMounted({ world })
  t.after(host.cleanup)
  const plan = await planQuick(host, { currentSessionId: 's-1' })
  assert.equal(plan.json.items.find((item) => item.sessionId === 's-1').running, true)
  assert.equal(plan.json.items.find((item) => item.sessionId === 's-1').current, true)
  // Both badges move after planning: neither is part of reconciliation.
  world.running.delete('s-1')
  const { res, json } = await applyPreview(host, plan.json)
  assert.equal(res.statusCode, 200)
  assert.deepEqual(json.receipt.skipped, [])
  assert.deepEqual(json.receipt.applied.map((entry) => entry.sessionId), ['s-1', 's-2'])
})

/* --------------------------------------------------------- archive corner */

test('archived existing targets cannot become draft destinations', async (t) => {
  const host = await makeMounted({ archivedGroup: true })
  t.after(host.cleanup)
  const { json: plan } = await planQuick(host)
  const blocked = await saveEdits(host, plan, { groups: null,
    items: [editItem(plan.items[0], { target: { kind: 'existing', id: 'g-arch' } })] })
  assert.equal(blocked.res.statusCode, 422)
  assert.equal(blocked.json.reason, 'edits')
  const saved = await saveEdits(host, plan, { groups: [], items: [
    editItem(plan.items[0], { selected: false, target: null }),
    editItem(plan.items[1], { target: { kind: 'existing', id: 'g-1' } }),
  ] })
  assert.equal(saved.res.statusCode, 200)
  assert.deepEqual(saved.json.edits.groups, [])
  const applied = await applyPreview(host, { ...plan, ...saved.json })
  assert.equal(applied.res.statusCode, 200)
  assert.deepEqual(applied.json.receipt.applied, [{ sessionId: 's-2', groupId: 'g-1', title: '标题-s-2' }])
  const { doc } = await host.store.peek()
  assert.deepEqual(doc.groups.find(({ id }) => id === 'g-arch').sessionIds, [])
  assert.equal(validateDoc(doc).ok, true)
})

test('model-proposed archived parent is repaired; a draft cannot move it back', async (t) => {
  const host = await makeMounted({ archivedGroup: true, clusterReply: ({ sessions }) => ({ value: {
    version: 1, groups: [{ ref: 'model-parent-ref', name: '整理组', parentId: 'g-arch' }],
    assignments: sessions.map(({ id }) => ({ sessionId: id, target: 'model-parent-ref', confidence: 'high' })),
    unassigned: [],
  } }) })
  t.after(host.cleanup)
  const { json: plan } = await planQuick(host)
  assert.equal(plan.groups[0].parentId, null)
  assert.equal(plan.warnings.some(({ code }) => code === 'archived-skip'), true)
  const blocked = await saveEdits(host, plan, { groups: [{ ...plan.groups[0], parentId: 'g-arch' }], items: [] })
  assert.equal(blocked.res.statusCode, 422)
  const result = await applyPreview(host, plan)
  assert.equal(result.res.statusCode, 200)
  assert.equal(result.json.receipt.applied.length, 2)
  assert.equal(newGroupOf((await host.store.peek()).doc).parentId, null)
})

test('new groups with no assigned sessions are omitted from the committed document', async (t) => {
  const host = await makeMounted()
  t.after(host.cleanup)
  const { json: plan } = await planQuick(host)
  const saved = await saveEdits(host, plan, {
    groups: [...plan.groups, { ref: 'unused', name: '空组', parentId: null }],
    items: plan.items.map((item) => editItem(item, { target: { kind: 'existing', id: 'g-1' } })),
  })
  assert.equal(saved.res.statusCode, 200)
  const applied = await applyPreview(host, { ...plan, ...saved.json })
  assert.equal(applied.res.statusCode, 200)
  assert.deepEqual(applied.json.receipt.applied.map(({ groupId }) => groupId), ['g-1', 'g-1'])
  assert.equal((await host.store.peek()).doc.groups.length, 1)
})

test('duplicate draft group names merge into one committed group', async (t) => {
  const host = await makeMounted()
  t.after(host.cleanup)
  const { json: plan } = await planQuick(host)
  const groups = ['a', 'b'].map((ref) => ({ ref, name: '同名组', parentId: null }))
  const saved = await saveEdits(host, plan, {
    groups, items: plan.items.map((item, i) => editItem(item, { target: { kind: 'new', ref: groups[i].ref } })),
  })
  assert.equal(saved.res.statusCode, 200)
  const applied = await applyPreview(host, { ...plan, ...saved.json })
  assert.equal(applied.res.statusCode, 200)
  const { doc } = await host.store.peek()
  assert.equal(doc.groups.length, 2)
  assert.deepEqual(newGroupOf(doc).sessionIds, ['s-1', 's-2'])
  assert.equal(new Set(applied.json.receipt.applied.map(({ groupId }) => groupId)).size, 1)
})

/* ------------------------------------------------------- candidate doc guard */

test('assertCandidateDoc rejects an invalid document and keeps the shape code', () => {
  const before = { version: 1, revision: 1, groups: [], ungrouped: [] }
  assert.throws(
    () => assertCandidateDoc({ before, next: { version: 2, revision: 2, groups: [], ungrouped: [] }, docRevision: 1 }),
    (error) =>
      error.status === 422 &&
      error.code === 'organize-invalid' &&
      error.reason === 'doc' &&
      error.docRevision === 1,
  )
})

test('assertCandidateDoc refuses to touch a frozen archive subtree', () => {
  const before = {
    version: 1,
    revision: 1,
    groups: [
      { id: 'g-arch', name: '归档组', icon: 'folder', parentId: null, archived: true, sessionIds: [] },
    ],
    ungrouped: [],
  }
  const next = { version: 1, revision: 1, groups: [], ungrouped: [] }
  assert.throws(
    () => assertCandidateDoc({ before, next, docRevision: 1 }),
    (error) =>
      error.status === 422 &&
      error.code === 'organize-invalid' &&
      error.reason === 'archive' &&
      /group-archived/.test(error.message),
  )
})
