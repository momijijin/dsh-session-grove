/**
 * Auto-organize numeric limits (spec §3.3, §3.4, §3.5, §3.9, §3.12).
 *
 * Single source of truth shared by the pure organize modules and the host
 * half: the prompt budget, the preview hint and the token estimate must agree
 * on one number. Limits are a compile-time contract, not runtime config, so
 * the exported table is frozen.
 */
import { MAX_GROUP_NAME } from '../shared/constants.js'

/** Fast mode refuses more candidates than this (409 organize-too-large). */
const QUICK_MAX_CANDIDATES = 120

/** Fast-mode assembled prompt budget in estimated tokens (409 too-large). */
const QUICK_INPUT_TOKEN_LIMIT = 32000

/** Deep cluster input budget per chunk in estimated tokens. */
const DEEP_CLUSTER_INPUT_TOKEN_LIMIT = 32000

/** Prompt rule 4: at most 8 new groups; preview only hints when exceeded. */
const MAX_NEW_GROUPS = 8

/** Group names are truncated to the shared domain limit (spec §3.5 rule 3). */
const MAX_GROUP_NAME_LENGTH = MAX_GROUP_NAME

/** Live first human message is folded and truncated to this many chars. */
const FIRST_TEXT_LIMIT = 600

/** `turnOutline` prompt preview limit (cold sessions and degraded live). */
const OUTLINE_PROMPT_LIMIT = 50

/** `turnOutline` response preview limit (head/tail summaries). */
const OUTLINE_RESPONSE_LIMIT = 120

/** Per-session summary output cap. */
const SUMMARY_MAX_TOKENS = 320

/** Fast mode output cap, and the retry cap after a max-tokens finish. */
const QUICK_MAX_TOKENS = 8192
const QUICK_MAX_TOKENS_RETRY = 8192

/** Fast-mode candidates per LLM call; keeps one completion from carrying the
 * whole catalog and bounds hidden reasoning per call. */
const QUICK_BATCH_SIZE = 16
const QUICK_BATCH_CONCURRENCY = 2

/** Second confirmation gate for estimated runs above this many tokens. */
const CONFIRM_TOKEN_LIMIT = 100000

/** Deep summary failures above this ratio abort the run (denominator: candidates). */
const MAX_UNANALYZED_RATIO = 0.2

/** Time estimate assumption: output token throughput. */
const OUTPUT_TOKENS_PER_SECOND = 40

/** Deep per-session summaries run one at a time (also the estimate default). */
const ORGANIZE_CONCURRENCY = 1

/** Default user-facing organize concurrency on setup Page 1. */
const ORGANIZE_DEFAULT_CONCURRENCY = 3

/** Upper bound for user-selected concurrent organize model requests. */
const MAX_ORGANIZE_CONCURRENCY = 8

/** Cross-window organize lock: stale after 60s without a heartbeat. */
const LOCK_TTL_MS = 60000

/** Lock heartbeat period. */
const LOCK_HEARTBEAT_MS = 5000

/** Acquire write-then-read jitter window (50ms + rand(0, 50)ms). */
const LOCK_ACQUIRE_JITTER_MS = 50

const ORGANIZE_LIMITS = Object.freeze({
  QUICK_MAX_CANDIDATES,
  QUICK_INPUT_TOKEN_LIMIT,
  DEEP_CLUSTER_INPUT_TOKEN_LIMIT,
  MAX_NEW_GROUPS,
  MAX_GROUP_NAME_LENGTH,
  FIRST_TEXT_LIMIT,
  OUTLINE_PROMPT_LIMIT,
  OUTLINE_RESPONSE_LIMIT,
  SUMMARY_MAX_TOKENS,
  QUICK_MAX_TOKENS,
  QUICK_MAX_TOKENS_RETRY,
  QUICK_BATCH_SIZE,
  QUICK_BATCH_CONCURRENCY,
  CONFIRM_TOKEN_LIMIT,
  MAX_UNANALYZED_RATIO,
  OUTPUT_TOKENS_PER_SECOND,
  ORGANIZE_CONCURRENCY,
  ORGANIZE_DEFAULT_CONCURRENCY,
  MAX_ORGANIZE_CONCURRENCY,
  LOCK_TTL_MS,
  LOCK_HEARTBEAT_MS,
  LOCK_ACQUIRE_JITTER_MS,
})

const positiveInt = (value) => Number.isSafeInteger(value) && value > 0

/** Output-budget and batching profiles per normalized reasoning tier. */
const REASONING_OUTPUT_PROFILES = Object.freeze({
  none: Object.freeze({
    summaryMaxTokens: SUMMARY_MAX_TOKENS,
    clusterMaxTokens: QUICK_MAX_TOKENS,
    clusterTokensPerCandidate: 512,
    maxBatchSize: QUICK_BATCH_SIZE,
  }),
  low: Object.freeze({
    summaryMaxTokens: 2048,
    clusterMaxTokens: 16384,
    clusterTokensPerCandidate: 2048,
    maxBatchSize: 8,
  }),
  medium: Object.freeze({
    summaryMaxTokens: 4096,
    clusterMaxTokens: 32768,
    clusterTokensPerCandidate: 3072,
    maxBatchSize: 8,
  }),
  high: Object.freeze({
    summaryMaxTokens: 4096,
    clusterMaxTokens: 65536,
    clusterTokensPerCandidate: 4096,
    maxBatchSize: 8,
  }),
})

