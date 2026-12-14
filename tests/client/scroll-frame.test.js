/**
 * Dialog scrollbar frame coalescing (0.4.0-beta.66 v8, spec §14.2.2).
 *
 * Two contracts: the mount measurement is synchronous (the thumb must exist on
 * the first paint) and every later scroll/resize/ResizeObserver notification is
 * coalesced into one recomputation per frame; the thumb's own drag stays
 * synchronous. The same-value bail keeps a stationary thumb from re-rendering
 * the dialog.
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { computeScrollBar, createScrollUpdateScheduler, mountScrollTracking } from '../../src/client/dialog-frame.js'
import { createFrameBatch } from '../../src/client/frame-batch.js'
import { perfReset, perfSnapshot } from '../../src/client/perf.js'

/** Manual rAF queue: `run()` executes exactly the frames armed so far. */
const makeFrames = () => {
  const queue = new Map()
  let nextId = 0
  return {
    requestFrame(callback) {
      nextId += 1
      queue.set(nextId, callback)
      return nextId
    },
    cancelFrame(id) {
      queue.delete(id)
    },
    run() {
      const callbacks = [...queue.values()]
      queue.clear()
      for (const callback of callbacks) callback()
    },
    armed: () => queue.size,
  }
}

/** Fake `setBar` with React's functional-update bail: an identical value skips. */
const makeBarState = () => {
  let bar = null
  let renders = 0
  return {
    setBar(update) {
      const next = typeof update === 'function' ? update(bar) : update
      if (next === bar) return
      bar = next
      renders += 1
    },
    get bar() {
      return bar
    },
    renders: () => renders,
  }
}

/** Elements/windows for the mount contract: listener registries + timer queue. */
const makeMountHarness = () => {
  const elementListeners = new Map()
  const windowListeners = new Map()
  const timers = new Map()
  const clearedTimers = []
  const observers = []
  let nextTimer = 0
  const register = (registry) => (type, listener) => {
    const list = registry.get(type) ?? []
    list.push(listener)
    registry.set(type, list)
  }
  const unregister = (registry) => (type, listener) => {
    const list = registry.get(type) ?? []
    const index = list.indexOf(listener)
    if (index !== -1) list.splice(index, 1)
  }
  const element = {
    scrollHeight: 900,
    clientHeight: 300,
    scrollTop: 0,
    addEventListener: register(elementListeners),
    removeEventListener: unregister(elementListeners),
  }
  const win = {
    addEventListener: register(windowListeners),
    removeEventListener: unregister(windowListeners),
    setTimeout(callback) {
      nextTimer += 1
      timers.set(nextTimer, callback)
      return nextTimer
    },
    clearTimeout(id) {
      clearedTimers.push(id)
      timers.delete(id)
    },
    ResizeObserver: class {
      constructor(callback) {
        this.callback = callback
        this.disconnected = false
        observers.push(this)
      }
      observe(target) {
        this.target = target
      }
      disconnect() {
        this.disconnected = true
      }
    },
  }
  return {
    element,
    win,
    observers,
    clearedTimers,
    emitElement(type) {
      for (const listener of [...(elementListeners.get(type) ?? [])]) listener()
    },
    emitWindow(type) {
      for (const listener of [...(windowListeners.get(type) ?? [])]) listener()
    },
    runOnlyTimer() {
      const entries = [...timers.entries()]
      timers.clear()
      for (const [, callback] of entries) callback()
    },
    timerCount: () => timers.size,
  }
}

test('the thumb math matches the scroller box', () => {
  const state = makeBarState()
  computeScrollBar({ element: { scrollHeight: 1000, clientHeight: 400, scrollTop: 300 }, setBar: state.setBar })
  // rail = 400 - 12 = 388, thumb = round(388 * 400 / 1000) = 155,
  // travel = 233, top = round(300 / 600 * 233) = 117.
  assert.deepEqual(state.bar, { height: 155, top: 117 })
  assert.equal(state.renders(), 1)
})

