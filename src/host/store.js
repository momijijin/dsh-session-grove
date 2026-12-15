/**
 * Revisioned, atomically written JSON store for the group document.
 *
 * Frozen contract: docs/CONTRACTS.md §2 "File".
 * Target: `<dshHomePath('storages')>/dsh-session-grove.json`.
 *
 * - missing file -> empty document, revision 0;
 * - JSON parse failure -> quarantine as `dsh-session-grove.corrupt-<ts>.json`,
 *   restore a valid `.bak` with warning `recovered-backup`, otherwise empty
 *   doc + warning `corrupt-file`;
 * - shape/invariant failure -> same recovery/quarantine policy, warning
 *   `recovered-backup` or `invalid-file`;
 * - `version > 1` -> `unsupported-version`, never overwritten;
 * - 0.4.0-beta.62: the additive group `archived` flag is inherited from the
 *   current document when an old client drops it, normalized to an explicit
 *   boolean on every write, and `commit()` enforces the frozen-subtree
 *   invariant (`archive-frozen`; no write, no revision bump);
 * - `peek()` is the side-effect-free read path used by previews and health
 *   checks: no lock, no write, no quarantine (`load()` keeps healing semantics);
 * - write path: unique temp name -> fsync -> copy previous to `.bak` ->
 *   rename -> directory fsync (where supported); Windows EPERM/EBUSY retried
 *   3x with 20ms backoff (shared with the profile registry via
 *   `src/host/atomic-write.js`);
 * - every public operation runs on one promise tail (in-process serialization)
 *   and a short-lived filesystem lock (cross-process serialization); the lock
 *   is reclaimed automatically when its PID is dead or its mtime is stale
 *   (`src/host/file-lock.js`, same policy as the profile registry).
 *
 * Shared model owns document validation: `validateDoc` from
 * `src/shared/model.js` (icon is opaque string <= 64 chars there, per Gate 0
 * ruling C7; the store never re-normalizes icons).
 */

import { withManagedStorageWrite } from './managed-storage-fence.js'
import { copyFile, mkdir, open, readFile, rename, rm } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { findArchiveViolation } from '../shared/archive.js'
import { DOC_VERSION } from '../shared/constants.js'
import { emptyDoc, normalizeColorHex, validateDoc } from '../shared/model.js'
import {
  pathExists,
  quarantineTimestamp,
  syncDirectory,
  temporaryPathForWrite,
  withRetries,
} from './atomic-write.js'
import { RECORD_FILE_NAME } from './constants.js'
import { LOCK_RETRY_MS, LOCK_STALE_MS, LOCK_WAIT_MS, createFileLock } from './file-lock.js'
import { organizeDocDigest, organizeFailure } from './organize-profile.js'

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

/**
 * Normalize valid custom hex values before validation (0.2.7). Short/uppercase
 * forms are canonicalized; invalid values stay untouched so validateDoc keeps
 * rejecting them (and load keeps the existing quarantine policy).
 */
const normalizeGroupColorHex = (groups) =>
  Array.isArray(groups)
    ? groups.map((group) => {
        if (!isObject(group) || group.colorHex === undefined) return group
        const hex = normalizeColorHex(group.colorHex)
        return hex && hex !== group.colorHex ? { ...group, colorHex: hex } : group
      })
    : groups

/**
 * 0.4.0-beta.62 additive group `archived` (SPEC §3.4): a client that predates
 * the field serializes the whole document without it, so the commit path
 * inherits the current group's own flag by id before structural validation.
 * Explicit `true`/`false` always wins; a group the current document does not
 * know defaults to `false`. The inbound document is never mutated.
 */
const inheritIncomingArchived = (doc, currentDoc) => {
  if (!isObject(doc) || !Array.isArray(doc.groups)) return doc
  const currentById = new Map()
  for (const group of Array.isArray(currentDoc?.groups) ? currentDoc.groups : []) {
    if (isObject(group) && typeof group.id === 'string' && !currentById.has(group.id)) {
      currentById.set(group.id, group)
    }
  }
  let changed = false
  const groups = doc.groups.map((group) => {
    if (!isObject(group) || group.archived !== undefined) return group
    changed = true
    return { ...group, archived: currentById.get(group.id)?.archived === true }
  })
  return changed ? { ...doc, groups } : doc
}

