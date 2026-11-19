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
  LOCK_TTL_MS,
  LOCK_HEARTBEAT_MS,
  LOCK_ACQUIRE_JITTER_MS,
})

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
  LOCK_TTL_MS,
  LOCK_HEARTBEAT_MS,
  LOCK_ACQUIRE_JITTER_MS,
  ORGANIZE_LIMITS,
}
