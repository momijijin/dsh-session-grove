/** Read-only lifecycle observer. A target change invalidates replies, not the
 * status lane: even a detached request must settle before the next status GET. */
import {
  API_ERRORS, ORGANIZE_PROTOCOL, isOrganizePreviewState, isOrganizeRunSnapshot, isOrganizePreviewResult, isOrganizeReceiptResult,
} from './api.js'

const POINTER_KEY = 'dsh-session-grove.organize.run.v1'
const POLL_MS = 2000
const BACKOFF_MS = 10000
const READ_TIMEOUT_MS = 10000
const MAX_DELIVERED_RECEIPTS = 16
const MAX_ANONYMOUS_CLOSES = 16
const WORK_STATES = new Set(['queued', 'running', 'cancelling'])
const isLive = (run) => WORK_STATES.has(run.state) || isOrganizePreviewState(run.state)
const CANCEL_STATES = new Set(['cancelling', 'cancelled'])
const isSuccess = (run) => run.state === 'closed' && run.applyOutcome === 'success'
const occupiesSlot = (run) => isLive(run) || run.settling === true
const needsResult = (run) => run && (isOrganizePreviewState(run.state) || isSuccess(run))
const usableId = (id) => typeof id === 'string' && id.length > 0 && id.length <= 128
const sameResultVersion = (a, b) => a && b && a.profileId === b.profileId && a.runId === b.runId &&
  a.hostEpoch === b.hostEpoch && a.state === b.state && a.draftRevision === b.draftRevision &&
  a.applyRevision === b.applyRevision && a.attemptId === b.attemptId && a.applyOutcome === b.applyOutcome &&
  (isSuccess(a) || Boolean(a.settling) === Boolean(b.settling))
const lowerVersion = (next, previous) => Number.isSafeInteger(next) && Number.isSafeInteger(previous) && next < previous
const regressedVersion = (next, previous) =>
  lowerVersion(next.draftRevision, previous.draftRevision) || lowerVersion(next.applyRevision, previous.applyRevision)
const sameCancelIdentity = (baseline, run) => run?.profileId === baseline.profileId && run.runId === baseline.runId &&
  run.hostEpoch === baseline.hostEpoch && run.planId === baseline.planId && run.acceptedAt === baseline.acceptedAt
const anonymousCloseKey = (run) => JSON.stringify({
  seq: run.seq, updatedAt: run.updatedAt, stage: run.stage,
  acceptedAt: Number.isFinite(run.acceptedAt) ? run.acceptedAt : undefined,
  draftRevision: run.draftRevision, applyRevision: run.applyRevision,
  attemptId: run.attemptId, applyOutcome: run.applyOutcome,
  errorCode: run.error?.code, errorStage: run.error?.stage, errorReason: run.error?.reason,
})
const rememberAnonymousClose = (closes, key) => {
  closes.add(key)
  if (closes.size > MAX_ANONYMOUS_CLOSES) closes.delete(closes.values().next().value)
}
const readFailure = { ok: false, code: API_ERRORS.NETWORK }
const protocolFailure = { ok: false, code: API_ERRORS.NOT_JSON }
const transient = (reply) => reply?.code === API_ERRORS.NETWORK || reply?.status >= 500 ||
  (reply?.code === API_ERRORS.NOT_JSON && reply?.status >= 200 && reply?.status < 300)

const shouldDeliverReceipt = (delivered, receipt, hostEpoch, replay) => {
  const key = JSON.stringify([receipt.profileId, receipt.runId, receipt.planId, receipt.attemptId,
    receipt.draftRevision, receipt.baseRevision, receipt.afterRevision, receipt.baselineDigest])
  const firstEpoch = delivered.get(key)
  // An explicit named Result refresh can replay a receipt within its original epoch.
  if (firstEpoch !== undefined) return replay && firstEpoch === hostEpoch
  delivered.set(key, hostEpoch)
  if (delivered.size > MAX_DELIVERED_RECEIPTS) delivered.delete(delivered.keys().next().value)
  return true
}

