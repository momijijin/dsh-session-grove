/**
 * Auto-organize host LLM seam (spec §3.3, §3.4, §3.5, §3.16).
 *
 * The whole model surface lives here so the service never touches `ctx.llm`
 * directly:
 * - `probeLlm` is the four-layer availability check (`get('llm')` ->
 *   `listProviders()` -> `agentDefaultModel.currentSelection()` ->
 *   `listModels(provider)`), each failure a fixed reason;
 * - `call` performs exactly one streaming attempt through the pinned seam
 *   `prepareCall(config, signal, configure)` -> `stream({...config, messages,
 *   system, signal})`, building the user message locally (the host does not
 *   import `@deepseek-ai/dsh-llm`, so the envelope is spelled out);
 * - `generateJson` applies bounded transient retries and format repair;
 *   every attempt checks the complete input against its bound model metadata;
 * - `summarize` / `cluster` are the deep-mode phases, including the 20% failure
 *   gate denominator (`candidates`, spec §3.2) and model-bound chunking.
 */

import { randomUUID } from 'node:crypto'
import { foldWhitespace } from '../core/organize-candidates.js'
import {
  FIRST_TEXT_LIMIT,
  ORGANIZE_CONCURRENCY,
  ORGANIZE_LIMITS,
  OUTLINE_PROMPT_LIMIT,
  OUTLINE_RESPONSE_LIMIT,
  QUICK_BATCH_SIZE,
  QUICK_MAX_TOKENS,
  SUMMARY_MAX_TOKENS,
} from '../core/organize-limits.js'
import { normalizeGroupName, promptGroups } from '../core/organize-plan.js'
import { ORGANIZE_QUICK_DEADLINE_MS, ORGANIZE_SUMMARY_DEADLINE_MS } from './constants.js'
import { budgetExceeded, budgetUnavailable, createOrganizeBudget, isBudgetError } from './organize-budget.js'

/** Deep summary body cap from spec §3.4.1 (not part of the core limit table). */
export const SUMMARY_CHAR_LIMIT = 160

/** Secondary summary field cap (project/stage/workItem are display-only hints). */
const SUMMARY_FIELD_CHAR_LIMIT = 80

/** One topic label cap; at most four topics survive. */
const SUMMARY_TOPIC_CHAR_LIMIT = 60

/** Maximum new groups carried in the prompt (rule 4 / plan §2.3). */
const MAX_NEW_GROUPS = ORGANIZE_LIMITS.MAX_NEW_GROUPS

/**
 * Fixed English system prompt (spec §3.5). User-visible copy never comes from
 * here: this text only steers the model.
 */
export const QUICK_SYSTEM_PROMPT = [
  'You group AI coding-assistant sessions into folders.',
  'Rules:',
  '1. Use ONLY ids from input.groups[].id as parentId. Never invent ids.',
  "2. New groups are leaves: a new group cannot be another new group's parent.",
  '3. Prefer an existing group whose name/topic fits as the parent; use null (root) only when none fits.',
  '4. Create at most 8 new groups; fewer is better.',
  '5. Assign every session exactly once, or put it in unassigned with a short reason.',
  '6. confidence must be "high", "medium" or "low".',
  '7. Reply with ONE JSON object, no markdown, no prose.',
  '8. When logic.preset is "time", group only by the bucket names carried in input.logic.timeBuckets (today, this-week, this-month, older); never invent time labels.',
  '9. Use sessions[].cwd and title to infer the project. A generic group name such as "设计中" is not enough by itself.',
  '10. assignments[].target and groups[].parentId must be an exact input.groups[].id or one of your declared new refs. A group path or name is context, never a target id.',
].join('\n')

/** Deep-mode per-session summary prompt (spec §3.4.1 output contract). */
export const SUMMARY_SYSTEM_PROMPT = [
  'You summarize one AI coding-assistant session for later folder clustering.',
  'Reply with ONE JSON object and nothing else:',
  '{"summary":"<=160 chars","project":"short name","stage":"short phase","topics":["<=4 short labels"],"workItem":"short name"}',
  'Base the summary only on the provided title, workspace, counts and message excerpts.',
  'Never invent content that is not in the input; keep it factual and short.',
].join('\n')

/* --------------------------------------------------------------- helpers */

const coded = (status, code, extra = {}) =>
  Object.assign(new Error(extra.message ?? code), { status, code }, extra)

const asString = (value) => (typeof value === 'string' ? value : '')

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

const zeroUsage = () => ({ inputTokens: 0, outputTokens: 0, totalTokens: 0 })

const TOKEN_FIELDS = ['inputTokens', 'outputTokens', 'totalTokens']
const isTokenCount = (value) => Number.isSafeInteger(value) && value >= 0

// The older LLM seam returns numeric counters; the worker receives the
// nullable, per-dispatch measurements separately and preserves missing fields.
const addUsage = (left, right) => Object.fromEntries(TOKEN_FIELDS.map((key) => [
  key, (left?.[key] ?? 0) + (right?.[key] ?? 0),
]))

