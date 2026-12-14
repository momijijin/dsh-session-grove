/**
 * Draft CAS save, debounce scheduling, multi-window conflict authority
 * verification, preview reconciliation, and `retryDraft` state machine.
 */
import { normalizePlanGroups, toEditableItem } from '../core/organize-preview-model.js'
import { API_ERRORS } from './api.js'
import { allowsPlan, awaitWrite, sameRun, sameTarget } from './organize-apply-guard.js'
import { draftEdits, restoreDraft, sameDraftEdits } from './organize-draft.js'
import { isOrganizeRunSnapshot } from './organize-run-observer.js'

const SAVE_DELAY = 250

const markDraftConflict = (target, revision, read = false) => {
  target.retry = null
  target.error = { kind: 'conflict', code: API_ERRORS.ORGANIZE_DRAFT_CONFLICT, revision, read }
}

const matchesNewDraft = (request, state, revision, applyRevision, edits) =>
  request?.input.edits && state === 'ready' && request.applyRevision === applyRevision &&
  revision > request.input.draftRevision && sameDraftEdits(request.input.edits, edits)

const confirmDraftWrite = (flight, revision, edits) => {
  // A dirty CAS advances exactly one revision. Equal edits at a later
  // revision can settle a save, but cannot authorize the original Apply.
  if (!flight.needsAck && flight.input.edits && revision === flight.input.draftRevision + 1 &&
      sameDraftEdits(flight.input.edits, edits)) {
    flight.confirmed = true
  }
}

// A same-plan Ready Result can confirm this version or advance beyond it.
const coversInitialSave = (run, ack) => run.state === 'ready' &&
  run.draftRevision >= ack.draftRevision && run.applyRevision >= ack.applyRevision

/**
 * Create the draft synchronization coordinator bound to an organize controller.
 */
