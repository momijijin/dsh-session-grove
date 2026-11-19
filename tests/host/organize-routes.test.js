/**
 * Auto-organize host routes (spec §3.2/§3.13/§3.15/§3.16).
 *
 * The fake host exposes the services the organizer probes, so each capability
 * failure is reachable by removing its service. The fake LLM never
 * talks to a provider: `prepareCall`/`stream` hand back scripted chunks.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import fs, { readFile, readdir, writeFile } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { join } from 'node:path'
import {
  MAX_ORGANIZE_BODY_BYTES,
  ORGANIZE_APPLY_PATH,
  ORGANIZE_CANCEL_PATH,
  ORGANIZE_ESTIMATE_PATH,
  ORGANIZE_PLAN_PATH,
  ORGANIZE_STATUS_PATH,
} from '../../src/host/constants.js'
import { createOrganizeEnumerator } from '../../src/host/organize-enumerator.js'
import { QUICK_SYSTEM_PROMPT } from '../../src/host/organize-llm.js'
import { createOrganizeService } from '../../src/host/organize-service.js'
import {
  estimateOrganizeRun, getOrganizeRun, makeRequest, makeResponse, makeTempStore, mountRoutes, organizePaths,
  postOrganize, runOrganize, waitOrganizeRun,
} from './helpers.js'

const openConnection = () => ({ requestRejection: () => undefined })

const NOW = 1_800_000_000_000

const jsonHeaders = { 'content-type': 'application/json' }
const post = (mounted, path, body) =>
  mounted.call(path, makeRequest({ method: 'POST', headers: jsonHeaders, body: JSON.stringify(body) }))
const get = (mounted, path) => mounted.call(path, makeRequest({ method: 'GET' }))

/* -------------------------------------------------------------- fixtures */

/**
 * One fake session. `blank === undefined` means "no sessionListMetadata row",
 * `outline === null` / `stats === null` remove those rows, and `projection`
 * overrides the whole block (`'none'` keeps only the title row).
 */
const session = (overrides = {}) => ({
  id: 's-1',
  title: '会话标题',
  live: false,
  origin: 'user',
  cwd: '/w/a',
  blank: false,
  outline: ['首个提示'],
  stats: { turns: 2, steps: 5 },
  lastPromptAt: NOW - 1000,
  archived: false,
  ...overrides,
})

const projectionOf = (entry) => {
  if (entry.projection === 'none') {
    return entry.title === null ? { values: {} } : { values: { title: entry.title } }
  }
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

/** Scripted LLM whose replies depend on the assembled prompt. */
const makeFakeLlm = (options = {}) => {
  const state = { prepares: [], streams: [] }
  const fake = {
    resolveModelInfo: async () => ({}),
    listProviders: () => (options.providers === undefined ? [{ id: 'prov', name: 'Prov' }] : options.providers),
    listModels: async () =>
      options.models === undefined ? [{ provider: 'prov', id: 'model', name: 'Model' }] : options.models,
    prepareCall: async (config, signal, configure) => {
      state.prepares.push({ config: { ...config }, configured: typeof configure === 'function' })
      if (typeof options.onPrepare === 'function') {
        const override = await options.onPrepare(config, state.prepares.length)
        if (override !== undefined) return override
      }
      const { provider, model, ...controls } = config
      const info = { provider, id: model, name: model, context: { contextWindow: 65536 }, defaultMaxTokens: 8192 }
      const resolved = { ...(configure?.(controls, info) ?? controls), provider, model }
      return {
        config: resolved,
        retryPolicy: {},
        stream(streamOptions) {
          state.streams.push(streamOptions)
          const prompt = streamOptions.messages[0].content[0].text
          let input
          try {
            input = JSON.parse(prompt)
          } catch {
            input = {}
          }
          const text =
            typeof options.reply === 'function'
              ? options.reply({ input, options: streamOptions })
              : input.sessions === undefined
                ? summaryReply(input)
                : assignAllReply(input, options)
          return (async function* stream() {
            await options.beforeReply?.(streamOptions)
            yield { type: 'text-delta', index: 0, text }
            yield { type: 'usage', usage: options.usage ?? { inputTokens: 100, outputTokens: 20, totalTokens: 120 } }
            await options.afterUsage?.()
            yield { type: 'finish', reason: options.finishReason ?? { kind: options.finishKind ?? 'stop' } }
            await options.afterFinish?.()
          })()
        },
      }
    },
  }
  return { fake, state }
}

const assignAllReply = (input, options = {}) => {
  const groups = options.groups ?? [{ ref: 'n1', name: '新组', parentId: null }]
  const confidence = options.confidence ?? 'high'
  const ref = groups.length > 0 ? groups[0].ref : null
  return JSON.stringify({
    version: 1,
    groups,
    assignments: ref === null ? [] : input.sessions.map((entry) => ({ sessionId: entry.id, target: ref, confidence, reason: 'r' })),
    unassigned: [],
  })
}

/** Summary-phase reply for deep plans (the cluster phase reuses `reply`). */
const summaryReply = (input) => JSON.stringify({ summary: `${String(input.title)} 的摘要`, project: 'p', stage: 's', topics: ['t'] })

/**
 * Build the fake host services. `omit` removes one capability so the matching
 * fail-closed reason is reachable; `llm` overrides the whole llm adapter.
 */
const makeServices = (options = {}) => {
  const omit = new Set(options.omit ?? [])
  const sessions = options.sessions ?? []
  const archivedIds = options.archivedIds ?? sessions.filter((entry) => entry.archived).map((entry) => entry.id)
  const runningIds = new Set(options.runningIds ?? [])
  const counters = {
    listSessions: 0,
    readTitleSnapshots: 0,
    readSession: 0,
    openRead: 0,
    snapshotKeys: [],
    cachedSnapshotKeys: [],
    stateOfKeys: [],
  }
  const liveById = new Map(
    sessions.filter((entry) => entry.live === true).map((entry) => [entry.id, { id: entry.id, seq: entry.seq ?? 7 }]),
  )
  const byId = new Map(sessions.map((entry) => [entry.id, entry]))
  const records = sessions.map((entry) => ({
    header: {
      id: entry.id,
      origin: entry.origin ?? 'user',
      cwd: entry.cwd ?? '/w',
      createdAt: entry.createdAt ?? NOW - 5000,
    },
    live: entry.live === true,
    persisted: true,
  }))
  const llmBundle =
    options.llm === undefined
      ? makeFakeLlm(options.llmOptions)
      : { fake: options.llm, state: { streams: [] } }
  const llm = llmBundle.fake
  if (options.selection === null && options.llm === undefined) delete llm.resolveModelInfo
  const llmState = llmBundle.state
  const services = {
    llm,
    tokenMeter: { estimateMessage: ({ content }) => 4 + (content[0]?.text.length ?? 0) },
    agentDefaultModel: {
      currentSelection: () =>
        options.selection === undefined ? { provider: 'prov', model: 'model' } : options.selection,
    },
    sessionQuery: {
      listSessions: async () => {
        counters.listSessions += 1
        return records
      },
      readTitleSnapshots: async () => {
        counters.readTitleSnapshots += 1
        throw new Error('readTitleSnapshots must never be called')
      },
      readSession: async () => {
        counters.readSession += 1
        throw new Error('readSession must never be called')
      },
    },
    sessionProjectionCache: {
      cachedSnapshot: (header, keys) => {
        counters.cachedSnapshotKeys.push([...keys])
        return projectionOf(byId.get(header.id))
      },
      cachedPredecessorTitle: (header) => {
        const entry = byId.get(header.id)
        return entry?.title === null || entry?.titleRowMissing === true ? { values: { title: '前身标题' } } : undefined
      },
    },
    sessionProjections: {
      snapshot: (liveSession, keys) => {
        counters.snapshotKeys.push([...keys])
        const entry = byId.get(liveSession.id)
        if (entry?.liveSnapshotThrows === true) throw new Error('projection exploded')
        return projectionOf(entry)
      },
      stateOf: (liveSession, key) => {
        counters.stateOfKeys.push(key)
        const entry = byId.get(liveSession.id)
        if (entry?.stateOfThrows === true) throw new Error('state exploded')
        if (key !== 'titleInput') return undefined
        return entry?.firstText === undefined ? undefined : { first: { seq: 1, text: entry.firstText }, count: 1, lastSeq: 1 }
      },
    },
    agents: {
      get: (sessionId) => ({ status: runningIds.has(sessionId) ? 'running' : 'idle' }),
    },
    workspaceRegistry: { archivedSessionIds: [...archivedIds] },
    sessions: {
      get: (sessionId) => liveById.get(sessionId) ?? null,
    },
    sessionTitle: {
      get: (liveSession) => {
        const entry = byId.get(liveSession.id)
        return typeof entry?.liveTitle === 'string' ? { title: entry.liveTitle } : undefined
      },
    },
    sessionPersistence: {
      stat: (sessionId) => {
        const entry = byId.get(sessionId)
        if (entry?.statMissing === true) return undefined
        return { revision: entry?.revision ?? 3, sizeBytes: entry?.sizeBytes ?? 1000, header: { id: sessionId } }
      },
      open: () => {
        counters.openRead += 1
        return { read: () => { counters.openRead += 1 } }
      },
    },
  }
  for (const name of omit) {
    if (name === 'sessions.get') {
      services.sessions = {}
      continue
    }
    if (name === 'registry-not-array') {
      services.workspaceRegistry = { archivedSessionIds: 'nope' }
      continue
    }
    services[name] = null
  }
  return { services, counters, llm, llmState, records }
}

/** Mount the routes over a temp store holding one committed document. */
const makeMounted = async (options = {}) => {
  const temp = await makeTempStore()
  await temp.store.commit(0, {
    version: 1,
    groups: options.groups ?? [{ id: 'g-1', name: '既有组', icon: 'folder', parentId: null, sessionIds: [] }],
    ungrouped: options.ungrouped ?? [],
  })
  const clock = options.clock ?? { value: NOW }
  const host =
    options.host ??
    makeServices({
      sessions: options.sessions ?? [],
      omit: options.omit ?? [],
      archivedIds: options.archivedIds,
      runningIds: options.runningIds,
      ...options.hostOptions,
    })
  const mounted = await mountRoutes({
    store: temp.store,
    dir: temp.dir,
    filePath: temp.filePath,
    connection: Object.hasOwn(options, 'connection') ? options.connection : openConnection(),
    services: host.services,
    organizeEnabled: options.organizeEnabled ?? true,
    now: () => clock.value,
  })
  return {
    ...host,
    temp,
    store: temp.store,
    mounted,
    clock,
    cleanup: async () => {
      await mounted.cleanup()
      await temp.cleanup()
    },
  }
}

const admit = async (mounted, runId, overrides = {}) => {
  const { res, json } = await estimateOrganizeRun(mounted, { runId, ...overrides })
  assert.equal(res.statusCode, 200, JSON.stringify(json))
  assert.equal(typeof json.admission?.token, 'string')
  const input = { profileId: 'default', runId, ticket: json.admission.token, confirmDeep: false, allowOverLimit: false }
  return { input, admission: json.admission }
}

const claimNames = async (host) => (await readdir(host.temp.storages)).filter((name) => name.startsWith('organize-run-claim-'))

const remount = (host) => mountRoutes({
  store: host.store, dir: host.temp.dir, filePath: host.temp.filePath,
  connection: openConnection(), services: host.services, organizeEnabled: true, now: () => host.clock.value,
})

/* ------------------------------------------------------- lifecycle HTTP */

test('old plan route cannot bill, regardless of the shape of its body', async (t) => {
  const host = await makeMounted({ sessions: [session()] })
  t.after(host.cleanup)
  for (const req of [makeRequest({ method: 'POST', body: '<invalid>' }), makeRequest({ method: 'POST', headers: jsonHeaders, body: '{' }),
    makeRequest({ method: 'POST', headers: jsonHeaders, body: JSON.stringify({ profileId: 'default', mode: 'quick', allowOverLimit: true }) })]) {
    const response = await host.mounted.call(ORGANIZE_PLAN_PATH, req)
    assert.equal(response.res.statusCode, 409)
    assert.equal(response.json.code, 'organize-client-refresh-required')
  }
  assert.equal(host.llmState.streams.length, 0)
})

test('ack before model unblocks; same run across retry or windows; status and result do not run model or write group doc', async (t) => {
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  const host = await makeMounted({ sessions: [session()], hostOptions: { llmOptions: {
    beforeReply: () => { entered.resolve(); return release.promise },
    usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
  } } })
  t.after(async () => { release.resolve(); await host.cleanup() })
  const { input } = await admit(host.mounted, 'http-ack')
  const before = await readFile(host.temp.filePath)
  const [a, b] = await Promise.all([postOrganize(host.mounted, organizePaths.start, input), postOrganize(host.mounted, organizePaths.start, input)])
  assert.deepEqual([a.res.statusCode, b.res.statusCode], [202, 202])
  assert.equal(a.json.run.runId, input.runId)
  assert.deepEqual(a.json, b.json)
  await entered.promise
  const status = await getOrganizeRun(host.mounted, organizePaths.status, { profileId: 'default' })
  assert.equal(status.json.run.state, 'running')
  assert.equal((await getOrganizeRun(host.mounted, organizePaths.result, inputQuery(input))).json.code, 'organize-run-not-ready')
  const competing = await admit(host.mounted, 'http-competing')
  assert.equal((await postOrganize(host.mounted, organizePaths.start, competing.input)).json.code, 'organize-run-busy')
  host.clock.value += 20 * 60 * 1000
  release.resolve()
  const ready = await waitOrganizeRun(host.mounted, inputQuery(input))
  assert.equal(ready.json.run.state, 'ready')
  assert.equal(ready.json.run.expiresAt, host.clock.value + 15 * 60 * 1000)
  const counts = host.counters.listSessions
  const first = await getOrganizeRun(host.mounted, organizePaths.result, inputQuery(input))
  const again = await getOrganizeRun(host.mounted, organizePaths.result, inputQuery(input))
  assert.equal(first.res.statusCode, 200)
  assert.equal(typeof first.json.planId, 'string')
  assert.deepEqual(first.json, again.json)
  assert.deepEqual(first.json.usage, { calls: 1, inputTokens: 0, outputTokens: 0, totalTokens: 0, completeness: 'reported' })
  assert.equal(host.llmState.streams.length, 1)
  assert.equal(host.counters.listSessions, counts)
  assert.deepEqual(await readFile(host.temp.filePath), before)
  assert.equal((await claimNames(host)).length, 1)
})

test('provider max-tokens is an allowlisted end-to-end truncated failure, with no extra spend', async (t) => {
  const usage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 }
  const host = await makeMounted({ sessions: [session()], hostOptions: { llmOptions: { finishKind: 'max-tokens', usage } } })
  t.after(host.cleanup)
  const before = await readFile(host.temp.filePath)
  const failed = await runOrganize(host.mounted, { runId: 'output-truncated' })
  assert.deepEqual(failed.json.run.error, { code: 'organize-llm-failed', reason: 'truncated', stage: 'quick' })
  assert.equal(failed.json.run.state, 'failed')
  assert.deepEqual(failed.json.run.usage, { ...usage, calls: 1, completeness: 'reported' })
  assert.equal((await getOrganizeRun(host.mounted, organizePaths.result, inputQuery(failed.startInput))).json.code, 'organize-run-not-ready')
  const replay = await postOrganize(host.mounted, organizePaths.start, failed.startInput)
  assert.deepEqual(replay.json.run.error, failed.json.run.error)
  assert.equal(host.llmState.streams.length, 1)
  const logPath = join(host.temp.storages, 'dsh-session-grove.organize.ndjson')
  const log = (await readFile(logPath, 'utf8')).trim().split('\n').map((line) => JSON.parse(line))
  assert.ok(log.some((row) => row.event === 'attempt-error' && row.reason === 'truncated' && row.truncated === true))
  assert.deepEqual(await readFile(host.temp.filePath), before)
})

