/**
 * Auto-organize host LLM seam + deep-mode phases (spec §3.3/§3.4/§3.5/§3.9).
 *
 * Every model interaction goes through a fake `prepareCall`/`stream` pair: the
 * suite never contacts a provider, and the only thing it asserts about the
 * transport is the pinned seam shape (`prepareCall` -> `stream`, local message
 * envelope, `finish.reason.kind` five-state handling, usage accumulation).
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import {
  QUICK_SYSTEM_PROMPT,
  SUMMARY_CHAR_LIMIT,
  SUMMARY_SYSTEM_PROMPT,
  buildClusterInput,
  buildQuickInput,
  buildSummaryInput,
  createOrganizeLlm,
  probeLlm,
} from '../../src/host/organize-llm.js'
import { ORGANIZE_LIMITS } from '../../src/core/organize-limits.js'
import { createOrganizeService } from '../../src/host/organize-service.js'

/* ------------------------------------------------------------------ fakes */

const defaultProviders = () => [{ id: 'prov', name: 'Prov' }]
const defaultModels = () => [{ provider: 'prov', id: 'model', name: 'Model' }]
const fakeMeter = { estimateMessage: ({ content }) => 4 + (content[0]?.text.length ?? 0) }

/**
 * Fake host `llm` service. `script` receives `{options, config, index}` and
 * returns the chunk list for one `stream()` call; an `Error` entry is thrown
 * mid-stream so transport failures stay reachable.
 */
const makeFakeLlm = (options = {}) => {
  const {
    providers = defaultProviders(),
    models = defaultModels(),
    script = () => textChunks('{}'),
    selection = { provider: 'prov', model: 'model' },
  } = options
  const state = { prepares: [], streams: [], index: 0 }
  const fake = {
    listProviders() {
      if (providers instanceof Error) throw providers
      return providers
    },
    async listModels(provider) {
      if (models instanceof Error) throw models
      return typeof models === 'function' ? models(provider) : models
    },
    async prepareCall(config, signal, configure) {
      const entry = { config: { ...config }, configured: typeof configure === 'function' }
      state.prepares.push(entry)
      if (typeof fake.onPrepare === 'function') {
        const result = await fake.onPrepare(entry, state.prepares.length)
        if (result !== undefined) return result
      }
      const { provider, model, ...controls } = config
      const modelInfo = { provider, id: model, name: model, context: { contextWindow: 42000 }, defaultMaxTokens: 8192 }
      const resolved = { ...(configure?.(controls, modelInfo) ?? controls), provider, model }
      entry.resolved = resolved
      return {
        config: resolved,
        retryPolicy: {},
        adapterDefaults: {},
        stream(streamOptions) {
          const index = state.index
          state.index += 1
          state.streams.push({ config: resolved, options: streamOptions, index })
          const chunks = script({ options: streamOptions, config: resolved, index })
          return (async function* stream() {
            for (const chunk of chunks) {
              if (chunk instanceof Error) throw chunk
              yield chunk
            }
          })()
        },
      }
    },
  }
  return { fake, state, llm: fake, selection }
}

const textChunks = (text, usage) => [
  { type: 'text-delta', index: 0, text },
  ...(usage === undefined ? [] : [{ type: 'usage', usage }]),
  { type: 'finish', reason: { kind: 'stop' } },
]

const finishChunks = (reason, text = '') => [
  ...(text === '' ? [] : [{ type: 'text-delta', index: 0, text }]),
  { type: 'finish', reason },
]

const errorChunks = (code, text = '') => [
  ...(text === '' ? [] : [{ type: 'text-delta', index: 0, text }]),
  { type: 'finish', reason: { kind: 'error', failure: { code, message: code } } },
]

/** Build the seam over one fake `llm` service. */
const makeSeam = (options = {}) => {
  const { fake, state, selection } = makeFakeLlm(options)
  const services = {
    llm: options.omitLlm === true ? null : fake,
    tokenMeter: fakeMeter,
    agentDefaultModel: {
      currentSelection: () => {
        if (typeof options.currentSelection === 'function') return options.currentSelection()
        return options.omitSelection === true ? undefined : selection
      },
    },
  }
  const now = typeof options.now === 'function' ? options.now : () => 1_800_000_000_000
  const llm = createOrganizeLlm({
    getService: (name) => services[name] ?? null,
    ...(typeof options.log === 'function' ? { log: options.log } : {}),
  })
  return { llm, state, fake, services, now }
}

const deadline = 5000

/* ---------------------------------------------------------- prompt contract */

test('the quick system prompt carries the fixed spec §3.5 rules', () => {
  for (const rule of [
    'Use ONLY ids from input.groups[].id as parentId. Never invent ids.',
    'New groups are leaves',
    'Create at most 8 new groups',
    'confidence must be "high", "medium" or "low"',
    'Reply with ONE JSON object, no markdown, no prose.',
    'group only by the bucket names carried in input.logic.timeBuckets',
  ]) {
    assert.equal(QUICK_SYSTEM_PROMPT.includes(rule), true, `missing rule: ${rule}`)
  }
  assert.equal(QUICK_SYSTEM_PROMPT.includes('timeBuckets are never optional'), false)
})

