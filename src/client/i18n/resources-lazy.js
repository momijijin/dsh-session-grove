/**
 * Backward-compatibility shim for the former lazy locale loader.
 *
 * All 19 packaged dictionaries are now bundled synchronously via
 * `./resources.js`; no package-local lazy chunks are emitted or fetched.
 */
export * from './resources.js'

/** All packaged locales are bundled synchronously, so lazy loading is never needed. */
export const needsLazyDictionary = () => false

/** Compatibility no-op: all packaged locales are already available synchronously. */
export const loadLazyDictionary = () => Promise.resolve(null)
