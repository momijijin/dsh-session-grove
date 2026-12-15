import test from 'node:test'
import assert from 'node:assert/strict'
import { register } from 'node:module'

// The hook module imports the host React peer at top level. Map it to the test
// stub before the dynamic import below (same loader the resize-handle test uses).
register(new URL('../support/react-loader.mjs', import.meta.url))

const { applyWidthWriteTo, createWidthWriteScheduler, useGroupsSidebarWidth } = await import(
  '../../src/client/groups-view-width.js'
)
const {
  SIDEBAR_WIDTH_DEFAULT,
  SIDEBAR_WIDTH_KEY,
  clampSidebarWidth,
  readSidebarWidth,
} = await import('../../src/client/sidebar-width.js')
const { buildRecord, perfReset } = await import('../../src/client/perf.js')

/**
 * Fake clock + rAF harness for the pure scheduler. `apply` records writes and
 * returns the clock value at which the controller write started; the frame
 * callback then measures the next rAF start (the write-frame cost).
 */
const createHarness = ({ apply } = {}) => {
  const clock = { now: 0 }
  const frames = new Map()
  const writes = []
  let nextFrameId = 0
  const scheduler = createWidthWriteScheduler({
    apply:
      apply ??
      ((next, viewport) => {
        writes.push({ next, viewport })
        return clock.now
      }),
    now: () => clock.now,
    requestFrame: (callback) => {
      nextFrameId += 1
      frames.set(nextFrameId, callback)
      return nextFrameId
    },
    cancelFrame: (id) => {
      frames.delete(id)
    },
  })
  const runFrames = () => {
    const pending = [...frames.values()]
    frames.clear()
    for (const callback of pending) callback()
  }
  return { clock, frames, writes, scheduler, runFrames }
}

test('preview applies immediately and the interval follows the measured write-frame EMA', () => {
  const harness = createHarness()
  assert.equal(harness.scheduler.preview(400), true)
  assert.deepEqual(harness.writes, [{ next: 400, viewport: undefined }])

  harness.clock.now = 20
  assert.equal(harness.scheduler.preview(410), false, 'the first write uses the 32ms floor')
  assert.equal(harness.writes.length, 1, 'a preview inside the interval never writes the variable')

  // The next rAF start is 70ms after the controller write: one write frame is
  // 70ms, so the interval becomes max(32, 1.5 * 70) = 105ms.
  harness.clock.now = 70
  harness.runFrames()
  assert.equal(harness.scheduler.emaMs(), 70)
  assert.equal(harness.scheduler.intervalMs(), 105)

  harness.clock.now = 100
  assert.equal(harness.scheduler.preview(420), false, '100ms < the EMA-derived 105ms')
  harness.clock.now = 106
  assert.equal(harness.scheduler.preview(430), true)
  assert.deepEqual(harness.writes.map(({ next }) => next), [400, 430])

  // A second 54ms write frame moves the EMA to 70*0.7 + 54*0.3 = 65.2.
  harness.clock.now = 160
  harness.runFrames()
  assert.ok(Math.abs(harness.scheduler.emaMs() - 65.2) < 1e-9, 'EMA alpha is 0.3')
  harness.scheduler.dispose()
})

test('commit writes unconditionally and restarts the pacing window', () => {
  const harness = createHarness()
  assert.equal(harness.scheduler.preview(400), true)

  harness.clock.now = 10
  assert.equal(harness.scheduler.preview(410), false, 'the preview is inside the interval')
  harness.clock.now = 11
  assert.equal(harness.scheduler.commit(410, 1200), true, 'commit bypasses the interval')
  assert.deepEqual(harness.writes, [
    { next: 400, viewport: undefined },
    { next: 410, viewport: 1200 },
  ])

  harness.clock.now = 20
  assert.equal(harness.scheduler.preview(420), false, 'the commit restarts the interval')
  harness.clock.now = 43
  assert.equal(harness.scheduler.preview(420), true)
  harness.scheduler.dispose()
})

test('a controller write that does not happen never advances the pacing clock', () => {
  const harness = createHarness({ apply: () => null })
  assert.equal(harness.scheduler.preview(400), false)
  harness.clock.now = 1
  assert.equal(harness.scheduler.preview(400), false)
  assert.equal(harness.scheduler.emaMs(), null)
})

