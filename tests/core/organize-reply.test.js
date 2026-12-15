import assert from 'node:assert/strict'
import test from 'node:test'
import {
  SUMMARY_CHAR_LIMIT,
  addUsage,
  collectUsage,
  extractFirstJsonObject,
  isRetryable,
  isTerminal,
  isTokenCount,
  normalizeSummary,
  parseReply,
  reasonOfFailure,
  repairPrompt,
  zeroUsage,
} from '../../src/core/organize-reply.js'

test('extractFirstJsonObject handles nested braces, string escapes, prose wrappers, and missing JSON', () => {
  assert.equal(extractFirstJsonObject('{"a":{"b":[1,2]}}'), '{"a":{"b":[1,2]}}')
  assert.equal(
    extractFirstJsonObject('Here is the result:\n{"text":"brace } and { inside \\"quote\\" and slash \\\\","n":1}\nDone!'),
    '{"text":"brace } and { inside \\"quote\\" and slash \\\\","n":1}',
  )
  // Unbalanced opening brace is skipped when an inner balanced object follows.
  assert.equal(extractFirstJsonObject('oops { broken {"ok":true} tail'), '{"ok":true}')
  assert.equal(extractFirstJsonObject('oops { broken {"a":{"b":1}} tail'), '{"a":{"b":1}}')
  assert.equal(extractFirstJsonObject('oops { broken {"first":1} {"second":2}'), '{"first":1}')
  assert.equal(extractFirstJsonObject('no braces here'), null)
  assert.equal(extractFirstJsonObject('{ "unclosed": 1'), null)
  assert.equal(extractFirstJsonObject(null), null)

  // Linear-time behavior under pathological unmatched opening braces.
  const hugeUnclosed = '{'.repeat(25_000)
  const started = performance.now()
  assert.equal(extractFirstJsonObject(hugeUnclosed), null)
  assert.equal(extractFirstJsonObject(`${hugeUnclosed}{"ok":true} tail`), '{"ok":true}')
  assert.ok(performance.now() - started < 250, 'extractFirstJsonObject must stay linear-time on unmatched braces')
})

test('parseReply parses raw JSON, markdown fences, and prose-wrapped objects while rejecting non-objects', () => {
  assert.deepEqual(parseReply('  {"ok":true}  '), { ok: true })
  assert.deepEqual(parseReply('```json\n{"groups":[],"assignments":[]}\n```'), { groups: [], assignments: [] })
  assert.deepEqual(parseReply('```\r\n{"a":1}\r\n```'), { a: 1 })
  assert.deepEqual(parseReply('Sure! Here you go:\n{"summary":"done"}\nHope that helps.'), { summary: 'done' })

  for (const invalid of ['[1,2,3]', '"hello"', '42', 'null', 'true', 'plain prose only', '']) {
    assert.throws(() => parseReply(invalid))
  }
})

test('repairPrompt embeds original prompt, clamps raw reply to 4000 chars, and tolerates non-string raw', () => {
  const longRaw = 'x'.repeat(5000)
  const repaired = repairPrompt('ORIGINAL_PROMPT', longRaw)
  assert.ok(repaired.startsWith('ORIGINAL_PROMPT\n\nYour previous reply was:\n<<<\n'))
  assert.ok(repaired.includes('x'.repeat(4000)))
  assert.equal(repaired.includes('x'.repeat(4001)), false)
  assert.ok(repaired.endsWith('Reply again with ONE JSON object only: no markdown fences, no prose.'))

  const emptyRaw = repairPrompt('BASE', undefined)
  assert.ok(emptyRaw.includes('<<<\n\n>>>'))
})

test('normalizeSummary validates body, folds whitespace, truncates summary/stage/fields/topics', () => {
  assert.equal(normalizeSummary(null), null)
  assert.equal(normalizeSummary([]), null)
  assert.equal(normalizeSummary({ summary: '   \n\t  ' }), null)
  assert.equal(normalizeSummary({ summary: 123 }), null)

  const astralSummary = '🔥'.repeat(SUMMARY_CHAR_LIMIT + 15)
  const normalized = normalizeSummary({
    summary: `  ${astralSummary}  `,
    project: `  ${'p'.repeat(100)}  `,
    stage: `  ${'s'.repeat(95)}  `,
    workItem: `  ${'w'.repeat(90)}  `,
    topics: [
      '  first\n\ttopic  ',
      123,
      '   ',
      't'.repeat(75),
      'third',
      'fourth',
      'fifth-dropped',
    ],
  })

  assert.equal([...normalized.summary].length, SUMMARY_CHAR_LIMIT)
  assert.equal(normalized.project.length, 80)
  assert.equal(normalized.stage.length, 80)
  assert.equal(normalized.workItem.length, 80)
  assert.deepEqual(normalized.topics, [
    'first topic',
    't'.repeat(60),
    'third',
    'fourth',
  ])

  const minimal = normalizeSummary({ summary: 'Short\t\nsummary' })
  assert.deepEqual(minimal, {
    summary: 'Short summary',
    project: '',
    stage: '',
    topics: [],
    workItem: '',
  })
})

