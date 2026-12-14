import test from 'node:test'
import assert from 'node:assert/strict'
import { getEventListeners } from 'node:events'
import { createApi } from '../../src/client/api.js'

const observerModule = () => import('../../src/client/organize-run-observer.js').catch((error) => {
  if (error.code !== 'ERR_MODULE_NOT_FOUND') throw error
  return {}
})

const defer = () => {
  let resolve
  const promise = new Promise((done) => { resolve = done })
  return { promise, resolve }
}
const settle = async () => {
  for (let index = 0; index < 16; index += 1) await Promise.resolve()
}
const target = { profileId: 'default', runId: 'org-run-1' }
const run = (seq, extra = {}) => ({
  ...target, hostEpoch: 'host-a', seq, state: 'running', stage: 'summary', updatedAt: seq,
  progress: { total: 47, processed: seq, succeeded: seq, skipped: 0, retrying: 0, counts: {} },
  usage: null, error: null, expiresAt: null, ...extra,
})
const protocol = 'background-v2'
const response = (value) => ({ ok: true, status: 200, protocol, run: value })
const notFound = { ok: false, status: 404, code: 'organize-run-not-found', admissionState: 'closed' }
const ready = (seq, extra = {}) => run(seq, { state: 'ready', stage: 'preview', draftRevision: 0, applyRevision: 0, ...extra })

const previewResult = (run, planId = run.planId ?? 'preview') => ({
  ...response(run), runId: run.runId, planId,
  snapshot: { profileId: run.profileId, docRevision: 5, capturedAt: 1, mode: 'quick', logic: { preset: '', custom: false } },
  estimate: { calls: 1, inputTokens: 10, outputTokens: 5, totalTokens: 15, timeMs: 2500 }, usage: null,
  draftRevision: run.draftRevision, applyRevision: run.applyRevision, editable: run.state === 'ready',
  edits: { groups: null, items: [] }, items: [], groups: [], warnings: [],
})
const applied = (seq, extra = {}) => ready(seq, { state: 'closed', attemptId: 'apply1', applyOutcome: 'success', ...extra })
const receiptFor = (run) => ({
  ok: true, status: 200, protocol, runId: run.runId, receipt: {
    profileId: run.profileId, runId: run.runId, planId: 'preview', attemptId: run.attemptId, draftRevision: run.draftRevision,
    baseRevision: 5, afterRevision: 6, baselineDigest: 'a'.repeat(64),
    applied: [{ sessionId: 's1', groupId: 'g1', title: 'Named session' }], skipped: [],
  },
})

const harness = async (overrides = {}) => {
  const { createOrganizeRunObserver } = await observerModule()
  assert.equal(typeof createOrganizeRunObserver, 'function', 'the read-only observer must exist')
  let now = 0
  let visible = true
  let online = true
  let signal = () => {}
  const tasks = new Map()
  const updates = []
  const status = []
  const results = []
  let inFlight = 0
  let max = 0
  const observer = createOrganizeRunObserver({
    api: {
      async organizeRunStatus(input, options) {
        status.push(input)
        max = Math.max(max, ++inFlight)
        try { return await (overrides.status?.(input, status.length, options) ?? response(run(status.length))) }
        finally { inFlight -= 1 }
      },
      async organizeRunResult(input, options) {
        results.push(input)
        return overrides.result?.(input, results.length, options) ?? previewResult(updates.at(-1).run)
      },
    },
    now: () => now,
    timers: {
      setTimeout(callback, delay) {
        const key = Symbol()
        tasks.set(key, { callback, at: now + delay })
        return key
      },
      clearTimeout(key) { tasks.delete(key) },
    },
    connectivity: overrides.browser ? undefined : {
      visible: () => visible,
      online: () => online,
      subscribe(listener) { signal = listener; return () => { signal = () => {} } },
    },
    storage: overrides.storage,
    onUpdate: (update) => updates.push(update),
  })
  return {
    observer, status, results, updates, max: () => max, last: () => updates.at(-1),
    environment(change) {
      if (change.visible !== undefined) visible = change.visible
      if (change.online !== undefined) online = change.online
      signal()
    },
    async tick(ms) {
      now += ms
      for (const [key, task] of tasks) {
        if (task.at > now) continue
        tasks.delete(key)
        task.callback()
      }
      await settle()
    },
  }
}

const useBrowserConnectivity = (t) => {
  const windowEvents = new EventTarget()
  const document = new EventTarget()
  const navigator = { onLine: true }
  let focused = true
  document.visibilityState = 'visible'
  document.hasFocus = () => focused
  for (const [key, value] of Object.entries({
    document, navigator,
    addEventListener: windowEvents.addEventListener.bind(windowEvents),
    removeEventListener: windowEvents.removeEventListener.bind(windowEvents),
  })) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key)
    Object.defineProperty(globalThis, key, { configurable: true, value })
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, key, previous)
      else delete globalThis[key]
    })
  }
  return {
    document, windowEvents,
    focus(state) {
      focused = state
      windowEvents.dispatchEvent(new Event(state ? 'focus' : 'blur'))
    },
    online(state) {
      navigator.onLine = state
      windowEvents.dispatchEvent(new Event(state ? 'online' : 'offline'))
    },
  }
}

test('the browser observer pauses while a visible window is blurred and cleans up its listeners', async (t) => {
  const browser = useBrowserConnectivity(t)
  const h = await harness({ browser: true })
  t.after(h.observer.dispose)
  h.observer.watch(target)
  await settle()
  assert.deepEqual(h.status, [target])
  const first = h.last()
  browser.focus(false)
  assert.equal(browser.document.visibilityState, 'visible')
  assert.equal(browser.document.hasFocus(), false)
  await h.tick(12000)
  assert.deepEqual(h.status, [target], 'the scheduled Status GET must not run after blur')
  assert.deepEqual(h.results, [])
  assert.equal(h.last().run, first.run, 'keep the last real progress')
  assert.equal(h.last().namedStatusProof, null)
  assert.equal(h.last().connection, 'connected')

  browser.focus(true)
  await settle()
  assert.deepEqual(h.status, [target, target], 'focus wakes a fresh Status GET immediately')
  assert.equal(h.last().namedStatusProof.serial, 2)
  assert.equal(h.last().run.progress.processed, 2)
  browser.focus(true)
  await settle()
  assert.equal(h.status.length, 2, 'a duplicate focus event does not poll again')

  const listeners = [
    ...['blur', 'focus', 'online', 'offline'].map((type) => [browser.windowEvents, type]),
    [browser.document, 'visibilitychange'],
  ]
  for (const [node, type] of listeners) assert.equal(getEventListeners(node, type).length, 1, type)
  h.observer.dispose()
  for (const [node, type] of listeners) assert.deepEqual(getEventListeners(node, type), [], type)
  browser.focus(false)
  browser.focus(true)
  await h.tick(12000)
  assert.deepEqual(h.status, [target, target])
})

test('blur fences an initiated named read across an offline and refocus race', async (t) => {
  const browser = useBrowserConnectivity(t)
  const stale = defer()
  const fresh = defer()
  let staleSignal
  const h = await harness({ browser: true, status: (_, count, { signal }) => {
    if (count === 2) {
      staleSignal = signal
      return stale.promise
    }
    return count === 1 ? response(run(1)) : fresh.promise
  } })
  t.after(h.observer.dispose)
  h.observer.watch(target)
  await settle()
  assert.equal(h.last().namedStatusProof.serial, 1)
  const floor = h.observer.refresh()
  assert.equal(floor, 1)
  assert.equal(h.status.length, 2)
  browser.focus(false)
  assert.equal(staleSignal.aborted, true)
  assert.equal(h.last().namedStatusProof, null)
  browser.online(false)
  browser.focus(true)
  await h.tick(12000)
  assert.equal(h.last().connection, 'reconnecting')
  assert.equal(h.status.length, 2, 'focus alone does not wake an offline observer')
  browser.focus(false)
  browser.online(true)
  await h.tick(12000)
  assert.equal(h.status.length, 2, 'online alone does not wake a blurred observer')
  browser.focus(true)
  await settle()
  assert.equal(h.status.length, 2, 'the fresh read must wait for the old physical lane')
  stale.resolve(notFound)
  await settle()
  assert.deepEqual(h.status, [target, target, target])
  assert.equal(h.max(), 1)
  assert.equal(h.last().run.seq, 1)
  assert.equal(h.last().missing, null)
  assert.equal(h.last().namedStatusProof, null)
  fresh.resolve(response(run(3)))
  await settle()
  assert.equal(h.last().namedStatusProof.serial, floor + 2)
  assert.equal(h.last().run.seq, 3)
  assert.equal(h.updates.some(({ namedStatusProof }) => namedStatusProof?.serial === floor + 1), false)
})

test('a late pre-blur Result cannot publish or retry until fresh Status confirms the preview', async (t) => {
  const browser = useBrowserConnectivity(t)
  const stale = defer()
  const current = ready(5, { planId: 'preview' })
  let staleSignal
  const h = await harness({
    browser: true,
    status: (_, count) => response(count === 2 ? ready(4, { planId: current.planId }) : current),
    result: (_, count, { signal }) => {
      if (count !== 1) return previewResult(current)
      staleSignal = signal
      return stale.promise
    },
  })
  t.after(h.observer.dispose)
  h.observer.watch(target)
  await settle()
  assert.deepEqual(h.results, [target])
  browser.focus(false)
  assert.equal(staleSignal.aborted, true)
  await h.tick(12000)
  assert.deepEqual(h.status, [target])
  assert.deepEqual(h.results, [target])

  browser.focus(true)
  await settle()
  assert.deepEqual(h.status, [target, target])
  stale.resolve(previewResult(current))
  await settle()
  assert.deepEqual(h.results, [target], 'a regressed Status does not authorize a replacement Result')
  assert.equal(h.last().run, current)
  assert.equal(h.last().result, null)
  assert.equal(h.last().namedStatusProof, null)
  await h.tick(2000)
  assert.deepEqual(h.status, [target, target, target])
  assert.deepEqual(h.results, [target, target])
  const cached = h.last().result
  assert.equal(cached.run, current)

  browser.focus(false)
  browser.focus(true)
  await settle()
  assert.equal(h.status.length, 4)
  assert.equal(h.results.length, 2, 'unchanged fresh Status can reuse an accepted Result')
  assert.equal(h.last().result, cached)
})

test('blur revokes temporary named absence until another foreground read', async (t) => {
  const browser = useBrowserConnectivity(t)
  const unconsumed = { ...notFound, admissionState: 'unconsumed' }
  const h = await harness({ browser: true, status: () => unconsumed })
  t.after(h.observer.dispose)
  h.observer.watch(target)
  await settle()
  assert.equal(h.last().missing.admissionState, 'unconsumed')
  browser.focus(false)
  assert.equal(h.last().missing, null)
  await h.tick(12000)
  assert.deepEqual(h.status, [target])
  browser.focus(true)
  await settle()
  assert.deepEqual(h.status, [target, target])
  assert.equal(h.last().missing.admissionState, 'unconsumed')
})

test('recovers after reload without local pointer, including blocked storage', async () => {
  for (const storage of [null, { getItem() { throw Error('blocked') }, setItem() { throw Error('blocked') } }]) {
    const h = await harness({ storage, status: () => response(run(5)) })
    h.observer.discover({ profileId: 'default' })
    await settle()
    assert.deepEqual(h.status, [{ profileId: 'default' }])
    assert.equal(h.last().run.progress.processed, 5)
    await h.tick(2000)
    assert.deepEqual(h.status[1], target)
    h.observer.dispose()
  }
})

test('keeps last progress and uses 2s foreground, 10s backoff, and transition-only wakeups', async () => {
  const h = await harness({ status: (_, n) => n === 2 ? { ok: false, code: 'network' } : response(run(n)) })
  h.observer.watch(target)
  await settle()
  await h.tick(1999)
  assert.equal(h.status.length, 1)
  await h.tick(1)
  assert.equal(h.status.length, 2)
  assert.equal(h.last().connection, 'reconnecting')
  assert.equal(h.last().run.progress.processed, 1)
  await h.tick(9999)
  assert.equal(h.status.length, 2)
  await h.tick(1)
  assert.equal(h.last().run.progress.processed, 3)
  h.environment({ visible: false })
  await h.tick(20000)
  h.environment({ online: false })
  h.environment({ visible: true })
  await settle()
  assert.equal(h.status.length, 3)
  h.environment({ online: true })
  await settle()
  assert.equal(h.status.length, 4)
  h.environment({ online: true, visible: true })
  await settle()
  assert.equal(h.status.length, 4)
  h.observer.dispose()
})

test('owns only one in-flight status request and rejects stale seq after profile change', async () => {
  const old = defer()
  const h = await harness({ status: (input, n) => n === 1 ? old.promise : response(run(n === 2 ? 7 : 6, {
    ...input, hostEpoch: 'host-b',
  })) })
  h.observer.watch(target)
  h.observer.watch({ profileId: 'work', runId: 'org-run-2' })
  h.environment({ visible: false })
  h.environment({ visible: true })
  await h.tick(20000)
  assert.equal(h.status.length, 1)
  old.resolve(response(run(99)))
  await settle()
  assert.equal(h.max(), 1)
  assert.equal(h.last().run.profileId, 'work')
  assert.equal(h.last().run.seq, 7)
  await h.tick(2000)
  assert.equal(h.last().run.seq, 7)
  assert.equal(h.updates.some((update) => update.run?.seq === 99), false)
  h.observer.dispose()
})

test('a new host epoch resets sequence but cannot install a stale awaiting result', async () => {
  const old = defer()
  const h = await harness({
    status: (_, n) => response(n === 1 ? ready(42) : run(0, { hostEpoch: 'host-b', state: 'interrupted', stage: 'accepted' })),
    result: () => old.promise,
  })
  h.observer.watch(target)
  await settle()
  assert.equal(h.results.length, 1)
  await h.tick(2000)
  assert.equal(h.last().run.state, 'interrupted')
  old.resolve(previewResult(ready(42), 'old-plan'))
  await settle()
  assert.equal(h.updates.some((update) => update.result?.planId === 'old-plan'), false)
  await h.tick(20000)
  assert.equal(h.status.length, 2)
  h.observer.dispose()
})

