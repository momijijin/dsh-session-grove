/**
 * Client HTTP for the group-doc and profile routes.
 *
 * Same-origin only: every request is resolved against `document.baseURI`
 * (never a hardcoded host/port), matching CONTRACTS §4. The module is pure
 * enough to unit-test by injecting `fetchImpl` / `baseURI`.
 *
 * Profile endpoints are additive (SPEC §5.3-5.8/§7.1): a host without them
 * answers the same non-JSON 404 the removed plugin route used to, which maps to
 * `profilesAvailable: false` instead of an error the main view has to handle.
 */

import { MAX_GROUP_NAME } from '../shared/constants.js'
import { hasControlChars } from '../shared/model.js'
import { perfMark, perfNow } from './perf.js'

/** Relative load route (host mounts it at the origin root). */
export const LOAD_PATH = 'dsh-session-grove/load'
/** Relative commit route. */
export const COMMIT_PATH = 'dsh-session-grove/commit'
/** Profile list route (SPEC §5.3). */
export const PROFILES_PATH = 'dsh-session-grove/profiles'
/** Read-only profile preview route with `?id=` (SPEC §5.4). */
export const PROFILES_PREVIEW_PATH = 'dsh-session-grove/profiles/preview'
/** Save-as + activate route (SPEC §5.5). */
export const PROFILES_CREATE_PATH = 'dsh-session-grove/profiles/create'
/** Rename route (SPEC §5.6). */
export const PROFILES_RENAME_PATH = 'dsh-session-grove/profiles/rename'
/** Archive route (SPEC §5.7). */
export const PROFILES_ARCHIVE_PATH = 'dsh-session-grove/profiles/archive'
/** Activate route (SPEC §5.8). */
export const PROFILES_ACTIVATE_PATH = 'dsh-session-grove/profiles/activate'
/** Smart-organize capability/count probe (spec §3.15). */
export const ORGANIZE_STATUS_PATH = 'dsh-session-grove/organize/status'
/** Smart-organize cost estimate (no model call). */
export const ORGANIZE_ESTIMATE_PATH = 'dsh-session-grove/organize/estimate'
const ORGANIZE_RUN_START_PATH = 'dsh-session-grove/organize/run/start'
const ORGANIZE_RUN_STATUS_PATH = 'dsh-session-grove/organize/run/status'
const ORGANIZE_RUN_RESULT_PATH = 'dsh-session-grove/organize/run/result'
const ORGANIZE_RUN_DRAFT_PATH = 'dsh-session-grove/organize/run/draft'
/** Smart-organize apply: durable host write scoped to a single attempt. */
export const ORGANIZE_APPLY_PATH = 'dsh-session-grove/organize/apply'
/** Smart-organize run stop (cancel or release). */
export const ORGANIZE_CANCEL_PATH = 'dsh-session-grove/organize/cancel'

/** Error codes surfaced to the shell (all non-ok outcomes). */
export const API_ERRORS = Object.freeze({
  NETWORK: 'network',
  NOT_JSON: 'not-json',
  FENCE: 'fence-unavailable',
  IO: 'io',
  INVALID: 'invalid',
  UNSUPPORTED_VERSION: 'unsupported-version',
  CONFLICT: 'conflict',
  HTTP: 'http',
  // SPEC §7.1 profile surface (host codes pass through unchanged).
  PROFILE_CHANGED: 'profile-changed',
  PREVIEW_STALE: 'preview-stale',
  PROFILE_REQUIRED: 'profile-required',
  PROFILE_MISSING: 'profile-missing',
  PROFILE_UNHEALTHY: 'profile-unhealthy',
  PROFILE_LIMIT: 'profile-limit',
  PROFILE_NAME_INVALID: 'profile-name-invalid',
  PROFILE_NAME_DUPLICATE: 'profile-name-duplicate',
  REGISTRY_UNHEALTHY: 'registry-unhealthy',
  PROFILE_IN_USE: 'profile-in-use',
  // Smart-organize surface (spec §3.15); host codes pass through unchanged.
  ORGANIZE_DISABLED: 'organize-disabled',
  ORGANIZE_UNAVAILABLE: 'organize-unavailable',
  ORGANIZE_TOO_LARGE: 'organize-too-large',
  ORGANIZE_STALE: 'organize-stale',
  ORGANIZE_PLAN_EXPIRED: 'organize-plan-expired',
  ORGANIZE_INVALID: 'organize-invalid',
  ORGANIZE_LLM_FAILED: 'organize-llm-failed',
  ORGANIZE_RUN_NOT_FOUND: 'organize-run-not-found',
  ORGANIZE_RUN_BUSY: 'organize-run-busy',
  ORGANIZE_ADMISSION_EXPIRED: 'organize-admission-expired',
  ORGANIZE_CLIENT_REFRESH_REQUIRED: 'organize-client-refresh-required',
  ORGANIZE_DRAFT_CONFLICT: 'organize-draft-conflict',
  ORGANIZE_PREVIEW_UNSAVED: 'organize-preview-unsaved',
  ORGANIZE_RUN_CONFLICT: 'organize-run-conflict',
  ORGANIZE_RUN_NOT_READY: 'organize-run-not-ready',
  ORGANIZE_RUN_IO: 'organize-run-io',
  ORGANIZE_RUN_RECOVERY_INVALID: 'organize-run-recovery-invalid',
  ORGANIZE_APPLY_UNKNOWN: 'organize-apply-unknown',
})

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const isJsonResponse = (raw) => /^application\/json(?:\s*;|\s*$)/i.test(raw.contentType ?? '')
const isHostRejection = (raw) => raw.ok === false && isJsonResponse(raw) && isObject(raw.body) && raw.body.ok === false &&
  typeof raw.body.message === 'string' && raw.body.message.trim() !== ''

