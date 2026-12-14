import test from 'node:test'
import assert from 'node:assert/strict'

import {
  CLIENT_ORGANIZE_REQUIRED,
  CLIENT_REQUIRED,
  HOST_ORGANIZE_REQUIRED,
  HOST_ORGANIZE_REQUIRED_0_2,
  HOST_ORGANIZE_REQUIRED_0_3,
  HOST_REQUIRED,
  SUPPORTED_DSH_RANGE,
  TESTED_DSH_0_3_VERSION,
  TESTED_DSH_VERSION,
  compatibilityReport,
  detectClientCapabilities,
  detectHostCapabilities,
} from '../../src/adapters/dsh-capabilities.js'

test('host capability preflight reports the required webServer signature', () => {
  const full = detectHostCapabilities({
    webServer: { register() {} },
    get: (name) => (name === 'webServer' ? { register() {} } : undefined),
  })
  assert.equal(full.webServerRegister, true)
  assert.deepEqual(compatibilityReport(full, HOST_REQUIRED), { supported: true, missing: [] })

  const missing = detectHostCapabilities({ get: () => undefined })
  assert.equal(missing.webServerRegister, false)
  assert.deepEqual(compatibilityReport(missing, HOST_REQUIRED), {
    supported: false,
    missing: ['webServerRegister'],
  })
})

test('host preflight does not touch a service that throws before inject', () => {
  const ctx = {
    get: (name) => {
      if (name === 'tools') throw new Error('tools requires inject')
      return undefined
    },
  }
  Object.defineProperty(ctx, 'tools', {
    get() {
      throw new Error('tools requires inject')
    },
  })
  const capabilities = detectHostCapabilities(ctx)
  assert.equal(capabilities.toolsRegister, false)
  assert.deepEqual(compatibilityReport(capabilities, HOST_REQUIRED).missing, ['webServerRegister'])
})

test('optional host services do not block the sidebar view', () => {
  const capabilities = detectHostCapabilities({
    webServer: { register() {} },
    get: (name) => (name === 'sessions' ? {} : undefined),
  })
  assert.equal(capabilities.sessionsService, true)
  assert.equal(capabilities.workspaceRegistryService, false)
  assert.deepEqual(compatibilityReport(capabilities, HOST_REQUIRED), { supported: true, missing: [] })
})

test('0.2.2 host services are detected for the organize feature', () => {
  const services = {
    webServer: { register() {} },
    sessions: { get() {}, list() {} },
    workspaces: {},
    workspaceRegistry: { archivedSessionIds: [], archiveSession() {} },
    sessionTitle: { get() {}, rename() {} },
    sessionQuery: { listSessions() {}, readTitleSnapshots() {} },
    sessionPersistence: { stat() {} },
    sessionProjectionCache: { cachedSnapshot() {}, cachedPredecessorTitle() {} },
    sessionProjections: { snapshot() {}, stateOf() {} },
    agents: { get() {} },
    llm: { prepareCall() {}, stream() {} },
  }
  const ctx = { get: (name) => services[name], inject() {} }
  const capabilities = detectHostCapabilities(ctx)
  assert.equal(capabilities.sessionsGet, true)
  assert.equal(capabilities.workspaceRegistryArchived, true)
  assert.equal(capabilities.sessionQueryList, true)
  assert.equal(capabilities.sessionProjectionCacheSnapshot, true)
  assert.equal(capabilities.sessionProjectionsSnapshot, true)
  assert.equal(capabilities.agentsGet, true)
  assert.equal(capabilities.llmStream, true)
  assert.deepEqual(compatibilityReport(capabilities, HOST_ORGANIZE_REQUIRED), {
    supported: true,
    missing: [],
  })

  const missing = detectHostCapabilities({
    get: (name) => (name === 'webServer' ? { register() {} } : undefined),
  })
  assert.deepEqual(compatibilityReport(missing, HOST_ORGANIZE_REQUIRED), {
    supported: false,
    missing: [...HOST_ORGANIZE_REQUIRED],
  })
})

