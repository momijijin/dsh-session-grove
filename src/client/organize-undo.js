/**
 * Smart-organize undo snapshot (spec §3.11).
 *
 * Module-scoped memory only: one snapshot is kept at a time, a new run replaces
 * it, and a reload loses it. Availability is deliberately strict — the same
 * profile, no optimistic write in flight, the store revision still equal to the
 * committed apply revision and a ready document — because undo rewrites the
 * whole doc instead of reversing single operations.
 *
 * Undo uses the strict CAS envelope and verifies that the confirmed document
 * equals the saved baseline apart from its new revision.
 */
import { docEqualsIgnoringRevision } from '../core/organize-apply.js'

const coded = (code) => {
  const error = new Error(code)
  error.code = code
  return error
}

const isRevision = (value) => Number.isInteger(value) && value >= 0

/**
 * Create the undo store.
 *
 * @param {{ now?: () => number }} [options]
 */
const createUndoStore = ({ now = () => Date.now() } = {}) => {
  /** @type {{profileId: string, beforeDoc: object, beforeRevision: number, afterRevision: number, runId: string|null, createdAt: number} | null} */
  let entry = null
  let inFlight = false

  /**
   * Capture the pre-apply baseline. Callers must pass the doc/revision read
   * **after** the optimistic queue was flushed and **before** the apply commit
   * (spec §3.11 N1); a later read would be the post-commit doc.
   */
  const capture = (value) => {
    if (!value || typeof value !== 'object') return false
    const { profileId, beforeDoc, beforeRevision, afterRevision, runId = null } = value
    if (typeof profileId !== 'string' || profileId === '') return false
    if (!beforeDoc || typeof beforeDoc !== 'object' || Array.isArray(beforeDoc)) return false
    if (!isRevision(beforeRevision) || !isRevision(afterRevision)) return false
    if (afterRevision <= beforeRevision) return false
    entry = {
      profileId,
      beforeDoc,
      beforeRevision,
      afterRevision,
      runId: typeof runId === 'string' && runId !== '' ? runId : null,
      createdAt: now(),
    }
    return true
  }

  /**
   * Availability reasons: `empty`, `profile`, `optimistic`, `revision`,
   * `docState`. The UI keeps the row visible and explains the reason through
   * `organize.undoUnavailable`.
   */
  const available = ({ profileId, optimistic, revision, docState } = {}) => {
    if (entry === null) return { available: false, reason: 'empty' }
    if (inFlight) return { available: false, reason: 'pending' }
    if (entry.unknown) return { available: false, reason: 'unknown' }
    if (entry.profileId !== profileId) return { available: false, reason: 'profile' }
    if (optimistic === true) return { available: false, reason: 'optimistic' }
    if (revision !== entry.afterRevision) return { available: false, reason: 'revision' }
    if (docState !== 'ready') return { available: false, reason: 'docState' }
    return { available: true, reason: null }
  }

  /**
   * Undo the last apply through the strict commit path.
   *
   * @param {{
   *   commit: (updater: (doc: object) => object) => Promise<object>,
   *   profileId: string,
   *   profileStamp?: () => string,
   *   snapshot: {revision: number, optimistic: boolean, docState: string},
   * }} deps
   * @returns {Promise<{ok: boolean, code?: string, reason?: string, doc?: object, revision?: number}>}
   */
  const undo = async ({ commit, profileId, profileStamp = () => profileId, snapshot } = {}) => {
    const state = available({ profileId, optimistic: snapshot?.optimistic === true, revision: snapshot?.revision, docState: snapshot?.docState })
    if (!state.available) return { ok: false, code: 'organize-undo-unavailable', reason: state.reason }
    if (typeof commit !== 'function') return { ok: false, code: 'organize-undo-failed' }
    const target = entry
    const stamp = profileStamp()
    let attempted = false
    const unknown = () => {
      target.unknown = true
      return { ok: false, code: 'organize-undo-unknown' }
    }
    inFlight = true
    try {
      const committed = await commit((latest) => {
        if (entry !== target || target.profileId !== profileId || profileStamp() !== stamp ||
            !latest || latest.revision !== target.afterRevision) throw coded('organize-stale')
        attempted = true
        return target.beforeDoc
      }, { rejectConflict: true })
      if (!attempted || !committed || committed.revision !== target.afterRevision + 1 ||
          !docEqualsIgnoringRevision(committed, target.beforeDoc)) return unknown()
      if (entry === target) entry = null
      return { ok: true, doc: committed, revision: committed.revision }
    } catch (error) {
      if (attempted && error?.definitive !== true) return unknown()
      return { ok: false, code: error?.code === 'organize-stale' ? 'organize-stale' : 'organize-undo-failed' }
    } finally {
      inFlight = false
    }
  }

  /** Drop the snapshot (next organize run starts, profile epoch, dispose). */
  const clear = () => {
    entry = null
  }

  /** Read-only view for the done page and the menu tooltip. */
  const getSnapshot = () => (entry === null ? null : { ...entry })

  return { capture, available, undo, clear, getSnapshot }
}

// Re-export form keeps the dead-export guard scoped to declaration lines.
export { createUndoStore }
