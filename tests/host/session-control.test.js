import test from 'node:test'
import assert from 'node:assert/strict'
import { tmpdir } from 'node:os'
import {
  CONTROL_SESSION_ARCHIVE_PATH,
  CONTROL_SESSION_INSPECT_PATH,
  CONTROL_SESSION_RENAME_PATH,
} from '../../src/host/constants.js'
import { inspectSession, renameSession, setSessionArchived } from '../../src/host/session-control.js'
import { makeRequest, mountRoutes } from './helpers.js'

const connection = () => ({
  requestRejection(request) {
    const host = request.headers.host
    if (!/^(?:127\.0\.0\.1|localhost)(?::\d+)?$/.test(host ?? '')) return 403
    return request.headers.cookie === 'token=ok' ? undefined : 401
  },
})
const headers = { cookie: 'token=ok', 'content-type': 'application/json' }
const post = (body) => makeRequest({ method: 'POST', headers, body: JSON.stringify(body) })

const sessionServices = () => {
  const session = { id: 's-1', title: 'old title' }
  const calls = { rename: [], archive: [], unarchive: [] }
  const registry = {
    archivedSessionIds: [],
    async archiveSession(sessionId, options) {
      if (sessionId !== 's-1') throw new Error('unknown session')
      calls.archive.push([sessionId, options])
      registry.archivedSessionIds = [sessionId]
      registry.lastArchiveOptions = options
    },
    async unarchiveSession(sessionId) {
      calls.unarchive.push(sessionId)
      registry.archivedSessionIds = registry.archivedSessionIds.filter((id) => id !== sessionId)
    },
  }
  return {
    session,
    registry,
    calls,
    services: {
      sessions: { get: (id) => (id === 's-1' ? session : undefined) },
      sessionTitle: {
        get: (value) => ({ title: value.title }),
        rename: (value, title) => {
          calls.rename.push([value.id, title])
          value.title = title
          return { title }
        },
      },
      workspaceRegistry: registry,
    },
  }
}

test('session control routes stay behind the session mutation switch', async (t) => {
  const services = sessionServices()
  const off = await mountRoutes({ connection: connection(), controlApiEnabled: true, services: services.services })
  t.after(() => off.cleanup())
  assert.equal(off.routes.some((route) => route.path === CONTROL_SESSION_INSPECT_PATH), true)
  const hidden = await off.call(CONTROL_SESSION_INSPECT_PATH, post({ sessionId: 's-1' }))
  assert.equal(hidden.res.statusCode, 404)
  assert.equal(hidden.json.code, 'session-controls-disabled')

  const on = await mountRoutes({
    connection: connection(),
    controlApiEnabled: true,
    controlSessionsEnabled: true,
    services: services.services,
  })
  t.after(() => on.cleanup())
  assert.deepEqual(
    on.mounted.routes.filter((path) => path.startsWith('/dsh-session-grove/control/session/')),
    [CONTROL_SESSION_INSPECT_PATH, CONTROL_SESSION_RENAME_PATH, CONTROL_SESSION_ARCHIVE_PATH],
  )
})

test('session inspect, rename and archive use explicit preconditions', async (t) => {
  const state = sessionServices()
  const mounted = await mountRoutes({
    connection: connection(),
    controlApiEnabled: true,
    controlSessionsEnabled: true,
    services: state.services,
  })
  t.after(() => mounted.cleanup())

  const inspected = await mounted.call(CONTROL_SESSION_INSPECT_PATH, post({ sessionId: 's-1' }))
  assert.equal(inspected.res.statusCode, 200)
  assert.equal(inspected.json.title, 'old title')
  assert.equal(inspected.json.archived, false)

  const renamed = await mounted.call(
    CONTROL_SESSION_RENAME_PATH,
    post({ sessionId: 's-1', title: 'new title', expectedTitle: 'old title' }),
  )
  assert.equal(renamed.res.statusCode, 200)
  assert.equal(renamed.json.title, 'new title')
  assert.equal(state.session.title, 'new title')

  const stale = await mounted.call(
    CONTROL_SESSION_RENAME_PATH,
    post({ sessionId: 's-1', title: 'third title', expectedTitle: 'old title' }),
  )
  assert.equal(stale.res.statusCode, 409)
  assert.equal(stale.json.code, 'title-changed')

  const archived = await mounted.call(
    CONTROL_SESSION_ARCHIVE_PATH,
    post({ sessionId: 's-1', archived: true, expectedArchived: false }),
  )
  assert.equal(archived.res.statusCode, 200)
  assert.deepEqual(state.registry.archivedSessionIds, ['s-1'])

  const idempotent = await mounted.call(
    CONTROL_SESSION_ARCHIVE_PATH,
    post({ sessionId: 's-1', archived: true }),
  )
  assert.equal(idempotent.res.statusCode, 200)
  assert.equal(idempotent.json.archived, true)

  const restored = await mounted.call(
    CONTROL_SESSION_ARCHIVE_PATH,
    post({ sessionId: 's-1', archived: false, expectedArchived: true }),
  )
  assert.equal(restored.res.statusCode, 200)
  assert.deepEqual(state.registry.archivedSessionIds, [])
})

