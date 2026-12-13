// Separate disposable process. Only the host composition and native dependencies are synthetic.
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import fs, { readFile, realpath } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { dirname, basename, join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { registerRoutes } from '../../src/host/routes.js'
import { createProfileManager } from '../../src/host/profile-manager.js'
import { ORGANIZE_LOG_FILE_NAME } from '../../src/host/constants.js'
import { waitForOrganizeLogIdle } from '../../tests/host/helpers.js'

const [mode, forbiddenPorts, bundleFile, initialClockOffset] = process.argv.slice(2)
const home = await realpath(process.env.DSH_HOME)
assert.equal(dirname(home), await realpath(tmpdir()))
assert.match(basename(home), /^dsg-organize-e2e-/)
assert.equal(process.env.DSH_PROFILE, 'organize-e2e')
const storageDir = join(home, 'organize-e2e')
const profileManager = createProfileManager({ storageDir })
const selection = { provider: 'synthetic', model: mode === 'narrow' ? 'small' : 'wide', reasoningEffort: 'test-high' }
const modelInfo = {
  provider: selection.provider, id: selection.model, name: 'Synthetic model',
  context: { contextWindow: mode === 'narrow' ? 4200 : 65536 },
  defaultMaxTokens: mode === 'narrow' ? 800 : 8192,
  reasoning: { defaultEffort: selection.reasoningEffort, efforts: [{ id: selection.reasoningEffort, name: 'Test high' }] },
}
const ids = Array.from({ length: mode === 'large' || mode === 'filtered' ? 250 : mode === 'selection' ? 3 : 47 }, (_, i) => `synthetic-${i + 1}`)
const filterRows = [
  { title: 'Initial selection', cwd: '/selection/initial' },
  { title: 'Shared fixture title', cwd: '/selection/needle-workspace' },
  { title: 'Shared fixture title', cwd: '/selection/other-workspace' },
  { title: 'Workspace neighbor', cwd: '/selection/needle-workspace' },
]
const rows = ids.map((id, i) => ({
  header: {
    id, origin: 'user', createdAt: 1710000000000,
    cwd: mode === 'large' ? (i % 5 === 0 ? '/synthetic/research' : '/synthetic/analysis') : '/synthetic',
    ...(mode === 'large' ? { title: `会话 ${id} ${'智能整理长标题用于验证候选列表与建议预览'.repeat(8)}` } : {}),
    ...(mode === 'filtered' ? filterRows[i] : {}),
  },
  live: false, persisted: true,
}))
if (mode === 'selection') rows.push({ ...rows[0], header: { ...rows[0].header, title: 'Duplicate', cwd: '/duplicate' } })
const projection = ({ id, title }) => ({ values: {
  title: title ?? `Fixture ${id}`,
  turnOutline: { turns: [{ turn: 1, seq: 1, prompt: `PRIVATE-SYNTHETIC-EXCERPT ${id}`, response: 'Synthetic response' }] },
  sessionStats: { turns: 1, steps: 2 },
  sessionListMetadata: { blank: false, lastPromptAt: 1710000001000 },
} })
const metrics = { calls: [], inflight: 0, maxInflight: 0, meters: 0, scans: 0, projectionReads: 0,
  logReads: 0, aborts: 0, starts: 0, commits: [], applies: [], posts: [], releaseRenameFailures: 0,
  groupCas: { commitOrganize: 0, commit: 0 } }
const instrumentedStores = new WeakSet()
const storeFor = profileManager.storeFor
profileManager.storeFor = (id) => {
  const store = storeFor(id)
  if (instrumentedStores.has(store)) return store
  // Count attempts at the real store entry points, including rejected CAS calls.
  for (const method of Object.keys(metrics.groupCas)) {
    const original = store[method].bind(store)
    store[method] = (...args) => {
      metrics.groupCas[method]++
      return original(...args)
    }
  }
  instrumentedStores.add(store)
  return store
}
if (mode === 'release-after-rename') {
  const marker = join(storageDir, 'organize-run-recovery.json')
  const rename = fs.rename
  fs.rename = async (from, to) => {
    await rename(from, to)
    if (to !== marker || JSON.parse(await readFile(to, 'utf8')).active?.state !== 'closed') return
    metrics.releaseRenameFailures++
    throw Object.assign(new Error('synthetic failure after recovery rename'), { code: 'EIO' })
  }
  syncBuiltinESMExports()
}
let clockOffset = Number(initialClockOffset)
assert.ok(Number.isFinite(clockOffset))
let enabled = true
let fenceAvailable = true
let hold
let holdScan = false
let cutStart = false
let cutApply = false
const gates = { provider: null, scan: null }
const holdAt = (kind) => new Promise((resolve) => { gates[kind] = resolve })
const release = (kind) => { gates[kind]?.(); gates[kind] = null }
const mustNotRead = () => { metrics.logReads++; throw new Error('unexpected session log read') }
const services = {
  connection: { requestRejection: () => undefined },
  agentDefaultModel: { currentSelection: () => selection },
  ...(mode === 'selection' ? { sessionController: {
    modelCatalog: async () => ({ groups: [{ id: selection.provider, models: [modelInfo] }] }),
  } } : {}),
  llm: {
    listProviders: () => [{ id: selection.provider, name: 'Synthetic' }],
    listModels: async () => [{ id: selection.model, provider: selection.provider, name: modelInfo.name }],
    resolveModelInfo: async () => modelInfo,
    prepareCall: async (config, signal, configure) => {
      const { provider, model, ...controls } = config
      assert.deepEqual({ provider, model, reasoningEffort: controls.reasoningEffort }, selection)
      const resolved = { ...configure(controls, modelInfo), provider, model }
      return {
        config: resolved, retryPolicy: {},
        async *stream({ messages }) {
          const input = JSON.parse(messages[0].content[0].text)
          const phase = !input.sessions ? 'summary' : Object.hasOwn(input.sessions[0], 'summary') ? 'cluster' : 'quick'
          const candidateIds = input.sessions ? input.sessions.map(({ id }) => id) : [input.sessionId ?? input.id ?? input.title.replace('Fixture ', '')]
          metrics.calls.push({ phase, ids: candidateIds, provider, model, effort: resolved.reasoningEffort, maxTokens: resolved.maxTokens })
          metrics.maxInflight = Math.max(metrics.maxInflight, ++metrics.inflight)
          const onAbort = () => { metrics.aborts++ }
          signal.addEventListener('abort', onAbort, { once: true })
          try {
            // Intentionally deliver usage even after abort; this is a native-shaped synthetic stream.
            if (phase === hold) { hold = null; await holdAt('provider') }
            if (mode === 'long' && phase === 'summary') await delay(6660)
            const ref = mode === 'large' ? 'PRIVATE-SYNTHETIC-MODEL-REF' : 'f1'
            const groupName = mode === 'large' ? '长中文分组用于验证窄窗标签与布局'.repeat(2) : 'Fixture group'
            const body = input.sessions ? {
              version: 1, groups: [{ ref, name: groupName, parentId: null }],
              assignments: candidateIds.map((sessionId) => ({ sessionId, target: ref, confidence: 'high', reason: 'PRIVATE-SYNTHETIC-MODEL-REASON' })),
              unassigned: [],
            } : { summary: 'Synthetic summary: ' + 'planned-item '.repeat(9), project: 'fixture', stage: 'test', topics: ['fixture'] }
            yield { type: 'text-delta', index: 0, text: JSON.stringify(body) }
            yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 } }
            const truncated = phase === 'cluster' && candidateIds.length > 16
            yield { type: 'finish', reason: { kind: truncated ? 'max-tokens' : 'stop' } }
          } finally {
            signal.removeEventListener('abort', onAbort)
            metrics.inflight--
          }
        },
      }
    },
  },
  tokenMeter: { estimateMessage: ({ content }) => { metrics.meters++; return 4 + Math.ceil(content[0].text.length / 3) } },
  workspaceRegistry: { archivedSessionIds: [] },
  sessionQuery: {
    async listSessions() {
      metrics.scans++
      if (holdScan) { holdScan = false; await holdAt('scan') }
      return rows
    },
    readSession: mustNotRead, readTitleSnapshots: mustNotRead,
  },
  sessionProjectionCache: {
    cachedSnapshot: (header) => { metrics.projectionReads++; return projection(header) },
    cachedPredecessorTitle: () => undefined,
  },
  sessionProjections: { snapshot: projection, stateOf: () => undefined },
  sessions: { get: () => null },
  sessionPersistence: { stat: () => ({ revision: 1, sizeBytes: 1000 }), open: mustNotRead },
  agents: { get: () => ({ status: 'idle' }) },
}
const handlers = new Map()
const disposers = []
const mounted = registerRoutes({
  webServer: { register: ({ path, handler }) => { handlers.set(path, handler) } },
  effect: (mount) => { const dispose = mount(); if (dispose) disposers.push(dispose) },
  get: (name) => name === 'connection' && !fenceAvailable ? undefined : services[name],
  logger: { info() {}, warn() {} },
}, profileManager, { organizeEnabled: () => enabled, now: () => Date.now() + clockOffset, diagnosticsEnabled: false })

