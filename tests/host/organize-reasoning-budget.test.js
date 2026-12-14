import assert from 'node:assert/strict'
import test from 'node:test'
import { ORGANIZE_QUICK_DEADLINE_MS, ORGANIZE_SUMMARY_DEADLINE_MS } from '../../src/host/constants.js'
import { createOrganizeLlm, SUMMARY_SYSTEM_PROMPT } from '../../src/host/organize-llm.js'
import { createOrganizeService } from '../../src/host/organize-service.js'

const NOW = 1_800_000_000_000
const STOP = { kind: 'stop' }
const FULL_USAGE = { inputTokens: 12, outputTokens: 8, totalTokens: 20 }
const FLASH_MODEL = { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'max' }
const FLASH_INFO = { context: { contextWindow: 1_048_576 }, defaultMaxTokens: 256_000 }
const MID_INFO = { context: { contextWindow: 128_000 }, defaultMaxTokens: 16_384 }
const WIDE_INFO = { context: { contextWindow: 65_536 }, defaultMaxTokens: 8_192 }
const BUDGET_EXCEEDED = { code: 'organize-too-large', reason: 'model-budget-exceeded' }

const measure = (role, text) => (role === 'system' ? 4 : 8) + Math.ceil(text.length / 2)

const replyFor = (wire) => ({
  groups: [{ ref: 'n', name: 'Clustered', parentId: null }],
  assignments: wire.sessions.map(({ id }) => ({ sessionId: id, target: 'n', confidence: 'high' })),
  unassigned: [],
})

const createFixture = (count, {
  model = FLASH_MODEL,
  modelInfo = () => FLASH_INFO,
  script,
} = {}) => {
  const records = Array.from({ length: count }, (_, index) => ({
    header: { id: `s${String(index)}`, cwd: '/workspace/app', origin: 'user' },
    live: false,
  }))
  const base = { version: 1, revision: 1, groups: [], ungrouped: [] }
  const world = {
    calls: [],
    prepares: [],
    logs: [],
  }
  const services = {
    tokenMeter: {
      estimateMessage({ role, content }) {
        return measure(role, content[0]?.text ?? '')
      },
    },
    llm: {
      listProviders: () => [{ id: model.provider }],
      listModels: async () => [{ id: model.model }],
      async prepareCall(input, _signal, configure) {
        const { provider, model: modelId, ...controls } = input
        const planning = input.maxTokens === undefined
        const info = Object.freeze({ provider, id: modelId, name: modelId, ...modelInfo(planning) })
        const config = Object.freeze({ ...(configure?.(Object.freeze(controls), info) ?? controls), provider, model: modelId })
        world.prepares.push(config)
        return {
          config,
          async *stream({ system, messages, signal, ...streamConfig }) {
            const text = messages[0].content[0].text
            const wire = JSON.parse(text)
            const call = {
              index: world.calls.length,
              summary: system === SUMMARY_SYSTEM_PROMPT,
              wire,
              config: streamConfig,
              signal,
            }
            world.calls.push(call)
            const outcome = (await script?.(call, world)) ?? {}
            const answer = outcome.value ?? (call.summary ? { summary: `Summary for ${wire.id}` } : replyFor(wire))
            yield { type: 'usage', usage: FULL_USAGE }
            yield { type: 'text-delta', text: JSON.stringify(answer) }
            yield { type: 'finish', reason: outcome.finish ?? STOP }
          },
        }
      },
    },
    agentDefaultModel: { currentSelection: () => ({ provider: model.provider, model: model.model }) },
    sessionController: {
      modelCatalog: async () => ({
        groups: [{
          id: model.provider,
          models: [{
            id: model.model,
            reasoning: {
              efforts: [
                { id: 'none', name: 'None' },
                { id: 'low', name: 'Low' },
                { id: 'medium', name: 'Medium' },
                { id: 'high', name: 'High' },
                { id: 'max', name: 'Max' },
              ],
            },
          }],
        }],
      }),
    },
    sessionQuery: { listSessions: async () => records },
    sessions: { get: () => null },
    sessionProjections: { snapshot: () => undefined, stateOf: () => undefined },
    sessionProjectionCache: {
      cachedSnapshot: ({ id }) => ({
        values: {
          title: `Session ${id}`,
          turnOutline: { turns: [{ prompt: 'Prompt', response: 'Response' }] },
          sessionStats: { turns: 1, steps: 1 },
          sessionListMetadata: { blank: false },
        },
      }),
      cachedPredecessorTitle: () => undefined,
    },
    sessionPersistence: { stat: () => ({ revision: 1, sizeBytes: 512 }) },
    workspaceRegistry: { archivedSessionIds: [] },
    agents: { get: () => null },
  }

  const getService = (name) => services[name]
  const service = createOrganizeService({
    profileManager: {
      activeId: async () => 'default',
      peekFor: async () => ({ kind: 'ok', revision: 1, doc: { ...base } }),
    },
    getService,
    enabled: () => true,
    now: () => NOW,
    log: (event) => world.logs.push(event),
  })
  const llm = createOrganizeLlm({ getService, log: (event) => world.logs.push(event) })
  const request = {
    profileId: 'default',
    docRevision: 1,
    runId: 'run-reasoning',
    mode: 'deep',
    modelSelection: model,
    logic: { preset: 'topic', text: '' },
    allowOverLimit: true,
    confirmDeep: true,
  }
  const estimate = (overrides = {}) => service.estimate({ ...request, ...overrides })
  const execute = (overrides = {}, controls = {}) => service.executePlan({ ...request, ...overrides }, {
    assertCurrent: async () => {},
    ...controls,
  })
  return { service, llm, world, estimate, execute }
}