export const ORGANIZE_PROTOCOL = 'background-v2'
const PREVIEW_STATES = new Set(['ready', 'preview-unsaved', 'applying', 'apply-unknown'])
const RUN_STATES = new Set([...PREVIEW_STATES, 'queued', 'running', 'cancelling',
  'empty', 'failed', 'cancelled', 'closed', 'expired', 'interrupted'])
const COMPLETENESS = new Set(['reported', 'partial', 'unreported'])
const CONFIDENCE = new Set(['low', 'medium', 'high'])
const PRESETS = new Set(['', 'project-stage', 'work-item', 'topic', 'time', 'existing-only'])
const PREVIEW_WARNINGS = new Set([
  'merged-chunk', 'parent-repaired', 'archived-skip', 'merged-duplicate', 'unknown-parent', 'empty-group-dropped',
  'unknown-session', 'duplicate-assignment', 'invalid-target', 'missing-assignment',
])
const SKIP_REASONS = new Set(['removed', 'groupedElsewhere', 'archived', 'titleChanged', 'contentChanged',
  'invalid-target', 'archived-target'])
const LEGACY_OBSERVE_REJECTION = { reason: 'query', message: 'unexpected or duplicate query field' }
const LEGACY_ESTIMATE_REJECTION = { reason: 'protocol', message: 'unsupported organize protocol' }
const RUN_REPLY_FIELDS = ['ok', 'protocol', 'run']
const ERROR_REPLY_FIELDS = ['ok', 'code', 'message']
// The baseline, draft, intent and document write paths can reject an admitted attempt.
const APPLY_REJECTION_STATUS = new Map([
  [API_ERRORS.ORGANIZE_DISABLED, 403],
  [API_ERRORS.ORGANIZE_DRAFT_CONFLICT, 409],
  [API_ERRORS.ORGANIZE_STALE, 409],
  [API_ERRORS.ORGANIZE_UNAVAILABLE, 409],
  [API_ERRORS.ORGANIZE_INVALID, 422],
  [API_ERRORS.ORGANIZE_RUN_IO, 503],
])
const usableId = (id) => typeof id === 'string' && id.length > 0 && id.length <= 128 && !hasControlChars(id)
const token = (id) => typeof id === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(id)
const isCount = (value) => Number.isSafeInteger(value) && value >= 0
const nullableCount = (value) => value === null || isCount(value)
const nonnegativeNumber = (value) => Number.isFinite(value) && value >= 0
const isBoolean = (value) => typeof value === 'boolean'
const hasKeys = (value, required, optional = []) => isObject(value) && required.every((key) => Object.hasOwn(value, key)) &&
  Object.keys(value).every((key) => required.includes(key) || optional.includes(key))
const unique = (items, key) => new Set(items.map((item) => item[key])).size === items.length
const validProgress = (progress) => isObject(progress) && nullableCount(progress.total) &&
  [progress.processed, progress.succeeded, progress.skipped, progress.retrying].every(isCount) &&
  (progress.inFlight === undefined || isCount(progress.inFlight)) &&
  isObject(progress.counts) && Object.values(progress.counts).every(isCount)
const validUsage = (usage) => usage === null || (isObject(usage) && isCount(usage.calls) &&
  [usage.inputTokens, usage.outputTokens, usage.totalTokens].every(nullableCount) && COMPLETENESS.has(usage.completeness))
const validRunError = (error) => error === null || (isObject(error) && usableId(error.code) && usableId(error.stage) &&
  (!Object.hasOwn(error, 'reason') || usableId(error.reason)))

export const isOrganizePreviewState = (state) => PREVIEW_STATES.has(state)
const validApplyState = ({ state, applyOutcome, attemptId, settling }) => {
  if (settling !== undefined && !isBoolean(settling)) return false
  if (applyOutcome === undefined) {
    return attemptId === undefined && settling !== true && state !== 'applying' && state !== 'apply-unknown'
  }
  if (!token(attemptId)) return false
  if (settling === true) return (state === 'closed' && applyOutcome === 'success') ||
    (state === 'applying' && applyOutcome === 'rejected')
  if (state === 'closed') return ['success', 'rejected', 'unknown'].includes(applyOutcome)
  if (state === 'applying') return applyOutcome === 'applying'
  if (state === 'apply-unknown') return applyOutcome === 'unknown'
  return state === 'ready' && applyOutcome === 'rejected'
}
const validRunVersions = (run) => {
  if (run.applyRevision !== undefined && !isCount(run.applyRevision)) return false
  if (PREVIEW_STATES.has(run.state) || run.applyOutcome !== undefined) {
    if (!isCount(run.applyRevision)) return false
    return run.state === 'preview-unsaved' ? run.draftRevision === null : isCount(run.draftRevision)
  }
  // A release ACK can retain the version fields of the discarded preview.
  if (run.state === 'closed' && run.draftRevision === null) return isCount(run.applyRevision)
  return run.draftRevision === undefined || (isCount(run.draftRevision) && isCount(run.applyRevision))
}
export const isOrganizeRunSnapshot = (run) => isObject(run) && usableId(run.profileId) && token(run.runId) &&
  token(run.hostEpoch) && (run.planId === undefined || token(run.planId)) && isCount(run.seq) && RUN_STATES.has(run.state) && usableId(run.stage) &&
  Number.isFinite(run.updatedAt) && validProgress(run.progress) && validUsage(run.usage) && validRunError(run.error) &&
  (run.expiresAt === null || (!PREVIEW_STATES.has(run.state) && Number.isFinite(run.expiresAt))) &&
  validApplyState(run) && validRunVersions(run)

