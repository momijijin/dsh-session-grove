/**
 * Auto-organize host routes (spec §3.2/§3.13/§3.15/§3.16).
 *
 * The fake host exposes the services the organizer probes, so each capability
 * failure is reachable by removing its service. The fake LLM never
 * talks to a provider: `prepareCall`/`stream` hand back scripted chunks.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import syncFs, { writeFileSync } from 'node:fs'
import fs, { readFile, readdir, writeFile } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { setTimeout as delay } from 'node:timers/promises'
import {
  COMMIT_PATH,
  MAX_BODY_BYTES, MAX_ORGANIZE_BODY_BYTES, MAX_ORGANIZE_LOG_FILE_BYTES,
  ORGANIZE_LOG_FILE_NAME,
  ORGANIZE_QUICK_DEADLINE_MS,
  ORGANIZE_APPLY_PATH,
  ORGANIZE_CANCEL_PATH,
  ORGANIZE_ESTIMATE_PATH,
  ORGANIZE_PLAN_PATH,
  ORGANIZE_STATUS_PATH,
} from '../../src/host/constants.js'
import { withManagedStorageWrite } from '../../src/host/managed-storage-fence.js'
import { createOrganizeEnumerator } from '../../src/host/organize-enumerator.js'
import { QUICK_SYSTEM_PROMPT } from '../../src/host/organize-llm.js'
import { registerOrganizeRoutes } from '../../src/host/organize-routes.js'
import { createOrganizeService } from '../../src/host/organize-service.js'
import {
  createTestProfileManager, estimateOrganizeRun, getOrganizeRun, makeRequest, makeResponse, makeTempProfileHome,
  makeTempStore, mountRoutes, organizePaths, organizePreviewIdentity, postOrganize, PROFILE_ID, releaseOrganizePreview,
  runOrganize, sampleDefaultProfile, sampleNamedProfile, sampleRegistry, waitForOrganizeLogIdle, waitOrganizeRun,
} from './helpers.js'

const openConnection = () => ({ requestRejection: () => undefined })

const execFileAsync = promisify(execFile)
const reloadIsolationHelperPath = fileURLToPath(new URL('./reload-isolation-helper.mjs', import.meta.url))

const runReloadIsolationCase = async (caseName) => {
  // Explicitly pass an empty string rather than deleting the key: Node's
  // child_process re-injects process.env.NODE_V8_COVERAGE whenever the key is
  // omitted from `env`, whereas an empty string disables child V8 coverage.
  const childEnv = { ...process.env, NODE_V8_COVERAGE: '' }
  try {
    await execFileAsync(process.execPath, [reloadIsolationHelperPath, `--case=${caseName}`], {
      env: childEnv,
      timeout: 15_000,
    })
  } catch (error) {
    const stdout = typeof error.stdout === 'string' ? error.stdout.trim() : ''
    const stderr = typeof error.stderr === 'string' ? error.stderr.trim() : ''
    assert.fail(
      `reload isolation case "${caseName}" failed: ${error.message}\nstdout:\n${stdout || '<empty>'}\nstderr:\n${stderr || '<empty>'}`,
    )
  }
}

const NOW = 1_800_000_000_000

const jsonHeaders = { 'content-type': 'application/json' }
const post = (mounted, path, body) =>
  mounted.call(path, makeRequest({ method: 'POST', headers: jsonHeaders, body: JSON.stringify(path === ORGANIZE_ESTIMATE_PATH && !Array.isArray(body)
    ? { protocol: 'background-v2', runId: randomUUID(), modelSelection: { provider: 'prov', model: 'model' }, ...body } : body) }))
const postBytes = (mounted, path, body) =>
  mounted.call(path, makeRequest({ method: 'POST', url: path, headers: jsonHeaders, body }))
const get = (mounted, path) => mounted.call(path, makeRequest({ method: 'GET' }))
const readOrganizeLogText = async ({ mounted, storages }) => {
  await waitForOrganizeLogIdle(mounted)
  return readFile(join(storages, ORGANIZE_LOG_FILE_NAME), 'utf8')
}
const readOrganizeLog = async (host) => (await readOrganizeLogText(host.mounted)).trim().split('\n').map(JSON.parse)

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
    organizeLogDrainTimeoutMs: options.organizeLogDrainTimeoutMs,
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

test('v1 and missing protocol cannot read previews, admit work, or reach the storage claim', async (t) => {
  const host = await makeMounted({ sessions: [session()] })
  t.after(host.cleanup)
  for (const protocol of [undefined, 'background-v1']) {
    for (const path of [organizePaths.estimate, organizePaths.start, organizePaths.draft, organizePaths.apply, organizePaths.cancel]) {
      const { res, json } = await postOrganize(host.mounted, path, { protocol, profileId: 'default', runId: 'old-run' })
      assert.equal(res.statusCode, 409)
      assert.equal(json.code, 'organize-client-refresh-required')
    }
    for (const path of [organizePaths.status, organizePaths.result]) {
      const query = new URLSearchParams({ profileId: 'default', runId: 'old-run' })
      if (protocol) query.set('protocol', protocol)
      const { res, json } = await host.mounted.call(path, makeRequest({ url: `${path}?${query}` }))
      assert.equal(res.statusCode, 409)
      assert.equal(json.code, 'organize-client-refresh-required')
    }
  }
  assert.deepEqual(await claimNames(host), [])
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
  assert.equal(a.json.run.seq, 1)
  assert.deepEqual(a.json, b.json)
  await entered.promise
  const status = await getOrganizeRun(host.mounted, organizePaths.status, { profileId: 'default' })
  assert.equal(status.json.run.state, 'running')
  assert.equal(Object.hasOwn(status.json.run, 'planId'), false)
  assert.equal(status.json.run.protocol, undefined)
  assert.equal((await getOrganizeRun(host.mounted, organizePaths.result, inputQuery(input))).json.code, 'organize-run-not-ready')
  const competing = await admit(host.mounted, 'http-competing')
  assert.equal((await postOrganize(host.mounted, organizePaths.start, competing.input)).json.code, 'organize-run-busy')
  host.clock.value += 20 * 60 * 1000
  release.resolve()
  const ready = await waitOrganizeRun(host.mounted, inputQuery(input))
  assert.equal(ready.json.run.state, 'ready')
  assert.equal(ready.json.run.expiresAt, null)
  assert.equal(ready.json.run.draftRevision, 0)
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

test('the production organizer writer cannot delay stream settlement or let a remount overtake dispatch', { timeout: 10_000 }, async (t) => {
  const pullEntered = Promise.withResolvers()
  const releaseStream = Promise.withResolvers()
  const writeEntered = Promise.withResolvers()
  const releaseWrite = Promise.withResolvers()
  let remounted
  let monotonic = 100
  const realNow = performance.now.bind(performance)
  t.mock.method(performance, 'now', () => monotonic)
  const host = await makeMounted({ sessions: [session()], hostOptions: { llmOptions: {
    beforeReply: () => { pullEntered.resolve(); return releaseStream.promise },
  } } })
  const logPath = join(host.temp.storages, ORGANIZE_LOG_FILE_NAME)
  const syncAppend = syncFs.appendFileSync
  const asyncAppend = fs.appendFile
  const appends = []
  let firstDispatch = true
  const syncMock = t.mock.method(syncFs, 'appendFileSync', (path, line, ...args) => {
    if (path === logPath && JSON.parse(line).event === 'dispatch' && firstDispatch) {
      firstDispatch = false
      // Model the wall time consumed by the old synchronous disk call without blocking the test runner.
      monotonic += ORGANIZE_QUICK_DEADLINE_MS + 1
      writeEntered.resolve({ kind: 'sync', pullStarted: host.llmState.streams.length })
    }
    return syncAppend(path, line, ...args)
  })
  const asyncMock = t.mock.method(fs, 'appendFile', async (path, line, ...args) => {
    if (path === logPath) {
      const row = JSON.parse(line)
      appends.push(row)
      if (row.event === 'dispatch' && firstDispatch) {
        firstDispatch = false
        writeEntered.resolve({ kind: 'async', pullStarted: host.llmState.streams.length })
        await releaseWrite.promise
      }
    }
    return asyncAppend(path, line, ...args)
  })
  syncBuiltinESMExports()
  t.after(async () => {
    releaseStream.resolve()
    releaseWrite.resolve()
    try {
      await remounted?.cleanup()
      await host.cleanup()
    } finally {
      syncMock.mock.restore()
      asyncMock.mock.restore()
      syncBuiltinESMExports()
    }
  })
  const { input } = await admit(host.mounted, 'slow-dispatch-write')
  assert.equal((await postOrganize(host.mounted, organizePaths.start, input)).res.statusCode, 202)
  await pullEntered.promise
  const write = await writeEntered.promise
  releaseStream.resolve()
  const status = await waitOrganizeRun(host.mounted, inputQuery(input), realNow)
  assert.equal(status.json.run.state, 'ready')
  assert.equal(host.llmState.streams.length, 1, 'a slow dispatch write must not consume the deadline and buy a retry')
  assert.deepEqual(write, { kind: 'async', pullStarted: 1 })
  assert.equal(status.json.run.usage.calls, 1)
  assert.equal((await getOrganizeRun(host.mounted, organizePaths.result, inputQuery(input))).res.statusCode, 200)

  remounted = await remount(host)
  assert.equal((await get(remounted, ORGANIZE_STATUS_PATH)).res.statusCode, 200)
  assert.equal(appends.at(-1)?.event, 'dispatch', 'the run and remounted route remain behind the held append')

  releaseWrite.resolve()
  const rows = await readOrganizeLog(host)
  const attempt = rows.find(({ event, runId }) => event === 'attempt-start' && runId === input.runId)
  assert.equal(typeof attempt?.callId, 'string')
  const related = rows.filter(({ callId }) => callId === attempt.callId)
  assert.deepEqual(related.map(({ event }) => event), ['attempt-start', 'dispatch', 'stream-settled', 'reply', 'completed'])
  assert.ok(related.every(({ runId }) => runId === input.runId))
  assert.equal(related[2].finish, 'stop')
  assert.equal(rows.at(-1)?.event, 'capability')
})

test('the organizer writer shares queue order and rotation across re-evaluated routes for the same file', { timeout: 20_000 }, async () => {
  await runReloadIsolationCase('organizer-log-reload')
})

test('an organizer log identity lookup error leaves route registration and logging best effort', async (t) => {
  const temp = await makeTempStore()
  const logPath = join(temp.storages, ORGANIZE_LOG_FILE_NAME)
  let host
  t.after(async () => {
    try {
      await host?.cleanup()
      await temp.cleanup()
    } finally {
      t.mock.restoreAll()
      syncBuiltinESMExports()
    }
  })

  const denied = Object.assign(new Error('fake permission failure'), { code: 'EACCES' })
  const { native } = syncFs.realpathSync
  let lookups = 0
  t.mock.method(syncFs.realpathSync, 'native', (path, ...args) => {
    if (path !== logPath) return native(path, ...args)
    lookups++
    throw denied
  })
  const { appendFile } = fs
  let writes = 0
  t.mock.method(fs, 'appendFile', async (path, ...args) => {
    if (path === logPath && ++writes === 1) throw denied
    return appendFile(path, ...args)
  })
  syncBuiltinESMExports()

  host = await mountRoutes({ store: temp.store, dir: temp.dir, filePath: temp.filePath, connection: openConnection() })
  assert.equal(host.mounted.registered, true)
  assert.equal(lookups, 1, 'identity lookup happens during registration')
  assert.equal((await get(host, ORGANIZE_STATUS_PATH)).res.statusCode, 403)
  assert.equal((await get(host, ORGANIZE_STATUS_PATH)).res.statusCode, 403)
  const row = JSON.parse(await readOrganizeLogText(host))
  assert.equal(row.status, 403)
  assert.equal(writes, 2, 'an inaccessible write does not stall later events')
  assert.equal(lookups, 1, 'capturing events does not repeat synchronous identity lookup')
  assert.equal(host.mounted.pendingOrganizeLogWrite(), undefined)
})

test('the organizer writer recovers from an append failure and clears an oversized log in queue order', async (t) => {
  const host = await makeMounted({ sessions: [session()] })
  const logPath = join(host.temp.storages, ORGANIZE_LOG_FILE_NAME)
  const append = fs.appendFile
  const beforeAppend = []
  const mock = t.mock.method(fs, 'appendFile', async (path, line, ...args) => {
    if (path === logPath) {
      beforeAppend.push({ size: (await fs.stat(path)).size, available: JSON.parse(line).available })
      if (beforeAppend.length === 1) throw Object.assign(new Error('fake disk append failure'), { code: 'EIO' })
    }
    return append(path, line, ...args)
  })
  syncBuiltinESMExports()
  t.after(async () => {
    try { await host.cleanup() } finally { mock.mock.restore(); syncBuiltinESMExports() }
  })
  await writeFile(logPath, Buffer.alloc(MAX_ORGANIZE_LOG_FILE_BYTES, 'x'))
  assert.equal((await get(host.mounted, ORGANIZE_STATUS_PATH)).json.available, true)
  assert.equal((await get(host.mounted, ORGANIZE_STATUS_PATH)).json.available, true)
  const rows = await readOrganizeLog(host)
  assert.deepEqual(beforeAppend, [{ size: 0, available: true }, { size: 0, available: true }])
  assert.deepEqual(rows.map(({ event, available }) => [event, available]), [['capability', true]])
  assert.ok((await fs.stat(logPath)).size < MAX_ORGANIZE_LOG_FILE_BYTES)
})

test('route cancellation during the final baseline read is diagnosed before dispatch', { timeout: 10_000 }, async (t) => {
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  let prepared = false
  let held = false
  const host = await makeMounted({ sessions: [session()], hostOptions: { llmOptions: {
    onPrepare: (config) => { if (config.maxTokens !== undefined) prepared = true },
  } } })
  t.after(async () => { release.resolve(); await host.cleanup() })
  const before = await readFile(host.temp.filePath)
  const { input, admission } = await admit(host.mounted, 'cancel-final-baseline')
  const peek = host.store.peek
  t.mock.method(host.store, 'peek', async (...args) => {
    if (prepared && !held) {
      held = true
      entered.resolve()
      await release.promise
    }
    return peek(...args)
  })
  assert.equal((await postOrganize(host.mounted, organizePaths.start, input)).res.statusCode, 202)
  await entered.promise
  try {
    assert.equal(host.llmState.streams.length, 0)
    const cancel = await postOrganize(host.mounted, organizePaths.cancel, {
      ...inputQuery(input), hostEpoch: admission.hostEpoch, action: 'cancel',
    })
    assert.equal(cancel.res.statusCode, 200)
    assert.equal(cancel.json.run.state, 'cancelling')
  } finally {
    release.resolve()
  }
  const terminal = await waitOrganizeRun(host.mounted, inputQuery(input))
  assert.equal(terminal.res.statusCode, 200)
  assert.equal(terminal.json.run.state, 'cancelled')
  assert.equal(terminal.json.run.error, null)
  assert.equal(host.llmState.streams.length, 0)
  assert.equal(host.llmState.prepares.filter(({ config }) => config.maxTokens !== undefined).length, 1)
  assert.deepEqual(await readFile(host.temp.filePath), before)
  const rows = (await readOrganizeLog(host)).filter(({ runId, callId }) => runId === input.runId && callId !== undefined)
  assert.equal(typeof rows[0]?.callId, 'string')
  assert.ok(rows.every(({ callId }) => callId === rows[0].callId))
  assert.deepEqual(rows.map(({ event, source, dispatched }) => [event, source, dispatched]), [
    ['attempt-start', undefined, false],
    ['attempt-source', 'abort-signal', false],
    ['attempt-error', undefined, false],
  ])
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
  const log = await readOrganizeLog(host)
  assert.ok(log.some((row) => row.event === 'attempt-error' && row.reason === 'truncated' && row.truncated === true))
  const attempt = log.find(({ event }) => event === 'attempt-start')
  assert.equal(typeof attempt.callId, 'string')
  const related = log.filter(({ callId }) => callId === attempt.callId)
  assert.deepEqual(related.map(({ event }) => event), ['attempt-start', 'dispatch', 'stream-settled', 'attempt-error', 'failed'])
  const [, dispatched, settled, outcome] = related
  assert.equal(dispatched.provider, 'prov')
  assert.equal(dispatched.model, 'model')
  assert.equal(dispatched.boundMaxTokens, host.llmState.streams[0].maxTokens)
  assert.deepEqual(settled.usage, usage)
  assert.equal(settled.finish, 'max-tokens')
  assert.equal(settled.exception, undefined)
  assert.equal(outcome.reason, 'truncated')
  assert.deepEqual(await readFile(host.temp.filePath), before)
})

test('organize NDJSON keeps SDK failure codes and omits credential-shaped bound model metadata', async (t) => {
  const googleKey = `AIza${'9_a-Z'.repeat(7)}`
  const ordinarySelection = {
    provider: 'gateway_hf_proxy', model: 'org/AIza-short-v2', reasoningEffort: 'medium-sk_profile',
  }
  for (const [name, filteredFields, sentinels] of [
    ['segment-bounded credential shapes', {
      provider: 'x-api-key-PROVIDERSECRET', model: 'org/hf_MODELSECRET', reasoningEffort: 'x-api-key-EFFORTSECRET',
    }, ['PROVIDERSECRET', 'MODELSECRET', 'EFFORTSECRET']],
    ['Google shape as the whole model', { model: googleKey }, [googleKey]],
    ['Google shape as the namespace', { model: `${googleKey}/model` }, [googleKey]],
    ['Google shape after the namespace', { model: `org/${googleKey}` }, [googleKey]],
    ['Google shape within a dotted model', { model: `model.${googleKey}.v2` }, [googleKey]],
    ['Google shape within an underscored provider', { provider: `gateway_${googleKey}_proxy` }, [googleKey]],
    ['Google shape within a hyphenated effort', { reasoningEffort: `medium-${googleKey}-custom` }, [googleKey]],
    ['Google shape between alphanumerics', { model: `model${googleKey}v2` }, [googleKey]],
    ['ordinary identifiers in all fields', {}, []],
  ]) {
    await t.test(name, async (t) => {
      const modelSelection = { ...ordinarySelection, ...filteredFields }
      const fixture = makeServices({ sessions: [session()], llmOptions: {
        finishReason: { kind: 'aborted', failure: { code: 'TRANSPORT', status: 503, message: 'FAILURESECRET' } },
      } })
      fixture.services.sessionController = { modelCatalog: async () => ({ groups: [{
        id: modelSelection.provider, models: [{
          id: modelSelection.model, reasoning: { efforts: [{ id: modelSelection.reasoningEffort, name: 'Custom' }] },
        }],
      }] }) }
      const host = await makeMounted({ host: fixture })
      t.after(host.cleanup)
      const { res, json } = await runOrganize(host.mounted, { runId: 'filtered-binding', modelSelection })
      assert.equal(res.statusCode, 200, JSON.stringify(json))
      const { run } = json
      assert.equal(run.state, 'failed')
      assert.deepEqual(run.error, { code: 'organize-llm-failed', reason: 'aborted', stage: 'quick' })
      assert.equal(host.llmState.streams.length, 1)
      for (const [key, value] of Object.entries(modelSelection)) assert.equal(host.llmState.streams[0][key], value)
      const text = await readOrganizeLogText(host.mounted)
      const rows = text.trim().split('\n').map(JSON.parse)
      const preflight = rows.find(({ event, source }) => event === 'preflight-source' && source === 'preflight-metadata')
      const dispatch = rows.find(({ event }) => event === 'dispatch')
      const settled = rows.find(({ event }) => event === 'stream-settled')
      assert.equal(preflight.runId, 'filtered-binding')
      assert.equal(dispatch.runId, preflight.runId)
      assert.equal(settled.runId, dispatch.runId)
      assert.equal(typeof dispatch.callId, 'string')
      assert.equal(settled.callId, dispatch.callId)
      assert.equal(settled.finish, 'aborted')
      assert.deepEqual(settled.exception, [{ code: 'TRANSPORT', status: 503 }])
      for (const sentinel of [...sentinels, 'FAILURESECRET']) {
        assert.deepEqual(rows.filter((row) => JSON.stringify(row).includes(sentinel)).map(({ event }) => event), [])
        assert.equal(text.includes(sentinel), false)
      }
      for (const row of [preflight, dispatch, settled]) {
        for (const [key, value] of Object.entries(modelSelection)) {
          if (Object.hasOwn(filteredFields, key)) assert.equal(Object.hasOwn(row, key), false)
          else assert.equal(row[key], value)
        }
      }
    })
  }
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
        const stopping = await postOrganize(host.mounted, organizePaths.cancel, { ...query, hostEpoch: (await getOrganizeRun(host.mounted, organizePaths.status, query)).json.run.hostEpoch, action: 'cancel' })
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
    const rows = (await readOrganizeLog(host)).filter(({ callId }) => callId !== undefined)
    assert.ok(rows[0].callId)
    assert.ok(rows.every(({ callId }) => callId === rows[0].callId))
    const stop = rows.find(({ source }) => source === (cancel ? 'abort-signal' : 'deadline'))
    assert.ok(stop)
    assert.equal(stop.dispatched, !prepare)
    if (prepare) {
      assert.deepEqual(rows.find(({ source }) => source === 'prepare').exception, [{ name: 'Error', code: prepare.code }])
      assert.equal(rows.some(({ event }) => event === 'dispatch'), false)
    }
    if (finishReason?.kind === 'error') {
      const settled = rows.find(({ event }) => event === 'stream-settled')
      assert.equal(settled.finish, 'error')
      assert.deepEqual(settled.exception, [{ code: finishReason.failure.code,
        ...(finishReason.failure.status === undefined ? {} : { status: finishReason.failure.status }) }])
    }
    if (afterFinish || thrown) {
      assert.ok(rows.find(({ source }) => source === 'stream-iterate')?.exception)
    }
    assert.doesNotMatch(JSON.stringify(rows), /SYNTHETIC_PRIVATE_PROVIDER_FAILURE|synthetic timeout/)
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
  assert.equal(foreign.json.code, 'organize-stale')
  assert.equal('admissionState' in foreign.json, false)
  const discovery = await getOrganizeRun(host.mounted, organizePaths.status, { profileId: input.profileId })
  assert.deepEqual(discovery.json, { ok: true, protocol: 'background-v2', run: null })
})

for (const switchBack of [false, true]) {
  test(`named status with an unconsumed admission rejects ${switchBack ? 'managed A to B to A' : 'A to B'} during lookup`, async (t) => {
    const home = await makeTempProfileHome()
    const manager = createTestProfileManager(home)
    const { services, llmState } = makeServices({ sessions: [session()] })
    const a = sampleRegistry({ profiles: [sampleDefaultProfile(), sampleNamedProfile()] })
    const b = { ...a, revision: a.revision + 1, activeId: PROFILE_ID }
    writeFileSync(home.registryFilePath, JSON.stringify(a))
    let onAdmissionCheck
    const mounted = await mountRoutes({
      profileManager: manager, connection: openConnection(), services, organizeEnabled: true,
      now: () => {
        const check = onAdmissionCheck
        onAdmissionCheck = undefined
        check?.()
        return NOW
      },
    })
    t.after(async () => { await mounted.cleanup(); await home.cleanup() })
    const { input } = await admit(mounted, 'old-admission')
    const read = () => getOrganizeRun(mounted, organizePaths.status, inputQuery(input))
    assert.equal((await read()).json.admissionState, 'unconsumed')

    let switched
    onAdmissionCheck = () => {
      // Named status consults the clock after it finds the old admission.
      // Restore the exact registry in the ABA case so only the fence detects it.
      const switchToB = () => writeFileSync(home.registryFilePath, JSON.stringify(b))
      if (switchBack) {
        switched = withManagedStorageWrite(home.registryFilePath, () => {
          switchToB()
          writeFileSync(home.registryFilePath, JSON.stringify(a))
        })
      } else {
        switchToB()
      }
    }
    const stale = await read()
    await switched
    assert.deepEqual((await manager.peekRegistry()).registry, switchBack ? a : b)
    assert.equal(stale.res.statusCode, 409)
    assert.deepEqual(stale.json, { ok: false, code: 'organize-stale', message: 'organize-stale' })
    if (switchBack) assert.equal((await read()).json.admissionState, 'unconsumed')
    assert.equal(llmState.streams.length, 0)
  })
}

test('organize delivery fences a managed ABA after the final registry peek', async (t) => {
  const home = await makeTempProfileHome()
  const manager = createTestProfileManager(home)
  const { services } = makeServices({ sessions: [session()] })
  const registry = sampleRegistry({ profiles: [sampleDefaultProfile(), sampleNamedProfile()] })
  await writeFile(home.registryFilePath, JSON.stringify(registry))
  const originalStore = manager.storeFor('default')
  await originalStore.commit(0, { version: 1, groups: [], ungrouped: [] })
  const cas = t.mock.method(originalStore, 'commitOrganize')
  const changes = []
  const mounted = await mountRoutes({ profileManager: manager, services, connection: openConnection(), organizeEnabled: true,
    changeHub: { publish: (...args) => changes.push(args) } })
  t.after(async () => { await mounted.cleanup(); await home.cleanup() })
  const plan = await runOrganize(mounted, { runId: 'late-registry-aba' })
  assert.equal(plan.res.statusCode, 200)
  const identity = organizePreviewIdentity(plan.json)
  const query = inputQuery(identity)
  const peekRegistry = manager.peekRegistry
  const invoke = async (atFinalPeek, request) => {
    let peeks = 0
    let fencedPeek
    let switched
    manager.peekRegistry = async () => {
      const snapshot = await peekRegistry()
      // Land after the asynchronous recheck verified the snapshot, before delivery.
      peeks += 1
      if (fencedPeek === undefined && atFinalPeek(peeks)) {
        fencedPeek = peeks
        queueMicrotask(() => queueMicrotask(() => queueMicrotask(() => {
          switched = withManagedStorageWrite(home.registryFilePath, () => {
            writeFileSync(home.registryFilePath, JSON.stringify({ ...registry, activeId: PROFILE_ID, revision: registry.revision + 1 }))
            writeFileSync(home.registryFilePath, JSON.stringify(registry))
          })
        })))
      }
      return snapshot
    }
    try {
      const response = await request()
      assert.equal(peeks, fencedPeek)
      assert.ok(switched)
      await switched
      response.res.emit('finish')
      return { status: response.res.statusCode, body: response.json }
    } finally {
      manager.peekRegistry = peekRegistry
    }
  }
  const atPeek = (index, request) => invoke((peek) => peek === index, request)
  const stale = { status: 409, body: { ok: false, code: 'organize-stale', message: 'organize-stale' } }
  const status = () => getOrganizeRun(mounted, organizePaths.status, query)
  const result = () => getOrganizeRun(mounted, organizePaths.result, query)
  const rejectedApply = () => postOrganize(mounted, organizePaths.apply, {
    ...identity, draftRevision: 1, applyRevision: 0, baseRevision: 1, attemptId: 'private-rejection',
  })
  await t.test('named Status', async () => assert.deepEqual(await atPeek(3, status), stale))
  await t.test('Result with candidates', async () => assert.deepEqual(await atPeek(5, result), stale))
  await t.test('POST with a known Apply rejection', async () => assert.deepEqual(await atPeek(4, rejectedApply), stale))
  const current = await result()
  assert.equal(current.json.run.applyRevision, 1)
  const release = () => postOrganize(mounted, organizePaths.cancel, releaseOrganizePreview(current.json))
  await t.test('POST with an accepted release', async () => assert.deepEqual(await atPeek(5, release), stale))
  const closed = (await status()).json.run
  assert.equal(closed.state, 'closed')
  assert.equal(closed.seq, current.json.run.seq + 1)
  await t.test('POST with an exact release replay', async () => assert.deepEqual(await atPeek(4, release), stale))
  await t.test('Result with a known closed run', async () => assert.deepEqual(await atPeek(3, result), stale))
  assert.deepEqual((await release()).json.run, closed)
  await t.test('an accepted Apply commits once on the original profile', async () => {
    const next = await runOrganize(mounted, { runId: 'apply-before-late-registry-aba' })
    assert.equal(next.res.statusCode, 200)
    const scope = organizePreviewIdentity(next.json)
    const otherBefore = await manager.peekFor(PROFILE_ID)
    const apply = () => postOrganize(mounted, organizePaths.apply, {
      ...scope, draftRevision: 0, applyRevision: 0, baseRevision: 1, attemptId: 'committed-before-aba',
    })
    assert.deepEqual(await invoke(() => changes.length === 1, apply), stale)
    assert.equal((await originalStore.peek()).revision, 2)
    assert.deepEqual(await manager.peekFor(PROFILE_ID), otherBefore)
    assert.deepEqual(changes, [[2, 'organize-apply', 'default']])
    const replay = await apply()
    assert.equal(replay.res.statusCode, 200)
    const receipt = (await getOrganizeRun(mounted, organizePaths.result, inputQuery(scope))).json.receipt
    assert.deepEqual(replay.json.receipt, receipt)
    assert.equal(receipt.profileId, 'default')
    assert.equal(receipt.afterRevision, 2)
    assert.equal(cas.mock.callCount(), 1)
    assert.equal(changes.length, 1)
  })

  const log = await readOrganizeLogText(mounted)
  const delivery = log.trim().split('\n').map(JSON.parse).filter((event) => event.event === 'response-finish')
  assert.equal(delivery.length, 7)
  for (const event of delivery) {
    assert.equal(event.code, 'organize-stale')
    for (const key of ['runId', 'hostEpoch', 'seq']) assert.equal(event[key], undefined)
  }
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
    assert.equal(other.json.code, 'organize-stale')
    assert.equal(other.res.statusCode, 409)
    assert.equal('planId' in other.json, false)
  }
  for (const input of [{ ...plan.startInput, ...query }, { ...plan.startInput, confirmDeep: true }, { ...plan.startInput, allowOverLimit: true }]) {
    const conflict = await postOrganize(host.mounted, organizePaths.start, input)
    assert.equal(conflict.json.code, input.profileId === query.profileId ? 'organize-stale' : 'organize-run-conflict')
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
  const release = await postOrganize(host.mounted, organizePaths.cancel, releaseOrganizePreview(plan.json))
  assert.equal(release.json.run.state, 'closed')
  assert.equal(release.json.run.hostEpoch, plan.json.run.hostEpoch)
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
  const cancel = { ...query, hostEpoch: (await getOrganizeRun(host.mounted, organizePaths.status, query)).json.run.hostEpoch, action: 'cancel' }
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
  const logText = await readOrganizeLogText(host.mounted)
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

test('remount retries the exact failed disposer before reacquiring and invalidates old tickets', { timeout: 20_000 }, async () => {
  await runReloadIsolationCase('run-host-remount')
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
  const cancel = await postOrganize(host.mounted, ORGANIZE_CANCEL_PATH,
    { profileId: 'default', runId: 'missing', hostEpoch: 'unused', action: 'cancel' })
  assert.equal(cancel.res.statusCode, 404)
  assert.equal(cancel.json.code, 'organize-run-not-found')
  const draft = await postOrganize(host.mounted, organizePaths.draft, {})
  assert.equal(draft.res.statusCode, 403)
})

test('R3 capability logging includes catalog=0 and cached status, and excludes catalog, candidates and named runs', async (t) => {
  let enabled = false
  let reads = 0
  const host = await makeMounted({ sessions: [session()], organizeEnabled: () => { reads += 1; return enabled } })
  t.after(host.cleanup)
  const status = (query) => host.mounted.call(ORGANIZE_STATUS_PATH,
    makeRequest({ url: `${ORGANIZE_STATUS_PATH}?${query}` }))
  const before = reads
  assert.equal((await status('catalog=0')).res.statusCode, 403)
  assert.equal(reads - before, 1)
  assert.equal((await status('catalog=1')).res.statusCode, 403)
  assert.equal((await status('candidates=no')).res.statusCode, 403)
  const malformed = () => host.mounted.call(ORGANIZE_STATUS_PATH, makeRequest({ url: 'http://[' }))
  assert.equal((await malformed()).res.statusCode, 403)
  enabled = true
  assert.equal((await status('catalog=0')).json.available, true)
  const scans = host.counters.listSessions
  assert.equal((await status('catalog=other')).json.available, true)
  assert.equal(host.counters.listSessions, scans)
  assert.equal((await status('catalog=1')).res.statusCode, 200)
  assert.equal((await status('candidates=1&profileId=default')).res.statusCode, 200)
  assert.equal((await status('candidates=0')).res.statusCode, 422)
  assert.equal((await getOrganizeRun(host.mounted, organizePaths.status, { profileId: 'default', runId: 'no-run' })).res.statusCode, 404)
  assert.equal((await malformed()).res.statusCode, 503)
  const rows = (await readOrganizeLog(host)).filter(({ event }) => event === 'capability')
  assert.deepEqual(rows.map(({ initialEnabled, status, code, enabled, available }) =>
    [initialEnabled, status, code, enabled, available]), [
    [false, 403, 'organize-disabled', undefined, undefined],
    [false, 403, 'organize-disabled', undefined, undefined],
    [true, 200, undefined, true, true],
    [true, 200, undefined, true, true],
    [true, 503, 'io', undefined, undefined],
  ])
  assert.equal(new Set(rows.map(({ requestId }) => requestId)).size, rows.length)
  assert.ok(rows.every(({ elapsedMs, phase, operation, requestId, runId }) =>
    Number.isSafeInteger(elapsedMs) && elapsedMs >= 0 && phase === 'capability' && operation === 'status'
    && typeof requestId === 'string' && runId === undefined))
})

test('R3 capability logging preserves an unavailable result and the disable fence during a pending probe', async (t) => {
  let enabled = true
  const host = await makeMounted({ sessions: [session()], organizeEnabled: () => enabled })
  t.after(host.cleanup)
  const list = host.llm.listModels
  host.llm.listModels = async () => []
  const unavailable = await get(host.mounted, ORGANIZE_STATUS_PATH)
  assert.equal(unavailable.res.statusCode, 200)
  assert.equal(unavailable.json.reason, 'no-model')
  host.clock.value += 31_000
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  host.llm.listModels = async (...args) => {
    entered.resolve()
    await release.promise
    return list(...args)
  }
  const pending = get(host.mounted, ORGANIZE_STATUS_PATH)
  await entered.promise
  enabled = false
  release.resolve()
  const stopped = await pending
  assert.equal(stopped.res.statusCode, 403)
  assert.equal(stopped.json.code, 'organize-disabled')
  const rows = (await readOrganizeLog(host)).filter(({ event }) => event === 'capability')
  assert.deepEqual(rows.map(({ initialEnabled, status, code, enabled, available, reason }) =>
    [initialEnabled, status, code, enabled, available, reason]), [
    [true, 200, undefined, true, false, 'no-model'],
    [true, 403, 'organize-disabled', undefined, undefined, undefined],
  ])
  assert.equal(host.llmState.streams.length, 0)
})

test('R3 logging I/O failure leaves capability and run settlement intact', async (t) => {
  const host = await makeMounted({ sessions: [session()] })
  t.after(host.cleanup)
  await fs.mkdir(join(host.temp.storages, 'dsh-session-grove.organize.ndjson'))
  const status = await get(host.mounted, ORGANIZE_STATUS_PATH)
  assert.equal(status.res.statusCode, 200)
  assert.equal(status.json.available, true)
  const result = await runOrganize(host.mounted, { runId: 'logging-unwritable' })
  assert.equal(result.res.statusCode, 200)
  assert.equal(result.json.run.state, 'ready')
  assert.equal(host.llmState.streams.length, 1)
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
  const list = await getOrganizeRun(host.mounted, ORGANIZE_STATUS_PATH, { candidates: '1', profileId: 'default' })
  assert.equal(list.res.statusCode, 503)
  assert.equal(list.json.code, 'fence-unavailable')
  const estimate = await post(host.mounted, ORGANIZE_ESTIMATE_PATH, { profileId: 'default', mode: 'quick' })
  assert.equal(estimate.res.statusCode, 503)
})

test('the organize surface registers the nine paths and never /organize/signal', async (t) => {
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
    organizePaths.draft,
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

test('Start, Apply and Cancel enforce 64 KiB, Estimate enforces 256 KiB, and broken JSON answers 400', async (t) => {
  const host = await makeMounted({ sessions: [session()] })
  t.after(host.cleanup)
  assert.equal(MAX_ORGANIZE_BODY_BYTES, 64 * 1024)
  assert.equal(MAX_BODY_BYTES, 256 * 1024)
  for (const [path, limit] of [[organizePaths.start, MAX_ORGANIZE_BODY_BYTES], [organizePaths.apply, MAX_ORGANIZE_BODY_BYTES],
    [organizePaths.cancel, MAX_ORGANIZE_BODY_BYTES], [ORGANIZE_ESTIMATE_PATH, MAX_BODY_BYTES]]) {
    for (const request of [
      { headers: jsonHeaders, body: Buffer.alloc(limit + 1, 'x') },
      { headers: { ...jsonHeaders, 'content-length': String(limit + 1) } },
    ]) {
      const tooLarge = await host.mounted.call(path, makeRequest({ method: 'POST', ...request }))
      assert.equal(tooLarge.res.statusCode, 413)
      assert.equal(tooLarge.json.code, 'payload-too-large')
    }
  }
  const broken = await host.mounted.call(
    ORGANIZE_ESTIMATE_PATH,
    makeRequest({ method: 'POST', headers: jsonHeaders, body: '{not json' }),
  )
  assert.equal(broken.res.statusCode, 400)
  assert.equal(broken.json.code, 'bad-request')
})

const organizeRequestBytes = (input) => {
  // JSON.parse takes the final runId. The earlier value isolates the decoding case
  // from the identifier validator and keeps the effective request fields valid.
  const prefix = Buffer.from('{"runId":"')
  const suffix = Buffer.from('",' + JSON.stringify({ protocol: 'background-v2', ...input }).slice(1))
  const exact = Buffer.concat([prefix, Buffer.from('\uFFFD'), suffix])
  const malformed = Buffer.concat([prefix, Buffer.from([0xff]), suffix])
  assert.equal(malformed.toString('utf8'), exact.toString('utf8'))
  return { exact, malformed, changed: Buffer.concat([exact, Buffer.from('\n')]) }
}

const assertBadJson = ({ res, json }) => {
  assert.equal(res.statusCode, 400)
  assert.deepEqual(json, { ok: false, code: 'bad-request', message: 'body is not valid JSON' })
}

const assertDifferentRequest = ({ res, json }) => {
  assert.equal(res.statusCode, 409)
  assert.deepEqual(json, { ok: false, code: 'organize-run-conflict', message: 'organize-run-conflict' })
}

test('Start accepts and replays only the same valid request bytes', async (t) => {
  const host = await makeMounted({ sessions: [session()] })
  t.after(host.cleanup)
  const { input } = await admit(host.mounted, 'start-request-bytes')
  const admissionPrepares = host.llmState.prepares.length
  const { exact, malformed, changed } = organizeRequestBytes(input)
  const submit = (bytes) => postBytes(host.mounted, organizePaths.start, bytes)
  const cas = t.mock.method(host.store, 'commitOrganize')

  assertBadJson(await submit(malformed))
  assertBadJson(await submit(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), exact])))
  assert.equal(host.llmState.prepares.length, admissionPrepares)
  assert.equal(host.llmState.streams.length, 0)
  assert.equal(cas.mock.callCount(), 0)

  const started = await submit(exact)
  assert.equal(started.res.statusCode, 202)
  const ready = await waitOrganizeRun(host.mounted, inputQuery(input))
  assert.equal(ready.res.statusCode, 200)
  assert.equal(ready.json.run.state, 'ready')
  const readyPrepares = host.llmState.prepares.length

  assertBadJson(await submit(malformed))
  assertDifferentRequest(await submit(changed))
  const replay = await submit(Buffer.from(exact))
  assert.equal(replay.res.statusCode, 202)
  assert.deepEqual(replay.json, ready.json)
  assert.equal(host.llmState.prepares.length, readyPrepares)
  assert.equal(host.llmState.streams.length, 1)
  assert.equal(cas.mock.callCount(), 0)
  assert.equal((await host.store.peek()).revision, 1)
})

test('Apply accepts and replays only the same valid request bytes', async (t) => {
  const host = await makeMounted({ sessions: [session()] })
  t.after(host.cleanup)
  const plan = await runOrganize(host.mounted, { runId: 'apply-request-bytes' })
  assert.equal(plan.res.statusCode, 200)
  const readyPrepares = host.llmState.prepares.length
  const identity = organizePreviewIdentity(plan.json)
  const input = { ...identity, baseRevision: 1, draftRevision: 0, applyRevision: 0, attemptId: 'apply-bytes' }
  const { exact, malformed, changed } = organizeRequestBytes(input)
  const submit = (bytes) => postBytes(host.mounted, organizePaths.apply, bytes)
  const cas = t.mock.method(host.store, 'commitOrganize')
  const before = await readFile(host.temp.filePath)

  assertBadJson(await submit(malformed))
  assert.equal(cas.mock.callCount(), 0)
  assert.deepEqual(await readFile(host.temp.filePath), before)
  assert.equal(host.llmState.prepares.length, readyPrepares)
  assert.equal(host.llmState.streams.length, 1)

  const applied = await submit(exact)
  assert.equal(applied.res.statusCode, 200)
  assert.equal(applied.json.receipt.planId, identity.planId)
  assert.equal(applied.json.receipt.attemptId, input.attemptId)
  assert.equal(applied.json.receipt.afterRevision, 2)
  assert.equal(cas.mock.callCount(), 1)
  const committed = await readFile(host.temp.filePath)

  assertBadJson(await submit(malformed))
  assertDifferentRequest(await submit(changed))
  const replay = await submit(Buffer.from(exact))
  assert.equal(replay.res.statusCode, 200)
  assert.deepEqual(replay.json, applied.json)
  assert.equal(cas.mock.callCount(), 1)
  assert.deepEqual(await readFile(host.temp.filePath), committed)
  assert.equal((await host.store.peek()).revision, 2)
  assert.equal(host.llmState.prepares.length, readyPrepares)
  assert.equal(host.llmState.streams.length, 1)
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
  const target = { profileId: 'default', runId: 'r', hostEpoch: 'e', planId: 'p' }
  const applyIdentity = { ...target, baseRevision: 1, attemptId: 'a', draftRevision: 0, applyRevision: 0 }
  const stopIdentity = { ...target, action: 'release', expectedState: 'ready', draftRevision: 0, applyRevision: 0 }
  const draftIdentity = { ...target, draftRevision: 0 }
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
    [ORGANIZE_ESTIMATE_PATH, { profileId: 'default', mode: 'quick', protocol: 'background-v2', runId: 'r'.repeat(65) }, 'runId'],
    [ORGANIZE_ESTIMATE_PATH, { profileId: 'default', mode: 'quick', protocol: 'background-v2', runId: 'r' }, 'modelSelection'],
    [ORGANIZE_CANCEL_PATH, { planId: 'p', profileId: 'default', runId: 'r', action: 'release' }, 'body'],
    [ORGANIZE_APPLY_PATH, { ...applyIdentity, baseRevision: -1 }, 'baseRevision'],
    [ORGANIZE_APPLY_PATH, { ...applyIdentity, planId: '' }, 'planId'],
    [ORGANIZE_APPLY_PATH, { ...applyIdentity, attemptId: '' }, 'attemptId'],
    [ORGANIZE_APPLY_PATH, { ...applyIdentity, assignments: [] }, 'body'],
    [ORGANIZE_APPLY_PATH, { ...applyIdentity, allowChanged: [7] }, 'body'],
    [ORGANIZE_APPLY_PATH, { ...applyIdentity, groups: [], draftRevision: 1 }, 'body'],
    [ORGANIZE_CANCEL_PATH, {}, 'body'],
    [ORGANIZE_CANCEL_PATH, { ...stopIdentity, expectedState: 'applying' }, 'expectedState'],
    [ORGANIZE_CANCEL_PATH, { ...stopIdentity, draftRevision: null }, 'draftRevision'],
    [organizePaths.draft, { ...draftIdentity, edits: { groups: [{ ref: 'n1', name: 'x', parentId: 7 }], items: [] } }, 'edits'],
    [organizePaths.draft, { ...draftIdentity, edits: { groups: [{ ref: 'n1', name: 'x', parentId: null, sessionIds: [] }], items: [] } }, 'edits'],
    [organizePaths.draft, { ...draftIdentity, edits: { groups: null,
      items: [{ sessionId: '', target: { kind: 'existing', id: 'g-1' }, selected: true, skipped: false, wasSelected: false, allowed: false }] } }, 'edits'],
    [organizePaths.draft, { ...draftIdentity, edits: { groups: null,
      items: [{ sessionId: 's-1', target: {}, selected: true, skipped: false, wasSelected: false, allowed: false }] } }, 'edits'],
  ]
  for (const [path, body, reason] of cases) {
    const { res, json } = await host.mounted.call(path, makeRequest({
      method: 'POST', headers: jsonHeaders,
      body: JSON.stringify(Array.isArray(body) ? body : { protocol: 'background-v2', ...body }),
    }))
    assert.equal(res.statusCode, 422, `${path} ${JSON.stringify(body)}`)
    assert.equal(json.code, 'organize-invalid')
    assert.equal(json.reason, reason, `${path} ${JSON.stringify(body)}`)
    assert.equal(typeof json.message, 'string')
  }
})

/* ------------------------------------------------------------- estimate */

