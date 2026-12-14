/**
 * Request fence for the group routes.
 *
 * Delegates host-generation fence probing, per-request verification and route
 * authorization metadata to the DSH adapter ports (`src/adapters/dsh-selector.js`).
 * Missing fence surfaces always fail closed with 503 `fence-unavailable`.
 */

import { checkHostFence, probeHostFence, routeAuthFor } from '../adapters/dsh-selector.js'
import { serviceOf } from './service.js'

export { routeAuthFor, serviceOf }

/**
 * Probe the composition's host fence surface without throwing.
 * @returns {{ connection: object | undefined, requestRejection: boolean,
 *   webServerAuthorize: boolean, fetchRegister: boolean,
 *   mode: 'requestRejection' | 'webServerAuthorize' | 'fail-closed' }}
 */
export const probeConnection = (ctx) => probeHostFence(ctx)

/**
 * Apply the required fence to one request.
 * @returns {{ available: boolean, allowed: boolean, status?: number,
 *   via: string, reason?: string, clientMessage?: string }}
 */
export const fenceRequest = (ctx, req, peer) => checkHostFence(ctx, req, peer)