test('buildQuickInput emits the pinned input JSON shape without archived groups', () => {
  const doc = {
    version: 1,
    revision: 3,
    groups: [
      { id: 'g-live', name: '施工中', parentId: null, sessionIds: [] },
      { id: 'g-frozen', name: '归档组', parentId: null, archived: true, sessionIds: [] },
      { id: 'g-child', name: '子组', parentId: 'g-frozen', sessionIds: [] },
    ],
    ungrouped: [],
  }
  const candidates = [
    { id: 's-1', title: 'Alpha', cwd: '/w/a', updatedAt: 11 },
    { id: 's-2', title: 'Beta', cwd: null, updatedAt: 12 },
  ]
  const input = JSON.parse(buildQuickInput({ doc, candidates, logic: { preset: 'topic', text: 'by theme' } }))
  assert.equal(input.version, 1)
  assert.deepEqual(input.logic, { preset: 'topic', text: 'by theme' })
  assert.equal(input.limits.maxNewGroups, ORGANIZE_LIMITS.MAX_NEW_GROUPS)
  assert.deepEqual(
    input.groups.map((group) => group.id),
    ['g-live'],
    'archived groups and their subtree never reach the prompt',
  )
  assert.deepEqual(input.sessions, [
    { id: 's-1', title: 'Alpha', cwd: '/w/a', updatedAt: 11 },
    { id: 's-2', title: 'Beta', cwd: null, updatedAt: 12 },
  ])
})

test('buildQuickInput carries logic.timeBuckets verbatim (rule 8)', () => {
  const timeBuckets = { 's-1': 'today', 's-2': 'older' }
  const input = JSON.parse(
    buildQuickInput({
      doc: { version: 1, revision: 1, groups: [], ungrouped: [] },
      candidates: [{ id: 's-1', title: 'A', updatedAt: 1 }],
      logic: { preset: 'time', text: '', timeBuckets },
    }),
  )
  assert.deepEqual(input.logic.timeBuckets, timeBuckets)
  assert.equal(JSON.stringify(input).includes('"today"'), true)
})

test('buildSummaryInput keeps the live-600 / cold-50 first-text tiers', () => {
  const live = { id: 's-1', title: 'Live', cwd: '/w', turns: 4, steps: 9, firstText: 'x'.repeat(600) }
  const cold = { id: 's-2', title: 'Cold', cwd: null, turns: 1, steps: 1, firstText: 'y'.repeat(50) }
  const liveInput = JSON.parse(buildSummaryInput(live))
  const coldInput = JSON.parse(buildSummaryInput(cold))
  assert.equal(liveInput.first.length, ORGANIZE_LIMITS.FIRST_TEXT_LIMIT)
  assert.equal(coldInput.first.length, ORGANIZE_LIMITS.OUTLINE_PROMPT_LIMIT)
  assert.equal(liveInput.turns, 4)
  assert.equal(liveInput.cwd, '/w')
})

test('buildClusterInput carries summaries plus logic unchanged', () => {
  const doc = { version: 1, revision: 1, groups: [{ id: 'g-1', name: '工作', parentId: null }], ungrouped: [] }
  const entries = [
    { id: 's-1', title: 'A', cwd: '/w', updatedAt: 5, summary: 'sum', project: 'p', stage: 's', topics: ['t'] },
  ]
  const input = JSON.parse(
    buildClusterInput({
      doc,
      groups: [{ id: 'g-1', name: '工作', path: '工作' }],
      logic: { preset: 'time', text: '', timeBuckets: { 's-1': 'this-week' } },
      entries,
    }),
  )
  assert.deepEqual(input.groups, [{ id: 'g-1', name: '工作', path: '工作' }])
  assert.deepEqual(input.logic.timeBuckets, { 's-1': 'this-week' })
  assert.equal(input.sessions[0].summary, 'sum')
  assert.equal(SUMMARY_SYSTEM_PROMPT.includes('summary'), true)
})

test('buildClusterInput reads the session id from a real summary row (B1)', () => {
  const doc = { version: 1, revision: 1, groups: [], ungrouped: [] }
  const summaryRow = {
    sessionId: 's1',
    title: 'A',
    cwd: '/w',
    updatedAt: 9,
    summary: 'sum',
    project: 'p',
    stage: 's',
    topics: ['t'],
    workItem: 'w',
  }
  const input = JSON.parse(
    buildClusterInput({ doc, groups: [], logic: { preset: 'topic', text: '' }, entries: [summaryRow] }),
  )
  assert.equal(input.sessions[0].id, 's1', 'the summary sessionId must become the cluster input id')
  assert.equal(input.sessions[0].sessionId, undefined, 'the wire keeps exactly one identity field')
  assert.equal(input.sessions[0].summary, 'sum')
})

/* ----------------------------------------------------------- seam: probe */