if (bundleFile !== '') {
  await build({
    entryPoints: [fileURLToPath(new URL('./organize-lifecycle-browser.mjs', import.meta.url))],
    outfile: bundleFile, bundle: true, platform: 'browser', format: 'esm',
    define: { 'process.env.NODE_ENV': '"production"' },
  })
}
const bundle = await readFile(bundleFile || join(home, 'browser.js'))
const index = '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><div id="root"></div><script type="module" src="/browser.js"></script>'
const json = (res, value) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(value)) }
const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://127.0.0.1')
    if (url.pathname === '/') { res.setHeader('content-type', 'text/html'); res.end(index); return }
    if (url.pathname === '/browser.js') { res.setHeader('content-type', 'text/javascript'); res.end(bundle); return }
    if (url.pathname === '/fixture') {
      if (req.method === 'POST') {
        if (url.searchParams.has('hold')) hold = url.searchParams.get('hold')
        if (url.searchParams.has('holdScan')) holdScan = true
        if (url.searchParams.has('cutStart')) cutStart = true
        if (url.searchParams.has('cutApply')) cutApply = true
        if (url.searchParams.has('release')) release(url.searchParams.get('release'))
        if (url.searchParams.has('advance')) clockOffset += Number(url.searchParams.get('advance'))
        if (url.searchParams.has('enabled')) enabled = url.searchParams.get('enabled') === 'true'
        if (url.searchParams.has('fenceAvailable')) fenceAvailable = url.searchParams.get('fenceAvailable') === 'true'
        if (url.searchParams.has('archiveCandidate')) {
          const id = url.searchParams.get('archiveCandidate')
          assert.ok(ids.includes(id), 'can only archive a fixture session')
          services.workspaceRegistry.archivedSessionIds.push(id)
        }
        if (mode === 'selection' && url.searchParams.has('addCandidate')) rows.push({
          header: { id: 'new-candidate', origin: 'user', cwd: '/later' }, live: false, persisted: true,
        })
      }
      await waitForOrganizeLogIdle(mounted)
      const log = await readFile(join(storageDir, ORGANIZE_LOG_FILE_NAME), 'utf8').catch((error) => {
        if (error.code !== 'ENOENT') throw error
        return ''
      })
      json(res, { ...metrics, waiting: Object.keys(gates).filter((kind) => gates[kind]), contextWindow: modelInfo.context.contextWindow,
        defaultMaxTokens: modelInfo.defaultMaxTokens, events: log.trim().split('\n').filter(Boolean).map((row) => JSON.parse(row)) }); return
    }
    if (req.method === 'POST') metrics.posts.push(url.pathname)
    if (url.pathname.endsWith('/commit')) res.once('finish', () => metrics.commits.push(res.statusCode))
    if (url.pathname.endsWith('/organize/apply') && req.method === 'POST') {
      const end = res.end.bind(res)
      const cut = cutApply
      cutApply = false
      res.end = (body) => {
        metrics.applies.push({ status: res.statusCode, cut })
        if (!cut) return end(body)
        res.setHeader('content-length', Buffer.byteLength(body))
        res.write(body.slice(0, 8), () => res.destroy())
        return res
      }
    }
    if (url.pathname.endsWith('/run/start')) {
      metrics.starts++
      if (cutStart) {
        cutStart = false
        res.end = (body) => {
          // Send headers and a partial JSON body then kill the socket before finish.
          res.setHeader('content-length', Buffer.byteLength(body))
          res.write(body.slice(0, 8), () => res.destroy())
          return res
        }
      }
      if (mode === 'old-synchronous') {
        // RED calibration only: hold the acknowledgement until the old-style generation settles; return 200, not 202.
        const end = res.end.bind(res)
        res.end = (body) => {
          const released = async () => {
            // Historical 47 + 1 / 576 tokens became 47 + 3 / 600 with output-budget batching.
            while (!res.destroyed && (metrics.calls.length < 50 || metrics.inflight !== 0)) await delay(10)
            if (!res.destroyed) { res.statusCode = 200; end(body) }
          }
          void released()
          return res
        }
      }
    }
    const handler = handlers.get(url.pathname)
    if (!handler) { res.statusCode = 404; res.end(); return }
    await handler(req, res)
  } catch (error) {
    console.error(error)
    if (!res.headersSent) res.statusCode = 500
    if (!res.destroyed) res.end()
  }
})
server.listen(0, '127.0.0.1', () => {
  const { port } = server.address()
  if (forbiddenPorts.split(',').includes(String(port))) { server.close(); process.exitCode = 3; return }
  process.send({ port })
})
process.on('message', async (message) => {
  if (message !== 'stop') return
  release('scan'); release('provider')
  const stopped = Promise.all(disposers.reverse().map((dispose) => dispose()))
  server.closeAllConnections()
  server.close()
  await stopped
  await waitForOrganizeLogIdle(mounted)
  process.disconnect()
})