const captureTimeouts = async (work) => {
  const recorded = []
  const original = AbortSignal.timeout
  AbortSignal.timeout = (ms) => {
    recorded.push(ms)
    return original.call(AbortSignal, ms)
  }
  try {
    const result = await work()
    return { result, timeouts: recorded }
  } finally {
    AbortSignal.timeout = original
  }
}

test('deepseek-flash 1M/256k + max scales summary/quick/cluster caps, batch size <= 8, and diagnostics', async () => {
  // Quick mode with 18 candidates -> 3 batches of [8, 8, 2] at 65536 maxTokens
  const quick = createFixture(18)
  const quickEstimate = await quick.estimate({ mode: 'quick' })
  assert.equal(quickEstimate.estimate.calls, 3)
  assert.equal(quickEstimate.estimate.outputTokens, 3 * 65_536)

  const quickRun = await captureTimeouts(() => quick.execute({ mode: 'quick' }))
  assert.equal(quickRun.result.ok, true)
  assert.deepEqual(quick.world.calls.map(({ wire }) => wire.sessions.length), [8, 8, 2])
  assert.ok(quick.world.calls.every(({ config }) => config.maxTokens === 65_536))
  const quickDispatches = quick.world.logs.filter(({ event }) => event === 'dispatch')
  assert.equal(quickDispatches.length, 3)
  for (const row of quickDispatches) {
    assert.deepEqual([row.phaseMaxTokens, row.maxTokens, row.boundMaxTokens], [65_536, 65_536, 65_536])
  }
  // preflight uses ORGANIZE_SUMMARY_DEADLINE_MS (45s), each 65536 quick call scales to 360s
  assert.deepEqual(quickRun.timeouts, [ORGANIZE_SUMMARY_DEADLINE_MS, 360_000, 360_000, 360_000])

  // Deep mode with 18 candidates -> 18 summaries at 4096 + 3 cluster batches [8, 8, 2] at 65536
  const deep = createFixture(18)
  const deepEstimate = await deep.estimate({ mode: 'deep' })
  assert.equal(deepEstimate.estimate.calls, 21)
  assert.equal(deepEstimate.estimate.outputTokens, 18 * 4096 + 3 * 65_536)

  const deepRun = await captureTimeouts(() => deep.execute({ mode: 'deep' }))
  assert.equal(deepRun.result.ok, true)
  const summaries = deep.world.calls.filter(({ summary }) => summary)
  const clusters = deep.world.calls.filter(({ summary }) => !summary)
  assert.equal(summaries.length, 18)
  assert.ok(summaries.every(({ config }) => config.maxTokens === 4096))
  assert.deepEqual(clusters.map(({ wire }) => wire.sessions.length), [8, 8, 2])
  assert.ok(clusters.every(({ config }) => config.maxTokens === 65_536))

  const summaryDispatches = deep.world.logs.filter(({ event, phase }) => event === 'dispatch' && phase === 'summary')
  const clusterDispatches = deep.world.logs.filter(({ event, phase }) => event === 'dispatch' && phase === 'cluster')
  assert.equal(summaryDispatches.length, 18)
  assert.equal(clusterDispatches.length, 3)
  for (const row of summaryDispatches) {
    assert.deepEqual([row.phaseMaxTokens, row.maxTokens, row.boundMaxTokens], [4096, 4096, 4096])
  }
  for (const row of clusterDispatches) {
    assert.deepEqual([row.phaseMaxTokens, row.maxTokens, row.boundMaxTokens], [65_536, 65_536, 65_536])
  }
  // preflight (45s) + 18 summaries (69s each) + 3 cluster batches (360s each)
  assert.deepEqual(deepRun.timeouts, [
    ORGANIZE_SUMMARY_DEADLINE_MS,
    ...Array(18).fill(69_000),
    360_000,
    360_000,
    360_000,
  ])
})

