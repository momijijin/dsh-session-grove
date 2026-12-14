import assert from 'node:assert/strict'
import test from 'node:test'
import { setImmediate as turn } from 'node:timers/promises'
import { selectionError } from '../../src/core/organize-candidates.js'
import {
  MAX_ORGANIZE_CONCURRENCY,
  ORGANIZE_CONCURRENCY,
  ORGANIZE_DEFAULT_CONCURRENCY,
  ORGANIZE_LIMITS,
  QUICK_BATCH_CONCURRENCY,
} from '../../src/core/organize-limits.js'
import { createOrganizeLlm, SUMMARY_SYSTEM_PROMPT } from '../../src/host/organize-llm.js'
import { createOrganizeService } from '../../src/host/organize-service.js'
import { estimateOrganizeRun, mountRoutes } from './helpers.js'

const NOW = 1_800_000_000_000
const MODEL = { provider: 'prov', model: 'model' }
const WIDE = { context: { contextWindow: 65536 }, defaultMaxTokens: 8192 }
const STOP = { kind: 'stop' }
const FULL_USAGE = { inputTokens: 10, outputTokens: 5, totalTokens: 15 }
const measure = (role, text) => (role === 'system' ? 4 : 8) + Math.ceil(text.length / 2)

const makeServiceFixture = (count, { script, prepare } = {}) => {
  const records = Array.from({ length: count }, (_, index) => ({
    header: { id: `s${String(index)}`, cwd: `/workspace/p${String(index % 2)}`, origin: 'user' },
    live: false,
  }))
  const base = { version: 1, revision: 1, groups: [], ungrouped: [] }
  const world = {
    now: NOW,
    active: 0,
    peak: 0,
    summaryActive: 0,
    summaryPeak: 0,
    clusterActive: 0,
    clusterPeak: 0,
    calls: [],
    logs: [],
    progress: [],
  }
  const services = {
    tokenMeter: {
      estimateMessage({ role, content }) {
        return measure(role, content[0]?.text ?? '')
      },
    },
    llm: {
      listProviders: () => [{ id: MODEL.provider, name: 'Prov' }],
      listModels: async () => [{ provider: MODEL.provider, id: MODEL.model, name: 'Model' }],
      async prepareCall(input, signal, configure) {
        const { provider, model, ...controls } = input
        const planning = input.maxTokens === undefined
        const info = Object.freeze({ provider, id: model, name: model, ...WIDE })
        if (!planning) await prepare?.(input, signal)
        const config = Object.freeze({ ...(configure?.(Object.freeze(controls), info) ?? controls), provider, model })
        return {
          config,
          async *stream({ system, messages, signal: streamSignal }) {
            const text = messages[0].content[0].text
            const wire = JSON.parse(text.split('\n\nYour previous reply was:')[0])
            const summary = system === SUMMARY_SYSTEM_PROMPT
            const call = { index: world.calls.length, summary, wire, signal: streamSignal }
            world.calls.push(call)
            world.peak = Math.max(world.peak, ++world.active)
            if (summary) world.summaryPeak = Math.max(world.summaryPeak, ++world.summaryActive)
            else world.clusterPeak = Math.max(world.clusterPeak, ++world.clusterActive)
            try {
              const outcome = (await script?.(call, world)) ?? {}
              const usage = Object.hasOwn(outcome, 'usage') ? outcome.usage : FULL_USAGE
              const answer = outcome.value ?? (summary
                ? { summary: `Summary for ${String(wire.id)}`, project: 'proj', stage: 'done', topics: ['t'] }
                : {
                    groups: [{ ref: 'n1', name: 'Grouped', parentId: null }],
                    assignments: wire.sessions.map(({ id }) => ({ sessionId: id, target: 'n1', confidence: 'high' })),
                    unassigned: [],
                  })
              const raw = typeof answer === 'string' ? answer : JSON.stringify(answer)
              if (outcome.throw) throw outcome.throw
              if (raw !== '') yield { type: 'text-delta', index: 0, text: raw }
              if (usage) yield { type: 'usage', usage }
              yield { type: 'finish', reason: outcome.finish ?? STOP }
            } finally {
              world.active -= 1
              if (summary) world.summaryActive -= 1
              else world.clusterActive -= 1
            }
          },
        }
      },
    },
    agentDefaultModel: { currentSelection: () => MODEL },
    sessionController: {
      modelCatalog: async () => ({
        groups: [{ id: MODEL.provider, name: 'Prov', models: [{ id: MODEL.model, name: 'Model' }] }],
      }),
    },
    sessionQuery: {
      listSessions: async () => records,
      readSession: async () => null,
      readTitleSnapshots: () => new Map(),
    },
    sessions: { get: () => null },
    sessionProjections: { snapshot: () => undefined, stateOf: () => undefined },
    sessionProjectionCache: {
      cachedSnapshot: ({ id }) => ({
        values: {
          title: `Title ${id}`,
          turnOutline: { turns: [{ turn: 1, seq: 1, prompt: `prompt ${id}`, response: `resp ${id}` }] },
          sessionStats: { turns: 1, steps: 2 },
          sessionListMetadata: { blank: false, lastPromptAt: NOW - 1000 },
        },
      }),
      cachedPredecessorTitle: () => undefined,
    },
    sessionPersistence: {
      stat: () => ({ revision: 1, sizeBytes: 64 }),
    },
    workspaceRegistry: { archivedSessionIds: [] },
    agents: { get: () => null },
  }
  const profileManager = {
    activeId: () => 'default',
    peekFor: async () => ({ kind: 'ok', doc: base, revision: 1 }),
  }
  const service = createOrganizeService({
    profileManager,
    getService: (name) => services[name] ?? null,
    enabled: () => true,
    now: () => world.now,
    log: (event) => world.logs.push(event),
  })
  return { service, world, services, records }
}

