/**
 * Auto-organize service (spec §3.2/§3.3/§3.4/§3.9/§3.10/§3.13/§3.15/§3.16).
 *
 * Owns the host half of the feature and nothing else:
 * - status with a 30 second enumeration cache keyed by profileId + revision;
 * - estimate over the same enumeration (no model calls);
 * - phased execution that returns a scrubbed preview and private comparison
 *   record for the durable coordinator;
 * - prepareApply reconciles the saved draft against current native metadata
 *   and returns a validated candidate document for the coordinator's CAS;
 * - the legacy internal plan wrapper retains its same-run shallow authority
 *   and deep summary cache for direct callers.
 *
 * All failures are `Error` objects carrying `status`/`code`/`reason` so the
 * route layer only has to serialize them.
 */

import { createHmac, randomUUID } from 'node:crypto'
import { buildApplyPlan } from '../core/organize-apply.js'
import { selectionError, TIME_BUCKETS } from '../core/organize-candidates.js'
import { sumEstimate } from '../core/organize-estimate.js'
import {
  CONFIRM_TOKEN_LIMIT,
  deadlineForOutput,
  OUTPUT_TOKENS_PER_SECOND,
  QUICK_BATCH_CONCURRENCY,
  QUICK_MAX_CANDIDATES,
} from '../core/organize-limits.js'
import { confidenceFlags, normalizeOrganizeOutput } from '../core/organize-plan.js'
import { reconcile } from '../core/organize-reconcile.js'
import { effectiveArchived, findArchiveViolation } from '../shared/archive.js'
import { emptyDoc, hasControlChars, validateDoc } from '../shared/model.js'
import {
  ORGANIZE_DEEP_CONCURRENCY,
  ORGANIZE_PLAN_TTL_MS,
  ORGANIZE_QUICK_DEADLINE_MS,
  ORGANIZE_STATUS_CACHE_MS,
  ORGANIZE_SUMMARY_DEADLINE_MS,
} from './constants.js'
import { createOrganizeEnumerator } from './organize-enumerator.js'
import { SUMMARY_CHAR_LIMIT, createOrganizeLlm, mergeClusterOutputs } from './organize-llm.js'
import { modelInCatalog, preferredOrganizeModel, readOrganizeModelCatalog } from './organize-models.js'
import { organizeDocDigest } from './organize-profile.js'
import { assertDraft, assertPreviewCapacity, backgroundProtocol, buildDurablePreview, comparisonHashes, draftItems } from './organize-preview-record.js'
import { diagnosticField, logOrganizePreflight } from './organize-run-diagnostics.js'

/** Zeroed estimate/time shape (empty candidate set, no model call). */
const ZERO_ESTIMATE = Object.freeze({ calls: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0, timeMs: 0 })

/** Retained run-summary caches (`runId` -> summaries) before the oldest is evicted. */
const MAX_RUN_CACHES = 5

const TIME_BUCKET_NAMES = new Set(TIME_BUCKETS)

// A plan keeps only a nonce for allocation. Equivalent normalized, legalized
// targets get the same opaque ID regardless of refs, membership or retry order.
// Probe a bounded sequence against IDs occupied by the base and this candidate.
const allocateApplyGroupId = (nonce, { name, parentId }, occupied) => {
  for (let attempt = 0; attempt < 32; attempt += 1) {
    const hash = createHmac('sha256', nonce).update(JSON.stringify([name, parentId, attempt])).digest('hex')
    const id = `g-${hash.slice(0, 12)}`
    if (!occupied.has(id)) return id
  }
  throw new Error('organize group ID allocation exhausted')
}

const coded = (status, code, extra = {}) =>
  Object.assign(new Error(extra.message ?? code), { status, code }, extra)

const fail = (status, code, extra) => coded(status, code, extra)

const unavailable = (reason) =>
  fail(409, 'organize-unavailable', { reason, message: `organize is unavailable: ${reason}` })

const stale = (docRevision) =>
  fail(409, 'organize-stale', {
    message: 'the plan no longer matches the active document revision',
    ...(Number.isInteger(docRevision) ? { docRevision } : {}),
  })

const invalid = (reason, message, docRevision) =>
  fail(422, 'organize-invalid', {
    reason,
    message,
    ...(Number.isInteger(docRevision) ? { docRevision } : {}),
  })

const tooLarge = (message) => fail(409, 'organize-too-large', { message })
const disabled = () => fail(403, 'organize-disabled')

const assertSelection = (body) => {
  const error = selectionError(body)
  if (error !== null) throw invalid(error.reason, error.message)
}

const promptOptions = ({ logic, batchSize, selectedIds }) => ({
  logic, batchSize, scopeTimeBuckets: selectedIds !== undefined || batchSize !== undefined,
})

const modelField = (value, limit) =>
  typeof value === 'string' && value.length > 0 && value.length <= limit && !hasControlChars(value)

const assertModelSelection = (selection) => {
  if (!selection || typeof selection !== 'object' || Array.isArray(selection)
    || !modelField(selection.provider, 128) || !modelField(selection.model, 256)
    || (selection.reasoningEffort !== undefined && !modelField(selection.reasoningEffort, 128))) {
    throw invalid('modelSelection', 'background organize requires a provider, model and optional reasoning effort')
  }
}

const checkCallerSignal = (signal, onAbort) => {
  try {
    signal?.throwIfAborted()
  } catch (error) {
    onAbort?.()
    throw error
  }
}

