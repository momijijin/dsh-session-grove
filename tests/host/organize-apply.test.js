/**
 * Auto-organize apply: reconciliation, replay, expiry and archive invariants
 * (spec §3.10, §6.1 items 4/5/8/12).
 *
 * The apply route only *generates* the next document: every case asserts that
 * the store's commit count stays 0 and that no session log is written. The
 * forged-request case pins R8 — the request is intersected with the plan
 * snapshot so an invented session id can never reach the document.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { join } from 'node:path'
import { buildApplyPlan } from '../../src/core/organize-apply.js'
import { reconcile } from '../../src/core/organize-reconcile.js'
import {
  ORGANIZE_APPLY_PATH,
  ORGANIZE_CANCEL_PATH,
  COMMIT_PATH,
} from '../../src/host/constants.js'
import { SUMMARY_SYSTEM_PROMPT } from '../../src/host/organize-llm.js'
import { assertCandidateDoc } from '../../src/host/organize-service.js'
import { findArchiveViolation } from '../../src/shared/archive.js'
import { validateDoc } from '../../src/shared/model.js'
import { createTestProfileManager, getOrganizeRun, makeRequest, makeResponse, makeTempProfileHome, makeTempStore, mountRoutes, organizePaths, PROFILE_ID, postOrganize, runOrganize } from './helpers.js'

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
          const text =
            streamOptions.system === SUMMARY_SYSTEM_PROMPT
              ? JSON.stringify({ summary: `${String(input.title)} 摘要`, project: 'p', stage: 's', topics: ['t'] })
              : JSON.stringify({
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
            yield { type: 'finish', reason: { kind: 'stop' } }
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
  })
  // The organizer must never write: count commits from here on.
  const commits = { count: 0 }
  const originalCommit = temp.store.commit
  temp.store.commit = (...args) => {
    commits.count += 1
    return originalCommit.apply(temp.store, args)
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

const planDeep = (host, overrides = {}) =>
  runOrganize(host.mounted, {
    profileId: 'default',
    mode: 'deep',
    logic: { preset: 'topic', text: '' },
    allowOverLimit: true,
    ...overrides,
  })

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

/* ------------------------------------------------------------- happy path */

test('apply returns the next document and never commits it', async (t) => {
  const host = await makeMounted()
  t.after(host.cleanup)
  const plan = await planQuick(host)
  assert.equal(plan.res.statusCode, 200)
  const { res, json } = await post(host.mounted, ORGANIZE_APPLY_PATH, applyBody(plan.json.planId))
  assert.equal(res.statusCode, 200)
  assert.equal(json.ok, true)
  assert.equal(json.baseRevision, 1)
  assert.equal(json.applied.length, 2)
  assert.deepEqual(json.applied.map((entry) => entry.sessionId), ['s-1', 's-2'])
  const newGroup = newGroupOf(json.doc)
  assert.equal(typeof newGroup.id, 'string')
  assert.equal(newGroup.name, '整理组')
  assert.equal(newGroup.parentId, null)
  assert.deepEqual(newGroup.sessionIds, ['s-1', 's-2'])
  assert.equal(json.applied.every((entry) => entry.groupId === newGroup.id), true)
  assert.deepEqual(json.skipped, [])
  assert.deepEqual(json.groups, [
    { ref: 'n1', name: '整理组', parentId: null, sessionIds: ['s-1', 's-2'] },
  ])
  assert.deepEqual(json.warnings, [])
  // Frozen shapes: the candidate doc passes validation and the archive
  // invariant, and nothing was written by the host.
  assert.equal(validateDoc(json.doc).ok, true)
  assert.equal(findArchiveViolation(host.baseDoc, json.doc), null)
  assert.equal(host.commits.count, 0, 'apply never calls store.commit')
  assert.equal(host.world.counters.openRead, 0, 'apply never opens a session log')
  assert.equal(host.world.counters.readSession, 0)
  assert.equal(host.world.counters.readTitleSnapshots, 0)
})

test('an exact replay rereads metadata and keeps the same opaque group ID', async (t) => {
  const host = await makeMounted()
  t.after(host.cleanup)
  const plan = await planQuick(host)
  const first = await post(host.mounted, ORGANIZE_APPLY_PATH, applyBody(plan.json.planId))
  assert.equal(first.res.statusCode, 200)
  const { streams, prepares, listSessions } = host.world.counters
  const second = await post(host.mounted, ORGANIZE_APPLY_PATH, applyBody(plan.json.planId))
  assert.equal(second.res.statusCode, 200)
  assert.deepEqual(second.json, first.json, 'opaque group IDs stay identical for the same target')
  assert.match(newGroupOf(second.json.doc).id, /^g-[0-9a-f]{12}$/)
  assert.equal(host.world.counters.listSessions, listSessions + 1)
  assert.equal(host.world.counters.streams, streams)
  assert.equal(host.world.counters.prepares, prepares)
  assert.equal(host.commits.count, 0)
})

