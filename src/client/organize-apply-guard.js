/**
 * Cross-window organize storage guards (`COMMIT_GUARD_KEY`, `ADMISSION_GUARD_KEY`)
 * and pure Apply/Release settlement predicates.
 *
 * Self-contained utility module with zero controller back-references or shared
 * mutable context bags.
 */
import { API_ERRORS, isOrganizePreviewState } from './api.js'

export const COMMIT_GUARD_KEY = 'dsh-session-grove.organize.commit.v1'
export const ADMISSION_GUARD_KEY = 'dsh-session-grove.organize.admission.v1'
export const WORK_STATES = new Set(['queued', 'running', 'cancelling'])
const WRITE_ACK_TIMEOUT = 15000

export const isLive = (run) => WORK_STATES.has(run.state) || isOrganizePreviewState(run.state)
export const isSuccess = (run) => run?.state === 'closed' && run.applyOutcome === 'success'

export const sameRun = (left, right) => right != null && left?.profileId === right.profileId && left?.runId === right.runId
export const sameTarget = (left, right) => sameRun(left, right) && left.hostEpoch === right.hostEpoch
export const allowsPlan = (run, planId) => run?.planId === undefined || run.planId === planId
export const samePreviewVersion = (left, right) => left.state === right.state &&
  left.draftRevision === right.draftRevision && left.applyRevision === right.applyRevision
export const sameApplyPreview = (left, right) => sameTarget(left, right) && samePreviewVersion(left, right) &&
  left.attemptId === right.attemptId && left.applyOutcome === right.applyOutcome

export const matchesReleasePreview = (request, run) => sameTarget(request.target, run) &&
  run.planId === request.planId && samePreviewVersion(request.target, run)

// The closed snapshot retains the release source encoded by organizeStop's ACK.
export const matchesReleaseTerminal = (target, run) => {
  if (run.draftRevision !== target.draftRevision || run.applyRevision !== target.applyRevision) return false
  if (target.state === 'preview-unsaved') return run.applyOutcome === undefined
  if (target.state === 'apply-unknown') return run.applyOutcome === 'unknown'
  return target.state === 'ready' && (run.applyOutcome === undefined || run.applyOutcome === 'rejected')
}

export const rejectedPreview = (run) => (run?.state === 'ready' || run?.state === 'applying') &&
  run.applyOutcome === 'rejected'

export const sameRejectedAttempt = (rejection, run) => rejection !== null && rejectedPreview(run) &&
  sameTarget(rejection, run) && (rejection.planId === undefined || allowsPlan(run, rejection.planId)) &&
  run.attemptId === rejection.attemptId && run.applyRevision === rejection.applyRevision

export const matchesAttempt = (input, receipt) => sameRun(input, receipt) &&
  input.planId === receipt.planId && input.attemptId === receipt.attemptId &&
  input.draftRevision === receipt.draftRevision && input.baseRevision === receipt.baseRevision

export const applyPredecessor = ({ input, readyAttemptId }, observed) => observed?.applyRevision === input.applyRevision && (
  observed.state === 'ready' && observed.attemptId === readyAttemptId ||
  observed.state === 'applying' && observed.applyOutcome === 'applying' &&
    observed.attemptId === input.attemptId && observed.draftRevision === input.draftRevision
)

export const canAcceptDirectReceipt = ({ attempt, observed, inView }) => {
  if (!inView) return false
  const { input } = attempt
  if (applyPredecessor(attempt, observed)) return observed.draftRevision <= input.draftRevision
  return (isSuccess(observed) || observed?.state === 'apply-unknown') &&
    observed.applyRevision === input.applyRevision && observed.attemptId === input.attemptId &&
    observed.draftRevision === input.draftRevision
}

export const canAcceptDirectRejection = ({ attempt, reply, observed, draft }) => {
  if (!applyPredecessor(attempt, observed)) return false
  if (observed.state === 'applying') return true
  const { input } = attempt
  if (observed.draftRevision > input.draftRevision) {
    // Status may see the intervening draft before it sees the rejected Apply revision.
    return reply.code === API_ERRORS.ORGANIZE_DRAFT_CONFLICT && observed.draftRevision <= reply.draftRevision
  }
  return sameTarget(draft?.target, observed) && draft.applyRevision === input.applyRevision &&
    draft.revision === input.draftRevision
}

export const rejectedAfter = (input, run) => rejectedPreview(run) && sameTarget(input, run) &&
  (input.planId === undefined || allowsPlan(run, input.planId)) &&
  run.attemptId === input.attemptId && run.applyRevision === input.applyRevision + 1

