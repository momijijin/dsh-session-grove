/**
 * Pure draft debounce & CAS write scheduler for smart-organize preview edits.
 *
 * Receives only a narrow dependency surface (`api`, `timers`, `now`,
 * `getDraftInput`, `onSaved`, `onConflict`, `onError`, `onChange`) with zero
 * controller back-references or circular dependencies.
 */
import { API_ERRORS } from './api.js'
import { allowsPlan, awaitWrite, sameTarget } from './organize-apply-guard.js'
import { draftEdits, sameDraftEdits } from './organize-draft.js'
import { isOrganizeRunSnapshot } from './organize-run-observer.js'

const SAVE_DELAY = 250

export const markDraftConflict = (target, revision, read = false) => {
  target.retry = null
  target.error = { kind: 'conflict', code: API_ERRORS.ORGANIZE_DRAFT_CONFLICT, revision, read }
}

export const matchesNewDraft = (request, state, revision, applyRevision, edits) =>
  request?.input.edits && state === 'ready' && request.applyRevision === applyRevision &&
  revision > request.input.draftRevision && sameDraftEdits(request.input.edits, edits)

export const confirmDraftWrite = (flight, revision, edits) => {
  if (!flight.needsAck && flight.input.edits && revision === flight.input.draftRevision + 1 &&
      sameDraftEdits(flight.input.edits, edits)) {
    flight.confirmed = true
  }
}

export const coversInitialSave = (run, ack) => run.state === 'ready' &&
  run.draftRevision >= ack.draftRevision && run.applyRevision >= ack.applyRevision

