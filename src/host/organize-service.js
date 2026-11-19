/**
 * Auto-organize service (spec §3.2/§3.3/§3.4/§3.9/§3.10/§3.13/§3.15/§3.16).
 *
 * Owns the host half of the feature and nothing else:
 * - status with a 30 second enumeration cache keyed by profileId + revision;
 * - estimate over the same enumeration (no model calls);
 * - plan with a single cached plan per profile (15 minute TTL, replaced by a
 *   new run), deep-mode run summaries cached by `runId`;
 * - apply that reconciles, intersects the request with the plan snapshot and
 *   returns the next candidate document — it **never** commits (`store.commit`
 *   call count stays 0, spec §3.10);
 * - cancel / dispose release the cached plan.
 *
 * All failures are `Error` objects carrying `status`/`code`/`reason` so the
 * route layer only has to serialize them.
 */

import { randomUUID } from 'node:crypto'
import { buildApplyPlan } from '../core/organize-apply.js'
import { TIME_BUCKETS } from '../core/organize-candidates.js'
import { estimateCluster, estimateDeep, estimateQuick, sumEstimate } from '../core/organize-estimate.js'
import {
  CONFIRM_TOKEN_LIMIT,
  QUICK_BATCH_CONCURRENCY,
  QUICK_BATCH_SIZE,
  QUICK_INPUT_TOKEN_LIMIT,
  QUICK_MAX_CANDIDATES,
  QUICK_MAX_TOKENS,
} from '../core/organize-limits.js'
import { confidenceFlags, normalizeOrganizeOutput } from '../core/organize-plan.js'
import { reconcile } from '../core/organize-reconcile.js'
import { findArchiveViolation } from '../shared/archive.js'
import { emptyDoc, validateDoc } from '../shared/model.js'
import {
  ORGANIZE_DEEP_CONCURRENCY,
  ORGANIZE_PLAN_TTL_MS,
  ORGANIZE_QUICK_DEADLINE_MS,
  ORGANIZE_STATUS_CACHE_MS,
  ORGANIZE_SUMMARY_DEADLINE_MS,
} from './constants.js'
import { createOrganizeEnumerator } from './organize-enumerator.js'
import {
  QUICK_SYSTEM_PROMPT,
  SUMMARY_CHAR_LIMIT,
  SUMMARY_SYSTEM_PROMPT,
  buildQuickInput,
  buildSummaryInput,
  createOrganizeLlm,
  mergeClusterOutputs,
  splitClusterBatches,
} from './organize-llm.js'
import { modelInCatalog, preferredOrganizeModel, readOrganizeModelCatalog } from './organize-models.js'

/** Zeroed estimate/time shape (empty candidate set, no model call). */
const ZERO_ESTIMATE = Object.freeze({ calls: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0, timeMs: 0 })

/** Retained run-summary caches (`runId` -> summaries) before the oldest is evicted. */
const MAX_RUN_CACHES = 5

const TIME_BUCKET_NAMES = new Set(TIME_BUCKETS)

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

