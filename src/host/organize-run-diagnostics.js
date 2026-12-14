import { types } from 'node:util'

const stages = new Set(['accepted', 'preflight', 'scan', 'summary', 'quick', 'cluster', 'validate', 'preview'])
const phases = new Set(['quick', 'quick-batch', 'summary', 'cluster', 'preflight', 'capability'])
const states = new Set(['queued', 'running', 'cancelling', 'ready', 'empty', 'failed', 'cancelled', 'expired', 'closed', 'interrupted',
  'preview-unsaved', 'applying', 'apply-unknown'])
const events = new Set([
  'accepted', 'replay', 'state', 'progress', 'io', 'response-close', 'response-finish',
  'attempt-start', 'attempt-source', 'attempt-error', 'dispatch', 'stream-settled', 'reply',
  'parse-failed', 'repair-scheduled', 'completed', 'failed', 'session-failed', 'preflight-source', 'capability',
])
const operations = new Set(['load', 'write', 'dispose', 'open', 'background', 'start', 'status', 'result', 'cancel', 'apply', 'draft'])
const codes = new Set([
  'io', 'bad-request', 'unsupported-media-type', 'payload-too-large', 'organize-invalid', 'organize-disabled',
  'organize-stale', 'organize-unavailable', 'organize-too-large', 'organize-llm-failed', 'organize-run-failed', 'organize-run-io',
  'organize-client-refresh-required', 'organize-plan-expired', 'organize-run-busy', 'organize-run-conflict',
  'organize-run-not-found', 'organize-run-not-ready', 'organize-run-not-running', 'organize-run-disposed', 'organize-run-owner-busy',
  'organize-admission-expired', 'organize-admission-capacity', 'organize-confirm-deep-required',
  'organize-run-recovery-invalid', 'organize-draft-conflict', 'organize-apply-unknown', 'organize-preview-unsaved',
])
const reasons = new Set([
  'aborted', 'archive', 'auth', 'credential', 'doc', 'empty', 'error', 'format', 'invalid-effort', 'model-unavailable',
  'modelSelection', 'model-budget-exceeded', 'model-budget-unavailable', 'no-agent', 'no-cache', 'no-llm', 'no-model',
  'no-model-catalog', 'no-projections', 'no-provider', 'no-query', 'no-registry', 'partial', 'profile-unavailable', 'quota',
  'sign-in', 'timeBuckets', 'timeout', 'too-large', 'truncated', 'edits',
])
const completeness = new Set(['reported', 'partial', 'unreported'])
const finishes = new Set(['stop', 'max-tokens', 'error', 'aborted', 'tool-calls', 'missing', 'unknown'])
const sources = new Set([
  'llm-service', 'model-selection', 'prepare', 'legacy-effort-fallback', 'bound-metadata', 'bound-budget', 'bound-config',
  'host-check', 'dispatch-budget', 'abort-signal', 'deadline', 'stream-dispatch', 'stream-open', 'stream-iterate', 'stream-finish',
  'reply-empty', 'json-parse', 'json-repair', 'summary-validation',
  'preflight-host-check', 'preflight-llm-service', 'preflight-catalog', 'preflight-selection', 'preflight-capability',
  'preflight-prepare', 'preflight-metadata', 'plan-budget', 'cluster-budget', 'run-budget',
])
const errorNames = new Set(['Error', 'TypeError', 'RangeError', 'SyntaxError',
  'AbortError', 'TimeoutError', 'DOMException', 'AggregateError'])