test('a stationary thumb bails out of the React update', () => {
  const state = makeBarState()
  const element = { scrollHeight: 1000, clientHeight: 400, scrollTop: 300 }
  computeScrollBar({ element, setBar: state.setBar })
  assert.equal(state.renders(), 1)
  computeScrollBar({ element, setBar: state.setBar })
  assert.equal(state.renders(), 1, 'the same height/top returns the previous state object')
  element.scrollTop = 330
  computeScrollBar({ element, setBar: state.setBar })
  assert.equal(state.renders(), 2, 'a moved thumb does re-render')
})

test('a missing scroller or non-scrollable content clears the bar', () => {
  const state = makeBarState()
  const element = { scrollHeight: 1000, clientHeight: 400, scrollTop: 0 }
  computeScrollBar({ element, setBar: state.setBar })
  assert.deepEqual(state.bar, { height: 155, top: 0 })
  computeScrollBar({ element: null, setBar: state.setBar })
  assert.equal(state.bar, null, 'unmounted scroller clears the bar')
  computeScrollBar({ element: { scrollHeight: 400, clientHeight: 400, scrollTop: 0 }, setBar: state.setBar })
  assert.equal(state.bar, null, 'content that fits keeps the bar hidden')
})

test('every recomputation is counted as scrollArea:update', () => {
  // The `.66` release build ships with capture off; this case opts in.
  globalThis.__DSG_PERF__ = true
  perfReset()
  try {
    const state = makeBarState()
    const element = { scrollHeight: 1000, clientHeight: 400, scrollTop: 300 }
    computeScrollBar({ element, setBar: state.setBar })
    computeScrollBar({ element: null, setBar: state.setBar })
    assert.equal(perfSnapshot().counters['scrollArea:update'], 2)
  } finally {
    delete globalThis.__DSG_PERF__
    perfReset()
  }
})

test('a burst of notifications recomputes once per frame', () => {
  const frames = makeFrames()
  let computes = 0
  const scheduler = createScrollUpdateScheduler({ batch: createFrameBatch(frames), compute: () => { computes += 1 } })
  scheduler.schedule()
  scheduler.schedule()
  scheduler.schedule()
  assert.equal(computes, 0, 'nothing runs before the frame')
  assert.equal(frames.armed(), 1, 'three notifications share one frame')
  frames.run()
  assert.equal(computes, 1)
  scheduler.now()
  assert.equal(computes, 2, 'now() is the synchronous path (mount, thumb drag)')
})

test('every applied frame is counted as scrollArea:frame; now() is not', () => {
  // The `.66` release build ships with capture off; this case opts in.
  globalThis.__DSG_PERF__ = true
  perfReset()
  try {
    const frames = makeFrames()
    let computes = 0
    const scheduler = createScrollUpdateScheduler({ batch: createFrameBatch(frames), compute: () => { computes += 1 } })
    scheduler.schedule()
    scheduler.schedule()
    frames.run()
    assert.equal(perfSnapshot().counters['scrollArea:frame'], 1)
    scheduler.now()
    assert.equal(perfSnapshot().counters['scrollArea:frame'], 1, 'the synchronous path is not a frame')
    assert.equal(computes, 2)
  } finally {
    delete globalThis.__DSG_PERF__
    perfReset()
  }
})

test('cancel drops the pending recomputation', () => {
  const frames = makeFrames()
  let computes = 0
  const scheduler = createScrollUpdateScheduler({ batch: createFrameBatch(frames), compute: () => { computes += 1 } })
  scheduler.schedule()
  scheduler.cancel()
  assert.equal(frames.armed(), 0)
  frames.run()
  assert.equal(computes, 0)
})

