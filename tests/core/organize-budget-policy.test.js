import assert from 'node:assert/strict'
import test from 'node:test'
import {
  deadlineForOutput,
  effectiveBatchSize,
  ORGANIZE_LIMITS,
  QUICK_BATCH_SIZE,
  QUICK_MAX_TOKENS,
  REASONING_OUTPUT_PROFILES,
  reasoningTierOf,
  resolvePhaseOutputCap,
  SUMMARY_MAX_TOKENS,
} from '../../src/core/organize-limits.js'

const DEEPSEEK_FLASH = { context: { contextWindow: 1_048_576 }, defaultMaxTokens: 256_000 }
const MID_128K_16K = { context: { contextWindow: 128_000 }, defaultMaxTokens: 16_384 }
const TIGHT_16K_16K = { context: { contextWindow: 16_384 }, defaultMaxTokens: 16_384 }
const WIDE_8K = { context: { contextWindow: 65_536 }, defaultMaxTokens: 8_192 }
const NARROW_128 = { context: { contextWindow: 1_350 }, defaultMaxTokens: 128 }

test('REASONING_OUTPUT_PROFILES and legacy constants are frozen with exact spec values', () => {
  assert.equal(SUMMARY_MAX_TOKENS, 320)
  assert.equal(QUICK_MAX_TOKENS, 8192)
  assert.equal(QUICK_BATCH_SIZE, 16)
  assert.equal(Object.isFrozen(ORGANIZE_LIMITS), true)
  assert.equal(Object.isFrozen(REASONING_OUTPUT_PROFILES), true)
  for (const profile of Object.values(REASONING_OUTPUT_PROFILES)) {
    assert.equal(Object.isFrozen(profile), true)
  }
  assert.deepEqual(REASONING_OUTPUT_PROFILES, {
    none: { summaryMaxTokens: 320, clusterMaxTokens: 8192, clusterTokensPerCandidate: 512, maxBatchSize: 16 },
    low: { summaryMaxTokens: 2048, clusterMaxTokens: 16384, clusterTokensPerCandidate: 2048, maxBatchSize: 8 },
    medium: { summaryMaxTokens: 4096, clusterMaxTokens: 32768, clusterTokensPerCandidate: 3072, maxBatchSize: 8 },
    high: { summaryMaxTokens: 4096, clusterMaxTokens: 65536, clusterTokensPerCandidate: 4096, maxBatchSize: 8 },
  })
})

test('reasoningTierOf classifies provider-neutral reasoning efforts deterministically', () => {
  for (const value of [undefined, null, 0, 123, '', '   ', 'none', 'NONE', ' off ', 'disabled', '0']) {
    assert.equal(reasoningTierOf(value), 'none', `expected none for ${String(value)}`)
  }
  for (const value of ['low', 'LOW', ' minimal ', 'Minimal']) {
    assert.equal(reasoningTierOf(value), 'low', `expected low for ${String(value)}`)
  }
  for (const value of ['high', 'HIGH', 'max', 'MAX', 'xhigh', 'maximum', ' Max ']) {
    assert.equal(reasoningTierOf(value), 'high', `expected high for ${String(value)}`)
  }
  for (const value of ['medium', 'MEDIUM', 'default', 'medium-sk_profile', 'balanced']) {
    assert.equal(reasoningTierOf(value), 'medium', `expected medium for ${String(value)}`)
  }
})