const collectUsage = () => {
  const deltas = {}
  const final = {}
  let missingDeltaTotal = false
  return {
    record(usage, cumulative = false) {
      if (!cumulative && !isTokenCount(usage?.totalTokens)
        && (isTokenCount(usage?.inputTokens) || isTokenCount(usage?.outputTokens))) {
        missingDeltaTotal = true
      }
      for (const key of TOKEN_FIELDS) {
        const value = usage?.[key]
        if (!isTokenCount(value)) continue
        if (cumulative) final[key] = value
        else deltas[key] = (deltas[key] ?? 0) + value
      }
    },
    report() {
      const inputTokens = final.inputTokens ?? deltas.inputTokens ?? null
      const outputTokens = final.outputTokens ?? deltas.outputTokens ?? null
      const sum = inputTokens !== null && outputTokens !== null ? inputTokens + outputTokens : null
      const deltaTotal = deltas.totalTokens ?? null
      const correctedComponent = ['inputTokens', 'outputTokens'].some((key) =>
        deltas[key] !== undefined && final[key] !== undefined && final[key] !== deltas[key])
      // A cumulative report can fill a missing breakdown without changing the
      // coverage of a provider total. A correction to an already measured
      // component or an unpriced delta leaves that earlier total unverified.
      const totalTokens = final.totalTokens ?? (deltaTotal === null
        ? sum
        : missingDeltaTotal || correctedComponent ? null : deltaTotal)
      return { inputTokens, outputTokens, totalTokens }
    },
  }
}

const TERMINAL_REASONS = new Set(['credential', 'sign-in', 'auth', 'quota', 'model-unavailable', 'invalid-effort'])

/** Reasons that are terminal for a whole run (no retry, no per-session skip). */
const isTerminal = (error) => TERMINAL_REASONS.has(error?.reason)
const isAuthoritativeFailure = (error) => isTerminal(error) || isBudgetError(error)

/** A provider abort may consume a summary retry; a cancelled signal never may. */
const isRetryable = (error, signal, phase) =>
  !signal?.aborted && error?.code === 'organize-llm-failed' && !isTerminal(error)
  && error.reason !== 'format' && error.reason !== 'truncated'
  && (error.reason !== 'aborted' || phase === 'summary')

/**
 * Map an upstream failure code onto the pinned reason vocabulary
 * (`credential|sign-in|auth|quota|timeout|aborted|format|empty` plus the
 * generic `error` bucket rendered by `organize.failed.body`).
 */
const reasonOfFailure = (failure) => {
  const code = asString(failure?.code).toUpperCase()
  if (code === 'MISSING_CREDENTIAL') return 'credential'
  if (code === 'ACCOUNT_SIGN_IN_REQUIRED') return 'sign-in'
  if (code === 'AUTH' || code === 'AUTHENTICATION' || code === 'UNAUTHORIZED') return 'auth'
  if (code === 'QUOTA' || code === 'ACCOUNT_QUOTA_EXHAUSTED') return 'quota'
  if (code === 'UNSUPPORTED_REASONING_EFFORT') return 'invalid-effort'
  if (code === 'UNKNOWN_MODEL' || code === 'UNKNOWN_PROVIDER') return 'model-unavailable'
  if (code === 'TIMEOUT' || code === 'ETIMEDOUT') return 'timeout'
  if (code === 'ABORTED' || code === 'ABORT' || code === 'CANCELLED') return 'aborted'
  return 'error'
}

const fail = (reason, message) => coded(502, 'organize-llm-failed', { reason, message })

/* ---------------------------------------------------------- capability probe */

/**
 * Four-layer LLM availability probe (spec §3.13 / §3.16). Never throws: a
 * missing adapter, an empty provider list, a missing selection or an empty
 * model list each yield `available:false` with a stable reason.
 *
 * @param {(name: string) => any} getService
 * @returns {Promise<{available: boolean, reason: string|null, model: {provider: string, model: string}|null}>}
 */
export const probeLlm = async (getService) => {
  const unavailable = (reason) => ({ available: false, reason, model: null })
  let service
  try {
    service = getService('llm')
  } catch {
    service = null
  }
  if (service === null || service === undefined) return unavailable('no-llm')
  if (typeof service.prepareCall !== 'function' || typeof service.listProviders !== 'function') {
    return unavailable('no-llm')
  }
  let providers
  try {
    providers = service.listProviders()
  } catch {
    return unavailable('no-provider')
  }
  if (!Array.isArray(providers) || providers.length === 0) return unavailable('no-provider')
  let selection
  try {
    selection = getService('agentDefaultModel')?.currentSelection?.()
  } catch {
    selection = undefined
  }
  const provider = asString(selection?.provider)
  const model = asString(selection?.model)
  if (provider === '' || model === '' || !providers.some((row) => row?.id === provider)) return unavailable('no-model')
  let models
  try {
    models = await service.listModels(provider)
  } catch {
    return unavailable('no-model')
  }
  if (!Array.isArray(models) || !models.some((row) => row?.id === model)) return unavailable('no-model')
  return { available: true, reason: null, model: { provider, model } }
}

/* ------------------------------------------------------------- prompt inputs */

const candidateWire = (candidate) => ({
  id: asString(candidate?.id),
  title: candidate?.title ?? null,
  cwd: candidate?.cwd ?? null,
  updatedAt: Number.isFinite(candidate?.updatedAt) ? candidate.updatedAt : 0,
})

/**
 * Fast-mode input JSON (spec §3.5): non-archived group tree, candidate
 * identities and the logic block (`timeBuckets` passes through verbatim).
 */
