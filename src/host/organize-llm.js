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
import {
  deadlineForOutput,
  effectiveBatchSize,
  FIRST_TEXT_LIMIT,
  ORGANIZE_CONCURRENCY,
  ORGANIZE_LIMITS,
  QUICK_BATCH_SIZE,
  QUICK_MAX_TOKENS,
  resolvePhaseOutputCap,
  SUMMARY_MAX_TOKENS,
} from '../core/organize-limits.js'
import { promptGroups } from '../core/organize-plan.js'
import {
  QUICK_SYSTEM_PROMPT,
  SUMMARY_SYSTEM_PROMPT,
  buildClusterInput,
  buildQuickInput,
  buildSummaryInput,
  clusterEntryId,
  logicForBatch,
  mergeClusterOutputs,
  nonEmptyGroupId,
  workspaceBuckets,
} from '../core/organize-prompt.js'
import {
  SUMMARY_CHAR_LIMIT,
  addUsage,
  collectUsage,
  isRetryable,
  isTerminal,
  isTokenCount,
  normalizeSummary,
  parseReply,
  reasonOfFailure,
  repairPrompt,
  zeroUsage,
} from '../core/organize-reply.js'
import { ORGANIZE_QUICK_DEADLINE_MS, ORGANIZE_SUMMARY_DEADLINE_MS } from './constants.js'
import { budgetExceeded, budgetUnavailable, createOrganizeBudget, isBudgetError } from './organize-budget.js'
import { runConcurrentPool } from './organize-pool.js'
import { diagnosticField, emitOrganizeEvent, logOrganizePreflight } from './organize-run-diagnostics.js'

export {
  QUICK_SYSTEM_PROMPT,
  SUMMARY_CHAR_LIMIT,
  SUMMARY_SYSTEM_PROMPT,
  buildClusterInput,
  buildQuickInput,
  buildSummaryInput,
  mergeClusterOutputs,
}

/* --------------------------------------------------------------- helpers */

const coded = (status, code, extra = {}) =>
  Object.assign(new Error(extra.message ?? code), { status, code }, extra)

const asString = (value) => (typeof value === 'string' ? value : '')

const STREAM_FINISHES = new Set(['stop', 'max-tokens', 'error', 'aborted', 'tool-calls'])
const stopSource = (error) => error.reason === 'aborted' ? 'abort-signal' : 'deadline'

const isAuthoritativeFailure = (error) => isTerminal(error) || isBudgetError(error)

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

/* ------------------------------------------------------------ the seam */

/**
 * Build the LLM seam over one Cordis service getter.
 *
 * @param {{getService: (name: string) => any}} options
 */