const zeroProviderUsage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 }
const nativeFailure = (code, status) => ({ code, status, message: 'SYNTHETIC_PRIVATE_PROVIDER_FAILURE' })
const oversizedFailure = nativeFailure('INVALID_REQUEST', 413)

for (const { name, finishReason, afterFinish, thrown, prepare, cancel, expected } of [
  { name: 'max-tokens finish', finishReason: { kind: 'max-tokens' }, expected: ['organize-llm-failed', 'truncated'] },
  { name: 'quota finish', finishReason: { kind: 'error', failure: nativeFailure('ACCOUNT_QUOTA_EXHAUSTED') },
    expected: ['organize-llm-failed', 'quota'] },
  { name: 'HTTP 413 finish followed by a transport timeout', finishReason: { kind: 'error', failure: oversizedFailure },
    afterFinish: () => { throw new DOMException('synthetic timeout', 'TimeoutError') },
    expected: ['organize-too-large', 'model-budget-exceeded'] },
  { name: 'thrown auth failure', thrown: nativeFailure('UNAUTHORIZED', 401), expected: ['organize-llm-failed', 'auth'] },
  { name: 'prepare credential failure', prepare: nativeFailure('MISSING_CREDENTIAL'), expected: ['organize-llm-failed', 'credential'] },
  { name: 'caller cancellation with HTTP 413 finish', finishReason: { kind: 'error', failure: oversizedFailure }, cancel: true },
]) {
  test(`deadline settlement preserves ${name}`, { timeout: 10_000 }, async (t) => {
    let monotonic = 100
    const realNow = performance.now.bind(performance)
    t.mock.method(performance, 'now', () => monotonic)
    const entered = Promise.withResolvers()
    const release = Promise.withResolvers()
    const host = await makeMounted({ sessions: [session()], hostOptions: { llmOptions: {
      usage: zeroProviderUsage,
      finishReason,
      afterFinish,
      afterUsage: async () => {
        monotonic += 90_001
        entered.resolve()
        await release.promise
        if (thrown) throw Object.assign(new Error(thrown.message), thrown)
      },
      onPrepare: (config) => {
        if (!prepare || config.maxTokens === undefined) return // metadata-only preflight
        monotonic += 90_001
        throw Object.assign(new Error(prepare.message), prepare)
      },
    } } })
    t.after(async () => { release.resolve(); await host.cleanup() })
    const { input } = await admit(host.mounted, 'deadline-terminal')
    const query = inputQuery(input)
    const before = await readFile(host.temp.filePath)
    assert.equal((await postOrganize(host.mounted, organizePaths.start, input)).res.statusCode, 202)
    if (!prepare) {
      await entered.promise
      if (cancel) {
        const stopping = await postOrganize(host.mounted, organizePaths.cancel, { ...query, action: 'cancel' })
        assert.equal(stopping.json.run.state, 'cancelling')
        assert.equal(stopping.json.run.usage, null)
      }
      release.resolve()
    }
    const { json: { run } } = await waitOrganizeRun(host.mounted, query, realNow)
    assert.equal(run.state, cancel ? 'cancelled' : 'failed')
    assert.deepEqual(run.error, cancel ? null : { code: expected[0], reason: expected[1], stage: 'quick' })
    assert.equal(host.llmState.prepares.filter(({ config }) => config.maxTokens !== undefined).length, 1)
    assert.equal(host.llmState.streams.length, prepare ? 0 : 1)
    assert.deepEqual(run.usage, prepare ? null : { ...zeroProviderUsage, calls: 1, completeness: 'reported' })
    const result = await getOrganizeRun(host.mounted, organizePaths.result, query)
    assert.equal(result.json.code, 'organize-run-not-ready')
    assert.equal('planId' in result.json, false)
    assert.deepEqual(await readFile(host.temp.filePath), before)
  })
}

test('overdue valid provider stops retain the run slot through drain and only use the timeout retries', async (t) => {
  // Advance monotonically without pumping the native AbortSignal timer, as
  // happens when a provider monopolizes the JS turn before reporting a stop.
  let monotonic = 100
  const realNow = performance.now.bind(performance)
  t.mock.method(performance, 'now', () => monotonic)
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  let attempts = 0
  const usage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 }
  const host = await makeMounted({ sessions: [session()], hostOptions: { llmOptions: {
    beforeReply: async () => {
      monotonic += 90_001
      if (++attempts === 1) { entered.resolve(); await release.promise }
    },
    usage,
  } } })
  t.after(async () => { release.resolve(); await host.cleanup() })
  const { input } = await admit(host.mounted, 'overdue-provider')
  assert.equal((await postOrganize(host.mounted, organizePaths.start, input)).res.statusCode, 202)
  await entered.promise
  try {
    const competing = await admit(host.mounted, 'before-drain')
    assert.equal((await postOrganize(host.mounted, organizePaths.start, competing.input)).json.code, 'organize-run-busy')
    assert.equal((await getOrganizeRun(host.mounted, organizePaths.result, inputQuery(input))).json.code, 'organize-run-not-ready')
    assert.equal(host.llmState.streams.length, 1)
  } finally { release.resolve() }
  const failed = (await waitOrganizeRun(host.mounted, inputQuery(input), realNow)).json.run
  assert.equal(failed.state, 'failed')
  assert.deepEqual(failed.error, { code: 'organize-llm-failed', reason: 'timeout', stage: 'quick' })
  assert.deepEqual(failed.usage, { ...usage, calls: 2, completeness: 'reported' })
  assert.equal(host.llmState.streams.length, 2)
  assert.equal((await getOrganizeRun(host.mounted, organizePaths.result, inputQuery(input))).json.code, 'organize-run-not-ready')
  assert.equal((await host.store.peek()).revision, 1)
})

