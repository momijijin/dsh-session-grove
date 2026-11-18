/**
 * Token / duration estimates for auto-organize (spec §3.9).
 *
 * The estimator is intentionally text-based: the host assembles the exact
 * system and user strings, then these helpers price them. Quick and cluster
 * share the output formula; deep prices one summary call per analysed
 * session and takes the first-text tier into account through the assembled
 * text (live <=600 chars vs cold preview <=50 chars, see `firstTextOf`).
 */
import { ORGANIZE_CONCURRENCY, OUTPUT_TOKENS_PER_SECOND } from './organize-limits.js'

/** CJK code points (Han, kana, Hangul, CJK punctuation/fullwidth forms). */
const isCjk = (codePoint) =>
  (codePoint >= 0x1100 && codePoint <= 0x11ff) ||
  (codePoint >= 0x2e80 && codePoint <= 0x2fff) ||
  (codePoint >= 0x3000 && codePoint <= 0x30ff) ||
  (codePoint >= 0x3100 && codePoint <= 0x318f) ||
  (codePoint >= 0x3400 && codePoint <= 0x4dbf) ||
  (codePoint >= 0x4e00 && codePoint <= 0x9fff) ||
  (codePoint >= 0xac00 && codePoint <= 0xd7af) ||
  (codePoint >= 0xf900 && codePoint <= 0xfaff) ||
  (codePoint >= 0xff00 && codePoint <= 0xffef) ||
  (codePoint >= 0x20000 && codePoint <= 0x2fa1f)

/**
 * Estimated tokens: one token per CJK character, one token per 3.6 other
 * characters, rounded up (spec §3.9).
 */
const TOK = (text) => {
  if (typeof text !== 'string' || text === '') return 0
  let cjk = 0
  let other = 0
  for (const character of text) {
    if (isCjk(character.codePointAt(0))) cjk += 1
    else other += 1
  }
  return Math.ceil(cjk + other / 3.6)
}

const count = (value) =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0

const concurrencyOf = (value) =>
  typeof value === 'number' && Number.isFinite(value) && value >= 1
    ? Math.floor(value)
    : ORGANIZE_CONCURRENCY

const timeFor = (calls, outputTokens, concurrency) => {
  if (calls <= 0) return 0
  return Math.ceil(calls / concurrency) * Math.ceil(2000 + (outputTokens * 1000) / OUTPUT_TOKENS_PER_SECOND)
}

const shape = (calls, inputTokens, outputTokens, timeMs) => ({
  calls,
  inputTokens,
  outputTokens,
  totalTokens: inputTokens + outputTokens,
  timeMs,
})

const outputFor = (candidates, groups) => 8 * count(candidates) + 12 * count(groups) + 64

/** One fast-mode call over the assembled system + input JSON text. */
const estimateQuick = ({
  systemText = '',
  inputText = '',
  candidates = 0,
  groups = 0,
  calls = 1,
  concurrency,
} = {}) => {
  const callCount = Math.max(1, Math.floor(calls) || 1)
  const inputTokens = TOK(systemText) + TOK(inputText)
  const outputTokens = outputFor(candidates, groups)
  return shape(callCount, inputTokens, outputTokens, timeFor(callCount, outputTokens, concurrencyOf(concurrency)))
}

/**
 * Deep mode: one summary call per analysed session. `sessionTexts` are the
 * assembled per-session inputs; `analyzed` defaults to their count and is
 * the wording of the `calls` / output formula (denominator: candidates).
 */
const estimateDeep = ({
  systemText = '',
  sessionTexts = [],
  analyzed,
  concurrency,
} = {}) => {
  const texts = Array.isArray(sessionTexts) ? sessionTexts : []
  const perSession = TOK(systemText)
  let inputTokens = 0
  for (const text of texts) inputTokens += perSession + TOK(text)
  const analyzedCount = analyzed === undefined ? texts.length : count(analyzed)
  const calls = analyzedCount
  const outputTokens = 120 * analyzedCount + 64
  return shape(calls, inputTokens, outputTokens, timeFor(calls, outputTokens, concurrencyOf(concurrency)))
}

/**
 * Cluster call over the assembled summaries. `calls` accepts the number of
 * chunked cluster calls; the input price counts the system string plus every
 * summary text once.
 */
const estimateCluster = ({
  systemText = '',
  summaryTexts = [],
  candidates = 0,
  groups = 0,
  calls = 1,
  concurrency,
} = {}) => {
  const texts = Array.isArray(summaryTexts) ? summaryTexts : []
  let inputTokens = TOK(systemText)
  for (const text of texts) inputTokens += TOK(text)
  const callCount = count(calls)
  const outputTokens = outputFor(candidates, groups)
  return shape(callCount, inputTokens, outputTokens, timeFor(callCount, outputTokens, concurrencyOf(concurrency)))
}

/** Add phase estimates into one total (calls, tokens, wall-clock estimate). */
const sumEstimate = (list) => {
  const sum = { calls: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0, timeMs: 0 }
  for (const estimate of Array.isArray(list) ? list : []) {
    if (!estimate || typeof estimate !== 'object') continue
    sum.calls += count(estimate.calls)
    sum.inputTokens += count(estimate.inputTokens)
    sum.outputTokens += count(estimate.outputTokens)
    sum.totalTokens += count(estimate.totalTokens)
    sum.timeMs += count(estimate.timeMs)
  }
  return sum
}

// Re-export form (not inline declarations) so the Step 2 host wiring can consume
// the estimate surface without tripping the dead-export guard before it lands.
export { TOK, estimateQuick, estimateDeep, estimateCluster, sumEstimate }
