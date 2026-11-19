import test from 'node:test'
import assert from 'node:assert/strict'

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
const response = (value) => ({ ok: true, status: 200, run: value })
const notFound = { ok: false, status: 404, code: 'organize-run-not-found', admissionState: 'closed' }
const ready = (seq, extra = {}) => run(seq, { state: 'ready', stage: 'preview', expiresAt: 900000, ...extra })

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
        return overrides.result?.(input, results.length, options) ?? { ok: true, runId: input.runId, planId: 'preview' }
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
    connectivity: {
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
  old.resolve({ ok: true, runId: target.runId, planId: 'old-plan' })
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

test('T5 round 2: a hanging result aborts, backs off, and retrieves exactly one preview', async () => {
  let first
  const h = await harness({ status: () => response(ready(1)), result: (input, n, options) => {
    if (n > 1) return { ok: true, runId: input.runId, planId: 'retrieved' }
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
    if (n > 1) return { ok: true, runId: input.runId, planId: 'retrieved' }
    first = options?.signal
    return new Promise((resolve) => { settleFirst = () => resolve({ ok: true, runId: input.runId, planId: 'stale' }) })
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
  pending.resolve({ ok: true, runId: target.runId, planId: 'late' })
  await h.tick(20000)
  assert.equal(h.updates.length, count)
  assert.equal(h.status.length, 1)
  h.observer.dispose()
})