test('an invalid write-frame sample leaves the EMA unset', () => {
  const frames = new Map()
  let clockReads = 0
  const scheduler = createWidthWriteScheduler({
    apply: () => 0,
    now: () => {
      clockReads += 1
      return clockReads === 1 ? 0 : -5
    },
    requestFrame: (callback) => {
      frames.set(1, callback)
      return 1
    },
    cancelFrame: (id) => frames.delete(id),
  })
  assert.equal(scheduler.preview(400), true)
  const measure = frames.get(1)
  frames.delete(1)
  measure()
  assert.equal(scheduler.emaMs(), null)
  scheduler.dispose()
})

test('a stalled write-frame sample (hidden tab) does not pollute the EMA or the interval', () => {
  const harness = createHarness()
  assert.equal(harness.scheduler.preview(400), true)
  harness.clock.now = 70
  harness.runFrames()
  assert.equal(harness.scheduler.emaMs(), 70, 'one 70ms write frame sets the EMA')
  assert.equal(harness.scheduler.intervalMs(), 105)

  harness.clock.now = 106
  assert.equal(harness.scheduler.preview(410), true)

  // The tab was hidden for a minute: rAF stalled, so the "write frame" sample is
  // the whole stall. Folding it in would push the interval to ~90s and the next
  // drag would barely write the variable at all.
  harness.clock.now = 106 + 60_000
  harness.runFrames()
  assert.equal(harness.scheduler.emaMs(), 70, 'a >500ms sample is not a write frame and is ignored')
  assert.equal(harness.scheduler.intervalMs(), 105, 'the adaptive interval keeps its frame-scale value')

  // The EMA is still live for real samples after the ignored one.
  harness.clock.now = 212
  assert.equal(harness.scheduler.preview(420), true)
  harness.clock.now = 266
  harness.runFrames()
  assert.ok(Math.abs(harness.scheduler.emaMs() - 65.2) < 1e-9, '70*0.7 + 54*0.3 = 65.2')
  harness.scheduler.dispose()
})

test('applyWidthWriteTo treats controller.update() === null as a failed write', () => {
  const controller = {
    accepted: null,
    calls: 0,
    update() {
      this.calls += 1
      return this.accepted
    },
  }
  // A collapsed sidebar / detached host node makes the adapter return null.
  assert.equal(applyWidthWriteTo(controller, 500, 1440), null)
  assert.equal(controller.calls, 1, 'the controller was asked')
  assert.equal(applyWidthWriteTo(null, 500, 1440), null, 'no controller is a failed write, not a zero-cost one')
  controller.accepted = 480
  assert.ok(Number.isFinite(applyWidthWriteTo(controller, 500, 1440)), 'a successful write returns its start time')
})

test('a refused controller write does not advance the pacing clock or the EMA', () => {
  const clock = { now: 0 }
  const frames = new Map()
  let frameId = 0
  const controller = {
    accept: false,
    update() {
      return this.accept ? clock.now : null
    },
  }
  const scheduler = createWidthWriteScheduler({
    apply: (next, viewport) => applyWidthWriteTo(controller, next, viewport),
    now: () => clock.now,
    requestFrame: (callback) => {
      frameId += 1
      frames.set(frameId, callback)
      return frameId
    },
    cancelFrame: (id) => frames.delete(id),
  })
  assert.equal(scheduler.preview(400), false)
  assert.equal(scheduler.emaMs(), null, 'a refused write never schedules a write-frame measurement')
  controller.accept = true
  clock.now = 1
  assert.equal(scheduler.preview(400), true, 'the refused attempt did not arm the 32ms window')
  scheduler.dispose()
})

test('a throwing controller write leaves the pacing window open for the next preview', () => {
  const clock = { now: 0 }
  const frames = new Map()
  let frameId = 0
  let attempts = 0
  const scheduler = createWidthWriteScheduler({
    apply: () => {
      attempts += 1
      if (attempts === 1) throw new Error('boom')
      return clock.now
    },
    now: () => clock.now,
    requestFrame: (callback) => {
      frameId += 1
      frames.set(frameId, callback)
      return frameId
    },
    cancelFrame: (id) => frames.delete(id),
  })
  assert.throws(() => scheduler.preview(400), /boom/)
  clock.now = 1
  assert.equal(scheduler.preview(440), true, 'the failed attempt must not start the throttle window')
  assert.equal(attempts, 2)
  scheduler.dispose()
})

