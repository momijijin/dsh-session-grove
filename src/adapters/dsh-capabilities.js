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
export const SUPPORTED_DSH_RANGE = '>=0.2.0-rc.2 <0.3.0'

/** Exact 0.2-line release this adapter was audited against. */
export const TESTED_DSH_VERSION = '0.2.2-rc.1'

const has = (value, key) => value !== null && typeof value === 'object' && typeof value[key] === 'function'

/**
 * Read a Cordis service without triggering its "must inject first" guard.
 * `ctx.get` is safe for optional lookups; direct property access can throw.
 */
const serviceOf = (ctx, name) => {
  try {
    const value = ctx?.get?.(name)
    if (value !== undefined) return value
  } catch {
    /* optional service is not declared/injected */
  }
  try {
    return ctx?.[name]
  } catch {
    return undefined
  }
}

/** Required host capabilities. Missing any of these should fail closed/log. */
export const HOST_REQUIRED = Object.freeze(['webServerRegister'])

/**
 * Host capabilities used by the A-stage smart-organize feature. These are
 * reported separately from HOST_REQUIRED so a host can still render the free
 * groups sidebar when the optional AI feature is unavailable; the organize
 * status route fails closed with the missing reason.
 */
export const HOST_ORGANIZE_REQUIRED = Object.freeze([
  'llmStream',
  'sessionQueryList',
  'sessionProjectionCacheSnapshot',
  'sessionProjectionsSnapshot',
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
  return {
    webServerRegister: has(serviceOf(ctx, 'webServer'), 'register'),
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
    sessionProjectionCacheSnapshot: has(sessionProjectionCache, 'cachedSnapshot'),
    sessionProjectionCachePredecessor: has(sessionProjectionCache, 'cachedPredecessorTitle'),
    sessionProjectionsService: sessionProjections !== undefined,
    sessionProjectionsSnapshot: has(sessionProjections, 'snapshot'),
    sessionProjectionsState: has(sessionProjections, 'stateOf'),
    agentsService: agents !== undefined,
    agentsGet: has(agents, 'get'),
    llmService: llm !== undefined,
    llmPrepare: has(llm, 'prepareCall'),
    llmStream: has(llm, 'stream'),
    connection: serviceOf(ctx, 'connection') !== undefined,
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