const inputQuery = ({ runId, profileId }) => ({ runId, profileId })

test('T5 round 2: named status projects only scoped negative admission state', async (t) => {
  const host = await makeMounted({ sessions: [session()] })
  t.after(host.cleanup)
  const { input } = await admit(host.mounted, 'undelivered')
  const scoped = await getOrganizeRun(host.mounted, organizePaths.status, { profileId: input.profileId, runId: input.runId })
  assert.equal(scoped.res.statusCode, 404)
  assert.deepEqual(scoped.json, { ok: false, code: 'organize-run-not-found', message: 'organize-run-not-found', admissionState: 'unconsumed' })
  const foreign = await getOrganizeRun(host.mounted, organizePaths.status, { profileId: 'p-other', runId: input.runId })
  const foreignMissing = await getOrganizeRun(host.mounted, organizePaths.status, { profileId: 'p-other', runId: 'never-signed' })
  assert.deepEqual(foreign.json, foreignMissing.json)
  assert.equal(foreign.json.admissionState, 'closed')
  const discovery = await getOrganizeRun(host.mounted, organizePaths.status, { profileId: input.profileId })
  assert.deepEqual(discovery.json, { ok: true, run: null })
})

test('keeps unauthorized and cross-profile runs private and permits status/cancel when disabled', async (t) => {
  let enabled = true
  const host = await makeMounted({ sessions: [session()], organizeEnabled: () => enabled })
  t.after(host.cleanup)
  const plan = await runOrganize(host.mounted, { runId: 'private-run' })
  assert.equal(plan.res.statusCode, 200)
  const query = { profileId: 'p-other', runId: 'private-run' }
  for (const path of [organizePaths.status, organizePaths.result]) {
    const other = await getOrganizeRun(host.mounted, path, query)
    assert.equal(other.json.code, 'organize-run-not-found')
    assert.equal(other.res.statusCode, 404)
    assert.equal('planId' in other.json, false)
  }
  for (const input of [{ ...plan.startInput, ...query }, { ...plan.startInput, confirmDeep: true }, { ...plan.startInput, allowOverLimit: true }]) {
    const conflict = await postOrganize(host.mounted, organizePaths.start, input)
    assert.equal(conflict.json.code, 'organize-run-conflict')
    assert.equal('run' in conflict.json, false)
  }
  const changedScope = await estimateOrganizeRun(host.mounted, { runId: 'private-run', logic: { preset: 'topic', text: 'other' } })
  assert.equal(changedScope.json.code, 'organize-run-conflict')
  host.mounted.ctx.get = () => undefined
  const denied = await getOrganizeRun(host.mounted, organizePaths.status, inputQuery(plan.startInput))
  assert.equal(denied.res.statusCode, 503)
  host.mounted.ctx.get = (name) => name === 'connection' ? openConnection() : host.services[name]
  enabled = false
  assert.equal((await getOrganizeRun(host.mounted, organizePaths.status, inputQuery(plan.startInput))).json.run.state, 'ready')
  assert.equal((await getOrganizeRun(host.mounted, organizePaths.result, inputQuery(plan.startInput))).res.statusCode, 403)
  assert.equal((await postOrganize(host.mounted, organizePaths.start, plan.startInput)).res.statusCode, 403)
  const release = await postOrganize(host.mounted, organizePaths.cancel, { ...inputQuery(plan.startInput), action: 'release' })
  assert.equal(release.json.run.state, 'closed')
})

test('cancelling drains same-slot cumulative usage without advancing work', async (t) => {
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  const host = await makeMounted({ sessions: [session()], hostOptions: { llmOptions: {
    beforeReply: () => { entered.resolve(); return release.promise },
  } } })
  t.after(async () => { release.resolve(); await host.cleanup() })
  const { input } = await admit(host.mounted, 'drain')
  assert.equal((await postOrganize(host.mounted, organizePaths.start, input)).res.statusCode, 202)
  await entered.promise
  const query = inputQuery(input)
  const cancel = { ...query, action: 'cancel' }
  const stopping = await postOrganize(host.mounted, organizePaths.cancel, cancel)
  assert.equal(stopping.json.run.state, 'cancelling')
  assert.equal(stopping.json.run.usage, null)
  assert.deepEqual((await postOrganize(host.mounted, organizePaths.cancel, cancel)).json, stopping.json)
  release.resolve()
  const stopped = (await waitOrganizeRun(host.mounted, query)).json.run
  assert.equal(stopped.state, 'cancelled')
  assert.equal(stopped.stage, stopping.json.run.stage)
  assert.deepEqual(stopped.progress, stopping.json.run.progress)
  assert.deepEqual(stopped.usage, { calls: 1, inputTokens: 100, outputTokens: 20, totalTokens: 120, completeness: 'reported' })
  assert.equal(host.llmState.streams.length, 1)
})

test('diagnoses response close before finish without logging prompts, credentials, or raw errors', async (t) => {
  const prompt = 'SYNTHETIC_PROMPT_SENTINEL'
  const credential = 'SYNTHETIC_CREDENTIAL_SENTINEL'
  const host = await makeMounted({ sessions: [session({ outline: [prompt] })], hostOptions: { llmOptions: {
    beforeReply: () => { throw Object.assign(new Error(credential), { code: 'INVALID_REQUEST', status: 413 }) },
  } } })
  t.after(host.cleanup)
  const { input } = await admit(host.mounted, 'delivery', { logic: { preset: 'topic', text: prompt } })
  const early = makeResponse()
  const failed = makeResponse()
  const close = postOrganize(host.mounted, organizePaths.start, input, early)
  // Early close can occur before body parsing or acceptance, not just after end.
  early.emit('close')
  await close
  early.emit('finish')
  const status = await waitOrganizeRun(host.mounted, inputQuery(input))
  assert.equal(status.json.run.error.reason, 'model-budget-exceeded')
  await getOrganizeRun(host.mounted, organizePaths.result, inputQuery(input), failed)
  failed.emit('finish')
  failed.emit('close')
  const logText = await readFile(join(host.temp.storages, 'dsh-session-grove.organize.ndjson'), 'utf8')
  assert.equal(logText.includes(prompt), false)
  assert.equal(logText.includes(credential), false)
  assert.equal(logText.includes(input.ticket), false)
  const events = logText.trim().split('\n').map(JSON.parse)
  const outcomes = events.filter((event) => event.event.startsWith('response-'))
  assert.deepEqual(outcomes.map(({ event, operation }) => [event, operation]), [['response-close', 'start'], ['response-finish', 'result']])
  assert.equal(outcomes.every(({ runId, hostEpoch, seq }) => runId === input.runId && hostEpoch === status.json.run.hostEpoch && Number.isInteger(seq)), true)
})

test('a mounted owner remains busy while teardown drains an abort-ignoring stream', async (t) => {
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  const host = await makeMounted({ sessions: [session()], hostOptions: { llmOptions: {
    beforeReply: () => { entered.resolve(); return release.promise },
  } } })
  t.after(async () => { release.resolve(); await host.cleanup() })
  const { input } = await admit(host.mounted, 'remount-draining')
  assert.equal((await postOrganize(host.mounted, organizePaths.start, input)).res.statusCode, 202)
  await entered.promise
  const [claim] = await claimNames(host)
  const stopping = host.mounted.disposeAll()
  const second = await remount(host)
  t.after(second.cleanup)
  const busy = await getOrganizeRun(second, organizePaths.status, inputQuery(input))
  assert.equal(busy.json.code, 'organize-run-owner-busy')
  assert.deepEqual(await claimNames(host), [claim])
  release.resolve()
  await stopping
  const interrupted = await getOrganizeRun(second, organizePaths.status, inputQuery(input))
  assert.equal(interrupted.json.run.state, 'interrupted')
  assert.equal(host.llmState.streams.length, 1)
})

test('remount retries the exact failed disposer before reacquiring and invalidates old tickets', async (t) => {
  const host = await makeMounted({ sessions: [session()] })
  t.after(host.cleanup)
  const oldTicket = (await admit(host.mounted, 'old-ticket')).input
  const plan = await runOrganize(host.mounted, { runId: 'restart' })
  assert.equal(plan.res.statusCode, 200)
  const oldEpoch = (await getOrganizeRun(host.mounted, organizePaths.status, inputQuery(plan.startInput))).json.run.hostEpoch
  const [oldClaim] = await claimNames(host)
  const orig = fs.unlink
  let block = true
  let attempts = 0
  t.mock.method(fs, 'unlink', async (path) => {
    if (path === join(host.temp.storages, oldClaim)) {
      attempts += 1
      if (block) throw Object.assign(new Error('do not log this'), { code: 'EBUSY' })
    }
    return orig(path)
  })
  syncBuiltinESMExports()
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports() })
  const second = await remount(host)
  t.after(second.cleanup)
  const busy = await getOrganizeRun(second, organizePaths.status, { profileId: 'default' })
  assert.equal(busy.json.code, 'organize-run-owner-busy')
  await host.mounted.disposeAll()
  assert.deepEqual(await claimNames(host), [oldClaim])
  const rejected = await getOrganizeRun(second, organizePaths.status, { profileId: 'default' })
  assert.equal(rejected.json.code, 'organize-run-owner-busy')
  assert.deepEqual(await claimNames(host), [oldClaim])
  assert.equal(attempts, 8)
  block = false
  // Cordis can re-evaluate a module on reload. Retrying must still target
  // the disposer retained by the old evaluation, not race its live claim.
  const { createOrganizeRunHost } = await import('../../src/host/organize-run-host.js?test-remount')
  const reevaluated = createOrganizeRunHost({ storageDir: host.temp.storages, log() {} })
  t.after(() => reevaluated.dispose())
  await reevaluated.get()
  assert.equal(attempts, 9)
  await reevaluated.dispose()
  const found = await getOrganizeRun(second, organizePaths.status, { profileId: 'default' })
  assert.equal(found.json.run.runId, 'restart')
  assert.equal(found.json.run.state, 'interrupted')
  assert.equal(found.json.run.seq, 0)
  assert.notEqual(found.json.run.hostEpoch, oldEpoch)
  assert.notEqual((await claimNames(host))[0], oldClaim)
  assert.equal((await postOrganize(second, organizePaths.start, oldTicket)).json.code, 'organize-admission-expired')
  assert.equal((await getOrganizeRun(second, organizePaths.result, inputQuery(plan.startInput))).json.code, 'organize-run-not-ready')
  assert.equal(host.llmState.streams.length, 1)
})