// These adapter codes are for local diagnostics only. Keep the HTTP vocabulary separate.
const adapterCodes = new Set([
  'MISSING_CREDENTIAL', 'ACCOUNT_SIGN_IN_REQUIRED', 'AUTH', 'AUTHENTICATION', 'UNAUTHORIZED',
  'QUOTA', 'ACCOUNT_QUOTA_EXHAUSTED', 'UNSUPPORTED_REASONING_EFFORT', 'UNKNOWN_MODEL', 'UNKNOWN_PROVIDER',
  'TIMEOUT', 'ETIMEDOUT', 'ABORTED', 'ABORT', 'CANCELLED', 'ABORT_ERR',
  'INVALID_MODEL_CONTEXT', 'INVALID_MODEL_MAX_TOKENS', 'INVALID_REQUEST', 'HTTP_413',
  'CONTEXT_LENGTH_EXCEEDED', 'CONTEXT_WINDOW_EXCEEDED', 'PROMPT_TOO_LONG',
  'TRANSPORT', 'EMPTY_RESPONSE', 'RATE_LIMIT', 'SERVER', 'PI_AI_ERROR',
  'ECONNRESET', 'ECONNREFUSED', 'EPIPE', 'ENOTFOUND', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH',
])
const id = (value) => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(value)
// A complete Google key can appear anywhere in an otherwise valid identifier.
const credentialShape = /AIza[A-Za-z0-9_-]{35}|(?:^|\/)(?:(?:(?:x[-_])?api[-_]?key|access[-_]?token|authorization|bearer|password|secret)(?:[._-]|$)|sk[-_]|hf_|ghp_|github_pat_|eyJ[\w-]+\.)/i
const providerId = (value) => typeof value === 'string' && value.length <= 128
  && /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(value) && !credentialShape.test(value)
const modelId = (value) => typeof value === 'string' && value.length <= 256
  && /^[a-zA-Z0-9][a-zA-Z0-9._-]*(?:\/[a-zA-Z0-9][a-zA-Z0-9._-]*)?$/.test(value) && !credentialShape.test(value)
const effortId = (value) => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(value) && !credentialShape.test(value)
const count = (value) => Number.isSafeInteger(value) && value >= 0
// Node's proxy check skips revoked proxies without triggering any traps.
const inspectable = (value) => value !== null && (typeof value === 'object' || typeof value === 'function')
  && !types.isProxy(value)
const dataValue = (descriptor) => descriptor && Object.hasOwn(descriptor, 'value') ? descriptor.value : undefined
export const diagnosticField = (value, key) => {
  if (!inspectable(value)) return undefined
  try { return dataValue(Object.getOwnPropertyDescriptor(value, key)) } catch { return undefined }
}

const exceptionName = (value) => {
  try {
    for (let depth = 0; depth < 16 && inspectable(value); depth += 1) {
      const descriptor = Object.getOwnPropertyDescriptor(value, 'name')
      if (descriptor !== undefined) return dataValue(descriptor)
      value = Object.getPrototypeOf(value)
    }
  } catch { /* An unavailable name can be omitted independently of code and status. */ }
}

const numbers = (value, fields) => Object.fromEntries(fields
  .map((key) => [key, diagnosticField(value, key)]).filter(([, item]) => count(item)))
const httpStatus = (value) => Number.isInteger(value) && value >= 100 && value <= 599
const exceptionFields = (value) => {
  const row = {}
  const name = exceptionName(value)
  const code = diagnosticField(value, 'code')
  const status = diagnosticField(value, 'status')
  if (errorNames.has(name)) row.name = name
  if (codes.has(code)) row.code = code
  else if (typeof code === 'string' && code.length <= 64 && adapterCodes.has(code.toUpperCase())) row.code = code.toUpperCase()
  if (httpStatus(status)) row.status = status
  return row
}

const exceptionChain = (exception) => {
  const chain = []
  if (!inspectable(exception)) return chain
  const seen = new Set()
  // Already projected worker rows pass through the same allowlist at the writer.
  const projected = Array.isArray(exception)
  let value = projected ? diagnosticField(exception, 0) : exception
  while (chain.length < 4 && inspectable(value) && !seen.has(value)) {
    chain.push(exceptionFields(value))
    seen.add(value)
    value = projected ? diagnosticField(exception, chain.length) : diagnosticField(value, 'cause')
  }
  return chain
}

export const organizeErrorCode = (value) => codes.has(value) ? value : undefined
export const organizeErrorReason = (value) => reasons.has(value) ? value : undefined

