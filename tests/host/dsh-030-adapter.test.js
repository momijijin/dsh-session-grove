import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { apply } from '../../src/index.js'
import {
  HOST_ORGANIZE_REQUIRED,
  HOST_ORGANIZE_REQUIRED_0_3,
  serviceOf,
} from '../../src/adapters/dsh-capabilities.js'
import { DSH_0_2_ADAPTER } from '../../src/adapters/dsh-0.2.js'
import { DSH_0_3_ADAPTER } from '../../src/adapters/dsh-0.3.js'
import {
  readColdPredecessorTitle,
  readColdProjection,
  readColdStat,
  readLiveProjection,
  readLiveState,
} from '../../src/adapters/dsh-selector.js'
import { createChangeHub } from '../../src/host/change-hub.js'
import {
  COMMIT_PATH,
  CONTROL_APPLY_PATH,
  CONTROL_CATALOG_PATH,
  CONTROL_DOCTOR_PATH,
  CONTROL_PLAN_PATH,
  CONTROL_RESOLVE_PATH,
  CONTROL_SESSION_ARCHIVE_PATH,
  CONTROL_SESSION_INSPECT_PATH,
  CONTROL_SESSION_RENAME_PATH,
  CONTROL_STATE_PATH,
  EVENTS_PATH,
  LOAD_PATH,
} from '../../src/host/constants.js'
import { createOrganizeEnumerator, probeOrganize } from '../../src/host/organize-enumerator.js'
import { preferredOrganizeModel } from '../../src/host/organize-models.js'
import { registerRoutes } from '../../src/host/routes.js'
import {
  createTestProfileManager,
  makeContext,
  makeRequest,
  makeResponse,
  makeTempProfileHome,
  makeTempStore,
  waitForOrganizeLogIdle,
} from './helpers.js'

const repoRoot = fileURLToPath(new URL('../..', import.meta.url))

const make030WebServer = (routes) => ({
  port: 4400,
  authorize() {
    return Promise.resolve({ allowed: true })
  },
  register(route) {
    routes.push(route)
    return () => {
      const index = routes.indexOf(route)
      if (index !== -1) routes.splice(index, 1)
    }
  },
})

const make030LlmServices = () => ({
  llm: {
    prepareCall() {},
    stream() {},
    listProviders: () => [{ id: 'prov', name: 'Provider' }],
    listModels: () => [{ id: 'model', name: 'Model' }],
    resolveModelInfo: async () => ({ context: { contextWindow: 65536 }, defaultMaxTokens: 8192 }),
  },
  agentDefaultModel: {
    currentSelection: () => ({ provider: 'prov', model: 'model' }),
  },
})

