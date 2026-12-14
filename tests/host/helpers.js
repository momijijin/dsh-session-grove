/**
 * Test harness for the V1 host half: fake Cordis context, fake node:http
 * request/response pairs, and a temporary-directory store factory.
 */

import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Readable } from 'node:stream'
import {
  DEBUG_FILE_NAME,
  DEFAULT_PROFILE_ID,
  DIAGNOSTICS_FILE_NAME,
  PROFILES_DIR_NAME,
  RECORD_FILE_NAME,
  REGISTRY_FILE_NAME,
} from '../../src/host/constants.js'
import { createProfileManager } from '../../src/host/profile-manager.js'
import { registerRoutes } from '../../src/host/routes.js'
import { createStore } from '../../src/host/store.js'

/** A valid frozen-contract document: one nested group and one ungrouped id. */
export const sampleDoc = () => ({
  version: 1,
  groups: [
    {
      id: 'g-aaaaaaaaaaaa',
      name: '施工中',
      icon: 'folder-open',
      parentId: null,
      sessionIds: ['s-1', 's-2'],
    },
    {
      id: 'g-bbbbbbbbbbbb',
      name: '子组',
      icon: 'folder',
      parentId: 'g-aaaaaaaaaaaa',
      sessionIds: ['s-3'],
    },
  ],
  ungrouped: ['s-4'],
})

/** Create a temporary store whose record file sits in a fresh storages dir. */
export const makeTempStore = async (now) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsg-host-v1-'))
  const storages = join(dir, 'storages')
  await mkdir(storages, { recursive: true })
  const filePath = join(storages, 'dsh-session-grove.json')
  const store = createStore(now === undefined ? { filePath } : { filePath, now })
  return {
    dir,
    storages,
    filePath,
    diagnosticsFilePath: join(storages, DIAGNOSTICS_FILE_NAME),
    store,
    cleanup: () => rm(dir, { recursive: true, force: true }),
  }
}

/** Stable id/timestamps used by the profile fixtures. */
export const PROFILE_ID = 'p-1a2b3c-9f0e'
export const FIXED_TIMESTAMP = '2026-11-09T00:00:00.000Z'

/** Valid `default` registry entry (SPEC 4.3). */
export const sampleDefaultProfile = (overrides = {}) => ({
  id: DEFAULT_PROFILE_ID,
  name: null,
  dir: '.',
  createdAt: FIXED_TIMESTAMP,
  updatedAt: FIXED_TIMESTAMP,
  archivedAt: null,
  ...overrides,
})

/** Valid named registry entry; the id may be overridden. */
export const sampleNamedProfile = (overrides = {}) => {
  const id = overrides.id ?? PROFILE_ID
  return {
    id,
    name: '工作项目',
    dir: `${PROFILES_DIR_NAME}/${id}`,
    createdAt: FIXED_TIMESTAMP,
    updatedAt: FIXED_TIMESTAMP,
    archivedAt: null,
    ...overrides,
  }
}

/** Valid registry document; `profiles` defaults to the synthesized default only. */
export const sampleRegistry = (overrides = {}) => {
  const { profiles = [sampleDefaultProfile()], ...rest } = overrides
  return { version: 1, revision: 1, activeId: DEFAULT_PROFILE_ID, ...rest, profiles }
}

/**
 * Temporary storages home for profile tests. Creates the `storages` directory
 * but no registry/record files, so "does not write on startup" stays assertable.
 */
export const makeTempProfileHome = async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsg-profiles-'))
  const storageDir = join(dir, 'storages')
  await mkdir(storageDir, { recursive: true })
  return {
    dir,
    storageDir,
    profilesDir: join(storageDir, PROFILES_DIR_NAME),
    registryFilePath: join(storageDir, REGISTRY_FILE_NAME),
    defaultFilePath: join(storageDir, RECORD_FILE_NAME),
    cleanup: () => rm(dir, { recursive: true, force: true }),
  }
}

/** Create the production profile manager over a temp profile home. */
export const createTestProfileManager = (home, options = {}) =>
  createProfileManager({ storageDir: home.storageDir, ...options })

