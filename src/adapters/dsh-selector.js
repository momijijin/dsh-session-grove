/**
 * Versioned DSH adapter selector and unified host ports.
 *
 * DSH does not currently expose a stable public runtime-version service to
 * plugins, so the normal path remains capability detection. Version-specific
 * host and client differences stay inside the sibling adapter modules, and
 * `src/host/*` consumes only the unified port facades exported below.
 */
import { DSH_0_2_ADAPTER } from './dsh-0.2.js'
import { DSH_0_3_ADAPTER } from './dsh-0.3.js'
import { serviceOf } from './dsh-capabilities.js'

export const DSH_ADAPTERS = Object.freeze([DSH_0_2_ADAPTER, DSH_0_3_ADAPTER])

const PROJECTION_ADAPTERS = Object.freeze([DSH_0_3_ADAPTER, DSH_0_2_ADAPTER])

/**
 * Select an adapter by exact host version, or return null when the version is
 * absent/unsupported. Never guesses a supported release from a partial token.
 */
export const selectDshAdapter = (version) => {
  if (typeof version !== 'string' || version.trim() === '') return null
  return DSH_ADAPTERS.find((adapter) => adapter.supports(version)) ?? null
}

/**
 * Read an exact host version when the current DSH composition exposes one.
 * Both names are optional future-facing seams; absence is normal and falls
 * back to capability detection.
 */
export const resolveDshVersion = (ctx) => {
  for (const name of ['dshVersion', 'runtimeVersion']) {
    try {
      const value = ctx?.get?.(name)
      if (typeof value === 'string' && value.trim() !== '') return value.trim()
    } catch {
      /* service not provided */
    }
  }
  return null
}

const fenceAdapterOf = (ctx) => DSH_ADAPTERS.find((adapter) => adapter.host.matchesFence(ctx)) ?? null

const projectionAdapterOf = (getService) =>
  PROJECTION_ADAPTERS.find((adapter) => adapter.host.matchesProjection(getService)) ?? null

/**
 * Probe the host's request-fence surface across supported DSH generations.
 * 0.2 `connection.requestRejection` takes precedence when both shapes exist.
 */
export const probeHostFence = (ctx) => {
  const connection = serviceOf(ctx, 'connection')
  const requestRejection = typeof connection?.requestRejection === 'function'
  const webServerAuthorize = typeof serviceOf(ctx, 'webServer')?.authorize === 'function'
  const fetchRegister = typeof connection?.fetch?.register === 'function'
  const adapter = fenceAdapterOf(ctx)
  return {
    connection,
    requestRejection,
    webServerAuthorize,
    fetchRegister,
    mode: adapter === null ? 'fail-closed' : adapter.host.fenceMode,
  }
}

/**
 * Apply the active DSH generation's request fence, failing closed with 503
 * when no supported fence surface is available.
 */
export const checkHostFence = (ctx, req, peer) => {
  const adapter = fenceAdapterOf(ctx)
  if (adapter === null) {
    return {
      available: false,
      allowed: false,
      status: 503,
      via: 'fail-closed',
      reason: 'no supported host request fence is available',
    }
  }
  return adapter.host.checkRequest(ctx, req, peer)
}

/**
 * Build host-generation route registration auth fields derived from the same
 * active fence adapter (`fenceAdapterOf`) so a dual-surface host never mixes
 * 0.2 `requestRejection` with 0.3 `routeAuth`.
 */
export const routeAuthFor = (ctx, options) => {
  const adapter = fenceAdapterOf(ctx)
  return adapter !== null && adapter.host.matchesRouteAuth(ctx) ? adapter.host.routeAuth(options) : {}
}

/**
 * Probe host projection services for auto-organize (`null` when available,
 * `'no-cache'` or `'no-projections'` otherwise).
 */
export const probeProjectionHost = (getService) => {
  const adapter = projectionAdapterOf(getService)
  return adapter === null ? 'no-cache' : adapter.host.probeProjection(getService)
}

/** Read a live session projection snapshot across DSH 0.2 / 0.3. */
export const readLiveProjection = (getService, liveSession, keys) => {
  const adapter =
    projectionAdapterOf(getService) ??
    (typeof serviceOf(getService, 'sessionProjections')?.getProjections === 'function'
      ? DSH_0_3_ADAPTER
      : DSH_0_2_ADAPTER)
  return adapter.host.readLiveProjection(getService, liveSession, keys)
}

/** Read a live host-only state cell (`titleInput`, `modelSelection`, etc.). */
export const readLiveState = (getService, liveSession, key) => {
  const adapter =
    projectionAdapterOf(getService) ??
    (typeof liveSession?.readonlyView === 'function' ? DSH_0_3_ADAPTER : DSH_0_2_ADAPTER)
  return adapter.host.readLiveState(getService, liveSession, key)
}

/** Read a zero-I/O cold session projection snapshot across DSH 0.2 / 0.3. */
export const readColdProjection = (getService, header, keys) => {
  const adapter = projectionAdapterOf(getService) ?? DSH_0_2_ADAPTER
  return adapter.host.readColdProjection(getService, header, keys)
}

/** Read a zero-I/O cold lower-format-version predecessor title. */
export const readColdPredecessorTitle = (getService, header) => {
  const adapter = projectionAdapterOf(getService) ?? DSH_0_2_ADAPTER
  return adapter.host.readColdPredecessorTitle(getService, header)
}

/** Read cold persistence stat (sync on 0.2, async with `{ signal }` on 0.3). */
export const readColdStat = (getService, sessionId, signal) => {
  const adapter =
    projectionAdapterOf(getService) ??
    (typeof serviceOf(getService, 'webServer')?.authorize === 'function' ? DSH_0_3_ADAPTER : DSH_0_2_ADAPTER)
  return adapter.host.readColdStat(getService, sessionId, signal)
}