test('commit writes the variable even when no preview ever ran', () => {
  const harness = createHarness()
  assert.equal(harness.scheduler.commit(500), true)
  assert.deepEqual(harness.writes, [{ next: 500, viewport: undefined }])
  harness.clock.now = 20
  assert.equal(harness.scheduler.preview(510), false, 'the commit armed the interval')
  harness.clock.now = 33
  assert.equal(harness.scheduler.preview(510), true)
  harness.scheduler.dispose()
})
test('fast write frames clamp the adaptive interval at the 32ms floor and suppress bursts', () => {
  const harness = createHarness()
  assert.equal(harness.scheduler.intervalMs(), 32, 'initial interval starts at the 32ms floor')
  assert.equal(harness.scheduler.preview(400), true)

  // A fast 5ms write frame updates the EMA to 5ms, while the interval stays floored at 32ms.
  harness.clock.now = 5
  harness.runFrames()
  assert.equal(harness.scheduler.emaMs(), 5)
  assert.equal(harness.scheduler.intervalMs(), 32)

  // Burst previews during the 32ms window are suppressed.
  harness.clock.now = 16
  assert.equal(harness.scheduler.preview(410), false)
  harness.clock.now = 31
  assert.equal(harness.scheduler.preview(420), false)
  harness.clock.now = 32
  assert.equal(harness.scheduler.preview(430), true)
  assert.deepEqual(harness.writes.map(({ next }) => next), [400, 430])
  harness.scheduler.dispose()
})

test('consecutive commits before rAF share a single measurement frame and measure from the latest write', () => {
  const harness = createHarness()
  harness.clock.now = 10
  assert.equal(harness.scheduler.commit(410, 1440), true)
  assert.equal(harness.frames.size, 1)

  harness.clock.now = 25
  assert.equal(harness.scheduler.commit(430, 1440), true)
  assert.equal(harness.frames.size, 1, 'a second write reuses the armed frame instead of stacking rAFs')

  harness.clock.now = 65
  harness.runFrames()
  assert.equal(harness.scheduler.emaMs(), 40, 'measurement starts from the newest write at t=25 (65 - 25 = 40)')
  assert.equal(harness.scheduler.intervalMs(), 60)
  harness.scheduler.dispose()
})

test('dispose cancels any pending write-frame measurement and ignores late callbacks', () => {
  const cancelled = []
  let savedCallback = null
  const clock = { now: 0 }
  const scheduler = createWidthWriteScheduler({
    apply: () => clock.now,
    now: () => clock.now,
    requestFrame: (callback) => {
      savedCallback = callback
      return 7
    },
    cancelFrame: (id) => {
      cancelled.push(id)
    },
  })
  assert.equal(scheduler.preview(400), true)
  scheduler.dispose()
  assert.deepEqual(cancelled, [7])
  // Even if a host fires a cancelled callback late, pendingStartAt was cleared.
  clock.now = 80
  savedCallback?.()
  assert.equal(scheduler.emaMs(), null)
  // Repeated dispose is a safe no-op.
  scheduler.dispose()
  assert.deepEqual(cancelled, [7])
})

test('the hook live width advances on preview, commit and reset', () => {
  // The test React stub returns inert hooks, so the effect body is not run;
  // these calls still exercise the public preview/commit/reset contract.
  const hook = useGroupsSidebarWidth({ wide: false, docState: null, rootRef: { current: null } })
  assert.equal(hook.getLiveWidth(), null)

  hook.previewWidth(500)
  assert.equal(hook.getLiveWidth(), 500)
  hook.commitWidth(500)
  assert.equal(hook.getLiveWidth(), 500)
  hook.previewWidth(480)
  assert.equal(hook.getLiveWidth(), 480)
  hook.handleWidthReset()
  assert.equal(hook.getLiveWidth(), 420, 'reset returns the live width to the design default')
})

test('cancelWidth returns the live width to the committed preference without persisting or re-rendering', () => {
  const hook = useGroupsSidebarWidth({ wide: false, docState: null, rootRef: { current: null } })
  hook.previewWidth(500)
  assert.equal(hook.getLiveWidth(), 500, 'a preview advances the live ref')
  hook.cancelWidth()
  assert.equal(hook.getLiveWidth(), 420, 'cancel returns the live ref to the committed preference')
  assert.equal(hook.appliedWidth, 420, 'cancel never advances React state')
})