test('isTokenCount, zeroUsage, addUsage, and collectUsage handle deltas, rollups, and corrections', () => {
  assert.equal(isTokenCount(0), true)
  assert.equal(isTokenCount(42), true)
  for (const bad of [-1, 1.5, NaN, Infinity, '10', null, undefined, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(isTokenCount(bad), false)
  }

  assert.deepEqual(zeroUsage(), { inputTokens: 0, outputTokens: 0, totalTokens: 0 })
  assert.deepEqual(addUsage({ inputTokens: 10, outputTokens: 5 }, { inputTokens: 2, totalTokens: 17 }), {
    inputTokens: 12,
    outputTokens: 5,
    totalTokens: 17,
  })
  assert.deepEqual(addUsage(undefined, null), { inputTokens: 0, outputTokens: 0, totalTokens: 0 })

  // Delta-only without total synthesizes input + output.
  const synthesized = collectUsage()
  synthesized.record({ inputTokens: 10, outputTokens: 3 })
  synthesized.record({ inputTokens: 5, outputTokens: 7 })
  assert.deepEqual(synthesized.report(), { inputTokens: 15, outputTokens: 10, totalTokens: 25 })

  // Unpriced delta followed by priced delta leaves delta total unverified -> null.
  const unpriced = collectUsage()
  unpriced.record({ inputTokens: 10 })
  unpriced.record({ outputTokens: 4, totalTokens: 14 })
  assert.deepEqual(unpriced.report(), { inputTokens: 10, outputTokens: 4, totalTokens: null })

  // Cumulative final total supersedes unverified delta total.
  unpriced.record({ totalTokens: 20 }, true)
  assert.deepEqual(unpriced.report(), { inputTokens: 10, outputTokens: 4, totalTokens: 20 })

  // Cumulative component filling missing breakdown keeps delta total; correcting an existing component invalidates it.
  const filled = collectUsage()
  filled.record({ outputTokens: 5, totalTokens: 15 })
  filled.record({ inputTokens: 10 }, true)
  assert.deepEqual(filled.report(), { inputTokens: 10, outputTokens: 5, totalTokens: 15 })

  const corrected = collectUsage()
  corrected.record({ inputTokens: 10, outputTokens: 5, totalTokens: 15 })
  corrected.record({ outputTokens: 8 }, true)
  assert.deepEqual(corrected.report(), { inputTokens: 10, outputTokens: 8, totalTokens: null })

  // Invalid values are ignored.
  const empty = collectUsage()
  empty.record({ inputTokens: -1, outputTokens: 'bad', totalTokens: NaN })
  assert.deepEqual(empty.report(), { inputTokens: null, outputTokens: null, totalTokens: null })
})

test('reasonOfFailure, isTerminal, and isRetryable classify upstream codes and phase rules accurately', () => {
  const mappings = [
    ['MISSING_CREDENTIAL', 'credential'],
    ['account_sign_in_required', 'sign-in'],
    ['AUTH', 'auth'],
    ['AUTHENTICATION', 'auth'],
    ['UNAUTHORIZED', 'auth'],
    ['QUOTA', 'quota'],
    ['ACCOUNT_QUOTA_EXHAUSTED', 'quota'],
    ['UNSUPPORTED_REASONING_EFFORT', 'invalid-effort'],
    ['UNKNOWN_MODEL', 'model-unavailable'],
    ['UNKNOWN_PROVIDER', 'model-unavailable'],
    ['TIMEOUT', 'timeout'],
    ['ETIMEDOUT', 'timeout'],
    ['ABORTED', 'aborted'],
    ['ABORT', 'aborted'],
    ['CANCELLED', 'aborted'],
    ['SOMETHING_ELSE', 'error'],
    [null, 'error'],
  ]
  for (const [code, expected] of mappings) {
    assert.equal(reasonOfFailure({ code }), expected, `code=${String(code)}`)
  }
  assert.equal(reasonOfFailure(undefined), 'error')

  for (const reason of ['credential', 'sign-in', 'auth', 'quota', 'model-unavailable', 'invalid-effort']) {
    assert.equal(isTerminal({ reason }), true)
  }
  for (const reason of ['timeout', 'aborted', 'format', 'truncated', 'empty', 'error', undefined]) {
    assert.equal(isTerminal({ reason }), false)
  }

  const live = new AbortController().signal
  const cancelled = AbortSignal.abort(new Error('stop'))
  const llmErr = (reason) => ({ code: 'organize-llm-failed', reason })

  assert.equal(isRetryable(llmErr('timeout'), live, 'quick'), true)
  assert.equal(isRetryable(llmErr('empty'), live, 'cluster'), true)
  assert.equal(isRetryable(llmErr('error'), live, 'summary'), true)
  assert.equal(isRetryable(llmErr('aborted'), live, 'summary'), true)
  assert.equal(isRetryable(llmErr('aborted'), live, 'quick'), false)
  assert.equal(isRetryable(llmErr('aborted'), live, 'cluster'), false)
  assert.equal(isRetryable(llmErr('format'), live, 'summary'), false)
  assert.equal(isRetryable(llmErr('truncated'), live, 'quick'), false)
  assert.equal(isRetryable(llmErr('quota'), live, 'summary'), false)
  assert.equal(isRetryable(llmErr('timeout'), cancelled, 'summary'), false)
  assert.equal(isRetryable({ code: 'other', reason: 'timeout' }, live, 'summary'), false)
})