test('ready caches one full result and observes a later terminal error regardless of state', async () => {
  const error = { code: 'organize-run-io', stage: 'preview' }
  const h = await harness({ status: (_, n) => response(n < 4 ? ready(n) : run(4, { state: 'cancelled', error })) })
  h.observer.watch(target)
  await settle()
  assert.equal(h.last().result.planId, 'preview')
  await h.tick(2000)
  await h.tick(2000)
  assert.equal(h.results.length, 1)
  await h.tick(2000)
  assert.deepEqual(h.last().run.error, error)
  assert.equal(h.last().result, null)
  h.observer.dispose()
})

test('stop and named status reject the same incomplete snapshots and retain the preview until recovery', async () => {
  const pointerKey = 'dsh-session-grove.organize.run.v1'
  const map = new Map()
  const storage = { getItem: (key) => map.get(key), setItem: (key, value) => map.set(key, value), removeItem: (key) => map.delete(key) }
  const preview = ready(1, { usage: { calls: 1, inputTokens: null, outputTokens: 0, totalTokens: null, completeness: 'partial' } })
  const terminal = { ...preview, state: 'closed', seq: 2, updatedAt: 2 }
  let reply = response(preview)
  const h = await harness({ storage, status: () => reply })
  h.observer.watch(target)
  await settle()
  const result = h.last().result
  assert.equal(result.planId, 'preview')
  for (const replacement of [
    { stage: undefined }, { updatedAt: undefined }, { expiresAt: undefined }, { usage: undefined }, { error: undefined },
    { progress: { counts: {} } }, { progress: { ...terminal.progress, counts: { candidates: null } } },
    { usage: { calls: 1, completeness: 'partial' } }, { error: { code: 'organize-run-io' } },
    { hostEpoch: 'other-epoch', progress: null },
  ]) {
    reply = response({ ...terminal, ...replacement })
    const updates = h.updates.length
    assert.equal(h.observer.acceptStop(reply), false)
    assert.equal(h.updates.length, updates)
    await h.tick(h.last().connection === 'connected' ? 2000 : 10000)
    assert.equal(h.last().run, preview)
    assert.equal(h.last().result, result)
    assert.equal(h.last().checking, false)
    assert.equal(h.last().connection, 'reconnecting')
    assert.deepEqual(JSON.parse(map.get(pointerKey)), target)
  }

  reply = response(ready(2))
  await h.tick(10000)
  assert.equal(h.last().run, reply.run)
  assert.equal(h.last().result, result)
  assert.equal(h.last().connection, 'connected')
  assert.equal(h.results.length, 1)

  // A partial new-epoch read must neither replace the snapshot nor retire its epoch.
  assert.equal(h.observer.acceptStop(response({ ...terminal, seq: 3 })), true)
  assert.equal(h.last().run.state, 'closed')
  assert.equal(h.last().result, null)
  assert.equal(map.has(pointerKey), false)
  h.observer.dispose()
})

test('retry authority is named 404 only, discovery falls through a dead local pointer', async () => {
  const map = new Map()
  const storage = { getItem: (key) => map.get(key), setItem: (key, value) => map.set(key, value), removeItem: (key) => map.delete(key) }
  const first = await harness({ storage })
  first.observer.watch(target)
  await settle()
  assert.deepEqual([...map.values()].map(JSON.parse), [target])
  first.observer.dispose()
  const second = await harness({ storage, status: (_, n) => n === 1 ? notFound : response(null) })
  second.observer.discover({ profileId: 'default' })
  await settle()
  assert.deepEqual(second.status, [target, { profileId: 'default' }])
  assert.equal(second.updates.some((update) => update.missing?.admissionState === 'closed'), true)
  assert.equal(second.last().run, null)
  assert.equal(map.size, 0)
  second.observer.dispose()
})

test('review fix: hung status aborts, backs off and releases the one lane after settle', async () => {
  let signal
  const h = await harness({ status: (_, n, options) => {
    if (n > 1) return response(run(n))
    signal = options?.signal
    return new Promise((_, reject) => signal?.addEventListener('abort', () => reject(signal.reason), { once: true }))
  } })
  h.observer.watch(target)
  await settle()
  assert.ok(signal instanceof AbortSignal)
  await h.tick(9999)
  assert.equal(signal.aborted, false)
  await h.tick(1)
  assert.equal(signal.aborted, true)
  assert.equal(h.last().connection, 'reconnecting')
  await h.tick(9999)
  assert.equal(h.status.length, 1)
  await h.tick(1)
  assert.equal(h.last().run.seq, 2)
  assert.equal(h.max(), 1)
  h.observer.dispose()
})

test('review fix: switching targets aborts the stale request before using its lane', async () => {
  let stale
  const h = await harness({ status: (input, n, options) => {
    if (n > 1) return response(run(1, input))
    stale = options?.signal
    return new Promise((resolve) => stale?.addEventListener('abort', () => resolve(response(run(88))), { once: true }))
  } })
  h.observer.watch(target)
  await settle()
  h.observer.watch({ profileId: 'work', runId: 'other' })
  await settle()
  assert.equal(stale?.aborted, true)
  assert.equal(h.max(), 1)
  assert.equal(h.last().run.runId, 'other')
  assert.equal(h.updates.some(({ run: current }) => current?.seq === 88), false)
  h.observer.dispose()
})

test('review fix: a persisted terminal ID does not hide a different active run', async () => {
  for (const newer of [run(1, { runId: 'active' }), null]) {
    const map = new Map([['dsh-session-grove.organize.run.v1', JSON.stringify(target)]])
    const storage = { getItem: (key) => map.get(key), setItem: (key, value) => map.set(key, value), removeItem: (key) => map.delete(key) }
    const completed = run(20, { state: 'cancelled', error: { code: 'organize-run-io', stage: 'summary' } })
    const h = await harness({ storage, status: (input) => response(input.runId === target.runId ? completed : newer) })
    h.observer.discover({ profileId: 'default' })
    await settle()
    assert.deepEqual(h.status, [target, { profileId: 'default' }])
    assert.deepEqual(h.last().run, newer ?? completed)
    h.observer.dispose()
  }
})

test('a pointer that first found a live run keeps the previous fallback behavior on ordinary closure', async () => {
  let current = ready(1)
  const h = await harness({
    storage: { getItem: () => JSON.stringify(target) },
    status: () => response(current),
  })
  h.observer.discover({ profileId: target.profileId })
  await settle()
  assert.equal(h.last().run, current)
  current = ready(2, { state: 'closed' })
  await h.tick(2000)
  await h.tick(20000)
  assert.deepEqual(h.status, [target, target])
  assert.equal(h.last().run, current)
  assert.equal(h.last().result, null)
  h.observer.dispose()
})

test('only authoritative named absence of a previously live pointer falls through once', async () => {
  const discovery = { profileId: target.profileId }
  const active = ready(1)
  const next = ready(1, { runId: 'replacement', hostEpoch: 'host-b' })
  const pointerKey = 'dsh-session-grove.organize.run.v1'
  const values = new Map([[pointerKey, JSON.stringify(target)]])
  const storage = {
    getItem: (key) => values.get(key),
    setItem: (key, value) => values.set(key, value),
    removeItem: (key) => values.delete(key),
  }
  let named = response(active)
  const h = await harness({
    storage,
    status: ({ runId }) => runId === target.runId ? named : response(next),
  })
  h.observer.discover(discovery)
  await settle()
  assert.equal(h.last().result.editable, true)

  // A later window may already have saved B's pointer. A must not erase it.
  const replacement = { ...discovery, runId: next.runId }
  values.set(pointerKey, JSON.stringify(replacement))
  for (const admissionState of [undefined, 'accepting', 'unconsumed']) {
    named = { ...notFound, admissionState }
    await h.tick(2000)
    assert.equal(h.last().run, active)
    assert.deepEqual(h.last().missing, { runId: target.runId, admissionState: admissionState ?? null })
    assert.equal(h.last().result, null)
    assert.equal(h.status.every(({ runId }) => runId === target.runId), true)
    assert.deepEqual(JSON.parse(values.get(pointerKey)), replacement)
  }

  named = notFound
  await h.tick(2000)
  assert.deepEqual(h.status, [target, target, target, target, target, discovery])
  assert.ok(h.updates.some(({ missing, checking }) => checking && missing?.admissionState === 'closed'))
  assert.equal(h.last().run, next)
  assert.equal(h.last().result.editable, true)
  assert.deepEqual(h.results, [target, replacement])
  await h.tick(2000)
  assert.deepEqual(h.status.at(-1), replacement)
  assert.equal(h.max(), 1)
  h.observer.dispose()
})

test('T5 round 2: a hanging result aborts, backs off, and retrieves exactly one preview', async () => {
  let first
  const h = await harness({ status: () => response(ready(1)), result: (input, n, options) => {
    if (n > 1) return previewResult(ready(1, input), 'retrieved')
    first = options?.signal
    return new Promise((_, reject) => first?.addEventListener('abort', () => reject(first.reason), { once: true }))
  } })
  h.observer.watch(target)
  await settle()
  assert.ok(first instanceof AbortSignal)
  await h.tick(9999)
  assert.equal(first.aborted, false)
  await h.tick(1)
  assert.equal(first.aborted, true)
  assert.equal(h.last().connection, 'reconnecting')
  await h.tick(9999)
  assert.equal(h.results.length, 1)
  await h.tick(1)
  assert.equal(h.last().result.planId, 'retrieved')
  await h.tick(2000)
  assert.equal(h.results.length, 2)
  h.observer.dispose()
})

test('T5 round 2: switching result target aborts the old physical lane before delivering the new preview', async () => {
  let first
  let settleFirst
  const other = { profileId: 'work', runId: 'other' }
  const h = await harness({ status: (input) => response(ready(1, input)), result: (input, n, options) => {
    if (n > 1) return previewResult(ready(1, input), 'retrieved')
    first = options?.signal
    return new Promise((resolve) => { settleFirst = () => resolve(previewResult(ready(1, input), 'stale')) })
  } })
  h.observer.watch(target)
  await settle()
  h.observer.watch(other)
  await settle()
  assert.equal(first?.aborted, true)
  assert.equal(h.results.length, 1)
  settleFirst()
  await settle()
  assert.deepEqual(h.results, [target, other])
  assert.equal(h.last().result.planId, 'retrieved')
  assert.equal(h.updates.some(({ result }) => result?.planId === 'stale'), false)
  h.observer.dispose()
})

test('detach during result or status suppresses late writes and makes no further reads', async () => {
  const pending = defer()
  const h = await harness({ status: () => response(ready(1)), result: () => pending.promise })
  h.observer.watch(target)
  await settle()
  assert.equal(h.results.length, 1)
  h.observer.watch(null)
  const count = h.updates.length
  pending.resolve(previewResult(ready(1), 'late'))
  await h.tick(20000)
  assert.equal(h.updates.length, count)
  assert.equal(h.status.length, 1)
  h.observer.dispose()
})


test('only the current status version can accept a Result and version churn fences its flight', async () => {
  let current = ready(1)
  const stale = defer()
  let firstSignal
  const h = await harness({ status: () => response(current), result: (_, n, options) => {
    if (n > 1) return previewResult(current)
    firstSignal = options.signal
    return stale.promise
  } })
  h.observer.watch(target)
  await settle()
  current = ready(2, { draftRevision: 1 })
  await h.tick(2000)
  assert.equal(firstSignal.aborted, true)
  assert.equal(h.results.length, 1)
  assert.equal(h.last().result, null)
  stale.resolve(previewResult(ready(1)))
  await settle()
  assert.equal(h.results.length, 2)
  assert.equal(h.last().result.draftRevision, 1)
  assert.equal(h.updates.some(({ result }) => result?.draftRevision === 0), false)

  current = ready(3, { draftRevision: 1, applyRevision: 1, attemptId: 'first-attempt', applyOutcome: 'rejected' })
  await h.tick(2000)
  assert.equal(h.results.length, 3)
  assert.equal(h.last().result.applyRevision, 1)
  h.observer.dispose()
})

test('unknown preview can be re-read after an ambiguous response and can never be editable', async () => {
  const unknown = ready(2, { state: 'apply-unknown', attemptId: 'apply1', applyOutcome: 'unknown' })
  let reply = response(unknown)
  const h = await harness({
    status: () => reply,
    result: (_, n) => n === 1 ? { ...previewResult(unknown), editable: true } : previewResult(unknown),
  })
  h.observer.watch(target)
  await settle()
  assert.equal(h.results.length, 1)
  assert.equal(h.last().result, null)
  assert.equal(h.last().connection, 'reconnecting')
  reply = { ...response(unknown), protocol: 'background-v1' }
  h.observer.refresh()
  await settle()
  assert.equal(h.results.length, 1)
  assert.equal(h.last().run, unknown)
  reply = response(unknown)
  h.observer.refresh()
  await settle()
  assert.equal(h.results.length, 2)
  assert.equal(h.last().result.editable, false)
  h.observer.dispose()
})

test('malformed editable Result leaves status intact and a valid retry restores the preview', async () => {
  const current = ready(8)
  const result = previewResult(current)
  const h = await harness({
    status: () => response(current),
    result: (_, n) => n === 1 ? { ...result, items: [null] } : result,
  })
  h.observer.watch(target)
  await settle()
  assert.equal(h.last().run, current)
  assert.equal(h.last().result, null)
  assert.equal(h.last().connection, 'reconnecting')
  assert.ok(h.updates.every((update) => update.result === null))
  await h.tick(10000)
  assert.equal(h.last().run, current)
  assert.equal(h.last().result, result)
  assert.equal(h.last().connection, 'connected')
  h.observer.dispose()
})

test('a contradictory discovery reply backs off and continues to find a live run', async () => {
  const current = run(1)
  let body = { ok: true, protocol, run: null, receipt: receiptFor(applied(1)).receipt, admissionState: 'closed' }
  const api = createApi({ baseURI: 'http://example.test/', fetchImpl: async () => new Response(JSON.stringify(body), {
    headers: { 'content-type': 'application/json' },
  }) })
  const h = await harness({ status: (input, _, options) => api.organizeRunStatus(input, options) })
  const discovery = { profileId: target.profileId }
  h.observer.discover(discovery)
  await settle()
  assert.equal(h.last().run, null)
  assert.equal(h.last().checking, true)
  assert.equal(h.last().connection, 'reconnecting')
  await h.tick(9999)
  assert.deepEqual(h.status, [discovery])
  body = { ok: true, protocol, run: current }
  await h.tick(1)
  assert.deepEqual(h.status, [discovery, discovery])
  assert.deepEqual(h.last().run, current)
  assert.equal(h.last().connection, 'connected')
  h.observer.dispose()
})

