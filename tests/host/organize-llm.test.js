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
import { normalizeOrganizeOutput } from '../../src/core/organize-plan.js'
import { createOrganizeService } from '../../src/host/organize-service.js'
import { projectOrganizeEvent } from '../../src/host/organize-run-diagnostics.js'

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
  const attempts = events.filter(({ event }) => event === 'attempt-start')
  assert.equal(attempts.length, 2)
  assert.ok(attempts.every(({ callId }) => typeof callId === 'string'))
  assert.notEqual(attempts[0].callId, attempts[1].callId)
  assert.equal(parseFailed.callId, attempts[0].callId)
  assert.equal(parseFailed.source, 'json-parse')
  assert.equal(events.find(({ event }) => event === 'repair-scheduled').callId, attempts[0].callId)
  assert.equal(events.find(({ event }) => event === 'completed').callId, attempts[1].callId)
  assert.equal(parseFailed.phase, 'quick')
  assert.equal(parseFailed.runId, 'run-1')
  assert.equal(parseFailed.attempt, 1)
  assert.equal(parseFailed.shape.startsWithBrace, false)
  assert.ok(parseFailed.shape.length > 0)
  assert.ok(events.some((event) => event.event === 'repair-scheduled'))
  assert.ok(events.some((event) => event.event === 'completed' && event.calls === 2))
  assert.equal(JSON.stringify(events).includes('not json at all'), false, 'reply text is never logged')
})

test('R3 records dispatch while the first pull is pending, after authorization and reservation', async () => {
  const events = []
  const order = []
  const pulled = Promise.withResolvers()
  const release = Promise.withResolvers()
  let pulls = 0
  const { llm, fake } = makeSeam({ log: (row) => {
    events.push(row)
    order.push(row.event)
  } })
  const prepare = fake.prepareCall
  fake.prepareCall = async (...args) => {
    const handle = await prepare(...args)
    return { ...handle, stream() {
      order.push('open')
      return {
        [Symbol.asyncIterator]() { return this },
        next() {
          pulls += 1
          if (pulls > 1) return Promise.resolve({ done: true })
          order.push('pull')
          pulled.resolve()
          return release.promise
        },
      }
    } }
  }
  const running = llm.generateJson({
    system: 's', user: 'u', runId: 'pending', phase: 'quick', deadlineMs: deadline, attempts: 1,
    assertCurrent: async () => {
      order.push('authorize')
      return () => order.push('verify')
    },
    onDispatch: () => order.push('reserve'),
  })
  try {
    await pulled.promise
    assert.deepEqual(order, ['attempt-start', 'authorize', 'verify', 'reserve', 'open', 'pull', 'dispatch'])
    assert.equal(pulls, 1)
    assert.equal(events[1].callId, events[0].callId)
    assert.equal(events[1].dispatched, true)
  } finally {
    release.resolve({ value: { type: 'finish', reason: { kind: 'max-tokens' } } })
    await assert.rejects(running, { reason: 'truncated', calls: 1 })
  }
})