test('candidate status is read-only, scoped to the active profile, and returns only eligible metadata', async (t) => {
  let enabled = true
  const host = await makeMounted({
    organizeEnabled: () => enabled,
    sessions: [session({ id: 'a', live: true, title: 'Same' }), session({ id: 'b', title: 'Same', cwd: '/w/b' }),
      session({ id: 'archived', archived: true }), session({ id: 'assigned' }), session({ id: 'blank', blank: true })],
    groups: [{ id: 'g-1', name: 'Existing', icon: 'folder', parentId: null, sessionIds: ['assigned'] }],
  })
  t.after(host.cleanup)
  host.records.push({ ...host.records[0], header: { ...host.records[0].header, cwd: '/wrong-duplicate' } })
  const query = { candidates: '1', profileId: 'default' }
  const candidateStatus = (overrides) => getOrganizeRun(host.mounted, ORGANIZE_STATUS_PATH, { ...query, ...overrides })
  const result = await candidateStatus()
  assert.deepEqual(result.json, { ok: true, profileId: 'default',
    candidates: [{ id: 'a', title: 'Same', cwd: '/w/a' }, { id: 'b', title: 'Same', cwd: '/w/b' }] })
  assert.equal((await candidateStatus({ catalog: '1' })).res.statusCode, 422)
  assert.equal((await candidateStatus({ profileId: 'wrong' })).json.code, 'organize-stale')
  assert.equal((await host.mounted.call(ORGANIZE_STATUS_PATH, makeRequest({
    method: 'POST', url: `${ORGANIZE_STATUS_PATH}?${new URLSearchParams(query)}`,
  }))).res.statusCode, 405)
  enabled = false
  assert.equal((await candidateStatus()).json.code, 'organize-disabled')
  assert.deepEqual(host.counters.stateOfKeys, [])
  assert.deepEqual(host.llmState.prepares, [])
  assert.deepEqual(host.llmState.streams, [])
})

