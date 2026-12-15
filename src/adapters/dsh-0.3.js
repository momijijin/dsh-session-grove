/**
 * DSH 0.3 release-line adapter.
 *
 * Encapsulates DSH 0.3 host changes:
 * - `webServer.authorize` + admitted `peer` request fence and per-route `auth`
 * - `sessionProjections.getProjections` / `getProjectionsFromCache`
 * - `session.readonlyView().getState(key)` live state cells
 * - async `sessionPersistence.stat(id, { signal })`
 *
 * Browser-safe (zero `node:*` imports) because `dsh-selector.js` is bundled
 * into `lib/client.js`.
 */
import {
  CLIENT_ORGANIZE_REQUIRED,
  CLIENT_REQUIRED,
  HOST_ORGANIZE_REQUIRED_0_3,
  HOST_REQUIRED,
  TESTED_DSH_0_3_VERSION,
  detectClientCapabilities,
  detectHostCapabilities,
  readColdStatWith,
  serviceOf,
} from './dsh-capabilities.js'

const host = Object.freeze({
  fenceMode: 'webServerAuthorize',

  matchesFence(ctx) {
    return typeof serviceOf(ctx, 'webServer')?.authorize === 'function'
  },

  matchesRouteAuth(ctx) {
    return typeof serviceOf(ctx, 'webServer')?.authorize === 'function'
  },

  routeAuth({ allowControlToken = false, hasControlToken } = {}) {
    if (allowControlToken === true) {
      return {
        auth: (request) =>
          typeof hasControlToken === 'function' && hasControlToken(request) ? 'anonymous' : 'required',
      }
    }
    return { auth: 'required' }
  },

  checkRequest(_ctx, _req, peer) {
    if (peer === null || typeof peer !== 'object') {
      return {
        available: false,
        allowed: false,
        status: 503,
        via: 'fail-closed',
        reason: 'webServer.authorize did not supply an admitted peer',
        clientMessage: 'webServer.authorize did not supply an admitted peer; refusing to serve group routes',
      }
    }
    if (peer.signal?.aborted === true) {
      return {
        available: true,
        allowed: false,
        status: 401,
        via: 'webServer.authorize',
        reason: 'admitted peer signal is aborted',
      }
    }
    if (peer.principal !== undefined && peer.principal?.kind !== 'owner') {
      return {
        available: true,
        allowed: false,
        status: 403,
        via: 'webServer.authorize',
        reason: 'admitted peer principal is not owner',
      }
    }
    return { available: true, allowed: true, via: 'webServer.authorize' }
  },

  matchesProjection(getService) {
    return typeof serviceOf(getService, 'sessionProjections')?.getProjectionsFromCache === 'function'
  },

  probeProjection(getService) {
    const projections = serviceOf(getService, 'sessionProjections')
    if (typeof projections?.getProjectionsFromCache !== 'function') return 'no-cache'
    if (typeof projections?.getProjections !== 'function') return 'no-projections'
    return null
  },

  readLiveProjection(getService, liveSession, keys) {
    try {
      const snapshot = serviceOf(getService, 'sessionProjections')?.getProjections?.(liveSession, keys)
      if (snapshot === null || snapshot === undefined) return undefined
      if (typeof snapshot === 'object' && 'error' in snapshot) return undefined
      return snapshot
    } catch {
      return undefined
    }
  },

  readLiveState(_getService, liveSession, key) {
    try {
      const readonlyView = liveSession?.readonlyView?.()
      if (typeof readonlyView?.getState !== 'function') return undefined
      const entry = readonlyView.getState(key)
      if (entry === undefined) return undefined
      return entry?.meta?.error ? undefined : entry?.value
    } catch {
      return undefined
    }
  },

  readColdProjection(getService, header, keys) {
    try {
      return serviceOf(getService, 'sessionProjections')?.getProjectionsFromCache?.(header, keys) ?? undefined
    } catch {
      return undefined
    }
  },

  readColdPredecessorTitle(getService, header) {
    try {
      const title = serviceOf(getService, 'sessionProjections')?.getProjectionsFromCache?.(
        header,
        ['title'],
        { acceptLowerFormatVersion: true },
      )?.values?.title
      return typeof title === 'string' ? title : null
    } catch {
      return null
    }
  },

  readColdStat(getService, sessionId, signal) {
    return readColdStatWith(getService, sessionId, signal, true)
  },
})

export const DSH_0_3_ADAPTER = Object.freeze({
  id: 'dsh-0.3',
  range: '>=0.3.0-rc.1 <0.4.0',
  tested: TESTED_DSH_0_3_VERSION,
  requiredHost: HOST_REQUIRED,
  requiredClient: CLIENT_REQUIRED,
  requiredOrganizeHost: HOST_ORGANIZE_REQUIRED_0_3,
  requiredOrganizeClient: CLIENT_ORGANIZE_REQUIRED,
  detectHost: detectHostCapabilities,
  detectClient: detectClientCapabilities,
  supports(version) {
    const match = /^0\.3\.(\d+)(?:[-+].*)?$/.exec(typeof version === 'string' ? version.trim() : '')
    return match !== null
  },
  host,
})
