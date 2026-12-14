/**
 * Isolated child-process runner for query-string dynamic module reload tests.
 *
 * Node's V8 coverage collector overwrites per-file coverage entries when a
 * module is re-evaluated via a `?query` specifier in the same process. Running
 * those two reload tests in a child process without `NODE_V8_COVERAGE` keeps
 * all assertions intact without distorting parent coverage reports.
 */

import assert from 'node:assert/strict'
import fs, { readFile, readdir, writeFile } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { join } from 'node:path'
import { mock } from 'node:test'
import {
  MAX_ORGANIZE_LOG_FILE_BYTES,
  ORGANIZE_LOG_FILE_NAME,
  ORGANIZE_STATUS_PATH,
} from '../../src/host/constants.js'
import { createStore } from '../../src/host/store.js'
import {
  estimateOrganizeRun,
  getOrganizeRun,
  makeRequest,
  makeTempStore,
  mountRoutes,
  organizePaths,
  postOrganize,
  runOrganize,
  waitForOrganizeLogIdle,
} from './helpers.js'

const openConnection = () => ({ requestRejection: () => undefined })
const NOW = 1_800_000_000_000
const get = (mounted, path) => mounted.call(path, makeRequest({ method: 'GET' }))
const inputQuery = ({ runId, profileId }) => ({ runId, profileId })
const claimNames = async (host) => (await readdir(host.temp.storages)).filter((name) => name.startsWith('organize-run-claim-'))

const makeRunHostFixture = async () => {
  const temp = await makeTempStore()
  await temp.store.commit(0, {
    version: 1,
    groups: [{ id: 'g-1', name: '既有组', icon: 'folder', parentId: null, sessionIds: [] }],
    ungrouped: [],
  })
  const entry = {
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
  }
  const projection = {
    values: {
      title: entry.title,
      turnOutline: {
        turns: entry.outline.map((prompt, index) => ({
          turn: index + 1,
          seq: index + 1,
          prompt,
          response: `回应${String(index + 1)}`,
        })),
      },
      sessionStats: entry.stats,
      sessionListMetadata: { blank: entry.blank, lastPromptAt: entry.lastPromptAt },
    },
  }
  const record = {
    header: { id: entry.id, origin: entry.origin, cwd: entry.cwd, createdAt: NOW - 5000 },
    live: false,
    persisted: true,
  }
  const llmState = { streams: [] }
  const llm = {
    resolveModelInfo: async () => ({}),
    listProviders: () => [{ id: 'prov', name: 'Prov' }],
    listModels: async () => [{ provider: 'prov', id: 'model', name: 'Model' }],
    prepareCall: async (config, _signal, configure) => {
      const { provider, model, ...controls } = config
      const info = { provider, id: model, name: model, context: { contextWindow: 65536 }, defaultMaxTokens: 8192 }
      const resolved = { ...(configure?.(controls, info) ?? controls), provider, model }
      return {
        config: resolved,
        retryPolicy: {},
        stream(streamOptions) {
          llmState.streams.push(streamOptions)
          const input = JSON.parse(streamOptions.messages[0].content[0].text)
          const text = JSON.stringify({
            version: 1,
            groups: [{ ref: 'n1', name: '新组', parentId: null }],
            assignments: input.sessions.map((item) => ({ sessionId: item.id, target: 'n1', confidence: 'high', reason: 'r' })),
            unassigned: [],
          })
          return (async function* stream() {
            yield { type: 'text-delta', index: 0, text }
            yield { type: 'usage', usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 } }
            yield { type: 'finish', reason: { kind: 'stop' } }
          })()
        },
      }
    },
  }
  const services = {
    llm,
    tokenMeter: { estimateMessage: ({ content }) => 4 + (content[0]?.text.length ?? 0) },
    agentDefaultModel: { currentSelection: () => ({ provider: 'prov', model: 'model' }) },
    sessionQuery: {
      listSessions: async () => [record],
      readTitleSnapshots: async () => { throw new Error('readTitleSnapshots must never be called') },
      readSession: async () => { throw new Error('readSession must never be called') },
    },
    sessionProjectionCache: {
      cachedSnapshot: () => projection,
      cachedPredecessorTitle: () => undefined,
    },
    sessionProjections: {
      snapshot: () => projection,
      stateOf: () => undefined,
    },
    agents: { get: () => ({ status: 'idle' }) },
    workspaceRegistry: { archivedSessionIds: [] },
    sessions: { get: () => null },
    sessionTitle: { get: () => undefined },
    sessionPersistence: {
      stat: (sessionId) => ({ revision: 3, sizeBytes: 1000, header: { id: sessionId } }),
      open: () => ({ read: () => {} }),
    },
  }
  const mounted = await mountRoutes({
    store: temp.store,
    dir: temp.dir,
    filePath: temp.filePath,
    connection: openConnection(),
    services,
    organizeEnabled: true,
    now: () => NOW,
  })
  return {
    temp,
    store: temp.store,
    services,
    llmState,
    mounted,
    remount: () => mountRoutes({
      store: temp.store,
      dir: temp.dir,
      filePath: temp.filePath,
      connection: openConnection(),
      services,
      organizeEnabled: true,
      now: () => NOW,
    }),
    cleanup: async () => {
      await mounted.cleanup()
      await temp.cleanup()
    },
  }
}

