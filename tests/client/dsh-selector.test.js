import test from 'node:test'
import assert from 'node:assert/strict'

import { DSH_0_2_ADAPTER } from '../../src/adapters/dsh-0.2.js'
import { DSH_0_3_ADAPTER } from '../../src/adapters/dsh-0.3.js'
import {
  DSH_ADAPTERS,
  checkHostFence,
  probeHostFence,
  resolveDshVersion,
  routeAuthFor,
  selectDshAdapter,
} from '../../src/adapters/dsh-selector.js'

const HOST_PORT_METHODS = [
  'matchesFence',
  'matchesRouteAuth',
  'routeAuth',
  'checkRequest',
  'matchesProjection',
  'probeProjection',
  'readLiveProjection',
  'readLiveState',
  'readColdProjection',
  'readColdPredecessorTitle',
  'readColdStat',
]

test('DSH 0.2 and 0.3 adapters partition supported versions cleanly and reject malformed tokens', () => {
  for (const version of ['0.2.1-rc.2', '0.2.2-rc.1', ' 0.2.99+build.1 ']) {
    assert.equal(DSH_0_2_ADAPTER.supports(version), true, version)
    assert.equal(DSH_0_3_ADAPTER.supports(version), false, version)
    assert.equal(selectDshAdapter(version), DSH_0_2_ADAPTER, version)
  }

  for (const version of ['0.3.0-rc.1', '0.3.0', ' 0.3.99-next.2 ']) {
    assert.equal(DSH_0_3_ADAPTER.supports(version), true, version)
    assert.equal(DSH_0_2_ADAPTER.supports(version), false, version)
    assert.equal(selectDshAdapter(version), DSH_0_3_ADAPTER, version)
  }

  for (const unsupported of ['0.1.99', '0.4.0', '1.0.0', '0.2', '0.3.x', '', '   ', null, undefined, 30]) {
    assert.equal(DSH_0_2_ADAPTER.supports(unsupported), false, String(unsupported))
    assert.equal(DSH_0_3_ADAPTER.supports(unsupported), false, String(unsupported))
    assert.equal(selectDshAdapter(unsupported), null, String(unsupported))
  }
})

test('registered adapters satisfy the full host port interface and self-consistent tested versions', () => {
  assert.equal(Object.isFrozen(DSH_ADAPTERS), true)
  assert.equal(DSH_ADAPTERS.length, 2)
  for (const adapter of DSH_ADAPTERS) {
    assert.equal(selectDshAdapter(adapter.tested), adapter, `${adapter.id} tested version must select itself`)
    for (const method of HOST_PORT_METHODS) {
      assert.equal(typeof adapter.host[method], 'function', `${adapter.id}.host.${method} must be a function`)
    }
    const siblings = DSH_ADAPTERS.filter((other) => other !== adapter)
    for (const sibling of siblings) {
      assert.equal(sibling.supports(adapter.tested), false, `${sibling.id} must not claim ${adapter.id} tested version`)
    }
  }
})

test('selector fence and routeAuth ports stay on the same generation for every host shape', () => {
  const ctx02 = { get: (name) => (name === 'connection' ? { requestRejection: () => undefined } : undefined) }
  assert.equal(probeHostFence(ctx02).mode, 'requestRejection')
  assert.deepEqual(routeAuthFor(ctx02, { allowControlToken: true, hasControlToken: () => true }), {})
  assert.equal(checkHostFence(ctx02, {}).via, 'connection.requestRejection')

  const ctx03 = { get: (name) => (name === 'webServer' ? { authorize() {} } : undefined) }
  assert.equal(probeHostFence(ctx03).mode, 'webServerAuthorize')
  assert.deepEqual(routeAuthFor(ctx03), { auth: 'required' })
  assert.equal(checkHostFence(ctx03, {}, { principal: { kind: 'owner' } }).via, 'webServer.authorize')

  // Hybrid host exposing both 0.2 and 0.3 surfaces stays strictly on 0.2 for both fence and routeAuth.
  const hybrid = {
    get: (name) => {
      if (name === 'connection') return { requestRejection: () => undefined }
      if (name === 'webServer') return { authorize() {} }
      return undefined
    },
  }
  assert.equal(probeHostFence(hybrid).mode, 'requestRejection')
  assert.deepEqual(routeAuthFor(hybrid, { allowControlToken: true, hasControlToken: () => true }), {})
  assert.equal(checkHostFence(hybrid, {}).via, 'connection.requestRejection')
})

test('host version resolution checks dshVersion then runtimeVersion and fails soft', () => {
  assert.equal(resolveDshVersion({ get: (name) => (name === 'dshVersion' ? ' 0.2.1-rc.2 ' : undefined) }), '0.2.1-rc.2')
  assert.equal(resolveDshVersion({ get: (name) => (name === 'runtimeVersion' ? '0.3.0-rc.1' : undefined) }), '0.3.0-rc.1')
  assert.equal(
    resolveDshVersion({
      get: (name) => (name === 'dshVersion' ? '0.2.2-rc.1' : name === 'runtimeVersion' ? '0.3.0-rc.1' : undefined),
    }),
    '0.2.2-rc.1',
  )
  assert.equal(resolveDshVersion({ get: () => '   ' }), null)
  assert.equal(resolveDshVersion({ get: () => undefined }), null)
  assert.equal(resolveDshVersion({ get: () => { throw new Error('not exposed') } }), null)
})