test('a pointer preserves discovery after ready and delivers only the current epoch receipt before finding the next run', async () => {
  let current = ready(6)
  const staleResult = defer()
  const receipt = defer()
  const staleStatus = defer()
  const next = run(1, { runId: 'next' })
  const events = []
  const h = await harness({
    storage: { getItem: () => JSON.stringify(target) },
    status: (input, n) => {
      events.push(input.runId ? 'named' : 'discover')
      return n === 3 ? staleStatus.promise : response(input.runId === target.runId ? current : next)
    },
    result: (input, n, { signal }) => {
      assert.deepEqual(input, target)
      if (n === 1) {
        signal.addEventListener('abort', () => events.push('abort-preview'), { once: true })
        return staleResult.promise
      }
      return receipt.promise
    },
  })
  h.observer.discover({ profileId: target.profileId })
  await settle()
  assert.equal(h.last().run, current)
  const old = current
  current = applied(1, { hostEpoch: 'host-b' })
  await h.tick(2000)
  assert.deepEqual(h.status, [target, target])
  assert.deepEqual(h.results, [target])
  assert.deepEqual(events, ['named', 'named', 'abort-preview'])
  assert.equal(h.last().run, current)
  staleResult.resolve(previewResult(old))
  await settle()
  assert.deepEqual(h.results, [target, target])
  assert.equal(h.last().result, null)
  assert.ok(h.updates.every(({ result }) => result === null))
  await h.tick(2000)
  receipt.resolve(receiptFor(current))
  await settle()
  const receiptUpdate = h.last()
  assert.equal(receiptUpdate.run, current)
  assert.deepEqual(receiptUpdate.result, receiptFor(current))
  assert.deepEqual(h.status, [target, target, target])
  staleStatus.resolve(response(old))
  await settle()
  assert.deepEqual(h.status, [target, target, target, { profileId: target.profileId }])
  assert.equal(h.max(), 1)
  assert.equal(h.last().run, next)
  assert.equal(h.last().result, null)
  assert.equal(h.updates.findIndex(({ run }) => run === next) > h.updates.indexOf(receiptUpdate), true)
  await h.tick(2000)
  assert.deepEqual(h.status.at(-1), { profileId: target.profileId, runId: next.runId })
  assert.equal(h.status.filter(({ runId }) => runId === undefined).length, 1)
  h.observer.dispose()
})

test('publishes a named success before discovery can install a different active run', async () => {
  const completed = applied(1, { settling: true })
  const newer = run(1, { runId: 'new-active' })
  const receipt = defer()
  const h = await harness({
    status: (input) => response(input.runId === target.runId ? completed : newer),
    result: () => receipt.promise,
  })
  h.observer.watch(target, { discoverOnTerminal: true })
  await settle()
  assert.deepEqual(h.status, [target])
  assert.deepEqual(h.results, [target])
  assert.equal(h.last().run, completed)
  receipt.resolve(receiptFor(completed))
  await settle()
  assert.deepEqual(h.status, [target, { profileId: 'default' }])
  const success = h.updates.find(({ result }) => result?.receipt)
  assert.equal(success.run, completed)
  assert.equal(success.result.receipt.applied[0].title, 'Named session')
  assert.equal(h.last().run, newer)
  assert.equal(h.last().result, null)
  h.observer.dispose()
})

test('defers one discovery when the default query still sees the receipted run settling', async () => {
  const discovery = { profileId: target.profileId }
  const newer = run(1, { runId: 'new-active' })
  const settling = applied(2, { settling: true })
  const settled = applied(3, { settling: false })
  for (const [next, lastNamedStatus] of [
    [newer, response(settled)], [settled, response(settled)], [null, response(settled)], [newer, notFound],
  ]) {
    let current = ready(1)
    let slot = current
    let namedStatus = response(current)
    const h = await harness({
      storage: { getItem: () => JSON.stringify(target) },
      status: ({ runId }) => runId === target.runId ? namedStatus : response(slot),
      result: () => current === settling ? receiptFor(current) : previewResult(current),
    })
    h.observer.discover(discovery)
    await settle()
    assert.equal(h.last().result.editable, true)
    current = slot = settling
    namedStatus = response(settling)
    await h.tick(2000)
    assert.deepEqual(h.status, [target, target, discovery])
    assert.equal(h.updates.filter(({ result }) => result?.receipt).length, 1)

    await h.tick(2000)
    assert.deepEqual(h.status, [target, target, discovery, target])
    namedStatus = lastNamedStatus
    slot = next
    await h.tick(2000)
    assert.deepEqual(h.status, [target, target, discovery, target, target, discovery])
    assert.equal(h.last().run, next ?? settled)
    if (lastNamedStatus !== notFound) assert.ok(h.updates.some(({ run }) => run === settled))
    assert.deepEqual(h.results, [target, target])
    assert.equal(h.max(), 1)

    await h.tick(2000)
    if (next === newer) assert.deepEqual(h.status.at(-1), { ...discovery, runId: newer.runId })
    else assert.equal(h.status.length, 6)
    assert.equal(h.status.filter(({ runId }) => runId === undefined).length, 2)
    assert.equal(h.updates.filter(({ result }) => result?.receipt).length, 1)
    h.observer.dispose()
  }
})

test('settlement across epochs fences a late Result, delivers A once and still discovers and delivers B', async () => {
  const discovery = { profileId: target.profileId }
  const settling = applied(2, { settling: true })
  const remounted = applied(1, { hostEpoch: 'host-b', settling: false })
  const next = ready(1, { runId: 'new-active', hostEpoch: 'host-b' })
  const nextSuccess = applied(2, { runId: next.runId, hostEpoch: next.hostEpoch })
  const stale = defer()
  let named = ready(1)
  let slot = named
  let resultSignal
  let receiptReads = 0
  let discoveries = 0
  const h = await harness({
    status: (input) => {
      if (!input.runId && ++discoveries === 2) return response(settling)
      return response(input.runId === target.runId ? named : slot)
    },
    result: ({ runId }, _, { signal }) => {
      const current = runId === target.runId ? named : slot
      if (current.state !== 'closed') return previewResult(current)
      if (current === settling && ++receiptReads === 2) {
        resultSignal = signal
        return stale.promise
      }
      return receiptFor(current)
    },
  })
  h.observer.watch(target, { discoverOnTerminal: true })
  await settle()
  named = slot = settling
  await h.tick(2000)
  assert.deepEqual(h.status, [target, target, discovery])
  const delivered = () => h.updates.flatMap(({ result }) => result?.receipt ? [result.receipt] : [])
  assert.deepEqual(delivered(), [receiptFor(settling).receipt])
  h.observer.refresh({ result: true })
  await settle()
  assert.ok(resultSignal)
  named = remounted
  slot = next
  await h.tick(2000)
  assert.equal(resultSignal.aborted, true)
  assert.equal(h.last().run, remounted)
  const wrongDigest = { ...receiptFor(settling), receipt: { ...receiptFor(settling).receipt, baselineDigest: 'b'.repeat(64) } }
  stale.resolve(wrongDigest)
  await settle()
  assert.deepEqual(delivered(), [receiptFor(settling).receipt])
  assert.equal(h.last().run, remounted)
  assert.equal(h.last().checking, true)
  await h.tick(2000)
  assert.equal(h.last().run, next)
  assert.equal(h.last().result.editable, true)
  slot = nextSuccess
  await h.tick(2000)
  assert.deepEqual(h.status, [target, target, discovery, target, target, discovery, discovery, { ...discovery, runId: next.runId }])
  assert.deepEqual(delivered(), [receiptFor(settling).receipt, receiptFor(nextSuccess).receipt])
  assert.equal(h.max(), 1)
  h.observer.dispose()
})

test('a remount during the first discovery of a settling success retains the follow-up discovery', async () => {
  const discovery = { profileId: target.profileId }
  const settling = applied(3, { settling: true })
  const settled = applied(1, { hostEpoch: 'host-b', settling: false })
  const next = run(1, { runId: 'new-active', hostEpoch: 'host-b' })
  const h = await harness({
    status: (_, n) => response(n === 1 ? settling : n === 2 ? settled : next),
    result: (_, n) => receiptFor(n === 1 ? settling : settled),
  })
  h.observer.watch(target, { discoverOnTerminal: true })
  await settle()
  assert.deepEqual(h.updates.flatMap(({ result }) => result?.receipt ? [result.receipt] : []), [receiptFor(settling).receipt])
  assert.deepEqual(h.status, [target, discovery, discovery])
  assert.equal(h.last().run, next)
  h.observer.dispose()
})

test('clearing Result during the first discovery of a settling receipt cannot strand the observer after remount', async () => {
  const discovery = { profileId: target.profileId }
  const settling = applied(3, { settling: true })
  const settled = applied(1, { hostEpoch: 'host-b', settling: false })
  const next = ready(1, { runId: 'new-active', hostEpoch: 'host-b' })
  const nextTarget = { ...discovery, runId: next.runId }
  const closed = ready(2, { ...nextTarget, hostEpoch: next.hostEpoch, state: 'closed' })
  for (const fromPointer of [false, true]) {
    for (const following of [next, settled, null]) {
      const firstDiscovery = defer()
      let named = settling
      let replacement = following
      let discoveries = 0
      const h = await harness({
        storage: fromPointer ? { getItem: () => JSON.stringify(target) } : null,
        status: ({ runId }) => {
          if (!runId && ++discoveries === 1) return firstDiscovery.promise
          return response(runId === target.runId ? named : replacement)
        },
        result: ({ runId }) => runId === target.runId ? receiptFor(named) : previewResult(next),
      })
      if (fromPointer) h.observer.discover(discovery)
      else h.observer.watch(target, { discoverOnTerminal: true })
      await settle()
      const deliveries = () => h.updates.flatMap(({ result }) => result?.receipt ? [result.receipt] : [])
      assert.deepEqual(h.status, [target, discovery])
      assert.deepEqual(deliveries(), [receiptFor(settling).receipt])
      h.observer.refresh({ result: true })
      assert.deepEqual(h.status, [target, discovery])
      assert.deepEqual(h.results, [target])

      named = settled
      firstDiscovery.resolve(response(named))
      await settle()
      assert.deepEqual(h.status, [target, discovery, discovery])
      assert.ok(h.updates.some(({ run }) => run === settled))
      assert.equal(h.last().run, following ?? settled)
      assert.deepEqual(deliveries(), [receiptFor(settling).receipt])
      if (following === next) {
        assert.equal(h.last().result.editable, true)
        assert.deepEqual(h.results, [target, nextTarget])
        replacement = closed
        await h.tick(2000)
        assert.deepEqual(h.status.at(-1), nextTarget)
        assert.equal(h.last().run, closed)
      }
      const count = h.status.length
      h.observer.refresh()
      await h.tick(20000)
      assert.equal(h.status.length, count)
      if (following !== next) {
        h.observer.refresh({ result: true })
        await settle()
        assert.deepEqual(h.status.slice(count), [target])
        await h.tick(20000)
        assert.equal(h.status.length, count + 1)
      }
      assert.equal(h.max(), 1)
      assert.deepEqual(deliveries(), [receiptFor(settling).receipt])
      h.observer.dispose()
    }
  }
})

test('a forced Result reread while discovery sees the same settling run does not replay its receipt', async () => {
  const discovery = { profileId: target.profileId }
  const firstDiscovery = defer()
  const settling = applied(1, { settling: true })
  const settled = applied(2, { settling: false })
  let current = settling
  const h = await harness({
    status: (_, n) => n === 2 ? firstDiscovery.promise : response(current),
    result: () => receiptFor(current),
  })
  h.observer.watch(target, { discoverOnTerminal: true })
  await settle()
  assert.deepEqual(h.status, [target, discovery])
  h.observer.refresh({ result: true })
  firstDiscovery.resolve(response(settling))
  await settle()
  assert.deepEqual(h.status, [target, discovery, target])
  assert.deepEqual(h.results, [target, target])
  assert.equal(h.last().run, settling)
  assert.equal(h.updates.filter(({ result }) => result?.receipt).length, 1)

  current = settled
  await h.tick(2000)
  await h.tick(20000)
  assert.deepEqual(h.status, [target, discovery, target, target, discovery])
  assert.equal(h.last().run, settled)
  assert.deepEqual(h.results, [target, target])
  assert.equal(h.updates.filter(({ result }) => result?.receipt).length, 1)
  h.observer.dispose()
})

test('detaching a cleared receipt discovery fences it from a replacement profile', async () => {
  const discovery = { profileId: target.profileId }
  const other = { profileId: 'work' }
  const pending = defer()
  const settling = applied(3, { settling: true })
  const settled = applied(1, { hostEpoch: 'host-b', settling: false })
  const h = await harness({
    status: (input) => input.profileId === other.profileId ? response(null)
      : input.runId ? response(settling) : pending.promise,
    result: () => receiptFor(settling),
  })
  h.observer.watch(target, { discoverOnTerminal: true })
  await settle()
  assert.deepEqual(h.status, [target, discovery])
  h.observer.refresh({ result: true })
  h.observer.discover(other)
  pending.resolve(response(settled))
  await settle()
  await h.tick(20000)
  assert.deepEqual(h.status, [target, discovery, other])
  assert.equal(h.last().profileId, other.profileId)
  assert.equal(h.last().run, null)
  assert.equal(h.updates.some(({ run }) => run === settled), false)
  assert.equal(h.updates.filter(({ result }) => result?.receipt).length, 1)
  assert.equal(h.max(), 1)
  h.observer.dispose()
})