test('explicit selection validation rejects empty, malformed and duplicate IDs and invalid caps before issuing a ticket', async (t) => {
  const host = await makeMounted({ sessions: [session()] })
  t.after(host.cleanup)
  for (const [field, values] of [
    ['selectedIds', [null, [], [''], [' '], ['a\u0001'], [1], ['s-1', 's-1']]],
    ['batchSize', [null, 0, 17, 1.5, '1', Number.MAX_SAFE_INTEGER + 1]],
  ]) {
    for (const value of values) {
      const result = await estimateOrganizeRun(host.mounted, { [field]: value })
      assert.equal(result.res.statusCode, 422)
      assert.equal(result.json.reason, field)
      assert.equal(result.json.admission, undefined)
    }
  }
  assert.deepEqual(host.llmState.prepares, [])
})

test('a valid estimate over 64 KiB prices explicit UUIDs and their time hints without streaming', async (t) => {
  const selectedIds = Array.from({ length: 550 }, () => randomUUID())
  const host = await makeMounted({ sessions: selectedIds.map((id) => session({ id })) })
  t.after(host.cleanup)
  const payload = {
    protocol: 'background-v2', runId: 'large-estimate', profileId: 'default', mode: 'deep', selectedIds, batchSize: 16,
    modelSelection: { provider: 'prov', model: 'model' },
    logic: { preset: 'time', timeBuckets: Object.fromEntries(selectedIds.map((id) => [id, 'this-month'])) },
    updatedAtById: Object.fromEntries(selectedIds.map((id) => [id, NOW])),
  }
  const size = Buffer.byteLength(JSON.stringify(payload))
  assert.ok(size > MAX_ORGANIZE_BODY_BYTES && size < MAX_BODY_BYTES)
  const result = await estimateOrganizeRun(host.mounted, payload)
  assert.equal(result.res.statusCode, 200)
  assert.equal(result.json.counts.candidates, selectedIds.length)
  assert.equal(typeof result.json.admission.token, 'string')
  assert.deepEqual(host.llmState.streams, [])
})

test('a ticket stays bound to exact IDs and an archived selection is stale before aggregate no-projections', async (t) => {
  const host = await makeMounted({ sessions: [session({ id: 'a' }),
    session({ id: 'unverified', projection: 'none', statMissing: true })] })
  t.after(host.cleanup)
  const selection = { selectedIds: ['a'], batchSize: 1 }
  const { input } = await admit(host.mounted, 'selected-then-archived', selection)
  for (const added of [{ selectedIds: ['unverified'] }, { batchSize: 16 }]) {
    const rejected = await postOrganize(host.mounted, organizePaths.start, { ...input, ...added })
    assert.equal(rejected.res.statusCode, 422)
    assert.equal(rejected.json.reason, 'body')
  }
  host.services.workspaceRegistry.archivedSessionIds.push('a')
  const stale = await estimateOrganizeRun(host.mounted, selection)
  assert.equal(stale.res.statusCode, 409)
  assert.equal(stale.json.code, 'organize-stale')
  assert.equal(stale.json.admission, undefined)
  assert.equal((await postOrganize(host.mounted, organizePaths.start, input)).res.statusCode, 202)
  const { json } = await waitOrganizeRun(host.mounted, inputQuery(input))
  assert.equal(json.run.state, 'failed')
  assert.equal(json.run.error.code, 'organize-stale')
  assert.deepEqual(host.llmState.streams, [])
  host.services.sessionQuery.listSessions = async () => { throw Error('query failed') }
  const unavailable = await estimateOrganizeRun(host.mounted, selection)
  assert.equal(unavailable.json.code, 'organize-unavailable')
  assert.equal(unavailable.json.reason, 'no-query')
})

