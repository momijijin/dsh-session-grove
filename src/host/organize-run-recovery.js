import { randomBytes } from 'node:crypto'
import { mkdir, open, readdir, rename, unlink } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { syncDirectory, temporaryPathForWrite, withRetries } from './atomic-write.js'
import { organizeErrorCode, organizeErrorReason } from './organize-run-diagnostics.js'
import { count, digest, fields, instant, shortId, token, validPreview, validReceipt, validRecord, validStoredEdits } from './organize-preview-record.js'

const markerName = 'organize-run-recovery.json'
const legacyLimit = 4_096
const markerLimit = 16 * 1024 * 1024
const claimPrefix = 'organize-run-claim-'
const claimPattern = /^organize-run-claim-([1-9]\d{0,9})-[a-f0-9]{32}$/
const activeStates = new Set(['queued', 'running', 'cancelling', 'ready'])
const terminalStates = new Set(['empty', 'failed', 'cancelled', 'closed', 'expired', 'interrupted'])
const previewStates = new Set(['ready', 'applying', 'apply-unknown'])

const validPid = (pid) => Number.isInteger(pid) && pid > 0 && pid <= 0x7fffffff
const validId = (id) => typeof id === 'string' && id.length > 0 && id.length <= legacyLimit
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

const identity = ['runId', 'profileId', 'hostEpoch', 'state', 'updatedAt']
const intentKeys = ['attemptId', 'applyRevision', 'draftRevision', 'baseRevision', 'baselineDigest']
const validRejection = (value, active) => fields(value, ['attemptId', 'applyRevision', 'status', 'code'], ['reason', 'docRevision']) &&
  token(value.attemptId) && count(value.applyRevision) && value.applyRevision === active.applyRevision &&
  Number.isInteger(value.status) && value.status >= 400 && value.status <= 599 && organizeErrorCode(value.code) !== undefined &&
  (value.reason === undefined || organizeErrorReason(value.reason) !== undefined) &&
  (value.docRevision === undefined || count(value.docRevision))
const validIntent = (value, active) => fields(value, intentKeys) && token(value.attemptId) &&
  value.applyRevision === active.applyRevision && value.draftRevision === active.draftRevision &&
  value.baseRevision === active.record.docRevision && digest(value.baselineDigest) && value.baselineDigest === active.record.baselineDigest

const validActive = (active) => {
  if (active === null) return true
  if (!active || !token(active.runId) || !shortId(active.profileId) || !token(active.hostEpoch) || !instant(active.updatedAt)) return false
  if (!previewStates.has(active.state)) return fields(active, identity) && (activeStates.has(active.state) || terminalStates.has(active.state))
  if (!fields(active, [...identity, 'preview', 'record', 'draftRevision', 'edits', 'applyRevision', 'intent', 'lastRejection']) ||
      !count(active.draftRevision) || !count(active.applyRevision) ||
      !validRecord(active.record, active) || !validPreview(active.preview, active.record) ||
      !validStoredEdits(active.preview, active.edits)) return false
  if (active.draftRevision === 0 && (active.edits.groups !== null || active.edits.items.length !== 0)) return false
  return (active.state === 'ready' ? active.intent === null : validIntent(active.intent, active)) &&
    (active.lastRejection === null || validRejection(active.lastRejection, active))
}
const validReceiptRecord = (value) => value === null ||
  (fields(value, ['receipt', 'applyRevision', 'updatedAt']) &&
    validReceipt(value.receipt) && count(value.applyRevision) && instant(value.updatedAt))
const validRecovery = (value) => fields(value, ['version', 'active', 'lastReceipt']) && value.version === 1 &&
  validActive(value.active) && validReceiptRecord(value.lastReceipt) &&
  (!value.active || value.active.runId !== value.lastReceipt?.receipt.runId)

const readMarker = async (path) => {
  let handle
  try {
    handle = await open(path, 'r')
  } catch (error) {
    if (error?.code === 'ENOENT') return null
    throw error
  }
  try {
    const { size } = await handle.stat()
    if (size > markerLimit) throw invalidMarker()
    const bytes = Buffer.alloc(Math.min(markerLimit + 1, size + 1))
    let length = 0
    while (length < bytes.length) {
      const { bytesRead } = await handle.read(bytes, length, bytes.length - length, null)
      if (bytesRead === 0) break
      length += bytesRead
    }
    if (length > size) throw invalidMarker()
    let parsed
    try {
      parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, length)))
    } catch {
      throw invalidMarker()
    }
    if (Object.hasOwn(parsed ?? {}, 'version')) {
      if (!validRecovery(parsed)) throw invalidMarker()
      return parsed
    }
    if (length > legacyLimit) throw invalidMarker()
    return projectMarker(parsed ?? {})
  } finally {
    await handle.close()
  }
}

const persistMarker = async (directory, path, text, verify) => {
  const temporaryPath = temporaryPathForWrite(path)
  const handle = await open(temporaryPath, 'wx', 0o600)
  try {
    try {
      await handle.writeFile(text, 'utf8')
      await handle.sync()
    } finally {
      await handle.close()
    }
    await withRetries(async () => {
      const guard = verify?.()
      if (guard) {
        const check = await guard
        check?.()
      }
      await rename(temporaryPath, path)
    })
    await syncDirectory(directory)
  } catch (error) {
    await unlinkIfPresent(temporaryPath).catch(() => undefined)
    throw error
  }
}

/**
 * Fence one host generation for an entire local storage directory. Pass a new
 * hostEpoch for each mount. Only explicit `false` from isAlive proves death.
 * load() returns the validated file or a projected legacy marker, without
 * rewriting the persisted epoch. The coordinator classifies recovery state.
 * dispose() closes admission permanently. If claim removal fails, keep this
 * handle and call dispose() again to retry removing the same claim.
 */
export const openOrganizeRunRecovery = async ({
  storageDir, hostEpoch, pid = process.pid, isAlive = isProcessAlive,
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
    load: async () => enqueue(() => readMarker(path)),
    write: async (next, expected, verify) => {
      if (!validRecovery(next) || (next.active !== null && next.active.hostEpoch !== hostEpoch)) throw invalidMarker()
      const text = `${JSON.stringify(next)}\n`
      if (Buffer.byteLength(text) > markerLimit) throw invalidMarker()
      return enqueue(async () => {
        let current
        try {
          current = await readMarker(path)
        } catch (error) {
          // No replacement or read-back is in flight at the initial CAS read.
          throw Object.assign(error, { beforeRecoveryWrite: true })
        }
        if (isDeepStrictEqual(current, next)) return 'written'
        if (!isDeepStrictEqual(current, expected)) return 'unknown'
        try {
          await persistMarker(directory, path, text, verify)
          return 'written'
        } catch (error) {
          const confirmed = await readMarker(path)
          if (isDeepStrictEqual(confirmed, next)) return 'written'
          if (isDeepStrictEqual(confirmed, expected)) {
            if (organizeErrorCode(error?.code) && Number.isInteger(error?.status)) throw error
            return 'unchanged'
          }
          return 'unknown'
        }
      })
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