test('lost Apply response does not bind later edits or an equivalent normalized target', async (t) => {
  const host = await makeMounted()
  t.after(host.cleanup)
  const plan = await planQuick(host)
  const draft = applyBody(plan.json.planId)
  const { streams, prepares, listSessions } = host.world.counters
  const before = await fs.readFile(host.temp.filePath)
  let undelivered
  const lost = makeResponse()
  lost.end = (chunk) => { undelivered = JSON.parse(chunk); lost.emit('close') }
  const first = await postOrganize(host.mounted, ORGANIZE_APPLY_PATH, draft, lost)
  assert.equal(first.res.statusCode, 200)
  assert.equal(first.json, undefined, 'no response body was delivered to the caller')
  const originalId = newGroupOf(undelivered.doc).id

  host.world.sessions[1].title = 'title after response loss'
  const changed = await post(host.mounted, ORGANIZE_APPLY_PATH, {
    ...draft,
    groups: [{ ref: 'n1', name: 'New choice' }],
    assignments: [draft.assignments[1], { sessionId: 's-1', target: { kind: 'existing', id: 'g-1' } }],
    allowChanged: ['s-2'],
  })
  assert.equal(changed.res.statusCode, 200)
  assert.equal(newGroupOf(changed.json.doc).name, 'New choice')
  const changedId = newGroupOf(changed.json.doc).id
  assert.notEqual(changedId, originalId)
  assert.deepEqual(changed.json.applied, [{ sessionId: 's-2', groupId: changedId }, { sessionId: 's-1', groupId: 'g-1' }])
  assert.deepEqual(changed.json.skipped, [])

  const equivalent = await post(host.mounted, ORGANIZE_APPLY_PATH, {
    ...draft,
    groups: [{ ref: 'replacement-ref', name: '  整理组  ', parentId: 'missing-parent' }],
    assignments: draft.assignments.map(({ sessionId }) => ({ sessionId, target: { kind: 'new', ref: 'replacement-ref' } })),
  })
  assert.equal(equivalent.res.statusCode, 200)
  assert.equal(newGroupOf(equivalent.json.doc).id, originalId)
  assert.deepEqual(equivalent.json.applied, [{ sessionId: 's-1', groupId: originalId }])
  assert.deepEqual(equivalent.json.skipped, [{ sessionId: 's-2', reason: 'titleChanged' }])
  assert.deepEqual(equivalent.json.groups, [{ ref: 'replacement-ref', name: '整理组', parentId: null, sessionIds: ['s-1'] }])
  assert.equal(host.world.counters.listSessions, listSessions + 3)
  assert.equal(host.world.counters.streams, streams)
  assert.equal(host.world.counters.prepares, prepares)
  assert.equal(host.commits.count, 0)
  assert.deepEqual(await fs.readFile(host.temp.filePath), before)
})

