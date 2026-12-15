/**
 * DSH compatibility preflight.
 *
 * DSH plugins are bundled once for a DSH release line. There is no
 * per-host-version preprocessor or runtime "switch" in the plugin: the package
 * `engines.dsh` range is the release gate, and this module detects the actual
 * service/slot signatures the current build needs. A future breaking change is
 * therefore reported explicitly instead of being hidden behind a guessed
 * version branch.
 *
 * 0.2.2 moved the `slots` service implementation to
 * `@deepseek-ai/dsh-client-ui-renderer` and split the pure slot core into
 * `@deepseek-ai/dsh-client-ui-slots`. The capability probes below therefore
 * describe the service signatures, not package ownership.
 */

/** Release line this build is tested against; keep in sync with package.json. */
export const SUPPORTED_DSH_RANGE = '>=0.2.0-rc.2 <0.4.0'

/** Exact 0.2-line release this adapter was audited against. */
export const TESTED_DSH_VERSION = '0.2.2-rc.1'

/** Exact 0.3-line release this adapter was audited against. */
export const TESTED_DSH_0_3_VERSION = '0.3.0-rc.1'

const has = (value, key) => value !== null && typeof value === 'object' && typeof value[key] === 'function'

/**
 * Read a Cordis service from a context or `getService` lookup without
 * triggering its "must inject first" guard.
 */
export const serviceOf = (source, name) => {
  if (typeof source === 'function') {
    try {
      return source(name) ?? undefined
    } catch {
      return undefined
    }
  }
  try {
    if (typeof source?.get === 'function') {
      const value = source.get(name)
      if (value !== undefined && value !== null) return value
    }
  } catch {
    /* optional service is not declared/injected */
  }
  try {
    return source?.[name] ?? undefined
  } catch {
    return undefined
  }
}

/** Required host capabilities. Missing any of these should fail closed/log. */
export const HOST_REQUIRED = Object.freeze(['webServerRegister'])

/** Host optional services reported by the compatibility doctor. */
export const HOST_DOCTOR_SERVICES = Object.freeze([
  'sessions',
  'workspaces',
  'workspaceRegistry',
  'sessionTitle',
  'tools',
  'locale',
  'configForms',
])

/**
 * Shared cold persistence stat helper for DSH 0.2 (`passSignal = false`) and
 * DSH 0.3 (`passSignal = true`). Rethrows when the caller's signal aborted and
 * degrades to `undefined` on non-abort errors.
 */
export const readColdStatWith = async (getService, sessionId, signal, passSignal = false) => {
  const persistence = serviceOf(getService, 'sessionPersistence')
  if (typeof persistence?.stat !== 'function') return undefined
  try {
    const stat = passSignal
      ? await persistence.stat(sessionId, signal !== undefined ? { signal } : undefined)
      : await persistence.stat(sessionId)
    return stat ?? undefined
  } catch (error) {
    if (signal?.aborted) throw error
    return undefined
  }
}

/**
 * Historical DSH 0.2 organize host capabilities (consumed by DSH_0_2_ADAPTER).
 */
export const HOST_ORGANIZE_REQUIRED_0_2 = Object.freeze([
  'llmStream',
  'sessionQueryList',
  'sessionProjectionCacheSnapshot',
  'sessionProjectionsSnapshot',
  'agentsGet',
  'workspaceRegistryArchived',
  'sessionsGet',
])

/**
 * DSH 0.3 organize host capabilities (consumed by DSH_0_3_ADAPTER).
 */
export const HOST_ORGANIZE_REQUIRED_0_3 = Object.freeze([
  'llmStream',
  'sessionQueryList',
  'sessionProjectionsFromCache',
  'sessionProjectionsGet',
  'agentsGet',
  'workspaceRegistryArchived',
  'sessionsGet',
])

/**
 * Portable cross-generation host capabilities used by the A-stage
 * smart-organize feature when the host does not declare a runtime version.
 * Reported separately from HOST_REQUIRED so a host can still render the free
 * groups sidebar when the optional AI feature is unavailable; the organize
 * status route fails closed with the missing reason.
 */
export const HOST_ORGANIZE_REQUIRED = Object.freeze([
  'llmStream',
  'sessionQueryList',
  'coldProjectionAvailable',
  'liveProjectionAvailable',
  'agentsGet',
  'workspaceRegistryArchived',
  'sessionsGet',
])

/** Required client capabilities for the sidebar view to mount. */
export const CLIENT_REQUIRED = Object.freeze(['slotsRegister', 'slotsInject', 'sessionsService'])

/** Client capabilities touched by the organize dialog (reported separately). */
export const CLIENT_ORGANIZE_REQUIRED = Object.freeze(['slotsRegister', 'slotsInject', 'sessionsService'])

