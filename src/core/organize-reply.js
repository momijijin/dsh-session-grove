/**
 * Pure auto-organize reply parsing, JSON recovery, summary normalization,
 * token usage accounting, and failure classification (spec §3.4, §3.5).
 *
 * Strictly pure: zero React, DOM, DSH, `node:*`, `Intl`, or host dependencies.
 */

import { foldWhitespace } from './organize-candidates.js'

/** Deep summary body cap from spec §3.4.1 (not part of the core limit table). */
export const SUMMARY_CHAR_LIMIT = 160

/** Secondary summary field cap (project/stage/workItem are display-only hints). */
const SUMMARY_FIELD_CHAR_LIMIT = 80

/** One topic label cap; at most four topics survive. */
const SUMMARY_TOPIC_CHAR_LIMIT = 60

const TOKEN_FIELDS = ['inputTokens', 'outputTokens', 'totalTokens']

const TERMINAL_REASONS = new Set(['credential', 'sign-in', 'auth', 'quota', 'model-unavailable', 'invalid-effort'])

const asString = (value) => (typeof value === 'string' ? value : '')

export const isTokenCount = (value) => Number.isSafeInteger(value) && value >= 0

export const zeroUsage = () => ({ inputTokens: 0, outputTokens: 0, totalTokens: 0 })

/**
 * Sum numeric usage counters; the worker receives nullable per-dispatch
 * measurements separately and preserves missing fields.
 */
export const addUsage = (left, right) => Object.fromEntries(TOKEN_FIELDS.map((key) => [
  key, (left?.[key] ?? 0) + (right?.[key] ?? 0),
]))

/** Accumulate delta and cumulative token usage chunks from one model stream. */
export const collectUsage = () => {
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

/** Reasons that are terminal for a whole run (no retry, no per-session skip). */
export const isTerminal = (error) => TERMINAL_REASONS.has(error?.reason)

/** A provider abort may consume a summary retry; a cancelled signal never may. */
export const isRetryable = (error, signal, phase) =>
  !signal?.aborted && error?.code === 'organize-llm-failed' && !isTerminal(error)
  && error.reason !== 'format' && error.reason !== 'truncated'
  && (error.reason !== 'aborted' || phase === 'summary')

/**
 * Map an upstream failure code onto the pinned reason vocabulary
 * (`credential|sign-in|auth|quota|timeout|aborted|format|empty` plus the
 * generic `error` bucket rendered by `organize.failed.body`).
 */
export const reasonOfFailure = (failure) => {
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

/** Extract the first balanced `{ ... }` JSON-like substring, ignoring braces inside strings. */
export const extractFirstJsonObject = (text) => {
  const source = asString(text)
  const openStack = []
  let inString = false
  let escaped = false
  let bestDepth = Infinity
  let bestStart = -1
  let bestEnd = -1

  for (let index = 0; index < source.length; index += 1) {
    const character = source[index]
    if (openStack.length === 0) {
      if (character === '{') openStack.push(index)
      continue
    }
    if (inString) {
      if (escaped) escaped = false
      else if (character === '\\') escaped = true
      else if (character === '"') inString = false
      continue
    }
    if (character === '"') {
      inString = true
    } else if (character === '{') {
      openStack.push(index)
    } else if (character === '}') {
      const start = openStack.pop()
      const depth = openStack.length
      if (depth === 0) return source.slice(start, index + 1)
      if (depth < bestDepth) {
        bestDepth = depth
        bestStart = start
        bestEnd = index + 1
      }
    }
  }
  return bestStart === -1 ? null : source.slice(bestStart, bestEnd)
}

/** Parse one JSON object reply, stripping optional markdown fences or surrounding prose. */
export const parseReply = (text) => {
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

/** Build the single format-repair follow-up prompt from the original prompt and raw reply. */
export const repairPrompt = (original, raw) =>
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

/** Validate and clamp a deep-mode summary object; returns `null` when summary body is empty. */
export const normalizeSummary = (value) => {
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