export const buildQuickInput = ({ doc, groups, candidates, logic } = {}) => {
  const list = Array.isArray(candidates) ? candidates : []
  return JSON.stringify({
    version: 1,
    logic: logic ?? { preset: '', text: '' },
    limits: { maxNewGroups: MAX_NEW_GROUPS },
    groups: groups ?? promptGroups(doc),
    sessions: list.map(candidateWire),
  })
}

const excerpt = (value, limit) => [...asString(value)].slice(0, limit).join('')

const turnExcerpt = (turn, limit) => turn == null ? null : {
  prompt: excerpt(turn.prompt, Math.min(limit, OUTLINE_PROMPT_LIMIT)),
  response: excerpt(turn.response, Math.min(limit, OUTLINE_RESPONSE_LIMIT)),
}

/** Render only the projected first/head/tail snippets, never session logs. */
export const buildSummaryInput = (candidate, limit = FIRST_TEXT_LIMIT) =>
  JSON.stringify({
    id: asString(candidate?.id),
    title: candidate?.title ?? null,
    cwd: candidate?.cwd ?? null,
    turns: Number.isFinite(candidate?.turns) ? candidate.turns : 0,
    steps: Number.isFinite(candidate?.steps) ? candidate.steps : 0,
    first: excerpt(candidate?.firstText, limit),
    head: turnExcerpt(candidate?.outlineHead, limit),
    tail: turnExcerpt(candidate?.outlineTail, limit),
  })

const clusterEntry = (entry) => ({
  // Deep summaries carry `sessionId`; quick candidates carry `id`. The cluster
  // prompt is always fed the summary rows, so fall back to `sessionId` or the
  // model would receive empty ids and every assignment would be dropped.
  id: asString(entry?.id ?? entry?.sessionId),
  title: entry?.title ?? null,
  cwd: entry?.cwd ?? null,
  updatedAt: Number.isFinite(entry?.updatedAt) ? entry.updatedAt : 0,
  summary: asString(entry?.summary),
  project: asString(entry?.project),
  stage: asString(entry?.stage),
  topics: Array.isArray(entry?.topics)
    ? entry.topics.filter((topic) => typeof topic === 'string').slice(0, 4)
    : [],
  workItem: asString(entry?.workItem),
})

/** Cluster input JSON (same output schema as fast mode, spec §3.4.2). */
export const buildClusterInput = ({ doc, groups, logic, entries } = {}) => {
  const list = Array.isArray(entries) ? entries : []
  const tree = Array.isArray(groups) ? groups : promptGroups(doc)
  return JSON.stringify({
    version: 1,
    logic: logic ?? { preset: '', text: '' },
    limits: { maxNewGroups: MAX_NEW_GROUPS },
    groups: tree,
    sessions: list.map(clusterEntry),
  })
}

/* ---------------------------------------------------------- request planning */

// This is the complete public native budget projection. In particular, do
// not pass arbitrary adapter fields into the plugin's normalized hard bounds.
const nativeBudgetInfo = (modelInfo) => ({
  context: { contextWindow: modelInfo?.context?.contextWindow },
  defaultMaxTokens: modelInfo?.defaultMaxTokens,
})

const ifFits = (render) => {
  try {
    return render()
  } catch (error) {
    if (!isBudgetError(error) || error.reason !== 'model-budget-exceeded') throw error
    return null
  }
}

const planInOrder = (entries, render, maxItems = Infinity) => {
  const planned = []
  let batch = []
  let accepted = null
  for (const entry of entries) {
    const next = [...batch, entry]
    const request = next.length <= maxItems ? ifFits(() => render(next)) : null
    if (request !== null) {
      batch = next
      accepted = request
      continue
    }
    if (accepted === null) throw budgetExceeded()
    planned.push(accepted)
    batch = [entry]
    accepted = render(batch) // a singleton must fit; it cannot be dropped
  }
  if (accepted !== null) planned.push(accepted)
  return planned
}

const workspaceBuckets = (entries) => {
  const byWorkspace = new Map()
  for (const entry of entries) {
    const key = asString(entry?.cwd)
    const bucket = byWorkspace.get(key) ?? []
    bucket.push(entry)
    byWorkspace.set(key, bucket)
  }
  return byWorkspace.values()
}

/* --------------------------------------------------------- output merging */

/**
 * Merge chunked cluster replies: refs are namespaced per chunk, then new groups
 * with the same normalized name **and** parent collapse into the first one
 * (spec §3.4.3 deterministic merge). Existing-group targets/parents pass
 * through untouched and are re-validated by the normalizer.
 */
