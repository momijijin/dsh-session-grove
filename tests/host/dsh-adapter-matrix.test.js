import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile, readdir } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import { apply } from '../../src/index.js'
import {
  HOST_DOCTOR_SERVICES,
  detectHostCapabilities,
  readColdStatWith,
} from '../../src/adapters/dsh-capabilities.js'
import { DSH_0_2_ADAPTER } from '../../src/adapters/dsh-0.2.js'
import { DSH_0_3_ADAPTER } from '../../src/adapters/dsh-0.3.js'
import {
  checkHostFence,
  probeHostFence,
  probeProjectionHost,
  readColdPredecessorTitle,
  readColdProjection,
  readColdStat,
  readLiveProjection,
  readLiveState,
  routeAuthFor,
  selectDshAdapter,
} from '../../src/adapters/dsh-selector.js'
import { LOAD_PATH } from '../../src/host/constants.js'
import { registerRoutes } from '../../src/host/routes.js'
import { makeContext, makeRequest, makeResponse, makeTempStore, waitForOrganizeLogIdle } from './helpers.js'

const repoRoot = fileURLToPath(new URL('../..', import.meta.url))

const walkJs = async (dir) => {
  const entries = await readdir(dir, { withFileTypes: true })
  const out = []
  for (const entry of entries) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...(await walkJs(full)))
    else if (entry.name.endsWith('.js')) out.push(full)
  }
  return out
}

const makeWebServerWithAuthorize = (routes = []) => ({
  port: 4400,
  authorize() {
    return Promise.resolve({ allowed: true })
  },
  register(route) {
    routes.push(route)
    return () => {
      const idx = routes.indexOf(route)
      if (idx !== -1) routes.splice(idx, 1)
    }
  },
})

test('dual-generation fence + routeAuth matrix keeps active generation consistent and agrees with capabilities', () => {
  const hasControlToken = (req) => req?.headers?.authorization === 'Bearer ok'
  const ownerPeer = { principal: { kind: 'owner' }, signal: { aborted: false } }

  // 1. Pure DSH 0.2 host
  const host02 = makeContext({ connection: { requestRejection: () => undefined } })
  assert.equal(detectHostCapabilities(host02.ctx).requestFenceAvailable, true)
  assert.equal(probeHostFence(host02.ctx).mode, 'requestRejection')
  assert.deepEqual(routeAuthFor(host02.ctx, { allowControlToken: true, hasControlToken }), {})
  assert.deepEqual(checkHostFence(host02.ctx, makeRequest()), {
    available: true,
    allowed: true,
    via: 'connection.requestRejection',
  })

  // 2. Pure DSH 0.3 host with connection present
  const host03WithConn = makeContext({ connection: {}, webServer: makeWebServerWithAuthorize() })
  assert.equal(detectHostCapabilities(host03WithConn.ctx).requestFenceAvailable, true)
  assert.equal(probeHostFence(host03WithConn.ctx).mode, 'webServerAuthorize')
  assert.deepEqual(routeAuthFor(host03WithConn.ctx), { auth: 'required' })
  assert.deepEqual(checkHostFence(host03WithConn.ctx, makeRequest(), ownerPeer), {
    available: true,
    allowed: true,
    via: 'webServer.authorize',
  })

  // 3. Pure DSH 0.3 host WITHOUT connection (e.g. connection absent or deferred)
  const host03NoConn = makeContext({ webServer: makeWebServerWithAuthorize() })
  assert.equal(detectHostCapabilities(host03NoConn.ctx).requestFenceAvailable, true)
  assert.equal(probeHostFence(host03NoConn.ctx).mode, 'webServerAuthorize')
  const dynamicAuth = routeAuthFor(host03NoConn.ctx, { allowControlToken: true, hasControlToken })
  assert.equal(typeof dynamicAuth.auth, 'function')
  assert.equal(dynamicAuth.auth({ headers: { authorization: 'Bearer ok' } }), 'anonymous')
  assert.equal(dynamicAuth.auth({ headers: { authorization: 'Bearer nope' } }), 'required')
  assert.deepEqual(checkHostFence(host03NoConn.ctx, makeRequest(), ownerPeer), {
    available: true,
    allowed: true,
    via: 'webServer.authorize',
  })

  // 4. Dual-surface host exposing BOTH 0.2 connection.requestRejection and 0.3 webServer.authorize:
  //    MUST stay on 0.2 for both fence AND routeAuth (never mix 0.2 fence with 0.3 routeAuth).
  const hybrid = makeContext({
    connection: { requestRejection: () => undefined },
    webServer: makeWebServerWithAuthorize(),
  })
  assert.equal(detectHostCapabilities(hybrid.ctx).requestFenceAvailable, true)
  assert.equal(probeHostFence(hybrid.ctx).mode, 'requestRejection')
  assert.deepEqual(routeAuthFor(hybrid.ctx), {})
  assert.deepEqual(routeAuthFor(hybrid.ctx, { allowControlToken: true, hasControlToken }), {})
  assert.deepEqual(checkHostFence(hybrid.ctx, makeRequest()), {
    available: true,
    allowed: true,
    via: 'connection.requestRejection',
  })

  // 5. No supported fence host -> fail-closed with neutral wording
  const noFence = makeContext()
  assert.equal(detectHostCapabilities(noFence.ctx).requestFenceAvailable, false)
  assert.equal(probeHostFence(noFence.ctx).mode, 'fail-closed')
  assert.deepEqual(routeAuthFor(noFence.ctx), {})
  assert.deepEqual(checkHostFence(noFence.ctx, makeRequest(), ownerPeer), {
    available: false,
    allowed: false,
    status: 503,
    via: 'fail-closed',
    reason: 'no supported host request fence is available',
  })
})