/* --------------------------------------------------------------- status */

test('GET organize/status reports capability, model and counts (running included)', async (t) => {
  const sessions = [
    session({ id: 's-1' }),
    session({ id: 's-2', blank: true }),
    session({ id: 's-3', projection: 'none', blank: undefined }),
    session({ id: 's-4', live: true, running: true }),
    session({ id: 's-5', archived: true }),
    session({ id: 's-6', origin: 'subagent' }),
  ]
  const host = await makeMounted({ sessions, runningIds: ['s-4'], ungrouped: [] })
  t.after(host.cleanup)
  const { res, json } = await get(host.mounted, ORGANIZE_STATUS_PATH)
  assert.equal(res.statusCode, 200)
  assert.deepEqual(json, {
    ok: true,
    enabled: true,
    available: true,
    reason: null,
    model: { provider: 'prov', model: 'model' },
    counts: { eligibleTotal: 4, candidates: 2, empty: 1, unverified: 1, groups: 1, running: 1 },
  })
})

test('status reports enabled=false when the config flag is off, and every route but cancel answers 403', async (t) => {
  const host = await makeMounted({ sessions: [session()], organizeEnabled: false })
  t.after(host.cleanup)
  const status = await get(host.mounted, ORGANIZE_STATUS_PATH)
  assert.equal(status.res.statusCode, 403)
  assert.equal(status.json.code, 'organize-disabled')
  const estimate = await post(host.mounted, ORGANIZE_ESTIMATE_PATH, { profileId: 'default', mode: 'quick', logic: { preset: '', text: '' } })
  assert.equal(estimate.res.statusCode, 403)
  const plan = await post(host.mounted, ORGANIZE_PLAN_PATH, {
    profileId: 'default',
    mode: 'quick',
    logic: { preset: '', text: '' },
    allowOverLimit: false,
  })
  assert.equal(plan.res.statusCode, 403)
  const apply = await post(host.mounted, ORGANIZE_APPLY_PATH, {
    profileId: 'default',
    planId: 'plan-1',
    baseRevision: 1,
    groups: [],
    assignments: [],
    allowChanged: [],
  })
  assert.equal(apply.res.statusCode, 403)
  // `cancel` is profile-agnostic and not config-gated (spec §3.15 lists 422/503).
  const cancel = await post(host.mounted, ORGANIZE_CANCEL_PATH, { planId: 'plan-1' })
  assert.equal(cancel.res.statusCode, 200)
  assert.deepEqual(cancel.json, { ok: true })
})

test('status stays 200 with available:false and counts:null for each missing capability', async (t) => {
  const sessions = [session()]
  const cases = [
    ['no-llm', { omit: ['llm'] }, true],
    ['no-provider', { hostOptions: { llmOptions: { providers: [] } } }, true],
    ['no-model', { hostOptions: { llmOptions: { models: [] } } }, true],
    ['no-model', { hostOptions: { selection: null } }, true],
    ['no-query', { omit: ['sessionQuery'] }, false],
    ['no-query', { omit: ['sessions.get'] }, false],
    ['no-cache', { omit: ['sessionProjectionCache'] }, false],
    ['no-projections', { omit: ['sessionProjections'] }, false],
    ['no-agent', { omit: ['agents'] }, false],
    ['no-registry', { omit: ['registry-not-array'] }, false],
  ]
  for (const [reason, options, hidesModel] of cases) {
    const host = await makeMounted({ sessions, ...options })
    t.after(host.cleanup)
    const { res, json } = await get(host.mounted, ORGANIZE_STATUS_PATH)
    assert.equal(res.statusCode, 200, reason)
    assert.equal(json.ok, true, reason)
    assert.equal(json.available, false, reason)
    assert.equal(json.reason, reason, reason)
    assert.equal(json.counts, null, reason)
    assert.deepEqual(json.model, hidesModel ? null : { provider: 'prov', model: 'model' }, reason)
    assert.equal(json.enabled, true, reason)
  }
})

test('status reports no-projections when every eligible session lacks the projection rows', async (t) => {
  const sessions = [
    session({ id: 's-1', projection: 'none', blank: undefined }),
    session({ id: 's-2', projection: 'none', blank: undefined }),
  ]
  const host = await makeMounted({ sessions })
  t.after(host.cleanup)
  const { res, json } = await get(host.mounted, ORGANIZE_STATUS_PATH)
  assert.equal(res.statusCode, 200)
  assert.equal(json.available, false)
  assert.equal(json.reason, 'no-projections')
  assert.equal(json.counts, null)
  assert.deepEqual(json.model, { provider: 'prov', model: 'model' })
})

test('status caches one enumeration per profileId+revision for 30 seconds', async (t) => {
  const host = await makeMounted({ sessions: [session({ id: 's-1' }), session({ id: 's-2' })] })
  t.after(host.cleanup)
  await get(host.mounted, ORGANIZE_STATUS_PATH)
  assert.equal(host.counters.listSessions, 1)
  await get(host.mounted, ORGANIZE_STATUS_PATH)
  assert.equal(host.counters.listSessions, 1, 'second read is served from the cache')
  host.clock.value += 29_000
  await get(host.mounted, ORGANIZE_STATUS_PATH)
  assert.equal(host.counters.listSessions, 1, 'still inside the 30s window')
  host.clock.value += 2_000
  await get(host.mounted, ORGANIZE_STATUS_PATH)
  assert.equal(host.counters.listSessions, 2, 'cache expires after 30 seconds')
  // A new document revision invalidates immediately.
  await host.store.commit(1, { version: 1, groups: [], ungrouped: [] })
  await get(host.mounted, ORGANIZE_STATUS_PATH)
  assert.equal(host.counters.listSessions, 3, 'revision change busts the cache')
})

/* ------------------------------------------------------- transport gates */

test('the fence runs before everything: no connection -> 503 fence-unavailable', async (t) => {
  const host = await makeMounted({ sessions: [session()], connection: undefined })
  t.after(host.cleanup)
  const status = await get(host.mounted, ORGANIZE_STATUS_PATH)
  assert.equal(status.res.statusCode, 503)
  assert.equal(status.json.code, 'fence-unavailable')
  const estimate = await post(host.mounted, ORGANIZE_ESTIMATE_PATH, { profileId: 'default', mode: 'quick' })
  assert.equal(estimate.res.statusCode, 503)
})

test('the organize surface registers exactly the eight paths and never /organize/signal', async (t) => {
  const host = await makeMounted({ sessions: [session()] })
  t.after(host.cleanup)
  const paths = host.mounted.routes.map((route) => route.path)
  for (const path of [
    ORGANIZE_STATUS_PATH,
    ORGANIZE_ESTIMATE_PATH,
    ORGANIZE_PLAN_PATH,
    ORGANIZE_APPLY_PATH,
    ORGANIZE_CANCEL_PATH,
    organizePaths.start,
    organizePaths.status,
    organizePaths.result,
  ]) {
    assert.equal(paths.includes(path), true, `${path} must be registered`)
    assert.equal(host.mounted.mounted.routes.includes(path), true, `${path} must be reported`)
  }
  assert.equal(paths.some((path) => path === '/dsh-session-grove/organize/signal'), false)
  assert.equal(host.mounted.mounted.routes.some((path) => path.includes('/organize/signal')), false)
  await assert.rejects(
    () => host.mounted.call('/dsh-session-grove/organize/signal', makeRequest({ method: 'POST' })),
    /route not registered/,
  )
})

test('method and content-type gates answer 405/415 before any body work', async (t) => {
  const host = await makeMounted({ sessions: [session()] })
  t.after(host.cleanup)
  const wrongMethod = await host.mounted.call(
    ORGANIZE_STATUS_PATH,
    makeRequest({ method: 'POST', headers: jsonHeaders, body: '{}' }),
  )
  assert.equal(wrongMethod.res.statusCode, 405)
  assert.equal(wrongMethod.res.headers.allow, 'GET')
  const getOnEstimate = await get(host.mounted, ORGANIZE_ESTIMATE_PATH)
  assert.equal(getOnEstimate.res.statusCode, 405)
  assert.equal(getOnEstimate.res.headers.allow, 'POST')
  const wrongType = await host.mounted.call(
    ORGANIZE_ESTIMATE_PATH,
    makeRequest({ method: 'POST', headers: { 'content-type': 'text/plain' }, body: '{}' }),
  )
  assert.equal(wrongType.res.statusCode, 415)
  assert.equal(wrongType.json.code, 'unsupported-media-type')
})

test('a body above 64 KiB answers 413 and an unparseable body answers 400', async (t) => {
  const host = await makeMounted({ sessions: [session()] })
  t.after(host.cleanup)
  assert.equal(MAX_ORGANIZE_BODY_BYTES, 64 * 1024)
  const oversized = 'x'.repeat(MAX_ORGANIZE_BODY_BYTES + 1)
  const tooLarge = await host.mounted.call(
    ORGANIZE_ESTIMATE_PATH,
    makeRequest({ method: 'POST', headers: jsonHeaders, body: oversized }),
  )
  assert.equal(tooLarge.res.statusCode, 413)
  assert.equal(tooLarge.json.code, 'payload-too-large')
  const broken = await host.mounted.call(
    ORGANIZE_ESTIMATE_PATH,
    makeRequest({ method: 'POST', headers: jsonHeaders, body: '{not json' }),
  )
  assert.equal(broken.res.statusCode, 400)
  assert.equal(broken.json.code, 'bad-request')
})

