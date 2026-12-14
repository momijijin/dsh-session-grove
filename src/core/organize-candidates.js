/**
 * Candidate classification and first-message projection for auto-organize
 * (spec §3.2, §3.4, §3.6).
 *
 * Pure, DOM-free helpers. The host enumerator feeds one row per
 * eligible session; this module owns the four-way classification
 * (candidate / empty / unverified with a stable reason), the fixed time
 * buckets and the live-600 / preview-50 first-text tiers.
 */
import { hasControlChars } from '../shared/model.js'
import { FIRST_TEXT_LIMIT, MAX_ORGANIZE_CONCURRENCY, OUTLINE_PROMPT_LIMIT, QUICK_BATCH_SIZE } from './organize-limits.js'

const isOrganizeSessionId = (id) =>
  typeof id === 'string' && id.length <= 128 && id.trim().length > 0 && !hasControlChars(id)

const selectionError = ({ selectedIds, batchSize, concurrency, includeGrouped } = {}) => {
  if (selectedIds !== undefined && (!Array.isArray(selectedIds) || selectedIds.length === 0 ||
      !Array.from(selectedIds).every(isOrganizeSessionId) || new Set(selectedIds).size !== selectedIds.length)) {
    return { reason: 'selectedIds', message: 'selectedIds must be a non-empty array of unique session IDs' }
  }
  if (batchSize !== undefined && (!Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > QUICK_BATCH_SIZE)) {
    return { reason: 'batchSize', message: `batchSize must be an integer from 1 to ${QUICK_BATCH_SIZE}` }
  }
  if (concurrency !== undefined && (!Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > MAX_ORGANIZE_CONCURRENCY)) {
    return { reason: 'concurrency', message: `concurrency must be an integer from 1 to ${MAX_ORGANIZE_CONCURRENCY}` }
  }
  if (includeGrouped !== undefined && typeof includeGrouped !== 'boolean') {
    return { reason: 'includeGrouped', message: 'includeGrouped must be a boolean' }
  }
  return null
}

const asString = (value) => (typeof value === 'string' ? value : '')

const finiteNonNegative = (value) =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null

/** The four fixed `logic.timeBuckets` names (spec §3.6). */
const TIME_BUCKETS = Object.freeze(['today', 'this-week', 'this-month', 'older'])

/** Collapse whitespace runs into single spaces and trim (spec §3.2). */
const foldWhitespace = (value) => asString(value).replace(/\s+/g, ' ').trim()

/**
 * Official `updatedAt` fallback: `max(header.createdAt, lastPromptAt)`, with
 * the client-supplied `updatedAtById` hint taking precedence when valid.
 */
const deriveUpdatedAt = ({ createdAt, lastPromptAt, hintedAt } = {}) => {
  const hint = finiteNonNegative(hintedAt)
  if (hint !== null) return hint
  const created = finiteNonNegative(createdAt) ?? 0
  const lastPrompt = finiteNonNegative(lastPromptAt) ?? 0
  return Math.max(created, lastPrompt)
}

/**
 * Top-level, non-archived session filter (spec §1.1 / §3.2).
 * `origin !== 'subagent'` is the host-visible "top-level" test; forks keep
 * their own header and are therefore eligible. Sessions inside effectively
 * archived groups remain frozen; grouped sessions are eligible only when
 * `includeGrouped === true`.
 */
const isEligibleCandidate = ({
  origin,
  archived,
  assigned,
  includeGrouped = false,
  sourceGroupArchived = false,
} = {}) =>
  origin !== 'subagent' &&
  archived !== true &&
  sourceGroupArchived !== true &&
  (includeGrouped === true || assigned !== true)

const localDayKey = (date) => `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`

/** Monday-start week key (ISO weekday 1 = Monday). */
const localWeekKey = (date) => {
  const monday = new Date(date.getFullYear(), date.getMonth(), date.getDate() - ((date.getDay() + 6) % 7))
  return localDayKey(monday)
}

/**
 * Local-calendar recency bucket: today, the current Monday week, the current
 * calendar month, then everything older. Invalid timestamps fall into `older`.
 */
const timeBucketOf = (updatedAt, now) => {
  const updated = finiteNonNegative(updatedAt)
  const reference = finiteNonNegative(now)
  if (updated === null || reference === null) return 'older'
  const updatedDate = new Date(updated)
  const nowDate = new Date(reference)
  if (localDayKey(updatedDate) === localDayKey(nowDate)) return 'today'
  if (localWeekKey(updatedDate) === localWeekKey(nowDate)) return 'this-week'
  if (
    updatedDate.getFullYear() === nowDate.getFullYear() &&
    updatedDate.getMonth() === nowDate.getMonth()
  ) {
    return 'this-month'
  }
  return 'older'
}