test('Arendt II ignores inherited reasoning effort with and without a diagnostic run ID', async () => {
  const runs = []
  for (const runId of [undefined, 'bound-without-effort']) {
    const events = []
    const { llm, fake, state } = makeSeam({ log: (entry) => events.push(entry) })
    const prepare = fake.prepareCall
    const original = Object.getOwnPropertyDescriptor(Object.prototype, 'reasoningEffort')
    let effortReads = 0
    fake.prepareCall = async (...args) => {
      const prepared = await prepare(...args)
      assert.equal(Object.hasOwn(prepared.config, 'reasoningEffort'), false)
      Object.defineProperty(Object.prototype, 'reasoningEffort', {
        configurable: true,
        get() {
          effortReads += 1
          throw new Error('inherited reasoning effort was read')
        },
      })
      return prepared
    }
    let outcome
    try {
      const [settled] = await Promise.allSettled([llm.generateJson({
        system: 's', user: 'u', runId, deadlineMs: deadline, attempts: 1,
        model: { provider: 'prov', model: 'org/model', reasoningEffort: undefined, explicit: true },
      })])
      outcome = settled
    } finally {
      if (original) Object.defineProperty(Object.prototype, 'reasoningEffort', original)
      else delete Object.prototype.reasoningEffort
    }
    runs.push({ outcome, effortReads, prepares: state.prepares, streams: state.streams, events })
  }

  for (const { outcome, effortReads, prepares, streams } of runs) {
    assert.equal(effortReads, 0)
    assert.equal(outcome.status, 'fulfilled')
    assert.equal(prepares.length, 1)
    assert.equal(streams.length, 1)
    assert.equal(Object.hasOwn(streams[0].options, 'reasoningEffort'), false)
  }
  assert.deepEqual(runs[1].outcome.value, runs[0].outcome.value)
  assert.deepEqual(runs[1].prepares, runs[0].prepares)
  const streamInputs = ({ streams: [{ config, options }] }) => {
    const { signal, messages, ...controls } = options
    return { config, controls, aborted: signal.aborted, messages: messages.map(({ role, content, source }) => ({ role, content, source })) }
  }
  assert.deepEqual(streamInputs(runs[1]), streamInputs(runs[0]))
  for (const event of ['dispatch', 'stream-settled']) {
    const row = runs[1].events.find((entry) => entry.event === event)
    assert.equal(row.provider, 'prov')
    assert.equal(row.model, 'org/model')
    assert.equal(row.boundMaxTokens, runs[1].streams[0].config.maxTokens)
    assert.equal(Object.hasOwn(row, 'reasoningEffort'), false)
  }
})

test('Arendt II logs own effort from the bound model options', async () => {
  const events = []
  const { llm, state } = makeSeam({ log: (entry) => events.push(entry) })
  await llm.generateJson({
    system: 's', user: 'u', runId: 'own-bound-effort', deadlineMs: deadline, attempts: 1,
    model: { provider: 'prov', model: 'org/model', reasoningEffort: 'extended_v2', explicit: true },
  })
  const { options } = state.streams[0]
  assert.equal(Object.hasOwn(options, 'reasoningEffort'), true)
  for (const event of ['dispatch', 'stream-settled']) {
    const row = events.find((entry) => entry.event === event)
    assert.equal(row.provider, options.provider)
    assert.equal(row.model, options.model)
    assert.equal(row.reasoningEffort, 'extended_v2')
    assert.equal(row.reasoningEffort, options.reasoningEffort)
    assert.equal(row.boundMaxTokens, options.maxTokens)
  }
})

for (const streamCase of ['throwing getter', 'non-callable value', 'normal method', 'synchronous method throw']) {
  test('Arendt II classifies dispatch for a ' + streamCase, async () => {
    const events = []
    const order = []
    const receivers = []
    const propertyReads = []
    const opensNormally = streamCase === 'normal method'
    const dispatched = opensNormally || streamCase === 'synchronous method throw'
    const { llm, fake, state } = makeSeam({ log: (entry) => {
      events.push(entry)
      order.push(entry.event)
    } })
    const prepare = fake.prepareCall
    let prepared
    fake.prepareCall = async (...args) => {
      const handle = await prepare(...args)
      const stream = new Proxy(function (options) {
        order.push('invoke')
        receivers.push(this)
        if (!opensNormally) throw Object.assign(new Error('stream body failed'), { code: 'ECONNRESET' })
        return Reflect.apply(handle.stream, this, [options])
      }, {
        get(target, key) {
          propertyReads.push(key)
          return Reflect.get(target, key)
        },
        getOwnPropertyDescriptor(target, key) {
          propertyReads.push(key)
          return Reflect.getOwnPropertyDescriptor(target, key)
        },
      })
      prepared = {
        config: handle.config,
        get stream() {
          order.push('lookup')
          if (streamCase === 'throwing getter') throw Object.assign(new Error('stream lookup failed'), { code: 'AUTH', status: 401 })
          return dispatched ? stream : { apply: stream, call: stream }
        },
      }
      return prepared
    }

    const running = llm.generateJson({
      system: 's', user: 'u', runId: 'stream-entry', deadlineMs: deadline, attempts: 1,
      onDispatch: () => order.push('reserve'),
    })
    if (opensNormally) {
      const result = await running
      assert.deepEqual(result.value, {})
      assert.equal(result.calls, 1)
    } else {
      await assert.rejects(running, {
        code: 'organize-llm-failed', reason: streamCase === 'throwing getter' ? 'auth' : 'error', calls: 1,
      })
    }

    assert.equal(state.prepares.length, 1)
    assert.equal(state.streams.length, opensNormally ? 1 : 0)
    assert.equal(receivers.length, dispatched ? 1 : 0)
    if (dispatched) assert.equal(receivers[0], prepared)
    assert.deepEqual(propertyReads, [])
    assert.deepEqual(order, [
      'attempt-start', 'reserve', 'lookup',
      ...(dispatched ? ['invoke', 'dispatch'] : []),
      ...(opensNormally ? [] : ['attempt-source']),
      'stream-settled', ...(opensNormally ? ['reply', 'completed'] : ['attempt-error', 'failed']),
    ])
    assert.equal(events[0].dispatched, false)
    assert.ok(events[0].callId)
    for (const entry of events.slice(1)) {
      assert.equal(entry.callId, events[0].callId)
      assert.equal(entry.dispatched, dispatched)
    }
    if (!opensNormally) {
      const source = events.find(({ event }) => event === 'attempt-source')
      assert.equal(source.source, 'stream-open')
      assert.deepEqual(source.exception, streamCase === 'throwing getter'
        ? [{ name: 'Error', code: 'AUTH', status: 401 }]
        : streamCase === 'non-callable value' ? [{ name: 'TypeError' }] : [{ name: 'Error', code: 'ECONNRESET' }])
    }
  })
}

