/**
 * Auto-organize HTTP surface (spec §3.15).
 *
 * Five exact paths under `/dsh-session-grove/organize` — status, estimate,
 * plan, apply, cancel — and deliberately **no** `/organize/signal` route
 * (spec §3.12: the change hub has no arbitrary event channel, so cross-window
 * consistency rides on `storage` + `visibilitychange`).
 *
 * Ordering follows the existing host routes: fence first, then method, then the
 * config gate (403 `organize-disabled`, never 404, so the client can tell
 * "switched off" from "this host has no such route"), then content type (415),
 * the 64 KiB bound (413), JSON parsing (400) and finally the schema (422).
 * Every error body is `{ok:false,code,reason?,message,docRevision?}`.
 */

import { TIME_BUCKETS } from '../core/organize-candidates.js'
import { hasControlChars } from '../shared/model.js'
import {
  MAX_ORGANIZE_BODY_BYTES,
  ORGANIZE_APPLY_PATH,
  ORGANIZE_CANCEL_PATH,
  ORGANIZE_ESTIMATE_PATH,
  ORGANIZE_PLAN_PATH,
  ORGANIZE_STATUS_PATH,
} from './constants.js'
import { contentTypeOf, readBoundedBody, sendJson, sendMethodNotAllowed } from './http/wire.js'
import { createOrganizeService } from './organize-service.js'

const MODES = new Set(['quick', 'deep'])
const PRESETS = new Set(['', 'project-stage', 'work-item', 'topic', 'time', 'existing-only'])
const BUCKET_NAMES = new Set(TIME_BUCKETS)
const PROFILE_ID_MAX = 64
const ID_MAX = 128
const RUN_ID_MAX = 64

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

const accepted = (value) => ({ ok: true, value })
const rejection = (reason, message) => ({ ok: false, reason, message })

const isShortString = (value, max) =>
  typeof value === 'string' && value.length > 0 && value.length <= max && !hasControlChars(value)

/** `profileId` is mandatory on estimate/plan/apply (spec §3.15 N4). */
const parseProfileId = (body) => {
  if (!isShortString(body.profileId, PROFILE_ID_MAX)) {
    return rejection('profileId', `profileId must be a non-empty string of at most ${String(PROFILE_ID_MAX)} characters`)
  }
  return accepted(body.profileId)
}

const parseMode = (body) => {
  if (!MODES.has(body.mode)) return rejection('mode', 'mode must be "quick" or "deep"')
  return accepted(body.mode)
}

/** `logic` echoes the client preset plus free text; `timeBuckets` only for time. */
const parseLogic = (value) => {
  if (value === undefined || value === null) return accepted({ preset: '', text: '' })
  if (!isObject(value)) return rejection('logic', 'logic must be a JSON object')
  const preset = value.preset ?? ''
  if (typeof preset !== 'string' || !PRESETS.has(preset)) {
    return rejection('logic', `logic.preset must be one of: ${[...PRESETS].filter(Boolean).join(', ')}`)
  }
  const text = value.text ?? ''
  if (typeof text !== 'string') return rejection('logic', 'logic.text must be a string')
  const logic = { preset, text }
  if (value.timeBuckets !== undefined) {
    if (preset !== 'time') {
      return rejection('timeBuckets', 'logic.timeBuckets is only allowed when logic.preset is "time"')
    }
    if (!isObject(value.timeBuckets)) return rejection('timeBuckets', 'logic.timeBuckets must be a JSON object')
    const buckets = {}
    for (const [sessionId, bucket] of Object.entries(value.timeBuckets)) {
      if (sessionId === '' || !BUCKET_NAMES.has(bucket)) {
        return rejection('timeBuckets', 'logic.timeBuckets must map session ids to today|this-week|this-month|older')
      }
      buckets[sessionId] = bucket
    }
    logic.timeBuckets = buckets
  }
  return accepted(logic)
}

/** Only finite non-negative numbers survive; every other entry is ignored. */
const parseUpdatedAtById = (value) => {
  if (value === undefined) return accepted(undefined)
  if (!isObject(value)) return rejection('updatedAtById', 'updatedAtById must be a JSON object')
  const out = {}
  for (const [sessionId, updatedAt] of Object.entries(value)) {
    if (sessionId === '' || typeof updatedAt !== 'number' || !Number.isFinite(updatedAt) || updatedAt < 0) continue
    out[sessionId] = updatedAt
  }
  return accepted(out)
}

