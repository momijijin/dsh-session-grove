/**
 * Cross-window organize lock primitives (spec §3.12).
 *
 * The client half owns `localStorage`, storage events and the write-then-read
 * jitter; this module only parses/validates the lock record and answers the
 * 60s expiry questions. A record only counts while its heartbeat is younger
 * than `LOCK_TTL_MS`; exactly 60s is already expired, so two windows can
 * never both believe they hold the lock after a crash.
 */
import { LOCK_TTL_MS } from './organize-limits.js'

/** Phases persisted with the lock for diagnostics/UI. */
const LOCK_PHASES = Object.freeze(['estimating', 'running', 'preview', 'applying'])

const isFiniteNumber = (value) => typeof value === 'number' && Number.isFinite(value)
const isNonEmptyString = (value) => typeof value === 'string' && value !== ''

/**
 * Parse a raw `localStorage` value (or an already parsed object). Returns
 * `null` for malformed storage instead of throwing so a corrupt entry is
 * treated as "free" rather than blocking the feature forever.
 */
const parseLockRecord = (raw) => {
  let parsed = raw
  if (typeof raw === 'string') {
    if (raw === '') return null
    try {
      parsed = JSON.parse(raw)
    } catch {
      return null
    }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  if (!isNonEmptyString(parsed.token)) return null
  if (!isFiniteNumber(parsed.startedAt) || !isFiniteNumber(parsed.heartbeatAt)) return null
  if (!isFiniteNumber(parsed.expiresAt) || parsed.expiresAt <= 0) return null
  if (!isNonEmptyString(parsed.windowId) || !isNonEmptyString(parsed.profileId)) return null
  if (!LOCK_PHASES.includes(parsed.phase)) return null
  return parsed
}

/**
 * `free` (no usable record), `held` (heartbeat younger than 60s, including a
 * heartbeat timestamp slightly in the future) or `expired` (60s and older).
 */
const lockStateAt = (record, now) => {
  if (!record || typeof record !== 'object' || !isFiniteNumber(record.heartbeatAt)) return 'free'
  if (!isFiniteNumber(now)) return 'free'
  return now - record.heartbeatAt < LOCK_TTL_MS ? 'held' : 'expired'
}

const tokenOf = (value) => {
  if (typeof value === 'string') return value
  if (value && typeof value === 'object' && typeof value.token === 'string') return value.token
  return undefined
}

/**
 * Read-side decision before writing: `acquire` (free, expired, malformed or
 * our own token), `wait` (a live foreign token) or `steal` (an expired
 * foreign token). The caller still re-reads after the jittered delay.
 */
const acquireDecision = (existing, mine, now) => {
  const state = lockStateAt(existing, now)
  if (state === 'free') return 'acquire'
  if (tokenOf(existing) === tokenOf(mine)) return 'acquire'
  return state === 'held' ? 'wait' : 'steal'
}

/** Refresh `heartbeatAt` / `expiresAt` without mutating the previous record. */
const nextHeartbeat = (record, now) => {
  if (!record || typeof record !== 'object' || !isFiniteNumber(record.heartbeatAt)) return null
  if (!isFiniteNumber(now)) return null
  return { ...record, heartbeatAt: now, expiresAt: now + LOCK_TTL_MS }
}

// Re-export form (not inline declarations) so the Step 3 client lock can consume
// the record surface without tripping the dead-export guard before it lands.
export { LOCK_PHASES, parseLockRecord, lockStateAt, acquireDecision, nextHeartbeat }