test('explicit all stays fixed as candidates appear and duplicate records reconcile against the first title on Apply', async (t) => {
  const host = await makeMounted({ sessions: [session({ id: 'a', title: 'First' }), session({ id: 'b', title: 'Second' })] })
  t.after(host.cleanup)
  const cache = host.services.sessionProjectionCache
  const read = cache.cachedSnapshot
  cache.cachedSnapshot = (header, keys) => header.fixtureTitle === undefined ? read(header, keys) :
    projectionOf(session({ title: header.fixtureTitle }))
  host.records.push({ ...host.records[0], header: { ...host.records[0].header, fixtureTitle: 'Conflicting duplicate' } })
  const list = await getOrganizeRun(host.mounted, ORGANIZE_STATUS_PATH, { candidates: '1', profileId: 'default' })
  const selectedIds = list.json.candidates.map(({ id }) => id)
  assert.deepEqual(selectedIds, ['a', 'b'])
  const { input } = await admit(host.mounted, 'selected-all', { selectedIds, batchSize: 2 })
  host.records.push({ ...host.records[0], header: { ...host.records[0].header, id: 'later', fixtureTitle: 'Later' } })
  assert.equal((await postOrganize(host.mounted, organizePaths.start, input)).res.statusCode, 202)
  const query = inputQuery(input)
  assert.equal((await waitOrganizeRun(host.mounted, query)).json.run.state, 'ready')
  const { json: result } = await getOrganizeRun(host.mounted, organizePaths.result, query)
  assert.deepEqual(result.items.map(({ sessionId, title }) => [sessionId, title]), [['a', 'First'], ['b', 'Second']])
  const prompts = host.llmState.streams.map(({ messages }) => JSON.parse(messages[0].content[0].text))
  assert.deepEqual(prompts.map(({ sessions }) => sessions.map(({ id, title }) => [id, title])), [[['a', 'First'], ['b', 'Second']]])
  const identity = organizePreviewIdentity(result)
  const forged = await postOrganize(host.mounted, organizePaths.draft, {
    ...identity, draftRevision: 0, edits: { groups: null, items: [{
      sessionId: 'later', target: result.items[0].target, selected: true, skipped: false, wasSelected: false, allowed: false,
    }] },
  })
  assert.equal(forged.res.statusCode, 422)
  const applied = await postOrganize(host.mounted, ORGANIZE_APPLY_PATH, {
    ...identity, baseRevision: result.snapshot.docRevision, draftRevision: 0, applyRevision: 0, attemptId: 'selected-apply',
  })
  assert.equal(applied.res.statusCode, 200)
  assert.deepEqual(applied.json.receipt.applied.map(({ sessionId }) => sessionId), selectedIds)
  assert.deepEqual(applied.json.receipt.skipped, [])
  assert.equal((await host.store.peek()).revision, result.snapshot.docRevision + 1)
})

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
  assert.equal('docRevision' in mismatch.json, false)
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
  assert.deepEqual(json.snapshot, { profileId: 'default', docRevision: 1, capturedAt: NOW, mode: 'quick',
    logic: { preset: '', custom: false } })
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
    target: { kind: 'new', ref: 'proposal-1' },
    warnings: [],
  })
  assert.deepEqual(json.groups, [{ ref: 'proposal-1', name: '新组', parentId: null }])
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
  assert.equal(json.items.filter(({ target }) => target?.ref === json.groups[0].ref).length, 33)
})

test('plan marks unassigned and unknown-target sessions as pending and keeps warnings', async (t) => {
  const reply = () =>
    JSON.stringify({
      version: 1,
      groups: [{ ref: 'MODEL_FREE_TEXT_REF_SENTINEL', name: '新组', parentId: 'g-unknown' }],
      assignments: [
        { sessionId: 's-1', target: 'MODEL_FREE_TEXT_REF_SENTINEL', confidence: 'low', reason: 'MODEL_REASON_SENTINEL' },
        { sessionId: 'MODEL_UNKNOWN_ID_SENTINEL', target: 'MODEL_FREE_TEXT_REF_SENTINEL', confidence: 'high', reason: 'ghost' },
        { sessionId: 's-2', target: 'g-404', confidence: 'high', reason: 'missing target' },
      ],
      unassigned: [],
    })
  const host = await makeMounted({
    sessions: [session({ id: 's-1', outline: ['MODEL_PROMPT_SENTINEL'] }), session({ id: 's-2' }), session({ id: 's-3' })],
    hostOptions: { llmOptions: { reply } },
  })
  t.after(host.cleanup)
  const { res, json } = await runOrganize(host.mounted, {
    profileId: 'default',
    mode: 'quick',
    logic: { preset: 'topic', text: 'USER_INSTRUCTIONS_SENTINEL' },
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
  assert.equal('reason' in byId.get('s-3'), false)
  const codes = json.warnings.map((warning) => warning.code)
  assert.equal(codes.includes('unknown-session'), true)
  assert.equal(codes.includes('invalid-target'), true)
  assert.equal(codes.includes('unknown-parent'), true)
  assert.equal(codes.includes('missing-assignment'), true)
  assert.deepEqual(json.snapshot.logic, { preset: 'topic', custom: true })
  assert.equal(byId.get('s-1').target.ref, json.groups[0].ref)
  const stored = await readFile(join(host.temp.storages, 'organize-run-recovery.json'), 'utf8')
  assert.doesNotMatch(stored, /MODEL_(FREE_TEXT_REF|UNKNOWN_ID|REASON|PROMPT)_SENTINEL|USER_INSTRUCTIONS_SENTINEL|g-unknown|g-404/)
  const document = JSON.parse(stored)
  assert.deepEqual(Object.keys(document).sort(), ['active', 'lastReceipt', 'version'])
  assert.match(document.active.record.sessions[0].title, /^[a-f0-9]{64}$/)
  assert.match(document.active.record.baselineDigest, /^[a-f0-9]{64}$/)
  assert.equal(JSON.stringify(json).includes(document.active.record.baselineDigest), false)
})

for (const scenario of ['rename succeeded', 'confirmed lost rename ACK', 'unreadable after rename', 'unreadable before rename']) {
  test(`retryReady uses the durable draft when ${scenario}`, async (t) => {
    const host = await makeMounted({ sessions: [session()] })
    t.after(host.cleanup)
    const plan = await runOrganize(host.mounted, { runId: 'retry-ready' })
    assert.equal(plan.res.statusCode, 200)
    const identity = organizePreviewIdentity(plan.json)
    const edits = { groups: plan.json.groups.map((group) => ({ ...group, name: 'Renamed in draft' })), items: [] }
    const retryReady = { ...identity, action: 'retryReady' }
    const marker = join(host.temp.storages, 'organize-run-recovery.json')
    const ambiguous = scenario.startsWith('unreadable')
    const replaced = scenario !== 'unreadable before rename'
    const { open, rename } = fs
    let writes = 0
    let failReads = 0
    const diskError = () => Object.assign(new Error('synthetic recovery I/O failure'), { code: 'EIO' })
    t.mock.method(fs, 'rename', async (from, to) => {
      if (to !== marker) return rename(from, to)
      writes += 1
      if (replaced) await rename(from, to)
      if (ambiguous) failReads = 2
      if (scenario !== 'rename succeeded') throw diskError()
    })
    t.mock.method(fs, 'open', async (path, ...args) => {
      if (path === marker && failReads > 0) {
        failReads -= 1
        throw diskError()
      }
      return open(path, ...args)
    })
    syncBuiltinESMExports()
    t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports() })

    const saved = await postOrganize(host.mounted, organizePaths.draft, { ...identity, draftRevision: 0, edits })
    assert.equal(saved.res.statusCode, ambiguous ? 503 : 200)
    assert.equal(failReads, 0)
    if (ambiguous) {
      assert.equal(saved.json.code, 'organize-run-io')
      failReads = 1
      const unreadable = await postOrganize(host.mounted, organizePaths.draft, retryReady)
      assert.equal(unreadable.res.statusCode, 503)
      assert.deepEqual(unreadable.json, { ok: false, code: 'organize-run-io', message: 'organize-run-io' })
      assert.equal(failReads, 0)
    }

    const beforeRetry = await readFile(marker, 'utf8')
    const expectedRevision = replaced ? 1 : 0
    const expectedEdits = replaced ? edits : plan.json.edits
    assert.equal(JSON.parse(beforeRetry).active.draftRevision, expectedRevision)
    assert.deepEqual(JSON.parse(beforeRetry).active.edits, expectedEdits)
    if (ambiguous && replaced) {
      const corruptBytes = Buffer.from('{"version":1,"active":', 'utf8')
      await writeFile(marker, corruptBytes)
      const invalid = await postOrganize(host.mounted, organizePaths.draft, retryReady)
      assert.equal(invalid.res.statusCode, 503)
      assert.deepEqual(invalid.json, {
        ok: false, code: 'organize-run-recovery-invalid', message: 'organize-run-recovery-invalid',
      })
      assert.deepEqual(await readFile(marker), corruptBytes)
      const different = JSON.parse(beforeRetry)
      different.active.updatedAt += 1
      const differentBytes = JSON.stringify(different)
      await writeFile(marker, differentBytes)
      const unrecognized = await postOrganize(host.mounted, organizePaths.draft, retryReady)
      assert.equal(unrecognized.res.statusCode, 503)
      assert.equal(unrecognized.json.code, 'organize-run-io')
      assert.equal(await readFile(marker, 'utf8'), differentBytes)
      await writeFile(marker, beforeRetry)
    }
    const replay = await postOrganize(host.mounted, organizePaths.draft, retryReady)
    assert.equal(replay.res.statusCode, 200)
    assert.equal(replay.json.draftRevision, expectedRevision)
    assert.deepEqual(replay.json.edits, expectedEdits)
    assert.equal(replay.json.run.draftRevision, expectedRevision)
    assert.equal(replay.json.run.state, 'ready')
    assert.equal(replay.json.run.seq, plan.json.run.seq + expectedRevision)
    const observed = await getOrganizeRun(host.mounted, organizePaths.result, inputQuery(identity))
    const stillPending = ambiguous && !replaced
    assert.equal(observed.json.editable, !stillPending)
    assert.equal(observed.json.code, stillPending ? 'organize-run-io' : undefined)
    assert.deepEqual(observed.json.run, replay.json.run)
    assert.deepEqual(observed.json.edits, expectedEdits)
    assert.equal(await readFile(marker, 'utf8'), beforeRetry)
    assert.equal(writes, 1)
    assert.equal(host.llmState.streams.length, 1)
    assert.equal((await host.store.peek()).revision, 1)
  })
}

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
  const body = releaseOrganizePreview(plan.json)
  const first = await postOrganize(host.mounted, ORGANIZE_CANCEL_PATH, body)
  assert.equal(first.res.statusCode, 200)
  assert.equal(first.json.run.state, 'closed')
  const second = await postOrganize(host.mounted, ORGANIZE_CANCEL_PATH, body)
  assert.deepEqual(second.json, first.json)
  const apply = await postOrganize(host.mounted, ORGANIZE_APPLY_PATH, {
    ...organizePreviewIdentity(plan.json), baseRevision: 1, draftRevision: 0, applyRevision: 0, attemptId: 'after-discard',
  })
  assert.equal(apply.res.statusCode, 409)
  assert.equal(apply.json.code, 'organize-run-conflict')
})

test('Status omits planId for legacy closed metadata and a cancellation without preview', async (t) => {
  const host = await makeMounted({ sessions: [session()] })
  t.after(host.cleanup)
  const beforeDoc = await readFile(host.temp.filePath)
  const marker = join(host.temp.storages, 'organize-run-recovery.json')
  const old = { profileId: 'default', runId: 'legacy-closed', hostEpoch: 'legacy-epoch', state: 'closed', updatedAt: NOW }
  const bytes = Buffer.from(JSON.stringify(old))
  await writeFile(marker, bytes)
  const status = (query) => getOrganizeRun(host.mounted, organizePaths.status, query)
  const history = await status(inputQuery(old))
  assert.equal(history.res.statusCode, 200)
  assert.equal(history.json.protocol, 'background-v2')
  assert.equal(history.json.run.state, 'closed')
  assert.notEqual(history.json.run.hostEpoch, old.hostEpoch)
  assert.equal(Object.hasOwn(history.json.run, 'planId'), false)
  assert.deepEqual(await readFile(marker), bytes)
  assert.deepEqual((await status({ profileId: old.profileId })).json.run, null)

  const { input, admission } = await admit(host.mounted, 'cancel-without-preview')
  const entered = Promise.withResolvers()
  const continueEnumeration = Promise.withResolvers()
  const listSessions = host.services.sessionQuery.listSessions
  t.mock.method(host.services.sessionQuery, 'listSessions', async () => {
    entered.resolve()
    await continueEnumeration.promise
    return listSessions()
  })
  const cancel = { ...inputQuery(input), hostEpoch: admission.hostEpoch, action: 'cancel' }
  try {
    const start = await postOrganize(host.mounted, organizePaths.start, input)
    assert.equal(start.res.statusCode, 202)
    assert.equal(Object.hasOwn(start.json.run, 'planId'), false)
    await entered.promise
    const ack = await postOrganize(host.mounted, organizePaths.cancel, cancel)
    assert.equal(ack.res.statusCode, 200)
    assert.equal(Object.hasOwn(ack.json.run, 'planId'), false)
  } finally {
    continueEnumeration.resolve()
  }
  const terminal = await waitOrganizeRun(host.mounted, inputQuery(input))
  assert.equal(terminal.res.statusCode, 200)
  assert.equal(terminal.json.run.state, 'cancelled')
  assert.equal(Object.hasOwn(terminal.json.run, 'planId'), false)
  assert.equal(host.llmState.streams.length, 0)
  assert.deepEqual(await readFile(host.temp.filePath), beforeDoc)
})

test('Status distinguishes two plans after admission reuses a runId in the same epoch', async (t) => {
  const host = await makeMounted({ sessions: [session()] })
  t.after(host.cleanup)
  const beforeDoc = await readFile(host.temp.filePath)
  const cas = t.mock.method(host.store, 'commitOrganize')
  const query = { profileId: 'default', runId: 'reused-plan-run-id' }
  const status = (scope = query) => getOrganizeRun(host.mounted, organizePaths.status, scope)
  const release = (input) => postOrganize(host.mounted, organizePaths.cancel, input)
  const a = await runOrganize(host.mounted, query)
  assert.equal(a.res.statusCode, 200)
  const aStatus = await status()
  assert.equal(aStatus.res.statusCode, 200)
  assert.equal(aStatus.json.run.planId, a.json.planId)
  const releaseA = releaseOrganizePreview(a.json)
  assert.equal((await release(releaseA)).res.statusCode, 200)

  for (let index = 0; index < 127; index += 1) await admit(host.mounted, 'fill-admission-' + index)
  host.clock.value += 15 * 60 * 1000 + 1
  await admit(host.mounted, 'expire-first-admission')
  const forgotten = await status()
  assert.equal(forgotten.res.statusCode, 404)
  assert.equal(forgotten.json.admissionState, 'closed')

  const b = await runOrganize(host.mounted, query)
  assert.equal(b.res.statusCode, 200)
  assert.notEqual(b.json.planId, a.json.planId)
  const releaseB = releaseOrganizePreview(b.json)
  for (const key of ['hostEpoch', 'runId', 'profileId', 'expectedState', 'draftRevision', 'applyRevision']) {
    assert.equal(releaseB[key], releaseA[key])
  }
  const marker = join(host.temp.storages, 'organize-run-recovery.json')
  const readyBytes = await readFile(marker)
  const discovery = await status({ profileId: query.profileId })
  assert.equal(discovery.res.statusCode, 200)
  assert.equal(discovery.json.run.planId, b.json.planId)
  assert.deepEqual(Object.keys(discovery.json.run).sort(), Object.keys(aStatus.json.run).sort())
  assert.equal(Object.hasOwn(discovery.json.run, 'items'), false)
  assert.deepEqual(await readFile(marker), readyBytes)
  const staleRelease = await release(releaseA)
  assert.equal(staleRelease.res.statusCode, 409)
  assert.equal(staleRelease.json.code, 'organize-run-conflict')
  assert.deepEqual(await readFile(marker), readyBytes)

  const closed = await release(releaseB)
  assert.equal(closed.res.statusCode, 200)
  const closedBytes = await readFile(marker)
  const observed = await status()
  assert.equal(observed.res.statusCode, 200)
  assert.deepEqual(observed.json.run, closed.json.run)
  assert.equal(observed.json.run.planId, b.json.planId)
  assert.ok(observed.json.run.seq > aStatus.json.run.seq)
  assert.equal(observed.json.run.state, 'closed')
  assert.equal(Object.hasOwn(JSON.parse(closedBytes).active, 'planId'), false)
  assert.deepEqual(await readFile(marker), closedBytes)
  assert.deepEqual(await readFile(host.temp.filePath), beforeDoc)
  assert.equal(cas.mock.callCount(), 0)
  assert.equal(host.llmState.streams.length, 2)
})

test('Status reuses the confirmed receipt planId before and after remount', async (t) => {
  const host = await makeMounted({ sessions: [session()] })
  let remounted
  t.after(async () => { await remounted?.cleanup(); await host.cleanup() })
  const plan = await runOrganize(host.mounted, { runId: 'status-apply-receipt' })
  assert.equal(plan.res.statusCode, 200)
  const identity = organizePreviewIdentity(plan.json)
  const commit = host.store.commitOrganize
  let applying
  const cas = t.mock.method(host.store, 'commitOrganize', async (candidate) => {
    applying = await getOrganizeRun(host.mounted, organizePaths.status, inputQuery(identity))
    return commit(candidate)
  })
  const applied = await postOrganize(host.mounted, organizePaths.apply, {
    ...identity, baseRevision: 1, draftRevision: 0, applyRevision: 0, attemptId: 'status-receipt',
  })
  assert.equal(applied.res.statusCode, 200)
  assert.equal(applied.json.receipt.planId, plan.json.planId)
  assert.equal(applying.res.statusCode, 200)
  assert.equal(applying.json.run.state, 'applying')
  assert.equal(applying.json.run.planId, plan.json.planId)
  const marker = join(host.temp.storages, 'organize-run-recovery.json')
  const bytes = await readFile(marker)
  const assertStatus = async (mounted, sameEpoch) => {
    for (const query of [inputQuery(identity), { profileId: identity.profileId }]) {
      const { res, json } = await getOrganizeRun(mounted, organizePaths.status, query)
      assert.equal(res.statusCode, 200)
      assert.equal(json.run.state, 'closed')
      assert.equal(json.run.applyOutcome, 'success')
      assert.equal(json.run.planId, applied.json.receipt.planId)
      assert.equal(json.run.attemptId, applied.json.receipt.attemptId)
      assert.equal(json.run.hostEpoch === identity.hostEpoch, sameEpoch)
      assert.equal(Object.hasOwn(json.run, 'receipt'), false)
    }
    const result = await getOrganizeRun(mounted, organizePaths.result, inputQuery(identity))
    assert.equal(result.res.statusCode, 200)
    assert.deepEqual(result.json, applied.json)
  }
  await assertStatus(host.mounted, true)
  await host.mounted.disposeAll()
  remounted = await remount(host)
  await assertStatus(remounted, false)
  assert.equal(cas.mock.callCount(), 1)
  assert.deepEqual(await readFile(marker), bytes)
  assert.equal(host.llmState.streams.length, 1)
  assert.equal((await host.store.peek()).revision, 2)
})