test('preserves R3 three-ceiling inequality phaseMaxTokens >= maxTokens >= boundMaxTokens on mid-size models', async () => {
  // 128k/16k + max -> phaseMaxTokens = 63488, maxTokens = 16384, batch size = 4
  const steady = createFixture(10, { modelInfo: () => MID_INFO })
  const quote = await steady.estimate({ mode: 'deep' })
  assert.equal(quote.estimate.calls, 13)
  assert.equal(quote.estimate.outputTokens, 10 * 4096 + 3 * 16_384)
  await steady.execute({ mode: 'deep' })
  const clusters = steady.world.calls.filter(({ summary }) => !summary)
  assert.deepEqual(clusters.map(({ wire }) => wire.sessions.length), [4, 4, 2])
  const clusterDispatches = steady.world.logs.filter(({ event, phase }) => event === 'dispatch' && phase === 'cluster')
  for (const row of clusterDispatches) {
    assert.deepEqual([row.phaseMaxTokens, row.maxTokens, row.boundMaxTokens], [63_488, 16_384, 16_384])
    assert.ok(row.phaseMaxTokens >= row.maxTokens && row.maxTokens >= row.boundMaxTokens)
  }

  // Planning sees 128k/16k (phaseMaxTokens=63488, maxTokens=16384); bound shrinks to 12288.
  // With 3 candidates, effectiveBatchSize(12288, 'max', expanded=true) = 3 fits, so R3 logs all 3 distinct caps!
  const shrunk = createFixture(3, {
    modelInfo: (planning) => (planning ? MID_INFO : { ...MID_INFO, defaultMaxTokens: 12_288 }),
  })
  const result = await shrunk.execute({ mode: 'deep' })
  assert.equal(result.ok, true)
  const shrunkCluster = shrunk.world.logs.find(({ event, phase }) => event === 'dispatch' && phase === 'cluster')
  assert.deepEqual([shrunkCluster.phaseMaxTokens, shrunkCluster.maxTokens, shrunkCluster.boundMaxTokens], [63_488, 16_384, 12_288])
  assert.ok(shrunkCluster.phaseMaxTokens >= shrunkCluster.maxTokens && shrunkCluster.maxTokens >= shrunkCluster.boundMaxTokens)
})

test('mid-flight bound shrink on an expanded 8-item cluster batch triggers budgetExceeded before dispatch', async () => {
  const { estimate, execute, world } = createFixture(8, {
    modelInfo: (planning) => (planning ? FLASH_INFO : WIDE_INFO),
  })
  const quote = await estimate({ mode: 'deep' })
  assert.equal(quote.estimate.calls, 9) // 8 summaries + 1 expanded cluster batch of 8

  await assert.rejects(execute({ mode: 'deep' }), BUDGET_EXCEEDED)
  // Summaries succeeded (bound 8192 still fits 4096), cluster batch of 8 rejected before stream dispatch
  assert.equal(world.calls.length, 8)
  assert.ok(world.calls.every(({ summary }) => summary))
  const errorRow = world.logs.find(({ event, phase }) => event === 'attempt-error' && phase === 'cluster')
  assert.equal(errorRow.reason, 'model-budget-exceeded')
  assert.equal(errorRow.dispatched, false)
  assert.equal(errorRow.phaseMaxTokens, 65_536)
  assert.equal(errorRow.maxTokens, 65_536)
})