test('review regression: separates normalized finish, transport open, iteration and missing finish', async () => {
  let nameReads = 0
  const cause = { code: 'EPIPE', status: 503, get name() {
    nameReads += 1
    throw new Error('GETTERSECRET')
  } }
  const failure = { name: 'SHORTSECRET', code: 'UNAUTHORIZED', status: 401, cause, message: 'BODYSECRET' }
  cause.cause = failure
  const sourceCases = [
    { script: () => { throw Object.assign(new Error('OPENSECRET'), { code: 'ECONNRESET' }) },
      source: 'stream-open', reason: 'error', exception: [{ name: 'Error', code: 'ECONNRESET' }] },
    { script: () => [Object.assign(new Error('ITERSECRET'), { code: 'EPIPE' })],
      source: 'stream-iterate', reason: 'error', exception: [{ name: 'Error', code: 'EPIPE' }] },
    { script: () => finishChunks({ kind: 'error', failure }), source: 'stream-finish', finish: 'error', reason: 'auth',
      exception: [{ code: 'UNAUTHORIZED', status: 401 }, { code: 'EPIPE', status: 503 }] },
    ...['TRANSPORT', 'EMPTY_RESPONSE', 'RATE_LIMIT', 'SERVER', 'PI_AI_ERROR'].map((code) => ({
      script: () => errorChunks(code), source: 'stream-finish', finish: 'error', reason: 'error', exception: [{ code }],
    })),
    { script: () => [{ type: 'text-delta', text: 'REPLYSECRET' }], source: 'stream-finish', finish: 'missing', reason: 'empty' },
    { script: () => finishChunks({ kind: 'unknown' }), source: 'stream-finish', finish: 'unknown', reason: 'empty' },
    { script: () => finishChunks({ kind: 'aborted' }), source: 'stream-finish', finish: 'aborted', reason: 'aborted' },
    { script: () => finishChunks({ kind: 'tool-calls' }), source: 'stream-finish', finish: 'tool-calls', reason: 'format' },
  ]
  for (const { script, source, finish, reason, exception } of sourceCases) {
    const events = []
    const { llm, state } = makeSeam({ script, log: (entry) => events.push(projectOrganizeEvent(entry)) })
    await assert.rejects(llm.generateJson({
      system: 's', user: 'PROMPTSECRET', model: { provider: 'prov', model: 'org/model', reasoningEffort: 'extended_v2' },
      phase: 'quick', runId: 'sources', attempts: 1,
    }), { reason, calls: 1 })
    assert.equal(state.streams.length, 1)
    const rows = events.filter(Boolean)
    const received = rows.find((entry) => entry.source === source)
    const outcome = rows.find(({ event }) => event === 'attempt-error')
    assert.ok(received, source)
    assert.equal(outcome.callId, received.callId)
    assert.equal(received.finish, finish)
    assert.deepEqual(received.exception, exception)
    const dispatch = rows.find(({ event }) => event === 'dispatch')
    assert.equal(dispatch.model, 'org/model')
    assert.equal(dispatch.reasoningEffort, 'low') // legacy effort is resolved at the bound handle
    assert.doesNotMatch(JSON.stringify(rows), /SECRET/)
  }
  assert.equal(nameReads, 0)
})

