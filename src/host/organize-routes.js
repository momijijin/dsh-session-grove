/**
 * Auto-organize HTTP surface (spec §3.15).
 *
 * Exact capability and lifecycle paths; the old paid /plan is retired.
 * No /organize/signal route: observation is read-only short polling.
 *
 * Ordering follows the existing host routes: fence first, then method, then the
 * config gate (403 `organize-disabled`, never 404, so the client can tell
 * "switched off" from "this host has no such route"), then content type (415),
 * the request size bound (413), JSON parsing (400) and finally the schema (422).
 * Errors expose stable classifications and the scoped command identity when
 * an accepted Apply has a known outcome.
 */

import { randomUUID } from 'node:crypto'
import { selectionError, TIME_BUCKETS } from '../core/organize-candidates.js'
import { hasControlChars } from '../shared/model.js'
import {
  MAX_BODY_BYTES,
  MAX_ORGANIZE_BODY_BYTES,
  DEFAULT_PROFILE_ID,
  ORGANIZE_APPLY_PATH,
  ORGANIZE_BASE_PATH,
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
import { emitOrganizeEvent, organizeErrorCode, organizeErrorReason } from './organize-run-diagnostics.js'
import { captureManagedStorageRead } from './managed-storage-fence.js'
import { createOrganizeService } from './organize-service.js'
import { createOrganizeProfileReader, hashOrganizeValue, organizeDocDigest } from './organize-profile.js'
import { backgroundProtocol as background, count, fields, organizeDraftLimit, validEdits } from './organize-preview-record.js'

const MODES = new Set(['quick', 'deep'])
const PRESETS = new Set(['', 'project-stage', 'work-item', 'topic', 'time', 'existing-only'])
const BUCKET_NAMES = new Set(TIME_BUCKETS)
const PROFILE_ID_MAX = 64
const ID_MAX = 128
const RUN_ID_MAX = 64
// Leave a leading BOM visible to JSON.parse, as with the standard body reader.
const strictUtf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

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
    const buckets = Object.create(null)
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
  const out = Object.create(null)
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
const runDraftRoute = `${ORGANIZE_BASE_PATH}/run/draft`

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
  const invalidSelection = selectionError(body)
  if (invalidSelection !== null) return { ok: false, ...invalidSelection }
  const runId = parseRunId(body.runId)
  if (!runId.ok) return runId
  if (!hasOnly(body, ['protocol', 'runId', 'profileId', 'mode', 'logic', 'updatedAtById', 'currentSessionId', 'modelSelection',
    'selectedIds', 'batchSize', 'concurrency', 'includeGrouped'])) {
    return rejection('body', 'unexpected background estimate field')
  }
  if (body.logic != null && !hasOnly(body.logic, ['preset', 'text', 'timeBuckets'])) return rejection('logic', 'unexpected logic field')
  const selection = body.modelSelection
  if (!isObject(selection) || !hasOnly(selection, ['provider', 'model', 'reasoningEffort']) ||
    !isShortString(selection.provider, ID_MAX) || !isShortString(selection.model, 256) ||
    (selection.reasoningEffort !== undefined && !isShortString(selection.reasoningEffort, ID_MAX))) {
    return rejection('modelSelection', 'modelSelection must name a provider, a model and an optional reasoning effort')
  }
  const modelSelection = {
    provider: selection.provider,
    model: selection.model,
    ...(selection.reasoningEffort === undefined ? {} : { reasoningEffort: selection.reasoningEffort }),
  }
  return accepted({
    protocol: background, profileId: profileId.value, mode: mode.value, logic: logic.value, hint: hint.value, modelSelection, runId: body.runId,
    selectedIds: body.selectedIds, batchSize: body.batchSize, concurrency: body.concurrency, includeGrouped: body.includeGrouped,
  })
}

const parseRunIdentity = (body) => {
  const profileId = parseProfileId(body)
  if (!profileId.ok) return profileId
  const runId = parseRunId(body.runId)
  if (!runId.ok) return runId
  return accepted({ profileId: profileId.value, runId: runId.value })
}