test('detaching or changing profile starts a new receipt delivery session', async () => {
  let current = applied(1)
  const h = await harness({ status: () => response(current), result: () => receiptFor(current) })
  const open = async () => {
    h.observer.discover({ profileId: current.profileId })
    await settle()
    assert.deepEqual(h.last().result, receiptFor(current))
  }
  await open()
  h.observer.watch(null)
  current = applied(1, { hostEpoch: 'host-b' })
  await open()
  current = applied(1, { hostEpoch: 'host-c', profileId: 'work' })
  await open()
  current = applied(1, { hostEpoch: 'host-c' })
  await open()
  assert.equal(h.updates.filter(({ result }) => result?.receipt).length, 4)
  h.observer.dispose()
})

test('terminal success stays observable across a lost or wrong-attempt receipt', async () => {
  const completed = applied(6, { settling: true })
  const h = await harness({
    status: () => response(completed),
    result: (_, n) => n === 1 ? { ok: false, code: 'network' }
      : receiptFor(n === 2 ? { ...completed, attemptId: 'prior' } : completed),
  })
  h.observer.watch(target)
  await settle()
  assert.equal(h.last().result, null)
  await h.tick(10000)
  assert.equal(h.last().result, null)
  assert.equal(h.last().connection, 'reconnecting')
  await h.tick(10000)
  assert.equal(h.last().result.receipt.attemptId, completed.attemptId)
  await h.tick(10000)
  assert.equal(h.results.length, 3)
  h.observer.dispose()
})


test('an outstanding named status cannot consume the discovery scheduled by its receipt', async () => {
  const completed = applied(1, { settling: true })
  const newer = run(1, { runId: 'new-active' })
  const oldStatus = defer()
  const receipt = defer()
  const h = await harness({
    status: (input, n) => n === 2 ? oldStatus.promise : response(input.runId === target.runId ? completed : newer),
    result: () => receipt.promise,
  })
  h.observer.watch(target, { discoverOnTerminal: true })
  await settle()
  await h.tick(2000)
  assert.deepEqual(h.status, [target, target])
  receipt.resolve(receiptFor(completed))
  await settle()
  assert.equal(h.last().result.receipt.attemptId, completed.attemptId)
  oldStatus.resolve(response(completed))
  await settle()
  assert.deepEqual(h.status, [target, target, { profileId: target.profileId }])
  assert.equal(h.max(), 1)
  assert.equal(h.last().run, newer)
  h.observer.dispose()
})

test('a receipt survives settlement and manual result refresh bypasses the cache', async () => {
  let current = applied(1, { settling: true })
  const h = await harness({ status: () => response(current), result: () => receiptFor(current) })
  h.observer.watch(target)
  await settle()
  assert.equal(h.last().result.receipt.attemptId, current.attemptId)
  current = applied(2, { settling: false })
  await h.tick(2000)
  assert.equal(h.last().run.settling, false)
  assert.equal(h.results.length, 1)
  await h.tick(20000)
  assert.equal(h.status.length, 2)
  h.observer.refresh({ result: true })
  assert.equal(h.last().result, null)
  await settle()
  assert.equal(h.results.length, 2)
  assert.equal(h.last().result.receipt.attemptId, current.attemptId)
  h.observer.dispose()
})

test('a first discovery captured on settled A gets one more chance to find B', async (t) => {
  const discovery = { profileId: target.profileId }
  const settling = applied(1, { settling: true })
  const settled = applied(2, { settling: false })
  const next = ready(1, { runId: 'next' })
  const nextTarget = { ...discovery, runId: next.runId }
  for (const [label, initial, replacement] of [
    ['B is ready', settled, next], ['A settles before the first discovery reads', settling, next],
    ['only A', settled, settled], ['empty slot', settled, null],
  ]) {
    await t.test(label, async () => {
      const release = defer()
      let slot = settled
      let captured
      const h = await harness({
        status: async (input, n) => {
          if (input.runId === target.runId) return response(n === 1 ? initial : settled)
          if (n === 2) {
            captured = response(slot)
            await release.promise
            return captured
          }
          return response(slot)
        },
        result: (input) => input.runId === target.runId ? receiptFor(settled) : previewResult(next),
      })
      t.after(h.observer.dispose)
      h.observer.watch(target, { discoverOnTerminal: true })
      await settle()
      assert.deepEqual(captured, response(settled))
      assert.deepEqual(h.status, [target, discovery])
      const deliveries = () => h.updates.flatMap(({ result }) => result?.receipt ? [result.receipt] : [])
      assert.deepEqual(deliveries(), [receiptFor(settled).receipt])

      slot = replacement
      release.resolve()
      await settle()
      assert.deepEqual(h.status, [target, discovery, discovery])
      assert.equal(h.last().run, replacement ?? settled)
      assert.deepEqual(h.results, replacement === next ? [target, nextTarget] : [target])
      await h.tick(20000)
      assert.deepEqual(h.status.slice(3), replacement === next ? [nextTarget] : [])
      assert.deepEqual(deliveries(), [receiptFor(settled).receipt])
      if (replacement !== next) {
        h.observer.refresh()
        await settle()
        assert.equal(h.status.length, 3)
        h.observer.refresh({ result: true })
        await settle()
        await h.tick(20000)
        assert.deepEqual(h.status.slice(3), [target])
        assert.deepEqual(h.results, [target, target])
        assert.deepEqual(deliveries(), [receiptFor(settled).receipt, receiptFor(settled).receipt])
      }
      assert.equal(h.max(), 1)
    })
  }
})

test('an initial discovery of settling A retains a probe after named settlement', async (t) => {
  const discovery = { profileId: target.profileId }
  const settling = applied(2, { settling: true })
  const settled = applied(3, { settling: false })
  const next = ready(1, { runId: 'next' })
  const nextTarget = { ...discovery, runId: next.runId }
  for (const [label, replacement] of [['B is ready', next], ['only A', settled]]) {
    await t.test(label, async () => {
      const heldSettlement = defer()
      let slot = settling
      const h = await harness({
        status: (input) => input.runId === target.runId ? heldSettlement.promise : response(slot),
        result: (input) => input.runId === target.runId ? receiptFor(settling) : previewResult(next),
      })
      t.after(h.observer.dispose)
      h.observer.discover(discovery)
      await settle()
      assert.deepEqual(h.status, [discovery])
      assert.equal(h.last().run, settling)
      const deliveries = () => h.updates.flatMap(({ result }) => result?.receipt ? [result.receipt] : [])
      assert.deepEqual(deliveries(), [receiptFor(settling).receipt])
      await h.tick(2000)
      assert.deepEqual(h.status, [discovery, target])

      slot = replacement
      heldSettlement.resolve(response(settled))
      await settle()
      assert.deepEqual(h.status, [discovery, target, discovery])
      assert.equal(h.last().run, replacement)
      assert.deepEqual(h.results, replacement === next ? [target, nextTarget] : [target])
      await h.tick(20000)
      assert.deepEqual(h.status.slice(3), replacement === next ? [nextTarget] : [])
      assert.deepEqual(deliveries(), [receiptFor(settling).receipt])
      assert.equal(h.max(), 1)
    })
  }
})

test('delayed named ready cannot refresh or replace a newer advisory pointer', async (t) => {
  const discovery = { profileId: target.profileId }
  const pointerKey = 'dsh-session-grove.organize.run.v1'
  const next = { ...discovery, runId: 'next' }
  const early = ready(1)
  const later = ready(2)
  for (const replacement of [next, { ...next, profileId: 'work' }, { ...target, profileId: 'work' }]) {
    await t.test(`${replacement.profileId}/${replacement.runId}`, async () => {
      const heldReady = defer()
      let pointer = JSON.stringify(target)
      const writes = []
      const storage = {
        getItem: (key) => key === pointerKey ? pointer : null,
        setItem(key, value) {
          assert.equal(key, pointerKey)
          writes.push(JSON.parse(value))
          pointer = value
        },
      }
      const h = await harness({ storage, status: (_, n) => n === 1 ? heldReady.promise : response(later) })
      t.after(h.observer.dispose)
      h.observer.discover(discovery)
      assert.deepEqual(h.status, [target])
      storage.setItem(pointerKey, JSON.stringify(replacement))
      heldReady.resolve(response(early))
      await settle()
      assert.equal(h.last().result.editable, true)
      assert.equal(h.last().run, early)
      assert.deepEqual(JSON.parse(pointer), replacement)
      h.observer.refresh()
      await settle()
      assert.equal(h.last().run, later)
      assert.deepEqual(writes, [replacement])
      assert.deepEqual(h.status, [target, target])
    })
  }
})

test('default discovery and an explicit start can replace the advisory pointer', async (t) => {
  const pointerKey = 'dsh-session-grove.organize.run.v1'
  const other = { profileId: 'work', runId: 'another-run' }
  let pointer = JSON.stringify(other)
  const storage = {
    getItem: () => pointer,
    setItem(key, value) {
      assert.equal(key, pointerKey)
      pointer = value
    },
  }
  const h = await harness({ storage, status: () => response(ready(1)) })
  t.after(h.observer.dispose)
  h.observer.discover({ profileId: target.profileId })
  await settle()
  assert.deepEqual(JSON.parse(pointer), target)
  h.observer.watch(other, { paused: true })
  assert.deepEqual(JSON.parse(pointer), other)
  assert.deepEqual(h.status, [{ profileId: target.profileId }])
  h.observer.watch(target)
  assert.deepEqual(JSON.parse(pointer), target)
})

test('a failed storage read cannot authorize a named pointer write', async (t) => {
  const pending = defer()
  let readable = true
  const writes = []
  const storage = {
    getItem() {
      if (!readable) throw Error('temporarily unavailable')
      return JSON.stringify(target)
    },
    setItem: (_, value) => writes.push(value),
  }
  const h = await harness({ storage, status: () => pending.promise })
  t.after(h.observer.dispose)
  h.observer.discover({ profileId: target.profileId })
  assert.deepEqual(h.status, [target])
  readable = false
  pending.resolve(response(ready(1)))
  await settle()
  assert.equal(h.last().result.editable, true)
  assert.deepEqual(writes, [])
})

test('delayed default A cannot overwrite the pointer to a newer B', async (t) => {
  for (const initial of [null, JSON.stringify({ profileId: 'work', runId: 'prior' })]) {
    await t.test(initial === null ? 'empty starting pointer' : 'other profile starting pointer', async (t) => {
      const discovery = { profileId: target.profileId }
      const next = { ...discovery, runId: 'next' }
      const delayed = defer()
      let pointer = initial
      const writes = []
      const h = await harness({
        storage: {
          getItem: () => pointer,
          setItem(_, value) { pointer = value; writes.push(JSON.parse(value)) },
        },
        status: () => delayed.promise,
      })
      t.after(h.observer.dispose)
      h.observer.discover(discovery)
      assert.deepEqual(h.status, [discovery])
      pointer = JSON.stringify(next)
      delayed.resolve(response(ready(1)))
      await settle()
      assert.equal(h.last().run.runId, target.runId)
      assert.deepEqual(JSON.parse(pointer), next)
      assert.deepEqual(writes, [])
    })
  }
})

test('discovery accepts a same-timestamp B whose successful Apply is still settling', async (t) => {
  const discovery = { profileId: target.profileId }
  const completedA = applied(10)
  const settlingB = applied(1, { runId: 'next', updatedAt: completedA.updatedAt, settling: true })
  const completedB = { ...settlingB, seq: 2, settling: false }
  const next = { ...discovery, runId: settlingB.runId }
  const h = await harness({
    status: (input, count) => response(count === 1 ? completedA : count === 2 ? settlingB : input.runId ? completedB : null),
    result: (input) => receiptFor(input.runId === next.runId ? settlingB : completedA),
  })
  t.after(h.observer.dispose)
  h.observer.watch(target, { discoverOnTerminal: true })
  await settle()
  assert.equal(h.last().run, settlingB)
  assert.deepEqual(h.status, [target, discovery])
  const deliveries = () => h.updates.flatMap(({ result }) => result?.receipt ? [result.receipt.runId] : [])
  assert.deepEqual(deliveries(), [target.runId, next.runId])
  await h.tick(2000)
  assert.deepEqual(h.status, [target, discovery, next, discovery])
  assert.equal(h.last().run, completedB)
  await h.tick(20000)
  assert.equal(h.status.length, 4)
  assert.equal(h.max(), 1)
  assert.deepEqual(deliveries(), [target.runId, next.runId])
})

test('R6 proof uses request-start order across same-seq reads and attachments', async (t) => {
  const current = ready(4, { planId: 'plan-a' })
  const pending = defer()
  const replacement = { ...target, runId: 'replacement' }
  const h = await harness({
    status: (input, count) => count === 1 ? pending.promise : response({ ...current, ...input }),
    result: (input) => previewResult({ ...current, ...input }, current.planId),
  })
  t.after(h.observer.dispose)
  h.observer.watch(target, { paused: true })
  assert.equal(h.last().namedStatusProof, null)
  assert.equal(h.observer.refresh(), 0)
  const floor = h.observer.refresh()
  assert.equal(floor, 1)
  assert.equal(h.status.length, 1)
  pending.resolve(response(current))
  await settle()
  assert.deepEqual(h.updates.find(({ namedStatusProof }) => namedStatusProof?.serial === floor)?.namedStatusProof,
    { serial: 1, run: current, missing: null })
  assert.deepEqual(h.last().namedStatusProof, { serial: 2, run: current, missing: null })
  assert.equal(h.observer.refresh({ result: true }), 2)
  assert.equal(h.last().namedStatusProof.serial, 2)
  await settle()
  assert.equal(h.last().namedStatusProof.serial, 3)
  h.observer.watch(replacement)
  assert.equal(h.last().namedStatusProof, null)
  await settle()
  assert.deepEqual(h.last().namedStatusProof, { serial: 4, run: { ...current, ...replacement }, missing: null })
  assert.equal(h.max(), 1)
})