const parseCurrentSessionId = (value) => {
  if (value === undefined || value === null) return accepted(null)
  if (!isShortString(value, ID_MAX)) {
    return rejection('currentSessionId', 'currentSessionId must be a string or null')
  }
  return accepted(value)
}

const parseHint = (body) => {
  const updatedAtById = parseUpdatedAtById(body.updatedAtById)
  if (!updatedAtById.ok) return updatedAtById
  const currentSessionId = parseCurrentSessionId(body.currentSessionId)
  if (!currentSessionId.ok) return currentSessionId
  return accepted({ updatedAtById: updatedAtById.value, currentSessionId: currentSessionId.value })
}

const parseEstimateBody = (body) => {
  if (!isObject(body)) return rejection('body', 'body must be a JSON object')
  const profileId = parseProfileId(body)
  if (!profileId.ok) return profileId
  const mode = parseMode(body)
  if (!mode.ok) return mode
  const logic = parseLogic(body.logic)
  if (!logic.ok) return logic
  const hint = parseHint(body)
  if (!hint.ok) return hint
  const selection = body.modelSelection
  if (selection !== undefined && (!isObject(selection) || !isShortString(selection.provider, ID_MAX) || !isShortString(selection.model, 256) ||
    (selection.reasoningEffort !== undefined && !isShortString(selection.reasoningEffort, ID_MAX)))) {
    return rejection('modelSelection', 'modelSelection must name a provider, a model and an optional reasoning effort')
  }
  const modelSelection = selection === undefined ? undefined : {
    provider: selection.provider,
    model: selection.model,
    ...(selection.reasoningEffort === undefined ? {} : { reasoningEffort: selection.reasoningEffort }),
  }
  return accepted({ profileId: profileId.value, mode: mode.value, logic: logic.value, hint: hint.value, modelSelection })
}

const parsePlanBody = (body) => {
  const base = parseEstimateBody(body)
  if (!base.ok) return base
  if (typeof body.allowOverLimit !== 'boolean') {
    return rejection('allowOverLimit', 'allowOverLimit must be a boolean')
  }
  if (body.runId !== undefined && body.runId !== null && !isShortString(body.runId, RUN_ID_MAX)) {
    return rejection('runId', `runId must be a string of at most ${String(RUN_ID_MAX)} characters`)
  }
  return accepted({
    ...base.value,
    allowOverLimit: body.allowOverLimit,
    runId: typeof body.runId === 'string' ? body.runId : null,
  })
}

const parseTarget = (value) => {
  if (!isObject(value)) return null
  if (value.kind === 'existing' && isShortString(value.id, ID_MAX)) return { kind: 'existing', id: value.id }
  if (value.kind === 'new' && isShortString(value.ref, ID_MAX)) return { kind: 'new', ref: value.ref }
  return null
}

const parseApplyGroups = (value) => {
  if (value === undefined) return accepted([])
  if (!Array.isArray(value)) return rejection('groups', 'groups must be an array')
  const groups = []
  for (const entry of value) {
    if (!isObject(entry)) return rejection('groups', 'each new group must be a JSON object')
    if (!isShortString(entry.ref, ID_MAX)) return rejection('groups', 'groups[].ref must be a non-empty string')
    if (typeof entry.name !== 'string') return rejection('groups', 'groups[].name must be a string')
    const parentId = entry.parentId ?? null
    if (parentId !== null && !isShortString(parentId, ID_MAX)) {
      return rejection('groups', 'groups[].parentId must be an existing group id or null')
    }
    let sessionIds
    if (entry.sessionIds !== undefined) {
      if (!Array.isArray(entry.sessionIds) || entry.sessionIds.some((id) => !isShortString(id, ID_MAX))) {
        return rejection('groups', 'groups[].sessionIds must be an array of session ids')
      }
      sessionIds = [...entry.sessionIds]
    }
    groups.push({ ref: entry.ref, name: entry.name, parentId, ...(sessionIds === undefined ? {} : { sessionIds }) })
  }
  return accepted(groups)
}