test('lost release ACK for a recovered preview keeps a named, replayable terminal in its new epoch', async (t) => {
  const host = await makeMounted({ sessions: [session()] })
  let second
  let third
  t.after(async () => {
    await third?.cleanup()
    await second?.cleanup()
    await host.cleanup()
  })
  const plan = await runOrganize(host.mounted, { runId: 'recovered-release' })
  assert.equal(plan.res.statusCode, 200)
  const identity = organizePreviewIdentity(plan.json)
  const query = inputQuery(identity)
  const saved = await postOrganize(host.mounted, organizePaths.draft, {
    ...identity, draftRevision: 0, edits: { groups: plan.json.groups.map((group) => ({ ...group, name: 'Saved draft' })), items: [] },
  })
  assert.equal(saved.res.statusCode, 200)
  const oldRelease = { ...releaseOrganizePreview(plan.json), draftRevision: saved.json.draftRevision }
  await host.mounted.disposeAll()
  second = await remount(host)
  const recovered = await getOrganizeRun(second, organizePaths.result, query)
  assert.equal(recovered.res.statusCode, 200)
  const release = releaseOrganizePreview(recovered.json)
  assert.notEqual(release.hostEpoch, oldRelease.hostEpoch)
  assert.equal(release.planId, oldRelease.planId)
  assert.equal(release.draftRevision, 1)

  const stale = await postOrganize(second, organizePaths.cancel, oldRelease)
  assert.equal(stale.res.statusCode, 409)
  assert.equal(stale.json.code, 'organize-run-conflict')
  const oldDraft = await postOrganize(second, organizePaths.cancel, { ...release, draftRevision: 0 })
  assert.equal(oldDraft.json.code, 'organize-run-conflict')
  const lost = makeResponse()
  const pending = postOrganize(second, organizePaths.cancel, release, lost)
  lost.destroyed = true
  lost.emit('close')
  assert.equal((await pending).json, undefined)

  const marker = join(host.temp.storages, 'organize-run-recovery.json')
  const closedFile = await readFile(marker, 'utf8')
  assert.equal(JSON.parse(closedFile).active.state, 'closed')
  const named = await getOrganizeRun(second, organizePaths.status, query)
  assert.equal(named.res.statusCode, 200)
  assert.equal(named.json.run.state, 'closed')
  assert.equal(named.json.run.planId, recovered.json.planId)
  assert.equal(named.json.run.hostEpoch, release.hostEpoch)
  assert.equal(named.json.run.seq, recovered.json.run.seq + 1)
  const replay = () => postOrganize(second, organizePaths.cancel, release)
  assert.deepEqual((await replay()).json, named.json)
  for (const patch of [{ hostEpoch: oldRelease.hostEpoch }, { planId: 'other-plan' }, { draftRevision: 0 },
    { applyRevision: 1 }, { expectedState: 'apply-unknown' }]) {
    const rejected = await postOrganize(second, organizePaths.cancel, { ...release, ...patch })
    assert.equal(rejected.res.statusCode, 409)
    assert.deepEqual(rejected.json, { ok: false, code: 'organize-run-conflict', message: 'organize-run-conflict' })
  }
  const wrongProfile = await postOrganize(second, organizePaths.cancel, { ...release, profileId: PROFILE_ID })
  assert.equal(wrongProfile.json.code, 'organize-stale')
  const result = await getOrganizeRun(second, organizePaths.result, query)
  assert.equal(result.json.code, 'organize-run-not-ready')
  assert.equal(await readFile(marker, 'utf8'), closedFile)
  assert.equal(host.llmState.streams.length, 1)
  assert.equal((await host.store.peek()).revision, 1)

  const next = await runOrganize(second, { runId: 'later-run' })
  assert.equal(next.res.statusCode, 200)
  const discovery = await getOrganizeRun(second, organizePaths.status, { profileId: query.profileId })
  assert.deepEqual(discovery.json.run, next.json.run)
  assert.deepEqual((await getOrganizeRun(second, organizePaths.status, query)).json, named.json)
  assert.deepEqual((await replay()).json, named.json)
  assert.equal((await estimateOrganizeRun(second, query)).json.code, 'organize-run-conflict')

  await second.disposeAll()
  third = await remount(host)
  assert.equal((await postOrganize(third, organizePaths.cancel, release)).res.statusCode, 404)
  const latest = await getOrganizeRun(third, organizePaths.status, { profileId: query.profileId })
  assert.equal(latest.json.run.runId, next.json.run.runId)
  assert.notEqual(latest.json.run.hostEpoch, release.hostEpoch)
  assert.equal(host.llmState.streams.length, 2)
  assert.equal((await host.store.peek()).revision, 1)
})

for (const settleBy of ['retry before rename', 'replay after rename', 'status after rename', 'result after rename']) {
  test(`ambiguous recovered release settles via ${settleBy}`, async (t) => {
    const home = await makeTempProfileHome()
    const profileManager = createTestProfileManager(home)
    const { services, llmState } = makeServices({ sessions: [session()] })
    const registry = sampleRegistry({ profiles: [sampleDefaultProfile(), sampleNamedProfile()] })
    await writeFile(home.registryFilePath, JSON.stringify(registry))
    const store = profileManager.storeFor('default')
    await store.commit(0, { version: 1, groups: [], ungrouped: [] })
    const beforeDoc = await readFile(home.defaultFilePath)
    const cas = t.mock.method(store, 'commitOrganize')
    const notifications = []
    const mount = () => mountRoutes({
      profileManager, services, connection: openConnection(), organizeEnabled: true, now: () => NOW,
      changeHub: { publish: (...args) => notifications.push(args) },
    })
    const first = await mount()
    let second
    t.after(async () => {
      await second?.cleanup()
      await first.cleanup()
      await home.cleanup()
    })
    const plan = await runOrganize(first, { runId: 'ambiguous-release' })
    assert.equal(plan.res.statusCode, 200)
    const oldRelease = releaseOrganizePreview(plan.json)
    const query = inputQuery(oldRelease)
    await first.disposeAll()
    second = await mount()
    const status = () => getOrganizeRun(second, organizePaths.status, query)
    const result = () => getOrganizeRun(second, organizePaths.result, query)
    const recovered = await result()
    assert.equal(recovered.res.statusCode, 200)
    const release = releaseOrganizePreview(recovered.json)
    assert.notEqual(release.hostEpoch, oldRelease.hostEpoch)
    const postRelease = (body = release) => postOrganize(second, organizePaths.cancel, body)
    const apply = () => postOrganize(second, organizePaths.apply, {
      ...organizePreviewIdentity(recovered.json), draftRevision: release.draftRevision,
      applyRevision: release.applyRevision, baseRevision: 1, attemptId: 'apply-after-release',
    })
    const assertError = ({ res, json }, statusCode, code) => {
      assert.equal(res.statusCode, statusCode)
      assert.deepEqual(json, { ok: false, code, message: code })
    }

    const marker = join(home.storageDir, 'organize-run-recovery.json')
    const original = await readFile(marker, 'utf8')
    const claimNames = async () => (await readdir(home.storageDir)).filter((name) => name.startsWith('organize-run-claim-'))
    const claim = await claimNames()
    assert.equal(claim.length, 1)
    const beforeRename = settleBy === 'retry before rename'
    const diskError = () => Object.assign(new Error('synthetic recovery I/O failure'), { code: 'EIO' })
    const switchProfileAndBack = () => withManagedStorageWrite(home.registryFilePath, () => {
      writeFileSync(home.registryFilePath, JSON.stringify({ ...registry, revision: registry.revision + 1, activeId: PROFILE_ID }))
      writeFileSync(home.registryFilePath, JSON.stringify(registry))
    })
    const { open, rename } = fs
    let renameAttempts = 0
    let failReads = 0
    let onMarkerRead
    const recoveryMocks = [t.mock.method(fs, 'rename', async (from, to) => {
      if (to !== marker) return rename(from, to)
      renameAttempts += 1
      if (beforeRename && renameAttempts === 2) throw diskError()
      if (renameAttempts > 1) return rename(from, to)
      if (!beforeRename) await rename(from, to)
      failReads = 2
      throw diskError()
    }), t.mock.method(fs, 'open', async (path, ...args) => {
      if (path === marker) {
        if (failReads > 0) {
          failReads -= 1
          throw diskError()
        }
        const onRead = onMarkerRead
        onMarkerRead = undefined
        await onRead?.()
      }
      return open(path, ...args)
    })]
    syncBuiltinESMExports()
    t.after(() => {
      for (const mock of recoveryMocks) mock.mock.restore()
      syncBuiltinESMExports()
    })

    assertError(await postRelease(), 503, 'organize-run-io')
    assert.equal(failReads, 0)
    const afterFault = await readFile(marker, 'utf8')
    if (beforeRename) assert.equal(afterFault, original)
    else assert.equal(JSON.parse(afterFault).active.state, 'closed')

    for (const body of [oldRelease, { ...release, draftRevision: 1 }, { ...release, expectedState: 'apply-unknown' }]) {
      assertError(await postRelease(body), 409, 'organize-run-conflict')
    }
    assertError(await apply(), 503, 'organize-run-io')

    if (beforeRename) {
      assert.deepEqual((await status()).json.run, recovered.json.run)
      const readOnly = await result()
      assert.equal(readOnly.res.statusCode, 200)
      assert.equal(readOnly.json.editable, false)
      assert.equal(readOnly.json.code, 'organize-run-io')
      assert.equal(await readFile(marker, 'utf8'), original)
      assertError(await postOrganize(second, organizePaths.draft, {
        ...organizePreviewIdentity(recovered.json), action: 'retryReady',
      }), 503, 'organize-run-io')
      const different = JSON.parse(original)
      different.active.updatedAt += 1
      const otherRecord = JSON.stringify(different)
      await writeFile(marker, otherRecord)
      assertError(await postRelease(), 503, 'organize-run-io')
      assertError(await status(), 503, 'organize-run-io')
      assert.equal(await readFile(marker, 'utf8'), otherRecord)
      await writeFile(marker, original)
      failReads = 1
      assertError(await postRelease(), 503, 'organize-run-io')
      assert.equal(failReads, 0)
      onMarkerRead = switchProfileAndBack
      assertError(await postRelease(), 409, 'organize-stale')
      assert.equal(onMarkerRead, undefined)
      assert.equal(renameAttempts, 1)
      assertError(await postRelease(), 503, 'organize-run-io')
      assert.equal(renameAttempts, 2)
      assert.equal(await readFile(marker, 'utf8'), original)
      assertError(await apply(), 503, 'organize-run-io')
    }

    let closed
    if (settleBy === 'status after rename') {
      onMarkerRead = switchProfileAndBack
      assertError(await status(), 409, 'organize-stale')
      assert.equal(onMarkerRead, undefined)
      closed = await status()
    } else if (settleBy === 'result after rename') {
      assertError(await result(), 409, 'organize-run-not-ready')
      closed = await status()
    } else {
      closed = await postRelease()
    }
    assert.equal(closed.res.statusCode, 200)
    assert.equal(closed.json.run.state, 'closed')
    assert.equal(closed.json.run.hostEpoch, release.hostEpoch)
    assert.equal(closed.json.run.seq, recovered.json.run.seq + 1)
    assert.deepEqual((await status()).json, closed.json)
    assert.deepEqual((await postRelease()).json, closed.json)
    assertError(await postRelease({ ...release, planId: 'wrong-plan' }), 409, 'organize-run-conflict')
    assertError(await apply(), 409, 'organize-run-conflict')
    assertError(await result(), 409, 'organize-run-not-ready')
    const closedFile = await readFile(marker, 'utf8')
    assert.equal(JSON.parse(closedFile).active.state, 'closed')
    if (!beforeRename) assert.equal(closedFile, afterFault)
    assert.equal(renameAttempts, beforeRename ? 3 : 1)
    assert.deepEqual(await claimNames(), claim)
    assert.equal((await getOrganizeRun(second, organizePaths.status, { profileId: query.profileId })).json.run, null)
    assert.equal(cas.mock.callCount(), 0)
    assert.deepEqual(notifications, [])
    assert.deepEqual(await readFile(home.defaultFilePath), beforeDoc)
    assert.equal(llmState.streams.length, 1)
  })
}

const failRecoveryRename = (t, marker, firstState, replaceFirst, unreadableAfterFault = 2) => {
  const { open, rename } = fs
  const attempts = []
  let fault = { state: firstState, replace: replaceFirst }
  let unreadable = 0
  let onRead
  const diskError = () => Object.assign(new Error('synthetic recovery I/O failure'), { code: 'EIO' })
  const mocks = [t.mock.method(fs, 'rename', async (from, to) => {
    if (to !== marker) return rename(from, to)
    const state = JSON.parse(await readFile(from, 'utf8')).active.state
    attempts.push(state)
    if (state !== fault?.state) return rename(from, to)
    const { replace } = fault
    fault = null
    if (replace) await rename(from, to)
    unreadable = unreadableAfterFault
    throw diskError()
  }), t.mock.method(fs, 'open', async (path, ...args) => {
    if (path === marker) {
      if (unreadable > 0) {
        unreadable -= 1
        throw diskError()
      }
      const callback = onRead
      onRead = undefined
      await callback?.()
    }
    return open(path, ...args)
  })]
  syncBuiltinESMExports()
  t.after(() => {
    for (const mock of mocks) mock.mock.restore()
    syncBuiltinESMExports()
  })
  return {
    attempts, unreadable: () => unreadable,
    failRead: (count = 1) => { unreadable = count },
    failClose: (replace) => { fault = { state: 'closed', replace } },
    onNextRead: (callback) => { onRead = callback },
  }
}

for (const { name, replaced, unreadable } of [
  { name: 'confirmed old marker', replaced: false, unreadable: 0 },
  { name: 'unconfirmed old marker', replaced: false, unreadable: 2 },
  { name: 'unconfirmed terminal marker', replaced: true, unreadable: 2 },
]) {
  test(`exact Cancel settles a queued terminal write after a transient fault (${name})`, async (t) => {
    const host = await makeMounted({ sessions: [session()] })
    t.after(host.cleanup)
    // Keep the queued worker and any background settlement under test control.
    t.mock.timers.enable({ apis: ['setTimeout'] })
    t.after(() => {
      // The filesystem mocks also synchronize the imported timers/promises binding.
      t.mock.timers.reset()
      syncBuiltinESMExports()
    })
    const marker = join(host.temp.storages, 'organize-run-recovery.json')
    const beforeDoc = await readFile(host.temp.filePath)
    const cas = t.mock.method(host.store, 'commitOrganize')
    const commit = t.mock.method(host.store, 'commit')
    const fault = failRecoveryRename(t, marker, 'cancelled', replaced, unreadable)
    const { input, admission } = await admit(host.mounted, 'terminal-cancel')
    const { input: fresh } = await admit(host.mounted, 'after-terminal-cancel')
    const estimatePrepares = host.llmState.prepares.length
    const query = inputQuery(input)
    const postCancel = (patch) => postOrganize(host.mounted, organizePaths.cancel,
      { ...query, hostEpoch: admission.hostEpoch, action: 'cancel', ...patch })
    const start = (request) => postOrganize(host.mounted, organizePaths.start, request)
    assert.equal((await start(input)).res.statusCode, 202)
    const queuedBytes = await readFile(marker)

    const failed = await postCancel()
    assert.equal(failed.res.statusCode, 503)
    assert.equal(failed.json.code, 'organize-run-io')
    const firstMarker = await readFile(marker)
    if (replaced) assert.equal(JSON.parse(firstMarker).active.state, 'cancelled')
    else assert.deepEqual(firstMarker, queuedBytes)
    const pending = await getOrganizeRun(host.mounted, organizePaths.status, query)
    assert.equal(pending.json.run.state, 'cancelled')
    assert.equal(pending.json.run.error.code, 'organize-run-io')
    const blocked = await start(fresh)
    assert.equal(blocked.res.statusCode, unreadable ? 503 : 409)
    assert.equal(blocked.json.code, unreadable ? 'organize-run-io' : 'organize-run-busy')
    const foreignEpoch = await postCancel({ hostEpoch: 'foreign-epoch' })
    assert.equal(foreignEpoch.res.statusCode, 409)
    assert.equal(foreignEpoch.json.code, 'organize-run-conflict')
    if (!replaced && unreadable) {
      const unrelated = JSON.parse(queuedBytes)
      unrelated.active.updatedAt += 1
      await writeFile(marker, JSON.stringify(unrelated))
      const mismatched = await postCancel()
      assert.equal(mismatched.res.statusCode, 503)
      assert.equal(mismatched.json.code, 'organize-run-io')
      assert.equal(await readFile(marker, 'utf8'), JSON.stringify(unrelated))
      await writeFile(marker, queuedBytes)
    }
    assert.deepEqual(fault.attempts, ['queued', 'cancelled'])
    assert.equal(host.llmState.prepares.length, estimatePrepares)
    assert.equal(host.llmState.streams.length, 0)

    host.clock.value += 50
    const retry = await postCancel()
    assert.equal(retry.res.statusCode, 200)
    assert.equal(retry.json.run.state, 'cancelled')
    assert.equal(retry.json.run.error, null)
    assert.equal(retry.json.run.seq, pending.json.run.seq + 1)
    const settled = await readFile(marker)
    const queued = JSON.parse(queuedBytes)
    assert.deepEqual(JSON.parse(settled), { ...queued, active: { ...queued.active, state: 'cancelled' } })
    if (replaced) assert.deepEqual(settled, firstMarker)
    assert.deepEqual(fault.attempts, replaced ? ['queued', 'cancelled'] : ['queued', 'cancelled', 'cancelled'])

    assert.equal((await start(fresh)).res.statusCode, 202)
    assert.deepEqual((await postCancel()).json, retry.json)
    assert.equal(JSON.parse(await readFile(marker)).active.runId, fresh.runId)
    assert.equal(fault.attempts.length, replaced ? 3 : 4)
    assert.equal(cas.mock.callCount(), 0)
    assert.equal(commit.mock.callCount(), 0)
    assert.deepEqual(await readFile(host.temp.filePath), beforeDoc)
    assert.equal(host.llmState.prepares.length, estimatePrepares)
    assert.equal(host.llmState.streams.length, 0)
  })
}