test('dual-surface route registration never attaches 0.3 auth onto 0.2 requestRejection routes', async (t) => {
  const temp = await makeTempStore()
  t.after(temp.cleanup)
  const routes = []
  const { ctx, disposeAll } = makeContext({
    connection: { requestRejection: () => undefined },
    webServer: makeWebServerWithAuthorize(routes),
  })
  const mounted = registerRoutes(ctx, temp.store)
  t.after(async () => {
    await disposeAll()
    await waitForOrganizeLogIdle(mounted)
  })
  const loadRoute = routes.find((route) => route.path === LOAD_PATH)
  assert.ok(loadRoute)
  assert.equal(Object.hasOwn(loadRoute, 'auth'), false)

  // Serves through 0.2 connection.requestRejection even when no 0.3 peer is passed.
  const res = makeResponse()
  await loadRoute.handler(makeRequest(), res)
  assert.equal(res.statusCode, 200)
})

test('DSH 0.3 peer matrix enforces missing peer, principal kinds and aborted signal', () => {
  const { ctx } = makeContext({ webServer: makeWebServerWithAuthorize() })

  for (const invalidPeer of [undefined, null, 'peer', 42, true]) {
    const verdict = checkHostFence(ctx, makeRequest(), invalidPeer)
    assert.equal(verdict.available, false)
    assert.equal(verdict.allowed, false)
    assert.equal(verdict.status, 503)
    assert.equal(verdict.via, 'fail-closed')
  }

  // Aborted signal takes precedence over owner principal.
  assert.deepEqual(
    checkHostFence(ctx, makeRequest(), { signal: { aborted: true }, principal: { kind: 'owner' } }),
    {
      available: true,
      allowed: false,
      status: 401,
      via: 'webServer.authorize',
      reason: 'admitted peer signal is aborted',
    },
  )

  // Non-owner or null principal -> 403.
  for (const principal of [{ kind: 'guest' }, { kind: 'service' }, {}, null]) {
    const verdict = checkHostFence(ctx, makeRequest(), { principal, signal: { aborted: false } })
    assert.equal(verdict.available, true)
    assert.equal(verdict.allowed, false)
    assert.equal(verdict.status, 403)
    assert.equal(verdict.via, 'webServer.authorize')
  }

  // Undefined principal or owner principal -> allowed.
  for (const peer of [{}, { principal: undefined }, { principal: { kind: 'owner' }, signal: { aborted: false } }]) {
    assert.deepEqual(checkHostFence(ctx, makeRequest(), peer), {
      available: true,
      allowed: true,
      via: 'webServer.authorize',
    })
  }
})

