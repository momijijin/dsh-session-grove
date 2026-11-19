/** Read-only lifecycle observer. A target change invalidates replies, not the
 * status lane: even a detached request must settle before the next status GET. */
import { API_ERRORS } from './api.js'

const POINTER_KEY = 'dsh-session-grove.organize.run.v1'
const POLL_MS = 2000
const BACKOFF_MS = 10000
const READ_TIMEOUT_MS = 10000
const LIVE_STATES = new Set(['queued', 'running', 'cancelling', 'ready'])
const RUN_STATES = new Set([...LIVE_STATES, 'empty', 'failed', 'cancelled', 'closed', 'expired', 'interrupted'])
const usableId = (id) => typeof id === 'string' && id.length > 0 && id.length <= 128
const readFailure = { ok: false, code: API_ERRORS.NETWORK }
const protocolFailure = { ok: false, code: API_ERRORS.NOT_JSON }
const transient = (reply) => reply?.code === API_ERRORS.NETWORK || reply?.status >= 500 ||
  (reply?.code === API_ERRORS.NOT_JSON && reply?.status >= 200 && reply?.status < 300)

const browserConnectivity = {
  visible: () => globalThis.document?.visibilityState !== 'hidden',
  online: () => globalThis.navigator?.onLine !== false,
  subscribe(listener) {
    globalThis.document?.addEventListener?.('visibilitychange', listener)
    globalThis.addEventListener?.('online', listener)
    globalThis.addEventListener?.('offline', listener)
    return () => {
      globalThis.document?.removeEventListener?.('visibilitychange', listener)
      globalThis.removeEventListener?.('online', listener)
      globalThis.removeEventListener?.('offline', listener)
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
  let resultFlight = null
  let timer = null
  let visible = connectivity.visible()
  let online = connectivity.online()

  const readPointer = () => {
    try {
      const value = JSON.parse(storage?.getItem?.(POINTER_KEY) ?? 'null')
      return usableId(value?.profileId) && usableId(value?.runId) ? value : null
    } catch {
      return null
    }
  }
  const remember = (profileId, runId) => {
    try { storage?.setItem?.(POINTER_KEY, JSON.stringify({ profileId, runId })) } catch { /* advisory only */ }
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
  const emit = (job) => {
    if (target !== job) return
    onUpdate({
      profileId: job.profileId, runId: job.runId, run: job.run, result: job.result,
      checking: !job.checked, missing: job.missing, statusError: job.statusError, resultError: job.resultError,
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
    job.result = null
    job.resultError = null
    job.resultRetry = false
    job.resultRetryAt = 0
  }
  const readResult = async (job, run) => {
    if (target !== job || !visible || !online || job.result || job.resultError || resultFlight ||
      job.statusError || job.statusRetry || !job.checked || now() < job.resultRetryAt) return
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
    if (target !== job || job.run !== run) {
      // A new ready target might already have passed its status read while the
      // aborted fetch was still settling. Give that target the now-free lane.
      if (target?.run?.state === 'ready') void readResult(target, target.run)
      return
    }
    if (job.statusError || !job.checked) return
    if (controller.signal.aborted) reply = readFailure
    if (reply?.ok === true && reply.runId === run.runId && usableId(reply.planId)) {
      job.result = reply
      job.resultRetry = false
    } else if (transient(reply)) {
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

  const consume = (job, reply, beganBeforeAdmissionSettled) => {
    const received = reply?.run
    if (reply?.ok === true && received && received.profileId === job.profileId &&
      (!job.runId || received.runId === job.runId) && usableId(received.runId) && usableId(received.hostEpoch) &&
      Number.isSafeInteger(received.seq) && received.seq >= 0 && RUN_STATES.has(received.state)) {
      job.checked = true
      job.statusRetry = false
      job.statusError = null
      const retained = job.run
      if (job.searching && !LIVE_STATES.has(received.state) && retained?.updatedAt >= received.updatedAt) {
        job.runId = retained.runId
        job.stopped = true
        return false
      }
      job.searching = false
      const previous = retained?.runId === received.runId ? retained : null
      if (!previous) job.retiredEpochs.clear()
      if (previous && received.hostEpoch !== previous.hostEpoch && !job.retiredEpochs.has(received.hostEpoch)) {
        job.retiredEpochs.add(previous.hostEpoch)
        clearResult(job)
      }
      if (!previous || (!job.retiredEpochs.has(received.hostEpoch) &&
        (previous.hostEpoch !== received.hostEpoch || received.seq > previous.seq))) {
        job.run = received
        job.runId = received.runId
        job.missing = null
        if (!LIVE_STATES.has(received.state)) {
          clearResult(job)
          forget(job.profileId, job.runId)
          if (job.fallback) {
            job.fallback = false
            job.searching = true
            job.runId = undefined
            job.checked = false
            return true
          }
          job.stopped = true
        } else {
          job.fallback = false
          remember(job.profileId, job.runId)
          if (received.state !== 'ready') clearResult(job)
        }
      }
      return false
    }
    if (job.runId && reply?.status === 404 && reply.code === API_ERRORS.ORGANIZE_RUN_NOT_FOUND) {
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
      job.run = null
      clearResult(job)
      forget(job.profileId, job.runId)
      if (job.fallback || job.keepMissing) {
        job.fallback = false
        job.keepMissing = false
        job.runId = undefined
        return true
      }
      job.checked = true
      job.stopped = true
      return false
    }
    if (!job.runId && reply?.ok === true && received === null) {
      if (job.searching && job.run) job.runId = job.run.runId
      job.searching = false
      job.checked = true
      job.stopped = true
      job.statusRetry = false
      job.statusError = null
      return false
    }
    const failure = reply?.ok === false ? reply : protocolFailure
    if (job.missing?.admissionState !== 'closed') job.missing = null
    job.statusRetry = transient(failure)
    if (!job.statusRetry) {
      job.statusError = failure
      job.checked = true
      job.stopped = true
    }
    return false
  }

  async function readStatus(job) {
    const flight = new AbortController()
    statusFlight = flight
    job.wake = false
    const timeout = timers.setTimeout(() => flight.abort(), READ_TIMEOUT_MS)
    timeout?.unref?.()
    const beganBeforeAdmissionSettled = job.admissionPending
    let reply
    try {
      reply = await api.organizeRunStatus(
        { profileId: job.profileId, ...(job.runId ? { runId: job.runId } : {}) }, { signal: flight.signal },
      )
    } catch {
      reply = readFailure
    }
    try {
      if (target !== job) return
      const readAgain = consume(job, flight.signal.aborted ? readFailure : reply, beganBeforeAdmissionSettled)
      if (readAgain || job.wake) job.due = now()
      else defer(job)
      emit(job)
      if (job.run?.state === 'ready' && !job.statusRetry && !job.statusError) void readResult(job, job.run)
    } finally {
      timers.clearTimeout(timeout)
      statusFlight = null
      schedule()
    }
  }

  const attach = (profileId, runId, { fallback = false, paused = false, admissionPending = false, keepMissing = false } = {}) => {
    clearTimer()
    target = null
    statusFlight?.abort()
    resultFlight?.controller.abort()
    if (disposed || !usableId(profileId)) return
    target = {
      profileId, runId, fallback, paused, admissionPending, keepMissing, due: now(),
      checked: false, stopped: false, searching: false, wake: false,
      run: null, result: null, resultError: null, statusError: null,
      statusRetry: false, resultRetry: false, resultRetryAt: 0, missing: null, retiredEpochs: new Set(),
    }
    emit(target)
    schedule()
  }
  const watch = (input, { paused = false, admissionPending = paused, keepMissing = false } = {}) => {
    if (input && usableId(input.runId)) {
      if (paused || keepMissing) remember(input.profileId, input.runId)
      attach(input.profileId, input.runId, { paused, admissionPending, keepMissing })
    } else attach(null)
  }
  const discover = ({ profileId }) => {
    const pointer = readPointer()
    attach(profileId, pointer?.profileId === profileId ? pointer.runId : undefined, { fallback: pointer?.profileId === profileId })
  }
  const refresh = () => {
    if (!target || (target.stopped && !target.statusError)) return
    target.stopped = false
    target.paused = false
    target.wake = true
    target.due = now()
    target.resultRetryAt = 0
    schedule()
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
    if (!target) return
    if (wasOnline !== online) emit(target)
    if (visible && online && !wasActive && !target.paused) refresh()
    else schedule()
  })
  const dispose = () => {
    if (disposed) return
    disposed = true
    watch(null)
    unsubscribe?.()
  }
  return { watch, discover, refresh, settleAdmission, dispose }
}

export { createOrganizeRunObserver }
