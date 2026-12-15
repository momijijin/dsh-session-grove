/**
 * Cross-window smart-organize lock (spec §3.12).
 *
 * The record/expiry primitives live in `src/core/organize-lock.js`; this client
 * half owns `localStorage`, the write-then-read jitter, the 5s heartbeat, token
 * matched release and the two cross-window signals:
 *
 * - `storage` (the heartbeat rewrites the record every 5s, so the event fires);
 * - `visibilitychange` (one extra read when the window becomes visible again).
 *
 * There is deliberately **no polling timer** and no `/organize/signal` route:
 * the host change hub has no arbitrary event channel (spec §3.12). The lock is
 * global (not per profile); `profileId` is recorded for diagnostics only.
 */
import {
  LOCK_ACQUIRE_JITTER_MS,
  LOCK_HEARTBEAT_MS,
  LOCK_TTL_MS,
} from '../core/organize-limits.js'
import { LOCK_PHASES, acquireDecision, lockStateAt, nextHeartbeat, parseLockRecord } from '../core/organize-lock.js'
import { ORGANIZE_LOCK_KEY } from './state/persistence.js'

const defaultWait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const defaultUuid = (prefix) => {
  const crypto = globalThis.crypto
  if (crypto && typeof crypto.randomUUID === 'function') return `${prefix}-${crypto.randomUUID()}`
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
}

/**
 * Create the lock controller.
 *
 * @param {{
 *   storage?: Storage | null,
 *   now?: () => number,
 *   wait?: (ms: number) => Promise<void>,
 *   random?: () => number,
 *   uuid?: (prefix: string) => string,
 *   setIntervalImpl?: (handler: () => void, ms: number) => any,
 *   clearIntervalImpl?: (handle: any) => void,
 *   windowRef?: object,
 *   documentRef?: object,
 * }} [options]
 */
