import assert from 'node:assert/strict'
import test from 'node:test'
import { setImmediate as turn } from 'node:timers/promises'
import { ORGANIZE_PLAN_TTL_MS } from '../../src/host/constants.js'
import { SUMMARY_SYSTEM_PROMPT } from '../../src/host/organize-llm.js'
import { createOrganizeService } from '../../src/host/organize-service.js'

const NOW = 1_800_000_000_000
const PRIVATE = 'private-session-text'
const STOP = { kind: 'stop' }
const MODEL = { provider: 'chosen', model: 'chosen-model', reasoningEffort: 'high' }
const FULL_USAGE = { inputTokens: 7, outputTokens: 3, totalTokens: 10 }
const GROUP = { ref: 'n', name: 'New group', parentId: null }
const reply = (wire, groups = [GROUP]) => ({
  groups,
  assignments: wire.sessions.map(({ id }) => ({ sessionId: id, target: 'n', confidence: 'high' })),
  unassigned: [],
})
const coded = (code) => Object.assign(new Error(code), { code, status: 409 })

const WIDE = { context: { contextWindow: 65536 }, defaultMaxTokens: 8192 }
const NARROW = { context: { contextWindow: 1350 }, defaultMaxTokens: 128 }
const budgetExceeded = { code: 'organize-too-large', reason: 'model-budget-exceeded' }
const budgetUnavailable = { code: 'organize-unavailable', reason: 'model-budget-unavailable' }
const measure = (role, text) => (role === 'system' ? 4 : 8) + Math.ceil(text.length / 2)

const fixture = (count, {
  script, prepare, scan, peek, excluded = false, preflightError,
  modelInfo = () => WIDE, meter = measure, groups = [], multiWorkspace = false,
  outline = [{ prompt: PRIVATE, response: PRIVATE }], title = (id) => `${PRIVATE}-${id}`,
} = {}) => {
  const records = Array.from({ length: count }, (_, index) => ({
    header: { id: `s${String(index)}`, cwd: `/workspace/${multiWorkspace ? ['z', 'a'][index % 2] : PRIVATE}`, origin: 'user' }, live: false,
  }))
  if (excluded) records.push({ header: { id: 'excluded', origin: 'subagent' }, live: false })
  const base = { version: 1, revision: 1, groups, ungrouped: [] }
  const world = {
    now: NOW, profileId: 'default', revision: 1, enabled: true, active: 0, peak: 0,
    calls: [], prepares: [], meters: [], forbidden: [], progress: [], logs: [],
    provider: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
  }
  const forbidden = (operation) => () => {
    world.forbidden.push(operation)
    throw new Error(`forbidden: ${operation}`)
  }
  const services = {
    tokenMeter: meter === null ? null : {
      estimateMessage({ role, content }) {
        const text = content[0]?.text ?? ''
        world.meters.push({ role, text })
        return meter(role, text)
      },
      measure: forbidden('meter history'),
      contextPressure: forbidden('history pressure'),
    },
    llm: {
      listProviders: () => [{ id: 'fallback' }, { id: MODEL.provider }],
      listModels: async () => [{ id: 'fallback-model' }],
      async prepareCall(input, signal, configure) {
        const { provider, model, ...controls } = input
        const planning = input.maxTokens === undefined
        const info = Object.freeze({ provider, id: model, name: model, ...modelInfo(planning) })
        if (planning && preflightError) {
          world.prepares.push({ ...input })
          throw preflightError
        }
        if (!planning) await prepare?.(input, signal)
        const config = Object.freeze({ ...(configure?.(Object.freeze(controls), info) ?? controls), provider, model })
        world.prepares.push(config)
        let dispatched = false
        return {
          config,
          async *stream({ system, messages, signal: streamSignal, ...streamConfig }) {
            assert.equal(dispatched, false, 'prepared handles are one-shot')
            assert.deepEqual(streamConfig, config, 'send using the handle’s own config')
            dispatched = true
            const text = messages[0].content[0].text
            const wire = JSON.parse(text.split('\n\nYour previous reply was:')[0])
            const call = {
              index: world.calls.length, summary: system === SUMMARY_SYSTEM_PROMPT, wire,
              repair: wire !== null && text.includes('Your previous reply was:'), signal: streamSignal, config: streamConfig,
              system, text, contextWindow: info.context?.contextWindow,
            }
            world.calls.push(call)
            world.peak = Math.max(world.peak, ++world.active)
            try {
              const outcome = await script?.(call, world) ?? {}
              const usage = Object.hasOwn(outcome, 'usage') ? outcome.usage : FULL_USAGE
              const answer = outcome.value ?? (call.summary ? { summary: 'Short summary' } : reply(wire))
              const raw = typeof answer === 'string' ? answer : JSON.stringify(answer)
              for (const chunk of outcome.chunks ?? []) yield { type: 'usage', ...chunk }
              if (usage !== null) {
                for (const field of Object.keys(world.provider)) world.provider[field] += usage[field] ?? 0
                if (outcome.finalUsage !== true) yield { type: 'usage', usage }
              }
              if (outcome.throwError) throw outcome.throwError
              yield { type: 'text-delta', text: raw }
              yield { type: 'finish', reason: outcome.finish ?? STOP, ...(outcome.finalUsage ? { usage } : {}) }
            } finally {
              world.active -= 1
            }
          },
        }
      },
    },
    agentDefaultModel: { currentSelection: () => ({ provider: 'fallback', model: 'fallback-model' }) },
    sessionController: { modelCatalog: async () => ({ groups: [{ id: MODEL.provider, models: [{
      id: MODEL.model, reasoning: { efforts: [{ id: 'high', name: 'High' }] },
    }] }] }) },
    sessionQuery: {
      listSessions: async () => { await scan?.(); return records },
      readSession: forbidden('read session'),
      readTitleSnapshots: forbidden('read title snapshots'),
    },
    sessions: { get: () => null },
    sessionProjections: { snapshot: () => undefined, stateOf: () => undefined },
    sessionProjectionCache: {
      cachedSnapshot: ({ id }) => ({ values: {
        title: title(id),
        turnOutline: { turns: outline },
        sessionStats: { turns: 1, steps: 1 }, sessionListMetadata: { blank: false },
      } }),
      cachedPredecessorTitle: () => undefined,
    },
    sessionPersistence: {
      stat: () => ({ revision: 1, sizeBytes: 1000 }), open: forbidden('open session'), write: forbidden('write session'),
    },
    workspaceRegistry: { archivedSessionIds: [] },
    agents: { get: () => null },
  }
  const service = createOrganizeService({
    profileManager: {
      activeId: async () => world.profileId,
      peekFor: async (id) => {
        const revision = world.revision
        await peek?.(id)
        return { kind: 'ok', revision, doc: { ...base, revision } }
      },
    },
    getService: (name) => {
      if (name === 'compaction') forbidden('lookup compaction')()
      return services[name]
    },
    enabled: () => world.enabled,
    now: () => world.now, log: (event) => world.logs.push(event),
  })
  const request = {
    profileId: 'default', docRevision: 1, runId: 'run', mode: 'quick',
    modelSelection: MODEL, logic: { preset: 'topic', text: '' }, allowOverLimit: true, confirmDeep: true,
  }
  const execute = (overrides = {}, controls = {}) => service.executePlan({ ...request, ...overrides }, {
    assertCurrent: async () => {
      if (world.profileId !== request.profileId || world.revision !== request.docRevision) throw coded('organize-stale')
    },
    onProgress: (event) => world.progress.push(event),
    ...controls,
  })
  const apply = ({ planId }) => service.apply({
    planId, profileId: 'default', baseRevision: 1, groups: [], assignments: [], allowChanged: false,
  })
  const estimate = (overrides = {}) => service.estimate({ ...request, ...overrides })
  return { service, world, execute, apply, estimate, services }
}

