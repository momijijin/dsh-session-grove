/**
 * Cross-window admission/commit guard markers, pure Apply settlement rules,
 * and Apply lifecycle coordination for the smart-organize controller.
 */
import { API_ERRORS, isOrganizePreviewState, isOrganizeReceiptResult } from './api.js'
import { copyDraftEdits, sameDraftEdits } from './organize-draft.js'
import { isOrganizeRunSnapshot } from './organize-run-observer.js'

export const COMMIT_GUARD_KEY = 'dsh-session-grove.organize.commit.v1'
export const ADMISSION_GUARD_KEY = 'dsh-session-grove.organize.admission.v1'
export const WORK_STATES = new Set(['queued', 'running', 'cancelling'])
const WRITE_ACK_TIMEOUT = 15000

export const isLive = (run) => WORK_STATES.has(run.state) || isOrganizePreviewState(run.state)
export const isSuccess = (run) => run?.state === 'closed' && run.applyOutcome === 'success'

export const sameRun = (left, right) => right != null && left?.profileId === right.profileId && left?.runId === right.runId
export const sameTarget = (left, right) => sameRun(left, right) && left.hostEpoch === right.hostEpoch
export const allowsPlan = (run, planId) => run?.planId === undefined || run.planId === planId
const samePreviewVersion = (left, right) => left.state === right.state &&
  left.draftRevision === right.draftRevision && left.applyRevision === right.applyRevision
const sameApplyPreview = (left, right) => sameTarget(left, right) && samePreviewVersion(left, right) &&
  left.attemptId === right.attemptId && left.applyOutcome === right.applyOutcome

export const readMarker = (storage, key) => {
  try {
    const marker = JSON.parse(storage?.getItem?.(key) ?? 'null')
    return typeof marker?.runId === 'string' && marker.runId.length > 0 && marker.runId.length <= 128 &&
      typeof marker.profileId === 'string' && marker.profileId.length > 0 && marker.profileId.length <= 128 ? marker : null
  } catch { return null }
}

export const markStorage = (storage, key, { profileId, runId, input }) => {
  try { storage?.setItem?.(key, JSON.stringify({ profileId, runId, ...(input ? { input } : {}) })) } catch { /* in-memory fence remains */ }
}

export const unmarkStorage = (storage, key, run) => {
  if (!sameRun(readMarker(storage, key), run)) return
  try { storage?.removeItem?.(key) } catch { /* fail closed */ }
}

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

const matchesReleasePreview = (request, run) => sameTarget(request.target, run) &&
  run.planId === request.planId && samePreviewVersion(request.target, run)

// The closed snapshot retains the release source encoded by organizeStop's ACK.
const matchesReleaseTerminal = (target, run) => {
  if (run.draftRevision !== target.draftRevision || run.applyRevision !== target.applyRevision) return false
  if (target.state === 'preview-unsaved') return run.applyOutcome === undefined
  if (target.state === 'apply-unknown') return run.applyOutcome === 'unknown'
  return target.state === 'ready' && (run.applyOutcome === undefined || run.applyOutcome === 'rejected')
}

const rejectedPreview = (run) => (run?.state === 'ready' || run?.state === 'applying') &&
  run.applyOutcome === 'rejected'

const sameRejectedAttempt = (rejection, run) => rejection !== null && rejectedPreview(run) &&
  sameTarget(rejection, run) && (rejection.planId === undefined || allowsPlan(run, rejection.planId)) &&
  run.attemptId === rejection.attemptId && run.applyRevision === rejection.applyRevision

const matchesAttempt = (input, receipt) => sameRun(input, receipt) &&
  input.planId === receipt.planId && input.attemptId === receipt.attemptId &&
  input.draftRevision === receipt.draftRevision && input.baseRevision === receipt.baseRevision

const applyPredecessor = ({ input, readyAttemptId }, observed) => observed?.applyRevision === input.applyRevision && (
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

const baselineDigest = async (canonical) => {
  try {
    const hash = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonical))
    return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, '0')).join('')
  } catch { return null }
}

/**
 * Create the Apply guard, cross-window marker fence, and Apply settlement coordinator.
 */