test('diagnostic projection skips proxies, accessor fields and unsafe prototype hops', () => {
  const reads = []
  const traps = {
    get(target, key) { reads.push('proxy get'); return Reflect.get(target, key) },
    getOwnPropertyDescriptor(target, key) {
      reads.push('proxy descriptor')
      return Reflect.getOwnPropertyDescriptor(target, key)
    },
    getPrototypeOf(target) { reads.push('proxy prototype'); return Reflect.getPrototypeOf(target) },
  }
  const proxy = new Proxy({ event: 'dispatch', name: 'TypeError', code: 'EPIPE' }, traps)
  const revoked = Proxy.revocable([], traps)
  revoked.revoke()
  const exception = (value) => projectOrganizeEvent({ event: 'stream-settled', exception: value }).exception
  const projected = [{ code: 'ETIMEDOUT' }]
  Object.defineProperty(projected, 1, { get() { reads.push('array index'); return { code: 'EPIPE' } } })
  const proto = Object.create(Object.create(proxy))
  const withRevokedProto = Object.create(Object.create(revoked.proxy))
  const shadowedName = Object.create({
    get name() { reads.push('prototype name'); return 'TypeError' },
  })
  const accessorEntry = {
    event: 'dispatch',
    get modelConfig() { reads.push('modelConfig'); return { model: 'fake' } },
    get usage() { reads.push('usage'); return { totalTokens: 1 } },
  }
  const result = [
    projectOrganizeEvent(proxy), projectOrganizeEvent(revoked.proxy), projectOrganizeEvent(accessorEntry),
    exception(proxy), exception(revoked.proxy), exception({ code: 'ECONNRESET', cause: proxy }), exception(projected),
    exception(proto), exception(withRevokedProto), exception(shadowedName), exception(new (class extends TypeError {})()),
  ]
  assert.deepEqual(reads, [])
  assert.deepEqual(result, [
    null, null, { event: 'dispatch' },
    undefined, undefined, [{ code: 'ECONNRESET' }], [{ code: 'ETIMEDOUT' }],
    [{}], [{}], [{}], [{ name: 'TypeError' }],
  ])
})

test('diagnostics preserve SDK aborted failure metadata even after caller cancellation', async () => {
  for (const cancel of [false, true]) {
    const caller = new AbortController()
    let causeReads = 0
    const failure = {
      code: 'ABORTED', status: 499,
      get cause() { causeReads += 1; throw new Error('CAUSESECRET') },
    }
    const events = []
    const { llm, state } = makeSeam({
      script: () => {
        if (cancel) caller.abort(failure)
        return finishChunks({ kind: 'aborted', failure })
      },
      log: (entry) => events.push(entry),
    })
    await assert.rejects(llm.generateJson({
      system: 's', user: 'u', phase: 'quick', runId: 'abort', signal: caller.signal,
    }), { reason: 'aborted', calls: 1 })
    assert.equal(state.streams.length, 1)
    assert.equal(causeReads, 0)
    const settled = events.find(({ event }) => event === 'stream-settled')
    assert.equal(settled.finish, 'aborted')
    assert.deepEqual(settled.exception, [{ code: 'ABORTED', status: 499 }])
    assert.equal(events.some(({ source }) => source === 'abort-signal'), cancel)
    assert.doesNotMatch(JSON.stringify(events), /CAUSESECRET/)
  }
})