test('session control rejects extra or mistyped fields', async (t) => {
  const state = sessionServices()
  const mounted = await mountRoutes({
    connection: connection(),
    controlApiEnabled: true,
    controlSessionsEnabled: true,
    services: state.services,
  })
  t.after(() => mounted.cleanup())

  for (const [path, body] of [
    [CONTROL_SESSION_INSPECT_PATH, {}],
    [CONTROL_SESSION_INSPECT_PATH, { sessionId: '' }],
    [CONTROL_SESSION_INSPECT_PATH, { sessionId: 42 }],
    [CONTROL_SESSION_INSPECT_PATH, { sessionId: 's-1', extra: true }],
    [CONTROL_SESSION_RENAME_PATH, { sessionId: 's-1', title: 42 }],
    [CONTROL_SESSION_RENAME_PATH, { title: 'no id' }],
    [CONTROL_SESSION_ARCHIVE_PATH, { sessionId: 's-1', archived: 'yes' }],
    [CONTROL_SESSION_ARCHIVE_PATH, { archived: true }],
    [CONTROL_SESSION_ARCHIVE_PATH, { sessionId: 's-1', archived: true, stopActivity: 'yes' }],
  ]) {
    const response = await mounted.call(path, post(body))
    assert.equal(response.res.statusCode, 422)
    if (!('sessionId' in body) || typeof body.sessionId !== 'string' || body.sessionId.length === 0) {
      assert.equal(response.json.code, 'invalid-session-id')
    }
  }
  assert.equal(state.session.title, 'old title')
  assert.deepEqual(state.registry.archivedSessionIds, [])
})

test('rename and archive stay behind the session mutation switch before token and body checks', async (t) => {
  const state = sessionServices()
  const controlToken = 'session-control-token'
  const authorized = { ...headers, authorization: `Bearer ${controlToken}` }
  const renameBody = { sessionId: 's-1', title: 'new title' }
  const archiveBody = { sessionId: 's-1', archived: true }
  const cases = [
    [CONTROL_SESSION_RENAME_PATH, renameBody],
    [CONTROL_SESSION_ARCHIVE_PATH, archiveBody],
  ]
  const off = await mountRoutes({
    connection: connection(),
    controlApiEnabled: true,
    controlSessionsEnabled: false,
    controlToken,
    services: state.services,
  })
  t.after(() => off.cleanup())

  // Valid token + fence still hits the switch gate, which hides the route.
  for (const [path, body] of cases) {
    const disabled = await off.call(
      path,
      makeRequest({ method: 'POST', headers: authorized, body: JSON.stringify(body) }),
    )
    assert.equal(disabled.res.statusCode, 404)
    assert.equal(disabled.json.code, 'session-controls-disabled')
  }
  assert.deepEqual(state.calls.rename, [])
  assert.deepEqual(state.calls.archive, [])
  assert.deepEqual(state.calls.unarchive, [])
  assert.equal(state.session.title, 'old title')
  assert.deepEqual(state.registry.archivedSessionIds, [])

  // The switch is checked before the fence: no Bearer (fence would reject) and a
  // wrong Bearer with a valid fence both stay hidden behind 404.
  for (const [path, body] of cases) {
    for (const deniedHeaders of [
      { 'content-type': 'application/json' },
      { ...headers, authorization: 'Bearer wrong-token' },
    ]) {
      const denied = await off.call(
        path,
        makeRequest({ method: 'POST', headers: deniedHeaders, body: JSON.stringify(body) }),
      )
      assert.equal(denied.res.statusCode, 404)
      assert.equal(denied.json.code, 'session-controls-disabled')
    }
  }

  // The switch is checked before the body: malformed JSON and content-type stay 404.
  for (const [path] of cases) {
    const malformed = await off.call(
      path,
      makeRequest({ method: 'POST', headers: authorized, body: '{not json' }),
    )
    assert.equal(malformed.res.statusCode, 404)
    assert.equal(malformed.json.code, 'session-controls-disabled')
    const wrongType = await off.call(
      path,
      makeRequest({ method: 'POST', headers: { ...authorized, 'content-type': 'text/plain' }, body: 'plain text' }),
    )
    assert.equal(wrongType.res.statusCode, 404)
    assert.equal(wrongType.json.code, 'session-controls-disabled')
  }

  // With the switch on, the same token/fence reaches the success paths unchanged.
  const on = await mountRoutes({
    connection: connection(),
    controlApiEnabled: true,
    controlSessionsEnabled: true,
    controlToken,
    services: state.services,
  })
  t.after(() => on.cleanup())
  const renamed = await on.call(
    CONTROL_SESSION_RENAME_PATH,
    makeRequest({ method: 'POST', headers: authorized, body: JSON.stringify(renameBody) }),
  )
  assert.equal(renamed.res.statusCode, 200)
  assert.equal(renamed.json.title, 'new title')
  assert.deepEqual(state.calls.rename, [['s-1', 'new title']])
  const archived = await on.call(
    CONTROL_SESSION_ARCHIVE_PATH,
    makeRequest({ method: 'POST', headers: authorized, body: JSON.stringify(archiveBody) }),
  )
  assert.equal(archived.res.statusCode, 200)
  assert.deepEqual(state.calls.archive, [['s-1', {}]])
  assert.deepEqual(state.registry.archivedSessionIds, ['s-1'])
})

