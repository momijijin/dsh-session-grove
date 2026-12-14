/**
 * DSH 0.2 release-line adapter.
 *
 * Keeps the 0.2 version-specific host and capability surface isolated in the
 * adapter ring; sibling release lines live in their own adapter modules and are
 * wired through dsh-selector.js.
 */
import {
  CLIENT_ORGANIZE_REQUIRED,
  CLIENT_REQUIRED,
  HOST_ORGANIZE_REQUIRED_0_2,
  HOST_REQUIRED,
  TESTED_DSH_VERSION,
  detectClientCapabilities,
  detectHostCapabilities,
  serviceOf,
} from './dsh-capabilities.js'

const host = Object.freeze({
  fenceMode: 'requestRejection',

  matchesFence(ctx) {
    return typeof serviceOf(ctx, 'connection')?.requestRejection === 'function'
  },

  matchesRouteAuth() {
    return false
  },

  routeAuth() {
    return {}
  },

  checkRequest(ctx, req) {
    const connection = serviceOf(ctx, 'connection')
    let rejection
    try {
      rejection = connection.requestRejection(req)
    } catch (error) {
      // A throwing fence must fail closed, never open.
      return {
        available: true,
        allowed: false,
        status: 403,
        via: 'connection.requestRejection',
        reason: `fence threw: ${error instanceof Error ? error.message : String(error)}`,
      }
    }
    if (rejection === undefined || rejection === null) {
      return { available: true, allowed: true, via: 'connection.requestRejection' }
    }
    return {
      available: true,
      allowed: false,
      status: typeof rejection === 'number' ? rejection : 403,
      via: 'connection.requestRejection',
      reason: 'connection requestRejection',
    }
  },

  matchesProjection(getService) {
    const cache = serviceOf(getService, 'sessionProjectionCache')
    return (
      typeof cache?.cachedSnapshot === 'function' &&
      typeof cache?.cachedPredecessorTitle === 'function'
    )
  },

  probeProjection(getService) {
    const cache = serviceOf(getService, 'sessionProjectionCache')
    if (
      typeof cache?.cachedSnapshot !== 'function' ||
      typeof cache?.cachedPredecessorTitle !== 'function'
    ) {
      return 'no-cache'
    }
    const projections = serviceOf(getService, 'sessionProjections')
    if (typeof projections?.snapshot !== 'function' || typeof projections?.stateOf !== 'function') {
      return 'no-projections'
    }
    return null
  },

  readLiveProjection(getService, liveSession, keys) {
    try {
      return serviceOf(getService, 'sessionProjections')?.snapshot?.(liveSession, keys) ?? undefined
    } catch {
      return undefined
    }
  },

  readLiveState(getService, liveSession, key) {
    try {
      return serviceOf(getService, 'sessionProjections')?.stateOf?.(liveSession, key)
    } catch {
      return undefined
    }
  },

  readColdProjection(getService, header, keys) {
    try {
      return serviceOf(getService, 'sessionProjectionCache')?.cachedSnapshot?.(header, keys) ?? undefined
    } catch {
      return undefined
    }
  },

  readColdPredecessorTitle(getService, header) {
    try {
      const title = serviceOf(getService, 'sessionProjectionCache')?.cachedPredecessorTitle?.(header)?.values?.title
      return typeof title === 'string' ? title : null
    } catch {
      return null
    }
  },

  async readColdStat(getService, sessionId, signal) {
    const persistence = serviceOf(getService, 'sessionPersistence')
    if (typeof persistence?.stat !== 'function') return undefined
    try {
      return (await persistence.stat(sessionId)) ?? undefined
    } catch (error) {
      if (signal?.aborted) throw error
      return undefined
    }
  },
})

export const DSH_0_2_ADAPTER = Object.freeze({
  id: 'dsh-0.2',
  range: '>=0.2.0-rc.2 <0.3.0',
  tested: TESTED_DSH_VERSION,
  requiredHost: HOST_REQUIRED,
  requiredClient: CLIENT_REQUIRED,
  requiredOrganizeHost: HOST_ORGANIZE_REQUIRED_0_2,
  requiredOrganizeClient: CLIENT_ORGANIZE_REQUIRED,
  detectHost: detectHostCapabilities,
  detectClient: detectClientCapabilities,
  supports(version) {
    const match = /^0\.2\.(\d+)(?:[-+].*)?$/.exec(typeof version === 'string' ? version.trim() : '')
    return match !== null
  },
  host,
})