test('probeLlm fails closed on each of the four availability layers', async () => {
  const missing = createOrganizeLlm({ getService: () => null })
  assert.deepEqual(await missing.probe(), { available: false, reason: 'no-llm', model: null })

  const noProviders = makeSeam({ providers: [] })
  assert.deepEqual(await noProviders.llm.probe(), { available: false, reason: 'no-provider', model: null })

  const throwing = makeSeam({ providers: new Error('boom') })
  assert.deepEqual(await throwing.llm.probe(), { available: false, reason: 'no-provider', model: null })

  const noModel = makeSeam({ models: [] })
  assert.deepEqual(await noModel.llm.probe(), { available: false, reason: 'no-model', model: null })

  const noSelection = makeSeam({ omitSelection: true })
  assert.deepEqual(await noSelection.llm.probe(), { available: false, reason: 'no-model', model: null })
})

test('probeLlm reports the selected provider/model pair when every layer answers', async () => {
  const { llm } = makeSeam({ selection: { provider: 'prov', model: 'model' } })
  assert.deepEqual(await llm.probe(), {
    available: true,
    reason: null,
    model: { provider: 'prov', model: 'model' },
  })
})

test('probeLlm survives a throwing service getter, a throwing selection and a throwing model list', async () => {
  const throwing = createOrganizeLlm({
    getService: () => {
      throw new Error('service registry exploded')
    },
  })
  assert.deepEqual(await throwing.probe(), { available: false, reason: 'no-llm', model: null })

  const incomplete = createOrganizeLlm({ getService: () => ({ listProviders: () => [{ id: 'prov' }] }) })
  assert.deepEqual(await incomplete.probe(), { available: false, reason: 'no-llm', model: null })

  const selectionThrows = createOrganizeLlm({
    getService: (name) =>
      name === 'llm'
        ? { prepareCall: () => {}, listProviders: () => [{ id: 'prov' }], listModels: async () => [{ id: 'm' }] }
        : {
            currentSelection: () => {
              throw new Error('not configured')
            },
          },
  })
  assert.deepEqual(await selectionThrows.probe(), { available: false, reason: 'no-model', model: null })

  const modelsThrow = createOrganizeLlm({
    getService: (name) =>
      name === 'llm'
        ? { prepareCall: () => {}, listProviders: () => [{ id: 'prov' }], listModels: async () => { throw new Error('offline') } }
        : { currentSelection: () => ({ provider: 'prov', model: 'model' }) },
  })
  assert.deepEqual(await modelsThrow.probe(), { available: false, reason: 'no-model', model: null })
})

/* ------------------------------------------------------------- seam: call */

test('call streams the local message envelope through prepareCall + stream', async () => {
  const { llm, state } = makeSeam({ script: () => textChunks('hello') })
  const result = await llm.call({ system: 'sys', user: 'usr', maxTokens: 2048, deadlineMs: deadline })
  assert.equal(result.text, 'hello')
  assert.equal(result.finish, 'stop')
  assert.equal(state.prepares.length, 1)
  const prepare = state.prepares[0]
  assert.deepEqual(prepare.config, { provider: 'prov', model: 'model', maxTokens: 2048 })
  assert.equal(prepare.configured, true, 'reasoningEffort is delivered through the configure callback')
  const stream = state.streams[0]
  assert.equal(stream.config.reasoningEffort, 'low')
  assert.equal(stream.options.system, 'sys')
  assert.equal(stream.options.maxTokens, 2048)
  const message = stream.options.messages[0]
  assert.equal(message.role, 'user')
  assert.deepEqual(message.source, { kind: 'user' })
  assert.deepEqual(message.content, [{ type: 'text', text: 'usr' }])
  assert.equal(typeof message.id, 'string')
  assert.equal(message.id.length > 0, true)
  assert.equal(Array.isArray(stream.options.signal) || typeof stream.options.signal.aborted === 'boolean', true)
})

test('usage chunks accumulate across the stream', async () => {
  const { llm } = makeSeam({
    script: () => [
      { type: 'text-delta', index: 0, text: 'a' },
      { type: 'usage', usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } },
      { type: 'usage', usage: { inputTokens: 2, outputTokens: 3, totalTokens: 5 } },
      { type: 'finish', reason: { kind: 'stop' } },
    ],
  })
  const result = await llm.call({ system: 's', user: 'u', maxTokens: 10, deadlineMs: deadline })
  assert.deepEqual(result.usage, { inputTokens: 12, outputTokens: 8, totalTokens: 20 })
})

test('finish.reason.kind covers the five states: stop, max-tokens, tool-calls, error, aborted', async () => {
  const stop = makeSeam({ script: () => finishChunks({ kind: 'stop' }, 'ok') })
  assert.equal((await stop.llm.call({ system: 's', user: 'u', maxTokens: 8, deadlineMs: deadline })).finish, 'stop')

  const truncated = makeSeam({ script: () => finishChunks({ kind: 'max-tokens' }, '{"a"') })
  await assert.rejects(
    () => truncated.llm.call({ system: 's', user: 'u', maxTokens: 2048, deadlineMs: deadline }),
    { code: 'organize-llm-failed', reason: 'truncated', truncated: true, finish: 'max-tokens', calls: 1 },
  )
  assert.deepEqual(truncated.state.streams.map(({ config }) => config.maxTokens), [2048])

  const toolCalls = makeSeam({ script: () => finishChunks({ kind: 'tool-calls' }, 'x') })
  await assert.rejects(
    () => toolCalls.llm.call({ system: 's', user: 'u', maxTokens: 8, deadlineMs: deadline }),
    (error) => error.reason === 'format',
  )

  const failed = makeSeam({ script: () => errorChunks('QUOTA') })
  await assert.rejects(
    () => failed.llm.call({ system: 's', user: 'u', maxTokens: 8, deadlineMs: deadline }),
    (error) => error.reason === 'quota',
  )

  const aborted = makeSeam({ script: () => finishChunks({ kind: 'aborted', failure: { code: 'ABORTED' } }, 'x') })
  await assert.rejects(
    () => aborted.llm.call({ system: 's', user: 'u', maxTokens: 8, deadlineMs: deadline }),
    (error) => error.reason === 'aborted',
  )
})