for (const [boundary, source, expected] of [
  ['host check', 'preflight-host-check'],
  ['LLM resolution', 'preflight-llm-service'],
  ['catalog', 'preflight-catalog', { code: 'organize-unavailable', reason: 'no-model-catalog' }],
  ['selection', 'preflight-selection'],
]) {
  test('review regression: ' + boundary + ' preserves preflight failures without rereading aborted', async () => {
    for (const runId of ['run', undefined]) {
      const { execute, world, services } = fixture(1)
      const failure = coded('organize-stale')
      const { signal } = new AbortController()
      let signalReads = 0
      let attempts = 0
      const reject = () => { attempts += 1; throw failure }
      Object.defineProperty(signal, 'aborted', { get() { signalReads += 1; throw new Error(PRIVATE) } })
      const modelSelection = { ...MODEL }
      const controls = { signal }
      if (boundary === 'host check') controls.assertCurrent = reject
      if (boundary === 'LLM resolution') Object.defineProperty(services.llm, 'prepareCall', { get: reject })
      if (boundary === 'catalog') services.sessionController.modelCatalog = reject
      if (boundary === 'selection') Object.defineProperty(modelSelection, 'model', { get() {
        if (attempts === 0) { attempts += 1; return MODEL.model }
        return reject()
      } })

      await assert.rejects(execute({ runId, modelSelection }, controls), expected ?? ((error) => error === failure))
      assert.equal(signalReads, 0)
      assert.equal(attempts, boundary === 'selection' ? 2 : 1)
      assert.deepEqual(world.prepares, [])
      assert.deepEqual(world.calls, [])
      assert.deepEqual(world.logs.filter(({ event }) => event === 'preflight-source').map((row) => row.source),
        runId ? [source] : [])
    }
  })
}

test('review regression: invalid explicit effort does not re-read the selected provider', async () => {
  for (const runId of ['run', undefined]) {
    const { execute, world } = fixture(1)
    let providerReads = 0
    const modelSelection = { ...MODEL, reasoningEffort: 'unsupported',
      get provider() {
        if (++providerReads > 2) throw new Error(PRIVATE)
        return MODEL.provider
      },
    }
    await assert.rejects(execute({ runId, modelSelection }), { code: 'organize-unavailable', reason: 'invalid-effort' })
    assert.equal(providerReads, 2)
    assert.deepEqual(world.prepares, [])
    assert.deepEqual(world.calls, [])
    const rows = world.logs.filter(({ event }) => event === 'preflight-source')
    assert.deepEqual(rows.map(({ source, model, reason }) => [source, model, reason]),
      runId ? [['preflight-selection', MODEL.model, 'invalid-effort']] : [])
  }
})

test('review regression: preflight records cancellation at the existing business check', async () => {
  for (const boundary of ['first host check', 'host recheck', 'after catalog']) {
    for (const runId of ['run', undefined]) {
      const { execute, world, services } = fixture(1)
      const controller = new AbortController()
      const failure = coded('organize-stale')
      const abort = () => controller.abort(failure)
      if (boundary === 'first host check') abort()
      if (boundary === 'after catalog') services.sessionController.modelCatalog = async () => { abort(); return null }
      let signalReads = 0
      Object.defineProperty(controller.signal, 'aborted', { get() { signalReads += 1; throw new Error(PRIVATE) } })
      const controls = { signal: controller.signal }
      if (boundary === 'host recheck') controls.assertCurrent = abort
      await assert.rejects(execute({ runId }, controls), (error) => error === failure)
      assert.equal(signalReads, 0)
      assert.deepEqual(world.prepares, [])
      assert.deepEqual(world.calls, [])
      assert.deepEqual(world.logs.filter(({ event }) => event === 'preflight-source').map((row) => row.source),
        runId ? ['abort-signal'] : [])
    }
  }
})

const stages = (events) => [...new Set(events.map(({ stage }) => stage))]
const lastProgress = (world, stage) => world.progress.findLast((event) => event.stage === stage && event.progress)?.progress
const usageUpdates = (world) => world.progress.flatMap((event) => event.usage ? [event.usage] : [])

test('estimates and runs only the explicitly selected candidates in host order at the requested batch cap', async () => {
  const { world, estimate, execute } = fixture(3, { excluded: true })
  const request = { mode: 'quick', selectedIds: ['s2', 's0'], batchSize: 1 }
  const estimated = await estimate(request)
  assert.equal(estimated.counts.candidates, 2)
  assert.equal(estimated.estimate.calls, 2)
  assert.equal(world.calls.length, 0)
  const result = await execute(request)
  assert.deepEqual(world.calls.map(({ wire }) => wire.sessions.map(({ id }) => id)), [['s0'], ['s2']])
  assert.deepEqual(result.items.map(({ sessionId }) => sessionId), ['s0', 's2'])
})

test('selected fast and deep time requests meter and send only their own buckets, while preserving output caps', async () => {
  const logic = { preset: 'time', text: '', timeBuckets: { s2: 'today', s0: 'older' } }
  for (const [mode, batchSize, batches] of [
    ['quick', 1, [['s0'], ['s2']]], ['deep', 1, [['s0'], ['s2']]], ['deep', 2, [['s0', 's2']]],
  ]) {
    const { world, estimate, execute } = fixture(3)
    const body = { mode, selectedIds: ['s2', 's0'], batchSize, logic }
    const summaries = mode === 'deep' ? ['s0', 's2'] : []
    const priced = await estimate(body)
    assert.equal(priced.counts.eligibleTotal, 3)
    assert.equal(priced.counts.candidates, 2)
    assert.equal(priced.estimate.calls, batches.length + summaries.length)
    assert.equal(priced.estimate.outputTokens, batches.length * 8192 + summaries.length * 320)
    const assertLogicalBatch = ({ sessions, logic: { timeBuckets } }) => {
      assert.deepEqual(timeBuckets, Object.fromEntries(sessions.map(({ id }) => [id, logic.timeBuckets[id]])))
    }
    for (const { text } of world.meters.filter(({ role }) => role === 'user')) {
      const wire = JSON.parse(text)
      if (wire.sessions) assertLogicalBatch(wire)
      else assert.ok(summaries.includes(wire.id))
    }
    assert.deepEqual(world.calls, [])
    const result = await execute(body)
    const summaryCalls = world.calls.filter(({ summary }) => summary)
    assert.deepEqual(summaryCalls.map(({ wire }) => wire.id), summaries)
    assert.ok(summaryCalls.every(({ config }) => config.maxTokens === 320))
    const modelBatches = world.calls.filter(({ summary }) => !summary)
    assert.deepEqual(modelBatches.map(({ wire }) => wire.sessions.map(({ id }) => id)), batches)
    for (const { wire, config } of modelBatches) {
      assertLogicalBatch(wire)
      assert.equal(config.maxTokens, 8192)
    }
    assert.deepEqual(result.items.map(({ sessionId }) => sessionId), ['s0', 's2'])
  }
})

test('explicit cap alone scopes time buckets while omitted fields retain legacy prompt behavior', async () => {
  const logic = { preset: 'time', text: '', timeBuckets: Object.fromEntries(
    Array.from({ length: 17 }, (_, index) => [`s${index}`, 'older']),
  ) }
  const legacy = fixture(17)
  await legacy.execute({ logic })
  assert.deepEqual(legacy.world.calls.map(({ wire }) => wire.sessions.length), [16, 1])
  assert.ok(legacy.world.calls.every(({ wire }) => Object.keys(wire.logic.timeBuckets).length === 17))

  const limited = fixture(17)
  await limited.execute({ logic, batchSize: 16 })
  assert.deepEqual(limited.world.calls.map(({ wire }) => Object.keys(wire.logic.timeBuckets).length), [16, 1])
})