const mapLimit = async (items, limit, mapper) => {
  const results = new Array(items.length)
  let cursor = 0
  const worker = async () => {
    for (;;) {
      const index = cursor
      cursor += 1
      if (index >= items.length) return
      results[index] = await mapper(items[index], index)
    }
  }
  const workers = Math.max(1, Math.min(Math.floor(limit) || 1, items.length))
  await Promise.all(Array.from({ length: workers }, () => worker()))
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

const snapshotCounts = (snapshot) => ({
  eligibleTotal: snapshot.counts?.eligibleTotal ?? 0,
  candidates: snapshot.counts?.candidates ?? 0,
  empty: snapshot.counts?.empty ?? 0,
  unverified: snapshot.counts?.unverified ?? 0,
})

/** Placeholder summary text used only while pricing a deep estimate (spec §3.9). */
const estimatedSummaryText = () => 'a'.repeat(SUMMARY_CHAR_LIMIT)

const clusterEntryText = (candidate) =>
  JSON.stringify({
    id: candidate.id,
    title: candidate.title ?? null,
    cwd: candidate.cwd ?? null,
    updatedAt: Number.isFinite(candidate.updatedAt) ? candidate.updatedAt : 0,
    summary: estimatedSummaryText(),
  })

/**
 * Guard the candidate document before it leaves the host.
 *
 * `apply` never writes: it returns the next doc and the client's CAS commit is
 * the only writer (spec §3.10). This check therefore protects that commit from
 * a malformed or archive-breaking document. Exported as a single seam so the
 * frozen-subtree invariant is unit-testable directly.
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
} = {}) => {
  const enumerator = createOrganizeEnumerator({ profileManager, getService })
  const llm = createOrganizeLlm({ getService, log })
  /** @type {{profileId: string, revision: number, at: number, payload: object}|null} */
  let statusCache = null
  /** @type {Map<string, object>} at most one generated plan (spec §3.10) */
  const plans = new Map()
  /** @type {Map<string, {at: number, value: object}>} runId -> deep summaries */
  const runSummaries = new Map()

  const activeProfileId = async () => profileManager.activeId()

  /** Current document view; `null` means the profile document is unreadable. */
  const loadDoc = async (profileId) => {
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

  /** Fast or deep price over the assembled prompts (spec §3.9). */
  const estimateFor = (snapshot, logic, mode) => {
    const candidates = snapshot.candidates
    const groups = snapshot.doc.groups.length
    if (mode === 'quick') {
      const input = buildQuickInput({ doc: snapshot.doc, candidates, logic })
      const estimate = estimateQuick({
        systemText: QUICK_SYSTEM_PROMPT,
        inputText: input,
        candidates: candidates.length,
        groups,
        calls: Math.ceil(candidates.length / QUICK_BATCH_SIZE),
        concurrency: QUICK_BATCH_CONCURRENCY,
      })
      if (candidates.length > QUICK_MAX_CANDIDATES) {
        throw tooLarge(`fast mode handles at most ${String(QUICK_MAX_CANDIDATES)} candidates; use deep mode`)
      }
      if (estimate.inputTokens > QUICK_INPUT_TOKEN_LIMIT) {
        throw tooLarge('the fast-mode prompt exceeds the token budget; use deep mode')
      }
      return estimate
    }
    const summary = estimateDeep({
      systemText: SUMMARY_SYSTEM_PROMPT,
      sessionTexts: candidates.map((candidate) => buildSummaryInput(candidate)),
      analyzed: candidates.length,
      concurrency: ORGANIZE_DEEP_CONCURRENCY,
    })
    const summaryTexts = candidates.map(clusterEntryText)
    const chunks = splitChunkCount(candidates, summaryTexts)
    const cluster = estimateCluster({
      systemText: QUICK_SYSTEM_PROMPT,
      summaryTexts,
      candidates: candidates.length,
      groups,
      calls: chunks,
      concurrency: ORGANIZE_DEEP_CONCURRENCY,
    })
    return sumEstimate([summary, cluster])
  }

  /**
   * Chunk count for the deep estimate. Only the shape of the split is needed
   * here, so the assembled per-session text is priced exactly and the splitter
   * runs with the same system prompt as the real cluster phase (spec §3.4.3).
   */
  const splitChunkCount = (candidates, summaryTexts) => {
    const entries = candidates.map((candidate, index) => ({
      cwd: candidate.cwd,
      text: summaryTexts[index],
    }))
    const split = splitClusterBatches({ entries, systemText: QUICK_SYSTEM_PROMPT })
    return split.tooLarge ? 1 : split.chunks.length
  }

  const usageFor = (estimate, counters, startedAt) => {
    const actual = (counters?.inputTokens ?? 0) + (counters?.outputTokens ?? 0) > 0
    if (!actual) return { ...estimate, source: 'estimated' }
    const total =
      Number.isFinite(counters?.totalTokens) && counters.totalTokens > 0
        ? counters.totalTokens
        : (counters?.inputTokens ?? 0) + (counters?.outputTokens ?? 0)
    return {
      calls: counters?.calls ?? 0,
      inputTokens: counters?.inputTokens ?? 0,
      outputTokens: counters?.outputTokens ?? 0,
      totalTokens: total,
      timeMs: Math.max(0, now() - startedAt),
      source: 'actual',
    }
  }

  const buildItems = (snapshot, normalized) => {
    const assignments = new Map(normalized.assignments.map((entry) => [entry.sessionId, entry]))
    const unassigned = new Map(normalized.unassigned.map((entry) => [entry.sessionId, entry.reason]))
    return snapshot.candidates.map((candidate) => {
      const assignment = assignments.get(candidate.id)
      const confidence = assignment?.confidence ?? 'low'
      const flags = assignment === undefined ? { selected: false, pending: true } : confidenceFlags(confidence)
      return {
        sessionId: candidate.id,
        title: candidate.title,
        updatedAt: candidate.updatedAt,
        current: candidate.current === true,
        running: candidate.running === true,
        confidence,
        selected: flags.selected,
        pending: flags.pending,
        target: assignment?.target ?? null,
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

  const probeForSelection = async (selection) => {
    if (selection === undefined) return undefined // old clients use the existing default-model contract
    const catalog = await catalogOf()
    if (catalog === null) throw unavailable('no-model-catalog')
    const model = modelInCatalog(catalog, selection)
    if (!model) throw unavailable('model-unavailable')
    if (selection.reasoningEffort !== undefined && !model.reasoning?.efforts.some((row) => row.id === selection.reasoningEffort)) {
      throw unavailable('invalid-effort')
    }
    const runtime = getService('llm')
    if (typeof runtime?.prepareCall !== 'function') throw unavailable('no-llm')
    await llm.preflight(runtime, selection)
    return enumerator.probe({ model: { ...selection, explicit: true } })
  }

  /* ------------------------------------------------------------- status */

  const status = async () => {
    const profileId = await activeProfileId()
    const current = await loadDoc(profileId)
    if (current === null) {
      return { ok: true, enabled: enabled() === true, available: false, reason: 'profile-unavailable', model: null, counts: null }
    }
    const cache = statusCache
    if (
      cache !== null &&
      cache.profileId === profileId &&
      cache.revision === current.revision &&
      now() - cache.at < ORGANIZE_STATUS_CACHE_MS
    ) {
      return cache.payload
    }
    let capability = await enumerator.probe()
    if (capability.reason === 'no-model') {
      const catalog = await catalogOf()
      if (catalog?.groups.length > 0) capability = await enumerator.probe({ model: null })
    }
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
      const snapshot = await enumerator.enumerate({ probe: capability })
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
    statusCache = { profileId, revision: current.revision, at: now(), payload }
    return payload
  }

  /* ----------------------------------------------------------- estimate */

  const estimate = async (body) => {
    const profileId = await activeProfileId()
    const current = await loadDoc(profileId)
    if (current === null) throw unavailable('profile-unavailable')
    if (body.profileId !== profileId) throw stale(current.revision)
    const probe = await probeForSelection(body.modelSelection)
    const snapshot = await enumerator.enumerate({ mode: body.mode, hint: body.hint, probe })
    if (!snapshot.available) throw unavailable(snapshot.reason)
    assertTimeBuckets(body.logic, snapshot.candidates)
    const counts = countsFor(snapshot, false)
    if (snapshot.candidates.length === 0) return { ok: true, estimate: { ...ZERO_ESTIMATE }, counts }
    return { ok: true, estimate: estimateFor(snapshot, body.logic, body.mode), counts }
  }

  /* --------------------------------------------------------------- plan */

  const plan = async (body) => {
    const profileId = await activeProfileId()
    const current = await loadDoc(profileId)
    if (current === null) throw unavailable('profile-unavailable')
    if (body.profileId !== profileId) throw stale(current.revision)
    const startedAt = now()
    const probe = await probeForSelection(body.modelSelection)
    const snapshot = await enumerator.enumerate({ mode: body.mode, hint: body.hint, probe })
    if (!snapshot.available) throw unavailable(snapshot.reason)
    assertTimeBuckets(body.logic, snapshot.candidates)
    const capturedAt = now()
    const base = {
      ok: true,
      planId: null,
      snapshot: { profileId, docRevision: snapshot.docRevision, capturedAt },
      items: [],
      groups: [],
      estimate: { ...ZERO_ESTIMATE },
      usage: { ...ZERO_ESTIMATE, source: 'estimated' },
      warnings: [],
    }
    if (snapshot.candidates.length === 0) return base
    const estimateValue = estimateFor(snapshot, body.logic, body.mode)
    if (estimateValue.totalTokens > CONFIRM_TOKEN_LIMIT && body.allowOverLimit !== true) {
      throw tooLarge(`the run is estimated at more than ${String(CONFIRM_TOKEN_LIMIT)} tokens`)
    }
    let raw
    let counters = { calls: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0 }
    let extraWarnings = []
    if (body.mode === 'quick') {
      const batches = []
      for (let index = 0; index < snapshot.candidates.length; index += QUICK_BATCH_SIZE) {
        batches.push(snapshot.candidates.slice(index, index + QUICK_BATCH_SIZE))
      }
      const generatedList = await mapLimit(
        batches,
        QUICK_BATCH_CONCURRENCY,
        (batch) =>
          llm.generateJson({
            system: QUICK_SYSTEM_PROMPT,
            user: buildQuickInput({ doc: snapshot.doc, candidates: batch, logic: body.logic }),
            maxTokens: QUICK_MAX_TOKENS,
            deadlineMs: ORGANIZE_QUICK_DEADLINE_MS,
            model: snapshot.model,
            attempts: 2,
            phase: batches.length > 1 ? 'quick-batch' : 'quick',
            runId: body.runId,
            candidateCount: batch.length,
          }),
      )
      if (generatedList.length === 1) {
        raw = generatedList[0].value
        counters = { ...generatedList[0].usage, calls: generatedList[0].calls }
      } else {
        const merged = mergeClusterOutputs(generatedList.map((generated) => generated.value))
        raw = merged
        extraWarnings = merged.warnings
        counters = generatedList.reduce(
          (sum, generated) => ({
            calls: sum.calls + generated.calls,
            inputTokens: sum.inputTokens + generated.usage.inputTokens,
            outputTokens: sum.outputTokens + generated.usage.outputTokens,
            totalTokens: sum.totalTokens + generated.usage.totalTokens,
          }),
          { calls: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0 },
        )
      }
    } else {
      const modelCacheKey = typeof body.runId === 'string' && body.runId !== ''
        ? JSON.stringify([profileId, body.runId, snapshot.model?.provider, snapshot.model?.model,
          snapshot.model?.reasoningEffort, snapshot.model?.explicit === true])
        : null
      let analysed = recallSummaryRun(modelCacheKey)
      let summaryUsage = { calls: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0 }
      if (analysed === null) {
        analysed = await llm.summarize({
          candidates: snapshot.candidates,
          model: snapshot.model,
          deadlineMs: ORGANIZE_SUMMARY_DEADLINE_MS,
          concurrency: ORGANIZE_DEEP_CONCURRENCY,
          runId: body.runId,
        })
        summaryUsage = { ...analysed.usage, calls: analysed.calls }
        // Cache the run before the 20% gate: the successful summaries must
        // survive an aborted preview so a same-runId retry reuses them
        // (spec §3.4.1) instead of paying for every session again.
        rememberSummaryRun(modelCacheKey, analysed)
      }
      if (analysed.tooManyFailures === true) {
        throw llmFailed(
          'partial',
          `${String(analysed.failed.length)} of ${String(snapshot.candidates.length)} deep summaries failed`,
        )
      }
      const clustered = await llm.cluster({
        doc: snapshot.doc,
        logic: body.logic,
        entries: analysed.summaries,
        model: snapshot.model,
        deadlineMs: ORGANIZE_QUICK_DEADLINE_MS,
        runId: body.runId,
      })
      raw = clustered.raw
      extraWarnings = clustered.warnings
      counters = {
        calls: summaryUsage.calls + clustered.calls,
        inputTokens: summaryUsage.inputTokens + clustered.usage.inputTokens,
        outputTokens: summaryUsage.outputTokens + clustered.usage.outputTokens,
        totalTokens: summaryUsage.totalTokens + clustered.usage.totalTokens,
      }
    }
    const normalized = normalizeOrganizeOutput(raw, {
      doc: snapshot.doc,
      candidates: snapshot.candidates,
      preset: body.logic.preset,
    })
    const planId = randomUUID()
    const record = {
      planId,
      profileId,
      docRevision: snapshot.docRevision,
      capturedAt,
      mode: body.mode,
      explicitModel: body.modelSelection !== undefined,
      snapshot: {
        profileId,
        docRevision: snapshot.docRevision,
        capturedAt,
        mode: body.mode,
        counts: snapshotCounts(snapshot),
        sessions: snapshot.candidates.map((candidate) => ({
          id: candidate.id,
          title: candidate.title,
          live: candidate.live,
          current: candidate.current,
          running: candidate.running,
          turns: candidate.turns,
          steps: candidate.steps,
          firstText: candidate.firstText,
          firstTextSource: candidate.firstTextSource,
          firstTextDegraded: candidate.firstTextDegraded,
          fingerprint: candidate.fingerprint,
        })),
      },
      sessionIds: new Set(snapshot.candidates.map((candidate) => candidate.id)),
      // Generated at the first apply and kept so a replay returns the exact same
      // document (random group ids never change, spec §3.10 N7).
      doc: null,
      response: null,
      baseRevision: null,
    }
    plans.clear()
    plans.set(planId, record)
    return {
      ok: true,
      planId,
      snapshot: base.snapshot,
      items: buildItems(snapshot, normalized),
      groups: normalized.groups,
      estimate: estimateValue,
      usage: usageFor(estimateValue, counters, startedAt),
      warnings: [...normalized.warnings, ...extraWarnings],
    }
  }

  /* -------------------------------------------------------------- apply */

  const planFor = (planId) => {
    const record = plans.get(planId)
    if (record === undefined) {
      throw fail(409, 'organize-plan-expired', { message: 'the plan is no longer cached; generate it again' })
    }
    if (now() - record.capturedAt > ORGANIZE_PLAN_TTL_MS) {
      plans.delete(planId)
      throw fail(409, 'organize-plan-expired', { message: 'the plan expired; generate it again' })
    }
    return record
  }

  const apply = async (body) => {
    const profileId = await activeProfileId()
    const record = planFor(body.planId)
    const current = await loadDoc(profileId)
    if (current === null) throw unavailable('profile-unavailable')
    if (record.profileId !== profileId || body.profileId !== profileId) throw stale(current.revision)
    if (record.docRevision !== body.baseRevision || record.docRevision !== current.revision) {
      throw stale(current.revision)
    }
    // Replay: the same planId + baseRevision returns the very first generated
    // document, so its random group ids never change under a retrying client.
    if (record.response !== null && record.baseRevision === body.baseRevision) return record.response
    // Applying a finished explicit plan reconciles documents, not models.
    const probe = record.explicitModel ? await enumerator.probe({ model: null }) : undefined
    const snapshot = await enumerator.enumerate({ mode: record.mode, probe })
    if (!snapshot.available) throw unavailable(snapshot.reason)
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
    const built = buildApplyPlan({
      doc: current.doc,
      groups: body.groups,
      assignments,
      allowChanged: body.allowChanged,
      reconcile: reconciliation,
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
    record.doc = built.doc
    record.baseRevision = body.baseRevision
    record.response = response
    return response
  }

  /* ------------------------------------------------------------- cancel */

  const cancel = (body) => {
    plans.delete(body.planId)
    return { ok: true }
  }

  const dispose = () => {
    plans.clear()
    runSummaries.clear()
    statusCache = null
  }

  return { status, models, estimate, plan, apply, cancel, dispose }
}