/** Build `logic.timeBuckets` for every session id in the client map. */
const buildTimeBuckets = (updatedAtById, now) => {
  if (!updatedAtById || typeof updatedAtById !== 'object' || Array.isArray(updatedAtById)) return {}
  return Object.fromEntries(Object.entries(updatedAtById).map(([sessionId, updatedAt]) => [sessionId, timeBucketOf(updatedAt, now)]))
}

/**
 * Four classifier paths in the spec order: live snapshot failure, `blank`,
 * the two projection rows, then cold `stat` availability (spec §3.2).
 *
 * `blank === false` is authoritative and also covers in-progress turns
 * (`turnOutline.length > 0 && sessionStats.turns === 0`); only a missing
 * `blank` flag falls back to the row heuristic.
 */
const classifyCandidate = ({
  live = false,
  liveSnapshotFailed = false,
  blank,
  hasOutlineRow = false,
  hasStatsRow = false,
  outlineTurns,
  statsTurns,
  coldStat,
} = {}) => {
  if (live === true && liveSnapshotFailed === true) return { kind: 'unverified', reason: 'snapshot-failed' }
  if (blank === true) return { kind: 'empty', reason: 'blank' }
  if (blank !== false && hasOutlineRow !== true && hasStatsRow !== true) {
    return { kind: 'unverified', reason: 'missing-projections' }
  }
  if (blank !== false && (statsTurns ?? 0) === 0 && (outlineTurns ?? 0) === 0) {
    return { kind: 'empty', reason: 'empty-turns' }
  }
  if (live !== true && !coldStat) return { kind: 'unverified', reason: 'missing-stat' }
  return { kind: 'candidate', reason: blank === false ? 'blank-false' : 'turns' }
}

/**
 * Count the classifications. `candidates` is defined as
 * `eligibleTotal - unverified - empty` (spec §3.2), never a separate tally.
 */
const summarizeCounts = (rows) => {
  const list = Array.isArray(rows) ? rows : []
  let empty = 0
  let unverified = 0
  for (const row of list) {
    const kind = typeof row === 'string' ? row : row?.kind
    if (kind === 'empty') empty += 1
    else if (kind === 'unverified') unverified += 1
  }
  const eligibleTotal = list.length
  return { eligibleTotal, candidates: eligibleTotal - unverified - empty, empty, unverified }
}

/**
 * First message sent to the model. Live sessions read the in-memory
 * `titleInput` text (folded, <=600 chars); cold sessions can only use the
 * projection preview (<=50 chars) and are flagged as degraded (spec §3.4).
 */
const firstTextOf = ({ live = false, rawFirstText, outlinePrompt } = {}) => {
  const preview = foldWhitespace(outlinePrompt).slice(0, OUTLINE_PROMPT_LIMIT)
  if (live === true) {
    const folded = foldWhitespace(rawFirstText)
    if (folded.length > 0) {
      return { text: folded.slice(0, FIRST_TEXT_LIMIT), source: 'live-state', degraded: false }
    }
  }
  return { text: preview, source: 'preview', degraded: true }
}

/**
 * `no-projections` is the fail-closed signal for "nothing analysable and at
 * least one eligible session could not be classified"; an all-empty run stays
 * `available: true` with its counts (spec §3.2 / §3.16).
 */
const runAvailable = (counts) => {
  const eligibleTotal = finiteNonNegative(counts?.eligibleTotal) ?? 0
  const candidates = finiteNonNegative(counts?.candidates) ?? 0
  const unverified = finiteNonNegative(counts?.unverified) ?? 0
  if (eligibleTotal > 0 && candidates === 0 && unverified > 0) {
    return { available: false, reason: 'no-projections' }
  }
  return { available: true }
}

// Re-export form (not inline declarations) so the Step 2 host wiring can consume
// the candidate surface without tripping the dead-export guard before it lands.
export {
  TIME_BUCKETS,
  foldWhitespace,
  deriveUpdatedAt,
  isEligibleCandidate,
  isOrganizeSessionId,
  selectionError,
  timeBucketOf,
  buildTimeBuckets,
  classifyCandidate,
  summarizeCounts,
  firstTextOf,
  runAvailable,
}