test('0.3 and 0.2 projection adapters stay strictly isolated without cross-generation fallbacks', () => {
  let legacySnapshotCalled = false
  let legacyStateOfCalled = false
  const host03WithLegacyNoise = (name) => {
    if (name === 'sessionProjections') {
      return {
        getProjectionsFromCache: (_h, keys, opts) =>
          opts?.acceptLowerFormatVersion
            ? { values: { title: '0.3 Predecessor' } }
            : { values: { title: `0.3 Cold ${keys.join(',')}` } },
        snapshot() {
          legacySnapshotCalled = true
          return { values: { title: 'Must not use 0.2 snapshot' } }
        },
        stateOf() {
          legacyStateOfCalled = true
          return { first: { text: 'Must not use 0.2 stateOf' } }
        },
      }
    }
    return null
  }
  assert.equal(probeProjectionHost(host03WithLegacyNoise), 'no-projections')
  assert.equal(readLiveProjection(host03WithLegacyNoise, {}, ['title']), undefined)
  assert.equal(readLiveState(host03WithLegacyNoise, {}, 'titleInput'), undefined)
  assert.deepEqual(readColdProjection(host03WithLegacyNoise, {}, ['title']), { values: { title: '0.3 Cold title' } })
  assert.equal(readColdPredecessorTitle(host03WithLegacyNoise, {}), '0.3 Predecessor')
  assert.equal(legacySnapshotCalled, false)
  assert.equal(legacyStateOfCalled, false)

  const host02 = (name) => {
    if (name === 'sessionProjectionCache') {
      return {
        cachedSnapshot: () => ({ values: { title: '0.2 Cold' } }),
        cachedPredecessorTitle: () => ({ values: { title: '0.2 Predecessor' } }),
      }
    }
    if (name === 'sessionProjections') {
      return {
        snapshot: () => ({ values: { title: '0.2 Live' } }),
        stateOf: (_s, key) => ({ cell: key }),
      }
    }
    return null
  }
  assert.equal(probeProjectionHost(host02), null)
  assert.deepEqual(readLiveProjection(host02, {}, ['title']), { values: { title: '0.2 Live' } })
  assert.deepEqual(readLiveState(host02, {}, 'titleInput'), { cell: 'titleInput' })
  assert.deepEqual(readColdProjection(host02, {}, ['title']), { values: { title: '0.2 Cold' } })
  assert.equal(readColdPredecessorTitle(host02, {}), '0.2 Predecessor')
})

test('readColdStat falls back by webServer.authorize when projections are absent and shares abort semantics', async () => {
  const calls = []
  const makeStatService = (withAuthorize) => (name) => {
    if (withAuthorize && name === 'webServer') return { authorize() {} }
    if (name === 'sessionPersistence') {
      return {
        async stat(sessionId, options) {
          calls.push({ sessionId, hasOptions: options !== undefined, hasSignal: options?.signal instanceof AbortSignal })
          return { revision: withAuthorize ? 'r-03' : 'r-02' }
        },
      }
    }
    return null
  }

  const controller = new AbortController()
  assert.deepEqual(await readColdStat(makeStatService(true), 's-03', controller.signal), { revision: 'r-03' })
  assert.deepEqual(await readColdStat(makeStatService(false), 's-02', controller.signal), { revision: 'r-02' })
  assert.deepEqual(calls, [
    { sessionId: 's-03', hasOptions: true, hasSignal: true },
    { sessionId: 's-02', hasOptions: false, hasSignal: false },
  ])

  // Shared helper rethrows on aborted signal and degrades to undefined on non-abort errors.
  const throwingStat = (name) =>
    name === 'sessionPersistence'
      ? {
          async stat() {
            throw new Error('disk io error')
          },
        }
      : null
  assert.equal(await readColdStatWith(throwingStat, 's-1', controller.signal, true), undefined)
  controller.abort()
  await assert.rejects(() => readColdStatWith(throwingStat, 's-1', controller.signal, false), /disk io error/)
  await assert.rejects(() => readColdStatWith(throwingStat, 's-1', controller.signal, true), /disk io error/)
})