test('repartitions fully assembled quick and cluster inputs for the selected model', async () => {
  const count = 29
  const ids = Array.from({ length: count }, (_, index) => `s${index}`)
  const groups = [
    { id: 'g1', parentId: null, name: 'Shared reference group', sessionIds: [] },
    { id: 'g2', parentId: 'g1', name: 'Nested reference group', sessionIds: [] },
  ]
  for (const mode of ['quick', 'deep']) {
    const batchCounts = []
    for (const info of [WIDE, NARROW]) {
      const { estimate, execute, world } = fixture(count, { groups, multiWorkspace: true, modelInfo: () => info })
      const quote = (await estimate({ mode })).estimate
      assert.equal(world.calls.length, 0, 'estimating does not open a stream')
      const result = await execute({ mode })
      const batches = world.calls.filter(({ summary }) => !summary)
      batchCounts.push(batches.length)
      assert.deepEqual(batches.flatMap(({ wire }) => wire.sessions.map(({ id }) => id)).sort(), [...ids].sort())
      assert.deepEqual(result.items.map(({ sessionId }) => sessionId), ids)
      assert.ok(batches.every(({ wire }) => wire.groups.map(({ id }) => id).join() === 'g1,g2'))
      for (const { contextWindow, config, system, text } of world.calls) {
        assert.ok(world.meters.some((row) => row.role === 'system' && row.text === system))
        assert.ok(world.meters.some((row) => row.role === 'user' && row.text === text))
        assert.ok(measure('system', system) + measure('user', text) + config.maxTokens
          + Math.min(1024, Math.ceil(contextWindow / 10)) <= contextWindow)
        assert.ok(config.maxTokens <= info.defaultMaxTokens)
      }
      if (mode === 'quick') {
        assert.ok(batches.every(({ wire }) => wire.sessions.length <= 16))
        assert.ok(world.peak <= 2)
        assert.equal(quote.calls, batches.length)
        assert.equal(quote.inputTokens, batches.reduce((sum, { system, text }) => sum + measure('system', system) + measure('user', text), 0))
        assert.deepEqual(batches.flatMap(({ wire }) => wire.sessions.map(({ id }) => id)), ids)
      } else {
        assert.equal(world.peak, 1)
        assert.ok(world.calls.slice(0, count).every(({ summary }) => summary))
        if (info === NARROW) assert.deepEqual(batches.flatMap(({ wire }) => wire.sessions.map(({ id }) => id)), [
          ...ids.filter((_, index) => index % 2 === 0), ...ids.filter((_, index) => index % 2 === 1),
        ])
      }
      assert.deepEqual(world.forbidden, [])
    }
    assert.equal(batchCounts[0], 2)
    assert.ok(batchCounts[1] > batchCounts[0], `${mode} must actually split for the narrow model`)
  }
})

test('shortens only the per-session excerpt and stops if the required fields are irreducible', async () => {
  const outline = [
    { prompt: 'h'.repeat(50), response: 'H'.repeat(120) },
    { prompt: 't'.repeat(50), response: 'T'.repeat(120) },
  ]
  const meter = (role, text) => measure(role, text) + 5 * (text.match(/[hHtT]{2,}/g) ?? []).join('').length
  const narrow = { modelInfo: () => NARROW, outline, meter }
  const { execute, world } = fixture(2, narrow)
  const result = await execute({ mode: 'deep' })
  const summary = world.calls[0].wire
  assert.deepEqual({ id: summary.id, title: summary.title, cwd: summary.cwd, turns: summary.turns, steps: summary.steps },
    { id: 's0', title: `${PRIVATE}-s0`, cwd: `/workspace/${PRIVATE}`, turns: 1, steps: 1 })
  const original = [outline[0].prompt, ...Object.values(outline[0]), ...Object.values(outline[1])]
  const excerpts = [summary.first, ...Object.values(summary.head), ...Object.values(summary.tail)]
  assert.ok(excerpts.every((text, index) => original[index].startsWith(text)))
  assert.ok(excerpts.some((text, index) => text.length < original[index].length))
  assert.ok(excerpts.some((text) => text.length > 0), 'keep some useful excerpt where possible')
  assert.deepEqual(result.items.map(({ sessionId }) => sessionId), ['s0', 's1'])
  assert.ok(world.calls.every(({ config }) => config.provider === MODEL.provider && config.reasoningEffort === MODEL.reasoningEffort))
  assert.deepEqual(world.forbidden, [])

  const impossible = fixture(2, { ...narrow, title: (id) => id === 's1' ? 'Z'.repeat(4000) : id })
  await assert.rejects(impossible.execute({ mode: 'deep' }), budgetExceeded)
  assert.equal(impossible.world.calls.length, 0, 'never spend on a knowingly incomplete plan')
  assert.deepEqual(impossible.world.forbidden, [])
})

test('preflight rejects missing capacity, output evidence, and unusable metering without dispatch', async () => {
  for (const options of [
    { modelInfo: () => ({ defaultMaxTokens: 128 }) },
    { modelInfo: () => ({ context: { contextWindow: 4096 } }) },
    { meter: null },
    { meter: (role) => role === 'user' ? NaN : 4 },
  ]) {
    const { estimate, execute, world } = fixture(1, options)
    await assert.rejects(estimate(), budgetUnavailable)
    await assert.rejects(execute(), budgetUnavailable)
    assert.deepEqual(world.calls, [])
  }
})

test('rechecks metadata of the actual prepared handle and does not trust native-looking private fields', async () => {
  const changed = fixture(1, { modelInfo: (planning) => planning ? WIDE : { ...WIDE, context: { contextWindow: 400 } } })
  assert.equal((await changed.estimate()).estimate.calls, 1)
  await assert.rejects(changed.execute(), budgetExceeded)
  assert.deepEqual(changed.world.calls, [])

  const defaultOnly = fixture(1, { modelInfo: () => ({ ...NARROW, inputLimit: 1, outputLimit: 8192 }) })
  await defaultOnly.execute()
  assert.equal(defaultOnly.world.calls[0].config.maxTokens, 128)
  const { provider, model, reasoningEffort } = defaultOnly.world.calls[0].config
  assert.deepEqual({ provider, model, reasoningEffort }, MODEL)
})

test('rechecks the complete repair prompt and does not dispatch an oversized retry', async () => {
  const { execute, world } = fixture(1, { modelInfo: () => NARROW, script: () => ({ value: 'x'.repeat(3500) }) })
  await assert.rejects(execute(), budgetExceeded)
  assert.equal(world.calls.length, 1)
  assert.ok(world.meters.some(({ role, text }) => role === 'user' && text.includes('Your previous reply was:')))
  assert.deepEqual(usageUpdates(world).at(-1), { ...FULL_USAGE, calls: 1, completeness: 'reported' })
  const [first, repair] = world.logs.filter(({ event }) => event === 'attempt-start')
  assert.notEqual(first.callId, repair.callId)
  assert.deepEqual([first.workIndex, first.workTotal, repair.workIndex, repair.workTotal], [1, 1, 1, 1])
  const repairRows = world.logs.filter(({ callId }) => callId === repair.callId)
  assert.deepEqual(repairRows.map(({ event, source }) => [event, source]), [
    ['attempt-start', undefined], ['attempt-source', 'bound-budget'], ['attempt-error', undefined],
  ])
  assert.deepEqual(repairRows[1].exception, [{ name: 'Error', status: 409, code: 'organize-too-large' }])
  assert.equal(repairRows[2].reason, 'model-budget-exceeded')
  assert.equal(repairRows[2].dispatched, false)
})