export const mergeClusterOutputs = (outputs) => {
  const warnings = []
  if (outputs.length > 1) warnings.push({ code: 'merged-chunk' })
  const groups = []
  const byKey = new Map()
  const refMaps = []
  for (const [index, raw] of outputs.entries()) {
    const map = new Map()
    for (const group of Array.isArray(raw?.groups) ? raw.groups : []) {
      if (!isObject(group)) continue
      const ref = asString(group.ref)
      if (ref === '') continue
      const name = normalizeGroupName(group.name)
      const parentId = typeof group.parentId === 'string' && group.parentId !== '' ? group.parentId : null
      const key = `${name}\u0000${parentId ?? ''}`
      const hit = name === '' ? undefined : byKey.get(key)
      if (hit !== undefined) {
        map.set(ref, hit.ref)
        warnings.push({ code: 'merged-duplicate', ref })
        continue
      }
      const merged = { ref: `c${String(index)}:${ref}`, name: group.name, parentId }
      if (typeof group.reason === 'string' && group.reason !== '') merged.reason = group.reason
      groups.push(merged)
      if (name !== '') byKey.set(key, merged)
      map.set(ref, merged.ref)
    }
    refMaps.push(map)
  }
  for (const group of groups) {
    const separator = group.ref.indexOf(':')
    const index = Number(group.ref.slice(1, separator))
    const map = Number.isInteger(index) ? refMaps[index] : undefined
    if (map !== undefined && typeof group.parentId === 'string' && map.has(group.parentId)) {
      group.parentId = map.get(group.parentId)
    }
  }
  const assignments = []
  const unassigned = []
  for (const [index, raw] of outputs.entries()) {
    const map = refMaps[index] ?? new Map()
    for (const entry of Array.isArray(raw?.assignments) ? raw.assignments : []) {
      if (!isObject(entry)) continue
      const target =
        typeof entry.target === 'string' && map.has(entry.target) ? map.get(entry.target) : entry.target
      assignments.push({ ...entry, target })
    }
    for (const entry of Array.isArray(raw?.unassigned) ? raw.unassigned : []) {
      if (isObject(entry)) unassigned.push(entry)
    }
  }
  return { groups, assignments, unassigned, warnings }
}

/* ------------------------------------------------------------ the seam */

/**
 * Build the LLM seam over one Cordis service getter.
 *
 * @param {{getService: (name: string) => any}} options
 */
