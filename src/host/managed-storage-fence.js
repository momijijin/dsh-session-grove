import { resolve } from 'node:path'

// In-process only, shared by managers over the same files, including across
// host module re-evaluation while an old managed writer may still be retiring.
// A stamp includes writer admission, not merely a post-commit notification.
const registry = Symbol.for('dsh-session-grove.managed-storage-fence.v1')
const files = (globalThis[registry] ??= new Map())
const keyOf = (path) => {
  const key = resolve(path)
  return process.platform === 'win32' ? key.toLowerCase() : key
}

export const withManagedStorageWrite = async (path, work) => {
  const key = keyOf(path)
  const previous = files.get(key)
  const stamp = { inFlight: (previous?.inFlight ?? 0) + 1 }
  files.set(key, stamp)
  try {
    return await work()
  } finally {
    files.get(key).inFlight -= 1
  }
}

export const captureManagedStorageRead = (paths) => {
  const stamps = paths.filter((path) => typeof path === 'string' && path.length > 0).map((path) => {
    const key = keyOf(path)
    return [key, files.get(key)]
  })
  const clean = stamps.every(([, stamp]) => !stamp?.inFlight)
  return () => clean && stamps.every(([key, stamp]) => files.get(key) === stamp && !stamp?.inFlight)
}