test('R3 logs three caps, stable concurrent work numbers, and per-stream versus cumulative usage', async () => {
  const secondBatchRetried = Promise.withResolvers()
  let secondAttempts = 0
  const modelInfo = (planning) => ({ ...WIDE, defaultMaxTokens: planning ? 1024 : 512 })
  const { execute, world } = fixture(3, { modelInfo, script: async ({ wire }) => {
    const id = wire.sessions[0].id
    if (id === 's0') await secondBatchRetried.promise
    if (id === 's1') {
      secondAttempts += 1
      if (secondAttempts === 1) return { throwError: new Error(PRIVATE) }
      secondBatchRetried.resolve()
    }
  } })
  const result = await execute({ batchSize: 1 })
  assert.equal(world.peak, 2)
  assert.equal(world.calls.length, 4)
  assert.deepEqual(result.usage, { inputTokens: 28, outputTokens: 12, totalTokens: 40, calls: 4, completeness: 'reported' })
  const dispatches = world.logs.filter(({ event }) => event === 'dispatch')
  assert.deepEqual(dispatches.map(({ workIndex, workTotal, attempt }) => [workIndex, workTotal, attempt]),
    [[1, 3, 1], [2, 3, 1], [2, 3, 2], [3, 3, 1]])
  assert.equal(new Set(dispatches.map(({ callId }) => callId)).size, 4)
  for (const dispatch of dispatches) {
    assert.equal(dispatch.phaseMaxTokens, 8192)
    assert.equal(dispatch.maxTokens, 1024)
    assert.equal(dispatch.boundMaxTokens, 512)
    assert.equal(dispatch.contextWindow, WIDE.context.contextWindow)
    assert.equal(dispatch.inputBudget, WIDE.context.contextWindow - 1024 - 512)
    const wire = world.calls[dispatches.indexOf(dispatch)]
    assert.equal(dispatch.inputTokens, measure('system', wire.system) + measure('user', wire.text))
    const settled = world.logs.find(({ event, callId }) => event === 'stream-settled' && callId === dispatch.callId)
    assert.deepEqual(settled.usage, FULL_USAGE)
  }
  const completed = world.logs.find(({ event, workIndex }) => event === 'completed' && workIndex === 2)
  assert.deepEqual(completed.usage, { inputTokens: 14, outputTokens: 6, totalTokens: 20 })
  assert.doesNotMatch(JSON.stringify(world.logs), new RegExp(PRIVATE))
})

test('R3 assigns the first truncated deep cluster its own scope and never parses its reply', async () => {
  const { execute, world } = fixture(17, { script: ({ summary }) => summary
    ? undefined : { finish: { kind: 'max-tokens' }, usage: { inputTokens: 20, outputTokens: 8192, totalTokens: 8212 } } })
  await assert.rejects(execute({ mode: 'deep' }), { code: 'organize-llm-failed', reason: 'truncated', calls: 1 })
  assert.equal(world.calls.length, 18)
  const summaryStarts = world.logs.filter(({ event, phase }) => event === 'attempt-start' && phase === 'summary')
  assert.deepEqual(summaryStarts.map(({ workIndex, workTotal }) => [workIndex, workTotal]),
    Array.from({ length: 17 }, (_, i) => [i + 1, 17]))
  const clusterRows = world.logs.filter(({ phase }) => phase === 'cluster')
  assert.deepEqual(clusterRows.map(({ event }) => event), ['attempt-start', 'dispatch', 'stream-settled', 'attempt-error', 'failed'])
  const [attempt, dispatch, settled] = clusterRows
  assert.equal(attempt.candidateCount, 16)
  assert.deepEqual([attempt.workIndex, attempt.workTotal], [1, 2])
  assert.ok(clusterRows.every(({ callId }) => callId === attempt.callId))
  assert.deepEqual([dispatch.phaseMaxTokens, dispatch.maxTokens, dispatch.boundMaxTokens], [8192, 8192, 8192])
  assert.deepEqual(settled.usage, { inputTokens: 20, outputTokens: 8192, totalTokens: 8212 })
  assert.equal(settled.finish, 'max-tokens')
})

test('R3 logs real-run preflight source independently of estimate and paid attempts', async () => {
  const failure = Object.assign(new Error(PRIVATE), { code: 'MISSING_CREDENTIAL' })
  const { estimate, execute, world } = fixture(1, { preflightError: failure })
  await assert.rejects(estimate(), { code: 'organize-llm-failed', reason: 'credential' })
  assert.deepEqual(world.logs, [])
  await assert.rejects(execute(), { code: 'organize-llm-failed', reason: 'credential' })
  assert.deepEqual(world.calls, [])
  const row = world.logs.find(({ source }) => source === 'preflight-prepare')
  assert.equal(row.runId, 'run')
  assert.equal(row.callId, undefined)
  assert.equal(row.reason, 'credential')
  assert.equal(row.code, 'organize-llm-failed')
  assert.deepEqual(row.exception, [{ name: 'Error', code: 'MISSING_CREDENTIAL' }])
  assert.doesNotMatch(JSON.stringify(world.logs), new RegExp(PRIVATE))
})

test('a structured context overflow stops without retrying or skipping a summary', async () => {
  for (const outcome of [
    { finish: { kind: 'error', failure: { code: 'context_length_exceeded' } } },
    { throwError: Object.assign(new Error(PRIVATE), { code: 'CONTEXT_WINDOW_EXCEEDED' }) },
  ]) {
    const { execute, world } = fixture(5, { script: () => outcome })
    await assert.rejects(execute({ mode: 'deep' }), budgetExceeded)
    assert.equal(world.calls.length, 1)
    assert.equal(usageUpdates(world).at(-1).calls, 1)
    assert.equal(lastProgress(world, 'summary').processed, 0)
  }
})

test('native HTTP 413 finish stops a deep run instead of retrying or skipping the summary', async () => {
  const finish = { kind: 'error', failure: { code: 'INVALID_REQUEST', status: 413, message: PRIVATE } }
  const { execute, world } = fixture(5, { script: ({ wire }) => wire.id === 's0' ? { finish, finalUsage: true } : undefined })
  await assert.rejects(execute({ mode: 'deep' }), (error) => {
    assert.equal(error.code, budgetExceeded.code)
    assert.equal(error.reason, budgetExceeded.reason)
    assert.equal(error.message.includes(PRIVATE), false)
    return true
  })
  assert.deepEqual(world.calls.map(({ summary, wire }) => [summary, wire.id]), [[true, 's0']])
  assert.equal(lastProgress(world, 'summary').processed, 0)
  assert.deepEqual(usageUpdates(world), [{ ...FULL_USAGE, calls: 1, completeness: 'reported' }])
})

test('a thrown HTTP 413 code or status stops quick execution after one stream', async () => {
  for (const error of [{ code: 'HTTP_413' }, { code: 'INVALID_REQUEST', status: 413 }]) {
    const { execute, world } = fixture(1, { script: ({ index }) =>
      index === 0 ? { throwError: Object.assign(new Error(PRIVATE), error) } : undefined })
    await assert.rejects(execute(), budgetExceeded)
    assert.equal(world.calls.length, 1)
    assert.deepEqual(usageUpdates(world), [{ ...FULL_USAGE, calls: 1, completeness: 'reported' }])
  }
})

test('a generic non-413 INVALID_REQUEST is not reclassified from its message', async () => {
  const finish = { kind: 'error', failure: { code: 'INVALID_REQUEST', status: 400, message: '413 payload too large' } }
  const { execute, world } = fixture(1, { script: ({ index }) => index === 0 ? { finish } : undefined })
  const result = await execute()
  assert.equal(result.ok, true)
  assert.equal(world.calls.length, 2)
  assert.equal(result.usage.calls, 2)
})

test('caller cancellation takes precedence over a late HTTP 413 finish', async () => {
  const cancelled = new AbortController()
  const { execute, world } = fixture(1, { script: () => {
    cancelled.abort()
    return { finish: { kind: 'error', failure: { code: 'INVALID_REQUEST', status: 413 } } }
  } })
  await assert.rejects(execute({ mode: 'deep' }, { signal: cancelled.signal }), { name: 'AbortError' })
  assert.equal(world.calls.length, 1)
  assert.equal(lastProgress(world, 'summary').processed, 0)
  assert.deepEqual(usageUpdates(world), [{ ...FULL_USAGE, calls: 1, completeness: 'reported' }])
})

test('a truncated reply cannot spend above the planned output ceiling', async () => {
  const { execute, world } = fixture(1, { modelInfo: () => NARROW, script: () => ({ finish: { kind: 'max-tokens' } }) })
  await assert.rejects(execute(), { code: 'organize-llm-failed', reason: 'truncated' })
  assert.deepEqual(world.calls.map(({ config }) => config.maxTokens), [128])
})