/** Bounded metadata only. Never spread worker/HTTP payloads into the log. */
export const projectOrganizeEvent = (entry) => {
  const event = diagnosticField(entry, 'event')
  if (!events.has(event)) return null
  const row = { event }
  for (const key of ['runId', 'hostEpoch', 'callId', 'requestId']) {
    const value = diagnosticField(entry, key)
    if (id(value)) row[key] = value
  }
  Object.assign(row, numbers(entry, ['seq', 'attempt', 'elapsedMs', 'candidateCount', 'maxTokens', 'promptLength',
    'calls', 'repairsLeft', 'chunks', 'phaseMaxTokens', 'boundMaxTokens', 'contextWindow', 'inputBudget', 'inputTokens', 'defaultMaxTokens']))
  for (const key of ['workIndex', 'workTotal']) {
    const value = diagnosticField(entry, key)
    if (count(value) && value > 0) row[key] = value
  }
  const status = diagnosticField(entry, 'status')
  if (httpStatus(status)) row.status = status
  for (const [key, allowed] of [
    ['state', states], ['stage', stages], ['phase', phases], ['operation', operations],
    ['code', codes], ['reason', reasons], ['finish', finishes], ['source', sources],
  ]) {
    const value = diagnosticField(entry, key)
    if (allowed.has(value)) row[key] = value
  }
  const modelConfig = diagnosticField(entry, 'modelConfig') ?? entry
  for (const [key, valid] of [['provider', providerId], ['model', modelId], ['reasoningEffort', effortId]]) {
    const value = diagnosticField(modelConfig, key)
    if (valid(value)) row[key] = value
  }
  for (const key of ['initialEnabled', 'enabled', 'available', 'dispatched']) {
    const value = diagnosticField(entry, key)
    if (typeof value === 'boolean') row[key] = value
  }
  if (diagnosticField(entry, 'truncated') === true) row.truncated = true
  const chain = exceptionChain(diagnosticField(entry, 'exception'))
  if (chain.length > 0) row.exception = chain
  const error = diagnosticField(entry, 'error')
  const errorCode = diagnosticField(error, 'code')
  if (codes.has(errorCode)) {
    row.error = { code: errorCode, reason: organizeErrorReason(diagnosticField(error, 'reason')) }
    const stage = diagnosticField(error, 'stage')
    if (stages.has(stage)) row.error.stage = stage
  }
  const usage = diagnosticField(entry, 'usage')
  if (usage) {
    row.usage = numbers(usage, ['calls', 'inputTokens', 'outputTokens', 'totalTokens'])
    const coverage = diagnosticField(usage, 'completeness')
    if (completeness.has(coverage)) row.usage.completeness = coverage
  }
  const progress = diagnosticField(entry, 'progress')
  if (progress) {
    row.progress = numbers(progress, ['total', 'processed', 'succeeded', 'skipped', 'retrying', 'inFlight'])
    row.progress.counts = numbers(diagnosticField(progress, 'counts'),
      ['eligibleTotal', 'candidates', 'empty', 'unverified', 'excluded', 'groups', 'running'])
  }
  const parse = diagnosticField(entry, 'parse')
  if (parse) row.parse = numbers(parse, ['position', 'line', 'column'])
  const shape = diagnosticField(entry, 'shape')
  if (shape) {
    row.shape = numbers(shape, ['length'])
    const delta = diagnosticField(shape, 'braceDelta')
    if (Number.isSafeInteger(delta)) row.shape.braceDelta = delta
    for (const key of ['startsWithBrace', 'startsWithFence', 'endsWithBrace']) {
      const value = diagnosticField(shape, key)
      if (typeof value === 'boolean') row.shape[key] = value
    }
  }
  return row
}

export const emitOrganizeEvent = (log, entry) => {
  try {
    const row = projectOrganizeEvent(entry)
    if (row !== null) log(row)
  } catch {
    /* A failed local diagnostic must not interfere with organize. */
  }
}

export const logOrganizePreflight = (log, runId, source, details, error) => {
  if (typeof runId !== 'string' || runId === '') return
  emitOrganizeEvent(log, {
    ...details, event: 'preflight-source', phase: 'preflight', runId, source,
    code: diagnosticField(error, 'code'), reason: diagnosticField(error, 'reason'),
  })
}