for (const failingRead of [1, 2]) {
  test('prepareCall getter failure preserves the original lookup or prepare boundary (' + failingRead + ')', async () => {
    const failure = Object.assign(new TypeError('PRIVATELOOKUP'), { code: 'AUTH' })
    const events = []
    const { llm, fake, state } = makeSeam({ log: (entry) => events.push(entry) })
    const prepare = fake.prepareCall
    let reads = 0
    Object.defineProperty(fake, 'prepareCall', {
      get() {
        if (++reads === failingRead) throw failure
        return prepare
      },
    })
    await assert.rejects(llm.generateJson({
      system: 's', user: 'u', phase: 'quick', runId: 'failing-prepare-getter',
      model: { provider: 'prov', model: 'model', explicit: true },
    }), (error) => failingRead === 1 ? error === failure : error.code === 'organize-llm-failed' && error.reason === 'auth')
    assert.equal(reads, failingRead)
    assert.equal(state.prepares.length, 0)
    assert.equal(state.streams.length, 0)
    assert.deepEqual(events.map(({ event }) => event), [
      'attempt-start', 'attempt-source', 'attempt-error', ...(failingRead === 2 ? ['failed'] : []),
    ])
    const [start, boundary, outcome] = events
    assert.equal(boundary.source, failingRead === 1 ? 'llm-service' : 'prepare')
    assert.equal(boundary.callId, start.callId)
    assert.equal(outcome.callId, start.callId)
    assert.equal(boundary.dispatched, false)
    assert.deepEqual(boundary.exception, [{ name: 'TypeError', code: 'AUTH' }])
    assert.doesNotMatch(JSON.stringify(events), /PRIVATELOOKUP/)
  })
}

const watchAbortedReads = (signal, expected) => {
  let reads = 0
  for (const key of ['aborted', 'reason']) {
    Object.defineProperty(signal, key, { get() { reads += 1; throw new Error('SIGNALACCESSORSECRET') } })
  }
  // On Node v24 the native getter also reads an own symbol property.
  const slot = Object.getOwnPropertySymbols(signal).find((key) => key.description === 'kAborted')
  if (slot !== undefined && Object.getOwnPropertyDescriptor(signal, slot)?.configurable) {
    Object.defineProperty(signal, slot, { get() { reads += 1; return expected } })
  }
  return () => reads
}

for (const runId of [undefined, 'guard-cancel']) {
  test('review regression: opaque guard keeps its error and never probes native signal state (' + (runId ?? 'no run ID') + ')', async () => {
    const caller = new AbortController()
    const { signal } = caller
    const events = []
    let abortedReads
    let guardCalls = 0
    const failure = Object.assign(new Error('GUARDSECRET'), { code: 'ABORTED', status: 499 })
    const { llm, state } = makeSeam({ log: (entry) => events.push(entry) })
    await assert.rejects(llm.generateJson({
      system: 's', user: 'u', phase: 'quick', runId, signal,
      assertCurrent() {
        guardCalls += 1
        caller.abort(failure)
        try {
          signal.throwIfAborted()
        } catch (error) {
          abortedReads = watchAbortedReads(signal, true)
          throw error
        }
      },
    }), (error) => error === failure)
    assert.equal(guardCalls, 1)
    assert.equal(state.prepares.length, 1)
    assert.equal(state.streams.length, 0)
    assert.equal(abortedReads(), 0)
    const sources = events.filter(({ event }) => event === 'attempt-source')
    assert.deepEqual(sources.map(({ source, exception }) => [source, exception]),
      runId ? [['host-check', [{ name: 'Error', code: 'ABORTED', status: 499 }]]] : [])
    if (runId) assert.equal(sources[0].callId, events.find(({ event }) => event === 'attempt-error').callId)
  })
}

test('review regression: model preflight preserves prepare failures without probing its timeout signal', async (t) => {
  for (const runId of [undefined, 'planning']) {
    const timeout = new AbortController()
    t.mock.method(AbortSignal, 'timeout', () => timeout.signal)
    const events = []
    let abortedReads
    let nameReads = 0
    const { llm, fake, state } = makeSeam({ log: (entry) => events.push(entry) })
    const failure = {
      code: 'AUTH', status: 401,
      get name() {
        nameReads += 1
        abortedReads = watchAbortedReads(timeout.signal, false)
        return 'Error'
      },
    }
    fake.onPrepare = () => { throw failure }
    await assert.rejects(llm.preflight({ provider: 'prov', model: 'model' }, undefined, runId), { reason: 'auth' })
    assert.equal(nameReads, 1)
    assert.equal(abortedReads(), 0)
    assert.equal(state.prepares.length, 1)
    assert.equal(state.streams.length, 0)
    assert.deepEqual(events.map(({ source, exception }) => [source, exception]),
      runId ? [['preflight-prepare', [{ code: 'AUTH', status: 401 }]]] : [])
    t.mock.restoreAll()
  }
})