test('R6 ambiguous planless replies get one named recheck and can recover on explicit refresh', async (t) => {
  const discovery = { profileId: target.profileId }
  const oldRun = ready(4, { planId: 'plan-a' })
  const closed = { ...oldRun, state: 'closed', seq: 5 }
  const candidate = ready(1, { planId: 'plan-b', updatedAt: 6 })
  const anonymousClose = { ...closed, seq: 6, planId: undefined }
  const anonymousPreview = { ...candidate, planId: undefined }
  const replies = [oldRun, closed, candidate, anonymousClose, anonymousPreview, candidate]
  const h = await harness({ status: (_, count) => response(replies[count - 1] ?? candidate) })
  t.after(h.observer.dispose)
  h.observer.watch(target, { discoverOnTerminal: true })
  await settle()
  await h.tick(2000)
  const throughAmbiguity = [target, target, discovery, target, target]
  assert.deepEqual(h.status, throughAmbiguity.slice(0, -1))
  assert.equal(h.last().namedStatusProof, null)
  await h.tick(2000)
  assert.equal(h.last().namedStatusProof, null)
  assert.equal(h.last().result, null)
  assert.equal(h.last().run, closed)
  assert.equal(h.last().checking, false)
  assert.deepEqual(h.results, [target])
  await h.tick(20000)
  assert.deepEqual(h.status, throughAmbiguity)

  assert.equal(h.observer.refresh(), 5)
  await settle()
  assert.deepEqual(h.status, [...throughAmbiguity, target])
  assert.deepEqual(h.last().namedStatusProof, { serial: 6, run: candidate, missing: null })
  assert.equal(h.last().result?.planId, candidate.planId)
})

test('R6 proof is invalidated by rejected reads, wrong targets, retired epochs and offline flights', async (t) => {
  const current = ready(7)
  let next = response(current)
  const h = await harness({ status: () => next })
  t.after(h.observer.dispose)
  h.observer.discover({ profileId: target.profileId })
  await settle()
  assert.equal(h.last().namedStatusProof, null)
  h.observer.refresh()
  await settle()
  assert.equal(h.last().namedStatusProof.serial, 2)
  for (const invalid of [
    response(ready(6)), response(ready(7, { draftRevision: 1 })),
    response(ready(8, { profileId: 'other' })), response(ready(8, { runId: 'other' })),
    response(ready(8, { planId: 'bad id' })), { ...response(current), protocol: 'old' },
    { ...notFound, ok: true }, { ...notFound, admissionState: undefined }, { ok: false, code: 'network' },
  ]) {
    next = invalid
    h.observer.refresh()
    await settle()
    assert.equal(h.last().namedStatusProof, null)
    next = response(current)
    h.observer.refresh()
    await settle()
    assert.deepEqual(h.last().namedStatusProof.run, current)
  }
  const remounted = ready(1, { hostEpoch: 'host-b' })
  next = response(remounted)
  h.observer.refresh()
  await settle()
  assert.equal(h.last().namedStatusProof.run, remounted)
  next = response(current)
  h.observer.refresh()
  await settle()
  assert.equal(h.last().namedStatusProof, null)
  assert.equal(h.last().run, remounted)

  next = response(remounted)
  h.observer.refresh()
  await settle()
  const proof = h.last().namedStatusProof
  const offline = defer()
  next = offline.promise
  const floor = h.observer.refresh()
  assert.equal(floor, proof.serial)
  h.environment({ online: false })
  assert.equal(h.last().namedStatusProof, null)
  const reconnect = defer()
  next = reconnect.promise
  h.environment({ online: true })
  offline.resolve(response(remounted))
  await settle()
  assert.equal(h.last().namedStatusProof, null)
  reconnect.resolve(response(remounted))
  await settle()
  assert.equal(h.last().namedStatusProof.serial, floor + 2)
  assert.equal(h.max(), 1)
})

test('R6 proof records true named closure with identity while default discovery is pending', async (t) => {
  const discovery = { profileId: target.profileId }
  const fallback = defer()
  const h = await harness({
    status: ({ runId }) => runId ? notFound : fallback.promise,
  })
  t.after(h.observer.dispose)
  h.observer.watch(target, { keepMissing: true })
  await settle()
  assert.deepEqual(h.status, [target, discovery])
  assert.deepEqual(h.last().namedStatusProof, {
    serial: 1, run: null, missing: { ...target, admissionState: 'closed' },
  })
  assert.deepEqual(h.last().missing, { runId: target.runId, admissionState: 'closed' })
  fallback.resolve(response(null))
  await settle()
  assert.equal(h.last().namedStatusProof, null)
})

test('R6 a Stop ACK never renews named proof and an old planned ACK cannot replace the current plan', async (t) => {
  const current = ready(2, { planId: 'plan-b' })
  const h = await harness({ status: () => response(current) })
  t.after(h.observer.dispose)
  h.observer.watch(target)
  await settle()
  const prior = h.last().namedStatusProof
  assert.equal(h.observer.acceptStop(response({ ...current, state: 'closed', seq: 3, planId: 'plan-a' })), false)
  assert.equal(h.last().namedStatusProof, prior)
  assert.equal(h.observer.acceptStop(response({ ...current, state: 'closed', seq: 3 })), true)
  assert.equal(h.last().namedStatusProof, null)
  assert.equal(h.observer.refresh(), 1)
})

test('R6 different live plans supersede lower, equal and higher old host sequence numbers', async (t) => {
  const current = ready(4, { planId: 'plan-a', draftRevision: 3, applyRevision: 2 })
  for (const seq of [1, 4, 9]) {
    await t.test('B seq ' + seq, async (t) => {
      const next = ready(seq, { planId: 'plan-b' })
      const oldResult = defer()
      let oldSignal
      let status = current
      const h = await harness({
        status: () => response(status),
        result: (_, n, { signal }) => {
          if (n === 1) {
            oldSignal = signal
            return oldResult.promise
          }
          return previewResult(next, next.planId)
        },
      })
      t.after(h.observer.dispose)
      h.observer.watch(target)
      await settle()
      assert.ok(oldSignal)
      status = next
      await h.tick(2000)
      assert.equal(oldSignal.aborted, true)
      assert.deepEqual(h.last().namedStatusProof, { serial: 2, run: next, missing: null })
      assert.equal(h.last().result, null)
      oldResult.resolve(previewResult(current, current.planId))
      await settle()
      assert.equal(h.last().result.planId, next.planId)
      assert.equal(h.updates.some(({ result }) => result?.planId === current.planId), false)
      status = { ...current, seq: 10 }
      await h.tick(2000)
      assert.equal(h.last().run, next)
      assert.equal(h.last().namedStatusProof, null)
      assert.deepEqual(h.results, [target, target])
    })
  }
})

test('R6 a different plan may be observed directly as closed with the same host seq', async (t) => {
  const current = ready(4, { planId: 'plan-a' })
  const closed = { ...current, state: 'closed', planId: 'plan-b' }
  const h = await harness({
    status: (_, id) => response(id === 1 ? current : closed),
    result: () => previewResult(current, current.planId),
  })
  t.after(h.observer.dispose)
  h.observer.watch(target)
  await settle()
  assert.equal(h.last().result.planId, current.planId)
  await h.tick(2000)
  assert.deepEqual(h.last().namedStatusProof, { serial: 2, run: closed, missing: null })
  assert.equal(h.last().run, closed)
  assert.equal(h.last().result, null)
  assert.deepEqual(h.results, [target])
})

test('R6 a planless low-seq named cancellation revokes A before one bounded discovery', async (t) => {
  const original = ready(8, { planId: 'plan-a', draftRevision: 3 })
  const cancelled = run(1, { state: 'cancelled' })
  const replacement = ready(1, { planId: 'plan-b' })
  const fallback = defer()
  const confirmation = defer()
  const delayedResult = defer()
  let signal
  const h = await harness({
    status: (_, n) => [response(original), response(cancelled), fallback.promise, confirmation.promise][n - 1],
    result: (_, n, options) => {
      if (n > 1) return previewResult(replacement)
      signal = options.signal
      return delayedResult.promise
    },
  })
  t.after(h.observer.dispose)
  h.observer.watch(target)
  await settle()
  await h.tick(2000)
  assert.ok(signal.aborted)
  assert.deepEqual(h.last().namedStatusProof, { serial: 2, run: cancelled, missing: null })
  assert.equal(h.last().run, cancelled)
  assert.equal(h.last().checking, false)
  assert.equal(h.last().result, null)
  assert.deepEqual(h.status, [target, target, { profileId: target.profileId }])
  delayedResult.resolve(previewResult(original, original.planId))
  fallback.resolve(response(replacement))
  await settle()
  assert.deepEqual(h.status, [target, target, { profileId: target.profileId }, target])
  assert.equal(h.last().run, cancelled)
  assert.equal(h.last().result, null)
  assert.equal(h.last().namedStatusProof, null)
  assert.deepEqual(h.results, [target])
  confirmation.resolve(response(replacement))
  await settle()
  assert.equal(h.last().result.planId, replacement.planId)
  assert.deepEqual(h.last().namedStatusProof, { serial: 4, run: replacement, missing: null })
  assert.deepEqual(h.results, [target, target])
  assert.equal(h.updates.some(({ result }) => result?.planId === original.planId), false)
})

test('R6 a verified planned close stays available while default GET stalls', async (t) => {
  const original = ready(7, { planId: 'plan-a' })
  const closed = { ...original, state: 'closed', seq: 8 }
  const delayed = defer()
  const h = await harness({
    status: (input, n) => n === 1 ? response(original) : input.runId ? response(closed) : delayed.promise,
    result: () => previewResult(original, original.planId),
  })
  t.after(h.observer.dispose)
  h.observer.watch(target, { discoverOnTerminal: true })
  await settle()
  await h.tick(2000)
  assert.equal(h.last().run, closed)
  assert.equal(h.last().namedStatusProof.run, closed)
  assert.equal(h.last().checking, false)
  assert.deepEqual(h.status, [target, target, { profileId: target.profileId }])
})

test('R6 an anonymous old close allows one discovery and fresh named confirmation of B', async (t) => {
  const discovery = { profileId: target.profileId }
  const oldRun = ready(8, { planId: 'plan-a' })
  const current = ready(4, { planId: 'plan-b', updatedAt: 9 })
  const oldClose = ready(10, { state: 'closed' })
  const ownClose = { ...current, state: 'closed', seq: 5, updatedAt: 11 }
  for (const slot of [current, null]) {
    await t.test(slot ? 'B is still active' : 'the slot is empty', async (t) => {
      const discovered = defer()
      const named = defer()
      const replies = [oldRun, current, oldClose, discovered.promise, named.promise, current, ownClose]
      const h = await harness({ status: async (_, count) => response(await replies[count - 1]) })
      t.after(h.observer.dispose)
      h.observer.watch(target)
      await settle()
      await h.tick(2000)
      assert.equal(h.last().namedStatusProof.run, current)
      assert.equal(h.last().result.planId, current.planId)

      await h.tick(2000)
      const throughDiscovery = [target, target, target, discovery]
      assert.deepEqual(h.status, throughDiscovery)
      assert.equal(h.last().run, oldClose)
      assert.deepEqual(h.last().namedStatusProof, { serial: 3, run: oldClose, missing: null })
      assert.equal(h.last().checking, false)
      assert.equal(h.last().result, null)
      assert.equal(h.observer.acceptStop(response(ownClose)), false)

      discovered.resolve(slot)
      await settle()
      assert.equal(h.last().run, oldClose)
      assert.equal(h.last().namedStatusProof, null)
      assert.equal(h.last().result, null)
      assert.deepEqual(h.results, [target, target])
      if (slot) {
        assert.deepEqual(h.status, [...throughDiscovery, target])
        assert.equal(h.observer.acceptStop(response(ownClose)), false)

        named.resolve(ready(3, { planId: current.planId, updatedAt: 11 }))
        await settle()
        assert.equal(h.last().run, oldClose)
        assert.equal(h.last().namedStatusProof, null)
        assert.deepEqual(h.results, [target, target])

        await h.tick(2000)
        assert.deepEqual(h.last().namedStatusProof, { serial: 6, run: current, missing: null })
        assert.equal(h.last().result.planId, current.planId)
        assert.deepEqual(h.results, [target, target, target])

        await h.tick(2000)
        assert.equal(h.last().run, ownClose)
        assert.deepEqual(h.last().namedStatusProof, { serial: 7, run: ownClose, missing: null })
        assert.equal(h.last().result, null)
      }
      await h.tick(20000)
      assert.deepEqual(h.status, slot ? [...throughDiscovery, target, target, target] : throughDiscovery)
      assert.equal(h.max(), 1)
    })
  }
})

test('R6 foreign status cannot advance the confirmed B sequence or displace its receipt', async (t) => {
  const oldRun = ready(3, { planId: 'plan-a' })
  const current = ready(4, { planId: 'plan-b' })
  const success = applied(5, { planId: current.planId })
  const receipt = receiptFor(success)
  receipt.receipt.planId = success.planId
  for (const [label, foreign, anonymous = false] of [
    ['planless old ready at higher seq', ready(9), true],
    ['planless old work at equal seq', run(4), true],
    ['planless old success at higher seq', applied(9), true],
    ['retired A ready at lower seq', oldRun],
    ['retired A close at equal seq', { ...ready(4), state: 'closed', planId: oldRun.planId }],
    ['retired A success at higher seq', applied(9, { planId: oldRun.planId })],
  ]) {
    await t.test(label, async (t) => {
      const replies = [oldRun, current, foreign, success]
      const h = await harness({
        status: (_, count) => response(replies[count - 1]),
        result: (_, count) => count === 3 ? receipt : previewResult(replies[count - 1]),
      })
      t.after(h.observer.dispose)
      h.observer.watch(target)
      await settle()
      await h.tick(2000)
      assert.equal(h.last().result.planId, current.planId)

      const beforeForeign = h.updates.length
      await h.tick(2000)
      assert.equal(h.last().run, current)
      assert.equal(h.last().namedStatusProof, null)
      if (anonymous) {
        assert.equal(h.last().connection, 'reconnecting')
        assert.equal(h.last().result, null)
      }
      assert.deepEqual(h.results, [target, target])
      assert.deepEqual(h.status, [target, target, target])

      h.observer.refresh()
      await settle()
      assert.equal(h.last().run, success)
      assert.deepEqual(h.last().namedStatusProof, { serial: 4, run: success, missing: null })
      assert.deepEqual(h.updates.slice(beforeForeign).flatMap(({ result }) => result?.receipt ? [result.receipt] : []),
        [receipt.receipt])
      await h.tick(20000)
      assert.deepEqual(h.results, [target, target, target])
      assert.deepEqual(h.status, [target, target, target, target])
    })
  }
})

