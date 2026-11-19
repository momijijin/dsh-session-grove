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
import { buildApplyPlan } from '../../src/core/organize-apply.js'
import { reconcile } from '../../src/core/organize-reconcile.js'
import {
  ORGANIZE_APPLY_PATH,
  ORGANIZE_CANCEL_PATH,
  ORGANIZE_PLAN_PATH,
} from '../../src/host/constants.js'
import { SUMMARY_SYSTEM_PROMPT } from '../../src/host/organize-llm.js'
import { assertCandidateDoc } from '../../src/host/organize-service.js'
import { findArchiveViolation } from '../../src/shared/archive.js'
import { validateDoc } from '../../src/shared/model.js'
import { makeRequest, makeTempStore, mountRoutes } from './helpers.js'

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
    groups: archivedGroup === null ? [group] : [group, archivedGroup],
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
  post(host.mounted, ORGANIZE_PLAN_PATH, {
    profileId: 'default',
    mode: 'quick',
    logic: { preset: 'topic', text: '' },
    allowOverLimit: false,
    ...overrides,
  })

const planDeep = (host, overrides = {}) =>
  post(host.mounted, ORGANIZE_PLAN_PATH, {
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

test('replaying the same planId + baseRevision returns the identical document', async (t) => {
  const host = await makeMounted()
  t.after(host.cleanup)
  const plan = await planQuick(host)
  const first = await post(host.mounted, ORGANIZE_APPLY_PATH, applyBody(plan.json.planId))
  assert.equal(first.res.statusCode, 200)
  const streamsAfterFirst = host.world.counters.streams
  const second = await post(host.mounted, ORGANIZE_APPLY_PATH, applyBody(plan.json.planId))
  assert.equal(second.res.statusCode, 200)
  assert.deepEqual(second.json, first.json, 'random group ids stay identical on replay')
  assert.equal(host.world.counters.streams, streamsAfterFirst, 'replay never calls the model again')
  assert.equal(host.commits.count, 0)
})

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

test('cancel drops the plan so a later apply answers organize-plan-expired', async (t) => {
  const host = await makeMounted()
  t.after(host.cleanup)
  const plan = await planQuick(host)
  const cancelled = await post(host.mounted, ORGANIZE_CANCEL_PATH, { planId: plan.json.planId })
  assert.deepEqual(cancelled.json, { ok: true })
  const { res, json } = await post(host.mounted, ORGANIZE_APPLY_PATH, applyBody(plan.json.planId))
  assert.equal(res.statusCode, 409)
  assert.equal(json.code, 'organize-plan-expired')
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