for (const reopenBy of ['default Status', 'named Status', 'Result', 'previous record']) {
  test(`a reopened preview confirms an unacknowledged Draft via GET (${reopenBy})`, async (t) => {
    const replaced = reopenBy !== 'previous record'
    const home = await makeTempProfileHome()
    const manager = createTestProfileManager(home)
    const { services, llmState } = makeServices({ sessions: [session()] })
    const registry = sampleRegistry({ profiles: [sampleDefaultProfile(), sampleNamedProfile()] })
    await writeFile(home.registryFilePath, JSON.stringify(registry))
    const store = manager.storeFor('default')
    await store.commit(0, { version: 1, groups: [], ungrouped: [] })
    const beforeDoc = await readFile(home.defaultFilePath)
    const cas = t.mock.method(store, 'commitOrganize')
    const commit = t.mock.method(store, 'commit')
    const notifications = []
    const mounted = await mountRoutes({ profileManager: manager, services, connection: openConnection(), organizeEnabled: true,
      now: () => NOW,
      changeHub: { publish: (...args) => notifications.push(args) } })
    t.after(async () => { await mounted.cleanup(); await home.cleanup() })
    const plan = await runOrganize(mounted, { runId: 'reopen-after-unconfirmed-draft' })
    assert.equal(plan.res.statusCode, 200)
    const identity = organizePreviewIdentity(plan.json)
    const query = inputQuery(identity)
    const marker = join(home.storageDir, 'organize-run-recovery.json')
    const claims = async () => (await readdir(home.storageDir)).filter((name) => name.startsWith('organize-run-claim-'))
    const claim = await claims()
    assert.equal(claim.length, 1)
    const beforeDraft = await readFile(marker)
    const fault = failRecoveryRename(t, marker, 'ready', replaced)
    const edits = { groups: plan.json.groups.map((group) => ({ ...group, name: 'Lost page edit' })), items: [] }
    const assertError = ({ res, json }, statusCode, code) => {
      assert.equal(res.statusCode, statusCode, JSON.stringify(json))
      assert.deepEqual(json, { ok: false, code, message: code })
    }
    const lost = makeResponse()
    const pending = postOrganize(mounted, organizePaths.draft, { ...identity, draftRevision: 0, edits }, lost)
    lost.destroyed = true
    lost.emit('close')
    assert.equal((await pending).json, undefined)
    assert.equal(fault.unreadable(), 0)
    assert.deepEqual(fault.attempts, ['ready'])
    const afterDraft = await readFile(marker)
    if (!replaced) assert.deepEqual(afterDraft, beforeDraft)

    const discover = () => getOrganizeRun(mounted, organizePaths.status, { profileId: query.profileId })
    const namedStatus = () => getOrganizeRun(mounted, organizePaths.status, query)
    const result = () => getOrganizeRun(mounted, organizePaths.result, query)
    const reopen = reopenBy === 'named Status' ? namedStatus : reopenBy === 'Result' ? result : discover
    const revision = replaced ? 1 : 0
    const savedEdits = replaced ? edits : plan.json.edits

    const switchProfileAndBack = () => withManagedStorageWrite(home.registryFilePath, () => {
      writeFileSync(home.registryFilePath, JSON.stringify({ ...registry, revision: registry.revision + 1, activeId: PROFILE_ID }))
      writeFileSync(home.registryFilePath, JSON.stringify(registry))
    })
    const corrupt = Buffer.from('{"version":1,"active":')
    if (reopenBy === 'named Status' || reopenBy === 'Result') {
      fault.onNextRead(switchProfileAndBack)
      assertError(await reopen(), 409, 'organize-stale')
      fault.failRead()
      assertError(await reopen(), 503, 'organize-run-io')
      assert.equal(fault.unreadable(), 0)

      await writeFile(marker, corrupt)
      assertError(await reopen(), 503, 'organize-run-recovery-invalid')
      assert.deepEqual(await readFile(marker), corrupt)
      const unrelated = JSON.parse(afterDraft)
      unrelated.active.updatedAt += 1
      const unrelatedBytes = Buffer.from(JSON.stringify(unrelated))
      await writeFile(marker, unrelatedBytes)
      assertError(await reopen(), 503, 'organize-run-io')
      assert.deepEqual(await readFile(marker), unrelatedBytes)
      await writeFile(marker, afterDraft)
    }

    const first = await reopen()
    assert.equal(first.res.statusCode, 200)
    assert.equal(first.res.headers['cache-control'], 'no-store')
    assert.deepEqual(first.json.run, { ...plan.json.run, seq: plan.json.run.seq + revision, draftRevision: revision })
    const reopened = reopenBy === 'Result' ? first : await result()
    assert.equal(reopened.res.statusCode, 200)
    assert.equal(reopened.res.headers['cache-control'], 'no-store')
    assert.deepEqual(organizePreviewIdentity(reopened.json), identity)
    assert.deepEqual(reopened.json.run, first.json.run)
    assert.equal(reopened.json.draftRevision, revision)
    assert.deepEqual(reopened.json.edits, savedEdits)
    assert.equal(reopened.json.editable, replaced)
    assert.equal(reopened.json.code, replaced ? undefined : 'organize-run-io')
    assert.deepEqual((await discover()).json.run, reopened.json.run)
    assert.deepEqual((await namedStatus()).json.run, reopened.json.run)
    assert.deepEqual(await readFile(marker), afterDraft)
    assert.deepEqual(fault.attempts, ['ready'])
    assert.equal(cas.mock.callCount(), 0)
    assert.equal(commit.mock.callCount(), 0)
    assert.deepEqual(notifications, [])
    assert.equal(llmState.streams.length, 1)

    const release = releaseOrganizePreview(reopened.json)
    const postRelease = (patch) => postOrganize(mounted, organizePaths.cancel, { ...release, ...patch })
    assertError(await postRelease({ hostEpoch: 'old-epoch' }), 409, 'organize-run-conflict')
    assertError(await postRelease({ planId: 'wrong-plan' }), 409, 'organize-run-conflict')
    assertError(await postRelease({ profileId: PROFILE_ID }), 409, 'organize-stale')
    assertError(await postRelease({ draftRevision: replaced ? 0 : 1 }), 409, 'organize-run-conflict')
    assertError(await postRelease({ applyRevision: 1 }), 409, 'organize-run-conflict')
    fault.failRead()
    assertError(await postRelease(), 503, 'organize-run-io')
    assert.equal(fault.unreadable(), 0)
    await writeFile(marker, corrupt)
    assertError(await postRelease(), 503, 'organize-run-recovery-invalid')
    assert.deepEqual(await readFile(marker), corrupt)
    await writeFile(marker, afterDraft)
    fault.onNextRead(switchProfileAndBack)
    assertError(await postRelease(), 409, 'organize-stale')
    assert.deepEqual(fault.attempts, ['ready'])
    assert.deepEqual(await readFile(marker), afterDraft)

    if (!replaced) {
      fault.failClose(false)
      assertError(await postRelease(), 503, 'organize-run-io')
      assert.equal(fault.unreadable(), 0)
      assertError(await postRelease({ draftRevision: 1 }), 409, 'organize-run-conflict')
      assertError(await postOrganize(mounted, organizePaths.draft, { ...identity, action: 'retryReady' }), 503, 'organize-run-io')
      assertError(await postOrganize(mounted, organizePaths.draft, {
        ...identity, draftRevision: revision, edits: reopened.json.edits,
      }), 503, 'organize-run-io')
      assertError(await postOrganize(mounted, organizePaths.apply, {
        ...identity, draftRevision: revision, applyRevision: 0, baseRevision: 1, attemptId: 'blocked-by-release',
      }), 503, 'organize-run-io')
      assert.deepEqual((await discover()).json.run, reopened.json.run)
      assert.deepEqual((await namedStatus()).json.run, reopened.json.run)
      assert.deepEqual((await result()).json, reopened.json)
      assert.deepEqual(fault.attempts, ['ready', 'closed'])
      assert.deepEqual(await readFile(marker), afterDraft)
    }
    const closed = await postRelease()
    assert.equal(closed.res.statusCode, 200, JSON.stringify(closed.json))
    assert.equal(closed.json.run.state, 'closed')
    assert.equal(closed.json.run.planId, identity.planId)
    assert.equal(closed.json.run.draftRevision, revision)
    assert.equal(closed.json.run.seq, reopened.json.run.seq + 1)
    assert.deepEqual((await postRelease()).json, closed.json)
    const empty = await discover()
    assert.equal(empty.res.statusCode, 200)
    assert.equal(empty.json.run, null)
    assertError(await result(), 409, 'organize-run-not-ready')
    assert.equal(JSON.parse(await readFile(marker, 'utf8')).active.state, 'closed')
    assert.deepEqual(fault.attempts, replaced ? ['ready', 'closed'] : ['ready', 'closed', 'closed'])
    assert.deepEqual(await claims(), claim)
    assert.deepEqual(await readFile(home.defaultFilePath), beforeDoc)
    assert.equal(cas.mock.callCount(), 0)
    assert.equal(commit.mock.callCount(), 0)
    assert.deepEqual(notifications, [])
    assert.equal(llmState.streams.length, 1)
  })
}

for (const replaced of [false, true]) {
  test('ordinary draft retries its original CAS after an unconfirmed write ' + (replaced ? 'after' : 'before') + ' rename', async (t) => {
    const host = await makeMounted({ sessions: [session()] })
    t.after(host.cleanup)
    const plan = await runOrganize(host.mounted, { runId: 'retry-ordinary-draft' })
    assert.equal(plan.res.statusCode, 200)
    const identity = organizePreviewIdentity(plan.json)
    const marker = join(host.temp.storages, 'organize-run-recovery.json')
    const claim = await claimNames(host)
    assert.equal(claim.length, 1)
    const cas = t.mock.method(host.store, 'commitOrganize')
    const beforeDoc = await readFile(host.temp.filePath)
    const fault = failRecoveryRename(t, marker, 'ready', replaced)
    const edits = { groups: plan.json.groups.map((group) => ({ ...group, name: 'Original draft' })), items: [] }
    const input = { ...identity, draftRevision: 0, edits }
    const draft = (patch) => postOrganize(host.mounted, organizePaths.draft, { ...input, ...patch })
    const result = () => getOrganizeRun(host.mounted, organizePaths.result, inputQuery(identity))
    const ioError = { ok: false, code: 'organize-run-io', message: 'organize-run-io' }
    const old = await readFile(marker)
    const first = await draft()
    assert.equal(first.res.statusCode, 503)
    assert.deepEqual(first.json, ioError)
    assert.equal(fault.unreadable(), 0, 'the store and the coordinator both attempted to confirm')
    const expected = await readFile(marker)
    assert.equal(JSON.parse(expected).active.draftRevision, replaced ? 1 : 0)

    fault.failRead()
    const unreadable = await draft()
    assert.equal(unreadable.res.statusCode, 503)
    assert.deepEqual(unreadable.json, ioError)
    assert.equal(fault.unreadable(), 0, 'exact ordinary Draft re-read through the original claim')

    const unrelated = JSON.parse(expected)
    unrelated.active.updatedAt += 1
    const unrelatedBytes = Buffer.from(JSON.stringify(unrelated))
    await writeFile(marker, unrelatedBytes)
    const unmatched = await draft()
    assert.equal(unmatched.res.statusCode, 503)
    assert.deepEqual(unmatched.json, ioError)
    assert.deepEqual(await readFile(marker), unrelatedBytes)
    await writeFile(marker, expected)

    const otherDraft = await draft({ edits: plan.json.edits })
    assert.equal(otherDraft.res.statusCode, 503)
    assert.deepEqual(otherDraft.json, ioError)
    const wrongVersion = await draft({ draftRevision: 1 })
    assert.equal(wrongVersion.res.statusCode, 503)
    assert.deepEqual(wrongVersion.json, ioError)
    const releaseInput = releaseOrganizePreview(plan.json)
    if (replaced) {
      fault.failRead()
      const guarded = await result()
      assert.equal(guarded.res.statusCode, 503)
      assert.deepEqual(guarded.json, ioError)
      assert.equal(fault.unreadable(), 0)
    } else {
      const guarded = await result()
      assert.equal(guarded.res.statusCode, 200)
      assert.equal(guarded.json.draftRevision, releaseInput.draftRevision)
      assert.equal(guarded.json.editable, false)
      assert.equal(guarded.json.code, 'organize-run-io')
    }
    fault.failRead()
    const release = await postOrganize(host.mounted, organizePaths.cancel, releaseInput)
    assert.equal(release.res.statusCode, 503)
    assert.deepEqual(release.json, ioError)
    assert.equal(fault.unreadable(), 0)
    const apply = await postOrganize(host.mounted, organizePaths.apply, {
      ...identity, draftRevision: releaseInput.draftRevision, applyRevision: 0, baseRevision: 1, attemptId: 'while-draft-unconfirmed',
    })
    assert.equal(apply.res.statusCode, 503)
    assert.deepEqual(apply.json, ioError)
    if (replaced) {
      const staleRelease = await postOrganize(host.mounted, organizePaths.cancel, releaseInput)
      assert.equal(staleRelease.res.statusCode, 409)
      assert.equal(staleRelease.json.code, 'organize-run-conflict')
      assert.equal((await result()).json.draftRevision, 1)
    }
    const retryReady = await postOrganize(host.mounted, organizePaths.draft, { ...identity, action: 'retryReady' })
    assert.equal(retryReady.res.statusCode, 200)
    assert.equal(retryReady.json.draftRevision, replaced ? 1 : 0)
    assert.deepEqual(retryReady.json.edits, replaced ? edits : plan.json.edits)
    const confirmed = await result()
    assert.equal(confirmed.json.editable, replaced)
    assert.equal(confirmed.json.code, replaced ? undefined : 'organize-run-io')
    assert.deepEqual(await readFile(marker), expected)
    assert.deepEqual(fault.attempts, ['ready'])

    const replay = await draft()
    assert.equal(replay.res.statusCode, 200)
    assert.deepEqual(replay.json, { ok: true, draftRevision: 1, edits })
    assert.deepEqual((await draft()).json, replay.json)
    const observed = await result()
    assert.equal(observed.json.editable, true)
    assert.equal(observed.json.run.seq, plan.json.run.seq + 1)
    assert.deepEqual(observed.json.edits, edits)
    assert.deepEqual(fault.attempts, replaced ? ['ready'] : ['ready', 'ready'])
    if (replaced) assert.deepEqual(await readFile(marker), expected)
    else assert.deepEqual(JSON.parse(await readFile(marker, 'utf8')).active, {
      ...JSON.parse(old).active, draftRevision: 1, edits,
    })
    assert.deepEqual(await claimNames(host), claim)
    assert.equal(cas.mock.callCount(), 0)
    assert.deepEqual(await readFile(host.temp.filePath), beforeDoc)
    assert.equal(host.llmState.streams.length, 1)
  })
}