export const createOrganizeLlm = ({ getService, log = () => {} } = {}) => {
  const budget = createOrganizeBudget({ getService })
  const limitsOf = (modelInfo, requestedMaxOutputTokens) => budget.limitsOf({ modelInfo, requestedMaxOutputTokens })
  const requestOf = (limits, system, user, candidateCount) => ({
    system, user, candidateCount, ...budget.assertFits({ limits, system, user }),
  })

  const planQuick = ({ doc, candidates, logic, modelInfo }) => {
    const groups = promptGroups(doc)
    const limits = limitsOf(modelInfo, QUICK_MAX_TOKENS)
    return planInOrder(candidates, (batch) => requestOf(limits, QUICK_SYSTEM_PROMPT,
      buildQuickInput({ groups, candidates: batch, logic }), batch.length), QUICK_BATCH_SIZE)
  }

  const planSummaries = ({ candidates, modelInfo }) => {
    const limits = limitsOf(modelInfo, SUMMARY_MAX_TOKENS)
    return candidates.map((candidate) => {
      const render = (length) => requestOf(limits, SUMMARY_SYSTEM_PROMPT, buildSummaryInput(candidate, length), 1)
      const full = ifFits(() => render(FIRST_TEXT_LIMIT))
      if (full !== null) return full
      // The native text heuristic is monotone for growing serialized
      // snippets. Keep the largest common prefix cap that actually fit.
      let best = render(0)
      let low = 1
      let high = FIRST_TEXT_LIMIT - 1
      while (low <= high) {
        const length = Math.floor((low + high) / 2)
        const trial = ifFits(() => render(length))
        if (trial === null) high = length - 1
        else {
          best = trial
          low = length + 1
        }
      }
      return best
    })
  }

  const planCluster = ({ doc, groups = promptGroups(doc), logic, entries, modelInfo }) => {
    const limits = limitsOf(modelInfo, QUICK_MAX_TOKENS)
    const render = (batch) => requestOf(limits, QUICK_SYSTEM_PROMPT,
      buildClusterInput({ groups, logic, entries: batch }), batch.length)
    const all = ifFits(() => render(entries))
    if (all !== null) return [all]
    const planned = []
    for (const bucket of workspaceBuckets(entries)) {
      const fit = ifFits(() => render(bucket))
      if (fit !== null) planned.push(fit)
      else planned.push(...planInOrder(bucket, render))
    }
    return planned
  }

  const emitLog = (event) => {
    try {
      log(event)
    } catch {
      /* local logging must never break a model run */
    }
  }

  /** Structural only: never persist prompt or reply text in the run log. */
  const textShape = (text) => {
    const value = asString(text).trim()
    const first = value.slice(0, 24)
    const last = value.slice(-24)
    return {
      length: value.length,
      startsWithBrace: first.startsWith('{'),
      startsWithFence: first.startsWith('```'),
      endsWithBrace: last.endsWith('}'),
      braceDelta: (value.match(/\{/g) ?? []).length - (value.match(/\}/g) ?? []).length,
    }
  }

  /** Keep a JSON.parse position/code but never its quoted reply excerpt. */
  const parseErrorShape = (error) => {
    const message = asString(error?.message)
    const number = (pattern) => {
      const match = message.match(pattern)
      return match === null ? null : Number(match[1])
    }
    return {
      name: asString(error?.name) || 'SyntaxError',
      position: number(/position\s+(\d+)/i),
      line: number(/line\s+(\d+)/i),
      column: number(/column\s+(\d+)/i),
    }
  }

  /**
   * One streaming attempt. Failure classes are pinned: transport/finish errors
   * become `organize-llm-failed` with a reason, never a raw adapter error.
   */
  const callOnce = async ({
    system, user, maxTokens = QUICK_MAX_TOKENS, deadlineMs, signal, model, assertCurrent, onDispatch, onAttempt, phase, runId,
  }) => {
    if (signal?.aborted) throw fail('aborted', 'the run was cancelled')
    const service = (() => {
      try {
        return getService('llm')
      } catch {
        return null
      }
    })()
    if (service === null || service === undefined || typeof service.prepareCall !== 'function') {
      throw coded(409, 'organize-unavailable', { reason: 'no-llm', message: 'the host llm service is unavailable' })
    }
    let target = model ?? null
    if (target === null || target === undefined) {
      const probe = await probeLlm(getService)
      if (!probe.available) {
        throw coded(409, 'organize-unavailable', {
          reason: probe.reason,
          message: 'the host has no usable provider/model selection',
        })
      }
      target = probe.model
    }
    const deadline = Math.max(1, Number.isFinite(deadlineMs) ? deadlineMs : ORGANIZE_QUICK_DEADLINE_MS)
    const expiresAt = performance.now() + deadline
    const timeout = AbortSignal.timeout(deadline)
    const combined = signal === undefined || signal === null ? timeout : AbortSignal.any([signal, timeout])
    // A provider may drain before the event loop delivers the timer callback.
    const overdue = () => timeout.aborted || performance.now() >= expiresAt
    const stopped = (expired = overdue()) => signal?.aborted
      ? fail('aborted', 'the run was cancelled')
      : expired ? fail('timeout', 'the model call timed out') : null
    const config = {
      provider: target.provider,
      model: target.model,
      maxTokens,
      ...(target.reasoningEffort === undefined ? {} : { reasoningEffort: target.reasoningEffort }),
    }
    const envelope = { system: asString(system), user: asString(user) }
    let fit
    const prepare = (legacyLow) => {
      fit = null
      return service.prepareCall(config, combined, (controls, modelInfo) => {
        const limits = limitsOf(nativeBudgetInfo(modelInfo), maxTokens)
        fit = budget.assertFits({ limits, ...envelope })
        return { ...controls, maxTokens: fit.maxTokens, ...(legacyLow ? { reasoningEffort: 'low' } : {}) }
      })
    }
    const prepareFailure = (error, stop) => {
      if (stop?.reason === 'aborted') return stop
      const mapped = mapThrown(error)
      return isAuthoritativeFailure(mapped) ? mapped : stop ?? mapped
    }
    let prepared
    try {
      prepared = await prepare(target.explicit !== true)
    } catch (error) {
      const stop = stopped()
      if (!stop && target.explicit !== true && error?.code === 'UNSUPPORTED_REASONING_EFFORT') {
        // Legacy route only: omit the unsupported low effort, but recheck
        // the complete request using the replacement handle's metadata.
        try {
          prepared = await prepare(false)
        } catch (fallbackError) {
          throw prepareFailure(fallbackError, stopped())
        }
      } else {
        throw prepareFailure(error, stop)
      }
    }
    if (!fit || prepared?.config?.maxTokens !== fit.maxTokens || prepared.config.provider !== target.provider
      || prepared.config.model !== target.model || (target.explicit === true && target.reasoningEffort !== undefined
        && prepared.config.reasoningEffort !== target.reasoningEffort)) throw budgetUnavailable()
    const messages = [{
      id: randomUUID(), role: 'user', content: [{ type: 'text', text: envelope.user }], source: { kind: 'user' },
    }]
    const options = { ...prepared.config, messages, system: envelope.system, signal: combined }
    const usage = collectUsage()
    let text = ''
    let finish = null
    let rejection
    // Preparation can yield: the coordinator must authorize the exact moment
    // this prompt leaves the host, on every attempt. Never map a guard error
    // into a retryable transport failure or open a stream on a stopped signal.
    const verify = await assertCurrent?.()
    if (typeof verify === 'function') verify()
    const beforeDispatch = stopped()
    if (beforeDispatch) throw beforeDispatch
    onDispatch?.(fit) // synchronous reservation, without counting as reported usage
    const startedAt = Date.now()
    try {
      for await (const chunk of prepared.stream(options)) {
        if (chunk === null || typeof chunk !== 'object') continue
        if (chunk.type === 'text-delta') text += asString(chunk.text)
        else if (chunk.type === 'usage') {
          const report = chunk.usage
          // The adapters can emit a total-only rollup after component deltas.
          const totalOnly = isTokenCount(report?.totalTokens) && report.inputTokens == null && report.outputTokens == null
          usage.record(report, totalOnly || chunk.cumulative === true || chunk.final === true)
        } else if (chunk.type === 'finish') {
          finish = chunk.reason ?? null
          usage.record(chunk.usage ?? finish?.usage, true)
        }
      }
    } catch (error) {
      rejection = { error }
    }
    const expiredAtSettlement = overdue()
    const report = usage.report()
    onAttempt?.(report)
    emitLog({ phase, runId, event: 'stream-settled', elapsedMs: Math.max(0, Date.now() - startedAt), usage: report })
    const stop = stopped(expiredAtSettlement)
    if (stop?.reason === 'aborted') throw withCounters(stop, report, 1)
    const kind = finish?.kind
    const problem = rejection && mapThrown(rejection.error)
    const finishError = kind === 'error' ? mapThrown(finish.failure) : null
    // A deadline rejects even a valid stop, but cannot make a definitive
    // outcome retryable (including one observed before a later drain error).
    const definitive = stop && [problem, finishError].find(isAuthoritativeFailure)
    const failure = stop ? definitive ?? (kind === 'max-tokens' ? null : stop) : problem ?? finishError
    if (failure) throw withCounters(failure, report, 1)
    if (finish === null) throw withCounters(fail('empty', 'the model reply ended without a finish reason'), report, 1)
    if (kind === 'max-tokens') return withCounters({ text, finish: 'max-tokens' }, report, 1)
    if (kind === 'tool-calls') throw withCounters(fail('format', 'the model answered with tool calls'), report, 1)
    if (kind === 'aborted') throw withCounters(fail('aborted', 'the model call finished with aborted'), report, 1)
    if (kind !== 'stop') throw withCounters(fail('empty', 'the model reply had an unknown finish state'), report, 1)
    if (text.trim() === '') throw withCounters(fail('empty', 'the model returned an empty reply'), report, 1)
    return withCounters({ text, finish: 'stop' }, report, 1)
  }

  const withCounters = (value, usage, calls = value.calls ?? 0) =>
    Object.assign(value, { calls, usage: addUsage(zeroUsage(), usage) })

  const call = async (options = {}) => {
    const result = await callOnce(options)
    if (result.finish !== 'max-tokens') return result
    // More output was not reserved. Do not buy a larger attempt, or repeat
    // the same truncated request with the same cap.
    const error = fail('truncated', 'the model reply was truncated at the organize output limit')
    error.truncated = true
    error.finish = 'max-tokens'
    throw withCounters(error, result.usage, result.calls)
  }

  /**
   * Resilient JSON generation: transient retries, one format repair call, and
   * parsed-object validation. Usage/counters ride on the thrown error too so a
   * failed plan can still report what was spent.
   */
  const generateJsonAttempts = async ({
    system,
    user,
    maxTokens = QUICK_MAX_TOKENS,
    deadlineMs,
    signal,
    model,
    attempts = 2,
    repairs = 1,
    phase = 'unknown',
    runId = null,
    itemId = null,
    candidateCount = null,
    assertCurrent,
    onDispatch,
    onAttempt,
    onRetry,
  } = {}) => {
    const startedAt = Date.now()
    const base = { phase, runId, itemId, candidateCount }
    const elapsed = () => Math.max(0, Date.now() - startedAt)
    const totals = { calls: 0, usage: zeroUsage() }
    let prompt = asString(user)
    let repairsLeft = Math.max(0, repairs)
    let lastError = null
    const limit = Math.max(1, Math.floor(attempts))
    for (let attempt = 0; attempt < limit; attempt += 1) {
      if (signal?.aborted === true) throw withCounters(fail('aborted', 'the run was cancelled'), totals.usage, totals.calls)
      if (attempt > 0) onRetry?.()
      emitLog({ ...base, event: 'attempt-start', attempt: attempt + 1, maxTokens, promptLength: prompt.length })
      let result
      try {
        result = await call({ system, user: prompt, maxTokens, deadlineMs, signal, model, assertCurrent, onDispatch, onAttempt, phase, runId })
      } catch (error) {
        if (error?.code !== 'organize-llm-failed') throw error
        totals.usage = addUsage(totals.usage, error.usage)
        totals.calls += error.calls ?? 0
        emitLog({
          ...base,
          event: 'attempt-error',
          attempt: attempt + 1,
          reason: error?.reason ?? 'error',
          code: error?.code ?? null,
          truncated: error?.truncated === true,
          finish: error?.finish ?? null,
          elapsedMs: elapsed(),
          calls: error?.calls ?? null,
        })
        if (!isRetryable(error, signal, phase)) {
          emitLog({
            ...base,
            event: 'failed',
            attempt: attempt + 1,
            reason: error?.reason ?? 'error',
            truncated: error?.truncated === true,
            elapsedMs: elapsed(),
            calls: totals.calls,
            usage: totals.usage,
          })
          throw withCounters(error, totals.usage, totals.calls)
        }
        lastError = error
        continue
      }
      totals.usage = addUsage(totals.usage, result.usage)
      totals.calls += result.calls
      emitLog({
        ...base,
        event: 'reply',
        attempt: attempt + 1,
        finish: result.finish ?? null,
        elapsedMs: elapsed(),
        calls: result.calls,
        usage: result.usage,
        shape: textShape(result.text),
      })
      let value
      try {
        value = parseReply(result.text)
      } catch (error) {
        emitLog({
          ...base,
          event: 'parse-failed',
          attempt: attempt + 1,
          elapsedMs: elapsed(),
          parse: parseErrorShape(error),
          shape: textShape(result.text),
          repairsLeft,
        })
        if (repairsLeft <= 0) {
          emitLog({
            ...base,
            event: 'failed',
            attempt: attempt + 1,
            reason: 'format',
            elapsedMs: elapsed(),
            calls: totals.calls,
            usage: totals.usage,
          })
          throw withCounters(fail('format', 'the model reply was not valid JSON'), totals.usage, totals.calls)
        }
        repairsLeft -= 1
        prompt = repairPrompt(asString(user), result.text)
        emitLog({ ...base, event: 'repair-scheduled', attempt: attempt + 1, promptLength: prompt.length })
        continue
      }
      emitLog({
        ...base,
        event: 'completed',
        attempt: attempt + 1,
        elapsedMs: elapsed(),
        calls: totals.calls,
        usage: totals.usage,
      })
      return { value, usage: totals.usage, calls: totals.calls }
    }
    if (lastError !== null) {
      emitLog({
        ...base,
        event: 'failed',
        reason: lastError?.reason ?? 'error',
        elapsedMs: elapsed(),
        calls: totals.calls,
        usage: totals.usage,
      })
      throw withCounters(lastError, totals.usage, totals.calls)
    }
    emitLog({ ...base, event: 'failed', reason: 'empty', elapsedMs: elapsed(), calls: totals.calls, usage: totals.usage })
    throw withCounters(fail('empty', 'the model produced no usable reply'), totals.usage, totals.calls)
  }

  const generateJson = async (options = {}) => {
    let retrying = false
    try {
      return await generateJsonAttempts({ ...options, onRetry: () => {
        if (retrying) return
        retrying = true
        options.onRetry?.(1)
      } })
    } catch (error) {
      options.onFailure?.(error)
      throw error
    } finally {
      if (retrying) options.onRetry?.(-1)
    }
  }

  /**
   * Deep-mode per-session summaries (spec §3.4.1): one at a time, one transient
   * retry per session, and the 20% gate measured against every candidate.
   */
  const summarize = async ({
    candidates,
    requests,
    reserve,
    model,
    signal,
    deadlineMs = ORGANIZE_SUMMARY_DEADLINE_MS,
    concurrency = ORGANIZE_CONCURRENCY,
    runId = null,
    assertCurrent,
    onAttempt,
    onRetry,
    onItem,
  } = {}) => {
    const list = Array.isArray(candidates) ? candidates : []
    const planned = requests ?? (list.length === 0 ? [] : planSummaries({
      candidates: list, modelInfo: await preflight(model, signal),
    }))
    const results = new Map()
    const failed = []
    const totals = { calls: 0, usage: zeroUsage() }
    let cursor = 0
    const worker = async () => {
      for (;;) {
        const index = cursor
        cursor += 1
        if (index >= list.length) return
        signal?.throwIfAborted()
        const candidate = list[index]
        let generated
        try {
          generated = await generateJson({
            ...planned[index],
            onDispatch: reserve?.(planned[index]),
            deadlineMs,
            signal,
            model,
            attempts: 2,
            phase: 'summary',
            runId,
            itemId: asString(candidate?.id),
            candidateCount: 1,
            assertCurrent,
            onAttempt,
            onRetry,
          })
        } catch (error) {
          signal?.throwIfAborted()
          if (error?.code !== 'organize-llm-failed') throw error
          totals.usage = addUsage(totals.usage, error.usage)
          totals.calls += error.calls ?? 0
          emitLog({
            phase: 'summary',
            runId,
            itemId: asString(candidate?.id),
            event: 'session-failed',
            reason: error?.reason ?? 'error',
            elapsedMs: null,
          })
          onItem?.(false)
          if (isTerminal(error)) throw withCounters(error, totals.usage, totals.calls)
          failed.push(asString(candidate?.id))
          continue
        }
        totals.usage = addUsage(totals.usage, generated.usage)
        totals.calls += generated.calls
        const summary = normalizeSummary(generated.value)
        onItem?.(summary !== null)
        if (summary === null) {
          // A JSON object without a usable summary body is a failed session, not
          // a run-level format error: the preview simply skips it.
          failed.push(asString(candidate?.id))
          continue
        }
        results.set(index, {
          sessionId: asString(candidate?.id),
          title: candidate?.title ?? null,
          cwd: candidate?.cwd ?? null,
          updatedAt: Number.isFinite(candidate?.updatedAt) ? candidate.updatedAt : 0,
          ...summary,
        })
      }
    }
    const poolSize = Math.max(1, Math.min(Math.floor(concurrency) || 1, list.length || 1))
    await Promise.all(Array.from({ length: poolSize }, () => worker()))
    const summaries = [...results.entries()].sort((left, right) => left[0] - right[0]).map(([, value]) => value)
    const rate = list.length === 0 ? 0 : failed.length / list.length
    return {
      summaries,
      failed: failed.slice().sort(),
      usage: totals.usage,
      calls: totals.calls,
      rate,
      tooManyFailures: rate > ORGANIZE_LIMITS.MAX_UNANALYZED_RATIO,
    }
  }

  /**
   * Cluster phase (spec §3.4.2/§3.4.3): one call normally, workspace chunks when
   * the assembled input exceeds the budget, second-level batches inside a
   * workspace when needed. Replies are merged deterministically.
   */
  const cluster = async ({
    doc,
    groups,
    logic,
    entries,
    requests,
    reserve,
    model,
    signal,
    deadlineMs = ORGANIZE_QUICK_DEADLINE_MS,
    runId = null,
    assertCurrent,
    onAttempt,
    onRetry,
    onItem,
    onTotal,
  } = {}) => {
    const planned = requests ?? planCluster({
      doc, groups, logic, entries: Array.isArray(entries) ? entries : [], modelInfo: await preflight(model, signal),
    })
    onTotal?.(planned.length > 1 ? planned.length : null)
    const outputs = []
    const totals = { calls: 0, usage: zeroUsage() }
    for (const request of planned) {
      const generated = await generateJson({
        ...request,
        onDispatch: reserve?.(request),
        deadlineMs,
        signal,
        model,
        attempts: 2,
        phase: 'cluster',
        runId,
        assertCurrent,
        onAttempt,
        onRetry,
      })
      onItem?.(true)
      totals.usage = addUsage(totals.usage, generated.usage)
      totals.calls += generated.calls
      outputs.push(generated.value)
    }
    emitLog({
      phase: 'cluster',
      runId,
      event: 'completed',
      chunks: planned.length,
      calls: totals.calls,
      usage: totals.usage,
    })
    const merged = mergeClusterOutputs(outputs)
    return {
      raw: { groups: merged.groups, assignments: merged.assignments, unassigned: merged.unassigned },
      warnings: merged.warnings,
      usage: totals.usage,
      calls: totals.calls,
      chunks: planned.length,
    }
  }

  const preflight = async (model, signal) => {
    const timeout = AbortSignal.timeout(ORGANIZE_SUMMARY_DEADLINE_MS)
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout
    const target = model ?? (await probeLlm(getService)).model
    if (!target) throw coded(409, 'organize-unavailable', { reason: 'no-model' })
    const { provider, model: id, reasoningEffort } = target
    const selection = { provider, model: id, ...(reasoningEffort === undefined ? {} : { reasoningEffort }) }
    let modelInfo
    try {
      // Capture planning metadata from the exact route without dispatch or
      // passing any session data. Paid calls independently bind and recheck.
      combined.throwIfAborted()
      await getService('llm').prepareCall(selection, combined, (controls, boundInfo) => {
        modelInfo = nativeBudgetInfo(boundInfo)
        return controls
      })
      combined.throwIfAborted()
    } catch (error) {
      signal?.throwIfAborted()
      const mapped = mapThrown(error)
      if (isBudgetError(mapped)) throw mapped
      throw fail(mapped.reason ?? 'error', 'the selected model could not be prepared')
    }
    if (!modelInfo) throw budgetUnavailable()
    return modelInfo
  }

  return {
    probe: () => probeLlm(getService), call, generateJson, summarize, cluster, preflight,
    planQuick, planSummaries, planCluster,
  }
}