test('a repair that fits the model still cannot exceed the unconfirmed whole-run exposure', async () => {
  const { estimate, execute, world } = fixture(1, {
    modelInfo: () => ({ ...WIDE, context: { contextWindow: 140000 } }),
    meter: (role, text) => role === 'user' ? 45000 + measure(role, text) : measure(role, text),
    script: () => ({ value: 'invalid response' }),
  })
  const quote = (await estimate()).estimate
  assert.ok(quote.totalTokens < 100000 && quote.totalTokens * 2 > 100000)
  await assert.rejects(execute({ allowOverLimit: false }), { code: 'organize-too-large' })
  assert.equal(world.calls.length, 1)
  assert.ok(world.meters.some(({ text }) => text.includes('Your previous reply was:')))
  assert.deepEqual(usageUpdates(world).at(-1), { ...FULL_USAGE, calls: 1, completeness: 'reported' })
})

test('actual summary fields cannot cross the unconfirmed 100k gate before clustering', async () => {
  const options = {
    meter: (role, text) => measure(role, text) + 13000 * (text.match(/HOT TOPIC/g) ?? []).length,
    script: ({ summary }) => summary ? { value: { summary: 'Short summary', topics: ['HOT TOPIC'] } } : undefined,
  }
  const { estimate, execute, world } = fixture(8, options)
  assert.ok((await estimate({ mode: 'deep' })).estimate.totalTokens < 100000)
  await assert.rejects(execute({ mode: 'deep', allowOverLimit: false }), { code: 'organize-too-large' })
  assert.equal(world.calls.length, 8)
  assert.ok(world.calls.every(({ summary }) => summary))
  assert.equal(usageUpdates(world).at(-1).totalTokens, 80, 'the gate is not based on settled billing')
  const confirmed = fixture(8, options)
  await confirmed.execute({ mode: 'deep' })
  assert.ok(confirmed.world.calls.filter(({ summary }) => !summary).length > 1)
})

test('runs 53 serialized summaries then clusters in output-sized batches', async () => {
  const { execute, world, estimate } = fixture(53, { excluded: true, script: async ({ summary, wire }) => {
    await turn()
    if (!summary && wire.sessions.length > 16) return { finish: { kind: 'max-tokens' } }
  } })
  const quote = (await estimate({ mode: 'deep' })).estimate
  const result = await execute({ mode: 'deep' })
  assert.equal(world.peak, 1)
  assert.deepEqual(world.calls.map(({ summary }) => summary), [...Array(53).fill(true), ...Array(4).fill(false)])
  const batches = world.calls.filter(({ summary }) => !summary)
  assert.deepEqual(batches.map(({ wire }) => wire.sessions.length), [16, 16, 16, 5])
  const ids = Array.from({ length: 53 }, (_, index) => `s${index}`)
  assert.deepEqual(batches.flatMap(({ wire }) => wire.sessions.map(({ id }) => id)), ids)
  assert.deepEqual(result.items.map(({ sessionId }) => sessionId), ids)
  assert.deepEqual(result.groups.map(({ sessionIds }) => sessionIds), [ids])
  assert.equal(quote.calls, 57)
  assert.equal(quote.outputTokens, 53 * 320 + 4 * 8192)
  assert.deepEqual(stages(world.progress), ['preflight', 'scan', 'summary', 'cluster', 'validate'])
  assert.deepEqual(lastProgress(world, 'scan').counts, {
    eligibleTotal: 53, candidates: 53, empty: 0, unverified: 0, excluded: 1, groups: 0, running: 0,
  })
  assert.deepEqual(lastProgress(world, 'summary'), { total: 53, processed: 53, succeeded: 53, skipped: 0, retrying: 0 })
  assert.deepEqual(lastProgress(world, 'cluster'), { total: 4, processed: 4, succeeded: 4, skipped: 0, retrying: 0 })
  assert.equal(lastProgress(world, 'validate')?.total ?? null, null)
  assert.deepEqual(result.usage, { ...world.provider, calls: 57, completeness: 'reported' })
  assert.deepEqual(usageUpdates(world).map(({ calls }) => calls), Array.from({ length: 57 }, (_, index) => index + 1))
  assert.equal(JSON.stringify([world.progress, world.logs]).includes(PRIVATE), false)
})

test('packs 300 cluster inputs across workspace boundaries in stable order', async () => {
  const info = { ...WIDE, context: { contextWindow: 16384 } }
  const { execute, estimate, world } = fixture(300, { modelInfo: () => info, multiWorkspace: true })
  const quote = (await estimate({ mode: 'deep' })).estimate
  const result = await execute({ mode: 'deep' })
  const batches = world.calls.filter(({ summary }) => !summary)
  const sessions = batches.flatMap(({ wire }) => wire.sessions)
  const allInput = JSON.stringify({ ...batches[0].wire, sessions })
  assert.ok(measure('system', batches[0].system) + measure('user', allInput) > 16384 - 8192 - 1024)
  assert.deepEqual(batches.map(({ wire }) => wire.sessions.length), [...Array(18).fill(16), 12])
  const stableIds = [0, 1].flatMap((offset) => Array.from({ length: 150 }, (_, index) => `s${index * 2 + offset}`))
  assert.deepEqual(sessions.map(({ id }) => id), stableIds)
  assert.deepEqual(result.groups.map(({ sessionIds }) => sessionIds), [stableIds])
  assert.equal(world.peak, 1)
  assert.equal(quote.calls, 319)
  assert.equal(result.usage.calls, 319)
})

test('uses the effective output ceiling to cap clustering even with a wide context', async () => {
  for (const [defaultMaxTokens, sizes] of [[800, [1, 1, 1, 1, 1]], [1024, [2, 2, 1]], [4096, [5]]]) {
    const { execute, estimate, world } = fixture(5, { modelInfo: () => ({ ...WIDE, defaultMaxTokens }) })
    const quote = (await estimate({ mode: 'deep' })).estimate
    await execute({ mode: 'deep' })
    const batches = world.calls.filter(({ summary }) => !summary)
    assert.deepEqual(batches.map(({ wire }) => wire.sessions.length), sizes)
    assert.ok(batches.every(({ config }) => config.maxTokens === defaultMaxTokens))
    assert.equal(quote.calls, 5 + sizes.length)
  }
})

test('retains workspace input splitting below the output-derived item ceiling', async () => {
  const { execute, estimate, world } = fixture(4, {
    modelInfo: () => ({ context: { contextWindow: 3000 }, defaultMaxTokens: 2048 }),
    meter: (role, text) => role === 'system' ? 20 : 300 * Math.max(1, JSON.parse(text).sessions?.length ?? 0),
  })
  assert.equal((await estimate({ mode: 'deep' })).estimate.calls, 6)
  const result = await execute({ mode: 'deep' })
  const batches = world.calls.filter(({ summary }) => !summary)
  assert.deepEqual(batches.map(({ wire }) => wire.sessions.map(({ id }) => id)), [['s0', 's1'], ['s2', 's3']])
  assert.equal(result.items.length, 4)
})

test('rejects a planned 16-session cluster on the bound handle when the output budget drops', async () => {
  const requestedCaps = []
  const { execute, estimate, world } = fixture(16, {
    modelInfo: (planning) => planning ? WIDE : { ...WIDE, defaultMaxTokens: 1024 },
    prepare: ({ maxTokens }) => requestedCaps.push(maxTokens),
  })
  assert.equal((await estimate({ mode: 'deep' })).estimate.calls, 17)
  await assert.rejects(execute({ mode: 'deep' }), budgetExceeded)
  assert.deepEqual(requestedCaps, [...Array(16).fill(320), 8192])
  assert.equal(world.calls.length, 16)
  assert.ok(world.calls.every(({ summary }) => summary))
  assert.ok(!stages(world.progress).includes('validate'))
})

