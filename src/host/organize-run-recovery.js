import { randomBytes } from 'node:crypto'
import { mkdir, open, readdir, rename, unlink } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { syncDirectory, temporaryPathForWrite, withRetries } from './atomic-write.js'

const markerName = 'organize-run-recovery.json'
const markerLimit = 4_096
const claimPrefix = 'organize-run-claim-'
const claimPattern = /^organize-run-claim-([1-9]\d{0,9})-[a-f0-9]{32}$/
const activeStates = new Set(['queued', 'running', 'cancelling', 'ready'])
const terminalStates = new Set(['empty', 'failed', 'cancelled', 'closed', 'expired', 'interrupted'])

const validPid = (pid) => Number.isInteger(pid) && pid > 0 && pid <= 0x7fffffff
const validId = (id) => typeof id === 'string' && id.length > 0 && id.length <= markerLimit
const ownerBusy = () => Object.assign(new Error('Organize run storage already has a possible owner'), {
  code: 'organize-run-owner-busy',
})
const invalidMarker = () => Object.assign(new Error('Invalid or oversized organize run recovery marker'), {
  code: 'organize-run-recovery-invalid',
})

const isProcessAlive = (pid) => {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    // Permission errors and any other failed probe do not establish death.
    if (error?.code === 'ESRCH') return false
    throw error
  }
}

const confirmedDead = async (pid, isAlive) => {
  try {
    return (await isAlive(pid)) === false
  } catch {
    return false
  }
}

const unlinkIfPresent = async (path) => {
  try {
    await unlink(path)
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
  }
}

const removeClaim = (path) => withRetries(() => unlinkIfPresent(path))

const claimOwnership = async (directory, pid, isAlive) => {
  await mkdir(directory, { recursive: true })
  // The immutable name is the identity and contains the PID. Exclusive creation
  // publishes it in one step: a crash cannot leave a partially written claim.
  const name = `${claimPrefix}${pid}-${randomBytes(16).toString('hex')}`
  const path = join(directory, name)
  const handle = await open(path, 'wx', 0o600)
  try {
    await handle.close()
    // Publish before scanning. While both contenders hold their claims, the one
    // publishing later must see the earlier one. Both may refuse, never both own.
    const stalePaths = []
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (entry.name === name || !entry.name.startsWith(claimPrefix)) continue
      const otherPid = Number(claimPattern.exec(entry.name)?.[1])
      if (!entry.isFile() || !validPid(otherPid) || otherPid === pid || !(await confirmedDead(otherPid, isAlive))) {
        throw ownerBusy()
      }
      stalePaths.push(join(directory, entry.name))
    }
    // A dead owner's independent name is never reused by a new claimant, so
    // another reclaimer racing this unlink cannot cause an ABA replacement.
    for (const stalePath of stalePaths) await removeClaim(stalePath)
    return path
  } catch (error) {
    try {
      await removeClaim(path)
    } catch (cleanupError) {
      throw Object.assign(new AggregateError([error, cleanupError], 'Could not roll back organize run storage claim'), {
        code: 'organize-run-claim-cleanup-failed',
      })
    }
    throw error
  }
}

const projectMarker = ({ runId, profileId, hostEpoch, state, updatedAt }) => {
  if (!validId(runId) || !validId(profileId) || !validId(hostEpoch) ||
      (!activeStates.has(state) && !terminalStates.has(state)) ||
      !Number.isFinite(updatedAt) || updatedAt < 0) throw invalidMarker()
  return { runId, profileId, hostEpoch, state, updatedAt }
}

const readMarker = async (path) => {
  let handle
  try {
    handle = await open(path, 'r')
  } catch (error) {
    if (error?.code === 'ENOENT') return null
    throw error
  }
  try {
    const bytes = Buffer.alloc(markerLimit + 1)
    let length = 0
    while (length < bytes.length) {
      const { bytesRead } = await handle.read(bytes, length, bytes.length - length, null)
      if (bytesRead === 0) break
      length += bytesRead
    }
    if (length > markerLimit) throw invalidMarker()
    let parsed
    try {
      parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, length)))
    } catch {
      throw invalidMarker()
    }
    return projectMarker(parsed ?? {})
  } finally {
    await handle.close()
  }
}

const persistMarker = async (directory, path, text) => {
  const temporaryPath = temporaryPathForWrite(path)
  const handle = await open(temporaryPath, 'wx', 0o600)
  try {
    try {
      await handle.writeFile(text, 'utf8')
      await handle.sync()
    } finally {
      await handle.close()
    }
    await withRetries(() => rename(temporaryPath, path))
    await syncDirectory(directory)
  } catch (error) {
    await unlinkIfPresent(temporaryPath).catch(() => undefined)
    throw error
  }
}

/**
 * Fence one host generation for an entire local storage directory. Pass a new
 * hostEpoch for each mount. Only explicit `false` from isAlive proves death.
 * load() is read-only: an earlier epoch's active marker is projected as
 * interrupted, while the persisted epoch and timestamp remain unchanged.
 * dispose() closes admission permanently. If claim removal fails, keep this
 * handle and call dispose() again to retry removing the same claim.
 */
export const openOrganizeRunRecovery = async ({
  storageDir, hostEpoch, now = Date.now, pid = process.pid, isAlive = isProcessAlive,
}) => {
  if (!validId(hostEpoch) || !validPid(pid)) throw new TypeError('Invalid organize run owner identity')
  const directory = resolve(storageDir)
  const path = join(directory, markerName)
  const claimPath = await claimOwnership(directory, pid, isAlive)
  let pending = Promise.resolve()
  let closing = false
  let disposal

  const enqueue = (operation) => {
    if (closing) throw new Error('Organize run recovery is disposed')
    const result = pending.then(operation)
    pending = result.catch(() => undefined)
    return result
  }

  return {
    load: async () => enqueue(async () => {
      const marker = await readMarker(path)
      if (marker && marker.hostEpoch !== hostEpoch && activeStates.has(marker.state)) {
        return { ...marker, state: 'interrupted' }
      }
      return marker
    }),
    write: async (marker) => {
      const { runId, profileId, hostEpoch: epoch = hostEpoch, state, updatedAt = now() } = marker ?? {}
      if (epoch !== hostEpoch) throw invalidMarker()
      const text = `${JSON.stringify(projectMarker({ runId, profileId, hostEpoch, state, updatedAt }))}\n`
      if (Buffer.byteLength(text) > markerLimit) throw invalidMarker()
      return enqueue(() => persistMarker(directory, path, text))
    },
    dispose: () => {
      // Keep the claim until accepted I/O has settled. Coalesce concurrent
      // removals, but let a later dispose retry a failed removal, not I/O.
      closing = true
      disposal ??= pending.then(() => removeClaim(claimPath)).catch((error) => {
        disposal = undefined
        throw error
      })
      return disposal
    },
  }
}