const mapQuickBatches = async (items, { signal, assertCurrent, concurrency = QUICK_BATCH_CONCURRENCY }, mapper) => {
  const siblings = new AbortController()
  const shared = signal ? AbortSignal.any([signal, siblings.signal]) : siblings.signal
  const stop = (error) => siblings.abort(error) // first failure owns the reason
  const check = async (onAbort) => {
    checkCallerSignal(shared, onAbort)
    const verify = (assertLive) => {
      try {
        checkCallerSignal(shared, onAbort)
        if (typeof assertLive === 'function') assertLive()
      } catch (error) {
        stop(error)
        throw error
      }
    }
    const assertLive = await assertCurrent(onAbort).catch((error) => { stop(error); throw error })
    verify(assertLive)
    return () => verify(assertLive)
  }
  const results = new Array(items.length)
  let cursor = 0
  const worker = async () => {
    try {
      while (!shared.aborted && cursor < items.length) {
        const index = cursor++
        results[index] = await mapper(items[index], {
          signal: shared, assertCurrent: check, onFailure: stop, workIndex: index + 1, workTotal: items.length,
        })
      }
    } catch (error) {
      stop(error)
    }
  }
  // Workers catch their own failures, so this is a join, not fail-fast.
  // An adapter ignoring abort still occupies the slot until its stream settles.
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker))
  signal?.throwIfAborted()
  siblings.signal.throwIfAborted()
  return results
}

const llmFailed = (reason, message) => fail(502, 'organize-llm-failed', { reason, message })

const countsFor = (snapshot, withRunning) => {
  const counts = {
    eligibleTotal: snapshot.counts?.eligibleTotal ?? 0,
    candidates: snapshot.counts?.candidates ?? 0,
    empty: snapshot.counts?.empty ?? 0,
    unverified: snapshot.counts?.unverified ?? 0,
    groups: snapshot.counts?.groups ?? 0,
  }
  if (withRunning) counts.running = snapshot.counts?.running ?? 0
  return counts
}

const trackExecution = (onProgress) => {
  let usage = null
  let reported = 0
  let complete = 0
  const enter = (stage, total = null) => {
    const progress = { total, processed: 0, succeeded: 0, skipped: 0, retrying: 0 }
    let inFlight = 0
    const update = () => onProgress({
      stage,
      progress: inFlight > 0 ? { ...progress, inFlight } : { ...progress },
    })
    update()
    return {
      onTotal(value) {
        if (value === progress.total) return
        progress.total = value
        update()
      },
      onActive(delta) {
        const next = Math.max(0, inFlight + delta)
        if (next === inFlight) return
        inFlight = next
        update()
      },
      onRetry(delta) {
        progress.retrying += delta
        update()
      },
      onItem(ok) {
        progress.processed += 1
        progress[ok ? 'succeeded' : 'skipped'] += 1
        update()
      },
      onAttempt(report) {
        const { inputTokens, outputTokens, totalTokens } = report
        const known = [inputTokens, outputTokens, totalTokens].filter((value) => value !== null).length
        if (known > 0) reported += 1
        if (known === 3) complete += 1
        const calls = (usage?.calls ?? 0) + 1
        const sum = (field) => report[field] === null ? usage?.[field] ?? null : (usage?.[field] ?? 0) + report[field]
        usage = {
          calls,
          inputTokens: sum('inputTokens'),
          outputTokens: sum('outputTokens'),
          totalTokens: sum('totalTokens'),
          completeness: complete === calls ? 'reported' : reported > 0 ? 'partial' : 'unreported',
        }
        onProgress({ stage, usage: { ...usage } })
      },
    }
  }
  return { enter, getUsage: () => usage }
}

/** No summary output exists at estimate time; replace this before clustering. */
const estimatedSummaryText = 'a'.repeat(SUMMARY_CHAR_LIMIT)

const requestTokens = ({ inputTokens, maxTokens }) => inputTokens + maxTokens

const estimateRequests = (requests, concurrency) => {
  let inputTokens = 0
  let outputTokens = 0
  let timeMs = 0
  for (let index = 0; index < requests.length; index += concurrency) {
    let waveOutput = 0
    for (const request of requests.slice(index, index + concurrency)) {
      inputTokens += request.inputTokens
      outputTokens += request.maxTokens
      waveOutput = Math.max(waveOutput, request.maxTokens)
    }
    timeMs += 2000 + Math.ceil(waveOutput * 1000 / OUTPUT_TOKENS_PER_SECOND)
  }
  return { calls: requests.length, inputTokens, outputTokens, totalTokens: inputTokens + outputTokens, timeMs }
}

// This is dispatch exposure (metered input + reserved output), not actual
// charges. Include still-planned requests and charge extra attempts before
// sending, and replace hypothetical cluster requests with actual summaries.
const confirmationFor = (totalTokens, allowOverLimit) => {
  let exposure = totalTokens
  const check = (next) => {
    if (next > CONFIRM_TOKEN_LIMIT && allowOverLimit !== true) {
      throw tooLarge(`the run is estimated at more than ${String(CONFIRM_TOKEN_LIMIT)} tokens`)
    }
    exposure = next
  }
  check(exposure)
  return {
    reprice: (previous, actual) => check(exposure - previous + actual),
    reserve(request) {
      let included = requestTokens(request)
      return (fit) => {
        check(exposure - included + requestTokens(fit))
        included = 0 // subsequent transient/format attempts are additional
      }
    },
  }
}