const makeDirectLlm = ({ script, onPrepare } = {}) => {
  const logs = []
  let active = 0
  let peak = 0
  const calls = []
  const fakeLlm = {
    listProviders: () => [{ id: MODEL.provider, name: 'Prov' }],
    listModels: async () => [{ provider: MODEL.provider, id: MODEL.model, name: 'Model' }],
    async prepareCall(input, signal, configure) {
      const { provider, model, ...controls } = input
      const info = Object.freeze({ provider, id: model, name: model, ...WIDE })
      if (input.maxTokens !== undefined) await onPrepare?.(input, signal)
      const config = Object.freeze({ ...(configure?.(Object.freeze(controls), info) ?? controls), provider, model })
      return {
        config,
        async *stream({ system, messages, signal: streamSignal }) {
          const text = messages[0].content[0].text
          const wire = JSON.parse(text.split('\n\nYour previous reply was:')[0])
          const call = { index: calls.length, system, wire, signal: streamSignal }
          calls.push(call)
          peak = Math.max(peak, ++active)
          try {
            const outcome = (await script?.(call)) ?? {}
            if (outcome.throw) throw outcome.throw
            const raw = typeof outcome.value === 'string' ? outcome.value : JSON.stringify(outcome.value ?? {})
            if (raw !== '') yield { type: 'text-delta', index: 0, text: raw }
            if (outcome.usage !== null) yield { type: 'usage', usage: outcome.usage ?? FULL_USAGE }
            yield { type: 'finish', reason: outcome.finish ?? STOP }
          } finally {
            active -= 1
          }
        },
      }
    },
  }
  const services = {
    llm: fakeLlm,
    tokenMeter: { estimateMessage: ({ role, content }) => measure(role, content[0]?.text ?? '') },
    agentDefaultModel: { currentSelection: () => MODEL },
  }
  const llm = createOrganizeLlm({
    getService: (name) => services[name] ?? null,
    log: (event) => logs.push(event),
  })
  return { llm, logs, calls, getPeak: () => peak, getActive: () => active }
}