const createOrganizeLock = ({
  storage = globalThis.localStorage,
  now = () => Date.now(),
  wait = defaultWait,
  random = Math.random,
  uuid = defaultUuid,
  setIntervalImpl = (handler, ms) => globalThis.setInterval(handler, ms),
  clearIntervalImpl = (handle) => globalThis.clearInterval(handle),
  windowRef = globalThis,
  documentRef = globalThis.document,
} = {}) => {
  const windowId = uuid('win')
  /** @type {{token: string, windowId: string, profileId: string, phase: string, startedAt: number, heartbeatAt: number, expiresAt: number} | null} */
  let mine = null
  let heartbeatTimer = null
  let stealNotice = false
  let disposed = false
  /** Storage was unusable, so the lock degrades to this window only. */
  let degraded = false
  const listeners = new Set()

  const readRecord = () => {
    try {
      return parseLockRecord(storage?.getItem?.(ORGANIZE_LOCK_KEY) ?? null)
    } catch {
      return null
    }
  }

  const writeRecord = (record) => {
    try {
      if (typeof storage?.setItem !== 'function') return false
      storage.setItem(ORGANIZE_LOCK_KEY, JSON.stringify(record))
      return true
    } catch {
      return false
    }
  }

  const removeRecord = () => {
    try {
      storage?.removeItem?.(ORGANIZE_LOCK_KEY)
    } catch {
      /* ignore a blocked storage */
    }
  }

  const publish = () => {
    const snapshot = getSnapshot()
    for (const listener of [...listeners]) {
      try {
        listener(snapshot)
      } catch {
        /* a broken subscriber must not break the lock */
      }
    }
    return snapshot
  }

  const stopHeartbeat = () => {
    if (heartbeatTimer === null) return
    clearIntervalImpl(heartbeatTimer)
    heartbeatTimer = null
  }

  const ownsEditor = () => {
    if (mine === null) return false
    if (degraded) return true
    const current = readRecord()
    return current?.token === mine.token && lockStateAt(current, now()) === 'held'
  }

  const checkLease = () => {
    if (mine === null) return false
    if (degraded || ownsEditor()) return true
    stopHeartbeat()
    mine = null
    publish()
    return false
  }

  const beat = () => {
    if (!checkLease()) return
    const next = nextHeartbeat({ ...mine }, now())
    if (next === null) return
    // R4: `nextHeartbeat` only refreshes the timestamps; the client writes the
    // current phase on every beat so other windows see an accurate phase.
    const record = { ...next, phase: mine.phase }
    mine = record
    writeRecord(record)
    publish()
  }

  const startHeartbeat = () => {
    if (heartbeatTimer !== null) return
    heartbeatTimer = setIntervalImpl(beat, LOCK_HEARTBEAT_MS)
    if (heartbeatTimer && typeof heartbeatTimer.unref === 'function') heartbeatTimer.unref()
  }

  /** Re-read the record after a `storage`/visibility signal; drop a lost lock. */
  const refreshFromStorage = () => {
    if (disposed) return
    if (mine !== null && !degraded) {
      const current = readRecord()
      if (current === null || current.token !== mine.token) {
        stopHeartbeat()
        mine = null
      }
    }
    publish()
  }

  const onStorage = (event) => {
    if (event && typeof event.key === 'string' && event.key !== ORGANIZE_LOCK_KEY) return
    refreshFromStorage()
  }

  const onVisibilityChange = () => {
    if (documentRef && typeof documentRef.visibilityState === 'string' && documentRef.visibilityState === 'hidden') return
    refreshFromStorage()
  }

  const subscribe = (listener) => {
    if (typeof listener !== 'function') return () => {}
    listeners.add(listener)
    return () => {
      listeners.delete(listener)
    }
  }

  /**
   * `{held, mine, other, phase, crashed}`. `held` covers a live foreign record
   * as well as our own; `other` is the entry-disabling condition.
   */
  const getSnapshot = () => {
    const current = readRecord()
    const at = now()
    const mineHeld = mine !== null && (degraded || (current !== null && current.token === mine.token && lockStateAt(current, at) === 'held'))
    const otherHeld = !mineHeld && lockStateAt(current, at) === 'held'
    return {
      held: mineHeld || otherHeld,
      mine: mineHeld,
      other: otherHeld,
      phase: mineHeld ? mine.phase : null,
      crashed: stealNotice,
    }
  }

  /** Acquire with write-then-read-back and the 50–100ms anti-collision jitter. */
  const acquire = async (profileId) => {
    if (disposed) return false
    if (mine !== null) {
      if (degraded) return true
      if (ownsEditor()) return true
      stopHeartbeat()
      mine = null
    }
    const at = now()
    const existing = readRecord()
    if (acquireDecision(existing, mine, at) === 'wait') {
      publish()
      return false
    }
    const record = {
      token: uuid('org'),
      windowId,
      profileId,
      phase: 'estimating',
      startedAt: at,
      heartbeatAt: at,
      expiresAt: at + LOCK_TTL_MS,
    }
    if (typeof storage?.getItem !== 'function' || typeof storage?.setItem !== 'function') {
      // No usable storage: keep the single-window semantics instead of blocking
      // the whole feature (the doc CAS is still the cross-window backstop).
      mine = record
      degraded = true
      startHeartbeat()
      publish()
      return true
    }
    if (!writeRecord(record)) {
      // Blocked storage (policy/quota): same single-window degradation, because
      // another window can never observe a record we could not write.
      mine = record
      degraded = true
      startHeartbeat()
      publish()
      return true
    }
    const jitter = LOCK_ACQUIRE_JITTER_MS + Math.floor(random() * LOCK_ACQUIRE_JITTER_MS)
    await wait(jitter)
    if (disposed) return false
    const readBack = readRecord()
    if (readBack === null || readBack.token !== record.token) {
      mine = null
      publish()
      return false
    }
    const stoleExpired = existing !== null && existing.token !== record.token && lockStateAt(existing, at) === 'expired'
    mine = { ...readBack }
    degraded = false
    if (stoleExpired) stealNotice = true
    startHeartbeat()
    publish()
    return true
  }

  /** Update the persisted phase (estimating/running/preview/applying). */
  const setPhase = (phase) => {
    if (!LOCK_PHASES.includes(phase) || !checkLease() || mine.phase === phase) return false
    mine = { ...mine, phase }
    writeRecord(mine)
    publish()
    return true
  }

  /** Token-matched release: a record we no longer own is never deleted. */
  const release = () => {
    const had = mine !== null
    if (mine !== null && !degraded) {
      const current = readRecord()
      if (current !== null && current.token === mine.token) removeRecord()
    }
    mine = null
    degraded = false
    stealNotice = false
    stopHeartbeat()
    if (had) publish()
    return had
  }

  /** One-shot "the expired lock was stolen" notice (spec §3.12). */
  const takeStealNotice = () => {
    const value = stealNotice
    stealNotice = false
    return value
  }

  const dispose = () => {
    if (disposed) return
    disposed = true
    release()
    stopHeartbeat()
    windowRef?.removeEventListener?.('storage', onStorage)
    documentRef?.removeEventListener?.('visibilitychange', onVisibilityChange)
    listeners.clear()
  }

  windowRef?.addEventListener?.('storage', onStorage)
  documentRef?.addEventListener?.('visibilitychange', onVisibilityChange)

  return { acquire, ownsEditor, release, setPhase, getSnapshot, subscribe, takeStealNotice, refresh: refreshFromStorage, dispose }
}

// Re-export form keeps the dead-export guard scoped to declaration lines.
export { createOrganizeLock }