test('host and client version guards accept 0.3.0-rc.1 and refuse 0.4.0', async (t) => {
  assert.equal(selectDshAdapter('0.3.0-rc.1'), DSH_0_3_ADAPTER)
  assert.equal(selectDshAdapter('0.2.2-rc.1'), DSH_0_2_ADAPTER)
  assert.equal(selectDshAdapter('0.4.0'), null)

  // Host apply() accepts 0.3.0-rc.1 and refuses 0.4.0 cleanly.
  const temp = await makeTempStore()
  t.after(temp.cleanup)

  const okHost = makeContext({
    webServer: makeWebServerWithAuthorize(),
    services: { dshVersion: '0.3.0-rc.1', sessions: {} },
  })
  let okReady = null
  apply(okHost.ctx, {
    filePath: temp.filePath,
    storageDir: temp.storages,
    onReady: (value) => {
      okReady = value
    },
  })
  t.after(() => okHost.disposeAll())
  assert.equal(okReady?.mounted?.registered, true)

  const badHost = makeContext({
    webServer: makeWebServerWithAuthorize(),
    services: { dshVersion: '0.4.0' },
  })
  let badReady = null
  apply(badHost.ctx, {
    filePath: temp.filePath,
    storageDir: temp.storages,
    onReady: (value) => {
      badReady = value
    },
  })
  assert.equal(badReady, null)
  assert.equal(badHost.routes.length, 0)
  assert.equal(badHost.logs.warn.some((line) => line.includes('unsupported DSH runtime version 0.4.0')), true)

  // Client bundle apply() accepts 0.3.0-rc.1 (registers slots) and refuses 0.4.0 (zero slot registration).
  const bundleSource = await readFile(join(repoRoot, 'lib', 'client.js'), 'utf8')
  const loadBundledClient = (warnings) => {
    let factory = null
    const sandbox = {
      window: {
        __ModuleLoader__: {
          load(entry) {
            factory = entry.factory
          },
        },
      },
      console: {
        warn: (...args) => warnings.push(args.join(' ')),
        log() {},
        error() {},
      },
      setTimeout,
      clearTimeout,
      URL,
      Intl,
      AbortController,
    }
    sandbox.globalThis = sandbox
    vm.runInNewContext(bundleSource, sandbox, { filename: 'lib/client.js' })
    const fakeRequire = (id) => {
      if (id === 'react') {
        return {
          createElement: () => null,
          Fragment: Symbol('Fragment'),
          Component: class {},
          forwardRef: (fn) => fn,
          memo: (fn) => fn,
        }
      }
      if (id === 'react/jsx-runtime') return { jsx: () => null, jsxs: () => null, Fragment: Symbol('Fragment') }
      return {}
    }
    return factory(fakeRequire)
  }

  const makeClientCtx = (dshVersion, disposers = [], effectLabels = []) => ({
    slots: {
      register() {
        return () => {}
      },
      inject() {
        return () => {}
      },
    },
    get(name) {
      if (name === 'dshVersion') return dshVersion
      if (name === 'sessions') return { list: { getSnapshot: () => ({ ids: [], byId: {} }) } }
      return undefined
    },
    effect(fn, label) {
      effectLabels.push(label)
      const disposer = fn()
      if (typeof disposer === 'function') disposers.push(disposer)
      return disposer
    },
  })

  const rejectedWarnings = []
  const rejectedEffects = []
  const rejectedClient = loadBundledClient(rejectedWarnings)
  rejectedClient.apply(makeClientCtx('0.4.0', [], rejectedEffects))
  assert.deepEqual(rejectedEffects, [])
  assert.equal(rejectedWarnings.some((line) => line.includes('unsupported DSH runtime version 0.4.0')), true)

  const acceptedWarnings = []
  const acceptedDisposers = []
  const acceptedEffects = []
  const acceptedClient = loadBundledClient(acceptedWarnings)
  acceptedClient.apply(makeClientCtx('0.3.0-rc.1', acceptedDisposers, acceptedEffects))
  t.after(() => {
    for (const dispose of acceptedDisposers) dispose()
  })
  assert.equal(
    acceptedEffects.includes('dsh-session-grove: lifecycle'),
    true,
    '0.3.0-rc.1 client must mount its lifecycle effect',
  )
  assert.equal(acceptedWarnings.some((line) => line.includes('unsupported DSH runtime version')), false)
})