test('an empty streamed answer is an empty-response failure', async () => {
  const { llm } = makeSeam({ script: () => finishChunks({ kind: 'stop' }) })
  await assert.rejects(
    () => llm.call({ system: 's', user: 'u', maxTokens: 8, deadlineMs: deadline }),
    (error) => error.reason === 'empty',
  )
})

test('a thrown stream error is classified instead of escaping raw', async () => {
  const { llm } = makeSeam({ script: () => [new Error('socket hang up')] })
  await assert.rejects(
    () => llm.call({ system: 's', user: 'u', maxTokens: 8, deadlineMs: deadline }),
    (error) => error.code === 'organize-llm-failed' && error.reason === 'error',
  )
})

test('the deadline covers preparation plus streaming, and counts usage before rejecting an overdue stop', async (t) => {
  let monotonic = 100
  t.mock.method(performance, 'now', () => monotonic)
  const usage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 }
  const measured = []
  const { llm, fake, state } = makeSeam({ script: () => {
    monotonic += 15
    return textChunks('{}', usage)
  } })
  fake.onPrepare = () => { monotonic += 40 }
  await assert.rejects(llm.call({ system: 's', user: 'u', deadlineMs: 50, onAttempt: (report) => measured.push(report) }), {
    reason: 'timeout', usage, calls: 1,
  })
  assert.deepEqual(measured, [usage])
  assert.equal(state.streams.length, 1)
})

test('caller cancellation wins over a simultaneous deadline and adapter timeout after usage settles', async (t) => {
  let monotonic = 100
  t.mock.method(performance, 'now', () => monotonic)
  const caller = new AbortController()
  const usage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 }
  const measured = []
  const { llm, state } = makeSeam({ script: () => {
    monotonic += 51
    caller.abort()
    return [{ type: 'usage', usage }, new DOMException('fake timeout', 'TimeoutError')]
  } })
  await assert.rejects(llm.generateJson({ system: 's', user: 'u', deadlineMs: 50, signal: caller.signal,
    onAttempt: (report) => measured.push(report) }), { reason: 'aborted', usage, calls: 1 })
  assert.deepEqual(measured, [usage])
  assert.equal(state.streams.length, 1)
})

test('caller cancellation beats a simultaneous deadline and authoritative budget finish after one usage settlement', async (t) => {
  let monotonic = 100
  t.mock.method(performance, 'now', () => monotonic)
  const caller = new AbortController()
  const usage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 }
  const measured = []
  const { llm, state } = makeSeam({ script: () => {
    monotonic += 51
    caller.abort()
    return [{ type: 'usage', usage }, { type: 'finish', reason: { kind: 'error', failure: { code: 'INVALID_REQUEST', status: 413 } } }]
  } })
  await assert.rejects(llm.generateJson({ system: 's', user: 'u', deadlineMs: 50, signal: caller.signal,
    onAttempt: (report) => measured.push(report) }), { code: 'organize-llm-failed', reason: 'aborted', usage, calls: 1 })
  assert.deepEqual(measured, [usage])
  assert.equal(state.streams.length, 1)
})

test('an AbortError that did not come from the caller becomes a timeout', async () => {
  const abortError = new Error('aborted')
  abortError.name = 'AbortError'
  const { llm } = makeSeam({ script: () => [abortError] })
  await assert.rejects(
    () => llm.call({ system: 's', user: 'u', maxTokens: 8, deadlineMs: deadline }),
    (error) => error.reason === 'timeout',
  )
  const timeoutError = new Error('timed out')
  timeoutError.name = 'TimeoutError'
  const timedOut = makeSeam({ script: () => [timeoutError] })
  await assert.rejects(
    () => timedOut.llm.call({ system: 's', user: 'u', maxTokens: 8, deadlineMs: deadline }),
    (error) => error.reason === 'timeout',
  )
})

test('a missing llm service inside call fails closed with organize-unavailable', async () => {
  const missing = createOrganizeLlm({ getService: () => null })
  await assert.rejects(
    () => missing.call({ system: 's', user: 'u', maxTokens: 8, deadlineMs: deadline }),
    (error) => error.code === 'organize-unavailable' && error.reason === 'no-llm' && error.status === 409,
  )
  const incomplete = createOrganizeLlm({ getService: () => ({ listProviders: () => [] }) })
  await assert.rejects(
    () => incomplete.call({ system: 's', user: 'u', maxTokens: 8, deadlineMs: deadline }),
    (error) => error.reason === 'no-llm',
  )
  const throwing = createOrganizeLlm({
    getService: () => {
      throw new Error('registry exploded')
    },
  })
  await assert.rejects(
    () => throwing.call({ system: 's', user: 'u', maxTokens: 8, deadlineMs: deadline }),
    (error) => error.reason === 'no-llm',
  )
})