/** Detect host-side signatures used by this build. */
export const detectHostCapabilities = (ctx) => {
  const webServer = serviceOf(ctx, 'webServer')
  const connection = serviceOf(ctx, 'connection')
  const sessions = serviceOf(ctx, 'sessions')
  const workspaces = serviceOf(ctx, 'workspaces')
  const workspaceRegistry = serviceOf(ctx, 'workspaceRegistry')
  const sessionTitle = serviceOf(ctx, 'sessionTitle')
  const sessionQuery = serviceOf(ctx, 'sessionQuery')
  const sessionPersistence = serviceOf(ctx, 'sessionPersistence')
  const sessionProjectionCache = serviceOf(ctx, 'sessionProjectionCache')
  const sessionProjections = serviceOf(ctx, 'sessionProjections')
  const agents = serviceOf(ctx, 'agents')
  const llm = serviceOf(ctx, 'llm')
  const webServerAuthorize = has(webServer, 'authorize')
  const connectionRequestRejection = has(connection, 'requestRejection')
  const sessionProjectionCacheSnapshot = has(sessionProjectionCache, 'cachedSnapshot')
  const sessionProjectionCachePredecessor = has(sessionProjectionCache, 'cachedPredecessorTitle')
  const sessionProjectionsSnapshot = has(sessionProjections, 'snapshot')
  const sessionProjectionsGet = has(sessionProjections, 'getProjections')
  const sessionProjectionsFromCache = has(sessionProjections, 'getProjectionsFromCache')
  return {
    webServerRegister: has(webServer, 'register'),
    webServerAuthorize,
    toolsRegister: has(serviceOf(ctx, 'tools'), 'register'),
    toolsInject: typeof ctx?.inject === 'function',
    sessionsService: sessions !== undefined,
    sessionsGet: has(sessions, 'get'),
    sessionsList: has(sessions, 'list'),
    workspacesService: workspaces !== undefined,
    workspaceRegistryService: workspaceRegistry !== undefined,
    workspaceRegistryArchived: Array.isArray(workspaceRegistry?.archivedSessionIds),
    workspaceRegistryArchive: has(workspaceRegistry, 'archiveSession'),
    sessionTitleService: sessionTitle !== undefined,
    sessionTitleGet: has(sessionTitle, 'get'),
    sessionTitleRename: has(sessionTitle, 'rename'),
    sessionQueryService: sessionQuery !== undefined,
    sessionQueryList: has(sessionQuery, 'listSessions'),
    sessionQueryTitles: has(sessionQuery, 'readTitleSnapshots'),
    sessionPersistenceService: sessionPersistence !== undefined,
    sessionPersistenceStat: has(sessionPersistence, 'stat'),
    sessionProjectionCacheService: sessionProjectionCache !== undefined,
    sessionProjectionCacheSnapshot,
    sessionProjectionCachePredecessor,
    sessionProjectionsService: sessionProjections !== undefined,
    sessionProjectionsSnapshot,
    sessionProjectionsState: has(sessionProjections, 'stateOf'),
    sessionProjectionsGet,
    sessionProjectionsFromCache,
    liveProjectionAvailable: sessionProjectionsGet || sessionProjectionsSnapshot,
    coldProjectionAvailable:
      (sessionProjectionCacheSnapshot && sessionProjectionCachePredecessor) || sessionProjectionsFromCache,
    agentsService: agents !== undefined,
    agentsGet: has(agents, 'get'),
    llmService: llm !== undefined,
    llmPrepare: has(llm, 'prepareCall'),
    llmStream: has(llm, 'stream'),
    connection: connection !== undefined,
    connectionRequestRejection,
    requestFenceAvailable: connectionRequestRejection || webServerAuthorize,
    configForms: serviceOf(ctx, 'configForms') !== undefined,
  }
}

/** Detect client-side services/slots used by this build. */
export const detectClientCapabilities = (ctx, services = {}) => {
  const sessions = services.sessions ?? null
  const workspaces = services.workspaces ?? null
  const uiWorkspace = services.uiWorkspace ?? null
  const layout = services.layout ?? null
  const remoteAccess = services.remoteAccess ?? null
  return {
    slotsRegister: has(serviceOf(ctx, 'slots'), 'register'),
    slotsInject: has(serviceOf(ctx, 'slots'), 'inject'),
    sessionsService: sessions !== null,
    sessionsUsing: has(sessions, 'using'),
    sessionsList: has(sessions?.list, 'getSnapshot'),
    workspacesService: workspaces !== null,
    workspacesList: has(workspaces?.list, 'getSnapshot'),
    uiWorkspaceService: uiWorkspace !== null,
    uiWorkspaceDirectory: has(uiWorkspace, 'pickDirectory'),
    uiWorkspaceConnect: has(uiWorkspace, 'connectWorkspace'),
    layoutService: layout !== null,
    remoteAccessService: remoteAccess !== null,
    localeService: serviceOf(ctx, 'locale') !== undefined,
    configFormsService: serviceOf(ctx, 'configForms') !== undefined,
  }
}

/**
 * Compare a capability snapshot with a required list.
 * @returns {{ supported: boolean, missing: string[] }}
 */
export const compatibilityReport = (capabilities, required) => {
  const missing = required.filter((key) => capabilities?.[key] !== true)
  return { supported: missing.length === 0, missing }
}