const matchesRun = (run, { profileId, runId, hostEpoch, planId }) => isOrganizeRunSnapshot(run) &&
  run.profileId === profileId && (runId === undefined || run.runId === runId) &&
  (hostEpoch === undefined || run.hostEpoch === hostEpoch) &&
  (planId === undefined || run.planId === undefined || run.planId === planId)
const validTarget = (target) => target === null ||
  (target?.kind === 'new' && hasKeys(target, ['kind', 'ref']) && usableId(target.ref)) ||
  (target?.kind === 'existing' && hasKeys(target, ['kind', 'id']) && usableId(target.id))
const validGroup = (group) => hasKeys(group, ['ref', 'name', 'parentId']) && usableId(group.ref) &&
  typeof group.name === 'string' && group.name.trim() !== '' && group.name.length <= MAX_GROUP_NAME && !hasControlChars(group.name) &&
  (group.parentId === null || usableId(group.parentId))
const validGroups = (groups) => Array.isArray(groups) && groups.every(validGroup) && unique(groups, 'ref')
const validEdit = (item) => hasKeys(item, ['sessionId', 'target', 'selected', 'skipped', 'wasSelected', 'allowed']) &&
  usableId(item.sessionId) && validTarget(item.target) &&
  [item.selected, item.skipped, item.wasSelected, item.allowed].every(isBoolean) &&
  (!item.selected || (!item.skipped && item.target !== null)) && (!item.wasSelected || item.skipped)
const validEdits = (edits) => hasKeys(edits, ['groups', 'items']) &&
  (edits.groups === null || validGroups(edits.groups)) &&
  Array.isArray(edits.items) && edits.items.every(validEdit) && unique(edits.items, 'sessionId')

// H compares the saved JSON values with array order preserved and object key order ignored.
const sameJsonValue = (left, right) => {
  if (left === right) return true
  if (Array.isArray(left)) {
    return Array.isArray(right) && left.length === right.length && left.every((value, index) => sameJsonValue(value, right[index]))
  }
  if (!isObject(left) || !isObject(right)) return false
  const keys = Object.keys(left)
  return keys.length === Object.keys(right).length && keys.every((key) => Object.hasOwn(right, key) && sameJsonValue(left[key], right[key]))
}
const validTitle = (title) => title === null || (typeof title === 'string' && title.length <= 512 && !hasControlChars(title))
const validPreviewItem = (item) => hasKeys(item, [
  'sessionId', 'title', 'updatedAt', 'current', 'running', 'confidence', 'selected', 'pending', 'target', 'warnings',
], ['sourceGroupId']) && usableId(item.sessionId) && validTitle(item.title) && (item.updatedAt === null || nonnegativeNumber(item.updatedAt)) &&
  [item.current, item.running, item.selected, item.pending].every(isBoolean) && CONFIDENCE.has(item.confidence) &&
  validTarget(item.target) && (!item.selected || item.target !== null) &&
  (item.sourceGroupId === undefined || item.sourceGroupId === null || usableId(item.sourceGroupId)) &&
  Array.isArray(item.warnings) && item.warnings.length === 0
const validPreviewWarning = (warning, sessions, refs) => hasKeys(warning, ['code'], ['sessionId', 'ref']) &&
  PREVIEW_WARNINGS.has(warning.code) && (warning.sessionId === undefined || sessions.has(warning.sessionId)) &&
  (warning.ref === undefined || refs.has(warning.ref))

const validApplied = (item) => hasKeys(item, ['sessionId', 'groupId', 'title']) &&
  usableId(item.sessionId) && usableId(item.groupId) && validTitle(item.title)
const validSkipped = (item) => hasKeys(item, ['sessionId', 'reason', 'title']) &&
  usableId(item.sessionId) && SKIP_REASONS.has(item.reason) && validTitle(item.title)
const validReceipt = (receipt) => hasKeys(receipt, ['profileId', 'runId', 'planId', 'attemptId', 'draftRevision',
  'baseRevision', 'afterRevision', 'baselineDigest', 'applied', 'skipped']) && usableId(receipt.profileId) &&
  [receipt.runId, receipt.planId, receipt.attemptId].every(token) &&
  [receipt.draftRevision, receipt.baseRevision, receipt.afterRevision].every(isCount) &&
  receipt.afterRevision === receipt.baseRevision + 1 &&
  typeof receipt.baselineDigest === 'string' && /^[a-f0-9]{64}$/.test(receipt.baselineDigest) &&
  Array.isArray(receipt.applied) && receipt.applied.every(validApplied) &&
  Array.isArray(receipt.skipped) && receipt.skipped.every(validSkipped) &&
  unique([...receipt.applied, ...receipt.skipped], 'sessionId')

const ESTIMATE_FIELDS = ['calls', 'inputTokens', 'outputTokens', 'totalTokens', 'timeMs']
const ESTIMATE_COUNTS = ['eligibleTotal', 'candidates', 'empty', 'unverified', 'groups']
const USAGE_FIELDS = ['calls', 'inputTokens', 'outputTokens', 'totalTokens', 'completeness']
const validPrice = (body) => {
  if (!hasKeys(body, ['ok', 'protocol', 'admission', 'estimate', 'counts'])) return false
  const { admission, estimate, counts } = body
  return hasKeys(admission, ['token', 'hostEpoch', 'expiresAt']) && token(admission.token) &&
    token(admission.hostEpoch) && nonnegativeNumber(admission.expiresAt) &&
    hasKeys(estimate, ESTIMATE_FIELDS) && ESTIMATE_FIELDS.every((key) => isCount(estimate[key])) &&
    hasKeys(counts, ESTIMATE_COUNTS) && ESTIMATE_COUNTS.every((key) => isCount(counts[key]))
}