for (const advanceBeforeReplay of [true, false]) {
  test('stale ordinary Draft replay leaves the original preview releasable ' +
    (advanceBeforeReplay ? 'after a document commit' : 'when a document commit races the recovery write'), async (t) => {
    const host = await makeMounted({ sessions: [session()] })
    t.after(host.cleanup)
    const plan = await runOrganize(host.mounted, { runId: 'stale-draft-replay' })
    assert.equal(plan.res.statusCode, 200)
    const identity = organizePreviewIdentity(plan.json)
    const marker = join(host.temp.storages, 'organize-run-recovery.json')
    const claim = await claimNames(host)
    const beforeMarker = await readFile(marker)
    const beforeDoc = await readFile(host.temp.filePath)
    const commit = t.mock.method(host.store, 'commit')
    const cas = t.mock.method(host.store, 'commitOrganize')
    const fault = failRecoveryRename(t, marker, 'ready', false)
    const edits = { groups: plan.json.groups.map((group) => ({ ...group, name: 'Unconfirmed draft' })), items: [] }
    const draft = () => postOrganize(host.mounted, organizePaths.draft, { ...identity, draftRevision: 0, edits })

    const first = await draft()
    assert.equal(first.res.statusCode, 503)
    assert.equal(first.json.code, 'organize-run-io')
    assert.equal(fault.unreadable(), 0)
    assert.deepEqual(await readFile(marker), beforeMarker)
    assert.deepEqual(await readFile(host.temp.filePath), beforeDoc)

    let committedDoc
    const advanceDocument = async () => {
      const { res } = await post(host.mounted, COMMIT_PATH, {
        profileId: identity.profileId, baseRevision: 1, doc: { version: 1, groups: [], ungrouped: ['s-1'] },
      })
      assert.equal(res.statusCode, 200)
      committedDoc = await readFile(host.temp.filePath)
      assert.equal(JSON.parse(committedDoc).revision, 2)
    }
    if (advanceBeforeReplay) {
      await advanceDocument()
      const invalidMarker = Buffer.from('{"version":1,"active":')
      await writeFile(marker, invalidMarker)
      const invalid = await draft()
      assert.equal(invalid.res.statusCode, 503)
      assert.equal(invalid.json.code, 'organize-run-recovery-invalid')
      assert.deepEqual(await readFile(marker), invalidMarker)
      await writeFile(marker, beforeMarker)
      fault.failRead()
      const unreadable = await draft()
      assert.equal(unreadable.res.statusCode, 503)
      assert.equal(unreadable.json.code, 'organize-run-io')
      assert.equal(fault.unreadable(), 0)
      fault.failRead()
      const guarded = await postOrganize(host.mounted, organizePaths.cancel, releaseOrganizePreview(plan.json))
      assert.equal(guarded.res.statusCode, 503)
      assert.equal(guarded.json.code, 'organize-run-io')
      assert.equal(fault.unreadable(), 0)
    } else {
      // First comes the ambiguous Draft read-back, then the recovery CAS read.
      fault.onNextRead(() => fault.onNextRead(advanceDocument))
    }
    const replay = await draft()
    assert.equal(replay.res.statusCode, 409)
    assert.deepEqual(replay.json, { ok: false, code: 'organize-stale', message: 'organize-stale', docRevision: 2 })
    assert.deepEqual(await readFile(marker), beforeMarker)
    assert.deepEqual(fault.attempts, ['ready'])
    assert.deepEqual(await readFile(host.temp.filePath), committedDoc)

    const stalePreview = await getOrganizeRun(host.mounted, organizePaths.result, inputQuery(identity))
    assert.equal(stalePreview.res.statusCode, 200)
    assert.equal(stalePreview.json.code, 'organize-stale')
    assert.equal(stalePreview.json.editable, false)
    assert.deepEqual(stalePreview.json.run, plan.json.run)
    assert.deepEqual(stalePreview.json.edits, plan.json.edits)
    const release = await postOrganize(host.mounted, organizePaths.cancel, releaseOrganizePreview(plan.json))
    assert.equal(release.res.statusCode, 200, JSON.stringify(release.json))
    assert.equal(release.json.run.state, 'closed')
    assert.equal(release.json.run.planId, identity.planId)
    assert.deepEqual(fault.attempts, ['ready', 'closed'])
    assert.deepEqual(await readFile(host.temp.filePath), committedDoc)
    assert.equal(host.llmState.streams.length, 1)

    const next = await runOrganize(host.mounted, { runId: 'after-stale-draft' })
    assert.equal(next.res.statusCode, 200, JSON.stringify(next.json))
    assert.equal(next.json.run.state, 'ready')
    assert.equal(next.json.snapshot.docRevision, 2)
    assert.equal(host.llmState.streams.length, 2)
    assert.equal(commit.mock.callCount(), 1)
    assert.equal(cas.mock.callCount(), 0)
    assert.deepEqual(await readFile(host.temp.filePath), committedDoc)
    assert.deepEqual(await claimNames(host), claim)
  })
}

for (const kind of ['invalid', 'io']) {
  for (const operation of ['draft', 'release', 'apply']) {
    test(operation + ' classifies a pre-write recovery ' + kind + ' after mount', async (t) => {
      const host = await makeMounted({ sessions: [session()] })
      t.after(host.cleanup)
      const plan = await runOrganize(host.mounted, { runId: 'pre-write-recovery-fault' })
      assert.equal(plan.res.statusCode, 200)
      const identity = organizePreviewIdentity(plan.json)
      const cas = t.mock.method(host.store, 'commitOrganize')
      const marker = join(host.temp.storages, 'organize-run-recovery.json')
      const claim = await claimNames(host)
      const beforeDoc = await readFile(host.temp.filePath)
      const fault = failRecoveryRename(t, marker, 'never', false)
      const corrupt = Buffer.from('{"version":1,"active":')
      if (kind === 'invalid') await writeFile(marker, corrupt)
      else fault.failRead(2)
      const beforeMarker = await readFile(marker)
      const edits = { groups: plan.json.groups.map((group) => ({ ...group, name: 'Attempted draft' })), items: [] }
      const attemptId = 'pre-write-apply'
      const request = {
        draft: [organizePaths.draft, { ...identity, draftRevision: 0, edits }],
        release: [organizePaths.cancel, releaseOrganizePreview(plan.json)],
        apply: [organizePaths.apply, { ...identity, draftRevision: 0, applyRevision: 0, baseRevision: 1, attemptId }],
      }[operation]
      const reply = await postOrganize(host.mounted, ...request)
      const code = kind === 'invalid' ? 'organize-run-recovery-invalid' : 'organize-run-io'
      assert.equal(reply.res.statusCode, 503)
      assert.deepEqual(reply.json, {
        ok: false, code, message: code,
        ...(operation === 'apply' ? { draftRevision: 0, applyOutcome: 'rejected', attemptId, applyRevision: 1 } : {}),
      })
      if (operation === 'apply') {
        assert.deepEqual((await postOrganize(host.mounted, ...request)).json, reply.json)
      }
      assert.equal(fault.unreadable(), kind === 'io' ? 1 : 0, 'pre-write read failure needs no ambiguous read-back')
      assert.deepEqual(fault.attempts, [])
      assert.deepEqual(await readFile(marker), beforeMarker)
      assert.deepEqual(await claimNames(host), claim)
      assert.equal(cas.mock.callCount(), 0)
      assert.deepEqual(await readFile(host.temp.filePath), beforeDoc)
      assert.equal(host.llmState.streams.length, 1)
    })
  }
}

test('Apply preserves unknown intent after rename when recovery read-back is malformed', async (t) => {
  const host = await makeMounted({ sessions: [session()] })
  t.after(host.cleanup)
  const plan = await runOrganize(host.mounted, { runId: 'post-rename-invalid-recovery' })
  assert.equal(plan.res.statusCode, 200)
  const identity = organizePreviewIdentity(plan.json)
  const marker = join(host.temp.storages, 'organize-run-recovery.json')
  const beforeDoc = await readFile(host.temp.filePath)
  const corrupt = Buffer.from('{"version":1,"active":')
  const cas = t.mock.method(host.store, 'commitOrganize')
  const { rename } = fs
  t.mock.method(fs, 'rename', async (from, to) => {
    await rename(from, to)
    if (to !== marker) return
    await writeFile(marker, corrupt)
    throw Object.assign(new Error('synthetic lost recovery ACK'), { code: 'EIO' })
  })
  syncBuiltinESMExports()
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports() })
  const request = { ...identity, draftRevision: 0, applyRevision: 0, baseRevision: 1, attemptId: 'post-rename-apply' }
  const apply = () => postOrganize(host.mounted, organizePaths.apply, request)
  const first = await apply()
  assert.equal(first.res.statusCode, 409)
  assert.deepEqual(first.json, {
    ok: false, code: 'organize-apply-unknown', message: 'organize-apply-unknown',
    applyOutcome: 'unknown', attemptId: request.attemptId, applyRevision: 0,
  })
  assert.deepEqual((await apply()).json, first.json)
  const preview = await getOrganizeRun(host.mounted, organizePaths.result, inputQuery(identity))
  assert.equal(preview.json.run.state, 'apply-unknown')
  assert.equal(preview.json.editable, false)
  const release = await postOrganize(host.mounted, organizePaths.cancel, releaseOrganizePreview(preview.json))
  assert.equal(release.res.statusCode, 503)
  assert.equal(release.json.code, 'organize-run-recovery-invalid')
  assert.deepEqual(await readFile(marker), corrupt)
  assert.deepEqual(await readFile(host.temp.filePath), beforeDoc)
  assert.equal(cas.mock.callCount(), 0)
  assert.equal(host.llmState.streams.length, 1)
})

for (const state of ['preview-unsaved', 'apply-unknown']) {
  for (const replaced of [false, true]) {
    test(`exact discard of ${state} after an unconfirmed write ${replaced ? 'after' : 'before'} rename`, async (t) => {
      const home = await makeTempProfileHome()
      const manager = createTestProfileManager(home)
      const { services, llmState } = makeServices({ sessions: [session()] })
      const registry = sampleRegistry({ profiles: [sampleDefaultProfile(), sampleNamedProfile()] })
      await writeFile(home.registryFilePath, JSON.stringify(registry))
      const store = manager.storeFor('default')
      await store.commit(0, { version: 1, groups: [], ungrouped: [] })
      const beforeDoc = await readFile(home.defaultFilePath)
      const cas = t.mock.method(store, 'commitOrganize')
      const notifications = []
      const mounted = await mountRoutes({
        profileManager: manager, services, connection: openConnection(), organizeEnabled: true,
        changeHub: { publish: (...args) => notifications.push(args) },
      })
      t.after(async () => { await mounted.cleanup(); await home.cleanup() })
      const marker = join(home.storageDir, 'organize-run-recovery.json')
      const unsaved = state === 'preview-unsaved'
      const fault = failRecoveryRename(t, marker, unsaved ? 'ready' : 'applying', replaced)
      const plan = await runOrganize(mounted, { runId: 'discard-after-uncertain-preview-write' })
      assert.equal(plan.res.statusCode, 200)
      const identity = organizePreviewIdentity(plan.json)
      const query = inputQuery(identity)
      const status = () => getOrganizeRun(mounted, organizePaths.status, query)
      const result = () => getOrganizeRun(mounted, organizePaths.result, query)
      const applyInput = { ...identity, draftRevision: 0, applyRevision: 0, baseRevision: 1, attemptId: 'ambiguous-intent' }
      const apply = (patch) => postOrganize(mounted, organizePaths.apply, { ...applyInput, ...patch })
      const assertError = ({ res, json }, statusCode, code) => {
        assert.equal(res.statusCode, statusCode)
        assert.deepEqual(json, { ok: false, code, message: code })
      }
      const assertApplyUnknown = ({ res, json }) => {
        assert.equal(res.statusCode, 409)
        assert.deepEqual(json, { ok: false, code: 'organize-apply-unknown', message: 'organize-apply-unknown',
          applyOutcome: 'unknown', attemptId: applyInput.attemptId, applyRevision: 0 })
      }
      if (!unsaved) assertApplyUnknown(await apply())
      assert.equal(fault.unreadable(), 0)
      const current = await result()
      assert.equal(current.res.statusCode, 200)
      assert.equal(current.json.run.state, state)
      assert.equal((await status()).json.run.planId, current.json.planId)
      assert.equal(current.json.draftRevision, unsaved ? null : 0)
      assert.equal(current.json.editable, false)
      const oldBytes = await readFile(marker)
      assert.equal(JSON.parse(oldBytes).active.state, unsaved ? (replaced ? 'ready' : 'queued') : (replaced ? 'applying' : 'ready'))
      const claimNames = async () => (await readdir(home.storageDir)).filter((name) => name.startsWith('organize-run-claim-'))
      const claims = await claimNames()
      assert.equal(claims.length, 1)
      const release = releaseOrganizePreview(current.json)
      const postRelease = (patch) => postOrganize(mounted, organizePaths.cancel, { ...release, ...patch })
      const wrongReleases = [{ hostEpoch: 'old-epoch' }, { planId: 'wrong-plan' }, { applyRevision: 1 },
        unsaved ? { expectedState: 'ready', draftRevision: 0 } : { draftRevision: 1 }]
      for (const patch of wrongReleases) {
        assertError(await postRelease(patch), 409, 'organize-run-conflict')
      }
      assert.deepEqual((await status()).json.run, current.json.run)
      const retryReady = () => postOrganize(mounted, organizePaths.draft, { ...identity, action: 'retryReady' })
      const draft = () => postOrganize(mounted, organizePaths.draft, {
        ...identity, draftRevision: 0,
        edits: { groups: current.json.groups.map((group) => ({ ...group, name: 'Renamed in draft' })), items: [] },
      })
      const checkNoApply = async () => {
        if (!unsaved) assertApplyUnknown(await apply())
        assertError(await apply({ attemptId: 'fresh-attempt' }), 409, 'organize-run-not-ready')
      }
      const checkPendingDiscard = async () => {
        assertError(await retryReady(), 503, 'organize-run-io')
        assertError(await draft(), 409, 'organize-run-not-ready')
        await checkNoApply()
        assert.equal(cas.mock.callCount(), 0)
        assert.deepEqual(notifications, [])
      }
      if (!unsaved) assertError(await retryReady(), 409, 'organize-run-not-ready')
      await checkNoApply()

      // The first authorized release fails while resolving the earlier write,
      // before a close can even be attempted.
      fault.failRead()
      assertError(await postRelease(), 503, 'organize-run-io')
      assert.equal(fault.unreadable(), 0)
      await checkPendingDiscard()
      for (const patch of wrongReleases) {
        assertError(await postRelease(patch), 409, 'organize-run-conflict')
      }
      assert.deepEqual((await status()).json.run, current.json.run)
      assert.deepEqual((await result()).json, current.json)
      assert.deepEqual(await readFile(marker), oldBytes)
      assert.equal(fault.attempts.includes('closed'), false)

      const changed = JSON.parse(oldBytes)
      changed.active.updatedAt += 1
      const unrelated = Buffer.from(JSON.stringify(changed))
      await writeFile(marker, unrelated)
      assertError(await postRelease(), 503, 'organize-run-io')
      assertError(await status(), 503, 'organize-run-io')
      assert.deepEqual(await readFile(marker), unrelated)
      const corrupt = Buffer.from('{"version":1,"active":')
      await writeFile(marker, corrupt)
      assertError(await postRelease(), 503, 'organize-run-recovery-invalid')
      assertError(await result(), 503, 'organize-run-recovery-invalid')
      assert.deepEqual(await readFile(marker), corrupt)
      await writeFile(marker, oldBytes)
      fault.failRead()
      assertError(await postRelease(), 503, 'organize-run-io')
      assert.equal(fault.unreadable(), 0)
      await checkPendingDiscard()
      if (unsaved) {
        fault.onNextRead(() => withManagedStorageWrite(home.registryFilePath, () => {
          writeFileSync(home.registryFilePath, JSON.stringify({ ...registry, revision: registry.revision + 1, activeId: PROFILE_ID }))
          writeFileSync(home.registryFilePath, JSON.stringify(registry))
        }))
        assertError(await postRelease(), 409, 'organize-stale')
        await checkPendingDiscard()
      }
      assert.deepEqual(await readFile(marker), oldBytes)
      assert.equal(fault.attempts.includes('closed'), false)

      if (replaced) {
        // The pending close must now compare against the confirmed ready/applying
        // record, even though it was never published as the durable preview.
        fault.failClose(!unsaved)
        assertError(await postRelease(), 503, 'organize-run-io')
        assert.equal(fault.unreadable(), 0)
        if (unsaved) {
          assertError(await retryReady(), 503, 'organize-run-io')
          assertError(await postRelease({ expectedState: 'ready', draftRevision: 0 }), 409, 'organize-run-conflict')
          assert.deepEqual((await status()).json.run, current.json.run)
          assert.deepEqual(await readFile(marker), oldBytes)
        }
      }
      const closed = replaced && !unsaved ? await status() : await postRelease()
      assert.equal(closed.res.statusCode, 200)
      assert.equal(closed.json.run.state, 'closed')
      assert.equal(closed.json.run.hostEpoch, release.hostEpoch)
      assert.equal(closed.json.run.seq, current.json.run.seq + 1)
      assert.equal(closed.json.run.draftRevision, release.draftRevision)
      assert.equal(closed.json.run.applyRevision, release.applyRevision)
      assert.equal(closed.json.run.applyOutcome, current.json.run.applyOutcome)
      assert.deepEqual((await postRelease()).json, closed.json)
      assertError(await result(), 409, 'organize-run-not-ready')
      assertError(await apply({ attemptId: 'fresh-attempt' }), 409, 'organize-run-conflict')
      assert.equal((await getOrganizeRun(mounted, organizePaths.status, { profileId: query.profileId })).json.run, null)
      assert.equal(JSON.parse(await readFile(marker, 'utf8')).active.state, 'closed')
      assert.equal(fault.attempts.filter((attempt) => attempt === 'closed').length, replaced && unsaved ? 2 : 1)
      assert.deepEqual(await claimNames(), claims)
      assert.equal(cas.mock.callCount(), 0)
      assert.deepEqual(notifications, [])
      assert.deepEqual(await readFile(home.defaultFilePath), beforeDoc)
      assert.equal(llmState.streams.length, 1)
    })
  }
}