test('a literal JSON null body answers 422 organize-invalid and ends the response', async (t) => {
  const host = await makeMounted({ sessions: [session()] })
  t.after(host.cleanup)
  const { res, json } = await host.mounted.call(
    ORGANIZE_ESTIMATE_PATH,
    makeRequest({ method: 'POST', headers: jsonHeaders, body: 'null' }),
  )
  assert.equal(res.ended, true, 'the response must be finished, never left hanging')
  assert.equal(res.statusCode, 422)
  assert.equal(json.ok, false)
  assert.equal(json.code, 'organize-invalid')
  assert.equal(json.reason, 'body')
  assert.equal(typeof json.message, 'string')
})

test('schema violations answer 422 organize-invalid with a stable reason', async (t) => {
  const host = await makeMounted({ sessions: [session()] })
  t.after(host.cleanup)
  const cases = [
    [ORGANIZE_ESTIMATE_PATH, [], 'body'],
    [ORGANIZE_ESTIMATE_PATH, { mode: 'quick' }, 'profileId'],
    [ORGANIZE_ESTIMATE_PATH, { profileId: 'default', mode: 'hyper' }, 'mode'],
    [ORGANIZE_ESTIMATE_PATH, { profileId: 'default', mode: 'quick', logic: 'text' }, 'logic'],
    [ORGANIZE_ESTIMATE_PATH, { profileId: 'default', mode: 'quick', logic: { preset: 'nope' } }, 'logic'],
    [
      ORGANIZE_ESTIMATE_PATH,
      { profileId: 'default', mode: 'quick', logic: { preset: 'topic', timeBuckets: { 's-1': 'today' } } },
      'timeBuckets',
    ],
    [
      ORGANIZE_ESTIMATE_PATH,
      { profileId: 'default', mode: 'quick', logic: { preset: 'time', timeBuckets: { 's-1': 'yesterday' } } },
      'timeBuckets',
    ],
    [ORGANIZE_ESTIMATE_PATH, { profileId: 'default', mode: 'quick', updatedAtById: [] }, 'updatedAtById'],
    [ORGANIZE_ESTIMATE_PATH, { profileId: 'default', mode: 'quick', currentSessionId: 7 }, 'currentSessionId'],
    [organizePaths.start, { profileId: 'default', runId: 'r', ticket: 't', confirmDeep: false }, 'allowOverLimit'],
    [organizePaths.start, { profileId: 'default', runId: 'r', ticket: 't', confirmDeep: false, allowOverLimit: false, mode: 'quick' }, 'body'],
    [ORGANIZE_ESTIMATE_PATH, { profileId: 'default', mode: 'quick', protocol: 'background-v1', runId: 'r'.repeat(65) }, 'runId'],
    [ORGANIZE_ESTIMATE_PATH, { profileId: 'default', mode: 'quick', protocol: 'background-v1', runId: 'r' }, 'modelSelection'],
    [ORGANIZE_CANCEL_PATH, { planId: 'p', profileId: 'default', runId: 'r', action: 'release' }, 'body'],
    [ORGANIZE_APPLY_PATH, { profileId: 'default', planId: 'p', baseRevision: -1 }, 'baseRevision'],
    [ORGANIZE_APPLY_PATH, { profileId: 'default', planId: '', baseRevision: 1, assignments: [] }, 'planId'],
    [ORGANIZE_APPLY_PATH, { profileId: 'default', planId: 'p', baseRevision: 1 }, 'assignments'],
    [
      ORGANIZE_APPLY_PATH,
      { profileId: 'default', planId: 'p', baseRevision: 1, assignments: [{ sessionId: 's-1', target: {} }] },
      'assignments',
    ],
    [
      ORGANIZE_APPLY_PATH,
      {
        profileId: 'default',
        planId: 'p',
        baseRevision: 1,
        assignments: [],
        groups: [{ ref: 'n1', name: 'x', parentId: 7 }],
      },
      'groups',
    ],
    [ORGANIZE_APPLY_PATH, { profileId: 'default', planId: 'p', baseRevision: 1, assignments: [], allowChanged: [7] }, 'allowChanged'],
    [ORGANIZE_CANCEL_PATH, {}, 'planId'],
    [ORGANIZE_CANCEL_PATH, { planId: '' }, 'planId'],
    [
      ORGANIZE_APPLY_PATH,
      {
        profileId: 'default',
        planId: 'p',
        baseRevision: 1,
        assignments: [],
        groups: [{ ref: 'n1', name: 'x', parentId: null, sessionIds: 'nope' }],
      },
      'groups',
    ],
    [
      ORGANIZE_APPLY_PATH,
      { profileId: 'default', planId: 'p', baseRevision: 1, assignments: [{ sessionId: '', target: { kind: 'existing', id: 'g-1' } }] },
      'assignments',
    ],
  ]
  for (const [path, body, reason] of cases) {
    const { res, json } = await post(host.mounted, path, body)
    assert.equal(res.statusCode, 422, `${path} ${JSON.stringify(body)}`)
    assert.equal(json.code, 'organize-invalid')
    assert.equal(json.reason, reason, `${path} ${JSON.stringify(body)}`)
    assert.equal(typeof json.message, 'string')
  }
})

/* ------------------------------------------------------------- estimate */

test('POST organize/estimate returns the price and counts without running', async (t) => {
  const host = await makeMounted({
    sessions: [session({ id: 's-1', live: true }), session({ id: 's-2' })],
    runningIds: ['s-1'],
  })
  t.after(host.cleanup)
  const { res, json } = await post(host.mounted, ORGANIZE_ESTIMATE_PATH, {
    profileId: 'default',
    mode: 'quick',
    logic: { preset: 'topic', text: 'by topic' },
    currentSessionId: 's-1',
    updatedAtById: { 's-1': NOW - 1000, 's-2': NOW - 2000 },
  })
  assert.equal(res.statusCode, 200)
  assert.equal(json.ok, true)
  assert.deepEqual(Object.keys(json.estimate).sort(), ['calls', 'inputTokens', 'outputTokens', 'timeMs', 'totalTokens'])
  assert.equal(json.estimate.calls, 1)
  assert.equal(json.estimate.inputTokens > 0, true)
  assert.deepEqual(json.counts, { eligibleTotal: 2, candidates: 2, empty: 0, unverified: 0, groups: 1 })
  assert.equal(host.llm !== undefined, true)
  assert.equal(host.counters.listSessions, 1, 'estimate reuses the single enumeration')
})

test('estimate rejects an unknown timeBuckets key against the candidate set', async (t) => {
  const host = await makeMounted({ sessions: [session({ id: 's-1' })] })
  t.after(host.cleanup)
  const { res, json } = await post(host.mounted, ORGANIZE_ESTIMATE_PATH, {
    profileId: 'default',
    mode: 'quick',
    logic: { preset: 'time', timeBuckets: { 's-404': 'today' } },
  })
  assert.equal(res.statusCode, 422)
  assert.equal(json.reason, 'timeBuckets')
})

test('estimate refuses a candidate count above the fast-mode ceiling', async (t) => {
  const sessions = Array.from({ length: 121 }, (_, index) => session({ id: `s-${String(index + 1)}` }))
  const host = await makeMounted({ sessions })
  t.after(host.cleanup)
  const { res, json } = await post(host.mounted, ORGANIZE_ESTIMATE_PATH, {
    profileId: 'default',
    mode: 'quick',
    logic: { preset: '', text: '' },
  })
  assert.equal(res.statusCode, 409)
  assert.equal(json.code, 'organize-too-large')
})

test('an all-empty candidate set costs nothing and never calls the model', async (t) => {
  const sessions = [session({ id: 's-1', blank: true }), session({ id: 's-2', blank: true })]
  const host = await makeMounted({ sessions })
  t.after(host.cleanup)
  const { res, json } = await post(host.mounted, ORGANIZE_ESTIMATE_PATH, {
    profileId: 'default',
    mode: 'quick',
    logic: { preset: '', text: '' },
  })
  assert.equal(res.statusCode, 200)
  assert.equal(json.counts.empty, 2)
  assert.equal(json.counts.candidates, 0)
  assert.deepEqual(json.estimate, { calls: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0, timeMs: 0 })
  assert.equal(host.llmState.prepares.length, 0, 'an empty candidate set never prepares a model call')
  assert.equal(host.llmState.streams.length, 0, 'an empty candidate set never streams a model call')
})

test('an unavailable or stale host answers 409 with the matching code and reason', async (t) => {
  const noRegistry = await makeMounted({ sessions: [session()], omit: ['registry-not-array'] })
  t.after(noRegistry.cleanup)
  const unavailable = await post(noRegistry.mounted, ORGANIZE_ESTIMATE_PATH, {
    profileId: 'default',
    mode: 'quick',
    logic: { preset: '', text: '' },
  })
  assert.equal(unavailable.res.statusCode, 409)
  assert.equal(unavailable.json.code, 'organize-unavailable')
  assert.equal(unavailable.json.reason, 'no-registry')

  const stale = await makeMounted({ sessions: [session()] })
  t.after(stale.cleanup)
  const mismatch = await post(stale.mounted, ORGANIZE_ESTIMATE_PATH, {
    profileId: 'p-other',
    mode: 'quick',
    logic: { preset: '', text: '' },
  })
  assert.equal(mismatch.res.statusCode, 409)
  assert.equal(mismatch.json.code, 'organize-stale')
  assert.equal(mismatch.json.docRevision, 1)
})

test('no-projections makes estimate fail with organize-unavailable', async (t) => {
  const sessions = [session({ id: 's-1', projection: 'none', blank: undefined })]
  const host = await makeMounted({ sessions })
  t.after(host.cleanup)
  const { res, json } = await post(host.mounted, ORGANIZE_ESTIMATE_PATH, {
    profileId: 'default',
    mode: 'quick',
    logic: { preset: '', text: '' },
  })
  assert.equal(res.statusCode, 409)
  assert.equal(json.code, 'organize-unavailable')
  assert.equal(json.reason, 'no-projections')
})

/* ----------------------------------------------------------------- plan */