test('mount measures synchronously, then coalesces every later notification', () => {
  const frames = makeFrames()
  const harness = makeMountHarness()
  const counts = { sync: 0, framed: 0 }
  const computeNow = () => { counts.sync += 1 }
  const scheduler = createScrollUpdateScheduler({
    batch: createFrameBatch(frames),
    compute: () => { counts.framed += 1 },
  })
  const cleanup = mountScrollTracking({ element: harness.element, scheduler, computeNow, win: harness.win })
  assert.equal(counts.sync, 1, 'the mount measurement is synchronous (first paint has a thumb)')
  assert.equal(frames.armed(), 1, 'the post-layout second pass goes through the frame')

  // Scroll notifications are coalesced, never synchronous.
  harness.emitElement('scroll')
  harness.emitElement('scroll')
  harness.emitElement('scroll')
  assert.equal(counts.sync, 1, 'scroll must not run the synchronous mount path')
  assert.equal(frames.armed(), 1, 'three scroll notifications share one frame')
  frames.run()
  assert.equal(counts.framed, 1)

  // The ResizeObserver callback is the same coalesced path.
  assert.equal(harness.observers.length, 1)
  assert.equal(harness.observers[0].target, harness.element)
  harness.observers[0].callback()
  harness.observers[0].callback()
  assert.equal(frames.armed(), 1)
  frames.run()
  assert.equal(counts.framed, 2)

  // The delayed second pass is a direct measure, not a queued frame.
  assert.equal(harness.timerCount(), 1)
  assert.equal(frames.armed(), 0)
  harness.runOnlyTimer()
  assert.equal(counts.sync, 2)

  cleanup()
  assert.equal(frames.armed(), 0, 'unmount cancels the pending frame')
  assert.deepEqual(harness.clearedTimers, [1])
  assert.equal(harness.observers[0].disconnected, true)
  harness.emitElement('scroll')
  harness.emitWindow('resize')
  assert.equal(frames.armed(), 0, 'removed listeners cannot arm a frame')
})

// --- thumb geometry boundaries, drag/scroll races, and unmount cleanup -----

test('thumb geometry enforces the 20px minimum height, near-fit threshold, and zero-rail clamp', () => {
  const state = makeBarState()

  // Near-fit (max <= 1) hides the thumb to avoid 1px subpixel jitter; max === 2 shows it.
  computeScrollBar({ element: { scrollHeight: 401, clientHeight: 400, scrollTop: 0 }, setBar: state.setBar })
  assert.equal(state.bar, null, '1px overflow stays hidden')
  computeScrollBar({ element: { scrollHeight: 402, clientHeight: 400, scrollTop: 0 }, setBar: state.setBar })
  assert.ok(state.bar !== null && state.bar.height > 0, '2px overflow reveals the thumb')

  // Extreme scrollHeight clamps thumb height to the 20px minimum floor at top and bottom.
  computeScrollBar({ element: { scrollHeight: 100_000, clientHeight: 200, scrollTop: 0 }, setBar: state.setBar })
  assert.deepEqual(state.bar, { height: 20, top: 0 })
  computeScrollBar({ element: { scrollHeight: 100_000, clientHeight: 200, scrollTop: 99_800 }, setBar: state.setBar })
  // railHeight = 200 - 12 = 188, travel = 188 - 20 = 168.
  assert.deepEqual(state.bar, { height: 20, top: 168 })

  // Very short viewport (clientHeight < 12) clamps railHeight to 0 and top to 0 without NaN or negatives.
  computeScrollBar({ element: { scrollHeight: 100, clientHeight: 8, scrollTop: 50 }, setBar: state.setBar })
  assert.deepEqual(state.bar, { height: 20, top: 0 })
})

test('computeScrollBar passes a functional updater that preserves object identity on unchanged geometry', () => {
  const updaters = []
  let current = null
  const setBar = (update) => {
    updaters.push(update)
    current = typeof update === 'function' ? update(current) : update
  }
  const element = { scrollHeight: 1000, clientHeight: 400, scrollTop: 300 }
  computeScrollBar({ element, setBar })
  assert.equal(typeof updaters[0], 'function', 'scrollable geometry uses a functional state updater')
  const firstRef = current

  // Same geometry returns the exact previous reference so React bails out of re-rendering.
  computeScrollBar({ element, setBar })
  assert.equal(typeof updaters[1], 'function')
  assert.equal(updaters[1](firstRef), firstRef, 'identical height/top returns the exact previous object')

  // Changing scrollTop returns a fresh object with the updated top.
  element.scrollTop = 450
  computeScrollBar({ element, setBar })
  const movedRef = updaters[2](firstRef)
  assert.notEqual(movedRef, firstRef)
  assert.equal(movedRef.height, firstRef.height)
  assert.ok(movedRef.top > firstRef.top)
})