test('src/host modules stay free of direct DSH 0.2/0.3 API probes or mode branches', async () => {
  const hostFiles = [
    'src/host/fence.js',
    'src/host/routes.js',
    'src/host/control-routes.js',
    'src/host/session-routes.js',
    'src/host/organize-enumerator.js',
    'src/host/organize-models.js',
  ]
  const forbidden = [
    /\bconnection\?\.\s*requestRejection\b/,
    /\bconnection\.requestRejection\(/,
    /\bwebServer\?\.\s*authorize\b/,
    /\bwebServer\.authorize\b/,
    /\bcachedSnapshot\b/,
    /\bcachedPredecessorTitle\b/,
    /\bgetProjections\b/,
    /\bgetProjectionsFromCache\b/,
    /\bsessionProjections\?\.\s*snapshot\b/,
    /\bsessionProjections\?\.\s*stateOf\b/,
    /\breadonlyView\s*\(\s*\)\s*\?\.\s*getState\b/,
    /mode\s*===\s*['"]webServerAuthorize['"]/,
  ]
  for (const relPath of hostFiles) {
    const source = await readFile(join(repoRoot, relPath), 'utf8')
    for (const pattern of forbidden) {
      assert.equal(pattern.test(source), false, `${relPath} must not match ${pattern}`)
    }
  }
})

test('DSH 0.3 route registration attaches auth policies even before connection arrives', async (t) => {
  const temp = await makeTempStore()
  t.after(temp.cleanup)
  const routes = []
  const webServer = make030WebServer(routes)
  const services = new Map()
  const changeHub = createChangeHub()
  t.after(() => changeHub.close())
  const { ctx, disposeAll } = makeContext({ webServer })
  ctx.get = (name) => services.get(name)

  const controlToken = 'secret-control-token-030'
  const mounted = registerRoutes(ctx, temp.store, {
    controlToken,
    controlApiEnabled: () => true,
    controlSessionsEnabled: () => true,
    changeHub,
  })
  t.after(async () => {
    await disposeAll()
    await waitForOrganizeLogIdle(mounted)
  })

  const controlPaths = new Set([
    CONTROL_DOCTOR_PATH,
    CONTROL_STATE_PATH,
    CONTROL_CATALOG_PATH,
    CONTROL_RESOLVE_PATH,
    CONTROL_PLAN_PATH,
    CONTROL_APPLY_PATH,
    CONTROL_SESSION_INSPECT_PATH,
    CONTROL_SESSION_RENAME_PATH,
    CONTROL_SESSION_ARCHIVE_PATH,
  ])

  for (const path of controlPaths) {
    const route = routes.find((candidate) => candidate.path === path)
    assert.ok(route, `expected control route ${path}`)
    assert.equal(typeof route.auth, 'function', `${path} must register dynamic control auth`)
    assert.equal(route.auth({ headers: { authorization: `Bearer ${controlToken}` } }), 'anonymous')
    assert.equal(route.auth({ headers: { authorization: 'Bearer wrong-token' } }), 'required')
    assert.equal(route.auth({}), 'required', 'missing headers must fail safely to required')
    assert.equal(route.auth(null), 'required', 'null request must fail safely to required')
  }

  for (const path of [LOAD_PATH, COMMIT_PATH, EVENTS_PATH]) {
    const route = routes.find((candidate) => candidate.path === path)
    assert.ok(route, `expected browser route ${path}`)
    assert.equal(route.auth, 'required', `${path} must stay browser-only auth: required`)
  }

  // Deferred connection arrives after route registration.
  services.set('connection', {})

  const loadRoute = routes.find((candidate) => candidate.path === LOAD_PATH)
  const ownerPeer = { principal: { kind: 'owner' }, signal: { aborted: false } }

  // Allowed with admitted owner peer.
  const okRes = makeResponse()
  const reusableReq = makeRequest()
  await loadRoute.handler(reusableReq, okRes, ownerPeer)
  assert.equal(okRes.statusCode, 200)
  assert.equal(JSON.parse(okRes.body).ok, true)

  // WeakMap peer entry is cleaned up in finally: reusing req without peer fails closed with 503.
  const noPeerRes = makeResponse()
  await loadRoute.handler(reusableReq, noPeerRes)
  assert.equal(noPeerRes.statusCode, 503)
  assert.equal(JSON.parse(noPeerRes.body).code, 'fence-unavailable')
  assert.match(JSON.parse(noPeerRes.body).message, /webServer\.authorize did not supply an admitted peer/)

  // Aborted peer signal -> 401.
  const abortedRes = makeResponse()
  await loadRoute.handler(makeRequest(), abortedRes, { signal: { aborted: true }, principal: { kind: 'owner' } })
  assert.equal(abortedRes.statusCode, 401)

  // Non-owner principal -> 403.
  const guestRes = makeResponse()
  await loadRoute.handler(makeRequest(), guestRes, { principal: { kind: 'guest' } })
  assert.equal(guestRes.statusCode, 403)

  // Control route passes with valid Bearer token even without admitted browser peer.
  const controlStateRoute = routes.find((candidate) => candidate.path === CONTROL_STATE_PATH)
  const tokenRes = makeResponse()
  await controlStateRoute.handler(
    makeRequest({ url: CONTROL_STATE_PATH, headers: { authorization: `Bearer ${controlToken}` } }),
    tokenRes,
  )
  assert.equal(tokenRes.statusCode, 200)
  assert.equal(JSON.parse(tokenRes.body).ok, true)

  // Control route with wrong token and no peer falls through to 0.3 fence -> 503.
  const badTokenRes = makeResponse()
  await controlStateRoute.handler(
    makeRequest({ url: CONTROL_STATE_PATH, headers: { authorization: 'Bearer bad' } }),
    badTokenRes,
  )
  assert.equal(badTokenRes.statusCode, 503)

  // /events never bypasses the browser fence with a control token.
  const eventsRoute = routes.find((candidate) => candidate.path === EVENTS_PATH)
  const eventsRes = makeResponse()
  await eventsRoute.handler(
    makeRequest({ url: EVENTS_PATH, headers: { authorization: `Bearer ${controlToken}` } }),
    eventsRes,
  )
  assert.equal(eventsRes.statusCode, 503)
})

test('DSH 0.2 webServer registration omits auth property on routes', async (t) => {
  const temp = await makeTempStore()
  t.after(temp.cleanup)
  const { ctx, routes, disposeAll } = makeContext({
    connection: { requestRejection: () => undefined },
  })
  const mounted = registerRoutes(ctx, temp.store)
  t.after(async () => {
    await disposeAll()
    await waitForOrganizeLogIdle(mounted)
  })
  const loadRoute = routes.find((candidate) => candidate.path === LOAD_PATH)
  const doctorRoute = routes.find((candidate) => candidate.path === CONTROL_DOCTOR_PATH)
  assert.equal(Object.hasOwn(loadRoute, 'auth'), false)
  assert.equal(Object.hasOwn(doctorRoute, 'auth'), false)
})

test('DSH 0.3 organize enumerator handles getProjectionsFromCache, live errors, readonlyView and async SQLite/JSONL stat', async (t) => {
  const home = await makeTempProfileHome()
  t.after(home.cleanup)
  const profileManager = createTestProfileManager(home)

  const cacheCalls = []
  const statCalls = []
  let deprecatedStateOfCalls = 0

  const liveGood = {
    seq: 7,
    readonlyView: () => ({
      getState(key) {
        if (key === 'titleInput') return { value: { first: { text: 'Live readonlyView prompt' } }, meta: {} }
        return undefined
      },
    }),
  }
  const liveMetaError = {
    seq: 8,
    readonlyView: () => ({
      getState(key) {
        if (key === 'titleInput') return { value: { first: { text: 'Must ignore errored cell' } }, meta: { error: new Error('stale') } }
        return undefined
      },
    }),
  }
  const liveNoReadonlyView = { seq: 9 }
  const liveBrokenProjection = { seq: 10 }

  const liveMap = new Map([
    ['s-live-good', liveGood],
    ['s-live-meta-err', liveMetaError],
    ['s-live-no-rv', liveNoReadonlyView],
    ['s-live-err', liveBrokenProjection],
  ])

  const services = {
    ...make030LlmServices(),
    sessionQuery: {
      listSessions: async () => [
        { header: { id: 's-live-good', origin: 'user', createdAt: 1000 }, live: true },
        { header: { id: 's-live-meta-err', origin: 'user', createdAt: 1001 }, live: true },
        { header: { id: 's-live-no-rv', origin: 'user', createdAt: 1002 }, live: true },
        { header: { id: 's-live-err', origin: 'user', createdAt: 1003 }, live: true },
        { header: { id: 's-cold-sqlite', origin: 'user', createdAt: 1004 }, live: false },
        { header: { id: 's-cold-jsonl', origin: 'user', createdAt: 1005 }, live: false },
        { header: { id: 's-cold-stat-fail', origin: 'user', createdAt: 1006 }, live: false },
      ],
    },
    sessions: { get: (id) => liveMap.get(id) ?? null },
    sessionTitle: { get: () => null },
    sessionProjections: {
      getProjections(session, keys) {
        assert.equal(keys.length, 4)
        if (session === liveBrokenProjection) {
          return { error: new Error('projection unit stopped'), values: {} }
        }
        return {
          values: {
            title: session === liveGood ? 'Live Good' : session === liveMetaError ? 'Live Meta Err' : 'Live No RV',
            turnOutline: { turns: [{ prompt: 'Outline fallback prompt' }] },
            sessionStats: { turns: 2, steps: 3 },
            sessionListMetadata: { blank: false, lastPromptAt: 2000 },
          },
        }
      },
      stateOf(session, key) {
        deprecatedStateOfCalls += 1
        if (session === liveNoReadonlyView && key === 'titleInput') {
          return { first: { text: 'Must never consult 0.2 stateOf on 0.3 host' } }
        }
        return undefined
      },
      getProjectionsFromCache(header, keys, options) {
        cacheCalls.push({ id: header.id, keys: [...keys], options })
        if (options?.acceptLowerFormatVersion === true) {
          return header.id === 's-cold-sqlite' ? { values: { title: 'Predecessor SQLite Title' } } : undefined
        }
        return {
          values: {
            title: header.id === 's-cold-sqlite' ? undefined : `Cold ${header.id}`,
            turnOutline: { turns: [{ prompt: `Prompt for ${header.id}` }] },
            sessionStats: { turns: 1, steps: 1 },
            sessionListMetadata: { blank: false, lastPromptAt: 3000 },
          },
        }
      },
    },
    sessionPersistence: {
      async stat(id, options) {
        statCalls.push({ id, hasSignal: options?.signal instanceof AbortSignal })
        if (id === 's-cold-sqlite') return { header: { id }, formatStatus: 'ok', eventCount: 12, revision: 'seg-a:12' }
        if (id === 's-cold-jsonl') return { revision: 4, sizeBytes: 2048 }
        throw new Error('disk busy')
      },
    },
    agents: { get: () => ({ status: 'idle' }) },
    workspaceRegistry: { archivedSessionIds: [] },
  }

  const getService = (name) => services[name] ?? null

  const probe = await probeOrganize(getService)
  assert.equal(probe.available, true)
  assert.equal(probe.reason, null)

  // Missing cache / missing projections fail closed with historical reasons.
  const noCache = await probeOrganize((name) => (name === 'sessionProjections' ? { getProjections() {} } : services[name] ?? null))
  assert.equal(noCache.available, false)
  assert.equal(noCache.reason, 'no-cache')

  const noProjections = await probeOrganize((name) =>
    name === 'sessionProjections' ? { getProjectionsFromCache() {} } : services[name] ?? null,
  )
  assert.equal(noProjections.available, false)
  assert.equal(noProjections.reason, 'no-projections')

  const controller = new AbortController()
  const enumerator = createOrganizeEnumerator({ profileManager, getService })
  const result = await enumerator.enumerate({ mode: 'deep', signal: controller.signal })

  assert.equal(result.available, true)
  assert.equal(result.counts.eligibleTotal, 7)
  assert.equal(result.counts.candidates, 5)
  assert.equal(result.counts.unverified, 2)

  const byId = new Map(result.candidates.map((row) => [row.id, row]))
  assert.equal(byId.has('s-live-err'), false, 'live { error } snapshot must classify as unverified')
  assert.equal(byId.has('s-cold-stat-fail'), false, 'failed cold stat must classify as unverified')
  assert.equal(result.all.has('s-live-err'), true)
  assert.equal(result.all.has('s-cold-stat-fail'), true)
  assert.equal(readLiveProjection(getService, liveBrokenProjection, ['title']), undefined)
  assert.equal(byId.get('s-live-good')?.firstText, 'Live readonlyView prompt')
  assert.equal(byId.get('s-live-meta-err')?.firstText, 'Outline fallback prompt')
  // Pure DSH 0.3 adapter never falls back to 0.2 stateOf; missing readonlyView degrades to turnOutline.
  assert.equal(byId.get('s-live-no-rv')?.firstText, 'Outline fallback prompt')
  assert.equal(deprecatedStateOfCalls, 0)

  // SQLite cold stat (no sizeBytes) produces stable `fs:<revision>|` fingerprint and predecessor title.
  assert.equal(byId.get('s-cold-sqlite')?.title, 'Predecessor SQLite Title')
  assert.equal(byId.get('s-cold-sqlite')?.fingerprint, 'fs:seg-a:12|')
  assert.equal(byId.get('s-cold-jsonl')?.fingerprint, 'fs:4|2048')

  assert.equal(
    cacheCalls.some(
      (call) =>
        call.id === 's-cold-sqlite' &&
        call.keys.length === 1 &&
        call.keys[0] === 'title' &&
        call.options?.acceptLowerFormatVersion === true,
    ),
    true,
  )
  assert.deepEqual(
    statCalls.map((call) => call.hasSignal),
    [true, true, true],
  )
})

test('DSH 0.3 async readColdStat rethrows AbortError when signal is aborted', async (t) => {
  const home = await makeTempProfileHome()
  t.after(home.cleanup)
  const profileManager = createTestProfileManager(home)

  const controller = new AbortController()
  const services = {
    ...make030LlmServices(),
    sessionQuery: {
      listSessions: async () => [{ header: { id: 's-abort', origin: 'user', createdAt: 1000 }, live: false }],
    },
    sessions: { get: () => null },
    sessionProjections: {
      getProjections: () => ({ values: {} }),
      getProjectionsFromCache: () => ({
        values: {
          title: 'Abort Me',
          turnOutline: { turns: [{ prompt: 'hi' }] },
          sessionStats: { turns: 1, steps: 1 },
          sessionListMetadata: { blank: false },
        },
      }),
    },
    sessionPersistence: {
      async stat(_id, { signal }) {
        controller.abort()
        throw signal.reason
      },
    },
    agents: { get: () => ({ status: 'idle' }) },
    workspaceRegistry: { archivedSessionIds: [] },
  }

  const enumerator = createOrganizeEnumerator({ profileManager, getService: (name) => services[name] ?? null })
  await assert.rejects(
    () => enumerator.enumerate({ mode: 'deep', signal: controller.signal }),
    (error) => error?.name === 'AbortError',
  )
})

test('preferredOrganizeModel reads DSH 0.3 readonlyView modelSelection without deprecated stateOf', () => {
  const catalog = {
    default: { provider: 'prov', model: 'default-model', reasoningEffort: 'low' },
    groups: [
      {
        id: 'prov',
        name: 'Provider',
        models: [
          {
            id: 'default-model',
            name: 'Default',
            reasoning: { efforts: [{ id: 'low', name: 'Low' }], defaultEffort: 'low' },
          },
          {
            id: 'flash',
            name: 'Flash',
            reasoning: {
              efforts: [{ id: 'low', name: 'Low' }, { id: 'max', name: 'Max' }],
              defaultEffort: 'low',
            },
          },
        ],
      },
    ],
  }

  let stateOfCalled = false
  const liveWithReadonlyView = {
    readonlyView: () => ({
      getState(key) {
        assert.equal(key, 'modelSelection')
        return {
          value: { next: { provider: 'prov', model: 'flash', reasoningEffort: 'max' } },
          meta: {},
        }
      },
    }),
  }
  const getService030 = (name) => {
    if (name === 'sessions') return { get: () => liveWithReadonlyView }
    if (name === 'sessionProjections') {
      return {
        getProjectionsFromCache() {},
        stateOf() {
          stateOfCalled = true
          return { next: { provider: 'prov', model: 'default-model' } }
        },
      }
    }
    return null
  }
  assert.deepEqual(preferredOrganizeModel(getService030, catalog, 's-1'), {
    provider: 'prov',
    model: 'flash',
    reasoningEffort: 'max',
  })
  assert.equal(stateOfCalled, false)

  // meta.error degrades to catalog default without consulting deprecated stateOf.
  const liveWithMetaError = {
    readonlyView: () => ({
      getState: () => ({ value: { next: { provider: 'prov', model: 'flash' } }, meta: { error: 'stopped' } }),
    }),
  }
  assert.deepEqual(
    preferredOrganizeModel(
      (name) => (name === 'sessions' ? { get: () => liveWithMetaError } : getService030(name)),
      catalog,
      's-1',
    ),
    { provider: 'prov', model: 'default-model', reasoningEffort: 'low' },
  )
  assert.equal(stateOfCalled, false)

  // Pure DSH 0.3 host never falls back to 0.2 stateOf when readonlyView is absent; degrades to catalog default.
  let pure03StateOfCalled = false
  const pure03NoReadonly = (name) => {
    if (name === 'sessions') return { get: () => ({}) }
    if (name === 'sessionProjections') {
      return {
        getProjectionsFromCache() {},
        stateOf() {
          pure03StateOfCalled = true
          return { next: { provider: 'prov', model: 'flash', reasoningEffort: 'max' } }
        },
      }
    }
    return null
  }
  assert.deepEqual(preferredOrganizeModel(pure03NoReadonly, catalog, 's-1'), {
    provider: 'prov',
    model: 'default-model',
    reasoningEffort: 'low',
  })
  assert.equal(pure03StateOfCalled, false)

  // Pure DSH 0.2 host reads live modelSelection through sessionProjections.stateOf.
  const pure02Service = (name) => {
    if (name === 'sessions') return { get: () => ({}) }
    if (name === 'sessionProjectionCache') {
      return { cachedSnapshot() {}, cachedPredecessorTitle() {} }
    }
    if (name === 'sessionProjections') {
      return {
        snapshot() {},
        stateOf: () => ({ next: { provider: 'prov', model: 'flash', reasoningEffort: 'max' } }),
      }
    }
    return null
  }
  assert.deepEqual(preferredOrganizeModel(pure02Service, catalog, 's-1'), {
    provider: 'prov',
    model: 'flash',
    reasoningEffort: 'max',
  })
})

test('doctorReport selects DSH 0.3 organize requirements when declared and portable requirements when undeclared', async (t) => {
  const temp = await makeTempStore()
  t.after(temp.cleanup)

  const make030DoctorHost = (declaredVersion) => {
    let registered = null
    const tools = {
      register(tool) {
        registered = tool
        return () => {
          registered = null
        }
      },
    }
    const routes = []
    const services = {
      tools,
      sessions: { get() {}, list() {} },
      workspaceRegistry: { archivedSessionIds: [] },
      sessionQuery: { listSessions() {} },
      sessionProjections: { getProjections() {}, getProjectionsFromCache() {} },
      agents: { get() {} },
      llm: { prepareCall() {}, stream() {} },
      ...(declaredVersion === null ? {} : { dshVersion: declaredVersion }),
    }
    const { ctx, disposeAll } = makeContext({
      connection: {},
      webServer: make030WebServer(routes),
      services,
    })
    apply(ctx, { filePath: temp.filePath, storageDir: temp.storages })
    return { registered, disposeAll }
  }

  const withDeclared = make030DoctorHost('0.3.0-rc.1')
  t.after(() => withDeclared.disposeAll())
  const declaredReport = await withDeclared.registered.execute({ action: 'doctor' })
  assert.equal(declaredReport.plugin.adapter, 'dsh-0.3')
  assert.deepEqual(declaredReport.host.organize.required, [...HOST_ORGANIZE_REQUIRED_0_3])
  assert.equal(declaredReport.host.organize.compatibility.supported, true)

  const withoutDeclared = make030DoctorHost(null)
  t.after(() => withoutDeclared.disposeAll())
  const undeclaredReport = await withoutDeclared.registered.execute({ action: 'doctor' })
  assert.equal(undeclaredReport.plugin.adapter, null)
  assert.deepEqual(undeclaredReport.host.organize.required, [...HOST_ORGANIZE_REQUIRED])
  assert.equal(undeclaredReport.host.organize.compatibility.supported, true)
})

test('adapter host ports swallow non-abort errors and cover fallback branches safely', async () => {
  assert.equal(serviceOf(() => { throw new Error('boom') }, 'x'), undefined)
  assert.equal(DSH_0_2_ADAPTER.host.matchesRouteAuth(), false)
  assert.deepEqual(DSH_0_2_ADAPTER.host.routeAuth(), {})
  assert.equal(DSH_0_2_ADAPTER.host.probeProjection(() => null), 'no-cache')
  assert.equal(DSH_0_3_ADAPTER.host.probeProjection(() => null), 'no-cache')

  // Throwing 0.2 projection / state / predecessor / stat.
  const throwing02 = (name) => {
    if (name === 'sessionProjectionCache') {
      return {
        cachedSnapshot() { throw new Error('cache fail') },
        cachedPredecessorTitle() { throw new Error('pred fail') },
      }
    }
    if (name === 'sessionProjections') {
      return {
        snapshot() { throw new Error('snap fail') },
        stateOf() { throw new Error('state fail') },
      }
    }
    if (name === 'sessionPersistence') {
      return { stat() { throw new Error('stat fail') } }
    }
    return null
  }
  assert.equal(readLiveProjection(throwing02, {}, ['title']), undefined)
  assert.equal(readLiveState(throwing02, {}, 'titleInput'), undefined)
  assert.equal(readColdProjection(throwing02, {}, ['title']), undefined)
  assert.equal(readColdPredecessorTitle(throwing02, {}), null)
  assert.equal(await readColdStat(throwing02, 's-1'), undefined)

  // 0.2 readColdStat rethrows on aborted signal and returns undefined when stat is absent.
  const aborted02 = new AbortController()
  aborted02.abort()
  await assert.rejects(() => readColdStat(throwing02, 's-1', aborted02.signal), /stat fail/)
  assert.equal(await DSH_0_2_ADAPTER.host.readColdStat(() => null, 's-1'), undefined)
  assert.equal(await DSH_0_3_ADAPTER.host.readColdStat(() => null, 's-1'), undefined)

  // Pure 0.3 host never falls back to 0.2 snapshot/stateOf and handles throws safely.
  const pure03WithoutGetProjections = (name) =>
    name === 'sessionProjections'
      ? {
          getProjectionsFromCache() { throw new Error('cache fail') },
          snapshot: (_s, keys) => ({ values: { keys } }),
          stateOf() { throw new Error('state fail') },
        }
      : null
  assert.equal(DSH_0_3_ADAPTER.host.probeProjection(pure03WithoutGetProjections), 'no-projections')
  assert.equal(readLiveProjection(pure03WithoutGetProjections, {}, ['title']), undefined)
  assert.equal(readColdProjection(pure03WithoutGetProjections, {}, ['title']), undefined)
  assert.equal(readColdPredecessorTitle(pure03WithoutGetProjections, {}), null)
  assert.equal(
    readLiveState(pure03WithoutGetProjections, { readonlyView() { throw new Error('rv fail') } }, 'titleInput'),
    undefined,
  )

  // Pure 0.2 host serves snapshot/stateOf cleanly through DSH_0_2_ADAPTER.
  const pure02Projections = (name) => {
    if (name === 'sessionProjectionCache') {
      return {
        cachedSnapshot: (_h, keys) => ({ values: { keys } }),
        cachedPredecessorTitle: () => ({ values: { title: 'Legacy Title' } }),
      }
    }
    if (name === 'sessionProjections') {
      return {
        snapshot: (_s, keys) => ({ values: { keys } }),
        stateOf: (_s, key) => ({ key }),
      }
    }
    return null
  }
  assert.equal(DSH_0_2_ADAPTER.host.probeProjection(pure02Projections), null)
  assert.deepEqual(readLiveProjection(pure02Projections, {}, ['title']), { values: { keys: ['title'] } })
  assert.deepEqual(readLiveState(pure02Projections, {}, 'titleInput'), { key: 'titleInput' })
  assert.deepEqual(readColdProjection(pure02Projections, {}, ['title']), { values: { keys: ['title'] } })
  assert.equal(readColdPredecessorTitle(pure02Projections, {}), 'Legacy Title')

  const throwingLive03 = (name) =>
    name === 'sessionProjections'
      ? {
          getProjections() { throw new Error('boom') },
        }
      : null
  assert.equal(readLiveProjection(throwingLive03, {}, ['title']), undefined)

  const nullishLive03 = (name) =>
    name === 'sessionProjections'
      ? {
          getProjections: () => null,
        }
      : null
  assert.equal(readLiveProjection(nullishLive03, {}, ['title']), undefined)

  // readColdStat without projection service selects 0.3 when webServer.authorize exists.
  let seenSignal = false
  const authOnlyStat = (name) => {
    if (name === 'webServer') return { authorize() {} }
    if (name === 'sessionPersistence') {
      return {
        stat: async (_id, opts) => {
          seenSignal = opts?.signal instanceof AbortSignal
          return { revision: 'r1' }
        },
      }
    }
    return null
  }
  assert.deepEqual(await readColdStat(authOnlyStat, 's-1', new AbortController().signal), { revision: 'r1' })
  assert.equal(seenSignal, true)
})
