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

const fixture = (count, { script, prepare, scan, peek, excluded = false, preflightError } = {}) => {
  const records = Array.from({ length: count }, (_, index) => ({
    header: { id: `s${String(index)}`, cwd: `/workspace/${PRIVATE}`, origin: 'user' }, live: false,
  }))
  if (excluded) records.push({ header: { id: 'excluded', origin: 'subagent' }, live: false })
  const base = { version: 1, revision: 1, groups: [], ungrouped: [] }
  const world = {
    now: NOW, profileId: 'default', revision: 1, enabled: true, active: 0, peak: 0,
    calls: [], prepares: [], progress: [], logs: [], provider: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
  }
  const services = {
    llm: {
      listProviders: () => [{ id: 'fallback' }, { id: MODEL.provider }],
      listModels: async () => [{ id: 'fallback-model' }],
      async prepareCall(input, signal, configure) {
        const config = typeof configure === 'function' ? configure(input) : { ...input }
        world.prepares.push({ ...config })
        if (input.maxTokens === undefined && preflightError) throw preflightError
        if (input.maxTokens !== undefined) await prepare?.(input, signal)
        return {
          config,
          async *stream({ system, messages, signal: streamSignal, ...streamConfig }) {
            const text = messages[0].content[0].text
            const wire = JSON.parse(text.split('\n\nYour previous reply was:')[0])
            const call = {
              index: world.calls.length, summary: system === SUMMARY_SYSTEM_PROMPT, wire,
              repair: wire !== null && text.includes('Your previous reply was:'), signal: streamSignal, config: streamConfig,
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
    sessionQuery: { listSessions: async () => { await scan?.(); return records } },
    sessions: { get: () => null },
    sessionProjections: { snapshot: () => undefined, stateOf: () => undefined },
    sessionProjectionCache: {
      cachedSnapshot: ({ id }) => ({ values: {
        title: `${PRIVATE}-${id}`,
        turnOutline: { turns: [{ prompt: PRIVATE, response: PRIVATE }] },
        sessionStats: { turns: 1, steps: 1 }, sessionListMetadata: { blank: false },
      } }),
      cachedPredecessorTitle: () => undefined,
    },
    sessionPersistence: { stat: () => ({ revision: 1, sizeBytes: 1000 }) },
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
    getService: (name) => services[name], enabled: () => world.enabled,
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
  return { service, world, execute, apply }
}

const stages = (events) => [...new Set(events.map(({ stage }) => stage))]
const lastProgress = (world, stage) => world.progress.findLast((event) => event.stage === stage && event.progress)?.progress
const usageUpdates = (world) => world.progress.flatMap((event) => event.usage ? [event.usage] : [])

test('runs 47 serialized summaries then clusters once', async () => {
  const { execute, world } = fixture(47, { script: () => turn(), excluded: true })
  const result = await execute({ mode: 'deep' })
  assert.equal(world.peak, 1)
  assert.deepEqual(world.calls.map(({ summary }) => summary), [...Array(47).fill(true), false])
  assert.deepEqual(stages(world.progress), ['preflight', 'scan', 'summary', 'cluster', 'validate'])
  assert.deepEqual(lastProgress(world, 'scan').counts, {
    eligibleTotal: 47, candidates: 47, empty: 0, unverified: 0, excluded: 1, groups: 0, running: 0,
  })
  assert.deepEqual(lastProgress(world, 'summary'), { total: 47, processed: 47, succeeded: 47, skipped: 0, retrying: 0 })
  assert.equal(lastProgress(world, 'cluster').total, null, 'one cluster call has no showable denominator')
  assert.equal(lastProgress(world, 'validate')?.total ?? null, null)
  assert.deepEqual(result.usage, { ...world.provider, calls: 48, completeness: 'reported' })
  assert.deepEqual(usageUpdates(world).map(({ calls }) => calls), Array.from({ length: 48 }, (_, index) => index + 1))
  assert.equal(JSON.stringify([world.progress, world.logs]).includes(PRIVATE), false)
})

test('keeps exact selected model through every call', async () => {
  const errors = [
    { finish: { kind: 'max-tokens' } },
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
  assert.deepEqual(world.calls.map(({ config }) => config.maxTokens), [320, 8192, 320, 320, 8192, 8192])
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

test('guards immediately before retry dispatch, including after adapter preparation', async () => {
  let prepares = 0
  const { execute, world } = fixture(1, {
    script: () => ({ value: 'not valid JSON' }),
    prepare: () => { if (++prepares === 2) world.revision += 1 },
  })
  await assert.rejects(execute(), { code: 'organize-stale' })
  assert.equal(world.calls.length, 1)
  assert.equal(usageUpdates(world).at(-1).calls, 1, 'a prepared-but-not-dispatched attempt is not usage')
})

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
  const revoke = service.activatePlan(result, { readyAt: world.now, assertReady() {} })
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