test('resolvePhaseOutputCap scales large-output reasoning models and preserves R3 phase ceiling', () => {
  // deepseek-flash 1M/256k + max -> summary 4096, quick/cluster 65536
  assert.equal(resolvePhaseOutputCap({ phase: 'summary', reasoningEffort: 'max', modelInfo: DEEPSEEK_FLASH }), 4096)
  assert.equal(resolvePhaseOutputCap({ phase: 'quick', reasoningEffort: 'max', modelInfo: DEEPSEEK_FLASH }), 65536)
  assert.equal(resolvePhaseOutputCap({ phase: 'cluster', reasoningEffort: 'max', modelInfo: DEEPSEEK_FLASH }), 65536)

  // low and medium tiers on 1M/256k
  assert.equal(resolvePhaseOutputCap({ phase: 'summary', reasoningEffort: 'low', modelInfo: DEEPSEEK_FLASH }), 2048)
  assert.equal(resolvePhaseOutputCap({ phase: 'cluster', reasoningEffort: 'low', modelInfo: DEEPSEEK_FLASH }), 16384)
  assert.equal(resolvePhaseOutputCap({ phase: 'summary', reasoningEffort: 'medium', modelInfo: DEEPSEEK_FLASH }), 4096)
  assert.equal(resolvePhaseOutputCap({ phase: 'cluster', reasoningEffort: 'medium', modelInfo: DEEPSEEK_FLASH }), 32768)

  // none tier never expands even on 1M/256k
  assert.equal(resolvePhaseOutputCap({ phase: 'summary', reasoningEffort: 'none', modelInfo: DEEPSEEK_FLASH }), 320)
  assert.equal(resolvePhaseOutputCap({ phase: 'cluster', reasoningEffort: undefined, modelInfo: DEEPSEEK_FLASH }), 8192)

  // mid-size 128k/16k + max: halfAvailable = floor((128000 - 1024) / 2) = 63488;
  // phaseMaxTokens stays unclamped by defaultMaxTokens (limitsOf clamps maxTokens to 16384)
  assert.equal(resolvePhaseOutputCap({ phase: 'summary', reasoningEffort: 'max', modelInfo: MID_128K_16K }), 4096)
  assert.equal(resolvePhaseOutputCap({ phase: 'cluster', reasoningEffort: 'max', modelInfo: MID_128K_16K }), 63488)
  assert.equal(resolvePhaseOutputCap({ phase: 'quick', reasoningEffort: 'max', modelInfo: MID_128K_16K }), 63488)

  // tight context 16k/16k + max: halfAvailable = 7680 -> summary expands to 4096, cluster stays 8192 (non-expanded)
  assert.equal(resolvePhaseOutputCap({ phase: 'summary', reasoningEffort: 'max', modelInfo: TIGHT_16K_16K }), 4096)
  assert.equal(resolvePhaseOutputCap({ phase: 'cluster', reasoningEffort: 'max', modelInfo: TIGHT_16K_16K }), 8192)

  // small context with large outputLimit still caps summary to halfAvailable
  const smallContext = { context: { contextWindow: 4096 }, defaultMaxTokens: 16384 }
  assert.equal(resolvePhaseOutputCap({ phase: 'summary', reasoningEffort: 'max', modelInfo: smallContext }), 1843)
  assert.equal(resolvePhaseOutputCap({ phase: 'cluster', reasoningEffort: 'max', modelInfo: smallContext }), 8192)
})

test('resolvePhaseOutputCap leaves <=8k models and invalid metadata on legacy ceilings', () => {
  // WIDE (64k/8k) + high must not regress
  assert.equal(resolvePhaseOutputCap({ phase: 'summary', reasoningEffort: 'high', modelInfo: WIDE_8K }), 320)
  assert.equal(resolvePhaseOutputCap({ phase: 'cluster', reasoningEffort: 'high', modelInfo: WIDE_8K }), 8192)

  // NARROW (1350/128) + high must not regress
  assert.equal(resolvePhaseOutputCap({ phase: 'summary', reasoningEffort: 'high', modelInfo: NARROW_128 }), 320)
  assert.equal(resolvePhaseOutputCap({ phase: 'cluster', reasoningEffort: 'high', modelInfo: NARROW_128 }), 8192)

  // outputLimit takes precedence over defaultMaxTokens
  assert.equal(resolvePhaseOutputCap({
    phase: 'cluster',
    reasoningEffort: 'max',
    modelInfo: { context: { contextWindow: 1_048_576 }, defaultMaxTokens: 4096, outputLimit: 32_768 },
  }), 65536)
  assert.equal(resolvePhaseOutputCap({
    phase: 'cluster',
    reasoningEffort: 'max',
    modelInfo: { context: { contextWindow: 1_048_576 }, defaultMaxTokens: 256_000, outputLimit: 8_192 },
  }), 8192)

  // invalid / missing metadata falls back to legacy caps
  for (const modelInfo of [
    undefined,
    null,
    {},
    { context: { contextWindow: 0 }, defaultMaxTokens: 65_536 },
    { context: { contextWindow: 128_000 }, defaultMaxTokens: NaN },
    { context: { contextWindow: 128_000.5 }, defaultMaxTokens: 65_536 },
  ]) {
    assert.equal(resolvePhaseOutputCap({ phase: 'summary', reasoningEffort: 'max', modelInfo }), 320)
    assert.equal(resolvePhaseOutputCap({ phase: 'cluster', reasoningEffort: 'max', modelInfo }), 8192)
  }
  assert.equal(resolvePhaseOutputCap(), 8192)
})