test('GET organize/run/result returns the preview shape and never exposes first-message text', async (t) => {
  const sessions = [
    session({ id: 's-1', title: '甲', live: true, firstText: '完整首条消息' }),
    session({ id: 's-2', title: '乙', firstText: '冷会话预览' }),
  ]
  const host = await makeMounted({ sessions })
  t.after(host.cleanup)
  const { res, json } = await runOrganize(host.mounted, {
    profileId: 'default',
    mode: 'quick',
    logic: { preset: '', text: '' },
    allowOverLimit: false,
    currentSessionId: 's-1',
  })
  assert.equal(res.statusCode, 200)
  assert.equal(json.ok, true)
  assert.equal(typeof json.planId, 'string')
  assert.deepEqual(json.snapshot, { profileId: 'default', docRevision: 1, capturedAt: NOW })
  assert.equal(json.items.length, 2)
  assert.deepEqual(json.items.map((item) => item.sessionId), ['s-1', 's-2'])
  const first = json.items[0]
  assert.deepEqual(first, {
    sessionId: 's-1',
    title: '甲',
    updatedAt: NOW - 1000,
    current: true,
    running: false,
    confidence: 'high',
    selected: true,
    pending: false,
    target: { kind: 'new', ref: 'n1' },
    reason: 'r',
    warnings: [],
  })
  assert.deepEqual(json.groups, [{ ref: 'n1', name: '新组', parentId: null, sessionIds: ['s-1', 's-2'] }])
  assert.deepEqual(json.warnings, [])
  assert.equal(json.usage.completeness, 'reported')
  assert.equal(json.usage.totalTokens, 120)
  assert.equal(JSON.stringify(json).includes('完整首条消息'), false, 'client never receives prompt text')
  assert.equal(JSON.stringify(json).includes('冷会话预览'), false)
})

test('plan prompts the model with the fixed rule 8 time buckets and reports actual usage', async (t) => {
  const seen = []
  const host = await makeMounted({
    sessions: [session({ id: 's-1' }), session({ id: 's-2' })],
    hostOptions: {
      llmOptions: {
        reply: ({ input, options }) => {
          seen.push({ system: options.system, input })
          return assignAllReply(input)
        },
      },
    },
  })
  t.after(host.cleanup)
  const { res, json } = await runOrganize(host.mounted, {
    profileId: 'default',
    mode: 'quick',
    logic: { preset: 'time', text: '', timeBuckets: { 's-1': 'this-week', 's-2': 'older' } },
    allowOverLimit: false,
  })
  assert.equal(res.statusCode, 200)
  assert.equal(json.usage.completeness, 'reported')
  assert.equal(json.usage.totalTokens, 120)
  assert.equal(seen.length, 1)
  assert.equal(seen[0].system, QUICK_SYSTEM_PROMPT)
  assert.deepEqual(seen[0].input.logic.timeBuckets, { 's-1': 'this-week', 's-2': 'older' })
  assert.equal(JSON.stringify(seen[0].input).includes('"today"'), false, 'only the client buckets are sent')
})

test('quick plan batches large candidate sets and merges the assignments', async (t) => {
  const sessions = Array.from({ length: 33 }, (_, index) => session({ id: `s-${String(index + 1)}`, title: `会话${String(index + 1)}` }))
  const host = await makeMounted({ sessions })
  t.after(host.cleanup)
  const { res, json } = await runOrganize(host.mounted, {
    profileId: 'default',
    mode: 'quick',
    logic: { preset: '', text: '' },
    allowOverLimit: true,
    runId: 'run-batched',
  })
  assert.equal(res.statusCode, 200)
  assert.equal(host.llmState.streams.length, 3)
  assert.equal(json.items.length, 33)
  assert.equal(json.usage.calls, 3)
  assert.equal(json.groups.length, 1)
  assert.equal(json.groups[0].sessionIds.length, 33)
})

test('plan marks unassigned and unknown-target sessions as pending and keeps warnings', async (t) => {
  const reply = () =>
    JSON.stringify({
      version: 1,
      groups: [{ ref: 'n1', name: '新组', parentId: 'g-unknown' }],
      assignments: [
        { sessionId: 's-1', target: 'n1', confidence: 'low', reason: 'unsure' },
        { sessionId: 's-404', target: 'n1', confidence: 'high', reason: 'ghost' },
        { sessionId: 's-2', target: 'g-404', confidence: 'high', reason: 'missing target' },
      ],
      unassigned: [],
    })
  const host = await makeMounted({
    sessions: [session({ id: 's-1' }), session({ id: 's-2' }), session({ id: 's-3' })],
    hostOptions: { llmOptions: { reply } },
  })
  t.after(host.cleanup)
  const { res, json } = await runOrganize(host.mounted, {
    profileId: 'default',
    mode: 'quick',
    logic: { preset: 'topic', text: '' },
    allowOverLimit: false,
  })
  assert.equal(res.statusCode, 200)
  const byId = new Map(json.items.map((item) => [item.sessionId, item]))
  assert.equal(byId.get('s-1').confidence, 'low')
  assert.equal(byId.get('s-1').selected, false)
  assert.equal(byId.get('s-1').pending, true)
  assert.equal(byId.get('s-2').target, null, 'unknown target becomes unassigned')
  assert.equal(byId.get('s-2').pending, true)
  assert.equal(byId.get('s-3').pending, true, 'missing assignment is pending, never selected')
  assert.equal(byId.get('s-3').reason, 'missing')
  const codes = json.warnings.map((warning) => warning.code)
  assert.equal(codes.includes('unknown-session'), true)
  assert.equal(codes.includes('invalid-target'), true)
  assert.equal(codes.includes('unknown-parent'), true)
  assert.equal(codes.includes('missing-assignment'), true)
})

test('empty background run settles with no model call or result', async (t) => {
  const host = await makeMounted({ sessions: [session({ id: 's-1', blank: true })] })
  t.after(host.cleanup)
  const { res, json } = await runOrganize(host.mounted, {
    profileId: 'default',
    mode: 'quick',
    logic: { preset: '', text: '' },
    allowOverLimit: false,
  })
  assert.equal(res.statusCode, 200)
  assert.equal(json.run.state, 'empty')
  assert.equal(json.run.usage, null)
  assert.equal(host.llmState.streams.length, 0)
  assert.equal((await getOrganizeRun(host.mounted, organizePaths.result, inputQuery(json.run))).json.code, 'organize-run-not-ready')
})

test('plan refuses an estimate above the 100k confirmation gate unless allowOverLimit', async (t) => {
  const sessions = Array.from({ length: 100 }, (_, index) =>
    session({
      id: `s-${String(index + 1)}`,
      title: '长'.repeat(400),
      outline: ['长'.repeat(50)],
      live: true,
      firstText: '长'.repeat(600),
    }),
  )
  const host = await makeMounted({ sessions })
  t.after(host.cleanup)
  const denied = await runOrganize(host.mounted, {
    profileId: 'default',
    mode: 'deep',
    confirmDeep: true,
    logic: { preset: '', text: '' },
    allowOverLimit: false,
  })
  assert.equal(denied.res.statusCode, 409)
  assert.equal(denied.json.code, 'organize-too-large')
})

/* --------------------------------------------------------------- cancel */

test('release is idempotent and drops a cached result', async (t) => {
  const host = await makeMounted({ sessions: [session()] })
  t.after(host.cleanup)
  const plan = await runOrganize(host.mounted, {
    profileId: 'default',
    mode: 'quick',
    logic: { preset: '', text: '' },
    allowOverLimit: false,
  })
  assert.equal(plan.res.statusCode, 200)
  const body = { ...inputQuery(plan.startInput), action: 'release' }
  const first = await post(host.mounted, ORGANIZE_CANCEL_PATH, body)
  assert.equal(first.res.statusCode, 200)
  assert.equal(first.json.run.state, 'closed')
  const second = await post(host.mounted, ORGANIZE_CANCEL_PATH, body)
  assert.deepEqual(second.json, first.json)
  const apply = await post(host.mounted, ORGANIZE_APPLY_PATH, {
    profileId: 'default',
    planId: plan.json.planId,
    baseRevision: 1,
    groups: [],
    assignments: [],
    allowChanged: [],
  })
  assert.equal(apply.res.statusCode, 409)
  assert.equal(apply.json.code, 'organize-plan-expired')
})

/* --------------------------------------------------------- zero I/O */

test('the whole surface performs zero session-log I/O and reads projections in memory', async (t) => {
  const sessions = [
    session({ id: 's-1', live: true, firstText: '首条全文' }),
    session({ id: 's-2', title: null, titleRowMissing: true }),
  ]
  const host = await makeMounted({ sessions })
  t.after(host.cleanup)
  await get(host.mounted, ORGANIZE_STATUS_PATH)
  await runOrganize(host.mounted, {
    profileId: 'default',
    mode: 'quick',
    logic: { preset: '', text: '' },
    allowOverLimit: false,
  })
  assert.equal(host.counters.readTitleSnapshots, 0, 'readTitleSnapshots would replay cold logs')
  assert.equal(host.counters.readSession, 0)
  assert.equal(host.counters.openRead, 0)
  assert.equal(host.counters.listSessions, 3, 'one directory listing per request')
  assert.equal(
    host.counters.snapshotKeys.every((keys) => keys.length === 4 && !keys.includes('titleInput')),
    true,
  )
  assert.equal(host.counters.stateOfKeys.includes('titleInput'), true, 'live first message comes from stateOf')
  assert.equal(
    host.counters.cachedSnapshotKeys.every((keys) => keys.length === 4),
    true,
  )
})

/* ------------------------------------------- capabilities and run caching */

test('a corrupt profile document answers profile-unavailable instead of 500', async (t) => {
  const host = await makeMounted({ sessions: [session()] })
  t.after(host.cleanup)
  await writeFile(host.temp.filePath, 'this is not json', 'utf8')
  const status = await get(host.mounted, ORGANIZE_STATUS_PATH)
  assert.equal(status.res.statusCode, 200)
  assert.equal(status.json.available, false)
  assert.equal(status.json.reason, 'profile-unavailable')
  assert.equal(status.json.counts, null)
  const estimate = await post(host.mounted, ORGANIZE_ESTIMATE_PATH, {
    profileId: 'default',
    mode: 'quick',
    logic: { preset: '', text: '' },
  })
  assert.equal(estimate.res.statusCode, 409)
  assert.equal(estimate.json.code, 'organize-unavailable')
  assert.equal(estimate.json.reason, 'profile-unavailable')
})