test('preview-unsaved retryReady preserves invalid expected recovery bytes and distinguishes read I/O', async (t) => {
  const host = await makeMounted({ sessions: [session()] })
  t.after(host.cleanup)
  const marker = join(host.temp.storages, 'organize-run-recovery.json')
  const fault = failRecoveryRename(t, marker, 'ready', false)
  const plan = await runOrganize(host.mounted, { runId: 'retry-unsaved-corrupt-expected' })
  assert.equal(plan.res.statusCode, 200)
  assert.equal(plan.json.run.state, 'preview-unsaved')
  const expected = await readFile(marker)
  const request = { ...organizePreviewIdentity(plan.json), action: 'retryReady' }
  const retryReady = () => postOrganize(host.mounted, organizePaths.draft, request)
  const corrupt = Buffer.from('{"version":1,"active":')
  await writeFile(marker, corrupt)
  const invalid = await retryReady()
  assert.equal(invalid.res.statusCode, 503)
  assert.deepEqual(invalid.json, { ok: false, code: 'organize-run-recovery-invalid', message: 'organize-run-recovery-invalid' })
  assert.deepEqual(await readFile(marker), corrupt)
  await writeFile(marker, expected)
  fault.failRead()
  const unreadable = await retryReady()
  assert.equal(unreadable.res.statusCode, 503)
  assert.deepEqual(unreadable.json, { ok: false, code: 'organize-run-io', message: 'organize-run-io' })
  assert.deepEqual(await readFile(marker), expected)
  assert.equal(fault.unreadable(), 0)
  assert.equal(fault.attempts.filter((attempt) => attempt === 'ready').length, 1)
  const retried = await retryReady()
  assert.equal(retried.res.statusCode, 200)
  assert.equal(retried.json.run.state, 'ready')
  assert.equal(retried.json.draftRevision, 0)
  assert.equal(host.llmState.streams.length, 1)
  assert.equal((await host.store.peek()).revision, 1)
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
  const text = await readOrganizeLogText(host.mounted)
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

test('every missing capability answers 409 organize-unavailable with its reason on v2 estimate', async (t) => {
  const sessions = [session()]
  const cases = [
    ['no-llm', { omit: ['llm'] }],
    ['model-unavailable', { hostOptions: { llmOptions: { providers: [] } } }],
    ['model-unavailable', { hostOptions: { llmOptions: { models: [] } } }],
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
      efforts: [{ id: 'minimal', name: 'Minimal' }, { id: 'max', name: 'Maximum' },
        { id: 'extended_v2', name: 'Extended' }], defaultEffort: 'minimal',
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
  assert.deepEqual(json.catalog.groups[1].models[0].reasoning.efforts.map((effort) => effort.id), ['minimal', 'max', 'extended_v2'])
  assert.deepEqual(json.selection, { provider: 'alternate', model: 'planner', reasoningEffort: 'max' })
  assert.equal(JSON.stringify(json).includes('private provider error'), false)
  assert.equal(host.llmState.streams.length, 0)
})

test('the explicit model and effort reach both deep calls instead of the global default', async (t) => {
  const host = await mountModelCatalog(t)
  const selected = { provider: 'alternate', model: 'planner', reasoningEffort: 'extended_v2' }
  const estimate = await post(host.mounted, ORGANIZE_ESTIMATE_PATH, modelRequest(selected))
  assert.equal(estimate.res.statusCode, 200)
  assert.equal(host.llmState.streams.length, 0)
  const plan = await runOrganize(host.mounted, modelRequest(selected, { allowOverLimit: false, runId: 'selected-run' }))
  assert.equal(plan.res.statusCode, 200)
  assert.deepEqual(host.llmState.streams.map(({ provider, model, reasoningEffort }) => ({ provider, model, reasoningEffort })), [selected, selected])
  const rows = (await readOrganizeLog(host)).filter(({ event }) => event === 'dispatch')
  assert.deepEqual(rows.map(({ provider, model, reasoningEffort }) => ({ provider, model, reasoningEffort })), [selected, selected])
})

test('R3 records a post-admission service, catalog or selection failure at the observable preflight boundary', async (t) => {
  const cases = [
    ['no-llm', 'preflight-llm-service', (services) => { services.llm.prepareCall = undefined }],
    ['no-model-catalog', 'preflight-catalog', (services) => {
      services.sessionController.modelCatalog = () => { throw new Error('PRIVATECATALOG') }
    }],
    ['model-unavailable', 'preflight-selection', (services) => {
      services.sessionController.modelCatalog = () => ({ groups: [] })
    }],
  ]
  for (const [reason, source, change] of cases) {
    const host = await mountModelCatalog(t)
    const { input } = await admit(host.mounted, `preflight-${reason}`)
    change(host.services)
    const ack = await postOrganize(host.mounted, organizePaths.start, input)
    assert.equal(ack.res.statusCode, 202)
    const { json: { run } } = await waitOrganizeRun(host.mounted, inputQuery(input))
    assert.deepEqual(run.error, { stage: 'preflight', code: 'organize-unavailable', reason })
    const rows = (await readOrganizeLog(host)).filter(({ event }) => event === 'preflight-source')
    assert.equal(rows.length, 1)
    assert.equal(rows[0].source, source)
    assert.equal(rows[0].reason, reason)
    assert.equal(rows[0].runId, input.runId)
    assert.doesNotMatch(JSON.stringify(rows), /PRIVATECATALOG/)
    assert.equal(host.llmState.streams.length, 0)
  }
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
  assert.equal('docRevision' in json, false)
})

/* ------------------------------------------- teardown organize log drain */

test('graceful disposeAll drains pending organize log writes and writes enqueued during lifecycle dispose', { timeout: 10_000 }, async (t) => {
  const pullEntered = Promise.withResolvers()
  const releaseStream = Promise.withResolvers()
  const dispatchWriteEntered = Promise.withResolvers()
  const releaseDispatchWrite = Promise.withResolvers()
  const teardownWriteEntered = Promise.withResolvers()
  const releaseTeardownWrite = Promise.withResolvers()
  let disposeStarted = false
  let heldTeardownWrite = false
  let heldDispatchWrite = false
  const host = await makeMounted({
    sessions: [session()],
    hostOptions: {
      llmOptions: {
        beforeReply: async (streamOptions) => {
          pullEntered.resolve()
          await releaseStream.promise
          if (streamOptions.signal?.aborted) {
            throw Object.assign(new Error('aborted during dispose'), { name: 'AbortError' })
          }
        },
      },
    },
  })
  const logPath = join(host.temp.storages, ORGANIZE_LOG_FILE_NAME)
  const asyncAppend = fs.appendFile
  const appendMock = t.mock.method(fs, 'appendFile', async (path, line, ...args) => {
    if (path === logPath) {
      const row = JSON.parse(line)
      if (row.event === 'dispatch' && !heldDispatchWrite) {
        heldDispatchWrite = true
        dispatchWriteEntered.resolve()
        await releaseDispatchWrite.promise
      } else if (disposeStarted && row.event === 'attempt-error' && !heldTeardownWrite) {
        heldTeardownWrite = true
        teardownWriteEntered.resolve()
        await releaseTeardownWrite.promise
      }
    }
    return asyncAppend(path, line, ...args)
  })
  syncBuiltinESMExports()
  t.after(async () => {
    releaseStream.resolve()
    releaseDispatchWrite.resolve()
    releaseTeardownWrite.resolve()
    try {
      await host.cleanup()
    } finally {
      appendMock.mock.restore()
      syncBuiltinESMExports()
    }
  })

  const { input } = await admit(host.mounted, 'dispose-drains-log')
  assert.equal((await postOrganize(host.mounted, organizePaths.start, input)).res.statusCode, 202)
  await pullEntered.promise
  await dispatchWriteEntered.promise

  let disposed = false
  disposeStarted = true
  const disposePromise = host.mounted.disposeAll().then((results) => {
    disposed = true
    return results
  })
  releaseStream.resolve()
  await delay(40)
  assert.equal(disposed, false, 'disposeAll must wait for pre-existing pending organize log writes')

  releaseDispatchWrite.resolve()
  await teardownWriteEntered.promise
  await delay(40)
  assert.equal(disposed, false, 'disposeAll must also drain log writes enqueued during lifecycle.dispose')

  releaseTeardownWrite.resolve()
  await disposePromise
  assert.equal(host.mounted.mounted.pendingOrganizeLogWrite(), undefined)
  const rows = (await readFile(logPath, 'utf8')).trim().split('\n').map(JSON.parse)
  assert.equal(rows.some(({ event, runId }) => event === 'dispatch' && runId === input.runId), true)
  assert.equal(rows.some(({ event, runId }) => event === 'attempt-error' && runId === input.runId), true)
})

test('disposeAll preserves false on owner-claim EBUSY exhaustion while draining the dispose io log', { timeout: 10_000 }, async (t) => {
  const disposeLogEntered = Promise.withResolvers()
  const releaseDisposeLog = Promise.withResolvers()
  let blockUnlink = true
  let cleanupMount
  const host = await makeMounted({ sessions: [session()] })
  const logPath = join(host.temp.storages, ORGANIZE_LOG_FILE_NAME)
  const plan = await runOrganize(host.mounted, { runId: 'dispose-ebusy-drain' })
  assert.equal(plan.res.statusCode, 200)
  const [claim] = await claimNames(host)
  assert.ok(claim)
  await waitForOrganizeLogIdle(host.mounted.mounted)

  const origUnlink = fs.unlink
  const unlinkMock = t.mock.method(fs, 'unlink', async (path) => {
    if (path === join(host.temp.storages, claim) && blockUnlink) {
      throw Object.assign(new Error('claim locked'), { code: 'EBUSY' })
    }
    return origUnlink(path)
  })
  const origAppend = fs.appendFile
  let heldDisposeLog = false
  const appendMock = t.mock.method(fs, 'appendFile', async (path, line, ...args) => {
    if (path === logPath) {
      const row = JSON.parse(line)
      if (row.event === 'io' && row.operation === 'dispose' && !heldDisposeLog) {
        heldDisposeLog = true
        disposeLogEntered.resolve()
        await releaseDisposeLog.promise
      }
    }
    return origAppend(path, line, ...args)
  })
  syncBuiltinESMExports()
  t.after(async () => {
    blockUnlink = false
    releaseDisposeLog.resolve()
    unlinkMock.mock.restore()
    appendMock.mock.restore()
    syncBuiltinESMExports()
    try {
      cleanupMount = await remount(host)
      await getOrganizeRun(cleanupMount, organizePaths.status, { profileId: 'default' })
      await cleanupMount.cleanup()
    } finally {
      await host.cleanup()
    }
  })

  let settled = false
  const disposePromise = host.mounted.disposeAll().then((results) => {
    settled = true
    return results
  })
  await disposeLogEntered.promise
  await delay(40)
  assert.equal(settled, false, 'disposeAll must wait for the dispose io diagnostic log before settling')

  releaseDisposeLog.resolve()
  const results = await disposePromise
  assert.equal(results.includes(false), true, 'EBUSY claim retry exhaustion must still resolve to false without throwing')
  assert.equal(host.mounted.mounted.pendingOrganizeLogWrite(), undefined)
  const rows = (await readFile(logPath, 'utf8')).trim().split('\n').map(JSON.parse)
  assert.equal(
    rows.some(({ event, operation, code }) => event === 'io' && operation === 'dispose' && code === 'organize-run-io'),
    true,
    'dispose io diagnostic row must already be flushed on disk when disposeAll resolves',
  )
})

test('registerOrganizeRoutes awaits flushLog and propagates a lifecycle.dispose rejection unchanged', { timeout: 10_000 }, async (t) => {
  const home = await makeTempProfileHome()
  const profileManager = createTestProfileManager(home)
  await profileManager.storeFor('default').commit(0, { version: 1, groups: [], ungrouped: [] })
  const { services } = makeServices({ sessions: [session()] })
  const routes = new Map()
  const effectDisposers = []
  const expectedError = new Error('forced dispose rejection')
  let throwOnDisposeLog = true
  let blockUnlink = true
  let flushCalls = 0
  const flushEntered = Promise.withResolvers()
  const releaseFlush = Promise.withResolvers()

  registerOrganizeRoutes({
    register: (path, handler) => {
      routes.set(path, handler)
      return path
    },
    profileManager,
    storageDir: home.storageDir,
    getService: (name) => services[name] ?? null,
    organizeEnabled: true,
    fenceDenied: () => false,
    effect: (body) => {
      const disposer = body()
      effectDisposers.push(disposer)
      return disposer
    },
    now: () => NOW,
    log: (event) => {
      if (throwOnDisposeLog && event?.event === 'io' && event?.operation === 'dispose') {
        throw expectedError
      }
    },
    flushLog: async () => {
      flushCalls += 1
      flushEntered.resolve()
      await releaseFlush.promise
    },
  })

  const statusHandler = routes.get(organizePaths.status)
  const statusRes = makeResponse()
  await statusHandler(
    makeRequest({ url: `${organizePaths.status}?protocol=background-v2&profileId=default` }),
    statusRes,
  )
  assert.equal(statusRes.statusCode, 200)
  const [claim] = (await readdir(home.storageDir)).filter((name) => name.startsWith('organize-run-claim-'))
  assert.ok(claim)

  const origUnlink = fs.unlink
  const unlinkMock = t.mock.method(fs, 'unlink', async (path) => {
    if (path === join(home.storageDir, claim) && blockUnlink) {
      throw Object.assign(new Error('claim locked'), { code: 'EBUSY' })
    }
    return origUnlink(path)
  })
  syncBuiltinESMExports()
  t.after(async () => {
    blockUnlink = false
    throwOnDisposeLog = false
    releaseFlush.resolve()
    unlinkMock.mock.restore()
    syncBuiltinESMExports()
    try {
      await effectDisposers[0]?.()
    } finally {
      await home.cleanup()
    }
  })

  let settled = false
  const pending = effectDisposers[0]()
  const settledPromise = pending.then(
    () => { settled = true },
    () => { settled = true },
  )
  await Promise.race([flushEntered.promise, settledPromise])
  assert.equal(flushCalls, 1, 'flushLog must run even when lifecycle.dispose rejects')
  await delay(30)
  assert.equal(settled, false, 'disposer must await flushLog before rejecting')
  releaseFlush.resolve()
  await assert.rejects(() => pending, (error) => error === expectedError)
  assert.equal(flushCalls, 1)
})

test('wedged appendFile during teardown respects organizeLogDrainTimeoutMs and releases cleanly later', { timeout: 10_000 }, async (t) => {
  const writeEntered = Promise.withResolvers()
  const releaseWrite = Promise.withResolvers()
  const unhandled = []
  const onUnhandled = (reason) => unhandled.push(reason)
  process.on('unhandledRejection', onUnhandled)

  const host = await mountRoutes({
    connection: openConnection(),
    organizeEnabled: false,
    organizeLogDrainTimeoutMs: 60,
  })
  const logPath = join(host.storages, ORGANIZE_LOG_FILE_NAME)
  const origAppend = fs.appendFile
  let held = false
  const appendMock = t.mock.method(fs, 'appendFile', async (path, line, ...args) => {
    if (path === logPath && !held) {
      held = true
      writeEntered.resolve()
      await releaseWrite.promise
    }
    return origAppend(path, line, ...args)
  })
  syncBuiltinESMExports()
  t.after(async () => {
    releaseWrite.resolve()
    process.off('unhandledRejection', onUnhandled)
    try {
      await host.cleanup()
    } finally {
      appendMock.mock.restore()
      syncBuiltinESMExports()
    }
  })

  assert.equal((await get(host, ORGANIZE_STATUS_PATH)).res.statusCode, 403)
  await writeEntered.promise

  const startedAt = performance.now()
  await host.disposeAll()
  const elapsedMs = performance.now() - startedAt
  assert.equal(elapsedMs >= 40, true, `disposeAll should wait for organizeLogDrainTimeoutMs (got ${String(elapsedMs)}ms)`)
  assert.equal(elapsedMs < 1000, true, `disposeAll must not hang past bounded timeout (got ${String(elapsedMs)}ms)`)
  assert.ok(host.mounted.pendingOrganizeLogWrite() instanceof Promise, 'wedged write is still tracked until released')

  releaseWrite.resolve()
  await waitForOrganizeLogIdle(host.mounted)
  assert.equal(host.mounted.pendingOrganizeLogWrite(), undefined)
  const rows = (await readFile(logPath, 'utf8')).trim().split('\n').map(JSON.parse)
  assert.equal(rows.some(({ event, status }) => event === 'capability' && status === 403), true)
  await delay(20)
  assert.deepEqual(unhandled, [])
})

test('organizeStorageDir === null drains as an immediate no-op during disposeAll', { timeout: 10_000 }, async (t) => {
  const syntheticStore = {
    load: async () => ({ kind: 'empty', revision: 0, doc: { version: 1, groups: [], ungrouped: [] } }),
    peek: async () => ({ kind: 'missing' }),
    commit: async () => ({ kind: 'conflict', revision: 0, doc: { version: 1, groups: [], ungrouped: [] } }),
  }
  const origAppend = fs.appendFile
  let appends = 0
  const appendMock = t.mock.method(fs, 'appendFile', async (...args) => {
    appends += 1
    return origAppend(...args)
  })
  syncBuiltinESMExports()
  const host = await mountRoutes({
    store: syntheticStore,
    diagnosticsFilePath: null,
    connection: openConnection(),
    organizeEnabled: false,
    organizeLogDrainTimeoutMs: 5000,
  })
  t.after(async () => {
    try {
      await host.cleanup()
    } finally {
      appendMock.mock.restore()
      syncBuiltinESMExports()
    }
  })

  assert.equal((await get(host, ORGANIZE_STATUS_PATH)).res.statusCode, 403)
  assert.equal(host.mounted.pendingOrganizeLogWrite(), undefined)
  const startedAt = performance.now()
  await host.disposeAll()
  const elapsedMs = performance.now() - startedAt
  assert.equal(elapsedMs < 500, true, `null storageDir drain must return immediately (got ${String(elapsedMs)}ms)`)
  assert.equal(appends, 0)
})