/** Write pretty JSON, creating parent directories when needed. */
export const writeJsonFile = async (filePath, value) => {
  await mkdir(dirname(filePath), { recursive: true })
  await writeFile(filePath, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
  return filePath
}

/** Write a valid profile document into its conventional path. */
export const writeProfileDoc = async (home, id, overrides = {}) => {
  const filePath =
    id === DEFAULT_PROFILE_ID
      ? home.defaultFilePath
      : join(home.storageDir, PROFILES_DIR_NAME, id, RECORD_FILE_NAME)
  return writeJsonFile(filePath, { ...sampleDoc(), revision: 1, ...overrides })
}

/** Fake node:http request. Body may be a string, Buffer, or undefined. */
export const makeRequest = ({ method = 'GET', url = '/', headers = {}, body } = {}) => {
  const chunks = body === undefined ? [] : [Buffer.isBuffer(body) ? body : Buffer.from(body)]
  const req = Readable.from(chunks)
  req.method = method
  req.url = url
  req.headers = { host: '127.0.0.1:4400', ...headers }
  req.socket = { remoteAddress: '127.0.0.1' }
  req.connection = req.socket
  return req
}

/** Fake node:http response capturing status, headers, and body. */
export const makeResponse = () => {
  const res = Object.assign(new EventEmitter(), {
    statusCode: 0,
    headers: {},
    body: undefined,
    ended: false,
    setHeader(name, value) {
      res.headers[String(name).toLowerCase()] = value
    },
    end(chunk) {
      res.ended = true
      res.body = chunk === undefined ? '' : String(chunk)
    },
    resume() {
      // node:http drain hook; nothing to do in the fake.
    },
  })
  return res
}

/**
 * Build a fake Cordis context. `connection` is optional; omitting it exercises
 * the fail-closed 503 path. `logger` records info/warn calls for assertions.
 */
export const makeContext = (options = {}) => {
  const services = new Map()
  if (options.connection !== undefined) services.set('connection', options.connection)
  for (const [name, value] of Object.entries(options.services ?? {})) services.set(name, value)
  const routes = []
  const disposers = []
  const logs = { info: [], warn: [] }
  const defaultServer = {
    port: 4400,
    register(route) {
      routes.push(route)
      return () => {
        const index = routes.indexOf(route)
        if (index !== -1) routes.splice(index, 1)
      }
    },
  }
  // `webServer: null` explicitly means "composition without a webServer".
  const webServer = Object.hasOwn(options, 'webServer') ? options.webServer : defaultServer
  const ctx = {
    logger: {
      info: (message) => logs.info.push(String(message)),
      warn: (message) => logs.warn.push(String(message)),
    },
    get(serviceName) {
      return services.get(serviceName)
    },
    effect(body) {
      const disposer = body()
      disposers.push(disposer)
      return () => {
        disposer?.()
      }
    },
    webServer,
  }
  return {
    ctx,
    routes,
    logs,
    disposeAll() {
      return Promise.all(disposers.splice(0).map((disposer) => disposer?.()))
    },
  }
}

/** Wait for a disposable fixture's own organizer log before reading or deleting it. */
export const waitForOrganizeLogIdle = async (mounted) => {
  let pending = mounted.pendingOrganizeLogWrite?.()
  if (pending === undefined) return
  let timer
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('fixture organizer log did not become idle')), 5000)
  })
  try {
    do {
      await Promise.race([pending, timeout])
      pending = mounted.pendingOrganizeLogWrite()
    } while (pending !== undefined)
  } finally {
    clearTimeout(timer)
  }
}