test('keeps exact selected model through every call', async () => {
  const errors = [
    { finish: { kind: 'error', failure: { code: 'TIMEOUT' } } },
    {},
    { finish: { kind: 'error', failure: { code: 'TIMEOUT' } } },
    {},
    { value: `invalid ${PRIVATE} JSON` },
    {},
  ]
  const { execute, world } = fixture(2, { script: ({ index }) => errors[index] })
  const result = await execute({ mode: 'deep' })
  assert.equal(result.usage.calls, 6)
  assert.deepEqual(world.prepares[0], MODEL, 'preflight targets the explicit choice')
  assert.equal(world.prepares.length, 7)
  for (const { provider, model, reasoningEffort } of [...world.prepares, ...world.calls.map((call) => call.config)]) {
    assert.deepEqual({ provider, model, reasoningEffort }, MODEL)
  }
  assert.deepEqual(world.calls.map(({ config }) => config.maxTokens), [320, 320, 320, 320, 8192, 8192])
  assert.equal(world.calls.at(-1).repair, true)
  assert.deepEqual(world.progress.filter(({ stage, progress }) => stage === 'summary' && progress?.retrying === 1)
    .map(({ progress }) => progress.processed), [0, 1])
})

test('leaves the explicit choice unmodified when the picked route rejects effort', async () => {
  const { execute, world } = fixture(2, { preflightError: { code: 'UNSUPPORTED_REASONING_EFFORT' } })
  await assert.rejects(execute(), { code: 'organize-llm-failed', reason: 'invalid-effort' })
  assert.deepEqual(world.prepares, [MODEL])
  assert.equal(world.calls.length, 0)
  assert.deepEqual(stages(world.progress), ['preflight'])
})

for (const stop of ['cancel', 'profile change', 'disable', 'revision change']) {
  test(`stops next batch after ${stop}`, async () => {
    const controller = new AbortController()
    const { promise: entered, resolve: enter } = Promise.withResolvers()
    const { promise: blocked, resolve: unblock } = Promise.withResolvers()
    const { execute, world } = fixture(47, { script: ({ index }, current) => {
      if (index !== 1) return
      if (stop === 'cancel') controller.abort()
      if (stop === 'profile change') current.profileId = 'other'
      if (stop === 'disable') current.enabled = false
      if (stop === 'revision change') current.revision += 1
      enter()
      return blocked // vendor deliberately ignores abort
    } })
    let settled = false
    const execution = execute({}, { signal: controller.signal }).finally(() => { settled = true })
    const expected = stop === 'cancel' ? { name: 'AbortError' }
      : { code: stop === 'disable' ? 'organize-disabled' : 'organize-stale' }
    const rejection = assert.rejects(execution, expected)
    await Promise.race([entered, rejection.then(() => assert.fail('execution settled before the provider began'))])
    await turn()
    const noAdditionalStreams = world.calls.length === 2
    const stayedPending = !settled
    const siblingSignalled = world.calls[1].signal.aborted
    unblock()
    await rejection
    assert.equal(noAdditionalStreams, true)
    assert.equal(stayedPending, true)
    assert.equal(siblingSignalled, true)
    assert.equal(world.active, 0)
    assert.equal(world.peak, 2)
    assert.ok(world.calls.every((call) => call.wire.sessions.length === 16))
    assert.equal(stages(world.progress).includes('validate'), false)
  })
}

for (const finish of [{ kind: 'error', failure: { code: 'AUTH' } }, { kind: 'aborted' }]) {
  test(`joins an abort-ignoring quick sibling after ${finish.kind} without spending another stream`, async () => {
    const { promise: bothStarted, resolve: started } = Promise.withResolvers()
    const { promise: sibling, resolve: unblock } = Promise.withResolvers()
    const { execute, world } = fixture(47, { script: async ({ index }) => {
      if (index === 0) { await bothStarted; return { finish } }
      if (index === 1) { started(); await sibling }
    } })
    let settled = false
    const execution = execute().finally(() => { settled = true })
    const rejection = assert.rejects(execution, { reason: finish.kind === 'error' ? 'auth' : 'aborted' })
    await Promise.race([bothStarted, rejection.then(() => assert.fail('execution settled before both batches began'))])
    await turn()
    const pending = !settled
    const siblingSignalled = world.calls[1].signal.aborted
    unblock()
    await rejection
    assert.equal(pending, true, 'execute cannot settle until the sibling drains')
    assert.equal(siblingSignalled, true)
    assert.equal(world.calls.length, 2)
    assert.equal(world.active, 0)
  })
}

test('review regression: guards immediately before retry dispatch, including after adapter preparation', async () => {
  let prepares = 0
  const { execute, world } = fixture(1, {
    script: () => ({ value: 'not valid JSON' }),
    prepare: () => { if (++prepares === 2) world.revision += 1 },
  })
  await assert.rejects(execute(), { code: 'organize-stale' })
  assert.equal(world.calls.length, 1)
  assert.equal(usageUpdates(world).at(-1).calls, 1, 'a prepared-but-not-dispatched attempt is not usage')
  const rejected = world.logs.find(({ event, attempt }) => event === 'attempt-error' && attempt === 2)
  assert.equal(rejected.code, 'organize-stale')
  assert.equal(rejected.dispatched, false)
  const rows = world.logs.filter(({ callId }) => callId === rejected.callId)
  assert.deepEqual(rows.map(({ event, source }) => [event, source]), [
    ['attempt-start', undefined], ['attempt-source', 'host-check'], ['attempt-error', undefined],
  ])
  assert.equal(rows[1].boundMaxTokens, 8192)
  assert.deepEqual(rows[1].exception, [{ name: 'Error', code: 'organize-stale', status: 409 }])
})

for (const [mode, phase] of [['quick', 'quick'], ['deep', 'summary']]) {
  test('worker observes caller cancellation at the final ' + phase + ' guard', { timeout: 5000 }, async () => {
    const caller = new AbortController()
    const entered = Promise.withResolvers()
    const release = Promise.withResolvers()
    const { execute, world } = fixture(1)
    const execution = execute({ mode }, {
      signal: caller.signal,
      async assertCurrent() {
        if (world.prepares.some(({ maxTokens }) => maxTokens !== undefined)) {
          entered.resolve()
          await release.promise
        }
      },
    })
    // Keep the default AbortError and its identity all the way out of the worker.
    const rejected = assert.rejects(execution, (error) => error === caller.signal.reason && error.name === 'AbortError')
    try {
      await entered.promise
      assert.equal(world.calls.length, 0)
      caller.abort()
    } finally {
      release.resolve()
    }
    await rejected
    assert.equal(world.calls.length, 0)
    assert.equal(world.prepares.filter(({ maxTokens }) => maxTokens !== undefined).length, 1)
    const attempts = world.logs.filter(({ callId }) => callId !== undefined)
    assert.equal(typeof attempts[0]?.callId, 'string')
    assert.ok(attempts.every(({ callId }) => callId === attempts[0].callId))
    assert.deepEqual(attempts.map((entry) => [entry.event, entry.phase, entry.source, entry.dispatched]), [
      ['attempt-start', phase, undefined, false],
      ['attempt-source', phase, 'abort-signal', false],
      ['attempt-error', phase, undefined, false],
    ])
  })
}

test('reports partial usage without double counting', async () => {
  const split = [{ usage: { inputTokens: 7, totalTokens: 7 } }, { usage: { outputTokens: 3, totalTokens: 3 } }]
  const { execute, world } = fixture(3, { script: ({ index }) => {
    if (index === 0) return { chunks: split, finalUsage: true }
    if (index === 1) return { usage: null }
    if (index === 2) return { throwError: new Error(PRIVATE) }
  } })
  const result = await execute({ mode: 'deep' })
  assert.deepEqual(result.usage, { ...world.provider, calls: 5, completeness: 'partial' })
  assert.deepEqual(usageUpdates(world), [
    { calls: 1, inputTokens: 7, outputTokens: 3, totalTokens: 10, completeness: 'reported' },
    { calls: 2, inputTokens: 7, outputTokens: 3, totalTokens: 10, completeness: 'partial' },
    { calls: 3, inputTokens: 14, outputTokens: 6, totalTokens: 20, completeness: 'partial' },
    { calls: 4, inputTokens: 21, outputTokens: 9, totalTokens: 30, completeness: 'partial' },
    { calls: 5, inputTokens: 28, outputTokens: 12, totalTokens: 40, completeness: 'partial' },
  ])
  assert.equal(JSON.stringify(world.logs).includes(PRIVATE), false, 'upstream exception text stays out of diagnostics')
})