const runOrganizerLogReload = async () => {
  mock.method(performance, 'now', () => 100)
  const writeEntered = Promise.withResolvers()
  const releaseWrite = Promise.withResolvers()
  let first, second, alias, independent
  try {
    first = await mountRoutes({ connection: openConnection() })
    const { registerRoutes } = await import('../../src/host/routes.js?test-organizer-log-reload')
    second = await mountRoutes({
      store: first.store, dir: first.dir, filePath: first.filePath,
      connection: openConnection(), organizeEnabled: true,
    }, registerRoutes)
    if (process.platform === 'win32') {
      const filePath = join(first.dir, 'STORAGES', 'dsh-session-grove.json')
      alias = await mountRoutes({
        store: createStore({ filePath }), dir: first.dir, filePath,
        connection: openConnection(), organizeEnabled: true,
      }, registerRoutes)
      assert.notEqual(alias.storages, first.storages)
      assert.equal((await fs.stat(alias.storages)).ino, (await fs.stat(first.storages)).ino)
    }
    independent = await mountRoutes({ connection: openConnection() }, registerRoutes)

    const logPath = join(first.storages, ORGANIZE_LOG_FILE_NAME)
    const aliasLogPath = alias === undefined ? logPath : join(alias.storages, ORGANIZE_LOG_FILE_NAME)
    await assert.rejects(fs.stat(logPath), { code: 'ENOENT' })
    const { appendFile } = fs
    const appends = []
    const rotationSizes = []
    let checkingRotation = false
    mock.method(fs, 'appendFile', async (path, line, ...args) => {
      if (path === logPath || path === aliasLogPath) {
        const { status } = JSON.parse(line)
        appends.push({ path, status, bytes: Buffer.byteLength(line, 'utf8') })
        if (appends.length === 1) {
          writeEntered.resolve()
          await releaseWrite.promise
        }
        if (checkingRotation) rotationSizes.push((await fs.stat(path)).size)
      }
      return appendFile(path, line, ...args)
    })
    syncBuiltinESMExports()

    assert.equal((await get(first, ORGANIZE_STATUS_PATH)).res.statusCode, 403)
    await writeEntered.promise
    assert.equal((await get(second, ORGANIZE_STATUS_PATH)).res.statusCode, 200)
    if (alias !== undefined) assert.equal((await get(alias, ORGANIZE_STATUS_PATH)).res.statusCode, 200)

    assert.equal((await get(independent, ORGANIZE_STATUS_PATH)).res.statusCode, 403)
    await waitForOrganizeLogIdle(independent.mounted)
    const independentRow = JSON.parse(await readFile(join(independent.storages, ORGANIZE_LOG_FILE_NAME), 'utf8'))
    assert.equal(independentRow.status, 403)

    const pending = first.mounted.pendingOrganizeLogWrite()
    assert.ok(pending instanceof Promise)
    assert.ok(second.mounted.pendingOrganizeLogWrite() === pending, 'the identical spelling must observe the same queue tail')
    if (alias !== undefined) {
      assert.ok(alias.mounted.pendingOrganizeLogWrite() === pending, 'the Windows case alias must observe the same queue tail')
    }
    assert.deepEqual(appends.map(({ status }) => status), [403], 'the reloaded mounts must stay behind the held append')
    releaseWrite.resolve()
    await waitForOrganizeLogIdle(second.mounted)
    const rows = async () => (await readFile(logPath, 'utf8')).trim().split('\n').map(JSON.parse)
    const expected = [['capability', 403], ['capability', 200]]
    if (alias !== undefined) expected.push(['capability', 200])
    assert.deepEqual((await rows()).map(({ event, status }) => [event, status]), expected)
    assert.deepEqual(appends.map(({ path }) => path), alias === undefined ? [logPath, logPath] : [logPath, logPath, aliasLogPath])

    // The first append fits exactly. The next mount must observe the full file and rotate.
    const nearCap = MAX_ORGANIZE_LOG_FILE_BYTES - appends[0].bytes
    await writeFile(logPath, Buffer.alloc(nearCap, 'x'))
    checkingRotation = true
    assert.equal((await get(first, ORGANIZE_STATUS_PATH)).res.statusCode, 403)
    assert.equal((await get(alias ?? second, ORGANIZE_STATUS_PATH)).res.statusCode, 200)
    await waitForOrganizeLogIdle((alias ?? second).mounted)
    assert.deepEqual(rotationSizes, [nearCap, 0])
    assert.deepEqual((await rows()).map(({ event, status }) => [event, status]), [['capability', 200]])
    assert.equal((await fs.stat(logPath)).size, appends.at(-1).bytes)
    assert.ok((await fs.stat(logPath)).size <= MAX_ORGANIZE_LOG_FILE_BYTES)
    for (const mount of [first, second, alias, independent]) {
      if (mount !== undefined) assert.equal(mount.mounted.pendingOrganizeLogWrite(), undefined)
    }
  } finally {
    releaseWrite.resolve()
    try {
      await Promise.all([second?.cleanup(), alias?.cleanup()])
    } finally {
      try {
        await Promise.all([first?.cleanup(), independent?.cleanup()])
      } finally {
        mock.restoreAll()
        syncBuiltinESMExports()
      }
    }
  }
}