export const createOrganizeApplyGuard = (ctx) => {
  const pendingApplies = new Map()
  let preparingApply = false
  let applyFailure = null
  let applyRejection = null
  let applyResultIssue = null
  let observedUnknownApply = null
  let committedRun = null
  let stopPending = null
  let stopError = null
  let releaseProof = null
  let releaseRetry = null
  let releaseMayClose = false

  const currentApply = () => pendingApplies.get(ctx.profileIdOf())

  const hasReceiptFor = (run) => sameRun(committedRun, run) && allowsPlan(run, committedRun.planId) &&
    committedRun.attemptId === run.attemptId && committedRun.draftRevision === run.draftRevision

  const hasMatchingReceipt = () => ctx.getState() === 'done' && hasReceiptFor(ctx.getObserved())

  const guarded = (run) => sameRun(currentApply()?.input, run) || sameRun(readMarker(ctx.storage, COMMIT_GUARD_KEY), run)

  const guardCommit = (input) => {
    markStorage(ctx.storage, COMMIT_GUARD_KEY, { ...input, input })
  }

  const clearCommitGuard = (run, exact = false) => {
    const marker = readMarker(ctx.storage, COMMIT_GUARD_KEY)
    if (sameRun(marker, run) && (marker.input?.planId === undefined || allowsPlan(run, marker.input.planId)) &&
        (!exact || marker.input?.attemptId === run.attemptId)) unmarkStorage(ctx.storage, COMMIT_GUARD_KEY, run)
  }

  const restoreApplyMarker = (marker) => {
    const input = marker?.input
    if (!sameRun(marker, input) || !input || !['runId', 'planId', 'hostEpoch', 'attemptId']
      .every((key) => typeof input[key] === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(input[key])) ||
      !['draftRevision', 'baseRevision', 'applyRevision'].every((key) => Number.isSafeInteger(input[key]) && input[key] >= 0)) return
    pendingApplies.set(input.profileId, { input: Object.freeze({ ...input }), posting: false, uncertain: true })
  }

  const applyingLocally = () => {
    const attempt = currentApply()
    return preparingApply || sameTarget(attempt?.input, ctx.getObserved()) && !attempt.hostUnknown &&
      (attempt.posting || attempt.accepted)
  }

  const rejectedApplySettling = () => applyRejection !== null && !applyRejection.settled &&
    (applyRejection.awaitingStatus || sameRejectedAttempt(applyRejection, ctx.getObserved()))

  const applyErrorDetail = (key, params = null) => ({
    code: 'organize-apply-failed',
    key,
    params,
    stage: 'apply',
    elapsedMs: ctx.getStartedAt() === null ? null : Math.max(0, ctx.now() - ctx.getStartedAt()),
  })

  const applyError = (key) => {
    const detail = applyErrorDetail(key)
    ctx.setError(detail)
    ctx.reportOrganizeError(detail)
    ctx.setState(ctx.getPlan() ? 'ready' : 'failed')
    ctx.publish()
    return false
  }

  const canDiscardGuardedPreview = () => {
    const observed = ctx.getObserved()
    const plan = ctx.getPlan()
    if (observed.state === 'apply-unknown') return true
    const pending = currentApply()?.input
    const input = sameRun(pending, observed) ? pending : readMarker(ctx.storage, COMMIT_GUARD_KEY)?.input
    // A new epoch fences the old request. Ready still provides no outcome for it.
    return observed.state === 'ready' && sameRun(input, observed) &&
      typeof input.hostEpoch === 'string' && input.hostEpoch !== observed.hostEpoch &&
      input.planId === plan?.planId && input.baseRevision === plan?.snapshot?.docRevision
  }

  const unknownCloseProof = () => {
    const state = ctx.getState()
    const observed = ctx.getObserved()
    const plan = ctx.getPlan()
    const draft = ctx.getDraft()
    if (!ctx.isOpened() || ctx.isDisposed() || ctx.getViewStamp() !== ctx.profileStamp() || ctx.isCheckingRun() ||
        state === 'applying' || state === 'done' || applyingLocally() ||
        ctx.isDeferring() || ctx.getDraftRetry() || stopPending) return null
    const exactResult = plan?.planId && sameApplyPreview(draft?.target, observed) && allowsPlan(observed, plan.planId) &&
      draft.revision === observed.draftRevision && draft.applyRevision === observed.applyRevision
    if (observed?.state === 'apply-unknown' && observed.applyOutcome === 'unknown') {
      // Status can prove Unknown before Result supplies the preview, or when Result is denied.
      const planId = observed.planId ?? (exactResult ? plan.planId : null)
      return planId ? { planId, attempt: null } : null
    }
    if (state !== 'ready' || !exactResult || observed.state !== 'ready') return null
    const attempt = currentApply()
    const input = attempt?.input
    // The exact Result is bound to the current epoch. The Apply intent can
    // still protect that same durable preview after a host restart.
    return sameRun(input, observed) && observed.attemptId !== input.attemptId &&
      !attempt.posting && (attempt.uncertain || attempt.hostUnknown) &&
      input.planId === plan.planId && input.baseRevision === plan.snapshot?.docRevision &&
      input.draftRevision === observed.draftRevision && input.applyRevision === observed.applyRevision
      ? { planId: plan.planId, attempt } : null
  }

  const eligibleDetach = (request) => {
    if (!ctx.stillCurrent(request.token, request.stamp) || !sameApplyPreview(request.target, ctx.getObserved())) return false
    const proof = unknownCloseProof()
    return proof !== null && request.planId === proof.planId && request.attempt === proof.attempt
  }

  const refreshGroups = async () => {
    if (typeof ctx.refreshDocument !== 'function') return false
    try { await ctx.refreshDocument(); return true } catch { return false }
  }

  const retireApply = (run, exact = false) => {
    const pending = pendingApplies.get(run.profileId)
    if (sameRun(pending?.input, run) && allowsPlan(run, pending.input.planId) &&
        (!exact || pending.input.attemptId === run.attemptId)) {
      pendingApplies.delete(run.profileId)
    }
    clearCommitGuard(run, exact)
  }

  const consumeReceipt = (receipt) => {
    const attempt = currentApply()
    const own = attempt && matchesAttempt(attempt.input, receipt)
    if (sameRun(observedUnknownApply, receipt)) observedUnknownApply = null
    if (hasReceiptFor(receipt)) {
      if (ctx.getState() !== 'done') {
        ctx.restoreCommittedReceipt(committedRun)
        ctx.publish()
      }
      return committedRun.refreshed
    }
    const stamp = ctx.profileStamp()
    retireApply(receipt)
    ctx.undo?.clear?.()
    const current = ctx.storeSnapshot()
    if (own && attempt.stamp === stamp && attempt.before && attempt.digest === receipt.baselineDigest &&
        current.revision <= receipt.afterRevision) {
      ctx.undo?.capture?.({
        profileId: receipt.profileId, beforeDoc: attempt.before, beforeRevision: receipt.baseRevision,
        afterRevision: receipt.afterRevision, runId: receipt.runId,
      })
    }
    applyFailure = null
    applyRejection = null
    applyResultIssue = null
    ctx.commitDoneState(receipt)
    const completed = { ...receipt, stamp, applied: receipt.applied, skipped: receipt.skipped, undoOutcome: null, refreshed: null }
    committedRun = completed
    ctx.releaseLock()
    completed.refreshed = refreshGroups()
    if (own) attempt.completed = completed.refreshed
    ctx.publish()
    return completed.refreshed
  }

  const unknownResultError = () => {
    // Keep the snapshot error used by the existing read-only close flow.
    const issue = applyResultIssue?.error
    return ctx.getObserved()?.state === 'apply-unknown' && issue?.key === 'organize.run.statusUnavailable'
      ? { ...issue, stage: 'preview' } : null
  }

  const inApplyView = (attempt) => {
    const observed = ctx.getObserved()
    const plan = ctx.getPlan()
    return Boolean(attempt && ctx.stillCurrent(attempt.token, ctx.getViewStamp()) &&
      attempt.input.profileId === ctx.profileIdOf() && sameTarget(attempt.input, observed) &&
      allowsPlan(observed, attempt.input.planId) && (plan === null || plan.planId === attempt.input.planId))
  }

  const updateApplyRejection = (previous, pending) => {
    const run = ctx.getObserved()
    const draft = ctx.getDraft()
    const plan = ctx.getPlan()
    const retained = applyRejection
    const fromRequest = inApplyView(pending) && rejectedAfter(pending.input, run)
    if (sameRejectedAttempt(retained, run)) {
      retained.planId ??= run.planId
      if (retained.draftRevision !== run.draftRevision) {
        if (retained.settled) {
          applyRejection = null
          return
        }
        // Keep waiting for Result, but withdraw details from the old draft.
        retained.failure = run.state === 'applying' ? applyErrorDetail('organize.failed.body') : null
        retained.attempt = null
        retained.draftRevision = run.draftRevision
      }
      if (retained.awaitingStatus) retained.attempt = null
      retained.awaitingStatus = false
      return
    }
    if (retained?.awaitingStatus && inApplyView(retained.attempt) && applyPredecessor(retained.attempt, run)) return
    applyRejection = null
    if (!rejectedPreview(run) || run.state !== 'applying' && !fromRequest &&
        !(previous && ['applying', 'apply-unknown'].includes(previous.state) && rejectedAfter(previous, run))) return
    const planId = run.planId ?? (fromRequest ? pending.input.planId : sameTarget(draft?.target, run) ? plan?.planId : undefined)
    applyRejection = {
      ...run, planId, attempt: fromRequest ? pending : null, awaitingStatus: false,
      settled: false,
      failure: applyErrorDetail('organize.failed.body'),
    }
    ctx.setError(null)
  }

  const updateApplyResultIssue = (update) => {
    const run = ctx.getObserved()
    const draft = ctx.getDraft()
    const plan = ctx.getPlan()
    const pending = currentApply()?.input
    const guardedReady = run?.state === 'ready' && guarded(run)
    const local = guardedReady && sameRun(pending, run) && allowsPlan(run, pending.planId) &&
      pending.applyRevision === run.applyRevision ? pending : null
    const rejection = applyRejection
    const applies = Boolean(run && (guardedReady || rejection || run.state === 'applying' ||
      run.state === 'apply-unknown' || isSuccess(run)))
    if (!applies || update.result) {
      applyResultIssue = null
      return applies
    }
    const planId = run.planId ?? rejection?.planId ?? local?.planId ??
      (sameTarget(draft?.target, run) ? plan?.planId : undefined)
    const attemptId = rejection?.attemptId ?? local?.attemptId ?? run.attemptId
    const applyRevision = rejection ? rejection.applyRevision - 1 : local?.applyRevision ?? run.applyRevision
    if (applyResultIssue && (!sameTarget(applyResultIssue.run, run) || applyResultIssue.attemptId !== attemptId ||
        applyResultIssue.run.draftRevision !== run.draftRevision ||
        applyResultIssue.applyRevision !== applyRevision ||
        applyResultIssue.planId !== undefined && planId !== undefined && applyResultIssue.planId !== planId)) {
      applyResultIssue = null
    }
    if (update.resultError) {
      applyResultIssue = { run, planId, attemptId, applyRevision, error: readErrorDetail(update.resultError) }
      const currentError = ctx.getError()
      if (currentError?.stage === 'preview' && currentError.key === 'organize.run.statusUnavailable') ctx.setError(null)
    }
    return true
  }

  const acceptApplyRejection = (attempt, reply, predecessor) => {
    const { input } = attempt
    const draft = ctx.getDraft()
    const observed = ctx.getObserved()
    const draftRevision = reply.draftRevision ?? input.draftRevision
    if (predecessor) {
      // The ACK proves no write. Only matching Status and Result authorize the preview.
      applyRejection = {
        ...input, applyRevision: reply.applyRevision, draftRevision, attempt, awaitingStatus: true, settled: false,
      }
      ctx.setState('applying')
      ctx.setError(null)
    } else {
      if (applyRejection?.attempt !== attempt || !sameRejectedAttempt(applyRejection, observed) ||
          applyRejection.draftRevision !== draftRevision || draft?.revision > draftRevision) return false
      applyRejection.attempt = null
    }

    applyFailure = { ...input, nextRevision: reply.applyRevision, docRevision: reply.docRevision }
    const stale = reply.code === API_ERRORS.ORGANIZE_STALE
    if (predecessor && stale && draft) {
      draft.editable = false
      draft.code = API_ERRORS.ORGANIZE_STALE
    }
    const failure = applyErrorDetail(stale ? 'organize.apply.stale' : 'organize.failed.body',
      reply.reason ? { reason: reply.reason } : null)
    applyRejection.failure = failure
    ctx.reportOrganizeError(failure)
    ctx.publish()
    if (stale) void refreshGroups()
    if (predecessor) ctx.getObserver().refresh({ result: true })
    return false
  }

  const canRetryApply = () => {
    const attempt = currentApply()
    const observed = ctx.getObserved()
    const plan = ctx.getPlan()
    return Boolean(attempt?.uncertain && !attempt.posting && !attempt.accepted && !attempt.hostUnknown &&
      sameTarget(attempt.input, observed) && allowsPlan(observed, attempt.input.planId) &&
      (plan === null || plan.planId === attempt.input.planId) &&
      observed.state === 'ready' && observed.applyRevision === attempt.input.applyRevision &&
      !ctx.getStatusError() && ctx.getConnection() === 'connected' && !stopPending && !ctx.getCancelPrompt() &&
      !ctx.getLockAttempt() && ctx.lockSnapshot()?.other !== true)
  }

  const sendApply = async (attempt) => {
    const reply = await awaitWrite(ctx.timers, () => ctx.api.organizeApply(attempt.input))
    attempt.posting = false
    if (attempt.completed) {
      await attempt.completed
      return true
    }
    if (ctx.isDisposed()) return false
    const { input } = attempt
    const observed = ctx.getObserved()
    const plan = ctx.getPlan()
    const pending = pendingApplies.get(input.profileId) === attempt
    const rejected = reply?.ok === false && reply.applyOutcome === 'rejected' &&
      reply.attemptId === input.attemptId && reply.applyRevision === input.applyRevision + 1
    if (rejected) {
      const inView = inApplyView(attempt)
      const predecessor = pending && inView && canAcceptDirectRejection({ attempt, reply, observed, draft: ctx.getDraft() })
      if (pending) retireApply(input, true)
      return inView ? acceptApplyRejection(attempt, reply, predecessor) : false
    }
    if (!pending) return false
    const inView = ctx.isOpened() && ctx.profileStamp() === ctx.getViewStamp() && input.profileId === ctx.profileIdOf() &&
      sameTarget(input, observed) && allowsPlan(observed, input.planId) && (plan === null || plan.planId === input.planId)
    if (reply?.status === 200 && isOrganizeReceiptResult(reply, input) && matchesAttempt(input, reply.receipt)) {
      if (canAcceptDirectReceipt({ attempt, observed, inView: inApplyView(attempt) })) {
        await consumeReceipt(reply.receipt)
        ctx.getObserver().refresh()
      }
      return true
    }

    const accepted = reply?.ok === true && reply.status === 202 && isOrganizeRunSnapshot(reply.run) &&
      sameTarget(input, reply.run) && allowsPlan(reply.run, input.planId) && reply.run.attemptId === input.attemptId &&
      reply.run.draftRevision === input.draftRevision && reply.run.applyRevision === input.applyRevision &&
      reply.run.state === 'applying' && reply.run.applyOutcome === 'applying'
    attempt.accepted ||= accepted
    attempt.hostUnknown ||= reply?.applyOutcome === 'unknown' && reply.attemptId === input.attemptId &&
      reply.applyRevision === input.applyRevision
    attempt.uncertain = !attempt.accepted
    if (!inView) return false
    if (!applyingLocally() && observed?.state !== 'applying') {
      applyError('organize.apply.unknown')
      if (ctx.ownsEditor()) ctx.setLockPhase('preview')
    }
    ctx.getObserver().refresh()
    return false
  }

  const retryApply = async () => {
    if (!canRetryApply()) return false
    const attempt = currentApply()
    if (!ctx.ownsEditor() && !await ctx.acquireLock(ctx.getRunToken(), ctx.profileStamp(), ctx.profileIdOf())) return false
    if (attempt !== currentApply() || !canRetryApply() || !ctx.ownsEditor()) return false
    attempt.readyAttemptId = ctx.getObserved().attemptId
    ctx.setLockPhase('applying')
    attempt.token = ctx.getRunToken()
    attempt.posting = true
    ctx.setState('applying')
    ctx.publish()
    return sendApply(attempt)
  }

  const apply = async () => {
    if (!ctx.canApplyState() || typeof ctx.flush !== 'function' || typeof ctx.api?.organizeApply !== 'function') return false
    const token = ctx.nextRunToken()
    const stamp = ctx.profileStamp()
    const targetDraft = ctx.getDraft()
    const identity = ctx.draftSync.draftIdentity()
    const baseRevision = ctx.getPlan().snapshot.docRevision
    const { applyRevision, flight } = targetDraft
    const shown = copyDraftEdits({ items: ctx.getItems(), groups: ctx.getGroups() })
    const edits = ctx.draftSync.localEdits()
    const canonical = ctx.canonicalGroupDoc(ctx.storeSnapshot().doc)
    let draftRevision = targetDraft.revision
    let savedEdits = copyDraftEdits(targetDraft.edits)
    const current = () => ctx.stillCurrent(token, stamp)
    const samePreview = () => {
      const observed = ctx.getObserved()
      const plan = ctx.getPlan()
      return current() && ctx.getDraft() === targetDraft && sameTarget(identity, observed) &&
        observed.state === 'ready' && (observed.planId === undefined || observed.planId === identity.planId) &&
        plan?.planId === identity.planId && plan.snapshot.docRevision === baseRevision
    }
    const matchesDraft = () => {
      const observed = ctx.getObserved()
      const draft = ctx.getDraft()
      return samePreview() && ctx.draftSync.hasDraftAuthority() && !draft.error &&
        !ctx.getStatusError() && ctx.getConnection() === 'connected' && ctx.ownsEditor() && !guarded(observed) &&
        draft.applyRevision === applyRevision && draft.revision === draftRevision &&
        sameDraftEdits(draft.edits, savedEdits) && sameDraftEdits({ items: ctx.getItems(), groups: ctx.getGroups() }, shown)
    }
    const acceptSave = (save) => {
      if (!save.confirmed || save.input.draftRevision !== draftRevision) return false
      draftRevision += 1
      savedEdits = save.input.edits
      return true
    }
    const saveFailed = () => samePreview() && ctx.getDraft().error ? applyError('organize.failed.body') : false
    const baselineReady = (snapshot) => snapshot.docState === 'ready' && !snapshot.optimistic &&
      snapshot.revision === baseRevision && snapshot.doc?.revision === baseRevision &&
      ctx.canonicalGroupDoc(snapshot.doc) === canonical
    preparingApply = true
    applyRejection = null
    applyResultIssue = null
    ctx.setState('applying')
    ctx.setError(null)
    ctx.draftSync.clearDraftTimer()
    ctx.setLockPhase('applying')
    ctx.publish()
    try {
      await ctx.flush()
      if (!samePreview()) return false
      if (!baselineReady(ctx.storeSnapshot())) return applyError('organize.apply.stale')
      if (flight) {
        if (!await flight.promise) return saveFailed()
        if (!samePreview()) return false
        if (!baselineReady(ctx.storeSnapshot())) return applyError('organize.apply.stale')
        acceptSave(flight)
      }
      if (!matchesDraft()) return saveFailed()
      if (!sameDraftEdits(edits, savedEdits)) {
        const save = ctx.draftSync.sendDraft(targetDraft, { ...identity, draftRevision, edits })
        if (!await save.promise) return saveFailed()
        if (!samePreview()) return false
        if (!baselineReady(ctx.storeSnapshot())) return applyError('organize.apply.stale')
        if (!acceptSave(save) || !matchesDraft()) return saveFailed()
      }
      const digest = await baselineDigest(canonical)
      if (!samePreview()) return false
      if (!baselineReady(ctx.storeSnapshot())) return applyError('organize.apply.stale')
      if (!matchesDraft()) return saveFailed()
      const input = Object.freeze({ ...identity, draftRevision, baseRevision, attemptId: ctx.uuid('orgApply'), applyRevision })
      // Subscribers run synchronously. Recheck before creating a sent-attempt guard.
      ctx.publish()
      if (!samePreview()) return false
      const latest = ctx.storeSnapshot()
      if (!baselineReady(latest)) return applyError('organize.apply.stale')
      if (!matchesDraft()) return saveFailed()
      const attempt = {
        input, before: latest.doc, digest, stamp, token, readyAttemptId: ctx.getObserved().attemptId, posting: true, uncertain: false,
      }
      pendingApplies.set(input.profileId, attempt)
      guardCommit(input)
      return sendApply(attempt)
    } catch {
      return samePreview() && applyError('organize.failed.body')
    } finally {
      if (current()) {
        preparingApply = false
        const observed = ctx.getObserved()
        if (ctx.getState() === 'applying' && !applyingLocally() && !rejectedApplySettling() &&
            isOrganizePreviewState(observed?.state) && observed.state !== 'applying') {
          ctx.setState(ctx.getPlan() ? 'ready' : 'running')
        }
        if (ctx.getState() === 'ready') {
          if (ctx.ownsEditor()) ctx.setLockPhase('preview')
          ctx.draftSync.scheduleDraft()
        }
        ctx.publish()
      }
    }
  }

  const settleRejectedPreview = (result) => {
    // The observer matched this Result to Status. A later draft cannot reopen this settlement.
    if (result.run.state === 'ready' && sameRejectedAttempt(applyRejection, result.run) &&
        applyRejection.draftRevision === result.draftRevision && allowsPlan(applyRejection, result.planId)) {
      applyRejection.planId ??= result.planId
      applyRejection.settled = true
    }
  }

  const trackUnknownApply = (observed, missing, admissionState) => {
    // A different window can originate or discard this attempt. Keep its
    // Undo fence through detachment and require authority for that same run.
    if (observed?.state === 'apply-unknown' && !hasReceiptFor(observed)) observedUnknownApply = observed
    else if (sameRun(observedUnknownApply, observed) && (
      !isLive(observed) && !isSuccess(observed) ||
      observed.applyOutcome === 'rejected' && observed.attemptId === observedUnknownApply.attemptId &&
        observed.applyRevision === observedUnknownApply.applyRevision + 1
    ) || admissionState === 'closed' && sameRun(observedUnknownApply, missing)) {
      observedUnknownApply = null
    }
  }

  const reconcileObservedApply = (update, previous, changedPlan, missing, admissionState) => {
    const observed = ctx.getObserved()
    const pending = currentApply()
    updateApplyRejection(changedPlan ? null : previous, pending)
    const isApplyResult = updateApplyResultIssue(update)
    if (update.result?.receipt && isSuccess(observed) && isOrganizeReceiptResult(update.result, observed) &&
        update.result.receipt.attemptId === observed.attemptId && update.result.receipt.draftRevision === observed.draftRevision) {
      void consumeReceipt(update.result.receipt)
      return { consumedReceipt: true, isApplyResult }
    }
    if (observed && sameRun(pending?.input, observed) && allowsPlan(observed, pending.input.planId)) {
      const { input } = pending
      if (observed.attemptId === input.attemptId && observed.applyOutcome === 'rejected' &&
          observed.applyRevision === input.applyRevision + 1) {
        retireApply(input, true)
        if (applyRejection?.attempt === pending) {
          applyFailure = { ...input, nextRevision: observed.applyRevision }
        }
      } else if (observed.state === 'apply-unknown') {
        pending.hostUnknown = true
      } else if (!isLive(observed) && !isSuccess(observed)) {
        retireApply(observed)
      } else if (sameTarget(input, observed) && observed.state === 'applying' &&
          observed.attemptId === input.attemptId && observed.applyRevision === input.applyRevision) {
        pending.accepted = true
      }
    }
    if (observed && !isLive(observed) && !isSuccess(observed)) clearCommitGuard(observed)
    if (admissionState === 'closed') retireApply(missing)
    return { consumedReceipt: false, isApplyResult }
  }

  const recoveryTarget = (profileId, pendingAdmissionInput) => {
    const posted = pendingAdmissionInput?.profileId === profileId ? pendingAdmissionInput : readMarker(ctx.storage, ADMISSION_GUARD_KEY)
    const committing = currentApply()?.input ?? readMarker(ctx.storage, COMMIT_GUARD_KEY)
    if (committing?.profileId === profileId && !currentApply()) restoreApplyMarker(committing)
    const recovering = committing?.profileId === profileId ? committing : observedUnknownApply
    const target = posted?.profileId === profileId ? posted : recovering
    return { target, recovering }
  }

  const blocksDraftAuthority = (observed, revision) => sameTarget(applyFailure, observed) && revision < applyFailure.nextRevision

  const releaseVisible = () => ctx.connectivity?.visible() ?? globalThis.document?.visibilityState !== 'hidden'

  const stopAction = () => {
    const draft = ctx.getDraft()
    const observed = ctx.getObserved()
    const state = ctx.getState()
    if (stopPending || ctx.isCheckingRun() || ctx.getStatusError() || ctx.getConnection() !== 'connected' ||
        ctx.isDeferring() || ctx.getDraftRetry() || draft?.flight || draft?.initialSaveAck ||
        state === 'applying' || state === 'done' || !observed || observed.settling ||
        (guarded(observed) && !canDiscardGuardedPreview())) return null
    if (isOrganizePreviewState(observed.state) && observed.state !== 'applying') {
      return draft && sameTarget(draft.target, observed) && allowsPlan(observed, ctx.getPlan()?.planId) &&
        draft.target.state === observed.state &&
        draft.revision === observed.draftRevision &&
        draft.applyRevision === observed.applyRevision &&
        !blocksDraftAuthority(observed, observed.applyRevision) ? 'release' : null
    }
    return ctx.getObserver().canCancel() ? 'cancel' : null
  }

  const canRetryRelease = () => {
    const request = stopPending
    const observed = ctx.getObserved()
    return Boolean(request?.action === 'release' && !request.posting && request.floor !== null &&
      ctx.stillCurrent(request.token, request.stamp) && releaseVisible() && ctx.getConnection() === 'connected' &&
      !ctx.isCheckingRun() && !ctx.getStatusError() && !observed?.settling && !observed?.error &&
      releaseProof?.serial > request.floor && !releaseProof.run?.settling && !releaseProof.run?.error &&
      matchesReleasePreview(request, releaseProof.run) && matchesReleasePreview(request, observed))
  }

  const releaseTokenForSnapshot = () => {
    if (!canRetryRelease()) {
      releaseRetry = null
      return null
    }
    // Cached publications reuse the grant. A new named read authorizes a new click.
    if (!releaseRetry || releaseRetry.request !== stopPending || releaseRetry.proof !== releaseProof) {
      releaseRetry = { token: Object.freeze({}), request: stopPending, proof: releaseProof }
    }
    return releaseRetry.token
  }

  const eligibleStop = (request) => {
    const observed = ctx.getObserved()
    return ctx.stillCurrent(request.token, request.stamp) &&
      sameTarget(request.target, observed) && stopAction() === request.action &&
      (request.action !== 'cancel' || request.cancel.isCurrent() && request.cancel.matches(observed)) &&
      (request.action !== 'release' || request.planId === ctx.getPlan()?.planId && samePreviewVersion(request.target, observed)) &&
      (request.intent !== 'regenerate' || ctx.canPrepare())
  }

  const stopFailed = (action, code) => {
    stopError = { code, key: action === 'release' ? 'organize.run.releaseFailed' : 'organize.run.stopFailed' }
  }

  const finishStop = (request) => {
    request.succeeded = true
    return request.intent === 'regenerate' ? ctx.returnToSetup() : ctx.closeNow()
  }

  const resolveReleaseObservation = (run, proof) => {
    const request = stopPending
    if (!ctx.stillCurrent(request.token, request.stamp)) return false
    const namedRun = proof?.run
    const namedTerminal = sameRun(request.target, namedRun) && !isLive(namedRun)
    const missing = proof?.missing
    const closedMissing = missing?.admissionState === 'closed' && sameRun(request.target, missing)
    const directAck = request.ackRun !== undefined && request.ackRun === run
    const terminal = directAck ? run : namedTerminal ? namedRun : null
    if (terminal || closedMissing) {
      stopPending = null
      stopError = null
      if (terminal?.state === 'closed' && terminal.error === null &&
          sameTarget(request.target, terminal) && terminal.planId === request.planId &&
          matchesReleaseTerminal(request.target, terminal)) {
        retireApply(terminal)
        return finishStop(request)
      }
      if (sameTarget(request.target, terminal) && terminal.state !== 'closed' &&
          (terminal.planId === request.planId || request.target.planId === undefined && terminal.planId === undefined)) {
        stopFailed(request.action, terminal.error?.code ?? terminal.state)
      }
      releaseMayClose = closedMissing || !isSuccess(terminal)
      if (releaseMayClose) ctx.clearLocalSetup()
    } else if (run && (!sameTarget(request.target, run) || !allowsPlan(run, request.planId) ||
        isOrganizePreviewState(run.state) && !samePreviewVersion(request.target, run))) {
      stopPending = null
      stopFailed(request.action, 'organize-run-changed')
    }
    return false
  }

  const resolveStopObservation = (run, proof) => {
    const request = stopPending
    if (!request) return false
    if (request.action === 'release') return resolveReleaseObservation(run, proof)
    if (!ctx.stillCurrent(request.token, request.stamp) || !request.cancel.isCurrent()) {
      stopPending = null
      stopError = null
      return false
    }
    const authoritative = run && request.ackRun === run ? run : proof?.run
    if (!authoritative) return false
    // A ready run has permanently left the cancellable states. Discarding
    // its preview requires a new release confirmation.
    if (!request.cancel.matches(authoritative) || isOrganizePreviewState(authoritative.state)) {
      stopPending = null
      stopFailed(request.action, 'organize-run-changed')
      return false
    }
    if (isLive(authoritative)) return false
    stopPending = null
    if (authoritative.state === 'cancelled' && authoritative.error === null) return finishStop(request)
    stopFailed(request.action, authoritative.error?.code ?? authoritative.state)
    return false
  }

  const refreshReleaseProof = (request) => {
    releaseProof = null
    // A read already in flight may predate this write's failure.
    request.floor = ctx.getObserver().refresh()
  }

  const sendRelease = async (request, replay) => {
    request.posting = true
    request.floor = null
    releaseProof = null
    stopError = null
    ctx.publish()
    if (stopPending !== request || !ctx.stillCurrent(request.token, request.stamp)) return false
    const reply = await awaitWrite(ctx.timers, () => ctx.api.organizeStop(request.input))
    if (stopPending !== request || !ctx.stillCurrent(request.token, request.stamp)) return request.succeeded === true
    request.posting = false
    const run = reply?.run
    if (reply?.ok === true && reply.status === 200 && isOrganizeRunSnapshot(run) &&
        sameTarget(request.target, run) && allowsPlan(run, request.planId) && run.state === 'closed' &&
        run.error === null && matchesReleaseTerminal(request.target, run)) {
      // A legacy ACK belongs to this exact request. The observer publishes it
      // as an acknowledgement without issuing named Status proof.
      request.ackRun = run.planId === undefined ? { ...run, planId: request.planId } : run
      const accepted = ctx.getObserver().acceptStop({ ...reply, run: request.ackRun })
      delete request.ackRun
      if (accepted) return request.succeeded === true
    }
    stopFailed(request.action, reply?.code ?? 'organize-run-changed')
    if (!replay && reply?.stopRejected === true) {
      stopPending = null
      ctx.getObserver().refresh()
    } else refreshReleaseProof(request)
    ctx.publish()
    return false
  }

  const retryRelease = (token) => {
    if (!releaseRetry || token !== releaseRetry.token || releaseRetry.request !== stopPending ||
        releaseRetry.proof !== releaseProof || !canRetryRelease()) return false
    return sendRelease(releaseRetry.request, true)
  }

  const executeStop = async (request) => {
    const observer = ctx.getObserver()
    const { action, target: { profileId, runId, hostEpoch, state: expectedState, draftRevision, applyRevision } } = request
    if (action === 'cancel') request.cancel = observer.captureCancel()
    const input = {
      profileId, runId, hostEpoch, action,
      ...(action === 'release' ? { planId: request.planId, draftRevision, applyRevision, expectedState } : {}),
    }
    stopPending = request
    stopError = null
    if (action === 'release') {
      request.input = Object.freeze(input)
      return sendRelease(request, false)
    }
    ctx.publish()
    if (stopPending !== request || !ctx.stillCurrent(request.token, request.stamp)) return false
    if (!request.cancel.isCurrent() || !request.cancel.matches(ctx.getObserved()) || !observer.canCancel()) {
      stopPending = null
      stopFailed(request.action, 'organize-run-changed')
      ctx.publish()
      return false
    }
    let reply
    try { reply = await ctx.api.organizeStop(input) } catch { reply = { ok: false, code: API_ERRORS.NETWORK } }
    if (stopPending !== request || !ctx.stillCurrent(request.token, request.stamp) || !request.cancel.isCurrent()) {
      return request.succeeded === true
    }
    request.ackRun = reply?.run
    const accepted = request.cancel.accept(reply)
    delete request.ackRun
    if (accepted) {
      observer.refresh()
      return request.succeeded === true || stopPending === request
    }
    stopFailed(request.action, reply?.code ?? 'organize-run-changed')
    // Polling can still prove the outcome after an unusable acknowledgement.
    if (reply?.stopRejected === true) stopPending = null
    observer.refresh()
    ctx.publish()
    return false
  }

  const observeReleaseProof = (proof, observed) => {
    const visible = releaseVisible()
    releaseProof = visible ? proof : null
    if (!visible && stopPending?.floor != null && proof?.serial > stopPending.floor) {
      stopPending.floor = proof.serial
    }
    if (observed && (isLive(observed) || isSuccess(observed))) releaseMayClose = false
  }

  const onReleaseVisibility = () => {
    if (!releaseVisible() && stopPending?.action === 'release' && stopPending.floor !== null) {
      refreshReleaseProof(stopPending)
      ctx.publish()
    }
  }

  return {
    get preparing() { return preparingApply },
    get failure() { return applyFailure },
    get rejection() { return applyRejection },
    get resultIssue() { return applyResultIssue },
    get unknownApply() { return observedUnknownApply },
    get committedRun() { return committedRun },
    get stopPending() { return stopPending },
    get stopError() { return stopError },
    get releaseMayClose() { return releaseMayClose },
    clearStopError() { stopError = null },
    clearReleaseMayClose() { releaseMayClose = false },
    currentApply,
    hasReceiptFor,
    hasMatchingReceipt,
    guarded,
    retireApply,
    applyingLocally,
    rejectedApplySettling,
    applyErrorDetail,
    canDiscardGuardedPreview,
    unknownCloseProof,
    eligibleDetach,
    unknownResultError,
    canRetryApply,
    refreshGroups,
    retryApply,
    apply,
    settleRejectedPreview,
    trackUnknownApply,
    reconcileObservedApply,
    recoveryTarget,
    stopAction,
    releaseTokenForSnapshot,
    eligibleStop,
    stopFailed,
    resolveStopObservation,
    retryRelease,
    executeStop,
    observeReleaseProof,
    onReleaseVisibility,
    hasCommitBarrier: (profileId) => Boolean(currentApply()) || readMarker(ctx.storage, COMMIT_GUARD_KEY)?.profileId === profileId,
    hasAdmissionBarrier: (profileId) => readMarker(ctx.storage, ADMISSION_GUARD_KEY)?.profileId === profileId,
    hasAnyAdmissionMarker: () => readMarker(ctx.storage, ADMISSION_GUARD_KEY) !== null,
    blocksDraftAuthority,
    hasUndoPendingBarrier: (observed, profileId) => Boolean(
      preparingApply || currentApply() || observedUnknownApply ||
      (isSuccess(observed) && !hasReceiptFor(observed)) ||
      readMarker(ctx.storage, COMMIT_GUARD_KEY)?.profileId === profileId ||
      (observed?.state === 'applying' && observed.applyOutcome !== 'rejected' && !hasMatchingReceipt()),
    ),
    hasUndoRevisionBarrier: (profileId, revision) =>
      applyFailure?.profileId === profileId && revision < applyFailure.docRevision,
    resetForDetach() {
      applyRejection = null
      applyResultIssue = null
      stopPending = null
      releaseProof = null
      releaseRetry = null
      releaseMayClose = false
    },
    resetForPlanChange(previous, previousPlan, observed) {
      preparingApply = false
      retireApply({ ...previous, planId: previousPlan })
      if (sameRun(observedUnknownApply, previous) && observedUnknownApply !== observed) observedUnknownApply = null
      applyFailure = null
      applyRejection = null
      applyResultIssue = null
    },
    resetForEpoch() {
      preparingApply = false
      applyFailure = null
      observedUnknownApply = null
      committedRun = null
      stopError = null
    },
  }
}
