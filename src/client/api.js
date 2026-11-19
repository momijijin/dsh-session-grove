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
/** Smart-organize apply: returns the next candidate doc, never writes it. */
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
})

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const isJsonResponse = (raw) => /^application\/json(?:\s*;|\s*$)/i.test(raw.contentType ?? '')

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

  const postJson = (path, payload) =>
    request(path, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify(payload),
    })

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
  // The host validates all five body shapes; the client only builds the
  // documented payload and forwards the stable error codes unchanged.
  /** GET the organize capability probe, model pair and live counts. */
  const organizeStatus = async () => classifyPayload(await getJson(ORGANIZE_STATUS_PATH))

  const organizeModels = async (currentSessionId) => {
    const query = new URLSearchParams({ catalog: '1' })
    if (typeof currentSessionId === 'string' && currentSessionId !== '') query.set('currentSessionId', currentSessionId)
    return classifyPayload(await getJson(`${ORGANIZE_STATUS_PATH}?${query}`))
  }

  /** POST the cost estimate for one mode/logic combination. */
  const organizeEstimate = async ({ profileId, mode, logic, updatedAtById, currentSessionId, modelSelection, protocol, runId } = {}) =>
    classifyPayload(
      await postJson(ORGANIZE_ESTIMATE_PATH, {
        profileId,
        mode,
        logic,
        protocol,
        runId,
        ...(updatedAtById === undefined ? {} : { updatedAtById }),
        ...(currentSessionId === undefined ? {} : { currentSessionId }),
        ...(modelSelection === undefined ? {} : { modelSelection }),
      }),
    )

  // Lifecycle authority requires the JSON route, not a proxy's HTML/opaque
  // response. In particular neither an opaque POST nor a 404 page proves absence.
  const classifyRunReply = (raw) => raw.networkError || isJsonResponse(raw)
    ? classifyPayload(raw) : { ok: false, code: API_ERRORS.NOT_JSON, status: raw.status }

  /** POST only the immutable admission; no execution settings or old plan fallback. */
  const organizeStart = async ({ profileId, runId, ticket, confirmDeep, allowOverLimit } = {}) =>
    classifyRunReply(await postJson(ORGANIZE_RUN_START_PATH, {
      profileId, runId, ticket, confirmDeep: confirmDeep === true, allowOverLimit: allowOverLimit === true,
    }))

  const runQuery = (profileId, runId) => {
    const query = new URLSearchParams({ profileId })
    if (runId !== undefined) query.set('runId', runId)
    return query
  }
  const organizeRunStatus = async ({ profileId, runId } = {}, { signal } = {}) => {
    const raw = await getJson(`${ORGANIZE_RUN_STATUS_PATH}?${runQuery(profileId, runId)}`, { cache: 'no-store', signal })
    const reply = classifyRunReply(raw)
    const state = raw.body?.admissionState
    return runId !== undefined && raw.ok === false && reply.status === 404 && reply.code === API_ERRORS.ORGANIZE_RUN_NOT_FOUND &&
      ['accepting', 'unconsumed', 'closed'].includes(state) ? { ...reply, admissionState: state } : reply
  }
  const organizeRunResult = async ({ profileId, runId } = {}, { signal } = {}) =>
    classifyRunReply(await getJson(`${ORGANIZE_RUN_RESULT_PATH}?${runQuery(profileId, runId)}`, { cache: 'no-store', signal }))

  /** POST an apply request; the host returns the next doc and never writes it. */
  const organizeApply = async ({ profileId, planId, baseRevision, groups, assignments, allowChanged } = {}) =>
    classifyPayload(
      await postJson(ORGANIZE_APPLY_PATH, {
        profileId,
        planId,
        baseRevision,
        groups: Array.isArray(groups) ? groups : [],
        assignments: Array.isArray(assignments) ? assignments : [],
        allowChanged: Array.isArray(allowChanged) ? allowChanged : [],
      }),
    )

  const organizeStop = async ({ profileId, runId, action } = {}) =>
    classifyPayload(await postJson(ORGANIZE_CANCEL_PATH, { profileId, runId, action }))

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
    organizeModels,
    organizeEstimate,
    organizeStart,
    organizeRunStatus,
    organizeRunResult,
    organizeApply,
    organizeStop,
    url,
  }
}