test('R6 mismatched preview and receipt plan IDs cannot be published in either direction', async (t) => {
  for (const [wanted, other] of [['plan-a', 'plan-b'], ['plan-b', 'plan-a']]) {
    for (const kind of ['preview', 'receipt']) {
      await t.test(kind + ' for ' + wanted, async (t) => {
        const current = (kind === 'preview' ? ready : applied)(5, { planId: wanted })
        const result = (planId) => kind === 'preview' ? previewResult(current, planId)
          : { ...receiptFor(current), receipt: { ...receiptFor(current).receipt, planId } }
        const h = await harness({
          status: () => response(current),
          result: (_, n) => result(n === 1 ? other : wanted),
        })
        t.after(h.observer.dispose)
        h.observer.watch(target)
        await settle()
        assert.equal(h.last().result, null)
        assert.equal(h.last().namedStatusProof, null)
        await h.tick(10000)
        const delivered = h.updates.flatMap(({ result }) => result ? [result.planId ?? result.receipt.planId] : [])
        assert.deepEqual(delivered, [wanted])
        assert.equal(h.last().namedStatusProof.run, current)
      })
    }
  }
})

test('R6 a legacy Status can display its Result without acquiring that Result plan as proof', async (t) => {
  const legacy = ready(6)
  const current = ready(6, { planId: 'plan-b' })
  let status = legacy
  const h = await harness({
    status: () => response(status),
    result: (_, n) => n === 1 ? previewResult(legacy, 'plan-a') : previewResult(current, current.planId),
  })
  t.after(h.observer.dispose)
  h.observer.watch(target)
  await settle()
  assert.equal(h.last().result.planId, 'plan-a')
  assert.equal(h.last().namedStatusProof.run.planId, undefined)
  status = current
  await h.tick(2000)
  assert.equal(h.last().result.planId, current.planId)
  assert.equal(h.last().namedStatusProof.run.planId, current.planId)
})

test('R6 late A Stop ACKs cannot reclaim a terminal with no plan identity', async (t) => {
  const initial = ready(9, { planId: 'plan-a' })
  const cancelled = run(1, { state: 'cancelled' })
  const delayed = defer()
  const h = await harness({
    status: (input, count) => count === 1 ? response(initial) : input.runId ? response(cancelled) : delayed.promise,
  })
  t.after(h.observer.dispose)
  h.observer.watch(target)
  await settle()
  await h.tick(2000)
  for (const planId of [initial.planId, undefined]) {
    assert.equal(h.observer.acceptStop(response({ ...initial, planId, state: 'closed', seq: 10 })), false)
    assert.equal(h.last().run, cancelled)
  }
  delayed.resolve({ ok: false, code: 'network' })
  await settle()
  assert.equal(h.last().run, cancelled)
  assert.equal(h.last().namedStatusProof, null)
  assert.equal(h.last().checking, false)
  assert.equal(h.last().connection, 'reconnecting')
  await h.tick(20000)
  assert.deepEqual(h.status, [target, target, { profileId: target.profileId }])
})

test('R6 a closed named miss preserves retirement while rediscovering a reused runId', async (t) => {
  const oldRun = ready(5, { planId: 'plan-a' })
  const next = ready(6, { planId: 'plan-b' })
  const h = await harness({
    status: (_, count) => count === 3 ? notFound : response(count === 2 ? next : oldRun),
  })
  t.after(h.observer.dispose)
  h.observer.watch(target, { keepMissing: true })
  await settle()
  await h.tick(2000)
  assert.equal(h.last().result.planId, next.planId)
  await h.tick(2000)
  assert.equal(h.last().run, null)
  assert.equal(h.last().result, null)
  assert.equal(h.last().namedStatusProof, null)
  assert.deepEqual(h.last().missing, { runId: target.runId, admissionState: 'closed' })
})

test('R6 a reused ID delivers both plans once even when receipt attempt and revisions match', async (t) => {
  const first = applied(8, { planId: 'plan-a', settling: true })
  const second = applied(1, { planId: 'plan-b', settling: false })
  let current = first
  const h = await harness({
    status: () => response(current),
    result: () => ({ ...receiptFor(current), receipt: { ...receiptFor(current).receipt, planId: current.planId } }),
  })
  t.after(h.observer.dispose)
  h.observer.watch(target)
  await settle()
  current = second
  await h.tick(2000)
  assert.deepEqual(h.updates.flatMap(({ result }) => result?.receipt ? [result.receipt.planId] : []),
    [first.planId, second.planId])
  assert.deepEqual(h.last().namedStatusProof, { serial: 2, run: second, missing: null })
  await h.tick(20000)
  assert.deepEqual(h.results, [target, target])
})

test('R6 a default read of a successful reused ID discovers once after named settlement and receipt', async (t) => {
  const discovery = { profileId: target.profileId }
  const oldRun = ready(9, { planId: 'plan-a' })
  const discarded = { ...oldRun, state: 'closed', seq: 10, updatedAt: 10 }
  const settling = applied(3, { planId: 'plan-b', settling: true, updatedAt: 11 })
  const settled = { ...settling, seq: 4, settling: false, updatedAt: 12 }
  const next = ready(2, { runId: 'run-c', planId: 'plan-c', updatedAt: 13 })
  const nextTarget = { ...discovery, runId: next.runId }
  const receipt = receiptFor(settling)
  receipt.receipt.planId = settling.planId
  for (const [label, firstB, replacement, exitA = response(discarded)] of [
    ['settling B with C ready', settling, next],
    ['settling B with an empty slot', settling, null],
    ['settling B with B still the latest terminal', settling, settled],
    ['settled B with C ready', settled, next],
    ['settled B with an empty slot', settled, null],
    ['settled B with B still the latest terminal', settled, settled],
    ['named A 404 closed, settled B with C ready', settled, next, notFound],
    ['named A 404 closed, settled B with an empty slot', settled, null, notFound],
    ['named A 404 closed, settled B with B still the latest terminal', settled, settled, notFound],
  ]) {
    await t.test(label, async (t) => {
      const aMissing = exitA === notFound
      const oldResult = defer()
      const releaseDiscovery = defer()
      const confirmation = defer()
      let oldSignal
      let slot = firstB
      let captured
      const h = await harness({
        status: async (input, count) => {
          if (!input.runId) {
            if (count !== 3) return response(slot)
            captured = response(slot)
            await releaseDiscovery.promise
            return captured
          }
          if (input.runId === next.runId) return response(next)
          if (count === 4) return confirmation.promise
          if (count === 2) return exitA
          return response(count === 1 ? oldRun : settled)
        },
        result: (input, count, { signal }) => {
          if (count === 1) {
            oldSignal = signal
            return oldResult.promise
          }
          return input.runId === next.runId ? previewResult(next) : receipt
        },
      })
      t.after(h.observer.dispose)
      h.observer.watch(target, { discoverOnTerminal: true })
      await settle()
      assert.deepEqual(h.last().namedStatusProof, { serial: 1, run: oldRun, missing: null })

      // The named read sees either A's closed snapshot or its authoritative absence.
      await h.tick(2000)
      const throughInitialDiscovery = [target, target, discovery]
      assert.deepEqual(h.status, throughInitialDiscovery)
      assert.deepEqual(captured, response(firstB))
      const closedAProof = aMissing
        ? { serial: 2, run: null, missing: { ...target, admissionState: 'closed' } }
        : { serial: 2, run: discarded, missing: null }
      assert.deepEqual(h.last().namedStatusProof, closedAProof)
      assert.equal(h.last().run, closedAProof.run)
      if (aMissing) {
        assert.equal(h.last().result, null)
        assert.equal(h.observer.acceptStop(response(discarded)), false)
      }

      // Once B settles, the slot can change before the captured reply arrives.
      if (!firstB.settling) slot = replacement
      const beforeDefaultReply = h.updates.length
      releaseDiscovery.resolve()
      await settle()
      const throughConfirmation = [...throughInitialDiscovery, target]
      assert.deepEqual(h.status, throughConfirmation)
      assert.equal(h.last().run, closedAProof.run)
      assert.equal(h.last().namedStatusProof, null)
      assert.equal(oldSignal.aborted, true)
      assert.deepEqual(h.results, [target])

      confirmation.resolve(response(firstB))
      await settle()
      const proof = { serial: 4, run: firstB, missing: null }
      assert.deepEqual(h.last().namedStatusProof, proof)
      assert.equal(h.last().missing, null)
      assert.deepEqual(h.status, throughConfirmation)
      assert.deepEqual(h.results, [target], 'the old Result is still draining')
      assert.equal(h.observer.acceptStop(response(discarded)), false)
      assert.deepEqual(h.last().namedStatusProof, proof)
      oldResult.resolve(previewResult(oldRun))
      await settle()
      const deliveries = () => h.updates.flatMap(({ result }) => result?.receipt ? [result.receipt] : [])
      assert.deepEqual(deliveries(), [receipt.receipt])
      assert.deepEqual(h.updates.find(({ result }) => result?.receipt)?.namedStatusProof, proof)
      assert.equal(h.updates.some(({ result }) => result?.planId === oldRun.planId), false)
      assert.equal(h.updates.slice(beforeDefaultReply).some(({ namedStatusProof }) =>
        namedStatusProof?.run?.planId === oldRun.planId), false)

      if (firstB.settling) {
        assert.deepEqual(h.status, throughConfirmation)
        slot = replacement
        await h.tick(2000)
      }
      const throughFollowup = firstB.settling
        ? [...throughConfirmation, target, discovery]
        : [...throughConfirmation, discovery]
      assert.deepEqual(h.status, throughFollowup)
      assert.equal(h.last().run, replacement ?? settled)
      assert.equal(h.last().namedStatusProof, null)
      assert.deepEqual(h.results, replacement === next ? [target, target, nextTarget] : [target, target])
      assert.equal(h.last().result?.planId, replacement === next ? next.planId : undefined)
      const settledProof = { serial: firstB.settling ? 5 : 4, run: settled, missing: null }
      assert.deepEqual(h.updates.find(({ namedStatusProof }) => namedStatusProof?.run === settled)?.namedStatusProof,
        settledProof)
      await h.tick(20000)
      assert.deepEqual(h.status, replacement === next ? [...throughFollowup, nextTarget] : throughFollowup)
      assert.deepEqual(deliveries(), [receipt.receipt])
      assert.equal(h.max(), 1)
    })
  }
})

test('R6 a Result refresh during default discovery waits for named confirmation of the reused ID', async (t) => {
  const discovery = { profileId: target.profileId }
  const oldRun = applied(8, { planId: 'plan-a', settling: false })
  const settling = applied(1, { planId: 'plan-b', settling: true, updatedAt: 9 })
  const settled = { ...settling, seq: 2, settling: false, updatedAt: 10 }
  const defaultStatus = defer()
  const confirmation = defer()
  const oldReceipt = receiptFor(oldRun)
  oldReceipt.receipt.planId = oldRun.planId
  const receipt = receiptFor(settled)
  receipt.receipt.planId = settled.planId
  let currentReceipt = oldReceipt
  const h = await harness({
    status: (input, count) => {
      if (count === 1) return response(oldRun)
      if (input.runId) return confirmation.promise
      return count === 2 ? defaultStatus.promise : response(settled)
    },
    result: () => currentReceipt,
  })
  t.after(h.observer.dispose)
  h.observer.watch(target, { discoverOnTerminal: true })
  await settle()
  assert.deepEqual(h.status, [target, discovery])
  assert.deepEqual(h.results, [target])
  h.observer.refresh({ result: true })
  defaultStatus.resolve(response(settling))
  await settle()
  assert.deepEqual(h.status, [target, discovery, target])
  assert.equal(h.last().run, oldRun)
  assert.equal(h.last().namedStatusProof, null)
  assert.deepEqual(h.results, [target], 'the default read cannot authorize a Result for either plan')

  currentReceipt = receipt
  confirmation.resolve(response(settled))
  await settle()
  assert.deepEqual(h.status, [target, discovery, target, discovery])
  assert.deepEqual(h.results, [target, target])
  assert.equal(h.last().run, settled)
  assert.deepEqual(h.updates.flatMap(({ result }) => result?.receipt ? [result.receipt] : []),
    [oldReceipt.receipt, receipt.receipt])
  await h.tick(20000)
  assert.equal(h.status.length, 4)
})