/* ------------------------------------------------------------- internals */

const mapThrown = (error) => {
  const name = asString(error?.name)
  if (name === 'TimeoutError') return fail('timeout', 'the model call timed out')
  if (name === 'AbortError') return fail('timeout', 'the model call was aborted')
  if (isBudgetError(error)) return error
  const code = asString(error?.code).toUpperCase()
  if (code === 'INVALID_MODEL_CONTEXT' || code === 'INVALID_MODEL_MAX_TOKENS') return budgetUnavailable()
  // A bodyless size rejection can arrive as INVALID_REQUEST with only the
  // numeric HTTP status carrying its meaning. Do not infer size from text.
  if (error?.status === 413 || code === 'HTTP_413'
    || code === 'CONTEXT_LENGTH_EXCEEDED' || code === 'CONTEXT_WINDOW_EXCEEDED' || code === 'PROMPT_TOO_LONG') {
    return budgetExceeded()
  }
  return fail(reasonOfFailure(error), 'the model adapter failed')
}

const extractFirstJsonObject = (text) => {
  const source = asString(text)
  for (let start = source.indexOf('{'); start !== -1; start = source.indexOf('{', start + 1)) {
    let depth = 0
    let inString = false
    let escaped = false
    for (let index = start; index < source.length; index += 1) {
      const character = source[index]
      if (inString) {
        if (escaped) escaped = false
        else if (character === '\\') escaped = true
        else if (character === '"') inString = false
        continue
      }
      if (character === '"') {
        inString = true
      } else if (character === '{') {
        depth += 1
      } else if (character === '}') {
        depth -= 1
        if (depth === 0) return source.slice(start, index + 1)
      }
    }
  }
  return null
}