test('synchronous thumb drag racing with a queued scroll event settles without redundant renders', () => {
  const frames = makeFrames()
  const state = makeBarState()
  const element = { scrollHeight: 1000, clientHeight: 400, scrollTop: 0 }
  const compute = () => computeScrollBar({ element, setBar: state.setBar })
  const scheduler = createScrollUpdateScheduler({ batch: createFrameBatch(frames), compute })

  // Initial synchronous mount measurement.
  scheduler.now()
  assert.deepEqual(state.bar, { height: 155, top: 0 })
  assert.equal(state.renders(), 1)

  // Native scroll event queues a frame, then thumb drag synchronously moves scrollTop and calls now().
  element.scrollTop = 150
  scheduler.schedule()
  assert.equal(frames.armed(), 1)
  element.scrollTop = 300
  scheduler.now()
  assert.deepEqual(state.bar, { height: 155, top: 117 })
  assert.equal(state.renders(), 2, 'thumb drag updates synchronously')

  // When the queued scroll frame fires for the already-applied scrollTop, the same-value bail skips render.
  frames.run()
  assert.deepEqual(state.bar, { height: 155, top: 117 })
  assert.equal(state.renders(), 2, 'queued frame does not cause an extra render after synchronous drag')
})

test('mountScrollTracking measures synchronously before scheduling, tolerates minimal hosts, and cancels on unmount', () => {
  const order = []
  const frames = makeFrames()
  const harness = makeMountHarness()
  const scheduler = createScrollUpdateScheduler({
    batch: createFrameBatch(frames),
    compute: () => order.push('frame'),
  })
  const trackedScheduler = {
    now: scheduler.now,
    schedule: () => {
      order.push('schedule')
      scheduler.schedule()
    },
    cancel: () => {
      order.push('cancel')
      scheduler.cancel()
    },
  }
  const cleanup = mountScrollTracking({
    element: harness.element,
    scheduler: trackedScheduler,
    computeNow: () => order.push('computeNow'),
    win: harness.win,
  })
  assert.deepEqual(order, ['computeNow', 'schedule'], 'first paint measures synchronously before arming a frame')

  // Unmount mid-frame cancels both the armed rAF and the 50ms post-mount timer.
  harness.emitElement('scroll')
  assert.equal(frames.armed(), 1)
  assert.equal(harness.timerCount(), 1)
  cleanup()
  assert.equal(frames.armed(), 0)
  assert.equal(harness.timerCount(), 0)
  assert.equal(order[order.length - 1], 'cancel')
  frames.run()
  assert.equal(order.includes('frame'), false, 'cancelled frame never executes after unmount')

  // Minimal host without ResizeObserver or setTimeout mounts and cleans up safely.
  const minimalListeners = []
  const minimalElement = {
    scrollHeight: 600,
    clientHeight: 300,
    scrollTop: 0,
    addEventListener: (type, fn) => minimalListeners.push({ type, fn }),
    removeEventListener: (type, fn) => {
      const idx = minimalListeners.findIndex((item) => item.type === type && item.fn === fn)
      if (idx !== -1) minimalListeners.splice(idx, 1)
    },
  }
  let minimalSyncs = 0
  const minimalCleanup = mountScrollTracking({
    element: minimalElement,
    scheduler,
    computeNow: () => { minimalSyncs += 1 },
    win: {},
  })
  assert.equal(minimalSyncs, 1)
  assert.equal(minimalListeners.length, 1)
  minimalCleanup()
  assert.equal(minimalListeners.length, 0)
  assert.equal(frames.armed(), 0)
})

test('createFrameBatch handles last-wins replacement, flush, cancel, and ignores non-functions', () => {
  const frames = makeFrames()
  const batch = createFrameBatch(frames)
  const calls = []

  batch.schedule(null)
  batch.schedule('not-a-function')
  assert.equal(batch.pending(), false)
  assert.equal(frames.armed(), 0)

  batch.schedule(() => calls.push('first'))
  batch.schedule(() => calls.push('second'))
  assert.equal(batch.pending(), true)
  assert.equal(frames.armed(), 1)
  batch.flush()
  assert.deepEqual(calls, ['second'], 'flush runs only the newest callback and drops the frame')
  assert.equal(batch.pending(), false)
  assert.equal(frames.armed(), 0)
  frames.run()
  assert.deepEqual(calls, ['second'])

  batch.schedule(() => calls.push('dropped'))
  batch.cancel()
  assert.equal(batch.pending(), false)
  frames.run()
  assert.deepEqual(calls, ['second'])
})