/**
 * Guard the candidate document before it leaves the host.
 *
 * Candidate preparation is read-only. Validate the candidate before the
 * coordinator uses the store's CAS, including the frozen-subtree invariant.
 *
 * @param {{before: object, next: object, docRevision?: number}} input
 * @returns {object} the validated `next` document
 */
export const assertCandidateDoc = ({ before, next, docRevision } = {}) => {
  const verdict = validateDoc(next)
  if (!verdict.ok) {
    throw invalid('doc', `the generated document failed validation: ${verdict.errors.join('; ')}`, docRevision)
  }
  const violation = findArchiveViolation(before, next)
  if (violation !== null) {
    throw invalid(
      'archive',
      `the generated document would touch a frozen group: ${violation.code}:${violation.groupId ?? ''}`,
      docRevision,
    )
  }
  return next
}

/**
 * Build the organize service.
 *
 * @param {{
 *   profileManager: object,
 *   getService: (name: string) => any,
 *   enabled?: () => boolean,
 *   now?: () => number,
 * }} options
 */
export const createOrganizeService = ({
  profileManager,
  getService,
  enabled = () => false,
  now = () => Date.now(),
  log = () => {},
  captureBaseline = () => () => {},
  profileReader,
} = {}) => {
  const enumerator = createOrganizeEnumerator({ profileManager, getService, readProfile: profileReader?.read })
  const llm = createOrganizeLlm({ getService, log })
  /** @type {{profileId: string, revision: number, at: number, payload: object, verify: Function}|null} */
  let statusCache = null
  /** @type {Map<string, object>} at most one applicable plan (spec §3.10) */
  const plans = new Map()
  // Draft identity is private to this service and never serialized. In
  // particular, an ID returned by executePlan is not an apply capability.
  let drafts = new WeakMap()
  /** @type {Map<string, {at: number, value: object}>} legacy deep summaries */
  const runSummaries = new Map()

  const activeProfileId = async () => profileReader ? (await profileReader.authorize()).profileId : profileManager.activeId()

  /** Current document view; `null` means the profile document is unreadable. */
  const loadDoc = async (profileId) => {
    if (profileReader) return profileReader.read(profileId)
    const peek = await profileManager.peekFor(profileId)
    if (peek.kind === 'ok') return { doc: peek.doc, revision: peek.revision }
    if (peek.kind === 'missing') return { doc: emptyDoc(), revision: 0 }
    return null
  }

  const assertTimeBuckets = (logic, candidates) => {
    const buckets = logic?.timeBuckets
    if (buckets === undefined) return
    if (logic.preset !== 'time') {
      throw invalid('timeBuckets', 'logic.timeBuckets is only allowed when logic.preset is "time"')
    }
    const ids = new Set(candidates.map((candidate) => candidate.id))
    for (const [sessionId, bucket] of Object.entries(buckets)) {
      if (!ids.has(sessionId) || !TIME_BUCKET_NAMES.has(bucket)) {
        throw invalid('timeBuckets', 'logic.timeBuckets must only cover candidates with a fixed bucket name')
      }
    }
  }

  const selectCandidates = (snapshot, { selectedIds, logic }, reportCounts) => {
    // Counts exist only after classification succeeds. Check explicit IDs
    // before the aggregate projection verdict, which can also be unavailable.
    if (selectedIds !== undefined && snapshot.counts !== null) {
      const selected = new Set(selectedIds)
      snapshot.candidates = snapshot.candidates.filter(({ id }) => selected.has(id))
      if (snapshot.candidates.length !== selected.size) throw stale(snapshot.docRevision)
      snapshot.counts.candidates = snapshot.candidates.length
    }
    if (snapshot.counts !== null) reportCounts?.(snapshot.counts)
    if (!snapshot.available) throw unavailable(snapshot.reason)
    assertTimeBuckets(logic, snapshot.candidates)
  }

  /** Price the assembled request plan; no provider stream is opened. */
  const estimateFor = ({ doc, candidates, model }, body, modelInfo) => {
    const options = promptOptions(body)
    const reasoningEffort = model?.reasoningEffort
    const quickConcurrency = body.concurrency ?? QUICK_BATCH_CONCURRENCY
    const deepConcurrency = body.concurrency ?? ORGANIZE_DEEP_CONCURRENCY
    if (body.mode === 'quick') {
      if (candidates.length > QUICK_MAX_CANDIDATES) {
        throw tooLarge(`fast mode handles at most ${String(QUICK_MAX_CANDIDATES)} candidates; use deep mode`)
      }
      const requests = llm.planQuick({ doc, candidates, modelInfo, reasoningEffort, ...options })
      return { estimate: estimateRequests(requests, quickConcurrency), requests }
    }
    const requests = llm.planSummaries({ candidates, modelInfo, reasoningEffort })
    const summary = estimateRequests(requests, deepConcurrency)
    const entries = candidates.map(({ id, title, cwd, updatedAt, groupId }) => ({
      id,
      title,
      cwd,
      updatedAt,
      ...(typeof groupId === 'string' && groupId !== '' ? { groupId } : {}),
      summary: estimatedSummaryText,
    }))
    const cluster = estimateRequests(llm.planCluster({ doc, entries, modelInfo, reasoningEffort, ...options }), deepConcurrency)
    return { estimate: sumEstimate([summary, cluster]), requests, cluster }
  }

  const legacyUsage = (estimate, usage, startedAt) => {
    // The legacy wire can label a complete measurement or an estimate, but
    // cannot represent partial measurement coverage without misleading readers.
    if (usage?.completeness !== 'reported') return { ...estimate, source: 'estimated' }
    const { calls, inputTokens, outputTokens, totalTokens } = usage
    return {
      calls, inputTokens, outputTokens, totalTokens,
      timeMs: Math.max(0, now() - startedAt), source: 'actual',
    }
  }

  const buildItems = (snapshot, normalized) => {
    const assignments = new Map(normalized.assignments.map((entry) => [entry.sessionId, entry]))
    const unassigned = new Map(normalized.unassigned.map((entry) => [entry.sessionId, entry.reason]))
    return snapshot.candidates.map((candidate) => {
      const assignment = assignments.get(candidate.id)
      const confidence = assignment?.confidence ?? 'low'
      const sourceGroupId = typeof candidate.groupId === 'string' && candidate.groupId !== '' ? candidate.groupId : null
      const target = assignment?.target ?? null
      const unchanged = sourceGroupId !== null && target?.kind === 'existing' && target.id === sourceGroupId
      const flags = unchanged
        ? { selected: false, pending: false }
        : (assignment === undefined ? { selected: false, pending: true } : confidenceFlags(confidence))
      return {
        sessionId: candidate.id,
        title: candidate.title,
        updatedAt: candidate.updatedAt,
        current: candidate.current === true,
        running: candidate.running === true,
        confidence,
        selected: flags.selected,
        pending: flags.pending,
        target,
        ...(sourceGroupId === null ? {} : { sourceGroupId }),
        reason: assignment?.reason ?? unassigned.get(candidate.id) ?? '',
        warnings: [],
      }
    })
  }

  const rememberSummaryRun = (runId, value) => {
    if (typeof runId !== 'string' || runId === '') return
    runSummaries.delete(runId)
    runSummaries.set(runId, { at: now(), value })
    while (runSummaries.size > MAX_RUN_CACHES) {
      const oldest = runSummaries.keys().next().value
      runSummaries.delete(oldest)
    }
  }

  const recallSummaryRun = (runId) => {
    if (typeof runId !== 'string' || runId === '') return null
    const hit = runSummaries.get(runId)
    if (hit === undefined) return null
    if (now() - hit.at > ORGANIZE_PLAN_TTL_MS) {
      runSummaries.delete(runId)
      return null
    }
    return hit.value
  }

  /* ------------------------------------------------------------- models */

  const catalogOf = async () => {
    try {
      return await readOrganizeModelCatalog(getService)
    } catch {
      return null
    }
  }

  const models = async (currentSessionId) => {
    const catalog = await catalogOf()
    if (catalog === null) throw unavailable('no-model-catalog')
    return { ok: true, catalog, selection: preferredOrganizeModel(getService, catalog, currentSessionId) }
  }

  const probeForSelection = async (selection, signal, runId) => {
    if (selection === undefined) return undefined // old clients use the existing default-model contract
    let source = 'preflight-llm-service'
    let modelConfig
    try {
      const runtime = getService('llm')
      if (typeof runtime?.prepareCall !== 'function') throw unavailable('no-llm')
      source = 'preflight-catalog'
      const catalog = await catalogOf()
      checkCallerSignal(signal, () => { source = 'abort-signal' })
      if (catalog === null) throw unavailable('no-model-catalog')
      source = 'preflight-selection'
      const model = modelInCatalog(catalog, selection)
      if (!model) throw unavailable('model-unavailable')
      if (selection.reasoningEffort !== undefined && !model.reasoning?.efforts.some((row) => row.id === selection.reasoningEffort)) {
        if (runId) modelConfig = { provider: diagnosticField(selection, 'provider'), model: model.id }
        throw unavailable('invalid-effort')
      }
      modelConfig = { ...selection, explicit: true }
      source = 'preflight-capability'
      return await enumerator.probe({ model: modelConfig })
    } catch (error) {
      logOrganizePreflight(log, runId, source, { modelConfig, exception: error }, error)
      throw error
    }
  }

  /* ------------------------------------------------------------- status */

  const probeStatus = async () => {
    const capability = await enumerator.probe()
    if (capability.reason === 'no-model' && (await catalogOf())?.groups.length > 0) {
      return enumerator.probe({ model: null })
    }
    return capability
  }

  const status = async (publish = (payload) => payload) => {
    // Capture the registry before sampling the active ID, then its document
    // before the first read. ABA is not detected by checking the ID twice.
    const verifyRegistry = captureBaseline()
    let profileId
    let current
    try {
      profileId = await activeProfileId()
      current = await loadDoc(profileId)
    } catch (error) {
      if (error?.reason !== 'profile-unavailable') throw error
      current = null
    }
    const verifyDocument = captureBaseline(profileId)
    const verify = () => { verifyRegistry(); verifyDocument(); current?.verify?.() }
    verify()
    if (current === null) {
      return publish({ ok: true, enabled: enabled() === true, available: false, reason: 'profile-unavailable', model: null, counts: null })
    }
    const baselineDigest = profileReader ? organizeDocDigest(current.doc) : undefined
    const cache = statusCache
    if (
      cache !== null &&
      cache.profileId === profileId &&
      cache.revision === current.revision &&
      cache.baselineDigest === baselineDigest &&
      now() - cache.at < ORGANIZE_STATUS_CACHE_MS
    ) {
      let reusable = false
      try { cache.verify(); reusable = true } catch { /* old generation; rebuild */ }
      if (reusable) return publish(cache.payload)
    }
    const capability = await probeStatus()
    verify()
    let payload
    if (!capability.available) {
      // The model pair is still reported when only a non-LLM service is
      // missing: the client needs it for the first-use explanation.
      payload = {
        ok: true,
        enabled: enabled() === true,
        available: false,
        reason: capability.reason,
        model: capability.model,
        counts: null,
      }
    } else {
      const snapshot = await enumerator.enumerate({ profileId, probe: capability })
      if (snapshot.profileId !== profileId || snapshot.docRevision !== current.revision) throw stale(snapshot.docRevision)
      payload = snapshot.available
        ? {
            ok: true,
            enabled: enabled() === true,
            available: true,
            reason: null,
            model: capability.model,
            counts: countsFor(snapshot, true),
          }
        : {
            ok: true,
            enabled: enabled() === true,
            available: false,
            reason: snapshot.reason,
            model: capability.model,
            counts: null,
          }
    }
    verify()
    statusCache = { profileId, revision: current.revision, baselineDigest, at: now(), payload, verify }
    return publish(payload)
  }

  const candidates = async (requestedProfileId, publish = (payload) => payload, { includeGrouped = false } = {}) => {
    const verifyRegistry = captureBaseline()
    const profileId = await activeProfileId()
    const verifyDocument = captureBaseline(profileId)
    const current = await loadDoc(profileId)
    verifyRegistry()
    verifyDocument()
    if (current === null) throw unavailable('profile-unavailable')
    if (requestedProfileId !== profileId) throw stale(current.revision)
    const probe = await probeStatus()
    const withGrouped = includeGrouped === true
    const snapshot = await enumerator.enumerate({
      profileId, probe, deduplicate: true, includeExcerpts: false, includeGrouped: withGrouped,
    })
    verifyRegistry()
    verifyDocument()
    if (snapshot.docRevision !== null && snapshot.docRevision !== current.revision) throw stale(snapshot.docRevision)
    if (!snapshot.available) throw unavailable(snapshot.reason)
    if (withGrouped) {
      const groups = snapshot.doc.groups
        .filter((group) => !effectiveArchived(snapshot.doc, group.id))
        .map(({ id, name, parentId }) => ({ id, name, parentId: parentId ?? null }))
      return publish({
        ok: true,
        profileId,
        candidates: snapshot.candidates.map(({ id, title, cwd, groupId }) => ({
          id, title, cwd, groupId: groupId ?? null,
        })),
        groups,
      })
    }
    return publish({
      ok: true, profileId,
      candidates: snapshot.candidates.map(({ id, title, cwd }) => ({ id, title, cwd })),
    })
  }

  /* ----------------------------------------------------------- estimate */

  const priceEstimate = async (body) => {
    assertSelection(body)
    const profileId = await activeProfileId()
    const current = await loadDoc(profileId)
    if (current === null) throw unavailable('profile-unavailable')
    if (body.profileId !== profileId) throw stale(current.revision)
    const probe = await probeForSelection(body.modelSelection)
    const snapshot = await enumerator.enumerate({
      mode: body.mode, hint: body.hint, probe, deduplicate: body.selectedIds !== undefined,
      includeGrouped: body.includeGrouped === true,
    })
    if (snapshot.profileId !== profileId || (snapshot.docRevision !== null && snapshot.docRevision !== current.revision)) {
      throw stale(snapshot.docRevision)
    }
    selectCandidates(snapshot, body)
    const counts = countsFor(snapshot, false)
    const v2 = body.protocol === backgroundProtocol
    if (v2) assertPreviewCapacity(snapshot)
    const envelope = (estimate) => ({
      response: { ok: true, estimate, counts }, docRevision: current.revision,
      ...(v2 ? { baselineDigest: organizeDocDigest(snapshot.doc) } : {}),
    })
    if (snapshot.candidates.length === 0) return envelope({ ...ZERO_ESTIMATE })
    const modelInfo = await llm.preflight(snapshot.model)
    const { estimate: price } = estimateFor(snapshot, body, modelInfo)
    return envelope(price)
  }
  const estimate = async (body) => (await priceEstimate(body)).response

  /* --------------------------------------------------------------- plan */

  const execute = async (body, { signal, onProgress = () => {}, assertCurrent } = {}, legacy = false) => {
    assertSelection(body)
    const { profileId, runId } = body
    const observe = (source, error, modelConfig) =>
      logOrganizePreflight(log, runId, source, { modelConfig, exception: error }, error)
    const atBudget = (source, work, model) => {
      try {
        return work()
      } catch (error) {
        observe(source, error, model)
        throw error
      }
    }
    let docRevision = body.docRevision
    const check = async (onAbort) => {
      checkCallerSignal(signal, onAbort)
      if (enabled() !== true) throw disabled()
      let verify
      if (assertCurrent) {
        verify = await assertCurrent(onAbort)
      } else {
        // Only the legacy route lacks a coordinator-supplied baseline check.
        const active = await activeProfileId()
        const current = await loadDoc(active)
        if (current === null) throw unavailable('profile-unavailable')
        if (profileId !== active || (docRevision !== undefined && docRevision !== current.revision)) {
          throw stale(current.revision)
        }
        docRevision = current.revision
      }
      const assertLive = () => {
        checkCallerSignal(signal, onAbort)
        if (enabled() !== true) throw disabled()
        if (typeof verify === 'function') verify()
      }
      assertLive()
      return assertLive
    }
    const { enter, getUsage } = trackExecution(onProgress)
    enter('preflight')
    let preflightSource = 'preflight-host-check'
    try {
      await check(() => { preflightSource = 'abort-signal' })
    } catch (error) {
      observe(preflightSource, error)
      throw error
    }
    if (!legacy) {
      try {
        assertModelSelection(body.modelSelection)
      } catch (error) {
        observe('preflight-selection', error)
        throw error
      }
    }
    let probe = await probeForSelection(body.modelSelection, signal, runId)
    if (probe === undefined) {
      try {
        probe = await enumerator.probe()
      } catch (error) {
        observe('preflight-capability', error)
        throw error
      }
    }
    if (!probe.available) {
      const error = unavailable(probe.reason)
      observe(probe.reason === 'no-llm' ? 'preflight-llm-service' : 'preflight-capability', error, probe.model)
      throw error
    }
    let modelInfo = probe.model?.explicit === true ? await llm.preflight(probe.model, signal, runId) : null
    await check()
    enter('scan')
    const deduplicate = body.selectedIds !== undefined
    const includeGrouped = body.includeGrouped === true
    const snapshot = await enumerator.enumerate({ mode: body.mode, hint: body.hint, probe, signal, deduplicate, includeGrouped })
    await check()
    if (profileId !== snapshot.profileId || (snapshot.docRevision !== null && docRevision !== snapshot.docRevision)) {
      throw stale(snapshot.docRevision)
    }
    selectCandidates(snapshot, body, (counts) => onProgress({ stage: 'scan', progress: { counts } }))
    if (body.protocol === backgroundProtocol) {
      assertPreviewCapacity(snapshot)
      if (organizeDocDigest(snapshot.doc) !== body.baselineDigest) throw stale(snapshot.docRevision)
    }
    const capturedAt = now()
    const base = {
      ok: true,
      planId: null,
      snapshot: { profileId, docRevision, capturedAt },
      items: [],
      groups: [],
      estimate: { ...ZERO_ESTIMATE },
      usage: null,
      warnings: [],
    }
    if (snapshot.candidates.length === 0) return base
    if (modelInfo === null) {
      modelInfo = await llm.preflight(snapshot.model, signal, runId)
      await check()
    }
    const { estimate: estimateValue, requests, cluster } = atBudget('plan-budget', () => estimateFor(snapshot, body, modelInfo), snapshot.model)
    const { reprice, reserve } = atBudget('run-budget', () => confirmationFor(estimateValue.totalTokens, body.allowOverLimit), snapshot.model)
    const control = { signal, assertCurrent: check, model: snapshot.model, runId }
    const quickConcurrency = body.concurrency ?? QUICK_BATCH_CONCURRENCY
    const deepConcurrency = body.concurrency ?? ORGANIZE_DEEP_CONCURRENCY
    let raw
    let extraWarnings = []
    let sameParentOnly = false
    if (body.mode === 'quick') {
      const progress = enter('quick', requests.length)
      const outputs = await mapQuickBatches(requests, { ...control, concurrency: quickConcurrency }, async (request, batchControl) => {
        let generated
        try {
          progress.onActive(1)
          generated = await llm.generateJson({
            ...control,
            ...progress,
            ...batchControl,
            ...request,
            onDispatch: reserve(request),
            deadlineMs: deadlineForOutput({ phase: 'quick', maxTokens: request.maxTokens, baseDeadlineMs: ORGANIZE_QUICK_DEADLINE_MS }),
            attempts: 2,
            phase: requests.length > 1 ? 'quick-batch' : 'quick',
          })
        } finally {
          progress.onActive(-1)
        }
        progress.onItem(true)
        return generated.value
      })
      raw = outputs.length === 1 ? outputs[0] : mergeClusterOutputs(outputs)
      if (outputs.length > 1) extraWarnings = raw.warnings
    } else {
      const progress = enter('summary', snapshot.candidates.length)
      const modelCacheKey = legacy && !deduplicate && typeof body.runId === 'string' && body.runId !== ''
        ? JSON.stringify([profileId, body.runId, snapshot.model?.provider, snapshot.model?.model,
          snapshot.model?.reasoningEffort, snapshot.model?.explicit === true])
        : null
      let analysed = recallSummaryRun(modelCacheKey)
      if (analysed === null) {
        analysed = await llm.summarize({
          ...control,
          ...progress,
          candidates: snapshot.candidates,
          requests,
          reserve,
          deadlineMs: ORGANIZE_SUMMARY_DEADLINE_MS,
          concurrency: deepConcurrency,
        })
        await check()
        // Keep only the legacy same-runId re-use until that route stops
        // executing. The coordinator itself deduplicates background runs.
        rememberSummaryRun(modelCacheKey, analysed)
      }
      if (analysed.tooManyFailures === true) {
        throw llmFailed(
          'partial',
          `${String(analysed.failed.length)} of ${String(snapshot.candidates.length)} deep summaries failed`,
        )
      }
      await check()
      const clusterRequests = atBudget('cluster-budget', () => llm.planCluster({
        doc: snapshot.doc, entries: analysed.summaries, modelInfo, reasoningEffort: snapshot.model?.reasoningEffort, ...promptOptions(body),
      }), snapshot.model)
      atBudget('run-budget', () => reprice(cluster.totalTokens, estimateRequests(clusterRequests, deepConcurrency).totalTokens),
        snapshot.model)
      const clustered = await llm.cluster({
        ...control,
        ...enter('cluster'),
        doc: snapshot.doc,
        requests: clusterRequests,
        reserve,
        deadlineMs: ORGANIZE_QUICK_DEADLINE_MS,
        concurrency: deepConcurrency,
      })
      raw = clustered.raw
      extraWarnings = clustered.warnings
      sameParentOnly = clustered.chunks > 1
    }
    await check()
    enter('validate')
    const normalized = normalizeOrganizeOutput(raw, {
      doc: snapshot.doc,
      candidates: snapshot.candidates,
      preset: body.logic.preset,
      sameParentOnly,
    })
    const planId = randomUUID()
    const result = {
      ...base,
      planId,
      items: buildItems(snapshot, normalized),
      groups: normalized.groups,
      estimate: estimateValue,
      usage: getUsage(),
      warnings: [...normalized.warnings, ...extraWarnings],
    }
    await check()
    if (body.protocol === backgroundProtocol) return buildDurablePreview(result, snapshot, body, sameParentOnly)
    drafts.set(result, {
      signal,
      record: {
        planId,
        profileId,
        docRevision,
        explicitModel: body.modelSelection !== undefined,
        sameParentOnly,
        ...(includeGrouped ? { includeGrouped: true } : {}),
        snapshot: {
          mode: body.mode,
          deduplicate,
          sessions: snapshot.candidates.map(({ id, title, fingerprint, groupId }) => ({
            id,
            title,
            fingerprint,
            ...(typeof groupId === 'string' && groupId !== '' ? { sourceGroupId: groupId } : {}),
          })),
        },
        sessionIds: new Set(snapshot.candidates.map(({ id }) => id)),
        groupIdNonce: randomUUID(),
      },
    })
    return result
  }

  const executePlan = async (request, controls) => {
    try {
      return await execute(request, controls)
    } catch (error) {
      controls?.signal?.throwIfAborted()
      throw error
    }
  }

  const cacheDraft = (result, readyAt, assertReady) => {
    const draft = drafts.get(result)
    if (!draft || draft.record.planId !== result.planId) throw fail(409, 'organize-plan-expired')
    drafts.delete(result)
    draft.signal?.throwIfAborted()
    const record = { ...draft.record, expiresAt: readyAt + ORGANIZE_PLAN_TTL_MS, assertReady, signal: draft.signal }
    plans.clear()
    plans.set(record.planId, record)
    return () => {
      if (plans.get(record.planId) === record) plans.delete(record.planId)
    }
  }

  // T4 calls this synchronously at the coordinator's ready transition, using
  // the exact (not cloned) result and the same readyAt that determines its TTL.
  // assertReady synchronously fences reads/replays; the returned revoker drops
  // the record on release, expiry, failed publication, or coordinator dispose.
  const activatePlan = (result, { readyAt, assertReady }) => {
    if (!Number.isFinite(readyAt) || typeof assertReady !== 'function') throw new TypeError('Missing ready plan authority')
    return cacheDraft(result, readyAt, assertReady)
  }

  const plan = async (body) => {
    const startedAt = now()
    const result = await execute(body, {}, true)
    if (result.planId !== null) cacheDraft(result, now())
    return { ...result, usage: legacyUsage(result.estimate, result.usage, startedAt) }
  }

  /* -------------------------------------------------------------- apply */

  const planFor = (planId) => {
    const record = plans.get(planId)
    if (record === undefined) {
      throw fail(409, 'organize-plan-expired', { message: 'the plan is no longer cached; generate it again' })
    }
    if (record.assertReady) record.assertReady()
    else if (now() >= record.expiresAt) {
      plans.delete(planId)
      throw fail(409, 'organize-plan-expired', { message: 'the plan expired; generate it again' })
    }
    if (record.signal?.aborted) throw fail(409, 'organize-run-not-ready')
    if (enabled() !== true) throw disabled()
    return record
  }

  const readApplyBaseline = async (body, record) => {
    const profileId = await activeProfileId()
    const current = await loadDoc(profileId)
    const stillActive = await activeProfileId()
    // Read after the asynchronous work: release, expiry and disable must also
    // fence replay. The client's CAS remains the final write authority.
    planFor(body.planId)
    if (profileId !== stillActive) throw stale()
    if (current === null) throw unavailable('profile-unavailable')
    if (record.profileId !== profileId || body.profileId !== profileId
      || record.docRevision !== body.baseRevision || record.docRevision !== current.revision) {
      throw stale(current.revision)
    }
    return current
  }

  const apply = async (body, publish = (response) => response) => {
    const record = planFor(body.planId)
    const verify = captureBaseline(record.profileId)
    const assertFresh = () => {
      planFor(body.planId)
      verify()
    }
    await readApplyBaseline(body, record)
    assertFresh()
    // Even an exact retry reconciles native state and the submitted choices.
    // Do the final asynchronous baseline read before sampling native metadata.
    const probe = record.explicitModel ? await enumerator.probe({ model: null }) : undefined
    let current
    const snapshot = await enumerator.enumerate({
      mode: record.snapshot.mode,
      deduplicate: record.snapshot.deduplicate,
      includeGrouped: record.includeGrouped === true,
      profileId: record.profileId,
      probe,
      beforeMetadata: async () => {
        current = await readApplyBaseline(body, record)
        assertFresh()
      },
    })
    assertFresh()
    if (!snapshot.available) throw unavailable(snapshot.reason)
    if (snapshot.docRevision !== current.revision) throw stale(current.revision)
    // R8: the request is intersected with the plan snapshot. A session the plan
    // never saw cannot be written even if the body invents it.
    const known = record.sessionIds
    const assignments = []
    const unknown = []
    const seenUnknown = new Set()
    for (const entry of body.assignments) {
      if (known.has(entry.sessionId)) {
        assignments.push(entry)
        continue
      }
      if (seenUnknown.has(entry.sessionId)) continue
      seenUnknown.add(entry.sessionId)
      unknown.push({ sessionId: entry.sessionId, reason: 'removed' })
    }
    const reconciliation = reconcile({
      snapshot: record.snapshot,
      current: snapshot.all,
      allowChanged: body.allowChanged,
    })
    const sourceGroupBySession = new Map(record.snapshot.sessions.map((row) => [row.id, row.sourceGroupId ?? null]))
    const built = buildApplyPlan({
      doc: current.doc,
      groups: body.groups,
      assignments,
      allowChanged: body.allowChanged,
      reconcile: reconciliation,
      sameParentOnly: record.sameParentOnly,
      sourceGroupBySession,
      allocateGroupId: (target, occupied) => allocateApplyGroupId(record.groupIdNonce, target, occupied),
    })
    assertCandidateDoc({ before: current.doc, next: built.doc, docRevision: current.revision })
    const response = {
      ok: true,
      doc: built.doc,
      baseRevision: current.revision,
      applied: built.applied,
      skipped: [...built.skipped, ...unknown],
      groups: built.groups,
      warnings: built.warnings,
    }
    assertFresh()
    return publish(response)
  }

  const readDurableBaseline = async (record) => {
    const current = await profileReader.read(record.profileId)
    if (record.docRevision !== current.revision || record.baselineDigest !== organizeDocDigest(current.doc)) throw stale(current.revision)
    return current
  }
  const validateDraft = async (run, edits) => {
    const current = await readDurableBaseline(run.record)
    return assertDraft(run.preview, edits, current.doc)
  }
  const prepareApply = async (run, _input, verify) => {
    const { record, preview, edits } = run
    const current = await readDurableBaseline(record)
    const probe = record.explicitModel ? await enumerator.probe({ model: null }) : undefined
    const snapshot = await enumerator.enumerate({
      profileId: record.profileId, mode: record.mode, deduplicate: record.deduplicate,
      includeGrouped: record.includeGrouped === true, probe, includeExcerpts: false,
      beforeMetadata: async () => { await verify(); current.verify() },
    })
    current.verify()
    if (!snapshot.available) throw unavailable(snapshot.reason)
    if (snapshot.docRevision !== current.revision || organizeDocDigest(snapshot.doc) !== record.baselineDigest) throw stale(current.revision)
    assertDraft(preview, edits, current.doc)
    const items = draftItems(preview, edits)
    const assignments = items.filter(({ selected, skipped, target }) => selected && !skipped && target !== null)
      .map(({ sessionId, target }) => ({ sessionId, target }))
    const allowChanged = items.filter(({ allowed }) => allowed).map(({ sessionId }) => sessionId)
    const hashedCurrent = new Map([...snapshot.all]
      .filter(([, item]) => item.origin !== 'subagent')
      .map(([id, item]) => [id, { ...item, ...comparisonHashes(item) }]))
    const reconciliation = reconcile({
      snapshot: { mode: record.mode, sessions: record.sessions }, current: hashedCurrent, allowChanged,
    })
    // Legacy reconciliation uses an ordinary object for reasons. Recover any
    // native ID that collided with an inherited key before creating receipts.
    const originalById = new Map(record.sessions.map((row) => [row.id, row]))
    reconciliation.changedReasons = Object.fromEntries(reconciliation.changed.map((id) => {
      const reasons = reconciliation.changedReasons
      const reason = Object.hasOwn(reasons, id) ? reasons[id]
        : record.mode === 'deep' && originalById.get(id).title === hashedCurrent.get(id).title ? 'contentChanged' : 'titleChanged'
      return [id, reason]
    }))
    const sourceGroupBySession = new Map(record.sessions.map((row) => [row.id, row.sourceGroupId ?? null]))
    const built = buildApplyPlan({
      doc: current.doc, groups: edits.groups ?? preview.groups, assignments, allowChanged, reconcile: reconciliation,
      sameParentOnly: record.sameParentOnly,
      sourceGroupBySession,
      allocateGroupId: (target, occupied) => allocateApplyGroupId(record.groupIdNonce, target, occupied),
    })
    assertCandidateDoc({ before: current.doc, next: built.doc, docRevision: current.revision })
    return built
  }

  /* ------------------------------------------------------------- cancel */

  const cancel = (body) => {
    // Legacy cancellation never bypasses a coordinated run's release path.
    if (plans.get(body.planId)?.assertReady === undefined) plans.delete(body.planId)
    return { ok: true }
  }

  const dispose = () => {
    plans.clear()
    drafts = new WeakMap()
    runSummaries.clear()
    statusCache = null
  }

  return { status, candidates, models, estimate, estimateWithBaseline: priceEstimate, plan, executePlan, activatePlan,
    apply, validateDraft, prepareApply, cancel, dispose }
}
