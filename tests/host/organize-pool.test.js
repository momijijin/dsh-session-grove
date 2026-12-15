import assert from 'node:assert/strict'
import test from 'node:test'
import { setImmediate as turn } from 'node:timers/promises'
import { runConcurrentPool } from '../../src/host/organize-pool.js'

test('runConcurrentPool enforces concurrency bound, preserves result order, and tracks live inFlight', async () => {
  const items = [0, 1, 2, 3, 4, 5, 6, 7]
  const gates = items.map(() => Promise.withResolvers())
  const started = []
  let active = 0
  let peak = 0
  const inFlightTrace = []
  const deltaSum = { total: 0 }
  const settledInFlight = []

  const promise = runConcurrentPool(
    items,
    {
      concurrency: 3,
      onInFlight: (count) => {
        inFlightTrace.push(count)
      },
      onActive: (delta, count) => {
        deltaSum.total += delta
        assert.equal(count, inFlightTrace.length === 0 ? 1 : count)
      },
      onResult: (value, { index }) => {
        // inFlight must already have been decremented before onResult runs.
        settledInFlight.push({ index, inFlightAtResult: inFlightTrace.at(-1) })
        return value
      },
    },
    async (item, { workIndex, workTotal }) => {
      assert.equal(workIndex, item + 1)
      assert.equal(workTotal, items.length)
      started.push(item)
      active += 1
      peak = Math.max(peak, active)
      if (started.length === 3) {
        // Release in reverse order so later items finish ahead of earlier ones.
        for (let i = items.length - 1; i >= 0; i -= 1) gates[i].resolve()
      }
      try {
        await gates[item].promise
        return `result-${item}`
      } finally {
        active -= 1
      }
    },
  )

  const results = await promise
  assert.equal(peak, 3)
  assert.deepEqual(results, items.map((n) => `result-${n}`))
  assert.equal(Math.max(...inFlightTrace), 3)
  assert.equal(Math.min(...inFlightTrace), 0)
  assert.equal(inFlightTrace.at(-1), 0)
  assert.equal(deltaSum.total, 0)
  // On the final settled item, inFlight was already 0 when onResult ran.
  assert.equal(settledInFlight.at(-1).inFlightAtResult, 0)
})

test('runConcurrentPool aborts siblings immediately on worker failure, joins in-flight work, and skips queued items', async () => {
  const siblingEntered = Promise.withResolvers()
  const siblingRelease = Promise.withResolvers()
  let siblingAborted = false
  let siblingSettled = false
  const started = []
  const inFlightTrace = []
  const boom = new Error('worker-0-boom')

  let poolSettled = false
  const run = runConcurrentPool(
    ['a', 'b', 'c', 'd'],
    {
      concurrency: 2,
      onInFlight: (count) => inFlightTrace.push(count),
    },
    async (item, { signal }) => {
      started.push(item)
      if (item === 'a') {
        await siblingEntered.promise
        throw boom
      }
      if (item === 'b') {
        siblingEntered.resolve()
        signal.addEventListener('abort', () => { siblingAborted = true }, { once: true })
        await siblingRelease.promise
        siblingSettled = true
        return 'b-late'
      }
      throw new Error(`unexpected queued item ${item}`)
    },
  ).finally(() => { poolSettled = true })

  await siblingEntered.promise
  await turn()
  await turn()
  assert.equal(siblingAborted, true, 'sibling AbortSignal must fire immediately after worker failure')
  assert.equal(poolSettled, false, 'pool must wait for in-flight sibling to settle before rejecting')
  assert.equal(inFlightTrace.at(-1), 1, 'only sibling remains inFlight while draining')

  siblingRelease.resolve()
  await assert.rejects(run, (error) => error === boom)
  assert.equal(siblingSettled, true)
  assert.deepEqual(started, ['a', 'b'])
  assert.equal(inFlightTrace.at(-1), 0, 'inFlight must return to 0 on rejection')
})

test('runConcurrentPool respects external pre-aborted and mid-run aborted signals with unmodified reason', async () => {
  const preReason = new DOMException('already-stopped', 'AbortError')
  let called = 0
  const preTrace = []
  await assert.rejects(
    runConcurrentPool(
      [1, 2, 3],
      { concurrency: 2, signal: AbortSignal.abort(preReason), onInFlight: (n) => preTrace.push(n) },
      async () => { called += 1 },
    ),
    (error) => error === preReason,
  )
  assert.equal(called, 0)
  assert.deepEqual(preTrace, [])

  const controller = new AbortController()
  const midReason = new DOMException('mid-stop', 'AbortError')
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  const midTrace = []
  let observedAbort = false

  const run = runConcurrentPool(
    [0, 1, 2, 3],
    { concurrency: 2, signal: controller.signal, onInFlight: (n) => midTrace.push(n) },
    async (item, { signal }) => {
      if (item === 0) {
        entered.resolve()
        signal.addEventListener('abort', () => { observedAbort = true }, { once: true })
        await release.promise
        throw new Error('secondary-worker-error')
      }
      await release.promise
      return item
    },
  )

  await entered.promise
  controller.abort(midReason)
  assert.equal(observedAbort, true)
  release.resolve()

  await assert.rejects(run, (error) => error === midReason)
  assert.equal(midTrace.at(-1), 0)
})

test('runConcurrentPool supports recoverable onError continue and mapAbortError transformation', async () => {
  const skipped = []
  const out = await runConcurrentPool(
    [10, 20, 30, 40],
    {
      concurrency: 2,
      onError: (error, { item }) => {
        skipped.push([item, error.message])
        return 'continue'
      },
    },
    async (item) => {
      await turn()
      if (item === 20) throw new Error('soft-fail')
      return item * 2
    },
  )
  assert.deepEqual(skipped, [[20, 'soft-fail']])
  assert.deepEqual(out, [20, undefined, 60, 80])

  const wrapped = new Error('wrapped-fatal')
  await assert.rejects(
    runConcurrentPool(
      ['x', 'y'],
      {
        concurrency: 2,
        onError: (error, { abort }) => { abort(error) },
        mapAbortError: (reason) => Object.assign(wrapped, { cause: reason }),
      },
      async (item) => {
        if (item === 'x') throw new Error('inner')
        return 'ok'
      },
    ),
    (error) => error === wrapped && error.cause?.message === 'inner',
  )
})

test('runConcurrentPool handles empty inputs and clamps invalid concurrency values safely', async () => {
  const trace = []
  let runs = 0
  assert.deepEqual(
    await runConcurrentPool([], { concurrency: 4, onInFlight: (n) => trace.push(n) }, async () => { runs += 1 }),
    [],
  )
  assert.equal(runs, 0)
  assert.deepEqual(trace, [])

  for (const badConcurrency of [0, -3, NaN, undefined]) {
    let active = 0
    let peak = 0
    const res = await runConcurrentPool(
      ['a', 'b', 'c'],
      { concurrency: badConcurrency },
      async (item) => {
        active += 1
        peak = Math.max(peak, active)
        await turn()
        active -= 1
        return item.toUpperCase()
      },
    )
    assert.equal(peak, 1)
    assert.deepEqual(res, ['A', 'B', 'C'])
  }
})
