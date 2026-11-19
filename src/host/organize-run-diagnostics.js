const stages = new Set(['accepted', 'preflight', 'scan', 'summary', 'quick', 'cluster', 'validate', 'preview'])
const phases = new Set(['quick', 'quick-batch', 'summary', 'cluster'])
const states = new Set(['queued', 'running', 'cancelling', 'ready', 'empty', 'failed', 'cancelled', 'expired', 'closed', 'interrupted'])
const events = new Set([
  'accepted', 'replay', 'state', 'progress', 'io', 'response-close', 'response-finish',
  'attempt-start', 'attempt-error', 'stream-settled', 'reply', 'parse-failed', 'repair-scheduled', 'completed', 'failed', 'session-failed',
])
const operations = new Set(['load', 'write', 'dispose', 'open', 'background', 'start', 'status', 'result', 'cancel'])
const codes = new Set([
  'io', 'bad-request', 'unsupported-media-type', 'payload-too-large', 'organize-invalid', 'organize-disabled',
  'organize-stale', 'organize-unavailable', 'organize-too-large', 'organize-llm-failed', 'organize-run-failed', 'organize-run-io',
  'organize-client-refresh-required', 'organize-plan-expired', 'organize-run-busy', 'organize-run-conflict',
  'organize-run-not-found', 'organize-run-not-ready', 'organize-run-not-running', 'organize-run-disposed', 'organize-run-owner-busy',
  'organize-admission-expired', 'organize-admission-capacity', 'organize-confirm-deep-required',
])
const reasons = new Set([
  'aborted', 'archive', 'auth', 'credential', 'doc', 'empty', 'error', 'format', 'invalid-effort', 'model-unavailable',
  'modelSelection', 'model-budget-exceeded', 'model-budget-unavailable', 'no-agent', 'no-cache', 'no-llm', 'no-model',
  'no-model-catalog', 'no-projections', 'no-provider', 'no-query', 'no-registry', 'partial', 'profile-unavailable', 'quota',
  'sign-in', 'timeBuckets', 'timeout', 'too-large', 'truncated',
])
const completeness = new Set(['reported', 'partial', 'unreported'])
const finishes = new Set(['stop', 'max-tokens'])
const id = (value) => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(value)
const count = (value) => Number.isSafeInteger(value) && value >= 0
const numbers = (value, fields) => Object.fromEntries(fields.filter((key) => count(value?.[key])).map((key) => [key, value[key]]))

export const organizeErrorCode = (value) => codes.has(value) ? value : undefined
export const organizeErrorReason = (value) => reasons.has(value) ? value : undefined

/** Bounded metadata only. Never spread worker/HTTP payloads into the log. */
export const projectOrganizeEvent = (entry) => {
  if (!events.has(entry?.event)) return null
  const row = { event: entry.event }
  for (const key of ['runId', 'hostEpoch']) if (id(entry[key])) row[key] = entry[key]
  Object.assign(row, numbers(entry, ['seq', 'attempt', 'elapsedMs', 'candidateCount', 'maxTokens', 'promptLength', 'calls', 'repairsLeft', 'chunks', 'status']))
  for (const [key, allowed] of [
    ['state', states], ['stage', stages], ['phase', phases], ['operation', operations],
    ['code', codes], ['reason', reasons], ['finish', finishes],
  ]) if (allowed.has(entry[key])) row[key] = entry[key]
  if (entry.truncated === true) row.truncated = true
  if (entry.error && codes.has(entry.error.code)) {
    row.error = { code: entry.error.code, reason: organizeErrorReason(entry.error.reason) }
    if (stages.has(entry.error.stage)) row.error.stage = entry.error.stage
  }
  if (entry.usage) {
    row.usage = numbers(entry.usage, ['calls', 'inputTokens', 'outputTokens', 'totalTokens'])
    if (completeness.has(entry.usage.completeness)) row.usage.completeness = entry.usage.completeness
  }
  if (entry.progress) {
    row.progress = numbers(entry.progress, ['total', 'processed', 'succeeded', 'skipped', 'retrying'])
    row.progress.counts = numbers(entry.progress.counts, ['eligibleTotal', 'candidates', 'empty', 'unverified', 'excluded', 'groups', 'running'])
  }
  if (entry.parse) row.parse = numbers(entry.parse, ['position', 'line', 'column'])
  if (entry.shape) {
    row.shape = numbers(entry.shape, ['length'])
    if (Number.isSafeInteger(entry.shape.braceDelta)) row.shape.braceDelta = entry.shape.braceDelta
    for (const key of ['startsWithBrace', 'startsWithFence', 'endsWithBrace']) {
      if (typeof entry.shape[key] === 'boolean') row.shape[key] = entry.shape[key]
    }
  }
  return row
}