const parseAssignments = (value) => {
  if (!Array.isArray(value)) return rejection('assignments', 'assignments must be an array')
  const assignments = []
  for (const entry of value) {
    if (!isObject(entry)) return rejection('assignments', 'each assignment must be a JSON object')
    if (!isShortString(entry.sessionId, ID_MAX)) {
      return rejection('assignments', 'assignments[].sessionId must be a non-empty string')
    }
    const target = parseTarget(entry.target)
    if (target === null) {
      return rejection(
        'assignments',
        'assignments[].target must be {kind:"existing",id} or {kind:"new",ref}',
      )
    }
    assignments.push({ sessionId: entry.sessionId, target })
  }
  return accepted(assignments)
}

const parseAllowChanged = (value) => {
  if (value === undefined) return accepted([])
  if (!Array.isArray(value) || value.some((id) => !isShortString(id, ID_MAX))) {
    return rejection('allowChanged', 'allowChanged must be an array of session ids')
  }
  return accepted([...value])
}

const parseApplyBody = (body) => {
  if (!isObject(body)) return rejection('body', 'body must be a JSON object')
  const profileId = parseProfileId(body)
  if (!profileId.ok) return profileId
  if (!isShortString(body.planId, ID_MAX)) {
    return rejection('planId', 'planId must be a non-empty string')
  }
  if (!Number.isInteger(body.baseRevision) || body.baseRevision < 0) {
    return rejection('baseRevision', 'baseRevision must be a non-negative integer')
  }
  const groups = parseApplyGroups(body.groups)
  if (!groups.ok) return groups
  const assignments = parseAssignments(body.assignments)
  if (!assignments.ok) return assignments
  const allowChanged = parseAllowChanged(body.allowChanged)
  if (!allowChanged.ok) return allowChanged
  return accepted({
    profileId: profileId.value,
    planId: body.planId,
    baseRevision: body.baseRevision,
    groups: groups.value,
    assignments: assignments.value,
    allowChanged: allowChanged.value,
  })
}

const parseCancelBody = (body) => {
  if (!isObject(body)) return rejection('body', 'body must be a JSON object')
  if (!isShortString(body.planId, ID_MAX)) {
    return rejection('planId', 'planId must be a non-empty string')
  }
  return accepted({ planId: body.planId })
}

/**
 * Register the five organize routes.
 *
 * @param {{
 *   register: (path: string, handler: Function, label: string) => string,
 *   profileManager: object,
 *   getService: (name: string) => any,
 *   organizeEnabled?: (() => boolean) | boolean,
 *   fenceDenied: (req: object, res: object) => boolean,
 *   effect?: (body: () => (() => void), label: string) => void,
 *   now?: () => number,
 * }} options
 */