export const createOrganizeDraftSync = (ctx) => {
  let draft = null
  let draftRetry = null
  let draftRetryGrant = null
  let draftTimer = null
  let draftDocumentRevision = null
  let draftDocumentEpoch = null
  let deferring = false

  const localEdits = () => draftEdits(draft.original, ctx.getItems(), ctx.getGroups())
  const draftDirty = () => draft !== null && !sameDraftEdits(localEdits(), draft.edits)

  const observeDraftDocument = () => {
    // Keep the view's confirmed revisions even before the first preview Result.
    if (!ctx.isOpened() || ctx.getViewStamp() !== ctx.profileStamp()) return
    const { revision, lastConfirmed } = ctx.storeSnapshot()
    if (Number.isSafeInteger(revision) && lastConfirmed?.revision === revision) {
      draftDocumentRevision = Math.max(draftDocumentRevision ?? revision, revision)
    }
  }

  const observeHostEpoch = (observed) => {
    if (observed && observed.hostEpoch !== draftDocumentEpoch) {
      if (draftDocumentEpoch !== null) draftDocumentRevision = null
      draftDocumentEpoch = observed.hostEpoch
    }
  }

  const clearInitialSaveAckIfStale = (observed) => {
    if (draft?.initialSaveAck && observed && (!sameTarget(draft.initialSaveAck, observed) ||
        observed.state !== 'preview-unsaved' && observed.state !== 'ready' || observed.error)) {
      draft.initialSaveAck = null
    }
  }

  const hasDraftAuthority = () => {
    const observed = ctx.getObserved()
    const plan = ctx.getPlan()
    return Boolean(draft?.editable === true && !draft.initialSaveAck && observed?.state === 'ready' &&
      sameTarget(draft.target, observed) && allowsPlan(observed, plan?.planId) &&
      draft.revision >= observed.draftRevision &&
      draft.applyRevision === observed.applyRevision &&
      ctx.storeSnapshot().revision === plan?.snapshot?.docRevision &&
      !ctx.applyGuard.blocksDraftAuthority(observed, draft.applyRevision))
  }

  const previewBaselineStale = () => {
    const plan = ctx.getPlan()
    if (!plan) return false
    const observed = ctx.getObserved()
    const { revision } = ctx.storeSnapshot()
    const baseline = plan.snapshot?.docRevision
    const initialBaseline = draft?.initialBaseline &&
      (observed?.state === 'preview-unsaved' || observed?.state === 'ready') &&
      sameTarget(draft.target, observed) && allowsPlan(observed, plan.planId) ? draft.initialBaseline : null
    return draft?.code === API_ERRORS.ORGANIZE_STALE || initialBaseline === 'stale' || Number.isInteger(baseline) &&
      (revision !== baseline || initialBaseline !== null && draftDocumentRevision > baseline)
  }

  const draftConflictAuthority = () => {
    const observed = ctx.getObserved()
    const plan = ctx.getPlan()
    if (!ctx.isOpened() || ctx.isDisposed() || ctx.getViewStamp() !== ctx.profileStamp() || ctx.getState() !== 'ready' || !plan ||
        draft?.error?.kind !== 'conflict' || !draft.error.read || draftRetry || draft.flight || draftTimer !== null ||
        !sameTarget(draft.target, observed) || !allowsPlan(observed, plan.planId) ||
        draft.target.state !== observed.state || observed.state === 'apply-unknown' || ctx.applyGuard.guarded(observed) ||
        draft.revision !== observed.draftRevision || draft.applyRevision !== observed.applyRevision ||
        ctx.getStatusError() || ctx.getConnection() !== 'connected') return null

    // The conflict belongs to one profile, run, plan and host epoch. Keep its
    // confirmation reference through equivalent reads and editor acquisition.
    const grant = draft.error.authority
    if (grant && grant.confirmation.draftRevision === draft.revision &&
        grant.applyRevision === draft.applyRevision && grant.state === observed.state &&
        (grant.edits === draft.edits || sameDraftEdits(grant.edits, draft.edits))) {
      grant.edits = draft.edits
      return grant.confirmation
    }
    const confirmation = Object.freeze({ hostEpoch: draft.target.hostEpoch, draftRevision: draft.revision })
    draft.error.authority = { confirmation, applyRevision: draft.applyRevision, state: observed.state, edits: draft.edits }
    return confirmation
  }

  const canReplayGuardedDraft = () => {
    const observed = ctx.getObserved()
    const plan = ctx.getPlan()
    const retry = draft.retry
    if (!retry || draft.editable !== false || draft.code !== API_ERRORS.ORGANIZE_RUN_IO ||
        draft.target.state !== 'ready' || observed.state !== 'ready' || ctx.isCheckingRun() || !ctx.ownsEditor() ||
        !sameTarget(retry.input, observed) || retry.input.planId !== plan.planId ||
        retry.input.draftRevision !== draft.revision || draft.revision !== observed.draftRevision ||
        retry.applyRevision !== draft.applyRevision || draft.applyRevision !== observed.applyRevision) return false
    const doc = ctx.storeSnapshot()
    const baseline = plan.snapshot?.docRevision
    return doc.docState === 'ready' && !doc.optimistic && !ctx.isPending() &&
      doc.revision === baseline && doc.doc?.revision === baseline && retry.document?.revision === baseline &&
      (doc.doc === retry.document || ctx.canonicalGroupDoc(doc.doc) === ctx.canonicalGroupDoc(retry.document))
  }

  const draftRetryAction = (kind, authority) => {
    const observed = ctx.getObserved()
    const plan = ctx.getPlan()
    if (!ctx.isOpened() || ctx.isDisposed() || ctx.getViewStamp() !== ctx.profileStamp() || ctx.getState() !== 'ready' || !plan?.planId ||
        !sameTarget(draft.target, observed) || !allowsPlan(observed, plan.planId) ||
        (observed.state !== 'ready' && observed.state !== 'preview-unsaved') ||
        ctx.getCancelPrompt() || deferring || ctx.getStopPending() || ctx.getStatusError() ||
        ctx.getConnection() !== 'connected' || ctx.applyGuard.guarded(observed)) return null
    if (kind === 'conflict') return authority === null ? 'check' : null
    if ((kind !== 'unsaved' && kind !== 'error') || ctx.undoState().reason === 'pending') return null
    if (draft.revision === null) {
      if (previewBaselineStale()) return null
      if (observed.state === 'preview-unsaved') return 'initial'
    }
    if (!hasDraftAuthority()) return kind === 'error' && canReplayGuardedDraft() ? 'replay' : 'check'
    return kind === 'error' && ctx.ownsEditor() ? 'ordinary' : null
  }

  const draftRetryTokenFor = (kind, authority) => {
    const action = draftRetryAction(kind, authority)
    if (action === null) {
      draftRetryGrant = null
      return null
    }
    const { revision, applyRevision, error, retry } = draft
    const observed = ctx.getObserved()
    const planId = ctx.getPlan().planId
    const edits = action === 'ordinary' ? localEdits() : null
    const grant = draftRetryGrant
    // Equivalent Result reads and renders retain the grant. A different draft,
    // failed attempt, or set of edits needs a newly rendered action.
    if (grant?.action === action && grant.draft === draft && grant.planId === planId &&
        grant.runToken === ctx.getRunToken() && grant.stamp === ctx.getViewStamp() &&
        grant.error === error && grant.retry === retry && grant.revision === revision && grant.applyRevision === applyRevision &&
        grant.run.state === observed.state && grant.run.draftRevision === observed.draftRevision &&
        grant.run.applyRevision === observed.applyRevision && (!edits || sameDraftEdits(grant.edits, edits))) return grant.token

    const token = Symbol()
    draftRetryGrant = {
      token, action, draft, planId, runToken: ctx.getRunToken(), stamp: ctx.getViewStamp(), run: observed,
      error, retry, revision, applyRevision, edits,
    }
    return token
  }

  const draftStatus = () => {
    if (!draft) return null
    const authority = draftConflictAuthority()
    const kind = draftRetry || draft.flight || draft.initialSaveAck || draftTimer !== null ? 'saving'
      : draft.error?.kind ?? (draft.revision === null ? 'unsaved' : draftDirty() ? 'saving' : 'saved')
    return {
      kind, code: draft.error?.code ?? draft.code, draftRevision: draft.revision,
      authorityReady: authority !== null, authority, retryToken: draftRetryTokenFor(kind, authority),
    }
  }

  const clearDraftTimer = () => {
    if (draftTimer !== null) ctx.timers.clearTimeout(draftTimer)
    draftTimer = null
  }

  const clearDraft = () => {
    clearDraftTimer()
    draft?.flight?.resolve(false)
    draft = null
    draftRetry = null
    draftRetryGrant = null
    deferring = false
  }

  const resetDocumentObservation = () => {
    draftDocumentRevision = null
    draftDocumentEpoch = null
  }

  const scheduleDraft = () => {
    clearDraftTimer()
    if (ctx.getState() !== 'ready' || !ctx.canEdit() || draft.error || draft.flight || !draftDirty()) return
    draftTimer = ctx.timers.setTimeout(() => {
      draftTimer = null
      void flushDraft()
    }, SAVE_DELAY) ?? null
    draftTimer?.unref?.()
  }

  const draftIdentity = () => {
    const { profileId, runId, hostEpoch } = draft.target
    return { profileId, runId, hostEpoch, planId: ctx.getPlan().planId }
  }

  const writeDraft = async (target, flight) => {
    const { input } = flight
    const reply = await awaitWrite(ctx.timers, () => ctx.api.organizeDraft(input))
    const observed = ctx.getObserved()
    if (target !== draft || target.flight !== flight || !sameTarget(target.target, observed) ||
        !ctx.isOpened() || ctx.isDisposed() || ctx.getViewStamp() !== ctx.profileStamp()) return false
    const success = reply?.ok === true && reply.status === 200
    if (input.action === 'retryReady') {
      // Status and Result can advance while the initial save is in flight.
      if (ctx.getPlan()?.planId !== input.planId || !sameTarget(input, observed)) return false
      const awaitingPreview = observed.state === 'preview-unsaved' || observed.state === 'ready'
      const ack = reply?.run
      const confirmed = success && isOrganizeRunSnapshot(ack) && ack.state === 'ready' &&
        sameTarget(input, ack) && allowsPlan(ack, input.planId) && ack.draftRevision === reply.draftRevision
      if (confirmed) {
        if (awaitingPreview && !coversInitialSave(target.target, ack)) {
          target.initialSaveAck = ack
          if (target.error?.kind === 'unsaved') target.error = null
          ctx.getObserver().refresh({ result: true })
        }
      } else if (awaitingPreview && target.revision === null && target.error?.kind !== 'conflict') {
        const code = reply?.code ?? API_ERRORS.ORGANIZE_PREVIEW_UNSAVED
        target.error = { kind: 'unsaved', code }
        if (code === API_ERRORS.ORGANIZE_STALE) target.initialBaseline = 'stale'
      }
      return confirmed
    }
    const code = reply?.code ?? API_ERRORS.NOT_JSON
    // A newer read can supersede an ordinary write's reply. An explicit Retry
    // still has to process its own conflict response and refresh that authority.
    if (target.error?.kind === 'conflict' && (!draftRetry || code !== API_ERRORS.ORGANIZE_DRAFT_CONFLICT)) return false
    if (success && sameDraftEdits(reply.edits, input.edits)) {
      confirmDraftWrite(flight, reply.draftRevision, reply.edits)
      if (reply.draftRevision >= target.revision) {
        target.edits = reply.edits
        target.revision = reply.draftRevision
      }
      target.retry = null
      target.error = null
      ctx.getObserver().refresh({ result: flight.guardedReplay })
      return true
    }
    if (!draftRetry && !flight.needsAck &&
        matchesNewDraft(flight.request, target.target.state, target.revision, target.applyRevision, target.edits)) return true
    if (code === API_ERRORS.ORGANIZE_DRAFT_CONFLICT) {
      markDraftConflict(target, reply.draftRevision ?? target.revision)
    } else {
      target.error = { kind: 'error', code, needsAck: flight.needsAck }
      target.retry = code === API_ERRORS.NETWORK || code === API_ERRORS.NOT_JSON || reply?.status >= 500 ? flight.request : null
      if (code === API_ERRORS.ORGANIZE_STALE) {
        target.code = code
        target.editable = false
      }
    }
    ctx.getObserver().refresh({ result: true })
    return false
  }

  const sendDraft = (target, input, { guardedReplay = false } = {}) => {
    const { promise, resolve } = Promise.withResolvers()
    const replay = input === target.retry?.input
    const request = replay ? target.retry : { input, applyRevision: target.applyRevision, document: ctx.storeSnapshot().doc }
    // An equal-edits confirmation needs the POST result. The old Result
    // already contained these edits before the user confirmed.
    const needsAck = input.edits != null && (target.error?.needsAck || sameDraftEdits(input.edits, target.edits))
    const flight = {
      input, request, needsAck, replay, guardedReplay, resolve,
      promise: promise.finally(() => {
        if (target.flight === flight) target.flight = null
        if (target === draft) ctx.publish()
      }),
    }
    target.flight = flight
    void writeDraft(target, flight).then(resolve, () => resolve(false))
    ctx.publish()
    return flight
  }

  const flushDraft = async ({ confirmedRevision, retryOwner = null } = {}) => {
    if (draftRetry !== retryOwner) return false
    clearDraftTimer()
    const target = draft
    if (!target) return false
    let retrying = retryOwner !== null
    // Apply can await an in-flight autosave and owns the next write while preparing.
    while (target === draft && !ctx.applyGuard.preparing && draftRetry === retryOwner) {
      const observed = ctx.getObserved()
      const plan = ctx.getPlan()
      if (retryOwner && (!ctx.stillCurrent(retryOwner.token, retryOwner.stamp) ||
          !sameTarget(retryOwner.identity, observed) || !allowsPlan(observed, retryOwner.identity.planId) ||
          plan?.planId !== retryOwner.identity.planId)) return false
      if (target.flight) {
        const saved = await target.flight.promise
        if (!saved) return false
        continue
      }
      if (target.error?.kind === 'conflict') return false
      if (confirmedRevision === undefined && !draftDirty() && !target.retry) {
        if (retrying) target.error = null
        return !target.error?.needsAck
      }
      if (target.error && !retrying) return false
      if (!hasDraftAuthority() || !ctx.ownsEditor() || ctx.applyGuard.guarded(observed) ||
          ctx.getConnection() !== 'connected' || ctx.getStatusError() || ctx.getStopPending()) {
        if (observed?.state === 'ready' && sameTarget(target.target, observed)) {
          const code = target.code ?? (!ctx.ownsEditor() ? 'organize-lock' : ctx.getStatusError()?.code ?? API_ERRORS.ORGANIZE_RUN_NOT_READY)
          target.error = { ...target.error, kind: 'error', code }
          ctx.publish()
        }
        return false
      }
      const input = target.retry?.input ?? { ...draftIdentity(), draftRevision: confirmedRevision ?? target.revision, edits: localEdits() }
      confirmedRevision = undefined
      retrying = false
      if (!await sendDraft(target, input).promise) return false
    }
    return false
  }

  const runDraftRetry = async (action) => {
    if (ctx.undoState().reason === 'pending') return false
    const target = draft
    const identity = draftIdentity()
    const owner = { identity, token: ctx.getRunToken(), stamp: ctx.getViewStamp() }
    // Acknowledging one POST can leave newer local edits to save. Keep the
    // same owner across the whole flush, including its intermediate publishes.
    draftRetry = owner
    try {
      if (action === 'initial') return await sendDraft(target, { ...identity, action: 'retryReady' }).promise
      if (action === 'replay') {
        // The write exception covers one retained request. A newer local edit
        // still needs a Result that grants normal write authority.
        return await sendDraft(target, target.retry.input, { guardedReplay: true }).promise
      }
      const confirmedRevision = target.error?.needsAck ? target.revision : undefined
      return await flushDraft({ confirmedRevision, retryOwner: owner })
    } finally {
      if (draftRetry === owner) {
        draftRetry = null
        if (ctx.stillCurrent(owner.token, owner.stamp)) {
          if (action === 'replay') scheduleDraft()
          ctx.publish()
        }
      }
    }
  }

  const retryDraft = (token) => {
    const grant = draftRetryGrant
    if (!grant || grant.token !== token || draftStatus()?.retryToken !== token) return false
    // Consume before refreshing or posting. Either can synchronously publish.
    draftRetryGrant = null
    if (grant.action === 'check') {
      ctx.getObserver().refresh({ result: true })
      return false
    }
    return runDraftRetry(grant.action)
  }

  const resolveDraftConflict = (choice, shown) => {
    const authority = draftConflictAuthority()
    if (!authority || shown !== authority || deferring || ctx.getCancelPrompt() || ctx.getStopPending()) return false
    if (choice === 'authority') {
      const restored = restoreDraft(draft.original, draft.edits)
      ctx.setItemsAndGroups(restored.items, restored.groups)
      draft.error = null
      ctx.publish()
      return true
    }
    if (choice !== 'local' || !ctx.canClaim() || !ctx.ownsEditor()) return false
    draft.error = null
    const saving = flushDraft({ confirmedRevision: authority.draftRevision })
    if (!draft?.flight) ctx.publish()
    return saving
  }

  const presentPreview = (result) => {
    const retained = draft && sameRun(draft.target, result.run) && ctx.getPlan()?.planId === result.planId ? draft : null
    const changedEpoch = retained && !sameTarget(retained.target, result.run)
    if (retained?.initialSaveAck && !changedEpoch && !coversInitialSave(result.run, retained.initialSaveAck)) {
      ctx.publish()
      return
    }
    // Equal local and authoritative edits can be temporary during a conflict.
    const needsAck = retained?.flight?.needsAck || retained?.error?.needsAck
    const keepLocal = retained && (retained.error?.kind === 'conflict' || needsAck || draftDirty() ||
      retained.flight && !retained.initialSaveAck || retained.retry)
    if (retained?.revision != null && !changedEpoch &&
        (result.draftRevision === null || result.draftRevision < retained.revision)) return
    ctx.setPlan({
      planId: typeof result.planId === 'string' && result.planId !== '' ? result.planId : null,
      snapshot: result.snapshot && typeof result.snapshot === 'object' ? result.snapshot : null,
      estimate: result.estimate ?? ctx.getEstimateValue(),
      usage: result.usage ?? null,
      warnings: Array.isArray(result.warnings) ? result.warnings : [],
    })
    if (result.estimate) ctx.setEstimateValue(result.estimate)
    ctx.setModeDirect(result.snapshot.mode)
    if (ctx.getError()?.stage === 'preview') ctx.setError(null)
    const original = {
      items: result.items.map(toEditableItem),
      groups: normalizePlanGroups(result.groups),
    }
    const flight = changedEpoch ? null : retained?.flight
    const authorityChanged = retained && (result.draftRevision !== retained.revision || !sameDraftEdits(result.edits, retained.edits))
    // The previous durable edits can also be the user's newer local intent.
    // Their equality gives no outcome for an earlier dispatched request.
    const fromLocalWrite = retained && !changedEpoch && [flight?.request, retained.retry].some((request) =>
      matchesNewDraft(request, result.run.state, result.draftRevision, result.applyRevision, result.edits))
    const localMatches = keepLocal && sameDraftEdits(localEdits(), result.edits)
    if (!keepLocal) {
      const restored = restoreDraft(original, result.edits)
      ctx.setItemsAndGroups(restored.items, restored.groups)
    }
    if (!retained || changedEpoch) {
      draft?.flight?.resolve(false)
      draftRetry = null
      clearDraftTimer()
      draft = { error: null, flight: null, retry: null }
    }
    // Only an editable Ready Result verifies the baseline after an unsaved preview.
    const previousBaseline = changedEpoch ? null : retained?.initialBaseline
    const awaitingBaseline = !result.editable && (previousBaseline || result.run.state === 'preview-unsaved')
    const initialBaseline = !awaitingBaseline ? null
      : previousBaseline === 'stale' || result.code === API_ERRORS.ORGANIZE_STALE ? 'stale' : 'unchecked'
    Object.assign(draft, {
      target: result.run, original, revision: result.draftRevision, applyRevision: result.applyRevision,
      edits: result.edits, editable: result.editable, code: result.code ?? null, initialBaseline, initialSaveAck: null,
    })
    if (keepLocal && (changedEpoch || !fromLocalWrite && !localMatches && authorityChanged)) {
      if (!draft.error || draft.error.kind !== 'conflict') markDraftConflict(draft, result.draftRevision, true)
    }
    if (draft.error?.kind === 'conflict') {
      if (result.draftRevision >= draft.error.revision) draft.error.read = true
    } else if (draft.error?.kind === 'unsaved' && result.draftRevision !== null) {
      draft.error = null
    } else if (!draftRetry && !needsAck && (fromLocalWrite || (localMatches && !flight && !draft.retry))) {
      draft.error = null
      draft.retry = null
    }
    // Every POST in an explicit Retry settles through its transport or timeout.
    if (flight && !draftRetry) {
      if (!flight.needsAck && fromLocalWrite || flight.input.action === 'retryReady' && result.run.state === 'ready') {
        confirmDraftWrite(flight, result.draftRevision, result.edits)
        flight.resolve(true)
      } else if (draft.error?.kind === 'conflict') flight.resolve(false)
    }
    ctx.setPendingConfirm(null)
    ctx.applyGuard.settleRejectedPreview(result)
    const nextState = ctx.applyGuard.applyingLocally() || result.run.state === 'applying' || ctx.applyGuard.rejectedApplySettling()
      ? 'applying' : 'ready'
    ctx.setState(nextState)
    if (ctx.ownsEditor() && nextState === 'ready') ctx.setLockPhase('preview')
    if (!draft.error && !ctx.getCancelPrompt()) scheduleDraft()
    ctx.publish()
    return true
  }

  return {
    get current() { return draft },
    get retry() { return draftRetry },
    get deferring() { return deferring },
    set deferring(value) { deferring = value },
    localEdits,
    draftDirty,
    observeDraftDocument,
    observeHostEpoch,
    clearInitialSaveAckIfStale,
    resetDocumentObservation,
    hasDraftAuthority,
    previewBaselineStale,
    draftStatus,
    clearDraftTimer,
    clearDraft,
    scheduleDraft,
    draftIdentity,
    sendDraft,
    flushDraft,
    retryDraft,
    resolveDraftConflict,
    presentPreview,
  }
}