test('provider failures do not expose upstream exception text', async () => {
  const { execute, world } = fixture(1, { script: () => ({ throwError: new Error(PRIVATE) }) })
  await assert.rejects(execute(), (error) => error.code === 'organize-llm-failed' && !error.message.includes(PRIVATE))
  assert.equal(JSON.stringify([world.progress, world.logs]).includes(PRIVATE), false)
})

test('organize diagnostics cannot cancel a retry through a raw transport cause getter', async () => {
  const results = []
  for (const runId of [undefined, 'run']) {
    const caller = new AbortController()
    let causeReads = 0
    const trouble = Object.assign(new Error(PRIVATE), { code: 'ECONNRESET' })
    Object.defineProperty(trouble, 'cause', { get() {
      causeReads += 1
      caller.abort()
      throw new Error(PRIVATE)
    } })
    const { execute, world } = fixture(1, {
      script: ({ index }) => index === 0 ? { throwError: trouble } : undefined,
    })
    const [result] = await Promise.allSettled([execute({ runId }, { signal: caller.signal })])
    results.push({
      outcome: result.status, calls: world.calls.length, causeReads,
      items: result.value?.items, usage: result.value?.usage,
    })
    if (result.status === 'fulfilled' && runId) {
      const source = world.logs.find(({ source }) => source === 'stream-iterate')
      assert.deepEqual(source.exception, [{ name: 'Error', code: 'ECONNRESET' }])
    }
  }
  assert.deepEqual(results[1], results[0])
  assert.equal(results[0].outcome, 'fulfilled')
  assert.equal(results[0].calls, 2)
  assert.equal(results[0].causeReads, 0)
})

test('keeps a provider total authoritative when every usage delta reports it', async () => {
  const { execute, world } = fixture(1, { script: () => ({ usage: { inputTokens: 7, outputTokens: 3, totalTokens: 8 } }) })
  assert.deepEqual((await execute()).usage, { ...world.provider, calls: 1, completeness: 'reported' })
})

test('does not add an overlapping total-only usage rollup to earlier totals', async () => {
  const { execute, world } = fixture(1, { script: () => ({
    chunks: [
      { usage: { inputTokens: 7, outputTokens: 2, totalTokens: 9 } },
      { usage: { outputTokens: 1, totalTokens: 1 } },
    ],
    usage: { totalTokens: 10 },
  }) })
  assert.deepEqual((await execute()).usage, {
    calls: 1, inputTokens: 7, outputTokens: 3, totalTokens: world.provider.totalTokens, completeness: 'reported',
  })
})

test('tracks missing fields separately and never converts missing reports into estimated tokens', async () => {
  const none = fixture(1, { script: () => ({ usage: null }) })
  const blank = await none.execute()
  assert.deepEqual(blank.usage, {
    calls: 1, inputTokens: null, outputTokens: null, totalTokens: null, completeness: 'unreported',
  })
  const some = fixture(1, { script: () => ({ usage: { inputTokens: 0 } }) })
  assert.deepEqual((await some.execute()).usage, {
    calls: 1, inputTokens: 0, outputTokens: null, totalTokens: null, completeness: 'partial',
  })
})

test('exposes normalization and cache boundaries', async () => {
  const { service, execute, apply, world } = fixture(1, { script: ({ wire }) => {
    world.now += ORGANIZE_PLAN_TTL_MS + 1
    return { value: { ...reply(wire), assignments: [
      ...reply(wire).assignments, { sessionId: 'forged-session', target: 'n', confidence: 'high' },
    ] } }
  } })
  const result = await execute()
  assert.deepEqual(stages(world.progress), ['preflight', 'scan', 'quick', 'validate'])
  assert.deepEqual(lastProgress(world, 'quick'), { total: 1, processed: 1, succeeded: 1, skipped: 0, retrying: 0 })
  assert.deepEqual(result.items.map(({ sessionId }) => sessionId), ['s0'])
  assert.deepEqual(result.groups.flatMap(({ sessionIds }) => sessionIds), ['s0'])
  assert.ok(result.warnings.some(({ code }) => code === 'unknown-session'))
  await assert.rejects(apply(result), { code: 'organize-plan-expired' })
  assert.throws(() => service.activatePlan(structuredClone(result), { readyAt: world.now, assertReady() {} }),
    { code: 'organize-plan-expired' })
  const readyAt = world.now
  const revoke = service.activatePlan(result, { readyAt, assertReady() {
    if (world.now >= readyAt + ORGANIZE_PLAN_TTL_MS) throw coded('organize-plan-expired')
  } })
  world.now += ORGANIZE_PLAN_TTL_MS - 1
  assert.equal((await apply(result)).ok, true, '15-minute lease begins at readiness, not capture')
  world.now += 1
  await assert.rejects(apply(result), { code: 'organize-plan-expired' })
  revoke()
  revoke()
})

test('rechecks coordinated readiness after reconciliation waits, including release before apply replay', async () => {
  const { promise: entered, resolve: enter } = Promise.withResolvers()
  const { promise: blocked, resolve: unblock } = Promise.withResolvers()
  let queries = 0
  const { service, execute, apply, world } = fixture(1, { scan: async () => {
    if (++queries === 2) { enter(); await blocked }
  } })
  const result = await execute()
  let ready = true
  const revoke = service.activatePlan(result, { readyAt: world.now, assertReady() {
    if (!ready) throw coded('organize-run-not-ready')
  } })
  const applying = apply(result)
  await entered
  ready = false
  unblock()
  await assert.rejects(applying, { code: 'organize-run-not-ready' })
  ready = true
  assert.equal((await apply(result)).ok, true)
  service.cancel({ planId: result.planId })
  assert.equal((await apply(result)).ok, true, 'legacy cancel cannot revoke a coordinated ready result')
  ready = false
  await assert.rejects(apply(result), { code: 'organize-run-not-ready' })
  revoke()
  revoke()
  await assert.rejects(apply(result), { code: 'organize-plan-expired' })
})

test('rejects a late cluster result and cannot activate a draft after abort', async () => {
  const cancelled = new AbortController()
  const { execute, world } = fixture(1, { script: ({ summary }) => {
    if (!summary) cancelled.abort()
  } })
  await assert.rejects(execute({ mode: 'deep' }, { signal: cancelled.signal }), { name: 'AbortError' })
  assert.equal(world.calls.length, 2)
  assert.equal(stages(world.progress).includes('validate'), false)

  const controller = new AbortController()
  const second = fixture(1)
  const draft = await second.execute({}, { signal: controller.signal })
  controller.abort()
  assert.throws(() => second.service.activatePlan(draft, { readyAt: second.world.now, assertReady() {} }),
    { name: 'AbortError' })
  await assert.rejects(second.apply(draft), { code: 'organize-plan-expired' })
})

test('uses candidates, not successful summaries or calls, for the 20 percent gate', async () => {
  const blankSummary = { value: { summary: ' ' } }
  const tolerated = fixture(5, { script: ({ index }) => index === 1 ? blankSummary : undefined })
  const plan = await tolerated.execute({ mode: 'deep' })
  assert.deepEqual(lastProgress(tolerated.world, 'summary'), { total: 5, processed: 5, succeeded: 4, skipped: 1, retrying: 0 })
  assert.equal(plan.items.length, 5)
  assert.equal(tolerated.world.calls.length, 6)
  const tooMany = fixture(4, { script: ({ index }) => index === 1 ? blankSummary : undefined })
  await assert.rejects(tooMany.execute({ mode: 'deep' }), { code: 'organize-llm-failed', reason: 'partial' })
  assert.equal(tooMany.world.calls.length, 4)
  assert.equal(stages(tooMany.world.progress).includes('cluster'), false)
})

test('mixed priced and unpriced usage fragments leave the total unknown', async () => {
  const { execute, world } = fixture(1, { script: () => ({
    chunks: [{ usage: { inputTokens: 7, outputTokens: 3, totalTokens: 8 } }],
    usage: { outputTokens: 1 },
  }) })
  const expected = { calls: 1, inputTokens: 7, outputTokens: 4, totalTokens: null, completeness: 'partial' }
  assert.deepEqual((await execute()).usage, expected)
  assert.deepEqual(usageUpdates(world), [expected])
})