test('UNSUPPORTED_REASONING_EFFORT retries once without the effort field', async () => {
  const { llm, fake, state } = makeSeam({ script: () => textChunks('{"ok":true}') })
  fake.onPrepare = (entry, count) => {
    if (count === 1) {
      throw Object.assign(new Error('no reasoning effort'), { code: 'UNSUPPORTED_REASONING_EFFORT' })
    }
    return undefined
  }
  const result = await llm.call({ system: 's', user: 'u', maxTokens: 64, deadlineMs: deadline })
  assert.equal(result.text, '{"ok":true}')
  assert.equal(state.prepares.length, 2)
  assert.equal(state.prepares[1].configured, true, 'the replacement handle also needs a budget check')
  assert.equal(state.streams[0].config.reasoningEffort, undefined)
})

test('a signal that is already aborted never reaches the provider', async () => {
  const { llm, state } = makeSeam({ script: () => textChunks('x') })
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(
    () => llm.call({ system: 's', user: 'u', maxTokens: 8, deadlineMs: deadline, signal: controller.signal }),
    (error) => error.reason === 'aborted',
  )
  assert.equal(state.streams.length, 0)
})

/* -------------------------------------------------------- generateJson */

test('generateJson unwraps a fenced JSON reply', async () => {
  const { llm } = makeSeam({ script: () => textChunks('```json\n{"version":1}\n```') })
  const result = await llm.generateJson({ system: 's', user: 'u', maxTokens: 2048, deadlineMs: deadline })
  assert.deepEqual(result.value, { version: 1 })
  assert.equal(result.calls, 1)
})

test('a prose-wrapped JSON object is recovered without a repair call', async () => {
  const { llm, state } = makeSeam({
    script: () => textChunks('Here is the grouping:\n{"version":1,"groups":[]}\nDone.'),
  })
  const result = await llm.generateJson({ system: 's', user: 'u', maxTokens: 2048, deadlineMs: deadline })
  assert.deepEqual(result.value, { version: 1, groups: [] })
  assert.equal(state.streams.length, 1, 'recovery happens before the repair call')
})

test('invalid JSON triggers exactly one repair call that succeeds', async () => {
  const { llm, state } = makeSeam({
    script: ({ index }) => (index === 0 ? textChunks('not json at all') : textChunks('{"groups":[]}')),
  })
  const result = await llm.generateJson({ system: 's', user: 'u', maxTokens: 2048, deadlineMs: deadline })
  assert.deepEqual(result.value, { groups: [] })
  assert.equal(state.streams.length, 2)
  const repairPrompt = state.streams[1].options.messages[0].content[0].text
  assert.equal(repairPrompt.includes('not json at all'), true, 'the repair carries the raw reply')
  assert.equal(repairPrompt.includes('JSON'), true)
})

test('v2 logs expose phase, attempt, parse shape and timing without reply text', async () => {
  const events = []
  const { llm } = makeSeam({
    script: ({ index }) => (index === 0 ? textChunks('not json at all') : textChunks('{"groups":[]}')),
    log: (event) => events.push(event),
  })
  await llm.generateJson({
    system: 's',
    user: 'u',
    maxTokens: 2048,
    deadlineMs: deadline,
    phase: 'quick',
    runId: 'run-1',
  })
  const parseFailed = events.find((event) => event.event === 'parse-failed')
  assert.equal(parseFailed.phase, 'quick')
  assert.equal(parseFailed.runId, 'run-1')
  assert.equal(parseFailed.attempt, 1)
  assert.equal(parseFailed.shape.startsWithBrace, false)
  assert.ok(parseFailed.shape.length > 0)
  assert.ok(events.some((event) => event.event === 'repair-scheduled'))
  assert.ok(events.some((event) => event.event === 'completed' && event.calls === 2))
  assert.equal(JSON.stringify(events).includes('not json at all'), false, 'reply text is never logged')
})

test('a second invalid reply fails as a format error', async () => {
  const { llm, state } = makeSeam({ script: () => textChunks('still not json') })
  await assert.rejects(
    () => llm.generateJson({ system: 's', user: 'u', maxTokens: 2048, deadlineMs: deadline }),
    (error) => error.reason === 'format',
  )
  assert.equal(state.streams.length, 2)
})

test('transient call failures are retried, credential failures are not', async () => {
  const transient = makeSeam({
    script: ({ index }) => (index === 0 ? errorChunks('SERVER_ERROR') : textChunks('{"ok":1}')),
  })
  const ok = await transient.llm.generateJson({ system: 's', user: 'u', maxTokens: 2048, deadlineMs: deadline })
  assert.deepEqual(ok.value, { ok: 1 })
  assert.equal(transient.state.streams.length, 2)

  const credential = makeSeam({ script: () => errorChunks('MISSING_CREDENTIAL') })
  await assert.rejects(
    () => credential.llm.generateJson({ system: 's', user: 'u', maxTokens: 2048, deadlineMs: deadline }),
    (error) => error.reason === 'credential',
  )
  assert.equal(credential.state.streams.length, 1, 'credential failures are terminal')

  const signIn = makeSeam({ script: () => errorChunks('ACCOUNT_SIGN_IN_REQUIRED') })
  await assert.rejects(
    () => signIn.llm.generateJson({ system: 's', user: 'u', maxTokens: 2048, deadlineMs: deadline }),
    (error) => error.reason === 'sign-in',
  )
  const auth = makeSeam({ script: () => errorChunks('AUTH') })
  await assert.rejects(
    () => auth.llm.generateJson({ system: 's', user: 'u', maxTokens: 2048, deadlineMs: deadline }),
    (error) => error.reason === 'auth',
  )
})