const runHostRemount = async () => {
  let host, second, reevaluated
  let block = true
  try {
    host = await makeRunHostFixture()
    const { res: admitRes, json: admitJson } = await estimateOrganizeRun(host.mounted, { runId: 'old-ticket' })
    assert.equal(admitRes.statusCode, 200, JSON.stringify(admitJson))
    assert.equal(typeof admitJson.admission?.token, 'string')
    const oldTicket = {
      profileId: 'default',
      runId: 'old-ticket',
      ticket: admitJson.admission.token,
      confirmDeep: false,
      allowOverLimit: false,
    }
    const plan = await runOrganize(host.mounted, { runId: 'restart' })
    assert.equal(plan.res.statusCode, 200)
    const oldEpoch = (await getOrganizeRun(host.mounted, organizePaths.status, inputQuery(plan.startInput))).json.run.hostEpoch
    const [oldClaim] = await claimNames(host)
    const orig = fs.unlink
    let attempts = 0
    mock.method(fs, 'unlink', async (path) => {
      if (path === join(host.temp.storages, oldClaim)) {
        attempts += 1
        if (block) throw Object.assign(new Error('do not log this'), { code: 'EBUSY' })
      }
      return orig(path)
    })
    syncBuiltinESMExports()
    second = await host.remount()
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
    reevaluated = createOrganizeRunHost({ storageDir: host.temp.storages, log() {} })
    await reevaluated.get()
    assert.equal(attempts, 9)
    await reevaluated.dispose()
    const found = await getOrganizeRun(second, organizePaths.status, { profileId: 'default' })
    assert.equal(found.json.run.runId, 'restart')
    assert.equal(found.json.run.state, 'ready')
    assert.equal(found.json.run.planId, plan.json.planId)
    assert.equal(found.json.run.draftRevision, 0)
    assert.notEqual(found.json.run.hostEpoch, oldEpoch)
    assert.notEqual((await claimNames(host))[0], oldClaim)
    assert.equal((await postOrganize(second, organizePaths.start, oldTicket)).json.code, 'organize-admission-expired')
    const restored = await getOrganizeRun(second, organizePaths.result, inputQuery(plan.startInput))
    assert.equal(restored.json.planId, plan.json.planId)
    assert.deepEqual(restored.json.items, plan.json.items)
    assert.equal(host.llmState.streams.length, 1)
  } finally {
    block = false
    mock.restoreAll()
    syncBuiltinESMExports()
    try {
      await reevaluated?.dispose()
    } finally {
      try {
        await second?.cleanup()
      } finally {
        await host?.cleanup()
      }
    }
  }
}

const cases = {
  'organizer-log-reload': runOrganizerLogReload,
  'run-host-remount': runHostRemount,
}

const caseArg = process.argv.find((arg) => arg.startsWith('--case='))
const caseName = caseArg?.slice('--case='.length)
const runner = caseName === undefined ? undefined : cases[caseName]
if (runner === undefined) {
  console.error(`Unknown reload isolation case: ${String(caseName)}`)
  process.exit(2)
}

await runner()
