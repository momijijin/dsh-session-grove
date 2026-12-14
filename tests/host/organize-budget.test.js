import assert from 'node:assert/strict'
import test from 'node:test'
import { createOrganizeBudget } from '../../src/host/organize-budget.js'

const meter = (estimateMessage) => createOrganizeBudget({
  getService: (name) => name === 'tokenMeter' ? { estimateMessage } : undefined,
})
const unavailable = { code: 'organize-unavailable', reason: 'model-budget-unavailable' }
const exceeded = { code: 'organize-too-large', reason: 'model-budget-exceeded' }

test('uses host token meter for rendered roles, including the tree on every call', () => {
  const seen = []
  const budget = meter(({ role, content }) => {
    seen.push([role, content])
    return (role === 'system' ? 4 : 8) + content[0].text.length
  })
  const system = 'rules'
  const first = '{"groups":["tree"],"sessions":["a"]}'
  const second = '{"groups":["tree"],"sessions":["bb"]}'
  assert.equal(budget.estimateInput({ system, user: first }) + budget.estimateInput({ system, user: second }), 107)
  const text = (value) => [{ type: 'text', text: value }]
  assert.deepEqual(seen, [['system', text(system)], ['user', text(first)], ['system', text(system)], ['user', text(second)]])
})

test('honors separate normalized input and output bounds', () => {
  const budget = meter(({ role, content }) => role === 'system' ? 5 : content[0].text.length + 4)
  const limits = budget.limitsOf({
    modelInfo: { context: { contextWindow: 4096 }, defaultMaxTokens: 64, inputLimit: 900, outputLimit: 128 },
    requestedMaxOutputTokens: 8192,
  })
  assert.deepEqual(limits, { contextWindow: 4096, inputLimit: 900, outputLimit: 128, maxTokens: 128, inputBudget: 900 })
  const estimated = budget.assertFits({ limits, system: 's', user: 'x'.repeat(891) })
  assert.deepEqual(estimated, { inputTokens: 900, maxTokens: 128 })
  assert.ok(estimated.inputTokens + estimated.maxTokens + 410 <= limits.contextWindow)
  assert.throws(() => budget.assertFits({ limits, system: 's', user: 'x'.repeat(892) }), exceeded)
})

test('uses the adapter default as a baseline, not a hard output limit', () => {
  const budget = meter(() => 1)
  const modelInfo = { context: { contextWindow: 4096, maxOutputTokens: 8 }, defaultMaxTokens: 320 }
  const limits = budget.limitsOf({ modelInfo, requestedMaxOutputTokens: 8192 })
  assert.deepEqual(limits, { contextWindow: 4096, inputLimit: null, outputLimit: null, maxTokens: 320, inputBudget: 3366 })
  assert.equal(budget.limitsOf({ modelInfo, requestedMaxOutputTokens: 128 }).maxTokens, 128)
  assert.equal(budget.limitsOf({ modelInfo: { ...modelInfo, context: { contextWindow: 65536 } },
    requestedMaxOutputTokens: 320 }).inputBudget, 64192)
})

test('fails closed without positive model capacity, output evidence, or trustworthy metering', () => {
  const budget = meter(() => 1)
  for (const modelInfo of [{ defaultMaxTokens: 320 }, { context: { contextWindow: 4096 } },
    { context: { contextWindow: '4096' }, defaultMaxTokens: 320 },
    { context: { contextWindow: 4096 }, defaultMaxTokens: 320, inputLimit: 0 }]) {
    assert.throws(() => budget.limitsOf({ modelInfo, requestedMaxOutputTokens: 320 }), unavailable)
  }
  for (const estimate of [undefined, () => NaN, () => -1, () => 1.5, () => 0, () => { throw new Error('private') }]) {
    assert.throws(() => meter(estimate).estimateInput({ system: 's', user: 'u' }), unavailable)
  }
})