const isBackgroundReply = (reply) => reply?.ok === true && reply.protocol === ORGANIZE_PROTOCOL
const validPreviewSnapshot = (snapshot, profileId) => hasKeys(snapshot, ['profileId', 'docRevision', 'capturedAt', 'mode', 'logic']) &&
  snapshot.profileId === profileId && isCount(snapshot.docRevision) && nonnegativeNumber(snapshot.capturedAt) &&
  ['quick', 'deep'].includes(snapshot.mode) && hasKeys(snapshot.logic, ['preset', 'custom']) &&
  PRESETS.has(snapshot.logic.preset) && isBoolean(snapshot.logic.custom)
const knownTarget = ({ target }, refs) => target?.kind !== 'new' || refs.has(target.ref)
const validPreviewRows = ({ items, groups, warnings, edits }) => {
  if (!Array.isArray(items) || !items.every(validPreviewItem) ||
      !validGroups(groups) || !Array.isArray(warnings) || !validEdits(edits)) return false
  const sessions = new Set(items.map(({ sessionId }) => sessionId))
  const refs = new Set(groups.map(({ ref }) => ref))
  if (sessions.size !== items.length || !items.every((item) => knownTarget(item, refs)) ||
      !warnings.every((warning) => validPreviewWarning(warning, sessions, refs)) ||
      !edits.items.every(({ sessionId }) => sessions.has(sessionId))) return false
  const draftRefs = edits.groups === null ? refs : new Set(edits.groups.map(({ ref }) => ref))
  const changes = new Map(edits.items.map((item) => [item.sessionId, item]))
  return items.every((item) => knownTarget(changes.get(item.sessionId) ?? item, draftRefs))
}
const validPreviewAccess = ({ run, editable, code, docRevision }) => {
  if (!isBoolean(editable)) return false
  if (run.state === 'preview-unsaved') return !editable && code === API_ERRORS.ORGANIZE_PREVIEW_UNSAVED && docRevision === undefined
  if (run.state !== 'ready' || code === undefined) {
    return editable === (run.state === 'ready') && code === undefined && docRevision === undefined
  }
  return !editable && usableId(code) && code !== API_ERRORS.ORGANIZE_PREVIEW_UNSAVED &&
    (docRevision === undefined || isCount(docRevision))
}
export const isOrganizePreviewResult = (reply, input) => isBackgroundReply(reply) && hasKeys(reply, [
  'ok', 'protocol', 'runId', 'run', 'planId', 'snapshot', 'items', 'groups', 'estimate', 'usage', 'warnings',
  'draftRevision', 'applyRevision', 'edits', 'editable',
], ['status', 'code', 'docRevision']) && reply.runId === input.runId &&
  matchesRun(reply.run, input) && PREVIEW_STATES.has(reply.run.state) && token(reply.planId) &&
  (reply.run.planId === undefined || reply.run.planId === reply.planId) &&
  (input.planId === undefined || input.planId === reply.planId) &&
  validPreviewSnapshot(reply.snapshot, input.profileId) &&
  hasKeys(reply.estimate, ESTIMATE_FIELDS) && ESTIMATE_FIELDS.every((key) => nonnegativeNumber(reply.estimate[key])) &&
  (reply.usage === null || hasKeys(reply.usage, USAGE_FIELDS)) &&
  validUsage(reply.usage) &&
  reply.draftRevision === reply.run.draftRevision && reply.applyRevision === reply.run.applyRevision &&
  validPreviewAccess(reply) && validPreviewRows(reply)

const matchesReceiptEnvelope = (reply, { profileId, runId, planId }, optional) =>
  hasKeys(reply, ['ok', 'protocol', 'runId', 'receipt'], optional) && isBackgroundReply(reply) &&
  reply.runId === runId && validReceipt(reply.receipt) && reply.receipt.runId === runId &&
  reply.receipt.profileId === profileId && (planId === undefined || reply.receipt.planId === planId)

export const isOrganizeReceiptResult = (reply, input) => matchesReceiptEnvelope(reply, input, ['status']) &&
  (reply.status === undefined || reply.status === 200)

const resolveUrl = (path, baseURI) => {
  try {
    return new URL(path, baseURI).toString()
  } catch {
    return path
  }
}

const classifyStatus = (status) => {
  if (status === 503) return API_ERRORS.FENCE
  if (status === 409) return API_ERRORS.CONFLICT
  if (status === 422) return API_ERRORS.INVALID
  if (status === 413 || status === 415) return API_ERRORS.HTTP
  return API_ERRORS.HTTP
}

/**
 * Host error bodies carry profile/recovery context the shell needs (active id,
 * health, stale revisions) plus the archive-freeze target (`groupId`/`field`)
 * the dialog/optimistic layers localize (0.4.0-beta.62 §6.4).
 */
const ERROR_DETAIL_FIELDS = Object.freeze([
  'activeId',
  'activeRevision',
  'registryRevision',
  'revision',
  'health',
  'profileId',
  'reason',
  'groupId',
  'field',
  'unarchivedCount',
  'version',
  // Smart-organize failures carry the reconcile revision and the upstream reason.
  'docRevision',
  'truncated',
])

const errorDetail = (body) => {
  const detail = {}
  if (!isObject(body)) return detail
  for (const key of ERROR_DETAIL_FIELDS) {
    if (body[key] !== undefined) detail[key] = body[key]
  }
  return detail
}