const parseReply = (text) => {
  let body = asString(text).trim()
  const fenced = /^```[^\n]*\r?\n([\s\S]*?)\r?\n?```$/.exec(body)
  if (fenced !== null) body = fenced[1].trim()
  const parseObject = (candidate) => {
    const parsed = JSON.parse(candidate)
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('format')
    return parsed
  }
  try {
    return parseObject(body)
  } catch (error) {
    // Models often wrap a valid object in prose instead of returning it alone.
    // Recover the first balanced object before spending another repair call.
    const extracted = extractFirstJsonObject(body)
    if (extracted !== null) return parseObject(extracted)
    throw error
  }
}

const repairPrompt = (original, raw) =>
  [
    original,
    '',
    'Your previous reply was:',
    '<<<',
    asString(raw).slice(0, 4000),
    '>>>',
    'That reply was not one valid JSON object matching the required schema.',
    'Reply again with ONE JSON object only: no markdown fences, no prose.',
  ].join('\n')

const normalizeSummary = (value) => {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
  const summary = [...foldWhitespace(value.summary)].slice(0, SUMMARY_CHAR_LIMIT).join('')
  if (summary === '') return null
  const topics = Array.isArray(value.topics)
    ? value.topics
        .filter((topic) => typeof topic === 'string')
        .map((topic) => [...foldWhitespace(topic)].slice(0, SUMMARY_TOPIC_CHAR_LIMIT).join(''))
        .filter((topic) => topic !== '')
        .slice(0, 4)
    : []
  const field = (input) => [...foldWhitespace(input)].slice(0, SUMMARY_FIELD_CHAR_LIMIT).join('')
  return {
    summary,
    project: field(value.project),
    stage: field(value.stage),
    topics,
    workItem: field(value.workItem),
  }
}
