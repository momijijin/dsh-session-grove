/**
 * Feature-detect a Cordis service without throwing.
 *
 * Re-exports the canonical implementation from `src/adapters/dsh-capabilities.js`
 * so host callers and adapters share one lookup path.
 */

export { serviceOf } from '../adapters/dsh-capabilities.js'