const hasReceiptFor = (job, run) => {
  const delivered = job.receiptedRun
  return delivered && isSuccess(run) && delivered.profileId === run.profileId && delivered.runId === run.runId &&
    (run.planId === undefined || run.planId === delivered.planId) &&
    delivered.attemptId === run.attemptId && delivered.draftRevision === run.draftRevision &&
    delivered.applyRevision === run.applyRevision
}

const browserConnectivity = {
  visible() {
    const document = globalThis.document
    return document?.visibilityState !== 'hidden' && document?.hasFocus?.() !== false
  },
  online: () => globalThis.navigator?.onLine !== false,
  subscribe(listener) {
    const document = globalThis.document
    const events = ['focus', 'blur', 'online', 'offline']
    document?.addEventListener?.('visibilitychange', listener)
    for (const event of events) globalThis.addEventListener?.(event, listener)
    return () => {
      document?.removeEventListener?.('visibilitychange', listener)
      for (const event of events) globalThis.removeEventListener?.(event, listener)
    }
  },
}

const createOrganizeRunObserver = ({
  api, now = () => Date.now(), timers = globalThis, connectivity = browserConnectivity,
  storage, onUpdate = () => {},
}) => {
  let target = null
  let disposed = false
  let statusFlight = null
  let statusRequestSerial = 0
  let resultFlight = null
  let timer = null
  let visible = connectivity.visible()
  let online = connectivity.online()
  let foregroundGeneration = 0

  const pointerValue = () => storage?.getItem?.(POINTER_KEY) ?? null
  const loadPointer = () => {
    const value = JSON.parse(pointerValue() ?? 'null')
    return usableId(value?.profileId) && usableId(value?.runId) ? value : null
  }
  const readPointer = () => {
    try { return loadPointer() } catch { return null }
  }
  const remember = (profileId, runId, { replace = false, pointerAtStart } = {}) => {
    try {
      if (pointerAtStart !== undefined && pointerValue() !== pointerAtStart) return
      const current = replace ? null : loadPointer()
      if (current && (current.profileId !== profileId || current.runId !== runId)) return
      storage?.setItem?.(POINTER_KEY, JSON.stringify({ profileId, runId }))
    } catch { /* advisory only */ }
  }
  const forget = (profileId, runId) => {
    const current = readPointer()
    if (current?.profileId !== profileId || current.runId !== runId) return
    try { storage?.removeItem?.(POINTER_KEY) } catch { /* advisory only */ }
  }
  const clearTimer = () => {
    if (timer !== null) timers.clearTimeout(timer)
    timer = null
  }
  // A cached receipt suppresses further Result reads. Publish it only on delivery.
  const emit = (job, result = job.result?.receipt ? null : job.result) => {
    if (target !== job) return
    onUpdate({
      profileId: job.profileId, runId: job.runId, run: job.run, result,
      checking: !job.checked, missing: job.missing, statusError: job.statusError, resultError: job.resultError,
      namedStatusProof: job.namedStatusProof,
      connection: job.statusError ? 'unavailable' : !online || job.statusRetry || job.resultRetry ? 'reconnecting' : 'connected',
    })
  }
  const schedule = () => {
    clearTimer()
    const job = target
    if (!job || statusFlight || job.paused || job.stopped || !visible || !online) return
    if (job.due <= now()) {
      void readStatus(job)
      return
    }
    timer = timers.setTimeout(() => {
      timer = null
      schedule()
    }, job.due - now())
    timer?.unref?.()
  }
  const defer = (job) => {
    job.due = now() + (job.statusRetry || job.resultRetry ? BACKOFF_MS : POLL_MS)
  }
  const clearResult = (job) => {
    if (resultFlight?.job === job) resultFlight.controller.abort()
    job.resultGeneration += 1
    job.result = null
    job.resultError = null
    job.resultRetry = false
    job.resultRetryAt = 0
    job.replayReceipt = false
  }
  const startDiscovery = (job, phase = 'fallback', keepChecked = false) => {
    job.fallback = null
    job.discoverOnTerminal = false
    job.discovery = phase
    job.runId = undefined
    job.checked = keepChecked
    return true
  }
  const searchAfterTerminal = (job, receivedReceipt = false) => {
    const verifiedTerminal = job.statusPlanId !== undefined && job.run.settling !== true
    if (job.discovery === 'await-settlement') {
      return job.run.settling !== true && startDiscovery(job, 'fallback', verifiedTerminal)
    }
    const shouldDiscover = job.discoverOnTerminal || job.fallback === 'pointer' || (receivedReceipt && job.fallback === 'receipt')
    return shouldDiscover && startDiscovery(job, receivedReceipt ? 'receipt' : 'fallback', verifiedTerminal)
  }
  const acceptDiscoveredRun = (job, run, { changedPlan = false } = {}) => {
    // Default Status can see the occupied slot or the same receipt just after
    // release. Both leave a single post-settlement probe for a replacement.
    // A successful reused ID also gets this probe after its own receipt.
    const needsProbe = isSuccess(run) && (changedPlan || run.settling === true ||
      (job.discovery === 'receipt' && hasReceiptFor(job, run)))
    job.discovery = needsProbe ? 'await-settlement' : null
    job.runId = run.runId
  }
  const readResult = async (job) => {
    const run = job?.run
    if (!needsResult(run) || target !== job || job.runId !== run.runId || !visible || !online || job.result || job.resultError || resultFlight ||
      job.pendingConfirmation || job.statusError || job.statusRetry || !job.checked ||
      job.statusGeneration !== foregroundGeneration || now() < job.resultRetryAt) return
    const generation = job.resultGeneration
    const foreground = foregroundGeneration
    const controller = new AbortController()
    resultFlight = { controller, job }
    const deadline = timers.setTimeout(() => controller.abort(), READ_TIMEOUT_MS)
    deadline?.unref?.()
    let reply
    try {
      reply = await api.organizeRunResult({ profileId: run.profileId, runId: run.runId }, { signal: controller.signal })
    } catch { reply = readFailure }
    finally {
      timers.clearTimeout(deadline)
      resultFlight = null
    }
    if (target !== job || job.resultGeneration !== generation || foreground !== foregroundGeneration) {
      // The replacement may already have read status while the aborted
      // physical request was settling. Use its current identity now.
      void readResult(target)
      return
    }
    if (job.pendingConfirmation || job.statusError || job.statusRetry || !job.checked) return
    if (controller.signal.aborted) reply = readFailure
    const current = job.run
    const success = isSuccess(current)
    const identity = { ...current, planId: job.statusPlanId }
    const validReply = reply?.status === 200 && (success
      ? isOrganizeReceiptResult(reply, identity) && reply.receipt.attemptId === current.attemptId &&
        reply.receipt.draftRevision === current.draftRevision
      : isOrganizePreviewResult(reply, identity) && sameResultVersion(reply.run, current) && reply.run.seq >= run.seq)
    const planId = success ? reply?.receipt?.planId : reply?.planId
    const baseRevision = success ? reply?.receipt?.baseRevision : reply?.snapshot?.docRevision
    if (validReply && (!job.plan || (job.plan.planId === planId && job.plan.baseRevision === baseRevision))) {
      job.plan = { planId, baseRevision }
      job.result = reply
      job.resultRetry = false
      if (success) job.receiptedRun = { ...current, planId }
      const publishResult = !success || shouldDeliverReceipt(job.deliveredReceipts, reply.receipt, current.hostEpoch, job.replayReceipt)
      job.replayReceipt = false
      emit(job, publishResult ? reply : null)
      if (target === job && success) {
        forget(job.profileId, current.runId)
        if (searchAfterTerminal(job, true)) job.due = now()
        else if (job.resultGeneration === generation) job.stopped = current.settling !== true
        schedule()
      }
      return
    }
    job.namedStatusProof = null
    if (reply?.ok === true || transient(reply) || reply?.code === API_ERRORS.ORGANIZE_RUN_NOT_READY) {
      job.resultRetry = true
      job.resultRetryAt = now() + BACKOFF_MS
      if (!job.wake) defer(job)
      schedule()
    } else {
      job.resultRetry = false
      job.resultError = reply?.ok === false ? reply : protocolFailure
    }
    emit(job)
  }

  const consume = (job, reply, { serial, beganBeforeAdmissionSettled, fromDiscovery = false, pointerAtStart } = {}) => {
    const previousProof = job.namedStatusProof
    job.namedStatusProof = null
    const received = reply?.run
    const retained = job.run
    const validEnvelope = reply?.ok === true && reply.status === 200 && reply.protocol === ORGANIZE_PROTOCOL
    if (validEnvelope && isOrganizeRunSnapshot(received) && received.profileId === job.profileId &&
      (!job.runId || received.runId === job.runId)) {
      const previous = retained?.runId === received.runId ? retained : null
      const sameEpoch = previous?.hostEpoch === received.hostEpoch
      const named = serial !== undefined && !fromDiscovery
      const lastComparable = job.lastComparableRun
      const sameRunIdentity = lastComparable?.runId === received.runId
      const sameIdentityEpoch = sameRunIdentity && lastComparable.hostEpoch === received.hostEpoch
      if (sameRunIdentity && job.retiredEpochs.has(received.hostEpoch)) return false
      if (sameIdentityEpoch && job.retiredPlans.has(received.planId)) {
        if (named && WORK_STATES.has(previous?.state)) job.namedStatusProof = previousProof
        return false
      }

      const priorPlan = sameIdentityEpoch ? lastComparable.planId : undefined
      const planless = received.planId === undefined
      const planlessWork = planless && WORK_STATES.has(received.state)
      const changedPlan = priorPlan !== undefined && !planless && received.planId !== priorPlan
      const rediscovering = fromDiscovery && job.discovery === 'identity'
      const reconfirmingPlan = rediscovering && sameIdentityEpoch && !planless
      const discoveringWork = rediscovering && sameIdentityEpoch && planlessWork
      if (rediscovering && !occupiesSlot(received) && !(reconfirmingPlan && isSuccess(received))) return false
      // Skip a repeat of the verified terminal while another plan is under
      // consideration. Retirement waits for positive named evidence.
      if (job.tentativePlans.size > 0 && !planless && received.planId === priorPlan && !isLive(lastComparable)) return false
      if (fromDiscovery && (changedPlan || reconfirmingPlan || discoveringWork)) {
        if (changedPlan) job.tentativePlans.add(received.planId)
        job.pendingConfirmation = { allowPlanlessWork: discoveringWork, fromIdentityProbe: rediscovering, rechecked: false }
        acceptDiscoveredRun(job, received, { changedPlan: changedPlan && !rediscovering })
        job.checked = false
        return true
      }
      const pendingConfirmation = named && sameIdentityEpoch ? job.pendingConfirmation : null
      const awaitingAfterAnonymousExit = previous !== null && priorPlan !== undefined && job.statusPlanId === undefined
      const observingPlanlessWork = awaitingAfterAnonymousExit && WORK_STATES.has(previous.state)
      const confirmedWork = pendingConfirmation?.allowPlanlessWork && planlessWork
      const planlessTerminal = planless && !isLive(received) && !isSuccess(received)
      const closeKey = named && sameIdentityEpoch && planlessTerminal && received.state === 'closed'
        ? anonymousCloseKey(received) : null
      if (pendingConfirmation && planless && !confirmedWork && (!planlessTerminal || received.state === 'closed')) {
        // An anonymous close can be a replay of the old plan's terminal.
        // Keep the named target and allow one timed recheck before requiring refresh.
        if (closeKey !== null) rememberAnonymousClose(job.anonymousCloses, closeKey)
        if (pendingConfirmation.rechecked) {
          job.statusRetry = false
          job.statusError = protocolFailure
          job.checked = true
          job.stopped = true
        }
        pendingConfirmation.rechecked = true
        return false
      }
      // Rediscovered work has its own sequence. A close already seen at
      // the identity boundary cannot stop polling the recovered generation.
      if (closeKey !== null && job.anonymousCloses.has(closeKey) && previous && isLive(previous)) {
        if (WORK_STATES.has(previous.state)) job.namedStatusProof = previousProof
        return false
      }
      const lostIdentity = named && planlessTerminal && !observingPlanlessWork &&
        (priorPlan !== undefined || pendingConfirmation !== null)
      const unplannedGeneration = planless && (confirmedWork || observingPlanlessWork && (planlessWork || planlessTerminal))
      if (serial !== undefined && planless && priorPlan !== undefined && !lostIdentity && !unplannedGeneration) {
        // Keep the last comparable sequence and withdraw Result and action
        // authority until a Status with identity confirms the current plan.
        clearResult(job)
        job.statusRetry = true
        return false
      }

      const newGeneration = changedPlan || lostIdentity || rediscovering || confirmedWork
      const baseline = awaitingAfterAnonymousExit && !unplannedGeneration ? lastComparable : previous
      const comparable = sameEpoch && !newGeneration
      const sameSeq = comparable && baseline.seq === received.seq
      const inconsistent = comparable && (sameSeq
        ? !sameResultVersion(baseline, received) || Boolean(baseline.settling) !== Boolean(received.settling)
        : received.seq > baseline.seq && (regressedVersion(received, baseline) || (isSuccess(baseline) && !isSuccess(received))))
      if (inconsistent) {
        job.statusRetry = true
        return false
      }
      const olderDiscoveredTerminal = fromDiscovery && job.discovery && !occupiesSlot(received) &&
        retained?.updatedAt >= received.updatedAt && (!previous || (sameEpoch && received.seq <= previous.seq))
      if (comparable && received.seq < baseline.seq && !olderDiscoveredTerminal) return false
      job.checked = true
      job.statusRetry = false
      job.statusError = null
      if (olderDiscoveredTerminal) {
        acceptDiscoveredRun(job, retained)
        if (job.discovery === 'await-settlement' && hasReceiptFor(job, retained) && searchAfterTerminal(job)) return true
        job.stopped = retained.settling !== true
        return false
      }
      if (serial !== undefined) job.statusGeneration = foregroundGeneration
      job.cancelNeedsNamed = sameIdentityEpoch && (job.cancelNeedsNamed || newGeneration ||
        job.missing?.admissionState === 'closed' || (sameEpoch && received.acceptedAt !== previous.acceptedAt))
      job.missing = null
      if (fromDiscovery) acceptDiscoveredRun(job, received)
      if (!sameRunIdentity) job.retiredEpochs.clear()
      else if (!sameIdentityEpoch) job.retiredEpochs.add(lastComparable.hostEpoch)
      if (!sameIdentityEpoch) {
        job.retiredPlans.clear()
        job.tentativePlans.clear()
        job.anonymousCloses.clear()
      } else if (named && !planless) {
        if (changedPlan) job.retiredPlans.add(priorPlan)
        for (const candidate of job.tentativePlans) {
          if (candidate !== received.planId) job.retiredPlans.add(candidate)
        }
        job.tentativePlans.clear()
      }
      if (lostIdentity && closeKey !== null) rememberAnonymousClose(job.anonymousCloses, closeKey)
      if (job.pendingConfirmation) {
        job.pendingConfirmation = null
        acceptDiscoveredRun(job, received, { changedPlan: changedPlan && !pendingConfirmation?.fromIdentityProbe })
      }

      // A legacy Result may have supplied a display identity before Status learned its plan.
      const nextPlan = lostIdentity || unplannedGeneration ? undefined : received.planId ?? priorPlan
      // Named pre-preview work has its own sequence in job.run. Keep the
      // last planned snapshot for a possible named reacquisition of that plan.
      if (!lostIdentity && !unplannedGeneration) {
        job.lastComparableRun = received.planId === nextPlan ? received : { ...received, planId: nextPlan }
      }
      const mismatchedResult = nextPlan !== undefined && job.plan && job.plan.planId !== nextPlan
      if (!previous || newGeneration || mismatchedResult) {
        job.plan = null
        job.receiptedRun = null
      }
      job.statusPlanId = nextPlan
      if (newGeneration || mismatchedResult || !sameResultVersion(previous, received)) clearResult(job)

      if (named && (!sameSeq || received.planId === nextPlan)) {
        job.namedStatusProof = { serial, run: received, missing: null }
      }
      if (!sameSeq || (received.planId !== undefined && previous?.planId === undefined)) {
        if (!sameEpoch || newGeneration || received.acceptedAt !== previous.acceptedAt) job.cancelGeneration += 1
        job.run = received
        job.runId = received.runId
        if (isLive(received)) {
          // A live pointer can still fall through on a receipt or an authoritative named absence.
          if (job.fallback === 'pointer') job.fallback = 'receipt'
          // Default discovery may replace only the pointer it read before the request.
          if (!fromDiscovery || pointerAtStart !== undefined) {
            remember(job.profileId, job.runId, { replace: fromDiscovery, pointerAtStart })
          }
        } else if (!isSuccess(received)) {
          forget(job.profileId, job.runId)
          // A terminal received while confirming the default probe completes that probe.
          if (lostIdentity && !pendingConfirmation?.fromIdentityProbe) return startDiscovery(job, 'identity', true)
          if (searchAfterTerminal(job)) return true
          job.stopped = true
        } else if (hasReceiptFor(job, received) && received.settling !== true) {
          if (job.discovery === 'await-settlement') return searchAfterTerminal(job)
          // A cleared Result still needs its named reread when discovery is finished.
          if (job.result?.receipt) job.stopped = true
        }
      }
      return false
    }
    if (job.runId && reply?.ok === false && reply.status === 404 && reply.code === API_ERRORS.ORGANIZE_RUN_NOT_FOUND) {
      const admissionState = ['accepting', 'unconsumed', 'closed'].includes(reply.admissionState) ? reply.admissionState : null
      // Temporary absence from a read begun before POST settlement cannot
      // authorize replay. Irrevocable named closure needs no delivered ACK.
      if (!job.run && beganBeforeAdmissionSettled && admissionState !== 'closed') return !job.admissionPending
      job.missing = { runId: job.runId, admissionState }
      job.statusRetry = false
      job.checked = false
      if (admissionState !== 'closed') {
        // Incomplete or live negative evidence never retires the named ID.
        // Retain real prior progress, but close preview authority on ambiguity.
        job.statusError = job.run ? protocolFailure : null
        if (job.run) clearResult(job)
        return false
      }
      job.statusError = null
      if (serial !== undefined && !fromDiscovery) {
        job.namedStatusProof = { serial, run: null, missing: { profileId: job.profileId, ...job.missing } }
      }
      job.pendingConfirmation = null
      if (job.lastComparableRun?.planId !== undefined) job.retiredPlans.add(job.lastComparableRun.planId)
      job.cancelGeneration += 1
      job.run = null
      job.plan = null
      job.statusPlanId = undefined
      job.receiptedRun = null
      clearResult(job)
      forget(job.profileId, job.runId)
      if (job.discovery === 'await-settlement' || job.fallback || job.keepMissing || job.discoverOnTerminal) {
        job.keepMissing = false
        return startDiscovery(job)
      }
      job.checked = true
      job.stopped = true
      return false
    }
    if (!job.runId && validEnvelope && received === null) {
      if (job.discovery && job.run) job.runId = job.run.runId
      job.discovery = null
      job.checked = true
      job.stopped = true
      job.statusRetry = false
      job.statusError = null
      return false
    }
    const failure = reply?.ok === false ? reply : protocolFailure
    if (job.missing?.admissionState !== 'closed') job.missing = null
    // A malformed success carries no lifecycle evidence. Keep the last good
    // snapshot and its result, and leave the read lane available for recovery.
    job.statusRetry = reply?.ok === true || (reply?.status >= 200 && reply.status < 300) || transient(failure)
    if (!job.statusRetry) {
      job.statusError = failure
      job.checked = true
      job.stopped = true
    }
    return false
  }

  async function readStatus(job) {
    const flight = new AbortController()
    const foreground = foregroundGeneration
    statusFlight = flight
    job.wake = false
    const timeout = timers.setTimeout(() => flight.abort(), READ_TIMEOUT_MS)
    timeout?.unref?.()
    const beganBeforeAdmissionSettled = job.admissionPending
    const runId = job.runId
    let pointerAtStart
    if (!runId) {
      try { pointerAtStart = pointerValue() } catch { /* leave the pointer alone */ }
    }
    const serial = ++statusRequestSerial
    let reply
    try {
      reply = await api.organizeRunStatus(
        { profileId: job.profileId, ...(runId ? { runId } : {}) }, { signal: flight.signal },
      )
    } catch {
      reply = readFailure
    }
    try {
      // A receipt or stop can schedule discovery while a named GET is
      // outstanding. Its completion still belongs to the named query.
      if (target !== job || job.runId !== runId || foreground !== foregroundGeneration) return
      job.lastStatusNamed = runId !== undefined
      const readAgain = consume(job, flight.signal.aborted ? readFailure : reply, {
        serial, beganBeforeAdmissionSettled, fromDiscovery: !runId, pointerAtStart,
      })
      // Identity-loss discovery is a single advisory read. If it found no
      // current slot, keep displaying the verified terminal and allow dismissal.
      if (!runId && job.discovery === 'identity') {
        job.discovery = null
        job.runId = job.run.runId
        job.stopped = true
      }
      if (readAgain || job.wake) job.due = now()
      else defer(job)
      emit(job)
      void readResult(job)
    } finally {
      timers.clearTimeout(timeout)
      statusFlight = null
      schedule()
    }
  }

  const attach = (profileId, runId, {
    fallback = null, paused = false, admissionPending = false, keepMissing = false, discoverOnTerminal = false,
  } = {}) => {
    clearTimer()
    target = null
    statusFlight?.abort()
    resultFlight?.controller.abort()
    if (disposed || !usableId(profileId)) return
    target = {
      profileId, runId, fallback, paused, admissionPending, keepMissing, discoverOnTerminal, due: now(),
      discovery: null, pendingConfirmation: null,
      // Default Status plan IDs in the last comparable run and epoch remain
      // tentative through anonymous transitions until a named plan is accepted.
      tentativePlans: new Set(),
      anonymousCloses: new Set(),
      checked: false, stopped: false, wake: false,
      run: null, plan: null, statusPlanId: undefined, result: null, resultError: null, statusError: null,
      namedStatusProof: null, lastStatusNamed: false, cancelGeneration: 0, cancelNeedsNamed: false,
      lastComparableRun: null, retiredPlans: new Set(),
      statusRetry: false, resultRetry: false, resultRetryAt: 0, resultGeneration: 0, missing: null, retiredEpochs: new Set(),
      // Delivery and settlement discovery survive Result refreshes for this attachment.
      receiptedRun: null, deliveredReceipts: new Map(), replayReceipt: false,
    }
    emit(target)
    schedule()
  }
  const watch = (input, { paused = false, admissionPending = paused, keepMissing = false, discoverOnTerminal = false } = {}) => {
    if (!disposed && usableId(input?.profileId) && usableId(input.runId)) {
      remember(input.profileId, input.runId, { replace: true })
      attach(input.profileId, input.runId, { paused, admissionPending, keepMissing, discoverOnTerminal })
    } else attach(null)
  }
  const discover = ({ profileId }) => {
    const pointer = readPointer()
    if (pointer?.profileId === profileId) attach(profileId, pointer.runId, { fallback: 'pointer' })
    else attach(profileId)
  }
  const refresh = ({ result = false } = {}) => {
    const floor = statusRequestSerial
    if (!target || (target.stopped && !target.statusError && !(result && needsResult(target.run)))) return floor
    const job = target
    if (job.stopped && job.pendingConfirmation) job.pendingConfirmation.rechecked = false
    if (result) {
      clearResult(job)
      job.replayReceipt = Boolean(job.run && hasReceiptFor(job, job.run) && !job.discovery)
    }
    else job.resultError = null
    job.stopped = false
    job.paused = false
    job.wake = true
    job.due = now()
    job.resultRetryAt = 0
    if (result) emit(job)
    schedule()
    return floor
  }
  const publishStop = (job, reply) => {
    const discoverAgain = consume(job, reply)
    emit(job)
    if (discoverAgain) refresh()
  }
  const acceptStop = (reply) => {
    const job = target
    const run = reply?.run
    if (!job?.run || job.pendingConfirmation || reply?.ok !== true || reply.status !== 200 || reply.protocol !== ORGANIZE_PROTOCOL ||
        !isOrganizeRunSnapshot(run) || run.state !== 'closed' || isSuccess(run) || isSuccess(job.run) ||
        run.profileId !== job.run.profileId || run.runId !== job.runId || run.hostEpoch !== job.run.hostEpoch ||
        run.seq < job.run.seq || regressedVersion(run, job.run) ||
        (run.seq === job.run.seq && !sameResultVersion(run, job.run))) return false
    if (job.statusPlanId === undefined && job.lastComparableRun?.planId !== undefined) return false
    if ((run.planId !== undefined && job.statusPlanId !== undefined && run.planId !== job.statusPlanId) ||
        job.retiredPlans.has(run.planId) || (run.planId === undefined && job.retiredPlans.size > 0)) return false
    publishStop(job, reply)
    return true
  }
  const hasCancelStatusAuthority = (job, run) => {
    const named = job.namedStatusProof?.run
    if (!named) return !job.lastStatusNamed && !job.cancelNeedsNamed
    return sameCancelIdentity(run, named) && named.seq === run.seq && sameResultVersion(run, named) &&
      (!job.cancelNeedsNamed || named.planId !== undefined || Number.isFinite(named.acceptedAt))
  }
  const cancellableSnapshot = (job) => {
    const observed = job?.run
    if (!observed || job.runId !== observed.runId || job.pendingConfirmation || !job.checked || job.statusError || job.statusRetry ||
        !online || job.statusGeneration !== foregroundGeneration || !['queued', 'running'].includes(observed.state) ||
        (observed.acceptedAt !== undefined && !Number.isFinite(observed.acceptedAt)) || !hasCancelStatusAuthority(job, observed)) return null
    return observed
  }
  const canCancel = () => cancellableSnapshot(target) !== null
  const captureCancel = () => {
    const job = target
    const observed = cancellableSnapshot(job)
    if (!observed) return null
    const baseline = { ...observed }
    const namedOnly = job.cancelNeedsNamed

    const generation = job.cancelGeneration
    const isCurrent = () => target === job && job.cancelGeneration === generation
    const matches = (run) => sameCancelIdentity(baseline, run)
    const accept = (reply) => {
      const run = reply?.run
      if (!isCurrent() || reply?.ok !== true || reply.status !== 200 || reply.protocol !== ORGANIZE_PROTOCOL ||
          !isOrganizeRunSnapshot(run) || !CANCEL_STATES.has(run.state) || !matches(run) || run.seq <= baseline.seq ||
          (namedOnly && run.updatedAt < baseline.updatedAt) || regressedVersion(run, baseline)) return false

      // The reply owns this request even when only named Status can advance the display.
      const current = job.run
      if (!namedOnly && online && job.statusGeneration === foregroundGeneration &&
          !job.pendingConfirmation && !job.statusError && !job.statusRetry && !job.missing &&
          job.runId === current?.runId && matches(current) && WORK_STATES.has(current.state) &&
          hasCancelStatusAuthority(job, current) && run.seq > current.seq && !regressedVersion(run, current)) publishStop(job, reply)
      return true
    }
    return { isCurrent, matches, accept }
  }
  const settleAdmission = () => {
    if (!target?.admissionPending) return
    target.admissionPending = false
    if (target.paused || (!target.run && !statusFlight)) refresh()
  }
  const unsubscribe = connectivity.subscribe(() => {
    const wasActive = visible && online
    const wasOnline = online
    visible = connectivity.visible()
    online = connectivity.online()
    const job = target
    if (!job) return
    const active = visible && online
    let authorityRevoked = false
    if (wasActive && !active) {
      // An aborted request keeps its read lane until it settles.
      // A new foreground Status must confirm the run before reading Result.
      foregroundGeneration += 1
      const retryAdmission = job.missing?.admissionState === 'unconsumed'
      authorityRevoked = job.namedStatusProof !== null || retryAdmission
      job.namedStatusProof = null
      if (retryAdmission) job.missing = null
      statusFlight?.abort()
      resultFlight?.controller.abort()
    }
    if (authorityRevoked || wasOnline !== online) emit(job)
    if (active && !wasActive && target === job && !job.paused) refresh()
    else schedule()
  })
  const dispose = () => {
    if (disposed) return
    disposed = true
    watch(null)
    unsubscribe?.()
  }
  return { watch, discover, refresh, acceptStop, canCancel, captureCancel, settleAdmission, dispose }
}

export { createOrganizeRunObserver, isOrganizeRunSnapshot }