/**
 * Create the API facade.
 * @param {{
 *   fetchImpl?: typeof fetch,
 *   baseURI?: string,
 *   documentRef?: { baseURI?: string },
 * }} [options]
 */
export const createApi = ({
  fetchImpl = globalThis.fetch,
  baseURI,
  documentRef = globalThis.document,
  trace = () => {},
} = {}) => {
  const base = baseURI ?? documentRef?.baseURI ?? 'http://localhost/'
  const url = (path) => resolveUrl(path, base)

  const request = async (path, init) => {
    const method = typeof init?.method === 'string' ? init.method : 'GET'
    if (typeof fetchImpl !== 'function') {
      trace('http.end', { path, method, ok: false, error: 'fetch-unavailable' })
      return { networkError: 'fetch-unavailable' }
    }
    const started = perfNow()
    trace('http.start', { path, method })
    perfMark('http:start', { path })
    try {
      const response = await fetchImpl(url(path), init)
      const contentType = typeof response.headers?.get === 'function' ? response.headers.get('content-type') : null
      let body = null
      if (typeof response.json === 'function') {
        try {
          body = await response.json()
        } catch {
          body = null
        }
      }
      perfMark('http:end', { path, status: response.status })
      trace('http.end', {
        path,
        method,
        status: response.status,
        ok: response.ok === true,
        ms: Math.round((perfNow() - started) * 100) / 100,
      })
      return { status: response.status, ok: response.ok === true, contentType, body }
    } catch (error) {
      perfMark('http:error', { path })
      trace('http.end', {
        path,
        method,
        ok: false,
        error: String(error?.message ?? error),
        ms: Math.round((perfNow() - started) * 100) / 100,
      })
      return { networkError: String(error?.message ?? error) }
    }
  }

  /** Map a raw response to a stable client outcome. */
  const classify = (raw, { committed = false } = {}) => {
    if (raw.networkError) return { ok: false, code: API_ERRORS.NETWORK, message: raw.networkError }
    const body = isObject(raw.body) ? raw.body : null
    if (committed && raw.status === 409) {
      if (body?.code === API_ERRORS.CONFLICT || body?.code === undefined) {
        return { ok: false, code: API_ERRORS.CONFLICT, conflict: true, status: raw.status, revision: body?.revision, doc: body?.doc, message: body?.message }
      }
      if (body?.code === API_ERRORS.UNSUPPORTED_VERSION) {
        return { ok: false, code: API_ERRORS.UNSUPPORTED_VERSION, status: raw.status, message: body?.message }
      }
      if (body?.code === API_ERRORS.PROFILE_CHANGED) {
        // SPEC §5.2/§10: the active profile moved while this doc was in flight.
        // Never retry silently; the queue rolls back and surfaces the code.
        return { ok: false, code: API_ERRORS.PROFILE_CHANGED, status: raw.status, message: body?.message, ...errorDetail(body) }
      }
    }
    if (body && body.ok === false) {
      return { ok: false, code: body.code ?? classifyStatus(raw.status), status: raw.status, message: body.message, ...errorDetail(body) }
    }
    if (raw.ok && body && body.ok === true) {
      return {
        ok: true,
        status: raw.status,
        revision: body.revision,
        doc: body.doc,
        profileId: body.profileId,
        warning: body.warning,
        detail: body.detail,
        quarantinedTo: body.quarantinedTo,
        diagnostics: body.diagnostics === true,
        debugProbe: body.debugProbe === true,
      }
    }
    if (body === null) {
      // Removed plugin / SPA fallback answers 404 without JSON (CONTRACTS §6).
      return { ok: false, code: API_ERRORS.NOT_JSON, status: raw.status, message: 'non-json response' }
    }
    return { ok: false, code: classifyStatus(raw.status), status: raw.status, message: body?.message ?? `http ${raw.status}`, ...errorDetail(body) }
  }

  /** Classify one profile-route response (all success shapes differ from /load). */
  const classifyPayload = (raw) => {
    if (raw.networkError) return { ok: false, code: API_ERRORS.NETWORK, message: raw.networkError }
    const body = isObject(raw.body) ? raw.body : null
    if (body === null) {
      return { ok: false, code: API_ERRORS.NOT_JSON, status: raw.status, message: 'non-json response' }
    }
    if (body.ok === false) {
      return { ok: false, code: body.code ?? classifyStatus(raw.status), status: raw.status, message: body.message, ...errorDetail(body) }
    }
    if (raw.ok !== true || body.ok !== true) {
      return { ok: false, code: classifyStatus(raw.status), status: raw.status, message: body.message ?? `http ${raw.status}`, ...errorDetail(body) }
    }
    // Success bodies keep their endpoint-specific shape (`profiles`, `doc`,
    // `previewToken`, …) so callers never re-parse the raw response.
    return { ...body, ok: true, status: raw.status }
  }

  const getJson = (path, options) => request(path, {
    method: 'GET', credentials: 'same-origin', headers: { accept: 'application/json' }, ...options,
  })

  const postJsonBody = (path, body) =>
    request(path, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body,
    })
  const postJson = (path, payload) => postJsonBody(path, JSON.stringify(payload))

  /** GET the group document. */
  const load = async () => {
    const raw = await getJson(LOAD_PATH)
    const result = classify(raw)
    if (!result.ok && result.code === API_ERRORS.NOT_JSON && raw.status === 404) {
      return { ...result, code: API_ERRORS.NOT_JSON, routeUnavailable: true }
    }
    return result
  }

  /** POST a new doc with optimistic concurrency, scoped to `profileId`. */
  const commit = async (doc, baseRevision, profileId, { strictEnvelope = false } = {}) => {
    const payload = { baseRevision, doc }
    if (typeof profileId === 'string' && profileId !== '') payload.profileId = profileId
    const raw = await postJson(COMMIT_PATH, payload)
    const outcome = classify(raw, { committed: true })
    if (!strictEnvelope || !isJsonResponse(raw) || !isObject(raw.body)) return outcome
    // Do not give organize's strict writer the legacy synthesized 409 as
    // proof. Establish provenance from the actual, typed wire envelope.
    if (raw.status === 200 && raw.ok === true && raw.body.ok === true) return { ...outcome, commitEnvelope: 'accepted' }
    if (raw.status === 409 && raw.ok === false && raw.body.ok === false &&
      [API_ERRORS.CONFLICT, API_ERRORS.PROFILE_CHANGED].includes(raw.body.code)) {
      return { ...outcome, commitEnvelope: raw.body.code }
    }
    if (isHostRejection(raw) && ((raw.status === 409 && raw.body.code === API_ERRORS.REGISTRY_UNHEALTHY) ||
      (raw.status === 503 && raw.body.code === API_ERRORS.FENCE))) {
      return { ...outcome, commitEnvelope: raw.body.code }
    }
    return outcome
  }

  /** GET the profile list (SPEC §5.3); archived rows are opt-in. */
  const listProfiles = async ({ includeArchived = false } = {}) => {
    const path = includeArchived ? `${PROFILES_PATH}?includeArchived=1` : PROFILES_PATH
    const raw = await getJson(path)
    const result = classifyPayload(raw)
    if (!result.ok && result.code === API_ERRORS.NOT_JSON && raw.status === 404) {
      // Old host: the profile surface was never registered. This is a normal
      // single-profile downgrade, not an error to show in the main view.
      return { ...result, routeUnavailable: true, profilesAvailable: false }
    }
    return result
  }

  /** GET one read-only profile preview plus its TOCTOU token (SPEC §5.4). */
  const previewProfile = async (id) => {
    const path = `${PROFILES_PREVIEW_PATH}?id=${encodeURIComponent(String(id ?? ''))}`
    return classifyPayload(await getJson(path))
  }

  /** POST save-as; the host clones the active document and activates the copy. */
  const createProfile = async ({ name, baseRevision } = {}) =>
    classifyPayload(await postJson(PROFILES_CREATE_PATH, { baseRevision, name }))

  /** POST rename. */
  const renameProfile = async ({ id, name, baseRevision } = {}) =>
    classifyPayload(await postJson(PROFILES_RENAME_PATH, { id, name, baseRevision }))

  /** POST archive (the host keeps the file; only `archivedAt` changes). */
  const archiveProfile = async ({ id, baseRevision } = {}) =>
    classifyPayload(await postJson(PROFILES_ARCHIVE_PATH, { id, baseRevision }))

  /** POST activate with the preview token (SPEC §5.8). */
  const activateProfile = async ({ id, previewToken } = {}) =>
    classifyPayload(await postJson(PROFILES_ACTIVATE_PATH, { id, previewToken }))

  // --- smart organize (spec §3.15) -----------------------------------------
  /** GET the organize capability probe, model pair and live counts. */
  const organizeStatus = async () => classifyPayload(await getJson(ORGANIZE_STATUS_PATH))

  const organizeModels = async (currentSessionId) => {
    const query = new URLSearchParams({ catalog: '1' })
    if (typeof currentSessionId === 'string' && currentSessionId !== '') query.set('currentSessionId', currentSessionId)
    return classifyPayload(await getJson(`${ORGANIZE_STATUS_PATH}?${query}`))
  }

  const validCandidateRow = (row) => isObject(row) && usableId(row.id) &&
    (row.title === null || typeof row.title === 'string') &&
    (row.cwd === null || typeof row.cwd === 'string') &&
    (row.groupId === undefined || row.groupId === null || usableId(row.groupId))

  const validCandidateGroup = (group) => isObject(group) && usableId(group.id) &&
    typeof group.name === 'string' &&
    (group.parentId === null || usableId(group.parentId))

  const organizeCandidates = async (profileId, { includeGrouped = false } = {}) => {
    const query = new URLSearchParams({ candidates: '1', profileId })
    if (includeGrouped === true) query.set('includeGrouped', '1')
    const result = classifyPayload(await getJson(`${ORGANIZE_STATUS_PATH}?${query}`))
    if (!result.ok) return result
    if (result.profileId !== profileId || !Array.isArray(result.candidates) || !result.candidates.every(validCandidateRow) ||
        (result.groups !== undefined && (!Array.isArray(result.groups) || !result.groups.every(validCandidateGroup)))) {
      return { ok: false, code: API_ERRORS.NOT_JSON, status: result.status, message: 'invalid candidates response' }
    }
    return result
  }

  // Transport success has no lifecycle authority until the endpoint's
  // protocol, status and identity have been checked.
  const classifyRunReply = (raw, expectedStatus, validate, { protocol = true, legacyRejection } = {}) => {
    if (raw.networkError) return classifyPayload(raw)
    const invalid = { ok: false, code: API_ERRORS.NOT_JSON, status: raw.status }
    if (!isJsonResponse(raw) || !isObject(raw.body)) return invalid
    if (isHostRejection(raw) && raw.status >= 400 && usableId(raw.body.code)) {
      const { code, message, reason, docRevision, truncated } = raw.body
      // v1 rejects our fixed v2 protocol field in these endpoint-specific schemas.
      if (legacyRejection && raw.status === 422 && code === API_ERRORS.ORGANIZE_INVALID &&
          reason === legacyRejection.reason && message === legacyRejection.message &&
           hasKeys(raw.body, ERROR_REPLY_FIELDS, ['reason'])) {
        return { ok: false, status: raw.status, code: API_ERRORS.ORGANIZE_CLIENT_REFRESH_REQUIRED, message }
      }
      return { ok: false, status: raw.status, code, message,
        ...(usableId(reason) ? { reason } : {}),
        ...(isCount(docRevision) ? { docRevision } : {}),
        ...(truncated === true ? { truncated } : {}),
      }
    }
    if (!raw.ok || raw.status !== expectedStatus || raw.body.ok !== true ||
      (protocol && !isBackgroundReply(raw.body)) || !validate(raw.body)) return invalid
    return { ...raw.body, status: raw.status }
  }

  /** POST the cost estimate for one mode/logic combination. */
  const organizeEstimate = async ({
    profileId, mode, logic, updatedAtById, currentSessionId, modelSelection, runId, selectedIds, batchSize, concurrency, includeGrouped,
  } = {}) => classifyRunReply(await postJson(ORGANIZE_ESTIMATE_PATH, {
    protocol: ORGANIZE_PROTOCOL, profileId, mode, logic, runId, selectedIds, batchSize, concurrency,
    ...(includeGrouped === undefined ? {} : { includeGrouped }),
    updatedAtById, currentSessionId, modelSelection,
  }), 200, validPrice, { legacyRejection: LEGACY_ESTIMATE_REJECTION })

  /** POST only the immutable admission; no execution settings or old plan fallback. */
  const organizeStart = async ({ profileId, runId, hostEpoch, ticket, confirmDeep, allowOverLimit } = {}) =>
    classifyRunReply(await postJson(ORGANIZE_RUN_START_PATH, {
      protocol: ORGANIZE_PROTOCOL, profileId, runId, ticket,
      confirmDeep: confirmDeep === true, allowOverLimit: allowOverLimit === true,
    }), 202, (body) => hasKeys(body, RUN_REPLY_FIELDS) && token(runId) && matchesRun(body.run, { profileId, runId, hostEpoch }))

  const runQuery = (profileId, runId) => {
    const query = new URLSearchParams({ protocol: ORGANIZE_PROTOCOL, profileId })
    if (runId !== undefined) query.set('runId', runId)
    return query
  }

  const organizeRunStatus = async ({ profileId, runId } = {}, { signal } = {}) => {
    const raw = await getJson(`${ORGANIZE_RUN_STATUS_PATH}?${runQuery(profileId, runId)}`, { cache: 'no-store', signal })
    const reply = classifyRunReply(raw, 200, (body) => hasKeys(body, RUN_REPLY_FIELDS) &&
      ((runId === undefined && body.run === null) || matchesRun(body.run, { profileId, runId })), { legacyRejection: LEGACY_OBSERVE_REJECTION })
    const state = raw.body?.admissionState
    return token(runId) && reply.status === 404 && reply.code === API_ERRORS.ORGANIZE_RUN_NOT_FOUND &&
      hasKeys(raw.body, [...ERROR_REPLY_FIELDS, 'admissionState']) &&
      ['accepting', 'unconsumed', 'closed'].includes(state) ? { ...reply, admissionState: state } : reply
  }
  const organizeRunResult = async ({ profileId, runId } = {}, { signal } = {}) => {
    const input = { profileId, runId }
    const raw = await getJson(`${ORGANIZE_RUN_RESULT_PATH}?${runQuery(profileId, runId)}`, { cache: 'no-store', signal })
    return classifyRunReply(raw, 200, (body) => token(runId) &&
      (isOrganizePreviewResult(body, input) || matchesReceiptEnvelope(body, input)), { legacyRejection: LEGACY_OBSERVE_REJECTION })
  }

  const organizeDraft = async ({ profileId, runId, hostEpoch, planId, draftRevision, edits, action } = {}) => {
    const identity = { protocol: ORGANIZE_PROTOCOL, profileId, runId, hostEpoch, planId }
    const retryReady = action === 'retryReady'
    const submitted = JSON.stringify({
      ...identity,
      ...(retryReady ? { action } : { draftRevision, edits }),
    })
    const raw = await postJsonBody(ORGANIZE_RUN_DRAFT_PATH, submitted)
    const reply = classifyRunReply(raw, 200, (body) => {
      const fields = retryReady ? ['ok', 'draftRevision', 'edits', 'run'] : ['ok', 'draftRevision', 'edits']
      if (!hasKeys(body, fields) || !isCount(body.draftRevision) || !validEdits(body.edits)) return false
      if (retryReady) {
        return matchesRun(body.run, identity) && body.run.state === 'ready' && body.run.draftRevision === body.draftRevision
      }
      // Compare with the bytes already sent even if local edits changed while awaiting the ACK.
      const { draftRevision: sentRevision, edits: sentEdits } = JSON.parse(submitted)
      return isCount(sentRevision) && body.draftRevision >= sentRevision && validEdits(sentEdits) && sameJsonValue(sentEdits, body.edits)
    }, { protocol: false })
    if (!retryReady && reply.status === 409 && reply.code === API_ERRORS.ORGANIZE_DRAFT_CONFLICT &&
        hasKeys(raw.body, [...ERROR_REPLY_FIELDS, 'draftRevision']) && isCount(raw.body.draftRevision)) {
      return { ...reply, draftRevision: raw.body.draftRevision }
    }
    return reply
  }

  const organizeApply = async ({ profileId, runId, hostEpoch, planId, draftRevision, baseRevision, attemptId, applyRevision } = {}) => {
    const identity = { protocol: ORGANIZE_PROTOCOL, profileId, runId, hostEpoch, planId }
    const raw = await postJson(ORGANIZE_APPLY_PATH, { ...identity, draftRevision, baseRevision, attemptId, applyRevision })
    const reply = raw.status === 202
      ? classifyRunReply(raw, 202, (body) => hasKeys(body, RUN_REPLY_FIELDS) && matchesRun(body.run, identity) &&
        body.run.state === 'applying' && body.run.applyOutcome === 'applying' && body.run.attemptId === attemptId &&
        body.run.draftRevision === draftRevision && body.run.applyRevision === applyRevision)
      : classifyRunReply(raw, 200, (body) => matchesReceiptEnvelope(body, identity) &&
        body.receipt.planId === planId && body.receipt.attemptId === attemptId &&
        body.receipt.draftRevision === draftRevision && body.receipt.baseRevision === baseRevision)
    if (reply.ok || !isHostRejection(raw) || !usableId(profileId) || ![runId, hostEpoch, planId, attemptId].every(token) ||
        ![draftRevision, baseRevision, applyRevision].every(isCount) || !isCount(applyRevision + 1)) return reply
    const body = raw.body
    if (body.attemptId !== attemptId || !isCount(body.applyRevision)) return reply
    const fields = [...ERROR_REPLY_FIELDS, 'attemptId', 'applyRevision', 'applyOutcome']
    const rejectionStatus = APPLY_REJECTION_STATUS.get(reply.code)
    const rejected = body.applyOutcome === 'rejected' && body.applyRevision === applyRevision + 1 &&
      rejectionStatus !== undefined && rejectionStatus === reply.status &&
      hasKeys(body, fields, ['settling', 'reason', 'docRevision', 'draftRevision']) &&
      (body.settling === undefined || isBoolean(body.settling)) &&
      (body.reason === undefined || usableId(body.reason)) && (body.docRevision === undefined || isCount(body.docRevision)) &&
      (body.draftRevision === undefined || (isCount(body.draftRevision) &&
        (reply.code === API_ERRORS.ORGANIZE_DRAFT_CONFLICT || body.draftRevision === draftRevision)))
    const unknown = body.applyOutcome === 'unknown' && reply.status === 409 && reply.code === API_ERRORS.ORGANIZE_APPLY_UNKNOWN &&
      body.applyRevision === applyRevision && hasKeys(body, fields)
    if (!rejected && !unknown) return reply
    return { ...reply, applyOutcome: body.applyOutcome, attemptId, applyRevision: body.applyRevision,
      ...(body.draftRevision === undefined ? {} : { draftRevision: body.draftRevision }),
      ...(body.settling === undefined ? {} : { settling: body.settling }) }
  }

  const organizeStop = async ({ profileId, runId, hostEpoch, action, planId, draftRevision, applyRevision, expectedState } = {}) => {
    const identity = { protocol: ORGANIZE_PROTOCOL, profileId, runId, hostEpoch }
    const raw = await postJson(ORGANIZE_CANCEL_PATH, {
      ...identity, action,
      ...(action === 'release' ? { planId, draftRevision, applyRevision, expectedState } : {}),
    })
    const outcome = classifyRunReply(raw, 200, (body) => {
      if (!hasKeys(body, RUN_REPLY_FIELDS) || !token(runId) || !token(hostEpoch) || !matchesRun(body.run, identity)) return false
      const { run } = body
      if (action === 'cancel') return ['cancelling', 'cancelled'].includes(run.state)
      if (action !== 'release' || run.state !== 'closed' || !token(planId) ||
          (run.planId !== undefined && run.planId !== planId) || run.draftRevision !== draftRevision ||
          !isCount(applyRevision) || run.applyRevision !== applyRevision) return false
      if (expectedState === 'preview-unsaved') return draftRevision === null && run.applyOutcome === undefined
      return isCount(draftRevision) && (expectedState === 'apply-unknown' ? run.applyOutcome === 'unknown'
        : expectedState === 'ready' && (run.applyOutcome === undefined || run.applyOutcome === 'rejected'))
    })
    if (!isHostRejection(raw)) return outcome
    // These responses are generated before this stop request can take effect.
    const { status, code } = outcome
    const validationError = status === 422 && code === API_ERRORS.ORGANIZE_INVALID
    if (!hasKeys(raw.body, ERROR_REPLY_FIELDS, validationError ? ['reason'] : []) ||
        (raw.body.reason !== undefined && !usableId(raw.body.reason))) return outcome
    const rejected = (status === 400 && code === 'bad-request') ||
      (status === 413 && code === 'payload-too-large') ||
      (status === 415 && code === 'unsupported-media-type') ||
      validationError ||
      (status === 404 && code === API_ERRORS.ORGANIZE_RUN_NOT_FOUND) ||
      (status === 409 && [API_ERRORS.ORGANIZE_RUN_NOT_READY, API_ERRORS.ORGANIZE_RUN_CONFLICT,
        API_ERRORS.ORGANIZE_CLIENT_REFRESH_REQUIRED, 'organize-run-not-running',
        'organize-run-disposed', 'organize-run-owner-busy'].includes(code)) ||
      (status === 503 && code === API_ERRORS.FENCE)
    return rejected ? { ...outcome, stopRejected: true } : outcome
  }

  return {
    load,
    commit,
    listProfiles,
    previewProfile,
    createProfile,
    renameProfile,
    archiveProfile,
    activateProfile,
    organizeStatus,
    organizeCandidates,
    organizeModels,
    organizeEstimate,
    organizeStart,
    organizeRunStatus,
    organizeRunResult,
    organizeDraft,
    organizeApply,
    organizeStop,
    url,
  }
}
