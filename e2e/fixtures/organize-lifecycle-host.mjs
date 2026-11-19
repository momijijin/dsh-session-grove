// Separate disposable process. Only the host composition and native dependencies are synthetic.
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { readFile, realpath } from 'node:fs/promises'
import { dirname, basename, join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { registerRoutes } from '../../src/host/routes.js'
import { createProfileManager } from '../../src/host/profile-manager.js'
import { ORGANIZE_LOG_FILE_NAME } from '../../src/host/constants.js'

const [mode, forbiddenPort, bundleFile] = process.argv.slice(2)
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
const ids = Array.from({ length: 47 }, (_, i) => `synthetic-${i + 1}`)
const rows = ids.map((id) => ({ header: { id, origin: 'user', cwd: '/synthetic', createdAt: 1710000000000 }, live: false, persisted: true }))
const projection = ({ id }) => ({ values: {
  title: `Fixture ${id}`,
  turnOutline: { turns: [{ turn: 1, seq: 1, prompt: `PRIVATE-SYNTHETIC-EXCERPT ${id}`, response: 'Synthetic response' }] },
  sessionStats: { turns: 1, steps: 2 },
  sessionListMetadata: { blank: false, lastPromptAt: 1710000001000 },
} })
const metrics = { calls: [], inflight: 0, maxInflight: 0, meters: 0, scans: 0, projectionReads: 0,
  logReads: 0, aborts: 0, starts: 0, commits: [], posts: [] }
let clockOffset = 0
let enabled = true
let hold
let holdScan = false
let cutStart = false
const gates = { provider: null, scan: null }
const holdAt = (kind) => new Promise((resolve) => { gates[kind] = resolve })
const release = (kind) => { gates[kind]?.(); gates[kind] = null }
const mustNotRead = () => { metrics.logReads++; throw new Error('unexpected session log read') }
const services = {
  connection: { requestRejection: () => undefined },
  agentDefaultModel: { currentSelection: () => selection },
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
          const phase = input.sessions ? 'cluster' : 'summary'
          const candidateIds = input.sessions ? input.sessions.map(({ id }) => id) : [input.sessionId ?? input.id ?? input.title.replace('Fixture ', '')]
          metrics.calls.push({ phase, ids: candidateIds, provider, model, effort: resolved.reasoningEffort, maxTokens: resolved.maxTokens })
          metrics.maxInflight = Math.max(metrics.maxInflight, ++metrics.inflight)
          const onAbort = () => { metrics.aborts++ }
          signal.addEventListener('abort', onAbort, { once: true })
          try {
            // Intentionally deliver usage even after abort; this is a native-shaped synthetic stream.
            if (phase === hold) { hold = null; await holdAt('provider') }
            if (mode === 'long' && phase === 'summary') await delay(6660)
            const body = input.sessions ? {
              version: 1, groups: [{ ref: 'f1', name: 'Fixture group', parentId: null }],
              assignments: candidateIds.map((sessionId) => ({ sessionId, target: 'f1', confidence: 'high', reason: 'fixture' })),
              unassigned: [],
            } : { summary: 'Synthetic summary: ' + 'planned-item '.repeat(9), project: 'fixture', stage: 'test', topics: ['fixture'] }
            yield { type: 'text-delta', index: 0, text: JSON.stringify(body) }
            yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 } }
            yield { type: 'finish', reason: { kind: 'stop' } }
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
registerRoutes({
  webServer: { register: ({ path, handler }) => { handlers.set(path, handler) } },
  effect: (mount) => { const dispose = mount(); if (dispose) disposers.push(dispose) },
  get: (name) => services[name],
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
        if (url.searchParams.has('release')) release(url.searchParams.get('release'))
        if (url.searchParams.has('advance')) clockOffset += Number(url.searchParams.get('advance'))
        if (url.searchParams.has('enabled')) enabled = url.searchParams.get('enabled') === 'true'
      }
      const log = await readFile(join(storageDir, ORGANIZE_LOG_FILE_NAME), 'utf8').catch((error) => {
        if (error.code !== 'ENOENT') throw error
        return ''
      })
      json(res, { ...metrics, waiting: Object.keys(gates).filter((kind) => gates[kind]), contextWindow: modelInfo.context.contextWindow,
        defaultMaxTokens: modelInfo.defaultMaxTokens, events: log.trim().split('\n').filter(Boolean).map((row) => JSON.parse(row)) }); return
    }
    if (req.method === 'POST') metrics.posts.push(url.pathname)
    if (url.pathname.endsWith('/commit')) res.once('finish', () => metrics.commits.push(res.statusCode))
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
            while (!res.destroyed && (metrics.calls.length < 48 || metrics.inflight !== 0)) await delay(10)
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
  if (String(port) === forbiddenPort) { server.close(); process.exitCode = 3; return }
  process.send({ port })
})
process.on('message', async (message) => {
  if (message !== 'stop') return
  release('scan'); release('provider')
  const stopped = Promise.all(disposers.reverse().map((dispose) => dispose()))
  server.closeAllConnections()
  server.close()
  await stopped
  process.disconnect()
})
