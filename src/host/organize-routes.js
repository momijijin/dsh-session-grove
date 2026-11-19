/**
 * Auto-organize HTTP surface (spec §3.15).
 *
 * Exact capability and lifecycle paths; the old paid /plan is retired.
 * No /organize/signal route: observation is read-only short polling.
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
  ORGANIZE_RUN_START_PATH,
  ORGANIZE_RUN_STATUS_PATH,
  ORGANIZE_RUN_RESULT_PATH,
  ORGANIZE_STATUS_PATH,
} from './constants.js'
import { contentTypeOf, readBoundedBody, sendJson, sendMethodNotAllowed } from './http/wire.js'
import { createOrganizeRunHost } from './organize-run-host.js'
import { organizeErrorCode, organizeErrorReason } from './organize-run-diagnostics.js'
import { captureManagedStorageRead } from './managed-storage-fence.js'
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

const hasOnly = (body, keys) => Object.keys(body).every((key) => keys.includes(key))
const validRunId = (id) => typeof id === 'string' && id.length <= RUN_ID_MAX && /^[A-Za-z0-9_-]+$/.test(id)
const parseRunId = (id) => validRunId(id) ? accepted(id) : rejection('runId', 'runId must be a valid run identifier')
const background = 'background-v1'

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
  if (body.protocol !== undefined && body.protocol !== background) return rejection('protocol', 'unsupported organize protocol')
  if (body.protocol === undefined && body.runId !== undefined) return rejection('protocol', 'runId requires background-v1')
  if (body.protocol === background) {
    const runId = parseRunId(body.runId)
    if (!runId.ok) return runId
    if (!hasOnly(body, ['protocol', 'runId', 'profileId', 'mode', 'logic', 'updatedAtById', 'currentSessionId', 'modelSelection'])) {
      return rejection('body', 'unexpected background estimate field')
    }
    if (body.logic != null && !hasOnly(body.logic, ['preset', 'text', 'timeBuckets'])) return rejection('logic', 'unexpected logic field')
    if (!isObject(body.modelSelection) || !hasOnly(body.modelSelection, ['provider', 'model', 'reasoningEffort'])) {
      return rejection('modelSelection', 'background organize requires an explicit model selection')
    }
  }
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
  return accepted({ profileId: profileId.value, mode: mode.value, logic: logic.value, hint: hint.value, modelSelection, runId: body.runId })
}

const parseRunIdentity = (body) => {
  const profileId = parseProfileId(body)
  if (!profileId.ok) return profileId
  const runId = parseRunId(body.runId)
  if (!runId.ok) return runId
  return accepted({ profileId: profileId.value, runId: runId.value })
}

const parseStartBody = (body) => {
  if (!isObject(body) || !hasOnly(body, ['profileId', 'runId', 'ticket', 'confirmDeep', 'allowOverLimit'])) {
    return rejection('body', 'start only accepts identity, ticket and confirmation flags')
  }
  const identity = parseRunIdentity(body)
  if (!identity.ok) return identity
  if (!isShortString(body.ticket, ID_MAX)) return rejection('ticket', 'ticket must be a non-empty string')
  for (const key of ['confirmDeep', 'allowOverLimit']) {
    if (typeof body[key] !== 'boolean') return rejection(key, `${key} must be a boolean`)
  }
  return accepted({ ...identity.value, ticket: body.ticket, confirmDeep: body.confirmDeep, allowOverLimit: body.allowOverLimit })
}

const parseObserve = (url, discovery) => {
  const query = new URL(url ?? '/', 'http://localhost').searchParams
  const seen = new Set()
  for (const key of query.keys()) {
    if (seen.has(key) || (key !== 'profileId' && key !== 'runId')) return rejection('query', 'unexpected or duplicate query field')
    seen.add(key)
  }
  const value = Object.fromEntries(query)
  if (!discovery || seen.has('runId')) return parseRunIdentity(value)
  const profileId = parseProfileId(value)
  return profileId.ok ? accepted({ profileId: profileId.value }) : profileId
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
  if (!['profileId', 'runId', 'action'].some((key) => Object.hasOwn(body, key))) {
    if (!hasOnly(body, ['planId'])) return rejection('body', 'unexpected cancel field')
    if (!isShortString(body.planId, ID_MAX)) return rejection('planId', 'planId must be a non-empty string')
    return accepted({ planId: body.planId })
  }
  if (!hasOnly(body, ['profileId', 'runId', 'action'])) return rejection('body', 'cancel identities are mutually exclusive')
  const identity = parseRunIdentity(body)
  if (!identity.ok) return identity
  if (body.action !== 'cancel' && body.action !== 'release') return rejection('action', 'action must be cancel or release')
  return accepted({ ...identity.value, action: body.action })
}

const failure = (status, code, extra) => Object.assign(new Error(code), { status, code, ...extra })

export const registerOrganizeRoutes = ({
  register,
  profileManager,
  storageDir,
  getService,
  organizeEnabled,
  fenceDenied,
  effect,
  now,
  log = () => {},
} = {}) => {
  const enabled = () =>
    typeof organizeEnabled === 'function' ? organizeEnabled() === true : organizeEnabled === true
  const assertEnabled = () => {
    if (!enabled()) throw failure(403, 'organize-disabled')
  }
  const captureBaseline = (profileId) => {
    let documentPath = profileManager.defaultFilePath
    try { documentPath = profileManager.pathFor?.(profileId) ?? documentPath } catch { /* inactive or invalid id */ }
    const isFresh = captureManagedStorageRead([
      profileManager.registryFilePath, profileId === undefined ? undefined : documentPath,
    ])
    return () => {
      assertEnabled()
      if (!isFresh()) throw failure(409, 'organize-stale')
    }
  }
  const validateBaseline = async ({ profileId, docRevision }) => {
    assertEnabled()
    const activeId = await profileManager.activeId()
    const current = await profileManager.peekFor(activeId)
    if (current.kind !== 'ok' && current.kind !== 'missing') throw failure(409, 'organize-unavailable', { reason: 'profile-unavailable' })
    const revision = current.kind === 'missing' ? 0 : current.revision
    if (activeId !== profileId || revision !== docRevision) throw failure(409, 'organize-stale', { docRevision: revision })
  }
  const service = createOrganizeService({ profileManager, getService, enabled, now, captureBaseline,
    log: (event) => lifecycle.logWorker(event),
  })
  const lifecycle = createOrganizeRunHost({ storageDir, now, log, validateBaseline, captureBaseline,
    execute: service.executePlan, activatePlan: service.activatePlan,
  })
  effect?.(() => () => {
    const stopped = lifecycle.dispose()
    service.dispose()
    return stopped
  }, 'dsh-session-grove: dispose organize lifecycle')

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

  /** Only stable classifications make it out of this boundary. */
  const sendError = (res, error, delivered, namedStatus = false) => {
    const code = organizeErrorCode(error?.code) ?? 'io'
    const status = code !== 'io' && Number.isInteger(error?.status) ? error.status : 503
    const reason = organizeErrorReason(error?.reason)
    const admissionState = namedStatus && status === 404 && code === 'organize-run-not-found' &&
      ['accepting', 'unconsumed', 'closed'].includes(error?.admissionState) ? error.admissionState : undefined
    delivered?.details({ status, code })
    if (res.destroyed) return
    sendJson(res, status, {
      ok: false, code, message: code,
      ...(reason === undefined ? {} : { reason }),
      ...(error?.truncated === true ? { truncated: true } : {}),
      ...(Number.isSafeInteger(error?.docRevision) ? { docRevision: error.docRevision } : {}),
      ...(admissionState === undefined ? {} : { admissionState }),
    })
  }

  // Subscribe before request I/O. Correlate an early close after the handler
  // knows which authorized run it belongs to. Neither event cancels the run.
  const watchDelivery = (res, operation) => {
    let outcome
    let run
    let details
    let logged = false
    const emit = () => {
      if (logged || !outcome || !details) return
      logged = true
      log({ event: outcome, operation, runId: run?.runId, hostEpoch: run?.hostEpoch, seq: run?.seq, ...details })
    }
    const settle = (event) => {
      if (outcome) return
      outcome = event
      res.removeListener?.('close', close)
      res.removeListener?.('finish', finish)
      emit()
    }
    const close = () => settle('response-close')
    const finish = () => settle('response-finish')
    res.once?.('close', close)
    res.once?.('finish', finish)
    return {
      observe: (snapshot) => { run = snapshot },
      details: (value) => { details = value; emit() },
    }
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
    } catch {
      sendJson(res, 400, {
        ok: false,
        code: 'bad-request',
        message: 'request body unreadable',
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
        await service.status((payload) => sendJson(res, 200, payload))
      } catch (error) {
        sendError(res, error)
      }
    },
    `dsh-session-grove: GET ${ORGANIZE_STATUS_PATH}`,
  )

  const postRoute = (path, parse, run, { gated = true, operation } = {}) => register(
    path,
    async (req, res) => {
      if (!guard(req, res, 'POST')) return
      if (gated && !enabled()) return sendDisabled(res)
      const delivery = operation ? watchDelivery(res, operation) : null
      const read = await readJsonBody(req, res)
      if (!read.ok) {
        delivery?.details({ status: res.statusCode })
        return
      }
      const parsed = parse(read.value)
      if (!parsed.ok) {
        delivery?.details({ status: 422, code: 'organize-invalid' })
        return sendInvalid(res, parsed)
      }
      const send = (status, body, snapshot = body.run) => {
        delivery?.observe(snapshot)
        delivery?.details({ status })
        if (!res.destroyed) sendJson(res, status, body)
      }
      try {
        await run(parsed.value, send)
      } catch (error) {
        sendError(res, error, delivery)
      }
    },
    `dsh-session-grove: POST ${path}`,
  )

  const estimatePath = postRoute(ORGANIZE_ESTIMATE_PATH, parseEstimateBody, async ({ runId, ...request }, send) => {
    const verify = captureBaseline(request.profileId)
    const coordinator = runId === undefined ? null : await lifecycle.get()
    const { response, docRevision } = await service.estimateWithBaseline(request)
    verify()
    if (!coordinator) return send(200, response)
    const admission = coordinator.issue({ runId, profileId: request.profileId, docRevision, request, estimate: response.estimate })
    send(200, { ...response, admission })
  })

  const planPath = register(ORGANIZE_PLAN_PATH, (req, res) => {
    if (!guard(req, res, 'POST')) return
    if (!enabled()) return sendDisabled(res)
    req.resume?.() // Retire every body shape, without parsing or dispatching it.
    sendError(res, failure(409, 'organize-client-refresh-required'))
  }, `dsh-session-grove: POST ${ORGANIZE_PLAN_PATH}`)

  const applyPath = postRoute(ORGANIZE_APPLY_PATH, parseApplyBody, (value, send) =>
    service.apply(value, (response) => send(200, response)))

  const cancelPath = postRoute(ORGANIZE_CANCEL_PATH, parseCancelBody, async (value, send) => {
    if (value.planId !== undefined) return send(200, service.cancel(value))
    const coordinator = await lifecycle.get()
    send(200, { ok: true, run: await coordinator.cancel(value) })
  }, { gated: false, operation: 'cancel' })

  const runStartPath = postRoute(ORGANIZE_RUN_START_PATH, parseStartBody, async (value, send) => {
    const coordinator = await lifecycle.get()
    assertEnabled()
    send(202, { ok: true, run: await coordinator.start(value) })
  }, { operation: 'start' })

  const observeRoute = (path, operation, discovery) => register(path, async (req, res) => {
    if (!guard(req, res, 'GET')) return
    if (!discovery && !enabled()) return sendDisabled(res)
    const delivery = watchDelivery(res, operation)
    let namedStatus = false
    try {
      const parsed = parseObserve(req.url, discovery)
      if (!parsed.ok) {
        delivery.details({ status: 422, code: 'organize-invalid' })
        return sendInvalid(res, parsed)
      }
      const { profileId, runId } = parsed.value
      namedStatus = discovery && runId !== undefined
      const coordinator = await lifecycle.get()
      const send = (payload, snapshot) => {
        delivery.observe(snapshot)
        delivery.details({ status: 200 })
        if (!res.destroyed) sendJson(res, 200, payload)
      }
      if (discovery) {
        const run = await coordinator.status(profileId, runId)
        return send({ ok: true, run }, run)
      }
      assertEnabled()
      await coordinator.result(profileId, runId, send, delivery.observe)
    } catch (error) {
      sendError(res, error, delivery, namedStatus)
    }
  }, `dsh-session-grove: GET ${path}`)

  const runStatusPath = observeRoute(ORGANIZE_RUN_STATUS_PATH, 'status', true)
  const runResultPath = observeRoute(ORGANIZE_RUN_RESULT_PATH, 'result', false)

  return { statusPath, estimatePath, planPath, applyPath, cancelPath, runStartPath, runStatusPath, runResultPath }
}