const mountRouteHost = async (count = 4) => {
  const { services } = makeServiceFixture(count)
  const mounted = await mountRoutes({
    services: { ...services, connection: { requestRejection: () => undefined } },
    organizeEnabled: true,
    now: () => NOW,
  })
  return { mounted, cleanup: mounted.cleanup }
}

/* ----------------------------------------------------- core limits & schema */

test('organize limits export concurrency constants and selectionError validates concurrency 1..8', () => {
  assert.equal(ORGANIZE_DEFAULT_CONCURRENCY, 3)
  assert.equal(MAX_ORGANIZE_CONCURRENCY, 8)
  assert.equal(QUICK_BATCH_CONCURRENCY, 2)
  assert.equal(ORGANIZE_CONCURRENCY, 1)
  assert.equal(Object.isFrozen(ORGANIZE_LIMITS), true)
  assert.equal(ORGANIZE_LIMITS.ORGANIZE_DEFAULT_CONCURRENCY, 3)
  assert.equal(ORGANIZE_LIMITS.MAX_ORGANIZE_CONCURRENCY, 8)

  assert.equal(selectionError({}), null)
  for (let n = 1; n <= MAX_ORGANIZE_CONCURRENCY; n += 1) {
    assert.equal(selectionError({ concurrency: n }), null)
  }
  for (const invalid of [0, -1, 9, 1.5, '3', null, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    assert.deepEqual(selectionError({ concurrency: invalid }), {
      reason: 'concurrency',
      message: `concurrency must be an integer from 1 to ${MAX_ORGANIZE_CONCURRENCY}`,
    })
  }
})

/* ----------------------------------------------------- host routes & replay */

test('/organize/estimate validates concurrency (422) and rejects same-runId concurrency drift (409)', async (t) => {
  const host = await mountRouteHost(4)
  t.after(host.cleanup)

  for (const value of [0, 9, 1.5, '3', null]) {
    const res = await estimateOrganizeRun(host.mounted, { concurrency: value })
    assert.equal(res.res.statusCode, 422)
    assert.equal(res.json.code, 'organize-invalid')
    assert.equal(res.json.reason, 'concurrency')
    assert.equal(res.json.admission, undefined)
  }

  const first = await estimateOrganizeRun(host.mounted, { runId: 'run-c-1', concurrency: 3 })
  assert.equal(first.res.statusCode, 200)
  assert.equal(first.json.ok, true)
  assert.ok(first.json.admission?.token)

  const sameReplay = await estimateOrganizeRun(host.mounted, { runId: 'run-c-1', concurrency: 3 })
  assert.equal(sameReplay.res.statusCode, 200)
  assert.equal(sameReplay.json.admission.token, first.json.admission.token)

  const drifted = await estimateOrganizeRun(host.mounted, { runId: 'run-c-1', concurrency: 5 })
  assert.equal(drifted.res.statusCode, 409)
  assert.equal(drifted.json.code, 'organize-run-conflict')

  const omittedBase = await estimateOrganizeRun(host.mounted, { runId: 'run-c-2' })
  assert.equal(omittedBase.res.statusCode, 200)
  const omittedDrifted = await estimateOrganizeRun(host.mounted, { runId: 'run-c-2', concurrency: 2 })
  assert.equal(omittedDrifted.res.statusCode, 409)
  assert.equal(omittedDrifted.json.code, 'organize-run-conflict')
})

/* ------------------------------------------------------- estimate timeMs */

test('estimate.timeMs decreases monotonically as concurrency increases in quick and deep modes', async () => {
  const { service } = makeServiceFixture(8)
  const baseBody = { profileId: 'default', logic: { preset: '', text: '' }, batchSize: 1 }

  for (const mode of ['quick', 'deep']) {
    const estimates = []
    for (const concurrency of [1, 2, 4, 8]) {
      const reply = await service.estimate({ ...baseBody, mode, concurrency })
      estimates.push(reply.estimate)
    }
    assert.ok(estimates[0].timeMs > estimates[1].timeMs, `${mode}: c=1 > c=2`)
    assert.ok(estimates[1].timeMs > estimates[2].timeMs, `${mode}: c=2 > c=4`)
    assert.ok(estimates[2].timeMs > estimates[3].timeMs, `${mode}: c=4 > c=8`)
    for (const est of estimates.slice(1)) {
      assert.equal(est.calls, estimates[0].calls)
      assert.equal(est.inputTokens, estimates[0].inputTokens)
      assert.equal(est.outputTokens, estimates[0].outputTokens)
      assert.equal(est.totalTokens, estimates[0].totalTokens)
    }
  }
})

/* ------------------------------------------ quick & deep peak concurrency */

test('quick mode honors concurrency=4 with out-of-order completion and defaults to 2 when omitted', async () => {
  const gates = Array.from({ length: 8 }, () => Promise.withResolvers())
  const started = []
  const { service, world } = makeServiceFixture(8, {
    script: async (call) => {
      const id = call.wire.sessions[0].id
      const num = Number(id.slice(1))
      started.push(num)
      if (started.length === 4) {
        // Release in reverse order so batch 3 finishes before batch 0.
        for (let i = 7; i >= 0; i -= 1) gates[i].resolve()
      }
      await gates[num].promise
      return {
        value: {
          groups: [{ ref: `g${num}`, name: `Group ${num}`, parentId: null }],
          assignments: [{ sessionId: id, target: `g${num}`, confidence: 'high' }],
          unassigned: [],
        },
      }
    },
  })
  const result = await service.executePlan({
    profileId: 'default',
    runId: 'quick-c4',
    mode: 'quick',
    logic: { preset: '', text: '' },
    modelSelection: MODEL,
    batchSize: 1,
    concurrency: 4,
  })
  assert.equal(result.ok, true)
  assert.equal(world.peak, 4)
  assert.deepEqual(result.items.map((item) => item.sessionId), ['s0', 's1', 's2', 's3', 's4', 's5', 's6', 's7'])
  assert.deepEqual(result.groups.map((g) => g.name), ['Group 0', 'Group 1', 'Group 2', 'Group 3', 'Group 4', 'Group 5', 'Group 6', 'Group 7'])

  // Legacy omitted concurrency stays bounded by QUICK_BATCH_CONCURRENCY (2).
  const legacyGates = Array.from({ length: 4 }, () => Promise.withResolvers())
  let legacyStarted = 0
  const legacy = makeServiceFixture(4, {
    script: async (call) => {
      const num = Number(call.wire.sessions[0].id.slice(1))
      legacyStarted += 1
      if (legacyStarted === 2) {
        await turn()
        for (const gate of legacyGates) gate.resolve()
      }
      await legacyGates[num].promise
      return {}
    },
  })
  await legacy.service.executePlan({
    profileId: 'default',
    runId: 'quick-default',
    mode: 'quick',
    logic: { preset: '', text: '' },
    modelSelection: MODEL,
    batchSize: 1,
  })
  assert.equal(legacy.world.peak, QUICK_BATCH_CONCURRENCY)
})

test('deep mode runs summaries and cluster batches concurrently at concurrency=3 with deterministic index merge', async () => {
  const summaryGates = Array.from({ length: 6 }, () => Promise.withResolvers())
  const clusterGates = Array.from({ length: 6 }, () => Promise.withResolvers())
  let summaryStarted = 0
  let clusterStarted = 0
  const { service, world } = makeServiceFixture(6, {
    script: async (call) => {
      if (call.summary) {
        const num = Number(call.wire.id.slice(1))
        summaryStarted += 1
        if (summaryStarted === 3) {
          for (let i = 5; i >= 0; i -= 1) summaryGates[i].resolve()
        }
        await summaryGates[num].promise
        return { value: { summary: `Sum ${num}`, project: 'p', stage: 'done', topics: ['t'] } }
      }
      const num = Number(call.wire.sessions[0].id.slice(1))
      clusterStarted += 1
      if (clusterStarted === 3) {
        for (let i = 5; i >= 0; i -= 1) clusterGates[i].resolve()
      }
      await clusterGates[num].promise
      return {
        value: {
          groups: [{ ref: `r${num}`, name: `Cluster ${num}`, parentId: null }],
          assignments: [{ sessionId: `s${num}`, target: `r${num}`, confidence: 'high' }],
          unassigned: [],
        },
      }
    },
  })
  const result = await service.executePlan({
    profileId: 'default',
    runId: 'deep-c3',
    mode: 'deep',
    logic: { preset: '', text: '' },
    modelSelection: MODEL,
    batchSize: 1,
    concurrency: 3,
  })
  assert.equal(result.ok, true)
  assert.equal(world.summaryPeak, 3)
  assert.equal(world.clusterPeak, 3)
  assert.deepEqual(result.items.map((item) => item.sessionId), ['s0', 's1', 's2', 's3', 's4', 's5'])
  // Even though later cluster batches finished before batch 0, merged groups
  // preserve exact planned workspace-bucket batch order (p0: 0,2,4 then p1: 1,3,5).
  assert.deepEqual(result.groups.map((g) => g.name), ['Cluster 0', 'Cluster 2', 'Cluster 4', 'Cluster 1', 'Cluster 3', 'Cluster 5'])
})

/* --------------------------- summarize sibling cancellation & accounting */

test('summarize terminal error aborts siblings without spurious session-failed or onItem(false) and joins cleanly', async () => {
  const w1Entered = Promise.withResolvers()
  const w1Release = Promise.withResolvers()
  let w1Aborted = false
  let w1Drained = false
  const itemEvents = []
  const { llm, logs } = makeDirectLlm({
    script: async (call) => {
      if (call.wire.id === 's0') {
        await w1Entered.promise
        return {
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
          finish: { kind: 'error', failure: { code: 'QUOTA', message: 'quota' } },
        }
      }
      if (call.wire.id === 's1') {
        w1Entered.resolve()
        call.signal.addEventListener('abort', () => { w1Aborted = true }, { once: true })
        await w1Release.promise
        w1Drained = true
        return {
          usage: { inputTokens: 4, outputTokens: 1, totalTokens: 5 },
          finish: { kind: 'aborted' },
        }
      }
      return { value: { summary: 'never' } }
    },
  })
  const candidates = Array.from({ length: 5 }, (_, i) => ({ id: `s${i}`, title: `T${i}`, cwd: '/w' }))
  let settled = false
  const run = llm.summarize({
    candidates,
    model: MODEL,
    concurrency: 2,
    runId: 'sum-term',
    onItem: (ok) => itemEvents.push(ok),
  }).finally(() => { settled = true })

  await w1Entered.promise
  await turn()
  await turn()
  assert.equal(w1Aborted, true, 'sibling stream must receive abort signal')
  assert.equal(settled, false, 'summarize must join in-flight sibling before rejecting')
  w1Release.resolve()

  await assert.rejects(run, (error) => {
    assert.equal(error.code, 'organize-llm-failed')
    assert.equal(error.reason, 'quota')
    assert.equal(error.calls, 2)
    assert.deepEqual(error.usage, { inputTokens: 14, outputTokens: 6, totalTokens: 20 })
    return true
  })
  assert.equal(w1Drained, true)
  // Only s0 emitted session-failed and onItem(false); cancelled sibling s1 must NOT.
  const sessionFailed = logs.filter((entry) => entry.event === 'session-failed')
  assert.equal(sessionFailed.length, 1)
  assert.equal(sessionFailed[0].reason, 'quota')
  assert.deepEqual(itemEvents, [false])
})

test('wrapConcurrentCheck pre-dispatch sibling interception yields exact counters without double-counting (summarize & cluster)', async () => {
  // 1. summarize: Worker 0 fails with quota (calls=1, usage=10/5/15) while Worker 1 is paused in assertCurrent.
  {
    const w1InGuard = Promise.withResolvers()
    const w1ResumeGuard = Promise.withResolvers()
    const w0Done = Promise.withResolvers()
    let guardCalls = 0
    const itemEvents = []
    const { llm, logs, calls } = makeDirectLlm({
      script: async (call) => {
        if (call.wire.id === 's0') {
          await w1InGuard.promise
          return {
            usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
            finish: { kind: 'error', failure: { code: 'QUOTA', message: 'quota' } },
          }
        }
        throw new Error('Worker 1 must not dispatch stream after pre-dispatch abort')
      },
    })
    const assertCurrent = async () => {
      guardCalls += 1
      if (guardCalls === 2) {
        w1InGuard.resolve()
        await w1ResumeGuard.promise
      }
      return () => {}
    }
    const candidates = [{ id: 's0', title: 'T0', cwd: '/w' }, { id: 's1', title: 'T1', cwd: '/w' }]
    const run = llm.summarize({
      candidates,
      model: MODEL,
      concurrency: 2,
      runId: 'sum-pre-dispatch',
      assertCurrent,
      onItem: (ok) => {
        itemEvents.push(ok)
        w0Done.resolve()
      },
    })
    await w0Done.promise
    await turn()
    w1ResumeGuard.resolve()
    await assert.rejects(run, (error) => {
      assert.equal(error.code, 'organize-llm-failed')
      assert.equal(error.reason, 'quota')
      assert.equal(error.calls, 1, 'must NOT double-count Worker 0 calls via Worker 1 pre-dispatch guard')
      assert.deepEqual(error.usage, { inputTokens: 10, outputTokens: 5, totalTokens: 15 })
      return true
    })
    assert.equal(calls.length, 1)
    assert.deepEqual(itemEvents, [false])
    assert.equal(logs.filter((entry) => entry.event === 'session-failed').length, 1)
  }

  // 2. cluster: Worker 0 fails with quota (calls=1, usage=12/6/18) while Worker 1 is paused in assertCurrent.
  {
    const w1InGuard = Promise.withResolvers()
    const w1ResumeGuard = Promise.withResolvers()
    let guardCalls = 0
    const { llm, calls } = makeDirectLlm({
      script: async (call) => {
        if (call.wire.sessions[0].id === 's0') {
          await w1InGuard.promise
          return {
            usage: { inputTokens: 12, outputTokens: 6, totalTokens: 18 },
            finish: { kind: 'error', failure: { code: 'QUOTA', message: 'quota' } },
          }
        }
        throw new Error('Worker 1 must not dispatch stream after pre-dispatch abort')
      },
    })
    const assertCurrent = async () => {
      guardCalls += 1
      if (guardCalls === 2) {
        w1InGuard.resolve()
        await w1ResumeGuard.promise
      }
      return () => {}
    }
    const requests = [
      { system: 'sys', user: JSON.stringify({ sessions: [{ id: 's0' }] }), maxTokens: 512, sessionIds: ['s0'], candidateCount: 1 },
      { system: 'sys', user: JSON.stringify({ sessions: [{ id: 's1' }] }), maxTokens: 512, sessionIds: ['s1'], candidateCount: 1 },
    ]
    const run = llm.cluster({
      doc: { version: 1, groups: [], ungrouped: [] },
      requests,
      model: MODEL,
      concurrency: 2,
      runId: 'cluster-pre-dispatch',
      assertCurrent,
    })
    await w1InGuard.promise
    // Wait until Worker 0's stream has failed and triggered siblings.abort before releasing Worker 1.
    await turn()
    await turn()
    await turn()
    w1ResumeGuard.resolve()
    await assert.rejects(run, (error) => {
      assert.equal(error.code, 'organize-llm-failed')
      assert.equal(error.reason, 'quota')
      assert.equal(error.calls, 1, 'cluster must NOT double-count Worker 0 calls via Worker 1 pre-dispatch guard')
      assert.deepEqual(error.usage, { inputTokens: 12, outputTokens: 6, totalTokens: 18 })
      return true
    })
    assert.equal(calls.length, 1)
  }
})

test('summarize non-terminal single failure does not abort siblings and preserves ordered survivors', async () => {
  const { llm, getPeak } = makeDirectLlm({
    script: async (call) => {
      await turn()
      if (call.wire.id === 's0') return { value: 'not-json' }
      return { value: { summary: `OK ${call.wire.id}`, project: 'p', stage: 'done', topics: [] } }
    },
  })
  const candidates = Array.from({ length: 6 }, (_, i) => ({ id: `s${i}`, title: `T${i}`, cwd: '/w' }))
  const result = await llm.summarize({ candidates, model: MODEL, concurrency: 3 })
  assert.ok(getPeak() >= 2)
  assert.deepEqual(result.failed, ['s0'])
  assert.deepEqual(result.summaries.map((s) => s.sessionId), ['s1', 's2', 's3', 's4', 's5'])
  assert.equal(result.tooManyFailures, false)
})

/* ------------------------------------------- cluster fail-fast & join */

test('cluster fail-fast aborts in-flight sibling, joins cleanly, and skips queued batches', async () => {
  const b1Entered = Promise.withResolvers()
  const b1Release = Promise.withResolvers()
  let b1Aborted = false
  let b1Drained = false
  const { llm, calls } = makeDirectLlm({
    script: async (call) => {
      const id = call.wire.sessions[0].id
      if (id === 's0') {
        await b1Entered.promise
        return {
          usage: { inputTokens: 20, outputTokens: 10, totalTokens: 30 },
          finish: { kind: 'error', failure: { code: 'AUTH', message: 'denied' } },
        }
      }
      if (id === 's1') {
        b1Entered.resolve()
        call.signal.addEventListener('abort', () => { b1Aborted = true }, { once: true })
        await b1Release.promise
        b1Drained = true
        return {
          usage: { inputTokens: 6, outputTokens: 2, totalTokens: 8 },
          finish: { kind: 'aborted' },
        }
      }
      throw new Error(`Batch ${id} should never start after abort`)
    },
  })
  const requests = ['s0', 's1', 's2', 's3'].map((id) => ({
    system: 'sys',
    user: JSON.stringify({ sessions: [{ id }] }),
    maxTokens: 512,
    sessionIds: [id],
    candidateCount: 1,
  }))
  let settled = false
  const run = llm.cluster({
    doc: { version: 1, groups: [], ungrouped: [] },
    requests,
    model: MODEL,
    concurrency: 2,
    runId: 'cluster-fail-fast',
  }).finally(() => { settled = true })

  await b1Entered.promise
  await turn()
  await turn()
  assert.equal(b1Aborted, true)
  assert.equal(settled, false, 'cluster must wait for in-flight sibling to settle')
  b1Release.resolve()

  await assert.rejects(run, (error) => {
    assert.equal(error.code, 'organize-llm-failed')
    assert.equal(error.reason, 'auth')
    assert.equal(error.calls, 2)
    assert.deepEqual(error.usage, { inputTokens: 26, outputTokens: 12, totalTokens: 38 })
    return true
  })
  assert.equal(b1Drained, true)
  assert.equal(calls.length, 2)
})

/* ------------------- direct calls, caller AbortError, non-LLM error boundary */

test('direct summarize and cluster work without assertCurrent under concurrency=3', async () => {
  const { llm, getPeak } = makeDirectLlm({
    script: async (call) => {
      await turn()
      if (call.system === SUMMARY_SYSTEM_PROMPT) {
        return { value: { summary: `Direct ${call.wire.id}`, project: 'p', stage: 'done', topics: [] } }
      }
      const id = call.wire.sessions[0].id
      return {
        value: {
          groups: [{ ref: `g_${id}`, name: `G ${id}`, parentId: null }],
          assignments: [{ sessionId: id, target: `g_${id}`, confidence: 'high' }],
          unassigned: [],
        },
      }
    },
  })
  const candidates = ['s0', 's1', 's2'].map((id) => ({ id, title: id, cwd: '/w' }))
  const sum = await llm.summarize({ candidates, model: MODEL, concurrency: 3 })
  assert.equal(sum.summaries.length, 3)
  assert.equal(getPeak(), 3)

  const requests = ['s0', 's1', 's2'].map((id) => ({
    system: 'sys',
    user: JSON.stringify({ sessions: [{ id }] }),
    maxTokens: 512,
    sessionIds: [id],
    candidateCount: 1,
  }))
  const cl = await llm.cluster({ doc: { version: 1, groups: [], ungrouped: [] }, requests, model: MODEL, concurrency: 3 })
  assert.equal(cl.chunks, 3)
  assert.deepEqual(cl.raw.groups.map((g) => g.name), ['G s0', 'G s1', 'G s2'])
})

test('caller AbortError takes unmodified precedence in summarize and cluster', async () => {
  for (const mode of ['summarize', 'cluster']) {
    const controller = new AbortController()
    const customAbort = new DOMException('caller-stop', 'AbortError')
    const entered = Promise.withResolvers()
    const { llm } = makeDirectLlm({
      script: async (call) => {
        entered.resolve()
        await new Promise((resolve) => {
          if (call.signal.aborted) resolve()
          else call.signal.addEventListener('abort', resolve, { once: true })
        })
        return { finish: { kind: 'aborted' } }
      },
    })
    const promise = mode === 'summarize'
      ? llm.summarize({
          candidates: [{ id: 's0', title: 'T0', cwd: '/w' }, { id: 's1', title: 'T1', cwd: '/w' }],
          model: MODEL,
          concurrency: 2,
          signal: controller.signal,
        })
      : llm.cluster({
          doc: { version: 1, groups: [], ungrouped: [] },
          requests: ['s0', 's1'].map((id) => ({
            system: 'sys',
            user: JSON.stringify({ sessions: [{ id }] }),
            maxTokens: 512,
            sessionIds: [id],
            candidateCount: 1,
          })),
          model: MODEL,
          concurrency: 2,
          signal: controller.signal,
        })
    await entered.promise
    controller.abort(customAbort)
    await assert.rejects(promise, (error) => {
      assert.equal(error, customAbort)
      assert.equal(Object.hasOwn(error, 'calls'), false)
      assert.equal(Object.hasOwn(error, 'usage'), false)
      return true
    })
  }
})

test('non-LLM fatal errors rethrow unmodified without withCounters and without session-failed', async () => {
  for (const mode of ['summarize', 'cluster']) {
    const staleError = Object.assign(new Error('stale'), { status: 409, code: 'organize-stale' })
    const itemEvents = []
    let checked = 0
    const { llm, logs } = makeDirectLlm({
      script: async () => {
        await turn()
        return { value: { summary: 'ok' } }
      },
    })
    const assertCurrent = async () => {
      checked += 1
      if (checked === 1) throw staleError
      return () => {}
    }
    const promise = mode === 'summarize'
      ? llm.summarize({
          candidates: [{ id: 's0', title: 'T0', cwd: '/w' }, { id: 's1', title: 'T1', cwd: '/w' }],
          model: MODEL,
          concurrency: 2,
          assertCurrent,
          onItem: (ok) => itemEvents.push(ok),
        })
      : llm.cluster({
          doc: { version: 1, groups: [], ungrouped: [] },
          requests: ['s0', 's1'].map((id) => ({
            system: 'sys',
            user: JSON.stringify({ sessions: [{ id }] }),
            maxTokens: 512,
            sessionIds: [id],
            candidateCount: 1,
          })),
          model: MODEL,
          concurrency: 2,
          assertCurrent,
        })
    await assert.rejects(promise, (error) => {
      assert.equal(error, staleError)
      assert.equal(Object.hasOwn(error, 'calls'), false)
      assert.equal(Object.hasOwn(error, 'usage'), false)
      return true
    })
    assert.equal(logs.filter((entry) => entry.event === 'session-failed').length, 0)
    assert.deepEqual(itemEvents, [])
  }
})