/* ------------------------------------------------------ deep mode phases */

test('summarize retries one transient failure per session', async () => {
  const attempts = new Map()
  const { llm, state } = makeSeam({
    script: ({ options }) => {
      const title = JSON.parse(options.messages[0].content[0].text).title
      const seen = attempts.get(title) ?? 0
      attempts.set(title, seen + 1)
      if (title === 'Alpha' && seen === 0) return errorChunks('SERVER_ERROR')
      return textChunks(JSON.stringify({ summary: `${title} summary`, project: 'p', stage: 's', topics: ['t'] }))
    },
  })
  const result = await llm.summarize({
    candidates: [
      { id: 's-1', title: 'Alpha', cwd: '/w', turns: 2, steps: 3, firstText: 'x' },
      { id: 's-2', title: 'Beta', cwd: '/w', turns: 1, steps: 1, firstText: 'y' },
    ],
    deadlineMs: deadline,
    concurrency: 2,
  })
  assert.equal(state.streams.length, 3)
  assert.deepEqual(result.failed, [])
  assert.equal(result.summaries.length, 2)
  assert.equal(result.summaries[0].sessionId, 's-1')
  assert.equal(result.summaries[0].summary, 'Alpha summary')
  assert.equal(result.tooManyFailures, false)
})

test('a permanently failing session is unanalyzed and lifts the failure rate', async () => {
  const { llm } = makeSeam({
    script: ({ options }) => {
      const title = JSON.parse(options.messages[0].content[0].text).title
      if (title === 'Alpha') return errorChunks('SERVER_ERROR')
      return textChunks(JSON.stringify({ summary: 'fine' }))
    },
  })
  const result = await llm.summarize({
    candidates: [
      { id: 's-1', title: 'Alpha', firstText: 'x' },
      { id: 's-2', title: 'Beta', firstText: 'y' },
      { id: 's-3', title: 'Gamma', firstText: 'z' },
    ],
    deadlineMs: deadline,
    concurrency: 3,
  })
  assert.deepEqual(result.failed, ['s-1'])
  assert.equal(result.summaries.length, 2)
  // 1 / 3 = 33% > 20% (denominator: every candidate, spec §3.2).
  assert.equal(result.tooManyFailures, true)
  const withinBudget = await (async () => {
    const fine = makeSeam({
      script: ({ options }) => {
        const title = JSON.parse(options.messages[0].content[0].text).title
        if (title === 'Alpha') return errorChunks('SERVER_ERROR')
        return textChunks(JSON.stringify({ summary: 'fine' }))
      },
    })
    return fine.llm.summarize({
      candidates: [
        { id: 's-1', title: 'Alpha' },
        { id: 's-2', title: 'Beta' },
        { id: 's-3', title: 'Gamma' },
        { id: 's-4', title: 'Delta' },
        { id: 's-5', title: 'Epsilon' },
      ],
      deadlineMs: deadline,
      concurrency: 3,
    })
  })()
  // 1 / 5 = 20% is exactly at the threshold and stays allowed.
  assert.equal(withinBudget.tooManyFailures, false)
})

test('credential failures abort the whole deep run instead of being counted per session', async () => {
  const { llm } = makeSeam({ script: () => errorChunks('MISSING_CREDENTIAL') })
  await assert.rejects(
    () =>
      llm.summarize({
        candidates: [{ id: 's-1', title: 'Alpha' }],
        deadlineMs: deadline,
      }),
    (error) => error.reason === 'credential',
  )
})

test('a summary reply without a summary body counts as a failed session', async () => {
  const { llm } = makeSeam({ script: () => textChunks('{"project":"p"}') })
  const result = await llm.summarize({
    candidates: [{ id: 's-1', title: 'Alpha' }],
    deadlineMs: deadline,
  })
  assert.deepEqual(result.failed, ['s-1'])
  assert.equal(result.summaries.length, 0)
})

test('summaries are normalized to the summary contract caps', async () => {
  const { llm } = makeSeam({
    script: () =>
      textChunks(
        JSON.stringify({
          summary: `  ${'长'.repeat(300)}  `,
          project: 'p'.repeat(200),
          stage: 's',
          topics: ['a', 'b', 'c', 'd', 'e'],
          workItem: 'w',
        }),
      ),
  })
  const result = await llm.summarize({ candidates: [{ id: 's-1', title: 'A' }], deadlineMs: deadline })
  const summary = result.summaries[0]
  assert.equal([...summary.summary].length, SUMMARY_CHAR_LIMIT)
  assert.equal(summary.topics.length, 4)
  assert.equal(summary.project.endsWith(' '), false)
})