test('the enumerator fails closed when a probed service disappears or a document is unreadable', async () => {
  const capability = { available: true, reason: null, model: { provider: 'prov', model: 'model' } }
  const doc = { version: 1, revision: 4, groups: [], ungrouped: [] }
  const manager = {
    activeId: async () => 'default',
    peekFor: async () => ({ kind: 'ok', revision: 4, doc }),
  }
  const base = makeServices({ sessions: [session()] }).services
  const enumerateWith = (services, profileManager = manager) =>
    createOrganizeEnumerator({ profileManager, getService: (name) => services[name] ?? null }).enumerate({
      probe: capability,
    })

  const noRegistry = await enumerateWith({ ...base, workspaceRegistry: { archivedSessionIds: 'nope' } })
  assert.equal(noRegistry.available, false)
  assert.equal(noRegistry.reason, 'no-registry')
  assert.deepEqual(noRegistry.candidates, [])

  const noQuery = await enumerateWith({
    ...base,
    sessionQuery: { listSessions: async () => { throw new Error('directory listing failed') } },
  })
  assert.equal(noQuery.reason, 'no-query')

  const corrupt = await enumerateWith(base, {
    activeId: async () => 'default',
    peekFor: async () => ({ kind: 'corrupt', detail: 'bad json' }),
  })
  assert.equal(corrupt.available, false)
  assert.equal(corrupt.reason, 'profile-unavailable')
  assert.equal(corrupt.docRevision, null)
})

test('the enumerator degrades on throwing optional services without crashing', async () => {
  const capability = { available: true, reason: null, model: { provider: 'prov', model: 'model' } }
  const doc = { version: 1, revision: 1, groups: [], ungrouped: [] }
  const manager = { activeId: async () => 'default', peekFor: async () => ({ kind: 'ok', revision: 1, doc }) }
  const sessions = [
    session({ id: 's-live-broken', live: true, title: '坏标题', firstText: '首条' }),
    session({ id: 's-cold-ok' }),
  ]
  const build = () => makeServices({ sessions })
  const services = build().services
  // Every optional read throws: title, predecessor, stat, sessions.get, agents.
  const throwing = {
    ...services,
    sessions: { get: () => { throw new Error('sessions.get exploded') } },
    sessionTitle: { get: () => { throw new Error('title exploded') } },
    sessionPersistence: {
      stat: (sessionId) => {
        if (sessionId === 's-live-broken') throw new Error('stat exploded')
        return { revision: 3, sizeBytes: 1000, header: { id: sessionId } }
      },
      open: () => { throw new Error('open must not run') },
    },
    agents: { get: () => { throw new Error('agents.get exploded') } },
    sessionProjectionCache: {
      cachedSnapshot: services.sessionProjectionCache.cachedSnapshot,
      cachedPredecessorTitle: () => { throw new Error('predecessor exploded') },
    },
  }
  const enumerator = createOrganizeEnumerator({ profileManager: manager, getService: (name) => throwing[name] ?? null })
  const snapshot = await enumerator.enumerate({ probe: capability })
  assert.equal(snapshot.available, true)
  assert.equal(snapshot.counts.eligibleTotal, 2)
  assert.equal(snapshot.counts.candidates, 1, 'only the cold session with a stat becomes a candidate')
  assert.equal(snapshot.candidates[0].id, 's-cold-ok')
  assert.deepEqual(snapshot.candidates[0].groupId, null)
  assert.equal(snapshot.candidates[0].running, false)

  // A live snapshot that throws is unverified; a throwing stateOf degrades to preview.
  const liveBroken = {
    ...services,
    sessionProjections: {
      snapshot: () => { throw new Error('projection exploded') },
      stateOf: () => { throw new Error('state exploded') },
    },
  }
  const broken = await createOrganizeEnumerator({ profileManager: manager, getService: (name) => liveBroken[name] ?? null }).enumerate({
    probe: capability,
  })
  assert.equal(broken.counts.unverified, 1)
  assert.equal(broken.counts.candidates, 1)
  assert.equal(broken.candidates[0].id, 's-cold-ok')

  const stateFails = {
    ...services,
    sessionProjections: {
      snapshot: services.sessionProjections.snapshot,
      stateOf: () => { throw new Error('state exploded') },
    },
  }
  const degraded = await createOrganizeEnumerator({ profileManager: manager, getService: (name) => stateFails[name] ?? null }).enumerate({
    probe: capability,
  })
  const live = degraded.candidates.find((candidate) => candidate.id === 's-live-broken')
  assert.equal(live.firstTextDegraded, true)
  assert.equal(live.firstTextSource, 'preview')
  assert.equal(live.firstText.length <= 50, true)
})

test('the service rejects timeBuckets outside the time preset (defence in depth)', async () => {
  const services = makeServices({ sessions: [session({ id: 's-1' })] }).services
  const service = createOrganizeService({
    profileManager: {
      activeId: async () => 'default',
      peekFor: async () => ({
        kind: 'ok',
        revision: 1,
        doc: { version: 1, revision: 1, groups: [], ungrouped: [] },
      }),
    },
    getService: (name) => services[name] ?? null,
    enabled: () => true,
    now: () => NOW,
  })
  await assert.rejects(
    () =>
      service.estimate({
        profileId: 'default',
        mode: 'quick',
        logic: { preset: 'topic', text: '', timeBuckets: { 's-1': 'today' } },
        hint: {},
      }),
    (error) => error.code === 'organize-invalid' && error.reason === 'timeBuckets',
  )
})

test('a failed quick plan writes a durable run log without reply text', async (t) => {
  const host = await makeMounted({
    sessions: [session({ id: 's-log' })],
    hostOptions: { llmOptions: { reply: () => 'not json at all' } },
  })
  t.after(host.cleanup)
  const result = await runOrganize(host.mounted, {
    profileId: 'default',
    mode: 'quick',
    logic: { preset: '', text: '' },
    allowOverLimit: true,
    runId: 'run-log',
  })
  assert.equal(result.res.statusCode, 200)
  assert.equal(result.json.run.state, 'failed')
  assert.equal(result.json.run.error.reason, 'format')
  const logPath = join(host.temp.storages, 'dsh-session-grove.organize.ndjson')
  const text = await readFile(logPath, 'utf8')
  const events = text.trim().split('\n').map((line) => JSON.parse(line))
  const failed = events.find((event) => event.event === 'failed')
  assert.equal(failed.phase, 'quick')
  assert.equal(failed.reason, 'format')
  assert.equal(failed.runId, 'run-log')
  assert.ok(events.some((event) => event.event === 'parse-failed' && event.parse !== undefined))
  assert.equal(text.includes('not json at all'), false, 'the durable log never stores reply text')
})

test('a deep failure above 20% is terminal and replay cannot bill again', async (t) => {
  const sessions = [
    session({ id: 's-1', title: 'Alpha' }),
    session({ id: 's-2', title: 'Beta' }),
    session({ id: 's-3', title: 'Gamma' }),
  ]
  const host = await makeMounted({
    sessions,
    hostOptions: {
      llmOptions: {
        reply: ({ input }) => {
          if (input.sessions !== undefined) return assignAllReply(input)
          // A JSON object without a usable summary body is one unanalyzed session.
          if (input.title === 'Alpha') return JSON.stringify({ project: 'p' })
          return summaryReply(input)
        },
      },
    },
  })
  t.after(host.cleanup)
  const deepPlan = (runId) =>
    runOrganize(host.mounted, {
      profileId: 'default',
      mode: 'deep',
      logic: { preset: 'topic', text: '' },
      allowOverLimit: true,
      runId,
    })
  const streamCount = () => host.llmState.streams.length
  const first = await deepPlan('run-partial')
  assert.equal(first.res.statusCode, 200)
  assert.equal(first.json.run.state, 'failed')
  assert.equal(first.json.run.error.code, 'organize-llm-failed')
  assert.equal(first.json.run.error.reason, 'partial')
  assert.equal(streamCount(), 3, 'each candidate is summarized exactly once')
  const second = await postOrganize(host.mounted, organizePaths.start, first.startInput)
  assert.equal(second.res.statusCode, 202)
  assert.deepEqual(second.json, first.json)
  assert.equal(streamCount(), 3, 'the same runId only replays its terminal status')
  await deepPlan('run-partial-2')
  assert.equal(streamCount(), 6, 'a different runId starts a fresh summary run')
})

test('an unreadable request body answers 400 and an IO failure answers 503', async (t) => {
  const host = await makeMounted({ sessions: [session()] })
  t.after(host.cleanup)
  const req = makeRequest({ method: 'POST', headers: jsonHeaders })
  req[Symbol.asyncIterator] = () => ({
    next: async () => {
      throw new Error('socket reset')
    },
  })
  const unreadable = await host.mounted.call(ORGANIZE_ESTIMATE_PATH, req)
  assert.equal(unreadable.res.statusCode, 400)
  assert.equal(unreadable.json.code, 'bad-request')

  // A storage read failure must surface as the historical 503 `io` envelope.
  host.store.peek = async () => {
    throw new Error('io exploded')
  }
  const status = await get(host.mounted, ORGANIZE_STATUS_PATH)
  assert.equal(status.res.statusCode, 503)
  assert.equal(status.json.code, 'io')
  assert.equal(status.json.message, 'io')
})