test('direct llm.summarize and llm.cluster without pre-planned requests forward model.reasoningEffort consistently', async () => {
  const { llm, world } = createFixture(10)
  const explicitModel = { ...FLASH_MODEL, explicit: true }
  const candidates = Array.from({ length: 10 }, (_, index) => ({
    id: `s${String(index)}`,
    title: `Session ${String(index)}`,
    cwd: '/workspace/app',
    updatedAt: NOW,
    turns: 1,
    steps: 1,
  }))

  const summarized = await captureTimeouts(() => llm.summarize({
    candidates,
    model: explicitModel,
    runId: 'direct-sum',
  }))
  assert.equal(summarized.result.summaries.length, 10)
  assert.equal(summarized.result.failed.length, 0)
  assert.ok(world.calls.every(({ config }) => config.maxTokens === 4096))
  const sumDispatches = world.logs.filter(({ event, phase }) => event === 'dispatch' && phase === 'summary')
  assert.equal(sumDispatches.length, 10)
  assert.ok(sumDispatches.every((row) => row.phaseMaxTokens === 4096 && row.maxTokens === 4096))
  assert.deepEqual(summarized.timeouts, [ORGANIZE_SUMMARY_DEADLINE_MS, ...Array(10).fill(69_000)])

  const clustered = await captureTimeouts(() => llm.cluster({
    doc: { version: 1, revision: 1, groups: [], ungrouped: [] },
    logic: { preset: 'topic', text: '' },
    entries: summarized.result.summaries,
    model: explicitModel,
    runId: 'direct-cluster',
  }))
  assert.equal(clustered.result.chunks, 2)
  const clusterCalls = world.calls.filter(({ summary }) => !summary)
  assert.deepEqual(clusterCalls.map(({ wire }) => wire.sessions.length), [8, 2])
  assert.ok(clusterCalls.every(({ config }) => config.maxTokens === 65_536))
  const clusterDispatches = world.logs.filter(({ event, phase }) => event === 'dispatch' && phase === 'cluster')
  assert.equal(clusterDispatches.length, 2)
  assert.ok(clusterDispatches.every((row) => row.phaseMaxTokens === 65_536 && row.maxTokens === 65_536))
  assert.deepEqual(clustered.timeouts, [ORGANIZE_SUMMARY_DEADLINE_MS, 360_000, 360_000])
})

test('custom short deadlineMs passed to llm.summarize and llm.cluster is preserved and not scaled up', async () => {
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  const explicitModel = { ...FLASH_MODEL, explicit: true }
  const slowFixture = createFixture(1, {
    script: async () => {
      await wait(80)
      return {}
    },
  })

  // Custom 25ms summary deadline stays 25ms and triggers timeout (not scaled to 69s)
  const sumRun = await captureTimeouts(() => slowFixture.llm.summarize({
    candidates: [{ id: 's0', title: 'S0', cwd: '/w', updatedAt: NOW, turns: 1, steps: 1 }],
    model: explicitModel,
    deadlineMs: 25,
  }))
  assert.equal(sumRun.result.failed.length, 1)
  assert.deepEqual(sumRun.timeouts, [ORGANIZE_SUMMARY_DEADLINE_MS, 25, 25])

  // Custom 25ms cluster deadline stays 25ms and triggers timeout (not scaled to 360s)
  await assert.rejects(async () => {
    const clusterRun = await captureTimeouts(() => slowFixture.llm.cluster({
      doc: { version: 1, revision: 1, groups: [], ungrouped: [] },
      logic: { preset: 'topic', text: '' },
      entries: [{ sessionId: 's0', title: 'S0', cwd: '/w', updatedAt: NOW, summary: 'Sum' }],
      model: explicitModel,
      deadlineMs: 25,
    }))
    return clusterRun
  }, { code: 'organize-llm-failed', reason: 'timeout' })

  // Verify exact captured timeout value for fast cluster with custom deadlineMs: 40
  const fastFixture = createFixture(1)
  const fastCluster = await captureTimeouts(() => fastFixture.llm.cluster({
    doc: { version: 1, revision: 1, groups: [], ungrouped: [] },
    logic: { preset: 'topic', text: '' },
    entries: [{ sessionId: 's0', title: 'S0', cwd: '/w', updatedAt: NOW, summary: 'Sum' }],
    model: explicitModel,
    deadlineMs: 40,
  }))
  assert.equal(fastCluster.result.chunks, 1)
  assert.deepEqual(fastCluster.timeouts, [ORGANIZE_SUMMARY_DEADLINE_MS, 40])

  // Legacy 8k model keeps exact 45s / 90s deadlines even with reasoningEffort: 'max'
  const wideFixture = createFixture(1, { modelInfo: () => WIDE_INFO })
  const wideRun = await captureTimeouts(() => wideFixture.execute({ mode: 'deep' }))
  assert.equal(wideRun.result.ok, true)
  assert.deepEqual(wideRun.timeouts, [
    ORGANIZE_SUMMARY_DEADLINE_MS,
    ORGANIZE_SUMMARY_DEADLINE_MS,
    ORGANIZE_QUICK_DEADLINE_MS,
  ])
})