test('effectiveBatchSize preserves legacy sizing when unexpanded and tightens under expanded reasoning', () => {
  // unexpanded: identical to legacy floor(maxTokens / 512) clamped to [1, min(16, maxItems)]
  assert.equal(effectiveBatchSize({ maxTokens: 8192, reasoningEffort: 'high', expanded: false }), 16)
  assert.equal(effectiveBatchSize({ maxTokens: 4096, reasoningEffort: 'high' }), 8)
  assert.equal(effectiveBatchSize({ maxTokens: 1024, expanded: false }), 2)
  assert.equal(effectiveBatchSize({ maxTokens: 800, expanded: false }), 1)
  assert.equal(effectiveBatchSize({ maxTokens: 128, expanded: false }), 1)
  assert.equal(effectiveBatchSize({ maxTokens: 0, expanded: false }), 1)
  assert.equal(effectiveBatchSize({ maxTokens: NaN, expanded: false }), 1)
  assert.equal(effectiveBatchSize({ maxTokens: 8192, expanded: false, maxItems: 5 }), 5)
  assert.equal(effectiveBatchSize({ maxTokens: 8192, expanded: false, maxItems: 32 }), 16)
  assert.equal(effectiveBatchSize({ maxTokens: 8192, expanded: false, maxItems: 0 }), 16)
  assert.equal(effectiveBatchSize({ maxTokens: 8192, expanded: false, maxItems: -3 }), 16)
  assert.equal(effectiveBatchSize(), 1)

  // expanded high/max tier: 4096 tokens/candidate, maxBatchSize 8
  assert.equal(effectiveBatchSize({ maxTokens: 65536, reasoningEffort: 'max', expanded: true }), 8)
  assert.equal(effectiveBatchSize({ maxTokens: 16384, reasoningEffort: 'max', expanded: true }), 4)
  assert.equal(effectiveBatchSize({ maxTokens: 12288, reasoningEffort: 'max', expanded: true }), 3)
  assert.equal(effectiveBatchSize({ maxTokens: 8192, reasoningEffort: 'max', expanded: true }), 2)
  assert.equal(effectiveBatchSize({ maxTokens: 2048, reasoningEffort: 'max', expanded: true }), 1)
  assert.equal(effectiveBatchSize({ maxTokens: 65536, reasoningEffort: 'max', expanded: true, maxItems: 3 }), 3)
  assert.equal(effectiveBatchSize({ maxTokens: 65536, reasoningEffort: 'max', expanded: true, maxItems: 20 }), 8)

  // expanded medium tier: 3072 tokens/candidate, maxBatchSize 8
  assert.equal(effectiveBatchSize({ maxTokens: 32768, reasoningEffort: 'medium', expanded: true }), 8)
  assert.equal(effectiveBatchSize({ maxTokens: 12288, reasoningEffort: 'medium', expanded: true }), 4)
  assert.equal(effectiveBatchSize({ maxTokens: 6144, reasoningEffort: 'medium', expanded: true }), 2)

  // expanded low tier: 2048 tokens/candidate, maxBatchSize 8
  assert.equal(effectiveBatchSize({ maxTokens: 16384, reasoningEffort: 'low', expanded: true }), 8)
  assert.equal(effectiveBatchSize({ maxTokens: 8192, reasoningEffort: 'low', expanded: true }), 4)

  // expanded with none tier degrades to none profile
  assert.equal(effectiveBatchSize({ maxTokens: 16384, reasoningEffort: 'none', expanded: true }), 16)
})

test('deadlineForOutput preserves base deadlines for legacy caps and scales boundedly above them', () => {
  // summary phase: baseCap = 320, rate = 60 tok/s, cap = 180s
  assert.equal(deadlineForOutput({ phase: 'summary', maxTokens: 320, baseDeadlineMs: 45_000 }), 45_000)
  assert.equal(deadlineForOutput({ phase: 'summary', maxTokens: 128, baseDeadlineMs: 45_000 }), 45_000)
  assert.equal(deadlineForOutput({ phase: 'summary', maxTokens: 2048, baseDeadlineMs: 45_000 }), 45_000)
  assert.equal(deadlineForOutput({ phase: 'summary', maxTokens: 4096, baseDeadlineMs: 45_000 }), 69_000)
  assert.equal(deadlineForOutput({ phase: 'summary', maxTokens: 20_000, baseDeadlineMs: 45_000 }), 180_000)

  // quick/cluster phase: baseCap = 8192, rate = 160 tok/s, cap = 360s
  assert.equal(deadlineForOutput({ phase: 'cluster', maxTokens: 8192, baseDeadlineMs: 90_000 }), 90_000)
  assert.equal(deadlineForOutput({ phase: 'quick', maxTokens: 4096, baseDeadlineMs: 90_000 }), 90_000)
  assert.equal(deadlineForOutput({ phase: 'cluster', maxTokens: 16_384, baseDeadlineMs: 90_000 }), 103_000)
  assert.equal(deadlineForOutput({ phase: 'cluster', maxTokens: 32_768, baseDeadlineMs: 90_000 }), 205_000)
  assert.equal(deadlineForOutput({ phase: 'cluster', maxTokens: 65_536, baseDeadlineMs: 90_000 }), 360_000)
  assert.equal(deadlineForOutput({ phase: 'quick-batch', maxTokens: 65_536, baseDeadlineMs: 90_000 }), 360_000)

  // non-finite maxTokens keeps baseDeadlineMs untouched
  for (const maxTokens of [undefined, null, NaN, Infinity]) {
    assert.equal(deadlineForOutput({ phase: 'summary', maxTokens, baseDeadlineMs: 45_000 }), 45_000)
    assert.equal(deadlineForOutput({ phase: 'cluster', maxTokens, baseDeadlineMs: 90_000 }), 90_000)
  }
  assert.equal(deadlineForOutput({ baseDeadlineMs: 12_345 }), 12_345)
})