/** Persist `archived` as an explicit boolean; a missing flag reads as `false`. */
const normalizeGroupArchivedFlags = (groups) =>
  Array.isArray(groups) ? groups.map((group) => ({ ...group, archived: group?.archived === true })) : groups

const errorMessage = (error) => (error instanceof Error ? error.message : String(error))

/**
 * Create the store over one record file.
 *
 * Accepted shapes (frozen contract leaves the internal factory to Host, the
 * integration harness documents `{ dir, fileName }`; the bridge also accepts
 * the explicit `filePath` used by unit tests):
 *   createStore({ dir, fileName })
 *   createStore({ filePath })
 *
 * @param {{ filePath?: string, dir?: string, fileName?: string, now?: () => number, lockWaitMs?: number, lockStaleMs?: number, lockRetryMs?: number }} options
 */
export const createStore = (options = {}) => {
  const {
    filePath: explicitPath,
    dir,
    fileName,
    now = () => Date.now(),
    lockWaitMs = LOCK_WAIT_MS,
    lockStaleMs = LOCK_STALE_MS,
    lockRetryMs = LOCK_RETRY_MS,
  } = options
  const filePath =
    typeof explicitPath === 'string' && explicitPath.length > 0
      ? explicitPath
      : typeof dir === 'string' && dir.length > 0 && typeof fileName === 'string' && fileName.length > 0
        ? join(dir, fileName)
        : undefined
  if (filePath === undefined) {
    throw new Error('createStore: pass { filePath } or { dir, fileName }')
  }
  const directory = dirname(filePath)
  const backupPath = `${filePath}.bak`
  const expectedName = RECORD_FILE_NAME

  let tail = Promise.resolve()
  const enqueue = (task) => {
    const run = tail.then(task, task)
    tail = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  const { withLock } = createFileLock({
    filePath,
    busyMessage: 'group store is busy',
    lockWaitMs,
    lockStaleMs,
    lockRetryMs,
  })

  const quarantinePath = async () => {
    const stamp = quarantineTimestamp(now)
    let candidate = join(directory, `${basename(expectedName, '.json')}.corrupt-${stamp}.json`)
    for (let suffix = 1; await pathExists(candidate); suffix += 1) {
      candidate = join(directory, `${basename(expectedName, '.json')}.corrupt-${stamp}-${suffix}.json`)
    }
    return candidate
  }

  /** Move an untrusted file aside; copy+remove fallback if rename is blocked. */
  const quarantine = async (reason, detail) => {
    const target = await quarantinePath()
    let quarantinedTo = null
    try {
      await withRetries(() => rename(filePath, target))
      quarantinedTo = target
    } catch {
      try {
        await withRetries(() => copyFile(filePath, target))
        await withRetries(() => rm(filePath, { force: true }))
        quarantinedTo = target
      } catch {
        // Leaving the untrusted file in place is safer than deleting it; the
        // next commit overwrites it, and the warning still reports the problem.
        quarantinedTo = null
      }
    }
    return { kind: 'ok', doc: emptyDoc(), revision: 0, exists: false, warning: reason, detail, quarantinedTo }
  }

  /** Read a valid previous record, without touching the live record. */
  const readBackupCandidate = async () => {
    let text
    try {
      text = await readFile(backupPath, 'utf8')
    } catch {
      return null
    }
    let parsed
    try {
      parsed = JSON.parse(text)
    } catch {
      return null
    }
    if (!isObject(parsed) || parsed.version !== DOC_VERSION) return null
    parsed.groups = normalizeGroupColorHex(parsed.groups)
    const verdict = validateDoc(parsed)
    if (!verdict.ok) return null
    return parsed
  }

  /** Copy an untrusted file aside without deleting or moving the live file. */
  const copyToQuarantine = async () => {
    const target = await quarantinePath()
    try {
      await withRetries(() => copyFile(filePath, target))
      return target
    } catch {
      return null
    }
  }

  /**
   * Quarantine a bad live record and, when possible, replace it with the last
   * valid `.bak`. Copy-first recovery preserves the corrupt live file in place
   * until the validated `.bak` is atomically written with `skipBackup: true`,
   * so a restore write failure never leaves `filePath` as `ENOENT` and never
   * overwrites `.bak` with corrupt bytes.
   */
  const quarantineWithBackupRecovery = (reason, detail) => withManagedStorageWrite(filePath, async () => {
    const backup = await readBackupCandidate()
    if (backup === null) return await quarantine(reason, detail)
    const quarantinedTo = await copyToQuarantine()
    if (quarantinedTo === null) {
      return {
        kind: 'ok',
        doc: emptyDoc(),
        revision: 0,
        exists: false,
        warning: reason,
        detail: `${detail}; backup recovery skipped because the corrupt record could not be quarantined`,
        quarantinedTo: null,
        recoveredFrom: null,
      }
    }
    try {
      const persisted = await writeDoc(backup, backup.revision, { skipBackup: true })
      return {
        kind: 'ok',
        doc: persisted,
        revision: persisted.revision,
        exists: true,
        warning: 'recovered-backup',
        detail: `${detail}; restored ${backupPath} revision ${String(backup.revision)}`,
        quarantinedTo,
        recoveredFrom: backupPath,
      }
    } catch (error) {
      return {
        kind: 'ok',
        doc: emptyDoc(),
        revision: 0,
        exists: false,
        warning: reason,
        detail: `${detail}; backup recovery failed: ${errorMessage(error)}`,
        quarantinedTo,
        recoveredFrom: backupPath,
        recoveryFailed: true,
      }
    }
  })

  /** Read and classify the current file. Never mutates a trusted document. */
  const readState = async () => {
    let text
    try {
      text = await readFile(filePath, 'utf8')
    } catch (error) {
      if (error?.code === 'ENOENT') return { kind: 'ok', doc: emptyDoc(), revision: 0, exists: false }
      throw error
    }

    let parsed
    try {
      parsed = JSON.parse(text)
    } catch (error) {
      return await quarantineWithBackupRecovery('corrupt-file', `invalid JSON: ${errorMessage(error)}`)
    }
    if (!isObject(parsed)) {
      return await quarantineWithBackupRecovery('corrupt-file', 'document is not a JSON object')
    }
    if (typeof parsed.version === 'number' && parsed.version > DOC_VERSION) {
      return { kind: 'unsupported-version', version: parsed.version, path: filePath }
    }
    if (parsed.version !== DOC_VERSION) {
      return await quarantineWithBackupRecovery(
        'invalid-file',
        `version must be ${String(DOC_VERSION)} (got ${JSON.stringify(parsed.version)})`,
      )
    }
    // 0.2.7: a hand-edited valid custom hex (short/uppercase) is normalized to
    // the canonical lowercase #rrggbb before validation. Truly invalid values
    // (alpha, named colors, malformed strings) stay untouched and are rejected
    // below, preserving the existing quarantine policy.
    parsed.groups = normalizeGroupColorHex(parsed.groups)
    const verdict = validateDoc(parsed)
    if (!verdict.ok) {
      return await quarantineWithBackupRecovery('invalid-file', verdict.errors.join('; '))
    }
    return { kind: 'ok', doc: parsed, revision: parsed.revision, exists: true }
  }

  /**
   * Persist one validated document. The caller owns the revision decision.
   * @param {object} doc validated document
   * @param {number} revision host-owned revision to stamp
   * @param {{ skipBackup?: boolean, verifyRegistry?: () => Promise<(() => void) | undefined>, enterRename?: () => void }} [writeOptions]
   */
  const writeDoc = async (doc, revision, { skipBackup = false, verifyRegistry, enterRename } = {}) => {
    const persisted = {
      version: DOC_VERSION,
      revision,
      groups: doc.groups,
      ungrouped: doc.ungrouped,
    }
    await mkdir(directory, { recursive: true })
    const text = `${JSON.stringify(persisted, null, 2)}\n`
    const temporaryPath = temporaryPathForWrite(filePath)
    try {
      const handle = await open(temporaryPath, 'w')
      try {
        await handle.writeFile(text, 'utf8')
        await handle.sync()
      } finally {
        await handle.close()
      }
      if (!skipBackup && (await pathExists(filePath))) {
        if (verifyRegistry) {
          const check = await verifyRegistry()
          check?.()
        }
        await withRetries(() => copyFile(filePath, backupPath))
      }
      await withRetries(async () => {
        if (verifyRegistry) {
          const check = await verifyRegistry()
          check?.()
        }
        enterRename?.()
        await rename(temporaryPath, filePath)
      })
      await syncDirectory(directory)
    } catch (error) {
      await rm(temporaryPath, { force: true }).catch(() => undefined)
      throw error
    }
    return persisted
  }

  const validateForWrite = (doc) => {
    // The host owns `revision`: whatever the caller put in the document is
    // ignored (clients send it only as `baseRevision`). Validate the frozen
    // shape/invariants via the shared model on a revision-stamped candidate.
    const candidate = {
      version: isObject(doc) ? doc.version : undefined,
      revision: 0,
      groups: isObject(doc) ? normalizeGroupColorHex(doc.groups) : undefined,
      ungrouped: isObject(doc) ? doc.ungrouped : undefined,
    }
    const verdict = validateDoc(candidate)
    if (!verdict.ok) {
      return { ok: false, errors: verdict.errors, candidate }
    }
    // 0.4.0-beta.62 additive `archived`: missing validates, but every persisted
    // group is normalized to an explicit boolean (SPEC §3.3) like `color`.
    candidate.groups = normalizeGroupArchivedFlags(candidate.groups)
    return { ok: true, errors: [], candidate }
  }

  /**
   * Read and classify the current file without any side effect. This is the
   * read path for previews and health checks: it never takes the lock, never
   * writes, never quarantines and never creates the `.bak`/`.lock` family.
   * Genuine IO errors (not a missing file) still propagate.
   */
  const peekState = async () => {
    let text
    try {
      text = await readFile(filePath, 'utf8')
    } catch (error) {
      if (error?.code === 'ENOENT') return { kind: 'missing', detail: `${filePath} does not exist` }
      throw error
    }
    let parsed
    try {
      parsed = JSON.parse(text)
    } catch (error) {
      return { kind: 'corrupt', detail: `invalid JSON: ${errorMessage(error)}` }
    }
    if (!isObject(parsed)) return { kind: 'corrupt', detail: 'document is not a JSON object' }
    if (typeof parsed.version === 'number' && parsed.version > DOC_VERSION) {
      return {
        kind: 'unsupported-version',
        version: parsed.version,
        detail: `document version ${String(parsed.version)} is newer than ${String(DOC_VERSION)}`,
      }
    }
    if (parsed.version !== DOC_VERSION) {
      return {
        kind: 'invalid',
        detail: `version must be ${String(DOC_VERSION)} (got ${JSON.stringify(parsed.version)})`,
      }
    }
    parsed.groups = normalizeGroupColorHex(parsed.groups)
    const verdict = validateDoc(parsed)
    if (!verdict.ok) return { kind: 'invalid', detail: verdict.errors.join('; ') }
    return { kind: 'ok', doc: parsed, revision: parsed.revision, exists: true }
  }

  const validateCommit = (doc, current) => {
    const verdict = validateForWrite(inheritIncomingArchived(doc, current))
    if (!verdict.ok) return { kind: 'invalid', errors: verdict.errors }
    const violation = findArchiveViolation(current, verdict.candidate)
    if (violation !== null) {
      return {
        kind: 'archive-frozen',
        code: violation.code,
        groupId: violation.groupId,
        field: violation.field,
        message: violation.code,
      }
    }
    return { kind: 'ok', doc: verdict.candidate }
  }

  return {
    path: filePath,
    backupPath,

    /**
     * Read the current document. Serializes in-process via `enqueue` to
     * preserve same-tick read-your-own-writes, while skipping cross-process
     * `.lock` creation on clean reads and upgrading to `withLock(readState)`
     * only when healing/quarantine is needed.
     */
    load() {
      return enqueue(async () => {
        const peek = await peekState()
        if (peek.kind === 'ok') {
          return { kind: 'ok', doc: peek.doc, revision: peek.revision, exists: true }
        }
        if (peek.kind === 'missing') {
          return { kind: 'ok', doc: emptyDoc(), revision: 0, exists: false }
        }
        if (peek.kind === 'unsupported-version') {
          return { kind: 'unsupported-version', version: peek.version, path: filePath }
        }
        return await withLock(readState)
      })
    },

    /**
     * Read-only classification for previews and doctor/storage-health.
     * Returns `{kind:'ok', doc, revision, exists}` or
     * `{kind:'missing'|'corrupt'|'invalid'|'unsupported-version', detail}`.
     */
    peek() {
      return peekState()
    },

    /** Host-owned write: stamp revision = current + 1. */
    save(doc) {
      return withManagedStorageWrite(filePath, () => enqueue(() => withLock(async () => {
        const current = await readState()
        if (current.kind === 'unsupported-version') {
          throw Object.assign(new Error(`unsupported document version ${String(current.version)}`), {
            code: 'unsupported-version',
          })
        }
        const verdict = validateForWrite(doc)
        if (!verdict.ok) {
          throw Object.assign(new Error(verdict.errors.join('; ')), { code: 'invalid', errors: verdict.errors })
        }
        return await writeDoc(verdict.candidate, current.revision + 1)
      })))
    },

    /**
     * Compare-and-set commit: read, compare baseRevision, validate, write all
     * on the same serialized critical section. Optional `beforeWrite` runs
     * under the lock right before persisting and may return a rejection object
     * (e.g. `profile-changed` / `conflict`) to abort without writing.
     */
    commit(baseRevision, doc, commitOptions = {}) {
      const beforeWrite = typeof commitOptions?.beforeWrite === 'function' ? commitOptions.beforeWrite : null
      return withManagedStorageWrite(filePath, () => enqueue(() => withLock(async () => {
        const current = await readState()
        if (current.kind === 'unsupported-version') return current
        if (current.revision !== baseRevision) {
          return { kind: 'conflict', doc: current.doc, revision: current.revision }
        }
        const verdict = validateCommit(doc, current.doc)
        if (verdict.kind !== 'ok') return verdict
        if (beforeWrite !== null) {
          const rejected = await beforeWrite({ current, doc: verdict.doc })
          if (rejected != null) return rejected
        }
        const persisted = await writeDoc(verdict.doc, current.revision + 1)
        return { kind: 'ok', doc: persisted, revision: persisted.revision }
      })))
    },

    async commitOrganize({ baseRevision, baselineDigest, doc, allowMissing, verifyAdmission, verifyRegistry }) {
      let enteredRename = false
      let persisted
      try {
        // Admission stamps include already queued managed writes. From enqueue
        // onward only the registry stamp applies, since this CAS advances the
        // document stamp itself. The live document is checked under its lock.
        verifyAdmission()
        return await withManagedStorageWrite(filePath, () => enqueue(() => withLock(async () => {
          await verifyRegistry()
          const peek = await peekState()
          const current = peek.kind === 'ok' ? peek.doc : peek.kind === 'missing' && allowMissing ? emptyDoc() : null
          if (current === null) {
            return { kind: 'rejected', error: organizeFailure(409, 'organize-unavailable', { reason: 'profile-unavailable' }) }
          }
          if (current.revision !== baseRevision || organizeDocDigest(current) !== baselineDigest) {
            return { kind: 'conflict', revision: current.revision }
          }
          if (!Number.isSafeInteger(current.revision + 1)) return { kind: 'invalid' }
          const verdict = validateCommit(doc, current)
          if (verdict.kind !== 'ok') return verdict
          persisted = await writeDoc(verdict.doc, current.revision + 1, {
            verifyRegistry, enterRename: () => { enteredRename = true },
          })
          return { kind: 'ok', revision: persisted.revision }
        })))
      } catch (error) {
        if (persisted) return { kind: 'ok', revision: persisted.revision }
        if (enteredRename) return { kind: 'unknown' }
        return {
          kind: 'rejected',
          error: error?.code === 'organize-stale' || error?.code === 'organize-unavailable' || error?.code === 'organize-disabled'
            ? error : organizeFailure(503, 'organize-run-io'),
        }
      }
    },
  }
}