const SUMMARY_MAX_DEADLINE_MS = 180000
const CLUSTER_MAX_DEADLINE_MS = 360000

/** Classify a provider-neutral reasoning effort string into a budget tier. */
const reasoningTierOf = (reasoningEffort) => {
  const value = typeof reasoningEffort === 'string' ? reasoningEffort.trim().toLowerCase() : ''
  if (value === '' || value === 'none' || value === 'off' || value === 'disabled' || value === '0') return 'none'
  if (value === 'low' || value === 'minimal') return 'low'
  if (value === 'high' || value === 'max' || value === 'xhigh' || value === 'maximum') return 'high'
  return 'medium'
}

/**
 * Resolve the stage output ceiling (`phaseMaxTokens`) before model clamping.
 *
 * Reasoning expansion activates only when reasoning is active AND the model
 * advertises output capacity strictly above `QUICK_MAX_TOKENS` (8,192) with a
 * positive context window, keeping non-reasoning and 8k-output models intact
 * while preserving `phaseMaxTokens >= maxTokens >= boundMaxTokens`.
 */
const resolvePhaseOutputCap = ({ phase, reasoningEffort, modelInfo } = {}) => {
  const baseCap = phase === 'summary' ? SUMMARY_MAX_TOKENS : QUICK_MAX_TOKENS
  const tier = reasoningTierOf(reasoningEffort)
  const outputBasis = modelInfo?.outputLimit ?? modelInfo?.defaultMaxTokens
  const contextWindow = modelInfo?.context?.contextWindow
  if (tier === 'none' || !positiveInt(outputBasis) || outputBasis <= QUICK_MAX_TOKENS || !positiveInt(contextWindow)) {
    return baseCap
  }
  const profile = REASONING_OUTPUT_PROFILES[tier]
  const tierTarget = phase === 'summary' ? profile.summaryMaxTokens : profile.clusterMaxTokens
  const margin = Math.min(1024, Math.ceil(contextWindow / 10))
  const halfAvailable = Math.floor(Math.max(0, contextWindow - margin) / 2)
  return Math.max(baseCap, Math.min(tierTarget, halfAvailable))
}

/** Resolve the maximum candidate batch size allowed for an output ceiling. */
const effectiveBatchSize = ({ maxTokens, reasoningEffort, expanded = false, maxItems = QUICK_BATCH_SIZE } = {}) => {
  const userCap = positiveInt(maxItems) ? Math.min(QUICK_BATCH_SIZE, maxItems) : QUICK_BATCH_SIZE
  const tokens = Number.isFinite(maxTokens) && maxTokens > 0 ? maxTokens : 0
  if (expanded !== true) {
    return Math.min(userCap, Math.max(1, Math.floor(tokens / 512)))
  }
  const profile = REASONING_OUTPUT_PROFILES[reasoningTierOf(reasoningEffort)]
  const byBudget = Math.max(1, Math.floor(tokens / profile.clusterTokensPerCandidate))
  return Math.min(userCap, profile.maxBatchSize, byBudget)
}

/** Scale the per-call deadline boundedly when output ceiling exceeds legacy cap. */
const deadlineForOutput = ({ phase, maxTokens, baseDeadlineMs } = {}) => {
  const baseCap = phase === 'summary' ? SUMMARY_MAX_TOKENS : QUICK_MAX_TOKENS
  if (!Number.isFinite(maxTokens) || maxTokens <= baseCap) return baseDeadlineMs
  if (phase === 'summary') {
    return Math.min(SUMMARY_MAX_DEADLINE_MS, Math.max(baseDeadlineMs, Math.ceil(maxTokens / 60) * 1000))
  }
  return Math.min(CLUSTER_MAX_DEADLINE_MS, Math.max(baseDeadlineMs, Math.ceil(maxTokens / 160) * 1000))
}

// Re-export form (not inline declarations) so the Step 2 host wiring can consume
// the numeric contract without tripping the dead-export guard before it lands
// (same pattern as `search.js` / `archive-drop.js`).
export {
  QUICK_MAX_CANDIDATES,
  QUICK_INPUT_TOKEN_LIMIT,
  DEEP_CLUSTER_INPUT_TOKEN_LIMIT,
  MAX_NEW_GROUPS,
  MAX_GROUP_NAME_LENGTH,
  FIRST_TEXT_LIMIT,
  OUTLINE_PROMPT_LIMIT,
  OUTLINE_RESPONSE_LIMIT,
  SUMMARY_MAX_TOKENS,
  QUICK_MAX_TOKENS,
  QUICK_MAX_TOKENS_RETRY,
  QUICK_BATCH_SIZE,
  QUICK_BATCH_CONCURRENCY,
  CONFIRM_TOKEN_LIMIT,
  MAX_UNANALYZED_RATIO,
  OUTPUT_TOKENS_PER_SECOND,
  ORGANIZE_CONCURRENCY,
  ORGANIZE_DEFAULT_CONCURRENCY,
  MAX_ORGANIZE_CONCURRENCY,
  LOCK_TTL_MS,
  LOCK_HEARTBEAT_MS,
  LOCK_ACQUIRE_JITTER_MS,
  ORGANIZE_LIMITS,
  REASONING_OUTPUT_PROFILES,
  reasoningTierOf,
  resolvePhaseOutputCap,
  effectiveBatchSize,
  deadlineForOutput,
}