/* ------------------------------------------------------ cluster chunking */

test('cluster splits an oversized workspace again without reordering its entries', async () => {
  const { llm, state } = makeSeam()
  const entries = [
    { sessionId: 's-1', cwd: '/w/a', summary: '长'.repeat(20000) },
    { sessionId: 's-2', cwd: '/w/b', summary: '长'.repeat(20000) },
    { sessionId: 's-3', cwd: '/w/a', summary: '长'.repeat(20000) },
  ]
  await llm.cluster({ entries, groups: [], deadlineMs: deadline })
  assert.deepEqual(state.streams.map(({ options }) =>
    JSON.parse(options.messages[0].content[0].text).sessions.map(({ id }) => id)), [['s-1'], ['s-3'], ['s-2']])
})

test('cluster merges same-name groups across chunks and keeps existing target ids', async () => {
  const doc = {
    version: 1,
    revision: 1,
    groups: [{ id: 'g-existing', name: '既有', parentId: null, sessionIds: [] }],
    ungrouped: [],
  }
  const entries = [
    { id: 's-1', title: 'A', cwd: '/w/a', summary: '长'.repeat(20000) },
    { id: 's-2', title: 'B', cwd: '/w/b', summary: '长'.repeat(20000) },
  ]
  const { llm, state } = makeSeam({
    script: ({ options }) => {
      const input = JSON.parse(options.messages[0].content[0].text)
      const session = input.sessions[0]
      if (session.id === 's-1') {
        return textChunks(
          JSON.stringify({
            version: 1,
            groups: [{ ref: 'n1', name: '同名组', parentId: null, reason: 'r' }],
            assignments: [{ sessionId: 's-1', target: 'n1', confidence: 'high', reason: 'r' }],
            unassigned: [],
          }),
        )
      }
      return textChunks(
        JSON.stringify({
          version: 1,
          groups: [
            { ref: 'n1', name: '同名组', parentId: null, reason: 'r' },
            { ref: 'n2', name: '别的组', parentId: 'g-existing', reason: 'r' },
          ],
          assignments: [
            { sessionId: 's-2', target: 'n1', confidence: 'low', reason: 'r' },
            { sessionId: 's-1', target: 'n2', confidence: 'high', reason: 'r' },
          ],
          unassigned: [],
        }),
      )
    },
  })
  const result = await llm.cluster({
    doc,
    groups: [{ id: 'g-existing', name: '既有', path: '既有' }],
    logic: { preset: 'topic', text: '' },
    entries,
    deadlineMs: deadline,
  })
  assert.equal(state.streams.length, 2, 'the tiny budget forces one call per workspace')
  assert.equal(result.raw.groups.length, 2, 'namespaced refs plus one normalized-name merge')
  const names = result.raw.groups.map((group) => group.name)
  assert.deepEqual(names, ['同名组', '别的组'])
  const targets = result.raw.assignments.map((assignment) => assignment.target)
  assert.equal(targets.every((target) => typeof target === 'string' && target.startsWith('c')), true)
  assert.equal(result.raw.assignments.some((assignment) => assignment.target === 'g-existing'), false)
  assert.equal(result.warnings.some((warning) => warning.code === 'merged-chunk'), true)
  assert.equal(result.raw.assignments.length, 3)
})

test('cluster is a single call when the budget is ample', async () => {
  const { llm, state } = makeSeam({ script: () => textChunks('{"groups":[],"assignments":[],"unassigned":[]}') })
  const result = await llm.cluster({
    doc: { version: 1, revision: 1, groups: [], ungrouped: [] },
    groups: [],
    logic: { preset: '', text: '' },
    entries: [{ id: 's-1', cwd: '/w', summary: 's' }],
    deadlineMs: deadline,
  })
  assert.equal(state.streams.length, 1)
  assert.deepEqual(result.raw, { groups: [], assignments: [], unassigned: [] })
  assert.equal(result.calls, 1)
})

test('cluster remaps sibling parents and drops junk unassigned rows', async () => {
  const { llm } = makeSeam({
    script: () =>
      textChunks(
        JSON.stringify({
          version: 1,
          groups: [
            { ref: 'n1', name: '父组候选', parentId: null },
            { ref: 'n2', name: '子组候选', parentId: 'n1' },
          ],
          assignments: [],
          unassigned: [null, 7, { sessionId: 's-1', reason: 'too vague' }],
        }),
      ),
  })
  const result = await llm.cluster({
    doc: { version: 1, revision: 1, groups: [], ungrouped: [] },
    groups: [],
    logic: { preset: 'topic', text: '' },
    entries: [{ id: 's-1', cwd: '/w', summary: 's' }],
    deadlineMs: deadline,
  })
  assert.equal(result.raw.groups[1].parentId, result.raw.groups[0].ref, 'a new-group ref is namespaced')
  assert.deepEqual(result.raw.unassigned, [{ sessionId: 's-1', reason: 'too vague' }])
})