test('R6 wire suppresses a repeated named close after default discovery sees a reused ID', async (t) => {
  const discovery = { profileId: target.profileId }
  const oldRun = ready(9, { planId: 'plan-a' })
  const closedA = { ...oldRun, state: 'closed', seq: 10, updatedAt: 10 }
  const settledB = applied(4, { planId: 'plan-b', settling: false, updatedAt: 12 })
  const readyC = ready(2, { runId: 'run-c', planId: 'plan-c', updatedAt: 13 })
  const nextTarget = { ...discovery, runId: readyC.runId }
  const receipt = { ...receiptFor(settledB).receipt, planId: settledB.planId }

  const planlessClose = { ...closedA, planId: undefined }
  for (const [label, followup, stale = closedA] of [
    ['C ready', readyC], ['empty slot', null], ['historical B', settledB],
    ['planless repeated close', null, planlessClose],
  ]) {
    await t.test(label, async (t) => {
      const scriptedStatus = [oldRun, closedA, settledB, stale, settledB, followup]
      const wireStatus = []
      const wireResults = []
      const api = createApi({
        baseURI: 'http://organize.invalid/',
        fetchImpl: async (url) => {
          const { pathname, searchParams } = new URL(url)
          const id = searchParams.get('runId')
          if (pathname.endsWith('/run/status')) {
            const current = scriptedStatus[wireStatus.length] ?? (id === readyC.runId ? readyC : null)
            wireStatus.push(id)
            return Response.json({ ok: true, protocol, run: current })
          }
          wireResults.push(id)
          if (id === readyC.runId || wireResults.length === 1) {
            const { status, ...body } = previewResult(id === readyC.runId ? readyC : oldRun)
            return Response.json(body, { status })
          }
          return Response.json({ ok: true, protocol, runId: target.runId, receipt })
        },
      })
      let pointer = null
      const h = await harness({
        status: (input, _, options) => api.organizeRunStatus(input, options),
        result: (input, _, options) => api.organizeRunResult(input, options),
        storage: {
          getItem: () => pointer,
          setItem(_, value) { pointer = value },
          removeItem() { pointer = null },
        },
      })
      t.after(h.observer.dispose)
      h.observer.watch(target, { discoverOnTerminal: true })
      await settle()
      assert.equal(h.last().result?.planId, oldRun.planId)

      // Another window already has an unrelated advisory pointer.
      const savedPointer = JSON.stringify(nextTarget)
      pointer = savedPointer
      await h.tick(2000)
      await settle()
      const throughStale = [target.runId, target.runId, null, target.runId]
      assert.deepEqual(wireStatus, throughStale)
      assert.deepEqual(h.updates.find(({ namedStatusProof }) => namedStatusProof?.serial === 2)?.namedStatusProof,
        { serial: 2, run: closedA, missing: null })
      assert.deepEqual(h.last().run, closedA)
      assert.equal(h.last().namedStatusProof, null, 'a repeated A cannot renew named authority after discovery sees B')
      assert.equal(h.last().checking, true)
      assert.equal(h.last().result, null)
      assert.equal(h.observer.acceptStop(response({ ...closedA, seq: closedA.seq + 1 })), false)
      assert.deepEqual(wireResults, [target.runId])
      assert.equal(pointer, savedPointer)

      await h.tick(2000)
      await settle()
      const throughFollowup = [...throughStale, target.runId, null]
      assert.deepEqual(wireStatus, throughFollowup)
      assert.deepEqual(h.last().run, followup ?? settledB)
      const deliveries = () => h.updates.filter(({ result }) => result?.receipt)
      assert.deepEqual(deliveries().map(({ result }) => result.receipt), [receipt])
      assert.deepEqual(deliveries()[0].namedStatusProof, { serial: 5, run: settledB, missing: null })
      assert.equal(h.last().namedStatusProof, null)
      assert.equal(pointer, savedPointer)

      await h.tick(20000)
      assert.deepEqual(wireStatus, followup === readyC ? [...throughFollowup, readyC.runId] : throughFollowup)
      assert.deepEqual(wireResults, followup === readyC ? [target.runId, target.runId, readyC.runId] : [target.runId, target.runId])
      assert.deepEqual(deliveries().map(({ result }) => result.receipt), [receipt])
    })
  }
})

test('R6 an anonymous stale close after a closed 404 leaves the same-ID handoff on named reads', async (t) => {
  const discovery = { profileId: target.profileId }
  const oldRun = ready(9, { planId: 'plan-a' })
  const staleClose = { ...oldRun, state: 'closed', seq: 10, planId: undefined }
  const settled = applied(4, { planId: 'plan-b', settling: false })
  const receipt = receiptFor(settled)
  receipt.receipt.planId = settled.planId
  const capturedDefault = defer()
  const confirmation = defer()
  const replies = [response(oldRun), notFound, capturedDefault.promise, response(staleClose), confirmation.promise, response(settled)]
  const h = await harness({
    status: (_, count) => replies[count - 1] ?? response(null),
    result: (_, count) => count === 1 ? previewResult(oldRun) : receipt,
  })
  t.after(h.observer.dispose)
  h.observer.watch(target, { keepMissing: true })
  await settle()
  assert.equal(h.last().result?.planId, oldRun.planId)
  await h.tick(2000)
  assert.deepEqual(h.last().namedStatusProof, {
    serial: 2, run: null, missing: { ...target, admissionState: 'closed' },
  })
  const afterMiss = h.updates.length
  await h.tick(500)
  capturedDefault.resolve(response(settled))
  await settle()
  const throughStale = [target, target, discovery, target]
  assert.deepEqual(h.status, throughStale)
  assert.equal(h.last().run, null)
  assert.equal(h.last().namedStatusProof, null)
  assert.equal(h.last().result, null)
  assert.deepEqual(h.results, [target])

  await h.tick(1999)
  assert.deepEqual(h.status, throughStale)
  await h.tick(1)
  assert.deepEqual(h.status, [...throughStale, target])
  assert.equal(h.last().namedStatusProof, null)
  confirmation.resolve(response(settled))
  await settle()
  const complete = [...throughStale, target, discovery]
  assert.deepEqual(h.status, complete)
  assert.deepEqual(h.results, [target, target])
  assert.deepEqual(h.updates.slice(afterMiss).flatMap(({ namedStatusProof }) => namedStatusProof ? [namedStatusProof] : []),
    [{ serial: 5, run: settled, missing: null }, { serial: 5, run: settled, missing: null }])
  assert.deepEqual(h.updates.flatMap(({ result }) => result?.receipt ? [result.receipt] : []), [receipt.receipt])
  await h.tick(20000)
  assert.deepEqual(h.status, complete)
  assert.equal(h.max(), 1)
})

test('R6 a planless cancellation during a same-ID handoff unblocks dismissal before one default read', async (t) => {
  const discovery = { profileId: target.profileId }
  const oldRun = ready(4, { planId: 'plan-a' })
  const closed = { ...oldRun, state: 'closed', seq: 5 }
  const candidate = ready(4, { planId: 'plan-b', updatedAt: 6 })
  const cancelled = run(3, { state: 'cancelled', updatedAt: 7 })
  const readCancellation = defer()
  const probeSlot = defer()
  const replies = [response(oldRun), response(closed), response(candidate), readCancellation.promise, probeSlot.promise]
  const h = await harness({ status: (_, count) => replies[count - 1] ?? response(null), result: () => previewResult(oldRun) })
  t.after(h.observer.dispose)
  h.observer.watch(target, { discoverOnTerminal: true })
  await settle()
  await h.tick(2000)
  const throughCandidate = [target, target, discovery, target]
  assert.deepEqual(h.status, throughCandidate)
  assert.equal(h.last().checking, true)
  assert.equal(h.last().namedStatusProof, null)
  assert.equal(h.last().result, null)
  const afterCandidate = h.updates.length

  await h.tick(500)
  readCancellation.resolve(response(cancelled))
  await settle()
  const complete = [...throughCandidate, discovery]
  assert.deepEqual(h.status, complete)
  assert.equal(h.last().run, cancelled)
  assert.equal(h.last().checking, false)
  assert.deepEqual(h.last().namedStatusProof, { serial: 4, run: cancelled, missing: null })
  assert.equal(h.last().result, null)
  assert.equal(h.observer.acceptStop(response({ ...closed, seq: 6 })), false)
  probeSlot.resolve(response(null))
  await settle()
  assert.equal(h.last().run, cancelled)
  assert.equal(h.last().checking, false)
  assert.equal(h.last().namedStatusProof, null)
  assert.equal(h.updates.slice(afterCandidate).some(({ namedStatusProof }) => namedStatusProof?.run?.planId), false)
  await h.tick(20000)
  assert.deepEqual(h.status, complete)
  assert.deepEqual(h.results, [target])
  assert.equal(h.max(), 1)
})

test('R6 named confirmation of C retires the observed B, including while C Result is in flight', async (t) => {
  const discovery = { profileId: target.profileId }
  const oldRun = ready(4, { planId: 'plan-a' })
  const closed = { ...oldRun, state: 'closed', seq: 5 }
  const candidate = ready(4, { planId: 'plan-b', updatedAt: 6 })
  const current = ready(2, { planId: 'plan-c', updatedAt: 7 })
  const currentResult = defer()
  const replies = [oldRun, closed, candidate, current, candidate, current]
  let currentSignal
  const h = await harness({
    status: (_, count) => response(replies[count - 1] ?? current),
    result: (_, count, { signal }) => {
      if (count === 1) return previewResult(oldRun)
      if (count > 2) return previewResult(candidate)
      currentSignal = signal
      return currentResult.promise
    },
  })
  t.after(h.observer.dispose)
  h.observer.watch(target, { discoverOnTerminal: true })
  await settle()
  await h.tick(2000)
  const throughConfirmation = [target, target, discovery, target]
  assert.deepEqual(h.status, throughConfirmation)
  assert.deepEqual(h.last().namedStatusProof, { serial: 4, run: current, missing: null })
  assert.deepEqual(h.results, [target, target])

  await h.tick(2000)
  assert.deepEqual(h.status, [...throughConfirmation, target])
  assert.equal(h.last().run, current)
  assert.equal(h.last().namedStatusProof, null)
  assert.equal(h.last().result, null)
  assert.equal(currentSignal.aborted, false)
  currentResult.resolve(previewResult(current))
  await settle()
  assert.equal(h.last().result?.planId, current.planId)
  assert.equal(h.last().namedStatusProof, null)

  await h.tick(2000)
  assert.deepEqual(h.status, [...throughConfirmation, target, target])
  assert.deepEqual(h.results, [target, target])
  assert.deepEqual(h.last().namedStatusProof, { serial: 6, run: current, missing: null })
  assert.equal(h.updates.some(({ run, namedStatusProof, result }) => [run, namedStatusProof?.run, result]
    .some((value) => value?.planId === candidate.planId)), false)
  assert.equal(h.max(), 1)
})

test('R6 malformed status and incomplete named absence preserve the pending same-ID handoff', async (t) => {
  const discovery = { profileId: target.profileId }
  const oldRun = ready(4, { planId: 'plan-a' })
  const closed = { ...oldRun, state: 'closed', seq: 5 }
  const candidate = ready(3, { planId: 'plan-b' })
  const current = ready(1, { planId: 'plan-c' })
  const replies = [response(oldRun), response(closed), response(candidate),
    { ...response(candidate), protocol: 'wrong' }, { ...notFound, admissionState: 'unconsumed' },
    response(current), response(candidate)]
  const h = await harness({ status: (_, count) => replies[count - 1] ?? response(current) })
  t.after(h.observer.dispose)
  h.observer.watch(target, { discoverOnTerminal: true })
  await settle()
  await h.tick(2000)
  const throughMalformed = [target, target, discovery, target]
  assert.deepEqual(h.status, throughMalformed)
  assert.equal(h.last().connection, 'reconnecting')
  assert.equal(h.last().namedStatusProof, null)
  await h.tick(9999)
  assert.deepEqual(h.status, throughMalformed)
  await h.tick(1)
  assert.deepEqual(h.last().missing, { runId: target.runId, admissionState: 'unconsumed' })
  assert.equal(h.last().namedStatusProof, null)
  assert.equal(h.last().result, null)
  assert.deepEqual(h.results, [target])

  await h.tick(2000)
  assert.deepEqual(h.last().namedStatusProof, { serial: 6, run: current, missing: null })
  assert.equal(h.last().missing, null)
  await h.tick(2000)
  assert.deepEqual(h.status, [...throughMalformed, target, target, target])
  assert.equal(h.last().run, current)
  assert.equal(h.last().namedStatusProof, null)
  assert.equal(h.last().result?.planId, current.planId)
  assert.deepEqual(h.results, [target, target])
})

test('R6 anonymous cancellation preserves both advisory candidates until a named plan wins', async (t) => {
  const discovery = { profileId: target.profileId }
  const a = ready(8, { planId: 'plan-a' })
  const closedA = { ...a, state: 'closed', seq: 9 }
  const b = ready(4, { planId: 'plan-b', updatedAt: 10 })
  const cancelled = run(1, { state: 'cancelled', updatedAt: 11 })
  const c = ready(2, { planId: 'plan-c', updatedAt: 12 })
  for (const [confirmed, other] of [[c, b], [b, c]]) {
    await t.test('named ' + confirmed.planId, async (t) => {
      const probe = defer()
      const confirmation = defer()
      const delayedOther = { ...other, seq: 30 }
      const delayedA = { ...a, seq: 31 }
      const planlessPreview = { ...confirmed, planId: undefined, seq: 32 }
      const replies = [a, closedA, b, cancelled, probe.promise, confirmation.promise,
        delayedOther, delayedA, planlessPreview, confirmed]
      const h = await harness({ status: async (_, count) => response(await replies[count - 1]) })
      t.after(h.observer.dispose)
      h.observer.watch(target, { discoverOnTerminal: true })
      await settle()
      await h.tick(2000)
      const throughProbe = [target, target, discovery, target, discovery]
      assert.deepEqual(h.status, throughProbe)
      assert.equal(h.last().run, cancelled)
      assert.equal(h.last().checking, false)
      assert.deepEqual(h.last().namedStatusProof, { serial: 4, run: cancelled, missing: null })
      assert.equal(h.last().result, null)

      probe.resolve(c)
      await settle()
      assert.deepEqual(h.status, [...throughProbe, target])
      assert.equal(h.last().run, cancelled)
      assert.equal(h.last().namedStatusProof, null)
      assert.deepEqual(h.results, [target])
      assert.equal(h.observer.acceptStop(response({ ...c, state: 'closed', seq: 40 })), false)

      confirmation.resolve(confirmed)
      await settle()
      assert.deepEqual(h.last().namedStatusProof, { serial: 6, run: confirmed, missing: null })
      assert.equal(h.last().result?.planId, confirmed.planId)
      for (const stale of [delayedOther, delayedA, planlessPreview]) {
        await h.tick(2000)
        assert.equal(h.last().run, confirmed, `keep verified plan for seq ${stale.seq}`)
        assert.equal(h.last().namedStatusProof, null)
        assert.deepEqual(h.results, [target, target])
      }
      assert.equal(h.last().result, null, 'a missing plan still withdraws Result authority')
      assert.equal(h.last().connection, 'reconnecting')
      await h.tick(10000)
      assert.deepEqual(h.last().namedStatusProof, { serial: 10, run: confirmed, missing: null })
      assert.equal(h.last().result?.planId, confirmed.planId)
      assert.deepEqual(h.status, [...throughProbe, target, target, target, target, target])
      assert.equal(h.max(), 1)
    })
  }
})

