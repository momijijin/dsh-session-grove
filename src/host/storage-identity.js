import { lstatSync, realpathSync, statSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'

/** Physical path key, including a truly absent suffix beneath an existing directory. */
export const storageIdentity = (path) => {
  let ancestor = resolve(path)
  const missing = []
  for (;;) {
    let physical
    try {
      physical = realpathSync.native(ancestor)
    } catch (error) {
      // A dangling link still exists. Never paper over it, access errors,
      // or a non-directory component with a different lexical identity.
      if (error?.code !== 'ENOENT' || lstatSync(ancestor, { throwIfNoEntry: false }) !== undefined) throw error
      const parent = dirname(ancestor)
      if (parent === ancestor) throw error
      missing.push(basename(ancestor))
      ancestor = parent
      continue
    }
    if (missing.length > 0 && !statSync(physical).isDirectory()) {
      throw Object.assign(new Error('Storage ancestor is not a directory'), { code: 'ENOTDIR' })
    }
    const key = join(physical, ...missing.reverse())
    return process.platform === 'win32' ? key.toLowerCase() : key
  }
}