export const registerOrganizeRoutes = ({
  register,
  profileManager,
  getService,
  organizeEnabled,
  fenceDenied,
  effect,
  now,
  log = () => {},
} = {}) => {
  const enabled = () =>
    typeof organizeEnabled === 'function' ? organizeEnabled() === true : organizeEnabled === true
  const service = createOrganizeService({
    profileManager,
    getService,
    enabled,
    now: typeof now === 'function' ? now : () => Date.now(),
    log,
  })
  if (typeof effect === 'function') {
    effect(() => () => service.dispose(), 'dsh-session-grove: dispose organize plans')
  }

  const sendDisabled = (res) => {
    sendJson(res, 403, { ok: false, code: 'organize-disabled', message: 'organize is disabled' })
  }

  const sendInvalid = (res, parsed) => {
    sendJson(res, 422, {
      ok: false,
      code: 'organize-invalid',
      reason: parsed.reason,
      message: parsed.message,
    })
  }

  /** Serialize one service failure; unknown errors stay 503 `io`. */
  const sendError = (res, error) => {
    const status = Number.isInteger(error?.status) ? error.status : 503
    const body = {
      ok: false,
      code: typeof error?.code === 'string' ? error.code : 'io',
      message: error instanceof Error ? error.message : String(error),
    }
    if (error?.reason !== undefined) body.reason = error.reason
    if (error?.truncated === true) body.truncated = true
    if (error?.docRevision !== undefined) body.docRevision = error.docRevision
    sendJson(res, status, body)
  }

  /**
   * 415 / 413 / 400 gate before any schema work (spec §3.15).
   *
   * The wrapper keeps "already answered" apart from the parsed value: a JSON
   * literal `null` is a *successful* parse and must fall through to the schema
   * check (422 `organize-invalid`, reason `body`), never look like a handled
   * transport failure that leaves the response open.
   */
  const readJsonBody = async (req, res) => {
    if (contentTypeOf(req) !== 'application/json') {
      sendJson(res, 415, {
        ok: false,
        code: 'unsupported-media-type',
        message: 'content-type must be application/json',
      })
      return { ok: false }
    }
    let text
    try {
      const read = await readBoundedBody(req, MAX_ORGANIZE_BODY_BYTES)
      if (read.tooLarge === true) {
        sendJson(res, 413, { ok: false, code: 'payload-too-large', message: 'request body is too large' })
        return { ok: false }
      }
      text = read.text
    } catch (error) {
      sendJson(res, 400, {
        ok: false,
        code: 'bad-request',
        message: `request body unreadable: ${error instanceof Error ? error.message : String(error)}`,
      })
      return { ok: false }
    }
    try {
      return { ok: true, value: JSON.parse(text) }
    } catch {
      sendJson(res, 400, { ok: false, code: 'bad-request', message: 'body is not valid JSON' })
      return { ok: false }
    }
  }

  const guard = (req, res, method) => {
    if (fenceDenied(req, res)) return false
    if (req.method !== method) {
      sendMethodNotAllowed(res, method)
      return false
    }
    return true
  }

  const statusPath = register(
    ORGANIZE_STATUS_PATH,
    async (req, res) => {
      if (!guard(req, res, 'GET')) return
      if (!enabled()) {
        sendDisabled(res)
        return
      }
      try {
        const query = new URL(req.url ?? '/', 'http://localhost').searchParams
        if (query.get('catalog') === '1') {
          const parsed = parseCurrentSessionId(query.get('currentSessionId'))
          if (!parsed.ok) return sendInvalid(res, parsed)
          return sendJson(res, 200, await service.models(parsed.value))
        }
        sendJson(res, 200, await service.status())
      } catch (error) {
        sendError(res, error)
      }
    },
    `dsh-session-grove: GET ${ORGANIZE_STATUS_PATH}`,
  )

  const postRoute = (path, label, parse, run, gated = true) =>
    register(
      path,
      async (req, res) => {
        if (!guard(req, res, 'POST')) return
        if (gated && !enabled()) {
          sendDisabled(res)
          return
        }
        const read = await readJsonBody(req, res)
        if (!read.ok) return
        const parsed = parse(read.value)
        if (!parsed.ok) {
          sendInvalid(res, parsed)
          return
        }
        try {
          sendJson(res, 200, await run(parsed.value))
        } catch (error) {
          sendError(res, error)
        }
      },
      label,
    )

  const estimatePath = postRoute(
    ORGANIZE_ESTIMATE_PATH,
    `dsh-session-grove: POST ${ORGANIZE_ESTIMATE_PATH}`,
    parseEstimateBody,
    (value) => service.estimate(value),
  )

  const planPath = postRoute(
    ORGANIZE_PLAN_PATH,
    `dsh-session-grove: POST ${ORGANIZE_PLAN_PATH}`,
    parsePlanBody,
    (value) => service.plan(value),
  )

  const applyPath = postRoute(
    ORGANIZE_APPLY_PATH,
    `dsh-session-grove: POST ${ORGANIZE_APPLY_PATH}`,
    parseApplyBody,
    (value) => service.apply(value),
  )

  // `cancel` is profile-agnostic and idempotent; spec §3.15 lists only 422/503
  // for it, so it is intentionally not behind the config gate: a client must
  // still be able to drop a cached plan after the feature is switched off.
  const cancelPath = postRoute(
    ORGANIZE_CANCEL_PATH,
    `dsh-session-grove: POST ${ORGANIZE_CANCEL_PATH}`,
    parseCancelBody,
    (value) => service.cancel(value),
    false,
  )

  return { statusPath, estimatePath, planPath, applyPath, cancelPath, dispose: service.dispose }
}