test('R6 one identity probe can publish a planless terminal after a planless close', async (t) => {
  const discovery = { profileId: target.profileId }
  const oldRun = ready(8, { planId: 'plan-a' })
  const oldClose = ready(9, { state: 'closed' })
  const work = run(1, { updatedAt: 10 })
  for (const [state, staleReplies] of [['cancelled', []], ['failed', [oldClose]]]) {
    await t.test(state, async (t) => {
      const terminal = run(2, { state, updatedAt: 11 })
      const confirmation = defer()
      const replies = [oldRun, oldClose, work, ...staleReplies, confirmation.promise]
      const h = await harness({
        status: async (_, count) => count <= replies.length
          ? response(await replies[count - 1]) : { ok: false, code: 'not-json' },
      })
      t.after(h.observer.dispose)
      h.observer.watch(target, { discoverOnTerminal: true })
      await settle()
      assert.equal(h.last().result?.planId, oldRun.planId)
      await h.tick(2000)
      const throughProbe = [target, target, discovery, target]
      assert.deepEqual(h.status, throughProbe)
      assert.equal(h.last().run, oldClose)
      assert.equal(h.last().checking, true)
      assert.equal(h.last().namedStatusProof, null)
      assert.equal(h.last().result, null)
      if (staleReplies.length) {
        await h.tick(2000)
        assert.deepEqual(h.status, [...throughProbe, target])
        assert.equal(h.last().run, oldClose)
        assert.equal(h.last().checking, true)
        assert.equal(h.last().namedStatusProof, null)
      }

      confirmation.resolve(terminal)
      await settle()
      assert.equal(h.last().run, terminal)
      assert.equal(h.last().checking, false)
      assert.equal(h.last().statusError, null)
      assert.deepEqual(h.last().namedStatusProof, { serial: replies.length, run: terminal, missing: null })
      assert.equal(h.last().result, null)
      assert.equal(h.observer.acceptStop(response({ ...oldRun, state: 'closed', seq: 10 })), false)
      await h.tick(20000)
      assert.deepEqual(h.status, staleReplies.length ? [...throughProbe, target] : throughProbe)
      assert.deepEqual(h.results, [target])
      assert.equal(h.max(), 1)
    })
  }
})

test('R6 one identity probe can recover verified work or a settled receipt after a planless close', async (t) => {
  const discovery = { profileId: target.profileId }
  const a = ready(8, { planId: 'plan-a' })
  const b = ready(4, { planId: 'plan-b', updatedAt: 9 })
  const anonymousClose = ready(10, { state: 'closed' })
  const work = run(1, { updatedAt: 11 })
  const moreWork = run(12, { updatedAt: 12 })
  const settled = applied(5, { planId: b.planId, settling: false, updatedAt: 13 })
  const receipt = receiptFor(settled)
  receipt.receipt.planId = b.planId
  for (const [label, slot, confirmationRun] of [
    ['pre-preview running', run(3, { updatedAt: 11 }), work], ['settled success', settled, settled],
  ]) {
    await t.test(label, async (t) => {
      const confirmation = defer()
      const replies = [a, b, anonymousClose, slot, confirmation.promise, moreWork, settled]
      const h = await harness({
        status: async (_, count) => response(await replies[count - 1]),
        result: (_, count) => count === 1 ? previewResult(a) : count === 2 ? previewResult(b) : receipt,
      })
      t.after(h.observer.dispose)
      h.observer.watch(target)
      await settle()
      await h.tick(2000)
      assert.equal(h.last().result?.planId, b.planId)
      await h.tick(2000)
      const throughProbe = [target, target, target, discovery, target]
      assert.deepEqual(h.status, throughProbe)
      assert.equal(h.last().run, anonymousClose)
      assert.equal(h.last().namedStatusProof, null)
      assert.equal(h.last().result, null)
      assert.deepEqual(h.results, [target, target])

      confirmation.resolve(confirmationRun)
      await settle()
      if (confirmationRun === work) {
        assert.deepEqual(h.last().namedStatusProof, { serial: 5, run: work, missing: null })
        assert.equal(h.last().run, work)
        assert.equal(h.last().result, null)
        assert.equal(h.observer.acceptStop(response({ ...b, state: 'closed', seq: 20 })), false)
        await h.tick(2000)
        assert.deepEqual(h.last().namedStatusProof, { serial: 6, run: moreWork, missing: null })
        assert.equal(h.last().run.planId, undefined)
        assert.deepEqual(h.results, [target, target])
        await h.tick(2000)
      }
      assert.equal(h.last().run, settled)
      assert.deepEqual(h.last().namedStatusProof, { serial: confirmationRun === work ? 7 : 5, run: settled, missing: null })
      assert.deepEqual(h.updates.flatMap(({ result }) => result?.receipt ? [result.receipt] : []), [receipt.receipt])
      await h.tick(20000)
      assert.deepEqual(h.status, confirmationRun === work ? [...throughProbe, target, target] : throughProbe)
      assert.deepEqual(h.results, [target, target, target])
      assert.equal(h.max(), 1)
    })
  }
})

test('R6 a replayed anonymous close cannot stop polling after named work recovers', async (t) => {
  const discovery = { profileId: target.profileId }
  const original = ready(8, { planId: 'plan-a' })
  const oldClose = ready(9, { state: 'closed' })
  const current = run(1, { updatedAt: 10 })
  for (const terminal of [
    run(3, { state: 'cancelled', updatedAt: 11 }),
    run(3, { state: 'failed', updatedAt: 11, error: { code: 'organize-run-io', stage: 'summary' } }),
    { ...oldClose, updatedAt: 11 },
  ]) {
    await t.test(terminal.state, async (t) => {
      const replies = [original, oldClose, current, current, structuredClone(oldClose), terminal]
      const h = await harness({ status: (_, count) => response(replies[count - 1] ?? null) })
      t.after(h.observer.dispose)
      h.observer.watch(target)
      await settle()
      assert.equal(h.last().result?.planId, original.planId)
      await h.tick(2000)
      assert.deepEqual(h.status, [target, target, discovery, target])
      assert.equal(h.last().run, current)
      assert.equal(h.last().namedStatusProof?.run, current)
      assert.equal(h.last().result, null)
      const currentProof = h.last().namedStatusProof
      const recovered = h.updates.length

      await h.tick(2000)
      assert.equal(h.last().run, current)
      assert.equal(h.last().namedStatusProof, currentProof, 'the known duplicate neither revokes nor renews current proof')
      assert.equal(h.last().checking, false)
      assert.equal(h.last().statusError, null)
      await h.tick(2000)
      assert.equal(h.last().run, terminal)
      assert.deepEqual(h.last().namedStatusProof, { serial: 6, run: terminal, missing: null })
      assert.ok(h.updates.slice(recovered).every(({ run }) => run === current || run === terminal))
      await h.tick(20000)
      assert.deepEqual(h.status, [target, target, discovery, target, target, target])
      assert.deepEqual(h.results, [target])
      assert.equal(h.max(), 1)
    })
  }
})

test('R6 anonymous close replay memory follows the observed host epoch', async (t) => {
  const original = ready(8, { planId: 'plan-a' })
  const oldClose = ready(9, { state: 'closed' })
  const current = run(1, { updatedAt: 10 })
  const restarted = { ...current, hostEpoch: 'host-b' }
  const ownClose = { ...oldClose, hostEpoch: restarted.hostEpoch }
  const replies = [original, oldClose, current, current, restarted, ownClose]
  const h = await harness({ status: (_, count) => response(replies[count - 1] ?? null) })
  t.after(h.observer.dispose)
  h.observer.watch(target)
  await settle()
  await h.tick(2000)
  assert.equal(h.last().run, current)
  await h.tick(2000)
  assert.equal(h.last().namedStatusProof?.run, restarted)
  await h.tick(2000)
  assert.equal(h.last().run, ownClose)
  assert.deepEqual(h.last().namedStatusProof, { serial: 6, run: ownClose, missing: null })
  await h.tick(20000)
  assert.deepEqual(h.status, [target, target, { profileId: target.profileId }, target, target, target])
})

test('R6 Cancel ACK identity and display order are independent in ordinary and recovered work', async (t) => {
  const current = run(1, { acceptedAt: 10, updatedAt: 10 })
  const oldPlan = ready(8, { planId: 'plan-a', acceptedAt: 1 })
  const oldClose = ready(9, { state: 'closed', acceptedAt: 1 })
  const ack = { ...current, seq: 2, state: 'cancelled', updatedAt: 11 }
  const newer = { ...current, seq: 3, state: 'cancelling', updatedAt: 12 }
  const terminal = { ...ack, seq: 4, updatedAt: 13 }
  const identities = [
    ['current planless', ack, true],
    ['foreign plan', { ...ack, planId: 'plan-a' }, false],
    ['foreign planless admission', { ...ack, acceptedAt: oldPlan.acceptedAt }, false],
  ]

  for (const mode of ['ordinary', 'recovered']) {
    for (const first of ['ACK', 'named Status']) {
      for (const [identity, reply, accepted] of identities) {
        await t.test(`${mode} / ${first} first / ${identity}`, async (t) => {
          const replies = mode === 'recovered' ? [oldPlan, oldClose, current, current] : [current]
          const h = await harness({ status: (_, count) => response(replies[count - 1] ?? null) })
          t.after(h.observer.dispose)
          h.observer.watch(target)
          await settle()
          if (mode === 'recovered') await h.tick(2000)
          assert.equal(h.last().run, current)
          const intent = h.observer.captureCancel()
          assert.ok(intent)
          if (first === 'named Status') {
            replies.push(newer)
            await h.tick(2000)
            assert.equal(h.last().namedStatusProof?.run, newer)
          }
          const beforeAck = h.last()
          assert.equal(h.observer.acceptStop(response(reply)), false, 'a standalone ACK cannot act for the confirmed Cancel')
          assert.equal(intent.accept(response(reply)), accepted)
          if (mode === 'ordinary' && first === 'ACK' && accepted) {
            assert.equal(h.last().run, ack)
            assert.equal(h.last().namedStatusProof, null)
          } else {
            assert.equal(h.last(), beforeAck, 'the reply neither replaces the snapshot nor consumes named proof')
            replies.push(terminal)
            await h.tick(2000)
            assert.equal(h.last().namedStatusProof?.run, terminal)
          }
        })
      }
    }
  }
})

test('R6 a reused planless run needs named Cancel authority after a closed named miss', async (t) => {
  const a = run(8, { acceptedAt: 1 })
  const b = run(1, { acceptedAt: 10, updatedAt: 10 })
  const cancelled = { ...b, seq: 2, state: 'cancelled', updatedAt: 11 }
  const discovery = { profileId: target.profileId }
  const replies = [response(a), notFound, response(b), response(b), response(cancelled)]
  const h = await harness({ status: (_, count) => replies[count - 1] })
  t.after(h.observer.dispose)
  h.observer.watch(target, { discoverOnTerminal: true })
  await settle()
  await h.tick(2000)
  assert.deepEqual(h.status, [target, target, discovery])
  assert.equal(h.last().run, b)
  assert.equal(h.last().namedStatusProof, null)
  assert.equal(h.observer.canCancel(), false)
  assert.equal(h.observer.captureCancel(), null)

  await h.tick(2000)
  const confirmed = h.last()
  assert.equal(confirmed.namedStatusProof?.run, b)
  const cancel = h.observer.captureCancel()
  assert.ok(cancel)
  assert.equal(cancel.accept(response(cancelled)), true)
  assert.equal(h.last(), confirmed)
  await h.tick(2000)
  assert.equal(h.last().namedStatusProof?.run, cancelled)
})

test('R6 an unverified named read leaves even an exact ordinary Cancel ACK waiting for named authority', async (t) => {
  const current = run(10, { acceptedAt: 10 })
  const older = run(1, { acceptedAt: 1 })
  const ack = { ...current, seq: 11, state: 'cancelled', updatedAt: 11 }
  const replies = [current, older, ack]
  const h = await harness({ status: (_, count) => response(replies[count - 1]) })
  t.after(h.observer.dispose)
  h.observer.watch(target)
  await settle()
  const cancel = h.observer.captureCancel()
  assert.ok(cancel)
  await h.tick(2000)
  const unverified = h.last()
  assert.equal(unverified.run, current)
  assert.equal(unverified.namedStatusProof, null)
  assert.equal(cancel.accept(response(ack)), true)
  assert.equal(h.last(), unverified)
  await h.tick(2000)
  assert.equal(h.last().namedStatusProof?.run, ack)
})

test('R6 a current pre-preview Cancel ACK waits for named status after identity recovery', async (t) => {
  const original = ready(8, { planId: 'plan-a', acceptedAt: 1 })
  const oldClose = ready(9, { state: 'closed', acceptedAt: 1 })
  const current = run(1, { acceptedAt: 10, updatedAt: 10 })
  const cancelling = run(2, { state: 'cancelling', acceptedAt: 10, updatedAt: 11 })
  const cancelled = run(3, { state: 'cancelled', acceptedAt: 10, updatedAt: 12 })
  const replies = [original, oldClose, current, current, cancelling, cancelled]
  const h = await harness({ status: (_, count) => response(structuredClone(replies[count - 1] ?? null)) })
  t.after(h.observer.dispose)
  h.observer.watch(target)
  await settle()
  await h.tick(2000)
  assert.deepEqual(h.last().namedStatusProof?.run, current)
  const published = h.last()
  const cancel = h.observer.captureCancel()
  assert.ok(cancel)
  for (const stale of [oldClose, { ...oldClose, planId: original.planId }, { ...cancelling, acceptedAt: 1 }]) {
    assert.equal(cancel.accept(response(stale)), false)
    assert.equal(h.last(), published)
  }

  for (const ack of [cancelling, cancelled]) {
    assert.equal(h.observer.acceptStop(response(ack)), false, 'a standalone ACK owns no confirmed Cancel')
    assert.equal(cancel.accept(response(ack)), true)
    assert.equal(h.last(), published, 'an ACK cannot publish progress, a terminal, or a new named proof')
  }
  assert.equal(h.observer.refresh(), 4)
  await settle()
  assert.deepEqual(h.last().namedStatusProof, { serial: 5, run: cancelling, missing: null })
  assert.deepEqual(h.last().run, cancelling)
  const namedCancelling = h.last()
  assert.equal(cancel.accept(response(structuredClone(cancelling))), true)
  assert.equal(h.last(), namedCancelling, 'a late ACK preserves the named status and proof')
  await h.tick(2000)
  assert.deepEqual(h.last().namedStatusProof, { serial: 6, run: cancelled, missing: null })
  assert.deepEqual(h.last().run, cancelled)
  assert.deepEqual(h.status, [target, target, { profileId: target.profileId }, target, target, target])
})