test('client capability preflight requires slots register/inject and the sessions service', () => {
  const capabilities = detectClientCapabilities(
    { slots: { register() {}, inject() {} }, get: () => undefined },
    { sessions: {}, workspaces: null, uiWorkspace: null },
  )
  assert.deepEqual(compatibilityReport(capabilities, CLIENT_REQUIRED), { supported: true, missing: [] })
  assert.equal(capabilities.slotsRegister, true)
  assert.equal(capabilities.slotsInject, true)
  assert.equal(capabilities.workspacesService, false)

  const missing = detectClientCapabilities({}, {})
  assert.deepEqual(compatibilityReport(missing, CLIENT_REQUIRED), {
    supported: false,
    missing: ['slotsRegister', 'slotsInject', 'sessionsService'],
  })
})

test('0.2.2 client services and slot hooks are detected', () => {
  const ctx = { slots: { register() {}, inject() {} }, get: () => undefined }
  const capabilities = detectClientCapabilities(ctx, {
    sessions: { using() {}, list: { getSnapshot() {} } },
    workspaces: { list: { getSnapshot() {} } },
    uiWorkspace: { pickDirectory() {}, connectWorkspace() {} },
    layout: {},
    remoteAccess: {},
  })
  assert.equal(capabilities.sessionsUsing, true)
  assert.equal(capabilities.sessionsList, true)
  assert.equal(capabilities.workspacesList, true)
  assert.equal(capabilities.uiWorkspaceDirectory, true)
  assert.equal(capabilities.uiWorkspaceConnect, true)
  assert.equal(capabilities.layoutService, true)
  assert.equal(capabilities.remoteAccessService, true)
  assert.deepEqual(compatibilityReport(capabilities, CLIENT_ORGANIZE_REQUIRED), {
    supported: true,
    missing: [],
  })
})

test('0.3.0-rc.1 host services are detected for fence and organize capabilities', () => {
  const services = {
    webServer: { register() {}, authorize() {} },
    connection: {},
    sessions: { get() {}, list() {} },
    workspaceRegistry: { archivedSessionIds: [] },
    sessionQuery: { listSessions() {} },
    sessionPersistence: { stat() {} },
    sessionProjections: { getProjections() {}, getProjectionsFromCache() {} },
    agents: { get() {} },
    llm: { prepareCall() {}, stream() {} },
  }
  const ctx = { get: (name) => services[name], inject() {} }
  const capabilities = detectHostCapabilities(ctx)
  assert.equal(capabilities.webServerAuthorize, true)
  assert.equal(capabilities.connectionRequestRejection, false)
  assert.equal(capabilities.requestFenceAvailable, true)
  assert.equal(capabilities.sessionProjectionCacheSnapshot, false)
  assert.equal(capabilities.sessionProjectionsSnapshot, false)
  assert.equal(capabilities.sessionProjectionsGet, true)
  assert.equal(capabilities.sessionProjectionsFromCache, true)
  assert.equal(capabilities.liveProjectionAvailable, true)
  assert.equal(capabilities.coldProjectionAvailable, true)
  assert.deepEqual(compatibilityReport(capabilities, HOST_ORGANIZE_REQUIRED), {
    supported: true,
    missing: [],
  })
  assert.deepEqual(compatibilityReport(capabilities, HOST_ORGANIZE_REQUIRED_0_3), {
    supported: true,
    missing: [],
  })
  assert.deepEqual(compatibilityReport(capabilities, HOST_ORGANIZE_REQUIRED_0_2), {
    supported: false,
    missing: ['sessionProjectionCacheSnapshot', 'sessionProjectionsSnapshot'],
  })
})

test('supported range spans DSH 0.2 and 0.3 release lines and records audited releases', () => {
  assert.equal(SUPPORTED_DSH_RANGE, '>=0.2.0-rc.2 <0.4.0')
  assert.equal(TESTED_DSH_VERSION, '0.2.2-rc.1')
  assert.equal(TESTED_DSH_0_3_VERSION, '0.3.0-rc.1')
})