test('cluster rejects a run whose single summary cannot fit the budget', async () => {
  const { llm } = makeSeam({ script: () => textChunks('{}') })
  await assert.rejects(
    () =>
      llm.cluster({
        doc: { version: 1, revision: 1, groups: [], ungrouped: [] },
        groups: [],
        logic: { preset: '', text: '' },
        entries: [{ id: 's-1', cwd: '/w', summary: '长'.repeat(40000) }],
        deadlineMs: deadline,
      }),
    { code: 'organize-too-large', reason: 'model-budget-exceeded' },
  )
})

/* ----------------------------------------- service-level 20% gate (spec §3.4) */

test('the deep plan aborts with organize-llm-failed/partial above 20% failures', async () => {
  const { fake } = makeFakeLlm({
    script: ({ options }) => {
      const input = JSON.parse(options.messages[0].content[0].text)
      if (input.title === 'Alpha') return errorChunks('SERVER_ERROR')
      return textChunks(JSON.stringify({ summary: 'ok' }))
    },
  })
  const service = createOrganizeService({
    profileManager: makeFakeProfileManager(),
    getService: (name) => (name === 'llm' ? fake : fakeHostServices()[name] ?? null),
    enabled: () => true,
    now: () => 1_800_000_000_000,
  })
  await assert.rejects(
    () =>
      service.plan({
        profileId: 'default',
        mode: 'deep',
        logic: { preset: 'topic', text: '' },
        allowOverLimit: true,
      }),
    (error) => error.code === 'organize-llm-failed' && error.reason === 'partial' && error.status === 502,
  )
})

test('a deep plan clusters by the session ids carried by real summary rows (B1)', async () => {
  const { fake } = makeFakeLlm({
    script: ({ options }) => {
      const input = JSON.parse(options.messages[0].content[0].text)
      if (options.system === SUMMARY_SYSTEM_PROMPT) {
        return textChunks(
          JSON.stringify({ summary: `${String(input.title)} 摘要`, project: 'p', stage: 's', topics: ['t'] }),
        )
      }
      return textChunks(
        JSON.stringify({
          version: 1,
          groups: [{ ref: 'n1', name: '整理组', parentId: null }],
          assignments: (Array.isArray(input.sessions) ? input.sessions : []).map((entry) => ({
            sessionId: entry.id,
            target: 'n1',
            confidence: 'high',
            reason: 'r',
          })),
          unassigned: [],
        }),
      )
    },
  })
  const service = createOrganizeService({
    profileManager: makeFakeProfileManager(),
    getService: (name) => (name === 'llm' ? fake : fakeHostServices()[name] ?? null),
    enabled: () => true,
    now: () => 1_800_000_000_000,
  })
  const result = await service.plan({
    profileId: 'default',
    mode: 'deep',
    logic: { preset: 'topic', text: '' },
    allowOverLimit: true,
  })
  assert.deepEqual(
    result.items.map((item) => item.sessionId),
    ['s-1', 's-2', 's-3'],
  )
  assert.equal(
    result.items.every((item) => item.pending === false && item.target !== null),
    true,
    'every summarized session must receive a target from the cluster phase',
  )
  assert.equal(result.groups.length, 1)
  assert.deepEqual(result.groups[0].sessionIds, ['s-1', 's-2', 's-3'])
  assert.equal(result.warnings.some((warning) => warning.code === 'unknown-session'), false)
  assert.equal(result.warnings.some((warning) => warning.code === 'missing-assignment'), false)
})

/* -------------------------------------------------- fake host for service */

const makeFakeProfileManager = () => {
  const doc = { version: 1, revision: 4, groups: [], ungrouped: [] }
  return {
    activeId: async () => 'default',
    peekFor: async () => ({ kind: 'ok', revision: 4, doc }),
    loadRegistry: async () => ({ kind: 'ok', revision: 1, registry: { activeId: 'default', profiles: [] } }),
    storeFor: () => ({ commit: async () => ({ kind: 'ok' }) }),
  }
}

const fakeHostServices = () => {
  const records = ['Alpha', 'Beta', 'Gamma'].map((title, index) => ({
    header: {
      id: `s-${index + 1}`,
      title,
      origin: 'user',
      cwd: '/w',
      createdAt: 1_800_000_000_000 - index * 1000,
    },
    live: false,
    persisted: true,
  }))
  return {
    tokenMeter: fakeMeter,
    sessionQuery: { listSessions: async () => records },
    sessionProjections: { snapshot: () => ({ values: {} }), stateOf: () => undefined },
    sessionProjectionCache: {
      cachedSnapshot: (header) => ({
        values: {
          title: header.title,
          turnOutline: { turns: [{ turn: 1, seq: 1, prompt: `${header.title} prompt`, response: 'r' }] },
          sessionStats: { turns: 1, steps: 2 },
          sessionListMetadata: { blank: false, lastPromptAt: 1_800_000_000_000 },
        },
      }),
      cachedPredecessorTitle: () => undefined,
    },
    agents: { get: () => ({ status: 'idle' }) },
    workspaceRegistry: { archivedSessionIds: [] },
    sessions: { get: () => undefined },
    sessionTitle: { get: () => undefined },
    sessionPersistence: { stat: (id) => ({ revision: Number(id.slice(2)) + 1, sizeBytes: 100 }) },
    agentDefaultModel: { currentSelection: () => ({ provider: 'prov', model: 'model' }) },
  }
}