/** Mount both routes over a temporary store (or a provided one/manager). */
export const mountRoutes = async (options = {}, register = registerRoutes) => {
  let temp
  if (options.profileManager !== undefined) {
    temp = {
      dir: dirname(options.profileManager.storageDir),
      storages: options.profileManager.storageDir,
      filePath: options.profileManager.defaultFilePath,
      store: options.profileManager.storeFor(DEFAULT_PROFILE_ID),
      cleanup: () => Promise.resolve(),
    }
  } else if (options.store !== undefined) {
    temp = {
      dir: options.dir,
      storages: options.filePath === undefined ? undefined : dirname(options.filePath),
      filePath: options.filePath,
      store: options.store,
      cleanup: () => Promise.resolve(),
    }
  } else {
    temp = await makeTempStore()
  }
  const context = makeContext(options)
  const diagnosticsFilePath =
    options.diagnosticsFilePath ??
    (temp.storages === undefined ? null : join(temp.storages, DIAGNOSTICS_FILE_NAME))
  const mounted = register(context.ctx, options.profileManager ?? temp.store, {
    profileManager: options.profileManager,
    diagnosticsFilePath,
    debugFilePath:
      options.debugFilePath ?? (temp.storages === undefined ? null : join(temp.storages, DEBUG_FILE_NAME)),
    diagnosticsEnabled: options.diagnosticsEnabled,
    debugProbeEnabled: options.debugProbeEnabled,
    controlApiEnabled: options.controlApiEnabled,
    controlDestructiveEnabled: options.controlDestructiveEnabled,
    controlSessionsEnabled: options.controlSessionsEnabled,
    organizeEnabled: options.organizeEnabled,
    organizeLogDrainTimeoutMs: options.organizeLogDrainTimeoutMs,
    now: options.now,
    controlToken: options.controlToken,
    skillDshHome: options.skillDshHome,
    changeHub: options.changeHub,
    doctorReport: options.doctorReport,
  })
  return {
    ...temp,
    ...context,
    mounted,
    async cleanup() {
      await context.disposeAll()
      await waitForOrganizeLogIdle(mounted)
      await temp.cleanup()
    },
    async call(path, request, res = makeResponse()) {
      const route = context.routes.find((candidate) => candidate.path === path)
      if (route === undefined) throw new Error(`route not registered: ${path}`)
      await route.handler(request, res)
      let json
      try {
        json = JSON.parse(res.body)
      } catch {
        json = undefined
      }
      return { res, json }
    },
  }
}

export const organizePaths = Object.fromEntries(['estimate', 'run/start', 'run/status', 'run/result', 'run/draft', 'apply', 'cancel'].map(
  (name) => [name.split('/').at(-1), `/dsh-session-grove/organize/${name}`],
))

export const postOrganize = (mounted, path, body, res) => mounted.call(path, makeRequest({
  method: 'POST', url: path, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ protocol: 'background-v2', ...body }),
}), res)

export const getOrganizeRun = (mounted, path, query, res) => {
  const params = path === organizePaths.status || path === organizePaths.result ? { protocol: 'background-v2', ...query } : query
  return mounted.call(path, makeRequest({ url: `${path}?${new URLSearchParams(params)}` }), res)
}

export const estimateOrganizeRun = (mounted, overrides = {}) => postOrganize(mounted, organizePaths.estimate, {
  protocol: 'background-v2', profileId: 'default', runId: randomUUID(), mode: 'quick',
  modelSelection: { provider: 'prov', model: 'model' }, ...overrides,
})

export const waitOrganizeRun = async (mounted, query, now = () => performance.now(), timeoutMs = 5000) => {
  const timeout = now() + timeoutMs
  do {
    const status = await getOrganizeRun(mounted, organizePaths.status, query)
    if (status.res.statusCode !== 200 || !['queued', 'running', 'cancelling'].includes(status.json.run?.state)) return status
    await delay(5)
  } while (now() < timeout)
  throw new Error(`organize run did not settle: ${query.runId}`)
}

/** Actual estimate → admission → observation → result. No direct service or model shortcut. */
export const runOrganize = async (mounted, input = {}, { timeoutMs } = {}) => {
  const { allowOverLimit = false, confirmDeep = input.mode === 'deep', runId = randomUUID(), profileId = 'default', ...body } = input
  const estimate = await estimateOrganizeRun(mounted, { ...body, profileId, runId })
  if (estimate.res.statusCode !== 200) return estimate
  if (!estimate.json.admission?.token) throw new Error('background estimate did not return admission')
  const query = { profileId, runId }
  const startInput = { ...query, ticket: estimate.json.admission.token, confirmDeep, allowOverLimit }
  const ack = await postOrganize(mounted, organizePaths.start, startInput)
  if (ack.res.statusCode !== 202) return ack
  const status = await waitOrganizeRun(mounted, query, undefined, timeoutMs)
  if (!['ready', 'preview-unsaved'].includes(status.json?.run?.state)) return { ...status, startInput }
  return { ...await getOrganizeRun(mounted, organizePaths.result, query), startInput }
}

export const organizePreviewIdentity = ({ planId, run }) => ({
  profileId: run.profileId, hostEpoch: run.hostEpoch, runId: run.runId, planId,
})

export const releaseOrganizePreview = (preview) => ({
  ...organizePreviewIdentity(preview), action: 'release', expectedState: preview.run.state,
  draftRevision: preview.draftRevision, applyRevision: preview.applyRevision,
})