export const createOrganizeLlm = ({ getService, log = () => {} } = {}) => {
  const budget = createOrganizeBudget({ getService })
  const limitsOf = (modelInfo, requestedMaxOutputTokens) => budget.limitsOf({ modelInfo, requestedMaxOutputTokens })
  const requestOf = (limits, system, user, candidateCount, phaseMaxTokens) => ({
    system, user, candidateCount, phaseMaxTokens, ...budget.assertFits({ limits, system, user }),
  })

  const planQuick = ({ doc, candidates, logic, modelInfo, reasoningEffort, batchSize = QUICK_BATCH_SIZE, scopeTimeBuckets }) => {
    const groups = promptGroups(doc)
    const phaseMaxTokens = resolvePhaseOutputCap({ phase: 'quick', reasoningEffort, modelInfo })
    const limits = limitsOf(modelInfo, phaseMaxTokens)
    const expanded = phaseMaxTokens > QUICK_MAX_TOKENS
    const maxItems = expanded
      ? effectiveBatchSize({ maxTokens: limits.maxTokens, reasoningEffort, expanded, maxItems: batchSize })
      : Math.min(QUICK_BATCH_SIZE, batchSize)
    return planInOrder(candidates, (batch) => requestOf(limits, QUICK_SYSTEM_PROMPT,
      buildQuickInput({ groups, candidates: batch, logic: logicForBatch(logic, batch, (entry) => entry.id, scopeTimeBuckets) }),
      batch.length, phaseMaxTokens), maxItems)
  }

  const planSummaries = ({ candidates, modelInfo, reasoningEffort }) => {
    const phaseMaxTokens = resolvePhaseOutputCap({ phase: 'summary', reasoningEffort, modelInfo })
    const limits = limitsOf(modelInfo, phaseMaxTokens)
    return candidates.map((candidate) => {
      const render = (length) => requestOf(limits, SUMMARY_SYSTEM_PROMPT, buildSummaryInput(candidate, length), 1, phaseMaxTokens)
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

  const planCluster = ({ doc, groups = promptGroups(doc), logic, entries, modelInfo, reasoningEffort, batchSize = QUICK_BATCH_SIZE, scopeTimeBuckets }) => {
    const phaseMaxTokens = resolvePhaseOutputCap({ phase: 'cluster', reasoningEffort, modelInfo })
    const limits = limitsOf(modelInfo, phaseMaxTokens)
    const expanded = phaseMaxTokens > QUICK_MAX_TOKENS
    const maxItems = effectiveBatchSize({ maxTokens: limits.maxTokens, reasoningEffort, expanded, maxItems: batchSize })
    const render = (batch) => ({
      ...requestOf(limits, QUICK_SYSTEM_PROMPT,
        buildClusterInput({ groups, logic: logicForBatch(logic, batch, clusterEntryId, scopeTimeBuckets), entries: batch }),
        batch.length, phaseMaxTokens),
      sessionIds: batch.map(clusterEntryId),
    })
    if (entries.length > maxItems) {
      return planInOrder([...workspaceBuckets(entries)].flat(), render, maxItems)
    }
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

  const emitLog = (event) => emitOrganizeEvent(log, event)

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
    const message = asString(diagnosticField(error, 'message'))
    const number = (pattern) => {
      const match = message.match(pattern)
      return match === null ? null : Number(match[1])
    }
    return {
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
    system, user, maxTokens = QUICK_MAX_TOKENS, phaseMaxTokens, deadlineMs, signal, model, assertCurrent, onDispatch, onAttempt,
    phase, runId, candidateCount, diagnostic,
  }) => {
    const source = (source, exception, details) => diagnostic?.emit('attempt-source', { ...details, source, exception })
    const rejectAt = (boundary, error, details) => {
      if (diagnostic) source(boundary, error, { ...details, code: diagnosticField(error, 'code'), reason: diagnosticField(error, 'reason') })
      throw error
    }
    if (signal?.aborted) rejectAt('abort-signal', fail('aborted', 'the run was cancelled'))
    const service = (() => {
      try {
        return getService('llm')
      } catch {
        return null
      }
    })()
    let canPrepare
    try {
      canPrepare = typeof service?.prepareCall === 'function'
    } catch (error) {
      rejectAt('llm-service', error)
    }
    if (!canPrepare) {
      rejectAt('llm-service', coded(409, 'organize-unavailable', { reason: 'no-llm', message: 'the host llm service is unavailable' }))
    }
    let target = model ?? null
    if (target === null || target === undefined) {
      let probe
      try {
        probe = await probeLlm(getService)
      } catch (error) {
        rejectAt('model-selection', error)
      }
      if (!probe.available) {
        rejectAt('model-selection', coded(409, 'organize-unavailable', {
          reason: probe.reason,
          message: 'the host has no usable provider/model selection',
        }))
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
    let boundInfo
    let boundLimits
    let bindFailure
    const resolvedPhaseMaxTokens = Number.isSafeInteger(phaseMaxTokens) && phaseMaxTokens > 0
      ? phaseMaxTokens
      : phase === 'summary' ? SUMMARY_MAX_TOKENS : QUICK_MAX_TOKENS
    const expanded = resolvedPhaseMaxTokens > QUICK_MAX_TOKENS
    const prepare = (legacyLow) => {
      fit = null
      boundInfo = boundLimits = bindFailure = undefined
      return service.prepareCall(config, combined, (controls, modelInfo) => {
        try {
          boundInfo = nativeBudgetInfo(modelInfo)
          boundLimits = limitsOf(boundInfo, maxTokens)
          if (phase === 'cluster' && candidateCount != null
            && candidateCount > effectiveBatchSize({ maxTokens: boundLimits.maxTokens, reasoningEffort: target.reasoningEffort, expanded })) {
            throw budgetExceeded()
          }
          fit = budget.assertFits({ limits: boundLimits, ...envelope })
          return { ...controls, maxTokens: fit.maxTokens, ...(legacyLow ? { reasoningEffort: 'low' } : {}) }
        } catch (error) {
          bindFailure = { error, source: boundInfo === undefined ? 'bound-metadata' : 'bound-budget' }
          throw error
        }
      })
    }
    const budgetDetails = () => ({
      modelConfig: config, contextWindow: boundInfo?.context.contextWindow, defaultMaxTokens: boundInfo?.defaultMaxTokens,
      inputBudget: boundLimits?.inputBudget, inputTokens: fit?.inputTokens,
    })
    const observePrepare = (error, stop) => {
      if (bindFailure) source(bindFailure.source, bindFailure.error, budgetDetails())
      if (!bindFailure || error !== bindFailure.error) source('prepare', error, budgetDetails())
      if (stop) source(stopSource(stop), stop)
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
      try {
        if (stop || target.explicit === true || error?.code !== 'UNSUPPORTED_REASONING_EFFORT') throw prepareFailure(error, stop)
      } finally {
        observePrepare(error, stop)
      }
      // Legacy route only: omit the unsupported low effort, but recheck
      // the complete request using the replacement handle's metadata.
      source('legacy-effort-fallback', undefined, budgetDetails())
      try {
        prepared = await prepare(false)
      } catch (fallbackError) {
        const fallbackStop = stopped()
        try {
          throw prepareFailure(fallbackError, fallbackStop)
        } finally {
          observePrepare(fallbackError, fallbackStop)
        }
      }
    }
    let options
    try {
      if (!fit || prepared?.config?.maxTokens !== fit.maxTokens || prepared.config.provider !== target.provider
        || prepared.config.model !== target.model || (target.explicit === true && target.reasoningEffort !== undefined
          && prepared.config.reasoningEffort !== target.reasoningEffort)) throw budgetUnavailable()
      const messages = [{
        id: randomUUID(), role: 'user', content: [{ type: 'text', text: envelope.user }], source: { kind: 'user' },
      }]
      options = { ...prepared.config, messages, system: envelope.system, signal: combined }
    } catch (error) {
      if (bindFailure) source(bindFailure.source, bindFailure.error, budgetDetails())
      source('bound-config', error, budgetDetails())
      throw error
    }
    const usage = collectUsage()
    let text = ''
    let finish = null
    let startedAt
    const bound = diagnostic && {
      ...budgetDetails(),
      boundMaxTokens: diagnosticField(options, 'maxTokens'),
      modelConfig: {
        provider: diagnosticField(options, 'provider'),
        model: diagnosticField(options, 'model'),
        reasoningEffort: diagnosticField(options, 'reasoningEffort'),
      },
    }
    let streamInvoked = false
    const reportDispatch = () => {
      if (!streamInvoked || !diagnostic || diagnostic.dispatched) return
      diagnostic.dispatched = true
      diagnostic.emit('dispatch', { ...bound, source: 'stream-dispatch' })
    }
    const drain = async () => {
      let rejection
      let boundary = 'stream-open'
      try {
        const stream = prepared.stream
        streamInvoked = typeof stream === 'function'
        const chunks = Reflect.apply(stream, prepared, [options])
        boundary = 'stream-iterate'
        for await (const chunk of chunks) {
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
      const elapsedMs = Math.max(0, Date.now() - startedAt)
      const stop = stopped(expiredAtSettlement)
      const callerAborted = stop?.reason === 'aborted'
      const observeSettlement = (kind, finishFailure) => {
        reportDispatch() // also covers synchronous open/iterator failures
        if (diagnostic) {
          if (rejection) source(boundary, rejection.error)
          // Cancellation can bypass the business finish read. SDK aborts
          // also leave failure unread, so only use plain data for these fields.
          if (callerAborted) kind = diagnosticField(finish, 'kind')
          if (kind === 'aborted' || (callerAborted && kind === 'error')) finishFailure = diagnosticField(finish, 'failure')
          diagnostic.emit('stream-settled', {
            ...bound, source: 'stream-finish',
            finish: finish === null ? 'missing' : STREAM_FINISHES.has(kind) ? kind : 'unknown',
            exception: finishFailure, elapsedMs, usage: report,
          })
          if (stop) source(stopSource(stop), stop)
        } else {
          emitLog({ phase, runId, event: 'stream-settled', elapsedMs, usage: report })
        }
      }
      if (callerAborted) {
        observeSettlement()
        throw withCounters(stop, report, 1)
      }
      let kind, problem, finishError, finishFailure
      try {
        kind = finish?.kind
        problem = rejection && mapThrown(rejection.error)
        if (kind === 'error') {
          finishFailure = finish.failure
          finishError = mapThrown(finishFailure)
        }
      } finally {
        observeSettlement(kind, finishFailure)
      }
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
      if (text.trim() === '') {
        source('reply-empty')
        throw withCounters(fail('empty', 'the model returned an empty reply'), report, 1)
      }
      return withCounters({ text, finish: 'stop' }, report, 1)
    }
    // Preparation can yield: the coordinator must authorize the exact moment
    // this prompt leaves the host, on every attempt. Never map a guard error
    // into a retryable transport failure or open a stream on a stopped signal.
    let guardSource = 'host-check'
    const observeAbort = diagnostic && (() => { guardSource = 'abort-signal' })
    try {
      const verify = await assertCurrent?.(observeAbort)
      if (typeof verify === 'function') verify()
    } catch (error) {
      source(guardSource, error, bound)
      throw error
    }
    const beforeDispatch = stopped()
    if (beforeDispatch) rejectAt(stopSource(beforeDispatch), beforeDispatch, bound)
    try {
      onDispatch?.(fit) // synchronous reservation, without counting as reported usage
    } catch (error) {
      source('dispatch-budget', error, bound)
      throw error
    }
    startedAt = Date.now()
    const draining = drain()
    reportDispatch()
    return draining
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
    phaseMaxTokens,
    deadlineMs,
    signal,
    model,
    attempts = 2,
    repairs = 1,
    phase = 'unknown',
    runId = null,
    candidateCount = null,
    workIndex,
    workTotal,
    assertCurrent,
    onDispatch,
    onAttempt,
    onRetry,
  } = {}) => {
    const startedAt = Date.now()
    const base = { phase, runId, candidateCount }
    const resolvedPhaseMaxTokens = Number.isSafeInteger(phaseMaxTokens) && phaseMaxTokens > 0
      ? phaseMaxTokens
      : phase === 'summary' ? SUMMARY_MAX_TOKENS : QUICK_MAX_TOKENS
    const elapsed = () => Math.max(0, Date.now() - startedAt)
    const totals = { calls: 0, usage: zeroUsage() }
    let prompt = asString(user)
    let repairsLeft = Math.max(0, repairs)
    let lastFailure = null
    const emitBase = (event, details) => emitLog({ ...base, ...details, event })
    let emitFinal = emitBase
    const limit = Math.max(1, Math.floor(attempts))
    for (let attempt = 0; attempt < limit; attempt += 1) {
      if (signal?.aborted === true) {
        const cancelled = fail('aborted', 'the run was cancelled')
        if (runId) emitLog({ ...base, event: 'failed', workIndex, workTotal, source: 'abort-signal',
          reason: 'aborted', calls: totals.calls, usage: totals.usage })
        throw withCounters(cancelled, totals.usage, totals.calls)
      }
      if (attempt > 0) onRetry?.()
      const scope = { ...base, attempt: attempt + 1 }
      if (runId) Object.assign(scope, {
        callId: randomUUID(), workIndex, workTotal, maxTokens,
        phaseMaxTokens: resolvedPhaseMaxTokens,
      })
      const emit = (event, details) => emitLog({ ...scope, ...details, event, dispatched: diagnostic?.dispatched })
      const diagnostic = runId ? { dispatched: false, emit } : undefined
      if (diagnostic) emitFinal = emit
      emit('attempt-start', { maxTokens, promptLength: prompt.length })
      let result
      try {
        result = await call({
          system, user: prompt, maxTokens, phaseMaxTokens: resolvedPhaseMaxTokens, deadlineMs, signal, model, assertCurrent, onDispatch, onAttempt, phase, runId, candidateCount, diagnostic,
        })
      } catch (error) {
        const code = error?.code
        const llmFailure = code === 'organize-llm-failed'
        if (llmFailure) {
          totals.usage = addUsage(totals.usage, error.usage)
          totals.calls += error.calls ?? 0
        }
        if (llmFailure || diagnostic) emit('attempt-error', {
          code: diagnosticField(error, 'code'),
          reason: diagnosticField(error, 'reason') ?? 'error',
          truncated: diagnosticField(error, 'truncated') === true,
          finish: diagnosticField(error, 'finish'),
          elapsedMs: elapsed(),
          calls: diagnosticField(error, 'calls'),
        })
        if (!llmFailure) throw error
        if (!isRetryable(error, signal, phase)) {
          emit('failed', {
            reason: diagnosticField(error, 'reason') ?? 'error',
            truncated: diagnosticField(error, 'truncated') === true,
            elapsedMs: elapsed(),
            calls: totals.calls,
            usage: totals.usage,
          })
          throw withCounters(error, totals.usage, totals.calls)
        }
        lastFailure = { error, emit: diagnostic ? emit : emitBase }
        continue
      }
      totals.usage = addUsage(totals.usage, result.usage)
      totals.calls += result.calls
      emit('reply', {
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
        emit('parse-failed', {
          ...(diagnostic ? { source: 'json-parse', exception: error } : {}),
          elapsedMs: elapsed(),
          parse: parseErrorShape(error),
          shape: textShape(result.text),
          repairsLeft,
        })
        if (repairsLeft <= 0) {
          emit('failed', {
            reason: 'format',
            elapsedMs: elapsed(),
            calls: totals.calls,
            usage: totals.usage,
          })
          throw withCounters(fail('format', 'the model reply was not valid JSON'), totals.usage, totals.calls)
        }
        repairsLeft -= 1
        prompt = repairPrompt(asString(user), result.text)
        emit('repair-scheduled', { ...(diagnostic ? { source: 'json-repair' } : {}), promptLength: prompt.length })
        continue
      }
      emit('completed', {
        elapsedMs: elapsed(),
        calls: totals.calls,
        usage: totals.usage,
      })
      return { value, usage: totals.usage, calls: totals.calls }
    }
    if (lastFailure !== null) {
      const { error, emit } = lastFailure
      emit('failed', {
        reason: diagnosticField(error, 'reason') ?? 'error',
        elapsedMs: elapsed(),
        calls: totals.calls,
        usage: totals.usage,
      })
      throw withCounters(error, totals.usage, totals.calls)
    }
    emitFinal('failed', { reason: 'empty', elapsedMs: elapsed(), calls: totals.calls, usage: totals.usage })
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
   * Wrap `assertCurrent` for a bounded worker pool: preserve caller-signal
   * `onAbort` + exact `signal.reason`, while converting sibling aborts into a
   * fresh zero-counter `fail('aborted')` so `generateJsonAttempts` never
   * double-counts or mutates `siblingSignal.reason` in place.
   */
  const wrapConcurrentCheck = ({ signal, siblingSignal, assertCurrent }) => async (onAbort) => {
    if (signal?.aborted) {
      onAbort?.()
      signal.throwIfAborted()
    }
    if (siblingSignal.aborted) {
      onAbort?.()
      throw fail('aborted', 'the run was cancelled')
    }
    const assertLive = await assertCurrent?.(onAbort)
    const verify = () => {
      if (signal?.aborted) {
        onAbort?.()
        signal.throwIfAborted()
      }
      if (siblingSignal.aborted) {
        onAbort?.()
        throw fail('aborted', 'the run was cancelled')
      }
      if (typeof assertLive === 'function') assertLive()
    }
    verify()
    return verify
  }

  /**
   * Deep-mode per-session summaries (spec §3.4.1): bounded worker pool with
   * one transient retry per session and the 20% gate measured against every
   * candidate.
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
    onActive,
    onAttempt,
    onRetry,
    onItem,
  } = {}) => {
    const list = Array.isArray(candidates) ? candidates : []
    const planned = requests ?? (list.length === 0 ? [] : planSummaries({
      candidates: list, modelInfo: await preflight(model, signal, runId), reasoningEffort: model?.reasoningEffort,
    }))
    const failed = []
    const totals = { calls: 0, usage: zeroUsage() }
    let checkCurrent
    const rawResults = await runConcurrentPool(list, {
      concurrency,
      signal,
      onActive,
      onResult: (generated, { index, item: candidate, signal: shared }) => {
        totals.usage = addUsage(totals.usage, generated.usage)
        totals.calls += generated.calls
        if (shared.aborted) return undefined
        const summary = normalizeSummary(generated.value)
        onItem?.(summary !== null)
        if (summary === null) {
          // A JSON object without a usable summary body is a failed session, not
          // a run-level format error: the preview simply skips it.
          if (runId) emitLog({
            phase: 'summary', runId, workIndex: index + 1, workTotal: list.length,
            event: 'session-failed', source: 'summary-validation', reason: 'format',
          })
          failed.push(asString(candidate?.id))
          return undefined
        }
        const groupId = nonEmptyGroupId(candidate?.groupId)
        return {
          sessionId: asString(candidate?.id),
          title: candidate?.title ?? null,
          cwd: candidate?.cwd ?? null,
          updatedAt: Number.isFinite(candidate?.updatedAt) ? candidate.updatedAt : 0,
          ...(groupId === null ? {} : { groupId }),
          ...summary,
        }
      },
      onError: (error, { index, item: candidate, siblingSignal, abort }) => {
        if (signal?.aborted) return
        if (siblingSignal.aborted) {
          if (error?.code === 'organize-llm-failed') {
            totals.usage = addUsage(totals.usage, error.usage)
            totals.calls += error.calls ?? 0
          }
          return
        }
        if (error?.code !== 'organize-llm-failed') {
          abort(error)
          return
        }
        totals.usage = addUsage(totals.usage, error.usage)
        totals.calls += error.calls ?? 0
        emitLog({
          phase: 'summary',
          runId,
          ...(runId ? { workIndex: index + 1, workTotal: list.length } : {}),
          event: 'session-failed',
          reason: diagnosticField(error, 'reason') ?? 'error',
          elapsedMs: null,
        })
        onItem?.(false)
        if (isTerminal(error)) {
          abort(error)
          return
        }
        failed.push(asString(candidate?.id))
        return 'continue'
      },
      mapAbortError: (fatal) =>
        fatal?.code === 'organize-llm-failed' ? withCounters(fatal, totals.usage, totals.calls) : fatal,
    }, (_candidate, { index, signal: shared, siblingSignal }) => {
      checkCurrent ??= wrapConcurrentCheck({ signal, siblingSignal, assertCurrent })
      const request = planned[index]
      const requestDeadline = deadlineMs === ORGANIZE_SUMMARY_DEADLINE_MS
        ? deadlineForOutput({ phase: 'summary', maxTokens: request.maxTokens, baseDeadlineMs: deadlineMs })
        : deadlineMs
      return generateJson({
        ...request,
        onDispatch: reserve?.(request),
        deadlineMs: requestDeadline,
        signal: shared,
        model,
        attempts: 2,
        phase: 'summary',
        runId,
        workIndex: index + 1,
        workTotal: list.length,
        candidateCount: 1,
        assertCurrent: checkCurrent,
        onAttempt,
        onRetry,
      })
    })
    const summaries = rawResults.filter((value) => value !== undefined)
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
   * Cluster phase: bounded concurrent worker pool planned against both the
   * input and output budgets. Merge deterministically by batch index only
   * when every planned batch has completed.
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
    concurrency = ORGANIZE_CONCURRENCY,
    runId = null,
    assertCurrent,
    onActive,
    onAttempt,
    onRetry,
    onItem,
    onTotal,
  } = {}) => {
    const planned = requests ?? planCluster({
      doc, groups, logic, entries: Array.isArray(entries) ? entries : [],
      modelInfo: await preflight(model, signal, runId), reasoningEffort: model?.reasoningEffort,
    })
    onTotal?.(planned.length > 1 ? planned.length : null)
    const totals = { calls: 0, usage: zeroUsage() }
    let checkCurrent
    const outputs = await runConcurrentPool(planned, {
      concurrency,
      signal,
      onActive,
      onResult: (generated, { signal: shared }) => {
        totals.usage = addUsage(totals.usage, generated.usage)
        totals.calls += generated.calls
        if (shared.aborted) return undefined
        onItem?.(true)
        return generated.value
      },
      onError: (error, { abort }) => {
        if (signal?.aborted) return
        if (error?.code === 'organize-llm-failed') {
          totals.usage = addUsage(totals.usage, error.usage)
          totals.calls += error.calls ?? 0
        }
        abort(error)
      },
      mapAbortError: (fatal) =>
        fatal?.code === 'organize-llm-failed' ? withCounters(fatal, totals.usage, totals.calls) : fatal,
    }, (request, { index, signal: shared, siblingSignal, abort }) => {
      checkCurrent ??= wrapConcurrentCheck({ signal, siblingSignal, assertCurrent })
      const requestDeadline = deadlineMs === ORGANIZE_QUICK_DEADLINE_MS
        ? deadlineForOutput({ phase: 'cluster', maxTokens: request.maxTokens, baseDeadlineMs: deadlineMs })
        : deadlineMs
      return generateJson({
        ...request,
        onDispatch: reserve?.(request),
        deadlineMs: requestDeadline,
        signal: shared,
        model,
        attempts: 2,
        phase: 'cluster',
        runId,
        workIndex: index + 1,
        workTotal: planned.length,
        assertCurrent: checkCurrent,
        onFailure: abort,
        onAttempt,
        onRetry,
      })
    })
    emitLog({
      phase: 'cluster',
      runId,
      event: 'completed',
      chunks: planned.length,
      calls: totals.calls,
      usage: totals.usage,
    })
    const merged = mergeClusterOutputs(outputs, planned.length > 1 ? {
      sessionIdsByBatch: planned.map((request) => request.sessionIds),
      existingGroups: doc?.groups ?? groups,
    } : undefined)
    return {
      raw: { groups: merged.groups, assignments: merged.assignments, unassigned: merged.unassigned },
      warnings: merged.warnings,
      usage: totals.usage,
      calls: totals.calls,
      chunks: planned.length,
    }
  }

  const preflight = async (model, signal, runId) => {
    const observe = (source, details, error) => logOrganizePreflight(log, runId, source, details, error)
    const timeout = AbortSignal.timeout(ORGANIZE_SUMMARY_DEADLINE_MS)
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout
    let target = model
    if (target == null) {
      try {
        target = (await probeLlm(getService)).model
      } catch (error) {
        observe('preflight-selection', { exception: error }, error)
        throw error
      }
    }
    if (!target) {
      const error = coded(409, 'organize-unavailable', { reason: 'no-model' })
      observe('preflight-selection', {}, error)
      throw error
    }
    const { provider, model: id, reasoningEffort } = target
    const selection = { provider, model: id, ...(reasoningEffort === undefined ? {} : { reasoningEffort }) }
    let source = 'preflight-host-check'
    let modelInfo
    let prepared
    let metadataFailure
    try {
      // Capture planning metadata from the exact route without dispatch or
      // passing any session data. Paid calls independently bind and recheck.
      combined.throwIfAborted()
      source = 'preflight-llm-service'
      const service = getService('llm')
      if (service != null) source = 'preflight-prepare'
      prepared = await service.prepareCall(selection, combined, (controls, boundInfo) => {
        try {
          modelInfo = nativeBudgetInfo(boundInfo)
        } catch (error) {
          metadataFailure = { error }
          throw error
        }
        return controls
      })
      source = 'preflight-host-check'
      combined.throwIfAborted()
    } catch (error) {
      let outcome
      let callerAbort
      try {
        try {
          signal?.throwIfAborted()
        } catch (reason) {
          callerAbort = { reason }
          throw reason
        }
        const mapped = mapThrown(error)
        outcome = isBudgetError(mapped) ? mapped : fail(mapped.reason ?? 'error', 'the selected model could not be prepared')
      } finally {
        if (metadataFailure && metadataFailure.error !== error) {
          observe('preflight-metadata', { modelConfig: selection, exception: metadataFailure.error })
        }
        const boundary = metadataFailure && metadataFailure.error === error ? 'preflight-metadata' : source
        observe(boundary, { modelConfig: selection, exception: error }, outcome)
        // This boundary is the combined signal check. The existing caller
        // check above distinguishes caller cancellation from the local deadline.
        if (runId && (callerAbort || source === 'preflight-host-check')) {
          observe(callerAbort ? 'abort-signal' : 'deadline', {
            modelConfig: selection, exception: callerAbort ? callerAbort.reason : error,
          }, outcome)
        }
      }
      throw outcome
    }
    if (!modelInfo) {
      const error = budgetUnavailable()
      observe('preflight-metadata', { modelConfig: selection, exception: metadataFailure?.error }, error)
      throw error
    }
    if (runId) observe('preflight-metadata', {
      modelConfig: diagnosticField(prepared, 'config') ?? selection,
      contextWindow: modelInfo.context.contextWindow, defaultMaxTokens: modelInfo.defaultMaxTokens,
    })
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