test('review regression: model preflight distinguishes the existing caller and deadline stops', async (t) => {
  for (const abortCaller of [false, true]) {
    const timeout = new AbortController()
    const caller = new AbortController()
    t.mock.method(AbortSignal, 'timeout', () => timeout.signal)
    const events = []
    const { llm, fake, state } = makeSeam({ log: (entry) => events.push(entry) })
    const failure = Object.assign(new Error('CALLERSECRET'), { code: 'ABORTED' })
    fake.onPrepare = () => {
      if (abortCaller) caller.abort(failure)
      else timeout.abort(new DOMException('TIMEOUTSECRET', 'TimeoutError'))
    }
    await assert.rejects(llm.preflight({ provider: 'prov', model: 'model' }, caller.signal, 'planning'),
      abortCaller ? (error) => error === failure : { reason: 'timeout' })
    assert.equal(state.prepares.length, 1)
    assert.equal(state.streams.length, 0)
    assert.deepEqual(events.map(({ source }) => source),
      ['preflight-host-check', abortCaller ? 'abort-signal' : 'deadline'])
    t.mock.restoreAll()
  }
})

for (const representation of ['accessor', 'proxy']) {
  for (const kind of ['max-tokens', 'error']) {
    test('review regression: settles the business ' + kind + ' finish through ' + representation + ' exactly once', async () => {
      for (const runId of [undefined, 'finish-fields']) {
        const reads = []
        const failure = { code: 'AUTH', status: 401 }
        const events = []
        const finish = representation === 'accessor' ? {
          get kind() { reads.push('kind'); return kind },
          get failure() { reads.push('failure'); return failure },
        } : new Proxy({ kind, failure }, {
          get(target, key) { reads.push(key); return Reflect.get(target, key) },
          getOwnPropertyDescriptor() { reads.push('descriptor'); throw new Error('PROXYSECRET') },
          getPrototypeOf() { reads.push('prototype'); throw new Error('PROXYSECRET') },
        })
        const { llm, state } = makeSeam({
          script: () => finishChunks(finish, 'response'),
          log: (entry) => events.push(entry),
        })
        await assert.rejects(llm.generateJson({
          system: 's', user: 'u', phase: 'quick', runId, attempts: 1,
        }), kind === 'error' ? { reason: 'auth', calls: 1 } : { reason: 'truncated', finish: 'max-tokens', calls: 1 })
        assert.equal(state.prepares.length, 1)
        assert.equal(state.streams.length, 1)
        assert.deepEqual(reads, [
          ...(representation === 'proxy' ? ['usage'] : []), 'kind', ...(kind === 'error' ? ['failure'] : []),
        ])
        if (runId) {
          const settled = events.find(({ event }) => event === 'stream-settled')
          assert.equal(settled.finish, kind)
          assert.deepEqual(settled.exception, kind === 'error' ? [failure] : undefined)
          assert.ok(settled.callId)
          assert.equal(settled.callId, events.find(({ event }) => event === 'dispatch').callId)
          assert.equal(settled.callId, events.find(({ event }) => event === 'attempt-error').callId)
        }
      }
    })
  }
}

test('review regression: an observed undefined finish kind stays unknown after its getter replaces it', async () => {
  const events = []
  let kindReads = 0
  const finish = {
    get kind() {
      kindReads += 1
      Object.defineProperty(this, 'kind', { value: 'stop' })
      return undefined
    },
  }
  const { llm } = makeSeam({ script: () => finishChunks(finish), log: (entry) => events.push(entry) })
  await assert.rejects(llm.generateJson({
    system: 's', user: 'u', phase: 'quick', runId: 'undefined-kind', attempts: 1,
  }), { reason: 'empty', calls: 1 })
  assert.equal(kindReads, 1)
  assert.equal(events.find(({ event }) => event === 'stream-settled').finish, 'unknown')
})