/** Create the draft debounce + CAS write scheduler. */
export const createOrganizeDraftSync = ({
  api, timers, now = () => Date.now(), getDraftInput, onSaved, onConflict, onError, onChange,
}) => {
  let draft = null
  let retry = null
  let timer = null
  let deferring = false
  let lastSavedAt = null

  const localEdits = (items, groups) => draftEdits(draft.original, items, groups)
  const isDirty = (items, groups) => draft !== null && !sameDraftEdits(localEdits(items, groups), draft.edits)

  const clearTimer = () => {
    if (timer !== null) timers.clearTimeout(timer)
    timer = null
  }

  const clear = () => {
    clearTimer()
    draft?.flight?.resolve(false)
    draft = null
    retry = null
    deferring = false
  }

  const beginReplacement = () => {
    draft?.flight?.resolve(false)
    retry = null
    clearTimer()
    draft = { error: null, flight: null, retry: null }
    return draft
  }

  const schedule = () => {
    clearTimer()
    if (!draft || draft.error || draft.flight) return
    const input = getDraftInput()
    if (!input.canSchedule || !isDirty(input.items, input.groups)) return
    timer = timers.setTimeout(() => {
      timer = null
      void flush()
    }, SAVE_DELAY) ?? null
    timer?.unref?.()
  }

  const writeDraft = async (target, flight) => {
    const { input } = flight
    const reply = await awaitWrite(timers, () => api.organizeDraft(input))
    const current = getDraftInput()
    const observed = current.observed
    if (target !== draft || target.flight !== flight || !sameTarget(target.target, observed) || !current.active) return false
    const success = reply?.ok === true && reply.status === 200
    if (input.action === 'retryReady') {
      if (current.planId !== input.planId || !sameTarget(input, observed)) return false
      const awaitingPreview = observed.state === 'preview-unsaved' || observed.state === 'ready'
      const ack = reply?.run
      const confirmed = success && isOrganizeRunSnapshot(ack) && ack.state === 'ready' &&
        sameTarget(input, ack) && allowsPlan(ack, input.planId) && ack.draftRevision === reply.draftRevision
      if (confirmed) {
        if (awaitingPreview && !coversInitialSave(target.target, ack)) {
          target.initialSaveAck = ack
          if (target.error?.kind === 'unsaved') target.error = null
          lastSavedAt = now()
          onSaved?.({ kind: 'initial', resultRefresh: true, target, flight })
        }
      } else if (awaitingPreview && target.revision === null && target.error?.kind !== 'conflict') {
        const code = reply?.code ?? API_ERRORS.ORGANIZE_PREVIEW_UNSAVED
        target.error = { kind: 'unsaved', code }
        if (code === API_ERRORS.ORGANIZE_STALE) target.initialBaseline = 'stale'
      }
      return confirmed
    }
    const code = reply?.code ?? API_ERRORS.NOT_JSON
    if (target.error?.kind === 'conflict' && (!retry || code !== API_ERRORS.ORGANIZE_DRAFT_CONFLICT)) return false
    if (success && sameDraftEdits(reply.edits, input.edits)) {
      confirmDraftWrite(flight, reply.draftRevision, reply.edits)
      if (reply.draftRevision >= target.revision) {
        target.edits = reply.edits
        target.revision = reply.draftRevision
      }
      target.retry = null
      target.error = null
      lastSavedAt = now()
      onSaved?.({ kind: 'draft', resultRefresh: flight.guardedReplay, target, flight })
      return true
    }
    if (!retry && !flight.needsAck &&
        matchesNewDraft(flight.request, target.target.state, target.revision, target.applyRevision, target.edits)) return true
    if (code === API_ERRORS.ORGANIZE_DRAFT_CONFLICT) {
      markDraftConflict(target, reply.draftRevision ?? target.revision)
      onConflict?.({ code, revision: reply.draftRevision ?? target.revision, target, flight })
    } else {
      target.error = { kind: 'error', code, needsAck: flight.needsAck }
      target.retry = code === API_ERRORS.NETWORK || code === API_ERRORS.NOT_JSON || reply?.status >= 500 ? flight.request : null
      if (code === API_ERRORS.ORGANIZE_STALE) {
        target.code = code
        target.editable = false
      }
      onError?.({ code, status: reply?.status, target, flight })
    }
    return false
  }

  const send = (target, input, { guardedReplay = false } = {}) => {
    const { promise, resolve } = Promise.withResolvers()
    const replay = input === target.retry?.input
    const request = replay ? target.retry : { input, applyRevision: target.applyRevision, document: getDraftInput().doc }
    const needsAck = input.edits != null && (target.error?.needsAck || sameDraftEdits(input.edits, target.edits))
    const flight = {
      input, request, needsAck, replay, guardedReplay, resolve,
      promise: promise.finally(() => {
        if (target.flight === flight) target.flight = null
        if (target === draft) onChange?.()
      }),
    }
    target.flight = flight
    void writeDraft(target, flight).then(resolve, () => resolve(false))
    onChange?.()
    return flight
  }

  const flush = async ({ confirmedRevision, retryOwner = null } = {}) => {
    if (retry !== retryOwner) return false
    clearTimer()
    const target = draft
    if (!target) return false
    let retrying = retryOwner !== null
    while (target === draft && retry === retryOwner) {
      const current = getDraftInput()
      if (current.preparingApply) return false
      if (retryOwner && !current.isCurrentOwner(retryOwner)) return false
      if (target.flight) {
        const saved = await target.flight.promise
        if (!saved) return false
        continue
      }
      if (target.error?.kind === 'conflict') return false
      const edits = localEdits(current.items, current.groups)
      if (confirmedRevision === undefined && sameDraftEdits(edits, target.edits) && !target.retry) {
        if (retrying) target.error = null
        return !target.error?.needsAck
      }
      if (target.error && !retrying) return false
      if (!current.canFlush) {
        if (current.observed?.state === 'ready' && sameTarget(target.target, current.observed)) {
          target.error = { ...target.error, kind: 'error', code: target.code ?? current.blockedCode }
          onChange?.()
        }
        return false
      }
      const input = target.retry?.input ?? {
        profileId: target.target.profileId,
        runId: target.target.runId,
        hostEpoch: target.target.hostEpoch,
        planId: current.planId,
        draftRevision: confirmedRevision ?? target.revision,
        edits,
      }
      confirmedRevision = undefined
      retrying = false
      if (!await send(target, input).promise) return false
    }
    return false
  }

  const runRetry = async (action, owner) => {
    const target = draft
    if (!target) return false
    retry = owner
    try {
      if (action === 'initial') return await send(target, { ...owner.identity, action: 'retryReady' }).promise
      if (action === 'replay') return await send(target, target.retry.input, { guardedReplay: true }).promise
      return await flush({ confirmedRevision: target.error?.needsAck ? target.revision : undefined, retryOwner: owner })
    } finally {
      if (retry === owner) {
        retry = null
        if (getDraftInput().isCurrentRun(owner)) {
          if (action === 'replay') schedule()
          onChange?.()
        }
      }
    }
  }

  return {
    get current() { return draft },
    get retry() { return retry },
    get deferring() { return deferring },
    set deferring(value) { deferring = value },
    get lastSavedAt() { return lastSavedAt },
    hasPendingTimer: () => timer !== null,
    localEdits, isDirty, clearTimer, clear, beginReplacement, schedule, send, flush, runRetry,
  }
}