export const awaitWrite = async (timers, write) => {
  let timeout
  try {
    const expired = new Promise((resolve) => {
      timeout = timers.setTimeout(() => resolve({ ok: false, code: API_ERRORS.NETWORK }), WRITE_ACK_TIMEOUT)
      timeout?.unref?.()
    })
    return await Promise.race([write(), expired])
  } catch {
    return { ok: false, code: API_ERRORS.NETWORK }
  } finally {
    if (timeout != null) timers.clearTimeout(timeout)
  }
}

export const readErrorDetail = ({ code, status }) => ({
  code,
  key: code === API_ERRORS.ORGANIZE_CLIENT_REFRESH_REQUIRED || code === API_ERRORS.NOT_JSON && status === 404
    ? 'organize.run.refreshRequired' : 'organize.run.statusUnavailable',
})

export const definitiveRejection = (reply) => reply?.ok === false && (
  (reply.status === 403 && reply.code === API_ERRORS.ORGANIZE_DISABLED) ||
  (reply.status === 422 && reply.code === API_ERRORS.ORGANIZE_INVALID) ||
  (reply.status === 409 && [API_ERRORS.ORGANIZE_RUN_BUSY, API_ERRORS.ORGANIZE_ADMISSION_EXPIRED,
    API_ERRORS.ORGANIZE_STALE, API_ERRORS.ORGANIZE_UNAVAILABLE, 'organize-run-conflict'].includes(reply.code))
)

export const baselineDigest = async (canonical) => {
  try {
    const hash = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonical))
    return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, '0')).join('')
  } catch { return null }
}

const readMarker = (storage, key) => {
  try {
    const marker = JSON.parse(storage?.getItem?.(key) ?? 'null')
    return typeof marker?.runId === 'string' && marker.runId.length > 0 && marker.runId.length <= 128 &&
      typeof marker.profileId === 'string' && marker.profileId.length > 0 && marker.profileId.length <= 128 ? marker : null
  } catch { return null }
}

const markStorage = (storage, key, { profileId, runId, input }) => {
  try { storage?.setItem?.(key, JSON.stringify({ profileId, runId, ...(input ? { input } : {}) })) } catch { /* in-memory fence remains */ }
}

const unmarkStorage = (storage, key, run) => {
  if (!sameRun(readMarker(storage, key), run)) return
  try { storage?.removeItem?.(key) } catch { /* fail closed */ }
}

const parseCommitInput = (marker) => {
  const input = marker?.input
  if (!sameRun(marker, input) || !input || !['runId', 'planId', 'hostEpoch', 'attemptId']
    .every((key) => typeof input[key] === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(input[key])) ||
    !['draftRevision', 'baseRevision', 'applyRevision'].every((key) => Number.isSafeInteger(input[key]) && input[key] >= 0)) return null
  return Object.freeze({ ...input })
}

/**
 * Create cross-window storage guards for organize admission & commit markers.
 *
 * @param {{ storage?: Storage | null, now?: () => number }} [options]
 */
export const createOrganizeStorageGuards = ({ storage = null, now = () => Date.now() } = {}) => {
  let lastWriteAt = null

  const readAdmission = () => readMarker(storage, ADMISSION_GUARD_KEY)
  const markAdmission = (input) => {
    lastWriteAt = now()
    markStorage(storage, ADMISSION_GUARD_KEY, input)
  }
  const unmarkAdmission = (run) => unmarkStorage(storage, ADMISSION_GUARD_KEY, run)
  const hasAdmissionBarrier = (profileId) => readAdmission()?.profileId === profileId
  const hasAnyAdmissionMarker = () => readAdmission() !== null

  const readCommit = () => readMarker(storage, COMMIT_GUARD_KEY)
  const markCommit = (input) => {
    lastWriteAt = now()
    markStorage(storage, COMMIT_GUARD_KEY, { ...input, input })
  }
  const clearCommit = (run, exact = false) => {
    const marker = readCommit()
    if (sameRun(marker, run) && (marker.input?.planId === undefined || allowsPlan(run, marker.input.planId)) &&
        (!exact || marker.input?.attemptId === run.attemptId)) {
      unmarkStorage(storage, COMMIT_GUARD_KEY, run)
    }
  }
  const hasCommitMarker = (profileId) => readCommit()?.profileId === profileId
  const isCommitGuarded = (run) => sameRun(readCommit(), run)

  const isGuardStorageEvent = (event) =>
    event.key === ADMISSION_GUARD_KEY || event.key === COMMIT_GUARD_KEY || event.key === null

  return {
    readAdmission,
    markAdmission,
    unmarkAdmission,
    hasAdmissionBarrier,
    hasAnyAdmissionMarker,
    readCommit,
    markCommit,
    clearCommit,
    hasCommitMarker,
    isCommitGuarded,
    parseCommitInput,
    isGuardStorageEvent,
    get lastWriteAt() { return lastWriteAt },
  }
}