test('review regression: settlement skips accessors for unread SDK finish fields', async () => {
  for (const cancel of [false, true]) {
    const caller = new AbortController()
    const events = []
    let finishReads = 0
    const finish = { kind: 'aborted', get failure() { finishReads += 1; throw new Error('FINISHSECRET') } }
    if (cancel) Object.defineProperty(finish, 'kind', { get() { finishReads += 1; throw new Error('KINDSECRET') } })
    const { llm } = makeSeam({
      script: () => {
        if (cancel) caller.abort()
        return finishChunks(finish)
      },
      log: (entry) => events.push(entry),
    })
    await assert.rejects(llm.generateJson({
      system: 's', user: 'u', phase: 'quick', runId: 'unread-finish', signal: caller.signal, attempts: 1,
    }), { reason: 'aborted', calls: 1 })
    assert.equal(finishReads, 0)
    const settled = events.find(({ event }) => event === 'stream-settled')
    assert.equal(settled.finish, cancel ? 'unknown' : 'aborted')
    assert.equal(settled.exception, undefined)
    assert.equal(events.some(({ source }) => source === 'abort-signal'), cancel)
  }
})

test('R3 bounds exception depth and rejects unsafe names, codes, model identifiers and statuses', () => {
  const leaf = { name: 'SyntaxError', code: 'ETIMEDOUT', status: 599, cause: { name: 'RangeError' } }
  const entry = {
    event: 'attempt-source', source: 'prepare', provider: 'https://PROVIDERSECRET',
    model: 'org/model?secret=MODELSECRET', reasoningEffort: 'a/SECRET',
    exception: { name: 'NAMESECRET', code: 'CODESECRET', status: '401',
      cause: { name: 'TypeError', status: 600, cause: { code: 'EPIPE', status: 100, cause: leaf } } },
  }
  assert.deepEqual(projectOrganizeEvent(entry), {
    event: 'attempt-source', source: 'prepare',
    exception: [{}, { name: 'TypeError' }, { code: 'EPIPE', status: 100 }, { name: 'SyntaxError', code: 'ETIMEDOUT', status: 599 }],
  })
  assert.deepEqual(projectOrganizeEvent({
    event: 'dispatch', model: 'org/sk-CREDENTIALSECRET', provider: 'api_key_PROVIDERSECRET', reasoningEffort: 'extended_v2',
  }), { event: 'dispatch', reasoningEffort: 'extended_v2' })
})

test('R3 links the exhaustion log to the earlier retry error that still determines the result', async () => {
  const events = []
  const { llm, state } = makeSeam({
    script: ({ index }) => index === 0 ? [new Error('retryable')] : textChunks('malformed JSON'),
    log: (row) => events.push(row),
  })
  await assert.rejects(llm.generateJson({ runId: 'exhausted', phase: 'quick', system: 's', user: 'u' }),
    { reason: 'error', calls: 2 })
  assert.equal(state.streams.length, 2)
  const failure = events.find(({ event }) => event === 'attempt-error')
  const repair = events.find(({ event }) => event === 'repair-scheduled')
  assert.notEqual(repair.callId, failure.callId)
  assert.equal(events.find(({ event }) => event === 'failed').callId, failure.callId)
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
    { id: 's-3', title: 'C', cwd: '/w/b', summary: 'short' },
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
            { sessionId: 's-3', target: 'g-existing', confidence: 'high', reason: 'r' },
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
  const normalized = normalizeOrganizeOutput(result.raw, { doc, candidates: entries, sameParentOnly: true })
  assert.deepEqual(normalized.groups.map(({ name, sessionIds }) => [name, sessionIds]), [['同名组', ['s-1', 's-2']]])
  assert.deepEqual(normalized.assignments[2].target, { kind: 'existing', id: 'g-existing' })
  assert.equal(result.warnings.some((warning) => warning.code === 'merged-chunk'), true)
  assert.deepEqual(result.warnings.find(({ code }) => code === 'unknown-session'), { code: 'unknown-session', sessionId: 's-1' })
  assert.deepEqual(result.raw.assignments.map(({ sessionId }) => sessionId), ['s-1', 's-2', 's-3'])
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

test('raw cluster JSON generation without a planned count keeps the standalone budget rules', async () => {
  const { llm, state } = makeSeam()
  const user = buildClusterInput({ entries: [{ id: 's-1' }, { id: 's-2' }] })
  const result = await llm.generateJson({ user, maxTokens: 800, phase: 'cluster', deadlineMs: deadline })
  assert.equal(result.calls, 1)
  assert.equal(state.streams[0].options.maxTokens, 800)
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