test('doctorReport reports every service listed in HOST_DOCTOR_SERVICES via serviceOf', async (t) => {
  const temp = await makeTempStore()
  t.after(temp.cleanup)
  let registered = null
  const tools = {
    register(tool) {
      registered = tool
      return () => {
        registered = null
      }
    },
  }
  const { ctx, disposeAll } = makeContext({
    services: { tools, sessions: {}, locale: {} },
  })
  // Attach one service directly on ctx (not in ctx.get) to confirm serviceOf fallback works.
  ctx.configForms = {}
  apply(ctx, { filePath: temp.filePath, storageDir: temp.storages })
  t.after(() => disposeAll())

  const report = await registered.execute({ action: 'doctor' })
  assert.deepEqual(Object.keys(report.services), [...HOST_DOCTOR_SERVICES])
  assert.equal(report.services.tools, true)
  assert.equal(report.services.sessions, true)
  assert.equal(report.services.locale, true)
  assert.equal(report.services.configForms, true)
  assert.equal(report.services.workspaces, false)
})

test('static onion guard: src/host and src/client never probe DSH 0.2/0.3 fence, projection or version APIs directly', async () => {
  const forbidden = [
    /\bconnection\?\.\s*requestRejection\b/,
    /\bconnection\.requestRejection\(/,
    /\bwebServer\?\.\s*authorize\b/,
    /\bwebServer\.authorize\b/,
    /mode\s*===\s*['"]webServerAuthorize['"]/,
    /\bcachedSnapshot\b/,
    /\bcachedPredecessorTitle\b/,
    /\bgetProjections\b/,
    /\bgetProjectionsFromCache\b/,
    /\bsessionProjections\?\.\s*snapshot\b/,
    /\bsessionProjections\?\.\s*stateOf\b/,
    /\breadonlyView\s*\(\s*\)\s*\?\.\s*getState\b/,
    /\b(?:get|serviceOf)\s*\([^)]*['"]dshVersion['"]/,
    /\b(?:get|serviceOf)\s*\([^)]*['"]runtimeVersion['"]/,
  ]

  const files = [
    ...(await walkJs(join(repoRoot, 'src', 'host'))),
    ...(await walkJs(join(repoRoot, 'src', 'client'))),
  ]
  assert.ok(files.length > 50, `expected to scan all host and client modules, got ${files.length}`)

  for (const file of files) {
    const source = await readFile(file, 'utf8')
    const rel = relative(repoRoot, file).replace(/\\/g, '/')
    for (const pattern of forbidden) {
      assert.equal(pattern.test(source), false, `${rel} must route DSH APIs through src/adapters (matched ${pattern})`)
    }
  }
})
