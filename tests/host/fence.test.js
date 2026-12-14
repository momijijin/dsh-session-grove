import test from 'node:test'
import assert from 'node:assert/strict'
import { fenceRequest, probeConnection } from '../../src/host/fence.js'
import { serviceOf } from '../../src/host/service.js'
import { makeContext, makeRequest } from './helpers.js'

test('probeConnection reports requestRejection as the required production fence', () => {
  const requestRejection = () => undefined
  const connection = { requestRejection, fetch: { register: () => () => {} } }
  const { ctx } = makeContext({ connection })
  assert.deepEqual(probeConnection(ctx), {
    connection,
    requestRejection: true,
    webServerAuthorize: false,
    fetchRegister: true,
    mode: 'requestRejection',
  })
})

test('probeConnection is fail-closed when requestRejection is absent (H9)', () => {
  const fetchOnly = makeContext({ connection: { fetch: { register: () => () => {} } } })
  assert.equal(probeConnection(fetchOnly.ctx).mode, 'fail-closed')
  assert.equal(probeConnection(fetchOnly.ctx).fetchRegister, true)

  const absent = makeContext()
  assert.equal(probeConnection(absent.ctx).mode, 'fail-closed')
  assert.equal(serviceOf(absent.ctx, 'connection'), undefined)
})

test('fenceRequest allows a request the host fence accepts', () => {
  const { ctx } = makeContext({ connection: { requestRejection: () => undefined } })
  assert.deepEqual(fenceRequest(ctx, makeRequest()), {
    available: true,
    allowed: true,
    via: 'connection.requestRejection',
  })
})

test('fenceRequest maps host rejection statuses (401 no cookie / 403 untrusted)', () => {
  for (const status of [401, 403]) {
    const { ctx } = makeContext({ connection: { requestRejection: () => status } })
    assert.deepEqual(fenceRequest(ctx, makeRequest()), {
      available: true,
      allowed: false,
      status,
      via: 'connection.requestRejection',
      reason: 'connection requestRejection',
    })
  }
})

test('fenceRequest fails closed when the host fence throws', () => {
  const { ctx } = makeContext({
    connection: {
      requestRejection() {
        throw new Error('boom')
      },
    },
  })
  const verdict = fenceRequest(ctx, makeRequest())
  assert.equal(verdict.available, true)
  assert.equal(verdict.allowed, false)
  assert.equal(verdict.status, 403)
  assert.match(verdict.reason, /boom/)
})

test('fenceRequest fails closed with 503 and never uses a weak loopback fallback', () => {
  const absent = makeContext()
  assert.deepEqual(fenceRequest(absent.ctx, makeRequest()), {
    available: false,
    allowed: false,
    status: 503,
    via: 'fail-closed',
    reason: 'no supported host request fence is available',
  })

  // Loopback remote + same-origin headers + loopback Host grant nothing.
  const loopbackLooking = makeContext()
  const request = makeRequest({ headers: { origin: 'http://127.0.0.1:4400', 'sec-fetch-site': 'same-origin' } })
  assert.equal(fenceRequest(loopbackLooking.ctx, request).allowed, false)

  const fetchOnly = makeContext({ connection: { fetch: { register: () => () => {} } } })
  assert.equal(fenceRequest(fetchOnly.ctx, makeRequest()).status, 503)
})

test('probeConnection and fenceRequest support DSH 0.3 webServer.authorize + admitted peer', () => {
  const connection = {}
  const webServer = { port: 4400, register() {}, authorize() {} }
  const { ctx } = makeContext({ connection, webServer })
  assert.deepEqual(probeConnection(ctx), {
    connection,
    requestRejection: false,
    webServerAuthorize: true,
    fetchRegister: false,
    mode: 'webServerAuthorize',
  })

  // DSH 0.3 webServer.authorize works even without connection: valid peer passes, missing peer still fails closed with 503.
  const withoutConnection = makeContext({ webServer })
  assert.equal(probeConnection(withoutConnection.ctx).mode, 'webServerAuthorize')
  assert.equal(probeConnection(withoutConnection.ctx).webServerAuthorize, true)
  assert.deepEqual(fenceRequest(withoutConnection.ctx, makeRequest(), { principal: { kind: 'owner' } }), {
    available: true,
    allowed: true,
    via: 'webServer.authorize',
  })
  assert.equal(fenceRequest(withoutConnection.ctx, makeRequest()).status, 503)

  // Missing or non-object peer fails closed with 503.
  const noPeer = fenceRequest(ctx, makeRequest())
  assert.equal(noPeer.available, false)
  assert.equal(noPeer.allowed, false)
  assert.equal(noPeer.status, 503)
  assert.equal(noPeer.via, 'fail-closed')
  assert.match(noPeer.clientMessage, /webServer\.authorize did not supply an admitted peer/)
  assert.equal(fenceRequest(ctx, makeRequest(), null).status, 503)
  assert.equal(fenceRequest(ctx, makeRequest(), 'invalid').status, 503)

  // Aborted peer signal fails closed with 401.
  assert.deepEqual(fenceRequest(ctx, makeRequest(), { signal: { aborted: true }, principal: { kind: 'owner' } }), {
    available: true,
    allowed: false,
    status: 401,
    via: 'webServer.authorize',
    reason: 'admitted peer signal is aborted',
  })

  // Non-owner principal fails closed with 403.
  assert.deepEqual(fenceRequest(ctx, makeRequest(), { principal: { kind: 'guest' } }), {
    available: true,
    allowed: false,
    status: 403,
    via: 'webServer.authorize',
    reason: 'admitted peer principal is not owner',
  })
  assert.equal(fenceRequest(ctx, makeRequest(), { principal: null }).status, 403)

  // Valid owner peer (or peer without principal) is allowed.
  assert.deepEqual(fenceRequest(ctx, makeRequest(), { principal: { kind: 'owner' }, signal: { aborted: false } }), {
    available: true,
    allowed: true,
    via: 'webServer.authorize',
  })
  assert.deepEqual(fenceRequest(ctx, makeRequest(), {}), {
    available: true,
    allowed: true,
    via: 'webServer.authorize',
  })

  // 0.2 connection.requestRejection takes precedence when both shapes are present.
  const hybrid = makeContext({
    connection: { requestRejection: () => undefined },
    webServer,
  })
  assert.equal(probeConnection(hybrid.ctx).mode, 'requestRejection')
  assert.equal(fenceRequest(hybrid.ctx, makeRequest()).via, 'connection.requestRejection')
})