const parseStartBody = (body) => {
  if (!isObject(body) || !hasOnly(body, ['protocol', 'profileId', 'runId', 'ticket', 'confirmDeep', 'allowOverLimit'])) {
    return rejection('body', 'start only accepts identity, ticket and confirmation flags')
  }
  const identity = parseRunIdentity(body)
  if (!identity.ok) return identity
  if (!isShortString(body.ticket, ID_MAX)) return rejection('ticket', 'ticket must be a non-empty string')
  for (const key of ['confirmDeep', 'allowOverLimit']) {
    if (typeof body[key] !== 'boolean') return rejection(key, `${key} must be a boolean`)
  }
  return accepted({ ...identity.value, protocol: background, ticket: body.ticket, confirmDeep: body.confirmDeep, allowOverLimit: body.allowOverLimit })
}

const parseObserve = (url, discovery) => {
  const query = new URL(url ?? '/', 'http://localhost').searchParams
  const seen = new Set()
  for (const key of query.keys()) {
    if (seen.has(key) || !['profileId', 'runId', 'protocol'].includes(key)) return rejection('query', 'unexpected or duplicate query field')
    seen.add(key)
  }
  const value = Object.fromEntries(query)
  if (!discovery || seen.has('runId')) return parseRunIdentity(value)
  const profileId = parseProfileId(value)
  return profileId.ok ? accepted({ profileId: profileId.value }) : profileId
}

const parseMutation = (body) => {
  const identity = parseRunIdentity(body)
  if (!identity.ok) return identity
  if (!validRunId(body.hostEpoch)) return rejection('hostEpoch', 'hostEpoch must be an identifier')
  if (!validRunId(body.planId)) return rejection('planId', 'planId must be an identifier')
  return accepted(body)
}

const mutationFields = ['protocol', 'profileId', 'runId', 'hostEpoch', 'planId']
const parseApplyBody = (body) => {
  if (!fields(body, [...mutationFields, 'draftRevision', 'baseRevision', 'attemptId', 'applyRevision'])) {
    return rejection('body', 'unexpected or missing apply fields')
  }
  const identity = parseMutation(body)
  if (!identity.ok) return identity
  if (!validRunId(body.attemptId)) return rejection('attemptId', 'attemptId must be an identifier')
  for (const key of ['draftRevision', 'baseRevision', 'applyRevision']) {
    if (!count(body[key])) return rejection(key, `${key} must be a non-negative safe integer`)
  }
  return identity
}

const parseDraftBody = (body) => {
  if (body?.action === 'retryReady' && fields(body, [...mutationFields, 'action'])) return parseMutation(body)
  if (!fields(body, [...mutationFields, 'draftRevision', 'edits'])) return rejection('body', 'unexpected or missing draft fields')
  const identity = parseMutation(body)
  if (!identity.ok) return identity
  if (!count(body.draftRevision)) return rejection('draftRevision', 'draftRevision must be a non-negative safe integer')
  if (!validEdits(body.edits)) return rejection('edits', 'invalid organize draft')
  return identity
}