test('mounted Apply gives names that differ only at the length cap one canonical group ID', async (t) => {
  const host = await makeMounted()
  t.after(host.cleanup)
  const plan = await planQuick(host)
  assert.equal(plan.res.statusCode, 200)
  const storedName = 'a'.repeat(79)
  const overlongName = 'a'.repeat(79) + ' b'
  const groups = [{ ref: 'n1', name: overlongName, parentId: 'g-1' }]
  const draft = applyBody(plan.json.planId, { groups })
  const { streams, prepares, listSessions } = host.world.counters
  const before = await fs.readFile(host.temp.filePath)
  const apply = async (body) => {
    const { res, json } = await post(host.mounted, ORGANIZE_APPLY_PATH, body)
    assert.equal(res.statusCode, 200)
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

  assert.equal(host.world.counters.listSessions, listSessions + 5)
  assert.equal(host.world.counters.streams, streams)
  assert.equal(host.world.counters.prepares, prepares)
  assert.equal(host.commits.count, 0)
  assert.deepEqual(await fs.readFile(host.temp.filePath), before)
})

test('mounted Apply separates cap-equivalent new names by legalized parent', async (t) => {
  const parent = { id: 'g-parent', name: 'Parent', icon: 'folder', parentId: null, sessionIds: [] }
  const host = await makeMounted({ extraGroups: [parent] })
  t.after(host.cleanup)
  const plan = await planQuick(host)
  assert.equal(plan.res.statusCode, 200)
  const storedName = 'b'.repeat(79)
  const groups = [
    { ref: 'n1', name: 'b'.repeat(79) + ' c', parentId: 'g-parent' },
    { ref: 'n2', name: storedName, parentId: null },
  ]
  const draft = applyBody(plan.json.planId, {
    groups, assignments: ['n1', 'n2'].map((ref, index) => ({ sessionId: `s-${index + 1}`, target: { kind: 'new', ref } })),
  })
  const before = await fs.readFile(host.temp.filePath)
  const counters = { ...host.world.counters }
  const apply = async (input) => {
    const { res, json } = await post(host.mounted, ORGANIZE_APPLY_PATH, input)
    assert.equal(res.statusCode, 200)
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
  assert.deepEqual(host.world.counters, { ...counters, listSessions: counters.listSessions + 4 })
  assert.equal(host.commits.count, 0)
  assert.deepEqual(await fs.readFile(host.temp.filePath), before)
})

test('mounted Apply reuses an eligible stored sibling for a cap-only alias', async (t) => {
  const storedName = 'a'.repeat(79)
  const parent = { id: 'g-parent', name: 'Parent', icon: 'folder', parentId: null, sessionIds: [] }
  const existing = { id: 'g-existing', name: storedName, icon: 'folder', parentId: 'g-parent', sessionIds: [] }
  const sessions = ['s-1', 's-2', 's-3', 's-4'].map((id) => session(id))
  const host = await makeMounted({ extraGroups: [parent, existing], sessions })
  t.after(host.cleanup)
  const plan = await planQuick(host)
  assert.equal(plan.res.statusCode, 200)
  const long = { ref: 'long', name: storedName + ' b', parentId: 'g-parent' }
  const short = { ref: 'short', name: storedName, parentId: 'g-parent' }
  const before = await fs.readFile(host.temp.filePath)
  const counters = { ...host.world.counters }
  const apply = async (groups, refs) => {
    const { res, json } = await post(host.mounted, ORGANIZE_APPLY_PATH, applyBody(plan.json.planId, {
      groups, assignments: refs.map((ref, index) => ({ sessionId: sessions[index].id, target: { kind: 'new', ref } })),
    }))
    assert.equal(res.statusCode, 200)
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

  assert.deepEqual(host.world.counters, { ...counters, listSessions: counters.listSessions + 8 })
  assert.equal(host.commits.count, 0)
  assert.deepEqual(await fs.readFile(host.temp.filePath), before)
})

test('mounted Apply keeps a legacy existing-ID chain separate from a cap-alias ref', async (t) => {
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
  const plan = await planQuick(host)
  assert.equal(plan.res.statusCode, 200)
  const groups = [
    { ref: 'g-left-existing', name: storedName + ' b', parentId: 'g-right' },
    { ref: 'short', name: storedName, parentId: 'g-left' },
    { ref: 'short-chain', name: storedName, parentId: 'g-left' },
  ]
  const draft = applyBody(plan.json.planId, {
    groups, assignments: groups.map(({ ref }, index) => ({ sessionId: sessions[index].id, target: { kind: 'new', ref } })),
  })
  const before = await fs.readFile(host.temp.filePath)
  const counters = { ...host.world.counters }
  const apply = async () => {
    const { res, json } = await post(host.mounted, ORGANIZE_APPLY_PATH, draft)
    assert.equal(res.statusCode, 200)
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
  assert.deepEqual(host.world.counters, { ...counters, listSessions: counters.listSessions + 2 })
  assert.equal(host.commits.count, 0)
  assert.deepEqual(await fs.readFile(host.temp.filePath), before)
})

for (const archivedByParent of [false, true]) {
  test(`mounted Apply excludes a cap-equivalent ${archivedByParent ? 'effectively archived' : 'archived'} target`, async (t) => {
    const storedName = 'a'.repeat(79)
    const parent = { id: 'g-parent', name: 'Parent', icon: 'folder', parentId: null, sessionIds: [], archived: archivedByParent }
    const existing = { id: 'g-existing', name: storedName, icon: 'folder', parentId: 'g-parent', sessionIds: [], archived: !archivedByParent }
    const host = await makeMounted({ extraGroups: [parent, existing] })
    t.after(host.cleanup)
    const plan = await planQuick(host)
    assert.equal(plan.res.statusCode, 200)
    const before = await fs.readFile(host.temp.filePath)
    const counters = { ...host.world.counters }
    const apply = async (name) => {
      const { res, json } = await post(host.mounted, ORGANIZE_APPLY_PATH, applyBody(plan.json.planId, { groups: [{ ref: 'n1', name, parentId: 'g-parent' }] }))
      assert.equal(res.statusCode, 200)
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
    assert.deepEqual(host.world.counters, { ...counters, listSessions: counters.listSessions + 2 })
    assert.equal(host.commits.count, 0)
    assert.deepEqual(await fs.readFile(host.temp.filePath), before)
  })
}

test('same-revision exact deep Apply sees archive, title and content changes', async (t) => {
  const host = await makeMounted({ sessions: ['s-1', 's-2', 's-3', 's-4'].map((id) => session(id)) })
  t.after(host.cleanup)
  const plan = await planDeep(host)
  const draft = applyBody(plan.json.planId, {
    assignments: host.world.sessions.map(({ id: sessionId }) => ({ sessionId, target: { kind: 'new', ref: 'n1' } })),
  })
  const first = await post(host.mounted, ORGANIZE_APPLY_PATH, draft)
  assert.equal(first.json.applied.length, 4)
  const before = await fs.readFile(host.temp.filePath)
  const { streams, prepares, listSessions } = host.world.counters
  host.world.archived.add('s-2')
  host.world.sessions[2].title = 'new title'
  host.world.sessions[3].revision += 1
  const retry = await post(host.mounted, ORGANIZE_APPLY_PATH, draft)
  assert.equal(retry.res.statusCode, 200)
  assert.equal(retry.json.baseRevision, 1)
  assert.deepEqual(retry.json.skipped, [
    { sessionId: 's-2', reason: 'archived' }, { sessionId: 's-3', reason: 'titleChanged' }, { sessionId: 's-4', reason: 'contentChanged' },
  ])
  assert.deepEqual(retry.json.applied, [{ sessionId: 's-1', groupId: newGroupOf(first.json.doc).id }])
  assert.equal(host.world.counters.listSessions, listSessions + 1)
  assert.equal(host.world.counters.streams, streams)
  assert.equal(host.world.counters.prepares, prepares)
  assert.equal(host.commits.count, 0)
  assert.deepEqual(await fs.readFile(host.temp.filePath), before)
})

test('Apply never aliases a new target onto an occupied opaque ID at the same revision', async (t) => {
  const host = await makeMounted()
  t.after(host.cleanup)
  const plan = await planQuick(host)
  const draft = applyBody(plan.json.planId)
  const first = await post(host.mounted, ORGANIZE_APPLY_PATH, draft)
  const existingId = newGroupOf(first.json.doc).id
  // Simulate an out-of-band writer outside the managed stamp, at the same revision.
  const native = JSON.parse(await fs.readFile(host.temp.filePath, 'utf8'))
  native.groups.push({ id: existingId, name: 'Unrelated existing target', icon: 'folder', parentId: null, sessionIds: [] })
  await fs.writeFile(host.temp.filePath, JSON.stringify(native))
  const retry = await post(host.mounted, ORGANIZE_APPLY_PATH, draft)
  assert.equal(retry.res.statusCode, 200)
  assert.equal(retry.json.baseRevision, first.json.baseRevision)
  assert.deepEqual(retry.json.doc.groups.find(({ id }) => id === existingId).sessionIds, [])
  assert.notEqual(retry.json.applied[0].groupId, existingId)
  assert.deepEqual((await post(host.mounted, ORGANIZE_APPLY_PATH, draft)).json, retry.json)
  assert.equal(host.commits.count, 0)
  assert.equal(host.world.counters.streams, 1)
})

for (const duringRetry of ['native archive during baseline', 'release', 'disable', 'managed commit', 'profile ABA']) {
  test(`Apply retries do not publish stale candidates after ${duringRetry}`, async (t) => {
    const home = await makeTempProfileHome()
    const manager = createTestProfileManager(home)
    const writer = createTestProfileManager(home)
    const world = makeWorld()
    const services = makeServices(world, makeFakeLlm(world))
    const base = { version: 1, groups: [], ungrouped: [] }
    assert.equal((await writer.storeFor('default').commit(0, base)).kind, 'ok')
    assert.equal((await writer.registry.createProfile({ baseRevision: 0, id: PROFILE_ID, name: 'Other' })).kind, 'ok')
    assert.equal((await writer.registry.activateProfile({ id: 'default', expectedRegistryRevision: 1 })).kind, 'ok')
    let enabled = true
    const mounted = await mountRoutes({ profileManager: manager, connection: openConnection(), services, organizeEnabled: () => enabled })
    t.after(async () => { await mounted.cleanup(); await home.cleanup() })
    const plan = await planQuick({ mounted })
    const draft = applyBody(plan.json.planId)
    const apply = (input = draft) => post(mounted, ORGANIZE_APPLY_PATH, input)
    const first = await apply()
    assert.equal(first.res.statusCode, 200)
    const entered = Promise.withResolvers()
    const unblock = Promise.withResolvers()
    const listSessions = services.sessionQuery.listSessions
    services.sessionQuery.listSessions = async () => {
      services.sessionQuery.listSessions = listSessions
      const rows = await listSessions()
      if (duringRetry === 'native archive during baseline') {
        const peekFor = manager.peekFor
        manager.peekFor = async (id) => {
          manager.peekFor = peekFor
          const current = await peekFor(id)
          entered.resolve()
          await unblock.promise
          return current
        }
      } else {
        entered.resolve()
        await unblock.promise
      }
      return rows
    }
    const changed = { ...draft, groups: [{ ref: 'n1', name: 'Changed' }] }
    const pending = apply(duringRetry === 'native archive during baseline' || duringRetry === 'release' ? draft : changed)
    try {
      assert.equal(await Promise.race([entered.promise.then(() => true), pending.then(() => false)]), true,
        'retry really reaches the metadata/baseline await')
      if (duringRetry === 'release') {
        const released = await post(mounted, ORGANIZE_CANCEL_PATH, { profileId: 'default', runId: plan.json.runId, action: 'release' })
        assert.equal(released.json.run.state, 'closed')
      } else if (duringRetry === 'disable') {
        enabled = false
      } else if (duringRetry === 'managed commit') {
        assert.equal((await writer.storeFor('default').commit(1, { ...base, ungrouped: ['winning'] })).kind, 'ok')
      } else if (duringRetry === 'profile ABA') {
        assert.equal((await writer.registry.activateProfile({ id: PROFILE_ID, expectedRegistryRevision: 2 })).kind, 'ok')
        assert.equal((await writer.registry.activateProfile({ id: 'default', expectedRegistryRevision: 3 })).kind, 'ok')
      } else {
        world.archived.add('s-2')
        const overlap = await apply(changed)
        assert.equal(newGroupOf(overlap.json.doc).name, 'Changed')
        assert.deepEqual(overlap.json.skipped, [{ sessionId: 's-2', reason: 'archived' }])
      }
    } finally { unblock.resolve() }
    const retry = await pending
    if (duringRetry === 'native archive during baseline') {
      const id = newGroupOf(first.json.doc).id
      assert.equal(retry.res.statusCode, 200)
      assert.deepEqual(retry.json.applied, [{ sessionId: 's-1', groupId: id }])
      assert.deepEqual(retry.json.skipped, [{ sessionId: 's-2', reason: 'archived' }])
    } else {
      const expected = duringRetry === 'release' ? 'organize-plan-expired'
        : duringRetry === 'disable' ? 'organize-disabled' : 'organize-stale'
      assert.equal(retry.json.code, expected)
      assert.equal('doc' in retry.json, false)
    }
    assert.equal(world.counters.streams, 1)
    const stored = await manager.peekFor('default')
    assert.deepEqual(stored.doc.groups, [])
    assert.equal(stored.revision, duringRetry === 'managed commit' ? 2 : 1)
  })
}

/* ------------------------------------------------------------------ stale */

test('apply answers organize-stale when profileId or baseRevision does not match', async (t) => {
  const host = await makeMounted()
  t.after(host.cleanup)
  const plan = await planQuick(host)
  const planId = plan.json.planId

  const profileMismatch = await post(
    host.mounted,
    ORGANIZE_APPLY_PATH,
    applyBody(planId, { profileId: 'p-other' }),
  )
  assert.equal(profileMismatch.res.statusCode, 409)
  assert.equal(profileMismatch.json.code, 'organize-stale')
  assert.equal(profileMismatch.json.docRevision, 1)

  const revisionMismatch = await post(host.mounted, ORGANIZE_APPLY_PATH, applyBody(planId, { baseRevision: 0 }))
  assert.equal(revisionMismatch.res.statusCode, 409)
  assert.equal(revisionMismatch.json.code, 'organize-stale')
  assert.equal(host.commits.count, 0)
})

test('a document revision that moved after planning makes the plan stale', async (t) => {
  const host = await makeMounted()
  t.after(host.cleanup)
  const plan = await planQuick(host)
  await host.store.commit(1, { version: 1, groups: [], ungrouped: [] })
  const { res, json } = await post(host.mounted, ORGANIZE_APPLY_PATH, applyBody(plan.json.planId))
  assert.equal(res.statusCode, 409)
  assert.equal(json.code, 'organize-stale')
  assert.equal(json.docRevision, 2)
})

test('a plan older than 15 minutes answers organize-plan-expired', async (t) => {
  const host = await makeMounted()
  t.after(host.cleanup)
  const plan = await planQuick(host)
  host.world.clock.value += 15 * 60 * 1000 + 1
  const { res, json } = await post(host.mounted, ORGANIZE_APPLY_PATH, applyBody(plan.json.planId))
  assert.equal(res.statusCode, 409)
  assert.equal(json.code, 'organize-plan-expired')
})

test('an unknown planId answers organize-plan-expired', async (t) => {
  const host = await makeMounted()
  t.after(host.cleanup)
  const { res, json } = await post(host.mounted, ORGANIZE_APPLY_PATH, applyBody('org-plan-404'))
  assert.equal(res.statusCode, 409)
  assert.equal(json.code, 'organize-plan-expired')
})

test('legacy cancel cannot drop a ready plan; release revokes application', async (t) => {
  const host = await makeMounted()
  t.after(host.cleanup)
  const plan = await planQuick(host)
  const cancelled = await post(host.mounted, ORGANIZE_CANCEL_PATH, { planId: plan.json.planId })
  assert.deepEqual(cancelled.json, { ok: true })
  assert.equal((await post(host.mounted, ORGANIZE_APPLY_PATH, applyBody(plan.json.planId))).res.statusCode, 200)
  const released = await post(host.mounted, ORGANIZE_CANCEL_PATH, { profileId: 'default', runId: plan.json.runId, action: 'release' })
  assert.equal(released.json.run.state, 'closed')
  const { res, json } = await post(host.mounted, ORGANIZE_APPLY_PATH, applyBody(plan.json.planId))
  assert.equal(res.statusCode, 409)
  assert.equal(json.code, 'organize-plan-expired')
})

for (const firstRead of ['apply', 'result']) {
  test(`${firstRead} latches observed expiry even if the wall clock rolls back`, async (t) => {
    const host = await makeMounted()
    t.after(host.cleanup)
    const plan = await planQuick(host)
    const query = { profileId: 'default', runId: plan.json.runId }
    const apply = () => post(host.mounted, ORGANIZE_APPLY_PATH, applyBody(plan.json.planId))
    const result = () => getOrganizeRun(host.mounted, organizePaths.result, query)
    const status = await getOrganizeRun(host.mounted, organizePaths.status, query)
    assert.equal(status.json.run.expiresAt, NOW + 15 * 60 * 1000)
    host.world.clock.value = status.json.run.expiresAt
    assert.equal((await (firstRead === 'apply' ? apply() : result())).json.code, 'organize-plan-expired')
    host.world.clock.value = NOW
    assert.equal((await result()).json.code, 'organize-plan-expired')
    assert.equal((await apply()).json.code, 'organize-plan-expired')
    assert.equal(host.commits.count, 0)
  })
}

for (const { gate, alias } of [
  { gate: 'document peek after capture' },
  { gate: 'final active profile check' },
  { gate: 'document peek after capture', alias: true },
]) {
  test(`managed commit ${alias ? 'through a directory alias ' : ''}during ${gate} prevents a stale candidate replay`, async (t) => {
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
    const apply = () => post(mounted, ORGANIZE_APPLY_PATH, applyBody(plan.json.planId))
    const warm = await apply()
    assert.equal(warm.res.statusCode, 200)
    assert.equal((await manager.peekFor('default')).revision, 1)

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
      const active = manager.activeId
      let reads = 0
      manager.activeId = async () => {
        const id = await active()
        if (++reads === 2) { captured.resolve(); await released.promise }
        return id
      }
    }
    const replay = apply()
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
    const rejected = await commit(warm.json.baseRevision, warm.json.doc)
    assert.equal(rejected.res.statusCode, 409, 'existing CAS rejects the already issued candidate')
    assert.equal(rejected.json.code, 'conflict')
    assert.deepEqual((await writer.peekFor('default')).doc.ungrouped, ['managed'])
    assert.equal(stale.res.statusCode, 409)
    assert.equal(stale.json.code, 'organize-stale')
    assert.equal('doc' in stale.json, false)
  })
}

for (const phase of ['initial document read', 'model metadata read']) {
  test(`legacy estimate rejects a profile switch during the ${phase} without issuing admission`, async (t) => {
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
    const estimate = () => post(mounted, organizePaths.estimate, { profileId: 'default', mode: 'quick' })
    const control = await estimate()
    assert.equal(control.res.statusCode, 200)
    assert.equal(control.json.counts.groups, 0)
    assert.equal('admission' in control.json, false)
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
    assert.equal((await fs.readdir(home.storageDir)).some((name) => name.startsWith('organize-run-claim-')), false)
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
  const activeId = manager.activeId
  manager.activeId = async () => {
    const id = await activeId()
    captured.resolve()
    await unblock.promise
    return id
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
    assert.equal(response.res.statusCode, 409)
    assert.equal(response.json.code, 'organize-stale')
    assert.equal('planId' in response.json, false)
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

test('a session that was never in the plan is skipped and cannot reach the document', async (t) => {
  const host = await makeMounted()
  t.after(host.cleanup)
  const plan = await planQuick(host)
  const { res, json } = await post(
    host.mounted,
    ORGANIZE_APPLY_PATH,
    applyBody(plan.json.planId, {
      groups: [],
      assignments: [
        { sessionId: 's-1', target: { kind: 'existing', id: 'g-1' } },
        { sessionId: 's-ghost', target: { kind: 'existing', id: 'g-1' } },
        { sessionId: 's-ghost', target: { kind: 'new', ref: 'n-forged' } },
      ],
    }),
  )
  assert.equal(res.statusCode, 200)
  assert.deepEqual(json.applied, [{ sessionId: 's-1', groupId: 'g-1' }])
  assert.deepEqual(json.skipped, [{ sessionId: 's-ghost', reason: 'removed' }])
  assert.equal(JSON.stringify(json.doc).includes('s-ghost'), false)
  assert.deepEqual(json.doc.groups.find((group) => group.id === 'g-1').sessionIds, ['s-1'])
})

test('unknown existing targets are skipped as invalid-target and no group is written', async (t) => {
  const host = await makeMounted()
  t.after(host.cleanup)
  const plan = await planQuick(host)
  const { res, json } = await post(
    host.mounted,
    ORGANIZE_APPLY_PATH,
    applyBody(plan.json.planId, {
      assignments: [{ sessionId: 's-1', target: { kind: 'existing', id: 'g-404' } }],
    }),
  )
  assert.equal(res.statusCode, 200)
  assert.deepEqual(json.applied, [])
  assert.deepEqual(json.skipped, [{ sessionId: 's-1', reason: 'invalid-target' }])
  assert.deepEqual(json.groups, [])
  assert.equal(newGroupOf(json.doc), undefined)
  assert.equal(json.warnings.some((warning) => warning.code === 'empty-group-dropped'), true)
})

/* --------------------------------------------------- reconciliation matrix */

test('a changed title is skipped unless the preview allows it', async (t) => {
  const skippedHost = await makeMounted()
  t.after(skippedHost.cleanup)
  const skippedPlan = await planQuick(skippedHost)
  skippedHost.world.sessions.find((entry) => entry.id === 's-2').title = '改过的标题'
  const skipped = await post(skippedHost.mounted, ORGANIZE_APPLY_PATH, applyBody(skippedPlan.json.planId))
  assert.equal(skipped.res.statusCode, 200)
  assert.deepEqual(skipped.json.applied.map((entry) => entry.sessionId), ['s-1'])
  assert.deepEqual(skipped.json.skipped, [{ sessionId: 's-2', reason: 'titleChanged' }])
  assert.deepEqual(newGroupOf(skipped.json.doc).sessionIds, ['s-1'])

  const allowedHost = await makeMounted()
  t.after(allowedHost.cleanup)
  const allowedPlan = await planQuick(allowedHost)
  allowedHost.world.sessions.find((entry) => entry.id === 's-2').title = '改过的标题'
  const allowed = await post(
    allowedHost.mounted,
    ORGANIZE_APPLY_PATH,
    applyBody(allowedPlan.json.planId, { allowChanged: ['s-2'] }),
  )
  assert.equal(allowed.res.statusCode, 200)
  assert.deepEqual(allowed.json.applied.map((entry) => entry.sessionId), ['s-1', 's-2'])
  assert.deepEqual(allowed.json.skipped, [])
})

test('a changed content fingerprint is skipped in deep mode unless allowed', async (t) => {
  const host = await makeMounted()
  t.after(host.cleanup)
  const plan = await planDeep(host)
  assert.equal(plan.res.statusCode, 200)
  host.world.sessions.find((entry) => entry.id === 's-2').sizeBytes += 400
  const skipped = await post(host.mounted, ORGANIZE_APPLY_PATH, applyBody(plan.json.planId))
  assert.equal(skipped.res.statusCode, 200)
  assert.deepEqual(skipped.json.skipped, [{ sessionId: 's-2', reason: 'contentChanged' }])

  const allowedHost = await makeMounted()
  t.after(allowedHost.cleanup)
  const allowedPlan = await planDeep(allowedHost)
  allowedHost.world.sessions.find((entry) => entry.id === 's-2').sizeBytes += 400
  const allowed = await post(
    allowedHost.mounted,
    ORGANIZE_APPLY_PATH,
    applyBody(allowedPlan.json.planId, { allowChanged: ['s-2'] }),
  )
  assert.deepEqual(allowed.json.skipped, [])
  assert.deepEqual(allowed.json.applied.map((entry) => entry.sessionId), ['s-1', 's-2'])
})

test('a session removed after planning is skipped, and a newly archived one as well', async (t) => {
  const removedHost = await makeMounted()
  t.after(removedHost.cleanup)
  const removedPlan = await planQuick(removedHost)
  removedHost.world.sessions = removedHost.world.sessions.filter((entry) => entry.id !== 's-2')
  const removed = await post(removedHost.mounted, ORGANIZE_APPLY_PATH, applyBody(removedPlan.json.planId))
  assert.equal(removed.res.statusCode, 200)
  assert.deepEqual(removed.json.skipped, [{ sessionId: 's-2', reason: 'removed' }])

  const archivedHost = await makeMounted()
  t.after(archivedHost.cleanup)
  const archivedPlan = await planQuick(archivedHost)
  archivedHost.world.archived.add('s-2')
  const archived = await post(archivedHost.mounted, ORGANIZE_APPLY_PATH, applyBody(archivedPlan.json.planId))
  assert.equal(archived.res.statusCode, 200)
  assert.deepEqual(archived.json.skipped, [{ sessionId: 's-2', reason: 'archived' }])
})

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
  const { res, json } = await post(host.mounted, ORGANIZE_APPLY_PATH, applyBody(plan.json.planId))
  assert.equal(res.statusCode, 200)
  assert.deepEqual(json.skipped, [])
  assert.deepEqual(json.applied.map((entry) => entry.sessionId), ['s-1', 's-2'])
})

/* --------------------------------------------------------- archive corner */

test('an archived existing target is skipped and the run still succeeds', async (t) => {
  const host = await makeMounted({ archivedGroup: true })
  t.after(host.cleanup)
  const plan = await planQuick(host)
  const { res, json } = await post(
    host.mounted,
    ORGANIZE_APPLY_PATH,
    applyBody(plan.json.planId, {
      groups: [],
      assignments: [
        { sessionId: 's-1', target: { kind: 'existing', id: 'g-arch' } },
        { sessionId: 's-2', target: { kind: 'existing', id: 'g-1' } },
      ],
    }),
  )
  assert.equal(res.statusCode, 200)
  assert.deepEqual(json.applied, [{ sessionId: 's-2', groupId: 'g-1' }])
  assert.deepEqual(json.skipped, [{ sessionId: 's-1', reason: 'archived-target' }])
  assert.equal(validateDoc(json.doc).ok, true)
})

test('an archived parent falls back to root with an archived-skip warning', async (t) => {
  const host = await makeMounted({ archivedGroup: true })
  t.after(host.cleanup)
  const plan = await planQuick(host)
  const { res, json } = await post(
    host.mounted,
    ORGANIZE_APPLY_PATH,
    applyBody(plan.json.planId, {
      groups: [{ ref: 'n1', name: '整理组', parentId: 'g-arch' }],
    }),
  )
  assert.equal(res.statusCode, 200)
  assert.equal(json.applied.length, 2)
  const newGroup = newGroupOf(json.doc)
  assert.equal(newGroup.parentId, null)
  assert.equal(json.groups[0].parentId, null)
  assert.equal(json.warnings.some((warning) => warning.code === 'archived-skip'), true)
})

/* ------------------------------------------------------------- empty groups */

test('new groups that end up empty are dropped from the document and the response', async (t) => {
  const host = await makeMounted()
  t.after(host.cleanup)
  const plan = await planQuick(host)
  const { res, json } = await post(
    host.mounted,
    ORGANIZE_APPLY_PATH,
    applyBody(plan.json.planId, {
      groups: [
        { ref: 'n1', name: '整理组', parentId: null },
        { ref: 'n2', name: '空组', parentId: null },
      ],
      assignments: [
        { sessionId: 's-1', target: { kind: 'existing', id: 'g-1' } },
        { sessionId: 's-2', target: { kind: 'existing', id: 'g-1' } },
      ],
    }),
  )
  assert.equal(res.statusCode, 200)
  assert.deepEqual(json.groups, [])
  assert.equal(json.doc.groups.length, 1, 'no empty group reaches the document')
  assert.equal(json.warnings.some((warning) => warning.code === 'empty-group-dropped'), true)
})

test('duplicate new-group names merge into one group', async (t) => {
  const host = await makeMounted()
  t.after(host.cleanup)
  const plan = await planQuick(host)
  const { res, json } = await post(
    host.mounted,
    ORGANIZE_APPLY_PATH,
    applyBody(plan.json.planId, {
      groups: [
        { ref: 'a', name: '同名组', parentId: null, sessionIds: ['s-1'] },
        { ref: 'b', name: '同名组', parentId: null },
      ],
      assignments: [
        { sessionId: 's-1', target: { kind: 'new', ref: 'a' } },
        { sessionId: 's-2', target: { kind: 'new', ref: 'b' } },
      ],
    }),
  )
  assert.equal(res.statusCode, 200)
  assert.equal(json.groups.length, 1)
  assert.deepEqual(json.groups[0].sessionIds, ['s-1', 's-2'])
  assert.equal(json.doc.groups.length, 2)
  assert.equal(json.warnings.some((warning) => warning.code === 'merged-duplicate'), true)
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