test('a final missing-breakdown field retains the reported provider total', async () => {
  const { execute, world } = fixture(1, { script: () => ({
    chunks: [{ usage: { inputTokens: 7, totalTokens: 10 } }],
    usage: { outputTokens: 3 },
    finalUsage: true,
  }) })
  const expected = { calls: 1, inputTokens: 7, outputTokens: 3, totalTokens: 10, completeness: 'reported' }
  assert.deepEqual((await execute()).usage, expected)
  assert.deepEqual(usageUpdates(world), [expected])
})

test('a final correction to an already measured component leaves the earlier total unverified', async () => {
  const { execute } = fixture(1, { script: () => ({
    chunks: [{ usage: { inputTokens: 7, outputTokens: 3, totalTokens: 10 } }],
    usage: { outputTokens: 4 },
    finalUsage: true,
  }) })
  assert.deepEqual((await execute()).usage,
    { calls: 1, inputTokens: 7, outputTokens: 4, totalTokens: null, completeness: 'partial' })
})

test('legacy plan uses the labeled estimate when actual usage is incomplete', async () => {
  for (const mode of ['quick', 'deep']) {
    const { service } = fixture(1, { script: ({ index }) => index !== 0 ? undefined : {
      chunks: [{ usage: { inputTokens: 7, outputTokens: 3, totalTokens: 8 } }],
      usage: { outputTokens: 1 },
    } })
    const result = await service.plan({
      mode, profileId: 'default', modelSelection: MODEL, logic: { preset: 'topic', text: '' }, allowOverLimit: true,
    })
    assert.ok(result.estimate.totalTokens > 0)
    assert.deepEqual(result.usage, { ...result.estimate, source: 'estimated' })
  }
})

test('legacy plan still labels a complete measured zero as actual', async () => {
  const { service } = fixture(1, { script: () => ({ usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } }) })
  const result = await service.plan({
    mode: 'quick', profileId: 'default', modelSelection: MODEL, logic: { preset: 'topic', text: '' }, allowOverLimit: true,
  })
  assert.deepEqual(result.usage, { source: 'actual', calls: 1, inputTokens: 0, outputTokens: 0, totalTokens: 0, timeMs: 0 })
})

test('disjoint usage components and a native final rollup give exact totals', async () => {
  const disjoint = [{ usage: { inputTokens: 7 } }, { usage: { outputTokens: 4 } }]
  const components = fixture(1, { script: () => ({ chunks: disjoint, usage: null }) })
  assert.deepEqual((await components.execute()).usage,
    { calls: 1, inputTokens: 7, outputTokens: 4, totalTokens: 11, completeness: 'reported' })
  const rollup = fixture(1, { script: () => ({
    chunks: [{ usage: { inputTokens: 7, outputTokens: 3, totalTokens: 8 } }, disjoint[1]],
    usage: { inputTokens: 7, outputTokens: 4, totalTokens: 9 }, finalUsage: true,
  }) })
  assert.deepEqual((await rollup.execute()).usage,
    { calls: 1, inputTokens: 7, outputTokens: 4, totalTokens: 9, completeness: 'reported' })
})

test('background execution requires explicit model fields and never chooses a fallback', async () => {
  const { execute, world } = fixture(1)
  for (const selection of [undefined, null, { provider: MODEL.provider }, { model: MODEL.model },
    { ...MODEL, reasoningEffort: '' }, { ...MODEL, reasoningEffort: null }]) {
    await assert.rejects(execute({ modelSelection: selection }), { code: 'organize-invalid', reason: 'modelSelection' })
  }
  assert.deepEqual(world.prepares, [])
  assert.deepEqual(world.calls, [])
})

test('a background explicit model without effort leaves the choice to the provider', async () => {
  const { execute, world } = fixture(1)
  const selection = { provider: MODEL.provider, model: MODEL.model }
  await execute({ modelSelection: selection })
  assert.deepEqual(world.prepares[0], selection)
  assert.equal(world.calls[0].config.provider, MODEL.provider)
  assert.equal(world.calls[0].config.model, MODEL.model)
  assert.equal(Object.hasOwn(world.calls[0].config, 'reasoningEffort'), false)
})

test('deep provider abort retries once then skips rather than cancelling a live run', async () => {
  const { execute, world } = fixture(5, { script: ({ index }) => index < 2 ? { finish: { kind: 'aborted' } } : undefined })
  const result = await execute({ mode: 'deep' })
  assert.equal(result.ok, true)
  assert.equal(world.calls.length, 7)
  assert.equal(world.calls[1].wire.title, world.calls[0].wire.title)
  assert.notEqual(world.calls[2].wire.title, world.calls[0].wire.title)
  assert.deepEqual(lastProgress(world, 'summary'), { total: 5, processed: 5, succeeded: 4, skipped: 1, retrying: 0 })
})

test('deep caller cancellation drains an aborted attempt without retrying or skipping it', async () => {
  const controller = new AbortController()
  const { promise: entered, resolve: enter } = Promise.withResolvers()
  const { promise: blocked, resolve: unblock } = Promise.withResolvers()
  const { execute, world } = fixture(5, { script: async () => {
    enter()
    await blocked
    return { finish: { kind: 'aborted' } }
  } })
  let settled = false
  const rejection = assert.rejects(execute({ mode: 'deep' }, { signal: controller.signal }).finally(() => { settled = true }),
    { name: 'AbortError' })
  await entered
  controller.abort()
  await turn()
  const pending = !settled
  unblock()
  await rejection
  assert.equal(pending, true)
  assert.equal(world.calls.length, 1)
  assert.equal(world.active, 0)
  assert.equal(lastProgress(world, 'summary').processed, 0)
})

test('warm apply replay is rejected if the profile switches during its document read', async () => {
  const { promise: entered, resolve: enter } = Promise.withResolvers()
  const { promise: blocked, resolve: unblock } = Promise.withResolvers()
  let hold = false
  const { service, execute, apply, world } = fixture(1, { peek: async () => { if (hold) { enter(); await blocked } } })
  const result = await execute()
  service.activatePlan(result, { readyAt: world.now, assertReady() {} })
  await apply(result)
  hold = true
  const replay = assert.rejects(apply(result), { code: 'organize-stale' })
  await entered
  world.profileId = 'other'
  unblock()
  await replay
})

for (const change of ['revision', 'feature']) {
  test(`cold apply rejects a ${change} change during its reconciliation scan`, async () => {
    const { promise: entered, resolve: enter } = Promise.withResolvers()
    const { promise: blocked, resolve: unblock } = Promise.withResolvers()
    let queries = 0
    const { service, execute, apply, world } = fixture(1, { scan: async () => {
      if (++queries === 2) { enter(); await blocked }
    } })
    const result = await execute()
    service.activatePlan(result, { readyAt: world.now, assertReady() {} })
    const expected = change === 'revision' ? { code: 'organize-stale', docRevision: 2 } : { code: 'organize-disabled' }
    const applying = assert.rejects(apply(result), expected)
    await entered
    if (change === 'revision') world.revision = 2
    else world.enabled = false
    unblock()
    await applying
  })
}

test('an activated apply record still rejects the original aborted signal', async () => {
  const controller = new AbortController()
  const { service, execute, apply, world } = fixture(1)
  const result = await execute({}, { signal: controller.signal })
  service.activatePlan(result, { readyAt: world.now, assertReady() {} })
  await apply(result)
  controller.abort()
  await assert.rejects(apply(result), { code: 'organize-run-not-ready' })
})

test('empty scan has no paid usage or apply draft', async () => {
  const { execute, world } = fixture(0, { excluded: true })
  const result = await execute()
  assert.equal(result.planId, null)
  assert.equal(result.usage, null)
  assert.equal(world.calls.length, 0)
  assert.deepEqual(stages(world.progress), ['preflight', 'scan'])
  assert.equal(lastProgress(world, 'scan').counts.excluded, 1)
})