test('preview and cancel never persist to storage, while commit persists and updates perf width', () => {
  const map = new Map()
  const storage = {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => map.set(key, String(value)),
    removeItem: (key) => map.delete(key),
  }
  const prevStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  const prevWidth = Object.getOwnPropertyDescriptor(globalThis, 'innerWidth')
  Object.defineProperty(globalThis, 'localStorage', { value: storage, configurable: true, writable: true })
  Object.defineProperty(globalThis, 'innerWidth', { value: 1440, configurable: true, writable: true })
  globalThis.__DSG_PERF__ = true
  perfReset()
  try {
    const hook = useGroupsSidebarWidth({ wide: false, docState: null, rootRef: { current: null } })
    hook.previewWidth(510)
    assert.equal(hook.getLiveWidth(), 510)
    assert.equal(map.has(SIDEBAR_WIDTH_KEY), false, 'preview must not persist width')

    hook.cancelWidth()
    assert.equal(hook.getLiveWidth(), SIDEBAR_WIDTH_DEFAULT)
    assert.equal(map.has(SIDEBAR_WIDTH_KEY), false, 'cancel must not persist width')

    hook.commitWidth(520)
    assert.equal(hook.getLiveWidth(), 520)
    assert.equal(readSidebarWidth(storage), 520, 'commit persists the new preference')
    assert.equal(
      buildRecord('gesture', 'width-resize')?.record.state.sidebarWidth,
      520,
      'commit publishes the committed width to perf'
    )
  } finally {
    delete globalThis.__DSG_PERF__
    perfReset()
    if (prevStorage) Object.defineProperty(globalThis, 'localStorage', prevStorage)
    else delete globalThis.localStorage
    if (prevWidth) Object.defineProperty(globalThis, 'innerWidth', prevWidth)
    else delete globalThis.innerWidth
  }
})

test('narrow-viewport reset and cancel clamp the live width without downgrading the persisted default', () => {
  const map = new Map([[SIDEBAR_WIDTH_KEY, '500']])
  const storage = {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => map.set(key, String(value)),
    removeItem: (key) => map.delete(key),
  }
  const prevStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  const prevWidth = Object.getOwnPropertyDescriptor(globalThis, 'innerWidth')
  Object.defineProperty(globalThis, 'localStorage', { value: storage, configurable: true, writable: true })
  Object.defineProperty(globalThis, 'innerWidth', { value: 450, configurable: true, writable: true })
  try {
    const hook = useGroupsSidebarWidth({ wide: false, docState: null, rootRef: { current: null } })
    const expectedClampedDefault = clampSidebarWidth(SIDEBAR_WIDTH_DEFAULT, 450)
    assert.equal(expectedClampedDefault, 360)

    hook.handleWidthReset()
    assert.equal(hook.getLiveWidth(), expectedClampedDefault, 'live width follows the viewport clamp')
    assert.equal(readSidebarWidth(storage), SIDEBAR_WIDTH_DEFAULT, 'persisted preference stays at 420, never the narrow clamp')

    // When the viewport is too narrow to host a managed sidebar (80% <= 264), cancelWidth clears live width to null.
    Object.defineProperty(globalThis, 'innerWidth', { value: 330, configurable: true, writable: true })
    assert.equal(clampSidebarWidth(500, 330), null)
    hook.previewWidth(300)
    assert.equal(hook.getLiveWidth(), 300)
    hook.cancelWidth()
    assert.equal(hook.getLiveWidth(), null, 'unsupported narrow viewport rolls live width back to null')
    assert.equal(readSidebarWidth(storage), SIDEBAR_WIDTH_DEFAULT, 'cancel still leaves persisted preference untouched')
  } finally {
    if (prevStorage) Object.defineProperty(globalThis, 'localStorage', prevStorage)
    else delete globalThis.localStorage
    if (prevWidth) Object.defineProperty(globalThis, 'innerWidth', prevWidth)
    else delete globalThis.innerWidth
  }
})

test('unmount effects release the managed override and dispose the width scheduler cleanly', () => {
  const cleanups = []
  globalThis.__DSG_REACT_TEST_EFFECTS__ = cleanups
  try {
    const hook = useGroupsSidebarWidth({ wide: false, docState: null, rootRef: { current: null } })
    assert.equal(hook.getLiveWidth(), null)
    assert.equal(hook.widthSupported, false)
    assert.ok(cleanups.length >= 2)
    for (const cleanup of cleanups) {
      if (typeof cleanup === 'function') cleanup()
    }
  } finally {
    delete globalThis.__DSG_REACT_TEST_EFFECTS__
  }
})