test('session actions are host-scoped and reject a profileId field', async (t) => {
  const state = sessionServices()
  const store = {
    async load() {
      throw new Error('session actions must not read a profile document')
    },
    async commit() {
      throw new Error('session actions must not write a profile document')
    },
  }
  const profileManager = {
    storageDir: tmpdir(),
    defaultFilePath: null,
    storeFor: () => store,
    loadRegistry: async () => {
      throw new Error('session actions must not read the profile registry')
    },
    peekFor: () => {
      throw new Error('session actions must not peek a profile')
    },
    entryFor: () => {
      throw new Error('session actions must not resolve a profile entry')
    },
  }
  const mounted = await mountRoutes({
    profileManager,
    connection: connection(),
    controlApiEnabled: true,
    controlSessionsEnabled: true,
    services: state.services,
  })
  t.after(() => mounted.cleanup())

  const inspected = await mounted.call(CONTROL_SESSION_INSPECT_PATH, post({ sessionId: 's-1' }))
  assert.equal(inspected.res.statusCode, 200)
  assert.equal(inspected.json.title, 'old title')

  const extra = await mounted.call(CONTROL_SESSION_INSPECT_PATH, post({ sessionId: 's-1', profileId: 'default' }))
  assert.equal(extra.res.statusCode, 422)
  assert.equal(extra.json.code, 'unexpected-field')
  assert.equal(extra.json.field, 'profileId')
})

test('session-control helpers treat undefined, null and throwing services identically via == null guards', async () => {
  const undefinedService = () => undefined
  const nullService = () => null
  const throwingService = () => {
    throw new Error('service lookup failed')
  }

  for (const getService of [undefinedService, nullService, throwingService]) {
    assert.deepEqual(inspectSession(getService, 's-1'), {
      status: 503,
      body: { ok: false, code: 'service-unavailable', message: 'session services are unavailable' },
    })
    assert.deepEqual(
      renameSession(getService, { sessionId: 's-1', title: 'Next' }, { requireServicesFirst: true }),
      {
        status: 503,
        body: { ok: false, code: 'service-unavailable', message: 'session services are unavailable' },
      },
    )
    assert.deepEqual(
      renameSession(getService, { sessionId: 's-1', title: 'Next' }, { requireServicesFirst: false }),
      {
        status: 409,
        body: { ok: false, code: 'session-not-live', message: 'session title can only be changed while live' },
      },
    )
    assert.deepEqual(await setSessionArchived(getService, { sessionId: 's-1', archived: true }), {
      status: 503,
      body: { ok: false, code: 'service-unavailable', message: 'workspace registry is unavailable' },
    })
  }
})

test('session-control inspectSession covers live, archived, not-found and throwing title service', () => {
  const state = sessionServices()
  const getService = (name) => state.services[name]

  assert.deepEqual(inspectSession(getService, 's-1'), {
    status: 200,
    body: { ok: true, sessionId: 's-1', live: true, archived: false, title: 'old title' },
  })

  state.registry.archivedSessionIds = ['s-cold']
  assert.deepEqual(inspectSession(getService, 's-cold'), {
    status: 200,
    body: { ok: true, sessionId: 's-cold', live: false, archived: true, title: null },
  })

  assert.deepEqual(inspectSession(getService, 'missing'), {
    status: 404,
    body: { ok: false, code: 'session-not-found', sessionId: 'missing' },
  })
  assert.deepEqual(inspectSession(getService, 'missing', { includeDefaultMessage: true }), {
    status: 404,
    body: { ok: false, code: 'session-not-found', message: 'session not found', sessionId: 'missing' },
  })

  // Throwing sessionTitle.get degrades cleanly to title: null.
  const brokenTitle = (name) => {
    if (name === 'sessions') return { get: () => ({ id: 's-1' }) }
    if (name === 'sessionTitle') return { get() { throw new Error('broken') } }
    return undefined
  }
  assert.deepEqual(inspectSession(brokenTitle, 's-1'), {
    status: 200,
    body: { ok: true, sessionId: 's-1', live: true, archived: false, title: null },
  })
})