test('the enumerator survives a throwing registry, title service and cache reader', async () => {
  const capability = { available: true, reason: null, model: { provider: 'prov', model: 'model' } }
  const doc = { version: 1, revision: 1, groups: [], ungrouped: [] }
  const manager = { activeId: async () => 'default', peekFor: async () => ({ kind: 'ok', revision: 1, doc }) }
  const sessions = [session({ id: 's-live', live: true, title: '实时标题' }), session({ id: 's-cold' })]
  const base = makeServices({ sessions }).services

  const throwingRegistry = createOrganizeEnumerator({
    profileManager: manager,
    getService: () => {
      throw new Error('service registry exploded')
    },
  })
  const registryDown = await throwingRegistry.enumerate({ probe: capability })
  assert.equal(registryDown.available, false)
  assert.equal(registryDown.reason, 'no-registry')

  const titleThrows = {
    ...base,
    sessionTitle: {
      get: () => {
        throw new Error('title exploded')
      },
    },
  }
  const live = await createOrganizeEnumerator({
    profileManager: manager,
    getService: (name) => titleThrows[name] ?? null,
  }).enumerate({ probe: capability })
  assert.equal(live.available, true)
  assert.equal(live.candidates.find((candidate) => candidate.id === 's-live').title, '实时标题')

  const cacheThrows = {
    ...base,
    sessionProjectionCache: {
      cachedSnapshot: () => {
        throw new Error('cache exploded')
      },
      cachedPredecessorTitle: () => undefined,
    },
  }
  const noRows = await createOrganizeEnumerator({
    profileManager: manager,
    getService: (name) => cacheThrows[name] ?? null,
  }).enumerate({ probe: capability })
  assert.equal(noRows.available, true)
  assert.equal(noRows.counts.unverified, 1, 'the cold row lost its projection block')
  assert.deepEqual(noRows.candidates.map((candidate) => candidate.id), ['s-live'])

  const registryGetterThrows = { ...base }
  Object.defineProperty(registryGetterThrows, 'workspaceRegistry', {
    get() {
      throw new Error('registry exploded')
    },
  })
  const getterDown = await createOrganizeEnumerator({
    profileManager: manager,
    getService: (name) => registryGetterThrows[name] ?? null,
  }).enumerate({ probe: capability })
  assert.equal(getterDown.available, false)
  assert.equal(getterDown.reason, 'no-registry')

  // The archived-id list itself throwing is a different read than the service
  // being absent, and it must fail closed too.
  const idsThrow = { ...base, workspaceRegistry: {} }
  Object.defineProperty(idsThrow.workspaceRegistry, 'archivedSessionIds', {
    get() {
      throw new Error('archivedSessionIds exploded')
    },
  })
  const idsDown = await createOrganizeEnumerator({
    profileManager: manager,
    getService: (name) => idsThrow[name] ?? null,
  }).enumerate({ probe: capability })
  assert.equal(idsDown.available, false)
  assert.equal(idsDown.reason, 'no-registry')

  // A throwing predecessor-title read leaves the title unknown instead of
  // crashing the enumeration (cold session, title row missing).
  const predecessorThrows = {
    ...base,
    sessionProjectionCache: {
      cachedSnapshot: () => ({
        values: {
          turnOutline: { turns: [{ turn: 1, seq: 1, prompt: 'p', response: 'r' }] },
          sessionStats: { turns: 1, steps: 1 },
          sessionListMetadata: { blank: false, lastPromptAt: NOW },
        },
      }),
      cachedPredecessorTitle: () => {
        throw new Error('predecessor exploded')
      },
    },
  }
  const titlesUnknown = await createOrganizeEnumerator({
    profileManager: manager,
    getService: (name) => predecessorThrows[name] ?? null,
  }).enumerate({ probe: capability })
  assert.equal(titlesUnknown.available, true)
  assert.equal(titlesUnknown.candidates.length, 2)
  const titleById = new Map(titlesUnknown.candidates.map((candidate) => [candidate.id, candidate.title]))
  assert.equal(titleById.get('s-cold'), null, 'an unreadable predecessor leaves the cold title unknown')
  assert.equal(titleById.get('s-live'), '实时标题')
})

test('deep estimates price the summary calls plus the cluster call', async (t) => {
  const host = await makeMounted({ sessions: [session({ id: 's-1' }), session({ id: 's-2' })] })
  t.after(host.cleanup)
  const { res, json } = await post(host.mounted, ORGANIZE_ESTIMATE_PATH, {
    profileId: 'default',
    mode: 'deep',
    logic: { preset: 'topic', text: '' },
  })
  assert.equal(res.statusCode, 200)
  assert.equal(json.estimate.calls, 3, 'one summary per candidate plus one cluster call')
  assert.equal(json.estimate.inputTokens > 0, true)
  assert.equal(json.estimate.outputTokens >= 120 * 2 + 64, true)
  assert.equal(json.estimate.timeMs > 0, true)
  assert.deepEqual(json.counts, { eligibleTotal: 2, candidates: 2, empty: 0, unverified: 0, groups: 1 })
})

test('every missing capability answers 409 organize-unavailable with its reason on legacy estimate', async (t) => {
  const sessions = [session()]
  const cases = [
    ['no-llm', { omit: ['llm'] }],
    ['no-provider', { hostOptions: { llmOptions: { providers: [] } } }],
    ['no-model', { hostOptions: { llmOptions: { models: [] } } }],
    ['no-query', { omit: ['sessionQuery'] }],
    ['no-cache', { omit: ['sessionProjectionCache'] }],
    ['no-projections', { omit: ['sessionProjections'] }],
    ['no-agent', { omit: ['agents'] }],
    ['no-registry', { omit: ['registry-not-array'] }],
  ]
  for (const [reason, options] of cases) {
    const host = await makeMounted({ sessions, ...options })
    t.after(host.cleanup)
    const estimate = await post(host.mounted, ORGANIZE_ESTIMATE_PATH, {
      profileId: 'default',
      mode: 'quick',
      logic: { preset: '', text: '' },
    })
    assert.equal(estimate.res.statusCode, 409, reason)
    assert.equal(estimate.json.code, 'organize-unavailable', reason)
    assert.equal(estimate.json.reason, reason, reason)
    assert.equal(host.counters.listSessions, 0, `${reason}: the capability gate runs before enumeration`)
  }
})

const nativeModelCatalog = () => ({
  default: { provider: 'prov', model: 'model' },
  routableProviders: ['prov', 'alternate'],
  groups: [
    { id: 'prov', name: 'Primary', models: [{ id: 'model', name: 'Basic' }] },
    { id: 'alternate', name: 'Alternate', models: [{ id: 'planner', name: 'Planner', reasoning: {
      efforts: [{ id: 'minimal', name: 'Minimal' }, { id: 'max', name: 'Maximum' }], defaultEffort: 'minimal',
    } }] },
  ],
  failures: [{ id: 'offline', name: 'Offline', message: 'private provider error' }],
})

const mountModelCatalog = async (t, { selection } = {}) => {
  const host = makeServices({
    sessions: [session({ id: 's-live', live: true })], selection,
    llmOptions: { providers: [{ id: 'prov', name: 'Primary' }, { id: 'alternate', name: 'Alternate' }] },
  })
  host.services.sessionController = { modelCatalog: async () => nativeModelCatalog() }
  const stateOf = host.services.sessionProjections.stateOf
  host.services.sessionProjections.stateOf = (live, key) => key === 'modelSelection' ? {
    next: { provider: 'alternate', model: 'planner', reasoningEffort: 'max' },
  } : stateOf(live, key)
  const mounted = await makeMounted({ host })
  t.after(mounted.cleanup)
  return mounted
}

const modelRequest = (modelSelection, extra = {}) => ({
  profileId: 'default', mode: 'deep', logic: { preset: '', text: '' }, modelSelection, ...extra,
})

test('organize picker uses the native routable catalog and the live session selection', async (t) => {
  const host = await mountModelCatalog(t, { selection: { provider: 'retired', model: 'old' } })
  const status = await get(host.mounted, ORGANIZE_STATUS_PATH)
  assert.equal(status.json.available, true, 'a broken global default must not hide usable models')
  const { res, json } = await host.mounted.call(ORGANIZE_STATUS_PATH, makeRequest({
    url: `${ORGANIZE_STATUS_PATH}?catalog=1&currentSessionId=s-live`,
  }))
  assert.equal(res.statusCode, 200, JSON.stringify(json))
  assert.ok(json.catalog, 'the status response must include the requested native catalog')
  assert.deepEqual(json.catalog.groups.map((group) => group.id), ['prov', 'alternate'])
  assert.deepEqual(json.catalog.groups[1].models[0].reasoning.efforts.map((effort) => effort.id), ['minimal', 'max'])
  assert.deepEqual(json.selection, { provider: 'alternate', model: 'planner', reasoningEffort: 'max' })
  assert.equal(JSON.stringify(json).includes('private provider error'), false)
  assert.equal(host.llmState.streams.length, 0)
})

test('the explicit model and effort reach both deep calls instead of the global default', async (t) => {
  const host = await mountModelCatalog(t)
  const selected = { provider: 'alternate', model: 'planner', reasoningEffort: 'max' }
  const estimate = await post(host.mounted, ORGANIZE_ESTIMATE_PATH, modelRequest(selected))
  assert.equal(estimate.res.statusCode, 200)
  assert.equal(host.llmState.streams.length, 0)
  const plan = await runOrganize(host.mounted, modelRequest(selected, { allowOverLimit: false, runId: 'selected-run' }))
  assert.equal(plan.res.statusCode, 200)
  assert.deepEqual(host.llmState.streams.map(({ provider, model, reasoningEffort }) => ({ provider, model, reasoningEffort })), [selected, selected])
})

test('estimate and plan reject stale model or effort before any paid call', async (t) => {
  const host = await mountModelCatalog(t)
  for (const [selection, reason] of [
    [{ provider: 'alternate', model: 'retired' }, 'model-unavailable'],
    [{ provider: 'alternate', model: 'planner', reasoningEffort: 'high' }, 'invalid-effort'],
    [{ provider: 'prov', model: 'model', reasoningEffort: 'low' }, 'invalid-effort'],
  ]) {
    const estimate = await post(host.mounted, ORGANIZE_ESTIMATE_PATH, modelRequest(selection))
    const plan = await estimateOrganizeRun(host.mounted, modelRequest(selection))
    assert.equal(estimate.json.reason, reason)
    assert.equal(plan.json.reason, reason)
  }
  assert.equal(host.llmState.streams.length, 0)
})

test('changing the selected model for the same run id cannot replace admission', async (t) => {
  const host = await mountModelCatalog(t)
  const runId = 'different-model'
  const first = await admit(host.mounted, runId, modelRequest({ provider: 'prov', model: 'model' }))
  const second = await estimateOrganizeRun(host.mounted, modelRequest({ provider: 'alternate', model: 'planner' }, { runId }))
  assert.equal(second.json.code, 'organize-run-conflict')
  const start = await postOrganize(host.mounted, organizePaths.start, { ...first.input, confirmDeep: true })
  assert.equal(start.res.statusCode, 202)
  assert.equal((await waitOrganizeRun(host.mounted, inputQuery(first.input))).json.run.state, 'ready')
  assert.deepEqual(host.llmState.streams.map((call) => call.provider), ['prov', 'prov'])
})
test('plan rejects a profileId that is not the active profile', async (t) => {
  const host = await makeMounted({ sessions: [session()] })
  t.after(host.cleanup)
  const { res, json } = await runOrganize(host.mounted, {
    profileId: 'p-other',
    mode: 'quick',
    logic: { preset: '', text: '' },
    allowOverLimit: false,
  })
  assert.equal(res.statusCode, 409)
  assert.equal(json.code, 'organize-stale')
  assert.equal(json.docRevision, 1)
})
