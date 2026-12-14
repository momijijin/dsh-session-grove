import test from 'node:test'
import assert from 'node:assert/strict'
import {
  estimateCluster,
  estimateDeep,
  estimateQuick,
  sumEstimate,
  TOK,
} from '../../src/core/organize-estimate.js'
import { firstTextOf } from '../../src/core/organize-candidates.js'

const estimateShape = (value) => {
  assert.deepEqual(Object.keys(value).sort(), ['calls', 'inputTokens', 'outputTokens', 'timeMs', 'totalTokens'])
  assert.equal(value.totalTokens, value.inputTokens + value.outputTokens)
  for (const field of ['calls', 'inputTokens', 'outputTokens', 'totalTokens', 'timeMs']) {
    assert.equal(Number.isInteger(value[field]), true, `${field} is an integer`)
  }
}

test('TOK prices CJK characters at 1 and other characters at 1/3.6', () => {
  assert.equal(TOK(''), 0)
  assert.equal(TOK('abc'), 1)
  assert.equal(TOK('abcd'), 2)
  assert.equal(TOK('中文'), 2)
  assert.equal(TOK('中文ab'), 3)
  assert.equal(TOK('あ'), 1)
  assert.equal(TOK('한'), 1)
  assert.equal(TOK('\uf900'), 1)
  assert.equal(TOK('\uff21'), 1)
  assert.equal(TOK('\u{20000}'), 1)
  assert.equal(TOK(null), 0)
  assert.equal(TOK(12), 0)
})

test('estimateQuick prices system + assembled input and the output formula', () => {
  const estimate = estimateQuick({
    systemText: 'abcd',
    inputText: 'x'.repeat(72),
    candidates: 10,
    groups: 2,
  })
  estimateShape(estimate)
  assert.equal(estimate.calls, 1)
  assert.equal(estimate.inputTokens, 22)
  assert.equal(estimate.outputTokens, 168)
  assert.equal(estimate.totalTokens, 190)
  assert.equal(estimate.timeMs, 6200)

  const empty = estimateQuick({})
  estimateShape(empty)
  assert.deepEqual(empty, { calls: 1, inputTokens: 0, outputTokens: 64, totalTokens: 64, timeMs: 3600 })
})

test('estimateDeep prices one call per analyzed session at live-600 and cold-50 tiers', () => {
  const estimate = estimateDeep({
    systemText: 'abcd',
    sessionTexts: ['x'.repeat(36), 'y'.repeat(72)],
  })
  estimateShape(estimate)
  assert.equal(estimate.calls, 2)
  assert.equal(estimate.inputTokens, 34)
  assert.equal(estimate.outputTokens, 304)
  assert.equal(estimate.totalTokens, 338)
  assert.equal(estimate.timeMs, 19200)

  const liveText = firstTextOf({ live: true, rawFirstText: '中'.repeat(700) }).text
  const coldText = firstTextOf({ live: false, outlinePrompt: '中'.repeat(50) }).text
  assert.equal(liveText.length, 600)
  assert.equal(coldText.length, 50)
  const live = estimateDeep({ systemText: '', sessionTexts: [liveText] })
  const cold = estimateDeep({ systemText: '', sessionTexts: [coldText] })
  assert.equal(live.inputTokens - cold.inputTokens, 550)
  assert.equal(live.calls, 1)
  assert.equal(cold.calls, 1)

  const analyzedOnly = estimateDeep({ systemText: '', sessionTexts: ['a', 'b'], analyzed: 1 })
  assert.equal(analyzedOnly.calls, 1)
  assert.equal(analyzedOnly.outputTokens, 184)
})

test('estimateDeep rounds up concurrent calls when computing time', () => {
  const estimate = estimateDeep({ systemText: '', sessionTexts: ['a', 'b', 'c', 'd'], concurrency: 3 })
  assert.equal(estimate.calls, 4)
  assert.equal(estimate.outputTokens, 544)
  assert.equal(estimate.timeMs, 2 * (2000 + 544 * 25))
})

test('estimateCluster prices summaries and reuses the quick output formula', () => {
  const estimate = estimateCluster({
    systemText: 'abcd',
    summaryTexts: ['x'.repeat(36), 'y'.repeat(72)],
    candidates: 4,
    groups: 1,
  })
  estimateShape(estimate)
  assert.equal(estimate.calls, 1)
  assert.equal(estimate.inputTokens, 32)
  assert.equal(estimate.outputTokens, 108)
  assert.equal(estimate.totalTokens, 140)
  assert.equal(estimate.timeMs, 4700)

  const chunked = estimateCluster({ summaryTexts: ['a'], candidates: 1, calls: 3, concurrency: 2 })
  assert.equal(chunked.calls, 3)
  assert.equal(chunked.timeMs, 2 * (2000 + chunked.outputTokens * 25))

  const malformed = estimateCluster({ summaryTexts: 'nope' })
  estimateShape(malformed)
  assert.equal(malformed.calls, 1)
  assert.equal(malformed.inputTokens, 0)
})

test('estimate functions ignore negative and non-finite counts', () => {
  const estimate = estimateQuick({ candidates: -5, groups: Number.NaN })
  assert.equal(estimate.outputTokens, 64)
  const deep = estimateDeep({ sessionTexts: 'nope', analyzed: -3 })
  assert.equal(deep.calls, 0)
  assert.equal(deep.outputTokens, 64)
  assert.equal(deep.timeMs, 0)
})

test('sumEstimate adds calls, tokens and time across phases', () => {
  const first = estimateQuick({ systemText: 'abcd', inputText: 'x'.repeat(72), candidates: 2, groups: 1 })
  const second = estimateDeep({ systemText: 'abcd', sessionTexts: ['x'.repeat(36)] })
  const sum = sumEstimate([first, second])
  estimateShape(sum)
  assert.equal(sum.calls, first.calls + second.calls)
  assert.equal(sum.inputTokens, first.inputTokens + second.inputTokens)
  assert.equal(sum.outputTokens, first.outputTokens + second.outputTokens)
  assert.equal(sum.totalTokens, first.totalTokens + second.totalTokens)
  assert.equal(sum.timeMs, first.timeMs + second.timeMs)
  assert.deepEqual(sumEstimate([]), { calls: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0, timeMs: 0 })
  assert.deepEqual(sumEstimate(null), { calls: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0, timeMs: 0 })
  assert.deepEqual(sumEstimate([null, first]), first)
})