test('session-control renameSession preserves HTTP vs tool ordering, conflicts, no-op and 422 errors', () => {
  // Missing sessionTitle with non-live session:
  // - HTTP (`requireServicesFirst: true`) reports 503 service-unavailable
  // - Tool (`requireServicesFirst: false`) reports 409 session-not-live
  const noTitleNotLive = (name) => (name === 'sessions' ? { get: () => undefined } : undefined)
  assert.equal(
    renameSession(noTitleNotLive, { sessionId: 's-missing', title: 'X' }, { requireServicesFirst: true }).status,
    503,
  )
  assert.equal(
    renameSession(noTitleNotLive, { sessionId: 's-missing', title: 'X' }, { requireServicesFirst: false }).body.code,
    'session-not-live',
  )

  // Live session with missing sessionTitle reports 503 in tool mode too.
  const liveNoTitle = (name) => (name === 'sessions' ? { get: () => ({ id: 's-1' }) } : undefined)
  assert.deepEqual(
    renameSession(liveNoTitle, { sessionId: 's-1', title: 'X' }, { requireServicesFirst: false }),
    {
      status: 503,
      body: { ok: false, code: 'service-unavailable', message: 'session title service is unavailable' },
    },
  )

  const state = sessionServices()
  const getService = (name) => state.services[name]

  // Optimistic title mismatch carries message only when includeDefaultMessage is set.
  assert.deepEqual(
    renameSession(getService, { sessionId: 's-1', title: 'Next', expectedTitle: 'stale' }),
    {
      status: 409,
      body: { ok: false, code: 'title-changed', expectedTitle: 'stale', title: 'old title' },
    },
  )
  assert.deepEqual(
    renameSession(
      getService,
      { sessionId: 's-1', title: 'Next', expectedTitle: 'stale' },
      { includeDefaultMessage: true },
    ),
    {
      status: 409,
      body: {
        ok: false,
        code: 'title-changed',
        message: 'session title changed',
        expectedTitle: 'stale',
        title: 'old title',
      },
    },
  )

  // No-op when title already matches does not invoke rename().
  assert.deepEqual(renameSession(getService, { sessionId: 's-1', title: 'old title' }), {
    status: 200,
    body: { ok: true, sessionId: 's-1', title: 'old title' },
  })
  assert.deepEqual(state.calls.rename, [])

  // Throwing rename returns 422 session-operation-failed.
  const throwingRename = (name) => {
    if (name === 'sessions') return { get: () => ({ id: 's-1' }) }
    if (name === 'sessionTitle') {
      return {
        get: () => ({ title: 'old' }),
        rename() {
          throw new Error('readonly session')
        },
      }
    }
    return null
  }
  assert.deepEqual(renameSession(throwingRename, { sessionId: 's-1', title: 'Next' }), {
    status: 422,
    body: { ok: false, code: 'session-operation-failed', message: 'readonly session' },
  })
})

test('session-control setSessionArchived covers conflicts, stopActivity forwarding and 409 errors', async () => {
  const state = sessionServices()
  const getService = (name) => state.services[name]

  assert.deepEqual(
    await setSessionArchived(getService, { sessionId: 's-1', archived: true, expectedArchived: true }),
    {
      status: 409,
      body: { ok: false, code: 'archive-changed', expectedArchived: true, archived: false },
    },
  )
  assert.deepEqual(
    await setSessionArchived(
      getService,
      { sessionId: 's-1', archived: true, expectedArchived: true },
      { includeDefaultMessage: true },
    ),
    {
      status: 409,
      body: {
        ok: false,
        code: 'archive-changed',
        message: 'archived state changed',
        expectedArchived: true,
        archived: false,
      },
    },
  )

  // Archive forwards stopActivity: true.
  assert.deepEqual(
    await setSessionArchived(getService, { sessionId: 's-1', archived: true, stopActivity: true }),
    { status: 200, body: { ok: true, sessionId: 's-1', archived: true } },
  )
  assert.deepEqual(state.registry.lastArchiveOptions, { stopActivity: true })

  // Failure returns 409 session-operation-failed.
  assert.deepEqual(await setSessionArchived(getService, { sessionId: 's-unknown', archived: true }), {
    status: 409,
    body: { ok: false, code: 'session-operation-failed', message: 'unknown session' },
  })
})