const parseCancelBody = (body) => {
  const stopFields = ['protocol', 'profileId', 'runId', 'hostEpoch', 'action']
  if (body?.action === 'cancel' && fields(body, stopFields)) {
    if (!validRunId(body.hostEpoch)) return rejection('hostEpoch', 'hostEpoch must be an identifier')
    const identity = parseRunIdentity(body)
    return identity.ok ? accepted(body) : identity
  }
  if (!fields(body, [...stopFields, 'planId', 'expectedState', 'draftRevision', 'applyRevision']) || body.action !== 'release') {
    return rejection('body', 'unexpected or missing stop fields')
  }
  const identity = parseMutation(body)
  if (!identity.ok) return identity
  if (!['ready', 'apply-unknown', 'preview-unsaved'].includes(body.expectedState)) {
    return rejection('expectedState', 'release must confirm an editable or read-only preview')
  }
  if (body.expectedState === 'preview-unsaved' ? body.draftRevision !== null : !count(body.draftRevision)) {
    return rejection('draftRevision', 'draftRevision must identify the preview')
  }
  if (!count(body.applyRevision)) return rejection('applyRevision', 'applyRevision must be a non-negative safe integer')
  return identity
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
  publishChange,
  log = () => {},
  flushLog = () => {},
} = {}) => {
  const enabled = () =>
    typeof organizeEnabled === 'function' ? organizeEnabled() === true : organizeEnabled === true
  const assertEnabled = () => {
    if (!enabled()) throw failure(403, 'organize-disabled')
  }
  const profiles = createOrganizeProfileReader(profileManager)
  const authorize = async (profileId) => {
    const authority = await profiles.authorize(profileId)
    if (profileId !== DEFAULT_PROFILE_ID && (await profileManager.peekFor(profileId)).kind !== 'ok') {
      throw failure(409, 'organize-unavailable', { reason: 'profile-unavailable' })
    }
    await authority.recheckRegistry()
    return authority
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
  const validateBaseline = async ({ profileId, docRevision, baselineDigest }) => {
    assertEnabled()
    const { doc, revision, verify } = await profiles.read(profileId)
    if (revision !== docRevision || (baselineDigest !== undefined && organizeDocDigest(doc) !== baselineDigest)) {
      throw failure(409, 'organize-stale', { docRevision: revision })
    }
    verify()
  }
  const service = createOrganizeService({ profileManager, getService, enabled, now, captureBaseline, profileReader: profiles,
    log: (event) => lifecycle.logWorker(event),
  })
  const lifecycle = createOrganizeRunHost({ storageDir, now, log, validateBaseline, captureBaseline,
    execute: service.executePlan, validateDraft: service.validateDraft, prepareApply: service.prepareApply,
    commitApply: async (run, built, authority, verifyBaseline) => {
      const { profileId, docRevision, baselineDigest } = run.record
      const store = profileManager.storeFor(profileId)
      if (typeof store.commitOrganize !== 'function') {
        return { kind: 'rejected', error: failure(503, 'organize-run-io') }
      }
      return store.commitOrganize({
        baseRevision: docRevision, baselineDigest, doc: built.doc, allowMissing: profileId === DEFAULT_PROFILE_ID,
        verifyAdmission: () => { verifyBaseline(); authority.verifyRegistry() },
        verifyRegistry: async () => {
          assertEnabled()
          await authority.recheckRegistry()
          return () => { assertEnabled(); authority.verifyRegistry() }
        },
      })
    },
    notify: (revision, profileId) => publishChange?.(revision, 'organize-apply', profileId),
  })
  effect?.(() => () => {
    const stopped = lifecycle.dispose()
    service.dispose()
    return Promise.resolve(stopped).then(
      async (value) => { await flushLog(); return value },
      async (error) => { await flushLog(); throw error },
    )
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
  const refresh = () => failure(409, 'organize-client-refresh-required')

  /** Only stable classifications make it out of this boundary. */
  const sendError = (res, error, delivered, namedStatus = false) => {
    const code = organizeErrorCode(error?.code) ?? 'io'
    const status = code !== 'io' && Number.isInteger(error?.status) ? error.status : 503
    const reason = organizeErrorReason(error?.reason)
    const admissionState = namedStatus && status === 404 && code === 'organize-run-not-found' &&
      ['accepting', 'unconsumed', 'closed'].includes(error?.admissionState) ? error.admissionState : undefined
    delivered?.details({ status, code }, reason)
    if (res.destroyed) return
    sendJson(res, status, {
      ok: false, code, message: code,
      ...(reason === undefined ? {} : { reason }),
      ...(error?.truncated === true ? { truncated: true } : {}),
      ...(Number.isSafeInteger(error?.docRevision) ? { docRevision: error.docRevision } : {}),
      ...(count(error?.draftRevision) ? { draftRevision: error.draftRevision } : {}),
      ...(['rejected', 'unknown'].includes(error?.applyOutcome) && validRunId(error.attemptId) && count(error.applyRevision) ? {
        applyOutcome: error.applyOutcome, attemptId: error.attemptId, applyRevision: error.applyRevision,
        ...(error.settling === true ? { settling: true } : {}),
      } : {}),
      ...(admissionState === undefined ? {} : { admissionState }),
    })
  }

  const respondForProfile = async (profileId, perform, send, reject, onVerified) => {
    try {
      const authority = await authorize(profileId)
      let response
      try {
        response = await perform(await lifecycle.get(), authority)
      } finally {
        // A profile write already admitted may finish on its original store.
        // Fence delivery of both outcomes in this turn, before diagnostics.
        const verify = await authority.recheckRegistry()
        verify()
        onVerified?.()
      }
      send(response)
    } catch (error) {
      reject(error)
    }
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
  const readJsonBody = async (req, res, maxBodyBytes, bindBytes) => {
    if (contentTypeOf(req) !== 'application/json') {
      sendJson(res, 415, {
        ok: false,
        code: 'unsupported-media-type',
        message: 'content-type must be application/json',
      })
      return { ok: false }
    }
    let read
    try {
      read = await readBoundedBody(req, maxBodyBytes, { raw: bindBytes })
      if (read.tooLarge === true) {
        sendJson(res, 413, { ok: false, code: 'payload-too-large', message: 'request body is too large' })
        return { ok: false }
      }
    } catch {
      sendJson(res, 400, {
        ok: false,
        code: 'bad-request',
        message: 'request body unreadable',
      })
      return { ok: false }
    }
    try {
      const text = bindBytes ? strictUtf8.decode(read.bytes) : read.text
      return { ok: true, value: JSON.parse(text), bytes: read.bytes }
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
      const startedAt = Date.now()
      const initialEnabled = enabled()
      let query, invalidUrl
      try {
        query = new URL(req.url ?? '/', 'http://localhost').searchParams
      } catch (error) {
        invalidUrl = { error }
      }
      const candidates = query?.has('candidates')
      const catalog = query?.get('catalog') === '1'
      const hasIncludeGrouped = query?.has('includeGrouped') === true
      const ordinary = !candidates && !catalog && !hasIncludeGrouped
      const record = (details) => {
        emitOrganizeEvent(log, {
          ...details, event: 'capability', phase: 'capability', operation: 'status',
          requestId: randomUUID(), initialEnabled, elapsedMs: Math.max(0, Date.now() - startedAt),
        })
      }
      if (!initialEnabled) {
        sendDisabled(res)
        if (ordinary) record({ status: 403, code: 'organize-disabled' })
        return
      }
      let details
      try {
        if (invalidUrl) throw invalidUrl.error
        if (candidates) {
          const includeGroupedValues = query.getAll('includeGrouped')
          if (query.get('candidates') !== '1' || query.has('catalog') || query.getAll('candidates').length !== 1 ||
              query.getAll('profileId').length !== 1 || includeGroupedValues.length > 1 ||
              (includeGroupedValues.length === 1 && includeGroupedValues[0] !== '1')) {
            return sendInvalid(res, rejection('query', 'candidate status requires one profile, optional includeGrouped=1, and cannot request a catalog'))
          }
          const parsed = parseProfileId({ profileId: query.get('profileId') })
          if (!parsed.ok) return sendInvalid(res, parsed)
          const includeGrouped = includeGroupedValues.length === 1
          return await service.candidates(parsed.value, (payload) => sendJson(res, 200, payload), { includeGrouped })
        }
        if (hasIncludeGrouped) {
          return sendInvalid(res, rejection('query', 'includeGrouped is only allowed with candidates=1'))
        }
        if (catalog) {
          const parsed = parseCurrentSessionId(query.get('currentSessionId'))
          if (!parsed.ok) return sendInvalid(res, parsed)
          return sendJson(res, 200, await service.models(parsed.value))
        }
        await service.status((payload) => {
          sendJson(res, 200, payload)
          details = { status: 200, enabled: payload.enabled, available: payload.available, reason: payload.reason }
        })
      } catch (error) {
        sendError(res, error, ordinary ? {
          details: (outcome, reason) => { details = { ...outcome, reason } },
        } : undefined)
      } finally {
        if (ordinary) record(details)
      }
    },
    `dsh-session-grove: GET ${ORGANIZE_STATUS_PATH}`,
  )

  const postRoute = (path, parse, run, { gated = true, operation, maxBodyBytes = MAX_ORGANIZE_BODY_BYTES, bindBytes = false } = {}) => register(
    path,
    async (req, res) => {
      if (!guard(req, res, 'POST')) return
      if (gated && !enabled()) return sendDisabled(res)
      const delivery = operation ? watchDelivery(res, operation) : null
      const read = await readJsonBody(req, res, maxBodyBytes, bindBytes)
      if (!read.ok) {
        delivery?.details({ status: res.statusCode })
        return
      }
      if (isObject(read.value) && read.value.protocol !== background) return sendError(res, refresh(), delivery)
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
      const reject = (error) => sendError(res, error, delivery)
      try {
        await run(bindBytes ? { ...parsed.value, requestDigest: hashOrganizeValue(read.bytes) } : parsed.value, send, reject)
      } catch (error) {
        reject(error)
      }
    },
    `dsh-session-grove: POST ${path}`,
  )

  const estimatePath = postRoute(ORGANIZE_ESTIMATE_PATH, parseEstimateBody, ({ runId, ...request }, send, reject) => {
    const verify = captureBaseline(request.profileId)
    return respondForProfile(request.profileId, async (coordinator) => ({
      coordinator, ...await service.estimateWithBaseline(request),
    }), ({ coordinator, response, docRevision, baselineDigest }) => {
      verify()
      const admission = coordinator.issue({ runId, profileId: request.profileId, docRevision, baselineDigest,
        protocol: background, request, estimate: response.estimate })
      send(200, { ...response, protocol: background, admission })
    }, reject)
  }, { maxBodyBytes: MAX_BODY_BYTES })

  const planPath = register(ORGANIZE_PLAN_PATH, (req, res) => {
    if (!guard(req, res, 'POST')) return
    if (!enabled()) return sendDisabled(res)
    req.resume?.() // Retire every body shape, without parsing or dispatching it.
    sendError(res, failure(409, 'organize-client-refresh-required'))
  }, `dsh-session-grove: POST ${ORGANIZE_PLAN_PATH}`)

  const coordinatorPost = (perform) => (value, send, reject) =>
    respondForProfile(value.profileId, (coordinator, authority) => perform(coordinator, value, authority),
      (response) => send(...response), reject)
  const applyPath = postRoute(ORGANIZE_APPLY_PATH, parseApplyBody, coordinatorPost(async (coordinator, value, authority) =>
    [200, await coordinator.apply(value, authority)]), { operation: 'apply', bindBytes: true })
  const runDraftPath = postRoute(runDraftRoute, parseDraftBody, coordinatorPost(async (coordinator, value, authority) =>
    [200, await coordinator.draft(value, authority)]), { operation: 'draft', maxBodyBytes: organizeDraftLimit })

  const cancelPath = postRoute(ORGANIZE_CANCEL_PATH, parseCancelBody, coordinatorPost(async (coordinator, value, authority) =>
    [200, { ok: true, protocol: background, run: await coordinator.cancel(value, authority) }]), { gated: false, operation: 'cancel' })

  const runStartPath = postRoute(ORGANIZE_RUN_START_PATH, parseStartBody, coordinatorPost(async (coordinator, value, authority) => {
    assertEnabled()
    return [202, { ok: true, protocol: background, run: await coordinator.start(value, authority) }]
  }), { operation: 'start', bindBytes: true })

  const observeRoute = (path, operation, discovery) => register(path, async (req, res) => {
    if (!guard(req, res, 'GET')) return
    if (!discovery && !enabled()) return sendDisabled(res)
    const delivery = watchDelivery(res, operation)
    let namedStatus = false
    try {
      if (new URL(req.url ?? '/', 'http://localhost').searchParams.get('protocol') !== background) throw refresh()
      const parsed = parseObserve(req.url, discovery)
      if (!parsed.ok) {
        delivery.details({ status: 422, code: 'organize-invalid' })
        return sendInvalid(res, parsed)
      }
      const { profileId, runId } = parsed.value
      namedStatus = discovery && runId !== undefined
      const send = (payload, snapshot) => {
        delivery.observe(snapshot)
        delivery.details({ status: 200 })
        if (!res.destroyed) sendJson(res, 200, payload)
      }
      const reject = (error) => sendError(res, error, delivery, namedStatus)
      if (discovery) {
        return await respondForProfile(profileId, (coordinator, authority) => coordinator.status(profileId, runId, authority),
          (run) => send({ ok: true, protocol: background, run }, run), reject)
      }
      let observed
      return await respondForProfile(profileId, (coordinator, authority) => {
        assertEnabled()
        return coordinator.result(profileId, runId, (snapshot) => { observed = snapshot }, authority)
      }, (result) => {
        assertEnabled()
        send(result, observed)
      }, reject, () => delivery.observe(observed))
    } catch (error) {
      sendError(res, error, delivery, namedStatus)
    }
  }, `dsh-session-grove: GET ${path}`)

  const runStatusPath = observeRoute(ORGANIZE_RUN_STATUS_PATH, 'status', true)
  const runResultPath = observeRoute(ORGANIZE_RUN_RESULT_PATH, 'result', false)

  return { statusPath, estimatePath, planPath, applyPath, cancelPath, runStartPath, runStatusPath, runResultPath, runDraftPath }
}
