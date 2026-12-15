/**
 * Drag target hold timer + speed gate + name cache (0.4.0-beta.66 v10,
 * spec §15.2/§16.2).
 *
 * In the run8 trace every drop-target change inserted or removed the
 * placeholder, and each of those layout pushes cost a 22–25 ms style+layout
 * long task (drag-group: 46 changes / ~1.06 s; drag-session: 21 changes). The
 * seam keeps a target only after it survives `TARGET_HOLD_MS` (70 ms) while the
 * pointer sweeps: an unchanged target does not restart the hold, a changed
 * target restarts it from the newest one, and drop/end paths flush the current
 * candidate synchronously so a drop never reads the previous target.
 *
 * v10 adds the speed gate: a slow aim (net speed below `SPEED_GATE_PX_PER_MS`
 * over `SPEED_WINDOW_MS`) or a pause above `PAUSE_MS` commits immediately, and a
 * hold that is still pending is upgraded when the last `UPGRADE_WINDOW_MS` of
 * samples slows down. The tests drive the fake pointer and the fake clock
 * together at a 3–9 ms sampling step and verify real state/callback transitions
 * across hold, speed-gate, flush, cancel, and label-cache lifecycles.
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { applyDrop, hitTest, sameDropTarget } from '../../src/core/drag.js'
import { assignSession, createGroup, emptyDoc } from '../../src/shared/model.js'
import {
  createDragLabelCache,
  createDropTargetCommit,
  PAUSE_MS,
  SAMPLE_DEDUPE_MS,
  SPEED_GATE_PX_PER_MS,
  SPEED_WINDOW_MS,
  TARGET_HOLD_MS,
  UPGRADE_WINDOW_MS,
} from '../../src/client/drag-frame.js'
import { perfReset, perfSnapshot } from '../../src/client/perf.js'

/**
 * Manual clock: `advance()` runs every timer whose due time is reached, in due
 * order, and re-scans after each callback so a callback can schedule its own
 * timer. `armed()` reports how many timers are still pending.
 */
const makeClock = () => {
  let time = 0
  let nextId = 0
  const timers = new Map()
  return {
    now: () => time,
    setTimer: (callback, ms) => {
      nextId += 1
      timers.set(nextId, { at: time + ms, callback })
      return nextId
    },
    clearTimer: (id) => {
      timers.delete(id)
    },
    advance(ms) {
      const target = time + ms
      for (;;) {
        let dueId = null
        let due = null
        for (const [id, timer] of timers) {
          if (timer.at > target) continue
          if (due === null || timer.at < due.at) {
            due = timer
            dueId = id
          }
        }
        if (due === null) break
        timers.delete(dueId)
        time = due.at
        due.callback()
      }
      time = target
    },
    armed: () => timers.size,
  }
}

const targetBefore = (sessionId) => ({ kind: 'session-before', groupId: 'g1', sessionId })
const targetAfter = (sessionId) => ({ kind: 'session-after', groupId: 'g1', sessionId })

/**
 * The production wiring in miniature: `publish` is the only place that writes
 * the React mirror (`read()`), `clearLock` releases the resting-pointer lock.
 */
const makeCommit = () => {
  const clock = makeClock()
  let committed = null
  let lock = null
  const published = []
  const changes = []
  const skips = []
  const commit = createDropTargetCommit({
    same: sameDropTarget,
    read: () => committed,
    publish: (next) => {
      committed = next
      published.push(next)
    },
    clearLock: () => {
      lock = null
    },
    onChange: (previous, next) => changes.push({ previous, next }),
    onSkip: () => skips.push(true),
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  })
  return {
    clock,
    commit,
    published,
    changes,
    skips,
    read: () => committed,
    lock: () => lock,
    setLock: (value) => {
      lock = value
    },
  }
}

/** Pointer sample `{ x, y, t }` at the fake clock's current time. */
const pointerAt = (harness, y) => ({ x: 12, y, t: harness.clock.now() })

/** Advance the fake clock by `ms`, then feed one dragover sample for `target`. */
const drive = (harness, ms, target, y) => {
  harness.clock.advance(ms)
  harness.commit.set(target, pointerAt(harness, y))
}

/**
 * The `.66` release build ships with capture off; the counter cases below opt in
 * explicitly through the historical global flag.
 */
const enablePerf = () => {
  globalThis.__DSG_PERF__ = true
  perfReset()
}

test('a candidate is not committed before the 70 ms hold expires', () => {
  const harness = makeCommit()
  const target = targetBefore('s1')
  harness.commit.set(target)
  assert.deepEqual(harness.published, [], 'a fresh candidate stays unpublished')
  assert.equal(harness.commit.pending(), true)
  harness.clock.advance(TARGET_HOLD_MS - 1)
  assert.deepEqual(harness.published, [], 'one millisecond short of the hold publishes nothing')
  harness.clock.advance(1)
  assert.deepEqual(harness.published, [target], 'the timer drives the commit')
  assert.equal(harness.commit.pending(), false)
  assert.equal(harness.clock.armed(), 0, 'the hold timer is spent after it fires')
})

test('a repeated dragover with the same target does not restart the hold', () => {
  const harness = makeCommit()
  const target = targetBefore('s1')
  harness.commit.set(target)
  harness.clock.advance(60)
  const startedAt = harness.commit.candidateAt()
  // The pointer rests: every dragover rebuilds an equivalent target object.
  harness.commit.set(targetBefore('s1'))
  assert.equal(harness.commit.candidateAt(), startedAt, 'the candidate clock did not move')
  assert.equal(harness.clock.armed(), 1, 'the original hold timer is still the only one')
  harness.clock.advance(10)
  assert.deepEqual(harness.published, [target], 'the hold expires 70 ms after the first set, not the repeat')
})

test('a new candidate restarts the hold from the newest target', () => {
  const harness = makeCommit()
  const first = targetBefore('s1')
  const second = targetAfter('s2')
  harness.commit.set(first)
  harness.clock.advance(50)
  assert.equal(harness.commit.candidateAt(), 0, 'the first candidate started at t=0')
  harness.commit.set(second)
  assert.equal(harness.commit.candidateAt(), 50, 'the hold is anchored on the new candidate')
  harness.clock.advance(TARGET_HOLD_MS - 1)
  assert.deepEqual(harness.published, [], 'the replaced candidate never publishes')
  harness.clock.advance(1)
  assert.deepEqual(harness.published, [second], 'the hold restarted at B and expired there')
})

test('flush commits an unstable candidate before a drop reads it', () => {
  const harness = makeCommit()
  const target = targetBefore('s1')
  harness.commit.set(target)
  harness.clock.advance(30)
  assert.equal(harness.commit.flush(), true, 'a drop flushes the candidate before the hold expires')
  assert.deepEqual(harness.published, [target])
  assert.equal(harness.clock.armed(), 0, 'the flush clears the hold timer')
  assert.equal(harness.commit.flush(), false, 'the flush is idempotent')
  harness.clock.advance(200)
  assert.deepEqual(harness.published, [target], 'the cancelled hold never re-commits')
})

test('dragend/settle lands null immediately and the cancelled candidate cannot publish afterwards', () => {
  const harness = makeCommit()
  const first = targetBefore('s1')
  harness.commit.set(first)
  harness.clock.advance(TARGET_HOLD_MS)
  assert.deepEqual(harness.published, [first])
  const second = targetAfter('s2')
  harness.commit.set(second)
  harness.clock.advance(30)
  harness.setLock({ x: 4, y: 4, target: second })
  // `settleDropTarget()` = set(null) + flush(), the dragend/dragleave path.
  harness.commit.set(null)
  harness.commit.flush()
  assert.deepEqual(harness.published, [first, null], 'the settle publishes null in the same tick')
  assert.equal(harness.read(), null)
  assert.equal(harness.lock(), null, 'the resting-pointer lock is released')
  assert.equal(harness.clock.armed(), 0)
  harness.clock.advance(200)
  assert.deepEqual(harness.published, [first, null], 'the cancelled B hold cannot resurrect the target')
})

test('cancel drops the candidate and its timer for good', () => {
  const harness = makeCommit()
  harness.commit.set(targetBefore('s1'))
  harness.clock.advance(30)
  harness.commit.cancel()
  assert.equal(harness.commit.pending(), false)
  assert.equal(harness.clock.armed(), 0)
  harness.clock.advance(200)
  assert.deepEqual(harness.published, [], 'a cancelled candidate never commits')
  assert.equal(harness.commit.flush(), false, 'a flush after cancel is a no-op')
})

test('a null settle releases the lock even when the target is already null', () => {
  const harness = makeCommit()
  harness.setLock({ x: 9, y: 9, target: targetBefore('s2') })
  harness.commit.set(null)
  harness.commit.flush()
  assert.equal(harness.lock(), null, 'dragend/dragleave stay idempotent')
  assert.deepEqual(harness.published, [], 'a null settle onto null publishes nothing')
  assert.equal(harness.skips.length, 1, 'the dedupe kept React out')
})

test('a repeated null settle keeps the pending hold instead of restarting it', () => {
  const harness = makeCommit()
  harness.setLock({ x: 9, y: 9, target: targetBefore('s2') })
  harness.commit.set(null)
  harness.clock.advance(60)
  harness.commit.set(null)
  assert.equal(harness.clock.armed(), 1, 'the settle hold was not restarted')
  harness.clock.advance(10)
  assert.equal(harness.skips.length, 1, 'the original settle committed at 70 ms')
  assert.equal(harness.lock(), null)
  assert.equal(harness.clock.armed(), 0)
})

test('a target that returns to the published value cancels the candidate without publishing', () => {
  const harness = makeCommit()
  const publishedTarget = targetBefore('s1')
  harness.commit.set(publishedTarget)
  harness.clock.advance(TARGET_HOLD_MS)
  harness.commit.set(targetAfter('s2'))
  harness.clock.advance(20)
  // A → B → A: the candidate is back on the published value.
  harness.commit.set(targetBefore('s1'))
  assert.equal(harness.commit.pending(), false)
  assert.equal(harness.clock.armed(), 0)
  harness.clock.advance(200)
  assert.deepEqual(harness.published, [publishedTarget], 'the round trip publishes nothing')
})

test('a hold that changes X → Y → X ends on X exactly once', () => {
  const harness = makeCommit()
  const x = targetBefore('s1')
  const y = targetAfter('s2')
  harness.commit.set(x)
  harness.commit.set(y)
  harness.commit.set(x)
  harness.clock.advance(TARGET_HOLD_MS)
  assert.deepEqual(harness.published, [x], 'the newest candidate wins and only it publishes')
})

// --- v10 speed gate ---------------------------------------------------------
test('the drag thresholds stay on their documented literal values', () => {
  // These are asserted as literals on purpose: the numbers below are the
  // contract the run8–run10 traces were tuned against (spec §15.2/§16.2), so a
  // silent retune must show up as a test failure rather than pass through an
  // import-derived expectation.
  assert.equal(TARGET_HOLD_MS, 70, 'a new drop target stabilizes for 70 ms')
  assert.equal(SPEED_GATE_PX_PER_MS, 0.5, 'the gate is 0.5 px/ms ≈ 8.35 px/frame at 60 fps')
  assert.equal(SPEED_WINDOW_MS, 100, 'the entry speed window is 100 ms')
  assert.equal(UPGRADE_WINDOW_MS, 40, 'a pending hold upgrades on the last 40 ms of samples')
  assert.equal(SAMPLE_DEDUPE_MS, 2, 'samples within 2 ms belong to the same native event')
  assert.equal(PAUSE_MS, 100, 'a gap above 100 ms restarts the sample window')
})

test('a fast sweep keeps the 70 ms hold and takes no immediate path', () => {
  enablePerf()
  try {
    const harness = makeCommit()
    const first = targetBefore('s1')
    const second = targetAfter('s2')
    harness.commit.set(first, pointerAt(harness, 0))
    assert.equal(harness.commit.pending(), true, 'the first sample has no window, so it holds')
    drive(harness, 4, second, 3) // 3 px / 4 ms = 0.75 px/ms, above the 0.5 gate
    assert.ok(3 / 4 > SPEED_GATE_PX_PER_MS, 'the fixture really is a sweep')
    drive(harness, 4, second, 6) // still 0.75
    // The same native-step jitter the per-event B1 simulation exposed: a 1.2 px
    // step alone is 0.3 px/ms, but the 100 ms window keeps the net above the
    // gate (0.6 then 0.525). Only per-event speed would churn here.
    drive(harness, 4, second, 7.2)
    drive(harness, 4, second, 8.4)
    assert.deepEqual(harness.published, [], 'a sweeping target is not committed on entry or upgrade')
    assert.equal(harness.commit.pending(), true)
    assert.equal(harness.clock.armed(), 1, 'exactly one hold timer')
    assert.equal(perfSnapshot().counters['drag:targetImmediate'] ?? 0, 0, 'no immediate commit')
    assert.equal(perfSnapshot().counters['drag:targetPending'], 2, 'both candidates armed a hold')
    // The hold for `second` was armed at t=4, so it expires at t=74.
    harness.clock.advance(4 + TARGET_HOLD_MS - 1 - harness.clock.now())
    assert.deepEqual(harness.published, [], 'the swept target still waits for its hold')
    harness.clock.advance(1)
    assert.deepEqual(harness.published, [second], 'the hold expiry publishes the swept target')
    assert.equal(harness.clock.armed(), 0)
  } finally {
    delete globalThis.__DSG_PERF__
    perfReset()
  }
})

test('a slow aim commits the target immediately and disarms the hold', () => {
  enablePerf()
  try {
    const harness = makeCommit()
    const first = targetBefore('s1')
    const second = targetAfter('s2')
    harness.commit.set(first, pointerAt(harness, 0))
    assert.equal(harness.commit.pending(), true)
    drive(harness, 16, second, 1) // 1 px / 16 ms = 0.0625 px/ms, below the gate
    assert.ok(1 / 16 < SPEED_GATE_PX_PER_MS, 'the fixture really is a slow aim')
    assert.deepEqual(harness.published, [second], 'the slow target publishes in the same event')
    assert.equal(harness.commit.pending(), false)
    assert.equal(harness.clock.armed(), 0, 'the immediate path left no timer behind')
    assert.equal(perfSnapshot().counters['drag:targetImmediate'], 1)
    assert.equal(perfSnapshot().counters['drag:targetPending'], 1, 'the immediate path does not count a hold')
    harness.clock.advance(300)
    assert.deepEqual(harness.published, [second], 'the disarmed first hold never fires')
  } finally {
    delete globalThis.__DSG_PERF__
    perfReset()
  }
})

test('a pause above PAUSE_MS restarts the window and commits immediately', () => {
  enablePerf()
  try {
    const harness = makeCommit()
    const first = targetBefore('s1')
    const second = targetAfter('s2')
    harness.commit.set(first, pointerAt(harness, 0))
    harness.clock.advance(TARGET_HOLD_MS) // the hold publishes A; no timer is left
    assert.deepEqual(harness.published, [first])
    drive(harness, 10, first, 3)
    drive(harness, 4, first, 6) // samples accumulate while no hold is pending
    assert.equal(harness.commit.sampleCount(), 3)
    drive(harness, PAUSE_MS + 30, second, 6) // 130 ms gap: pause + fresh window
    assert.deepEqual(harness.published, [first, second], 'the paused pointer publishes immediately')
    assert.equal(harness.commit.sampleCount(), 1, 'the pause cleared the pre-pause samples')
    assert.equal(harness.clock.armed(), 0)
    assert.equal(perfSnapshot().counters['drag:targetImmediate'], 1)
    // The restarted window measures only the post-pause motion: a fast step holds.
    drive(harness, 4, targetAfter('s3'), 106)
    assert.equal(harness.commit.pending(), true, 'the fresh window measures the new motion')
    assert.deepEqual(harness.published, [first, second], 'the fast post-pause target stays held')
    harness.commit.cancel()
  } finally {
    delete globalThis.__DSG_PERF__
    perfReset()
  }
})

test('a pending hold upgrades to an immediate commit when the same target slows down', () => {
  enablePerf()
  try {
    const harness = makeCommit()
    const first = targetBefore('s1')
    const second = targetAfter('s2')
    harness.commit.set(first, pointerAt(harness, 0))
    drive(harness, 4, second, 3) // 0.75 px/ms: the new target gets a hold
    assert.equal(harness.commit.pending(), true)
    assert.equal(harness.clock.armed(), 1)
    // Let the fast samples age out of the 40 ms upgrade window, then feed two
    // slow samples for the *same* candidate: only the upgrade path can publish.
    drive(harness, UPGRADE_WINDOW_MS + 10, second, 3.1)
    assert.deepEqual(harness.published, [], 'one sample in the 40 ms sub-window is not enough')
    assert.equal(harness.commit.pending(), true)
    drive(harness, 4, second, 3.2) // two samples in the sub-window, 0.1 px / 4 ms
    assert.deepEqual(harness.published, [second], 'the slowed hold publishes before its 70 ms')
    assert.equal(harness.commit.pending(), false)
    assert.equal(harness.clock.armed(), 0, 'the replaced hold timer is cleared')
    assert.equal(perfSnapshot().counters['drag:targetImmediate'], 1)
    assert.equal(perfSnapshot().counters['drag:targetPending'], 2)
    harness.clock.advance(300)
    assert.deepEqual(harness.published, [second], 'the old timer cannot commit twice')
  } finally {
    delete globalThis.__DSG_PERF__
    perfReset()
  }
})

test('without a pointer sample the commit keeps the fixed hold', () => {
  enablePerf()
  try {
    const harness = makeCommit()
    const target = targetBefore('s1')
    harness.commit.set(target)
    assert.equal(harness.commit.pending(), true)
    harness.clock.advance(TARGET_HOLD_MS - 1)
    assert.deepEqual(harness.published, [])
    harness.clock.advance(1)
    assert.deepEqual(harness.published, [target])
    assert.equal(perfSnapshot().counters['drag:targetImmediate'] ?? 0, 0)
  } finally {
    delete globalThis.__DSG_PERF__
    perfReset()
  }
})

test('drag:targetImmediate counts only gated decisions and never overlaps targetPending', () => {
  enablePerf()
  try {
    const harness = makeCommit()
    const a = targetBefore('s1')
    const b = targetAfter('s2')
    const c = { kind: 'group-head', groupId: 'g1' }
    harness.commit.set(a, pointerAt(harness, 0)) // no window yet -> hold
    drive(harness, 16, b, 1) // slow -> immediate
    assert.deepEqual(harness.published, [b])
    assert.equal(perfSnapshot().counters['drag:targetPending'], 1, 'only A armed a hold')
    assert.equal(perfSnapshot().counters['drag:targetImmediate'], 1, 'only B took the immediate path')
    drive(harness, 4, c, 41) // 40 px / 20 ms -> sweep -> hold
    assert.equal(harness.commit.pending(), true)
    assert.equal(perfSnapshot().counters['drag:targetPending'], 2)
    assert.equal(perfSnapshot().counters['drag:targetImmediate'], 1, 'the sweep did not count as immediate')
    drive(harness, UPGRADE_WINDOW_MS + 10, c, 41.1) // fast samples aged out: one sample
    drive(harness, 4, c, 41.2) // same candidate slows in the 40 ms sub-window
    assert.deepEqual(harness.published, [b, c])
    assert.equal(perfSnapshot().counters['drag:targetImmediate'], 2)
    assert.equal(perfSnapshot().counters['drag:targetPending'], 2, 'the upgrade is not a new hold')
    assert.equal(perfSnapshot().counters['drag:frame'], 2, 'one applied commit per path')
    assert.equal(harness.clock.armed(), 0)
  } finally {
    delete globalThis.__DSG_PERF__
    perfReset()
  }
})

test('the sample window is bounded and drops duplicate samples', () => {
  const harness = makeCommit()
  const target = targetBefore('s1')
  harness.commit.set(target, pointerAt(harness, 0))
  assert.equal(harness.commit.sampleCount(), 1)
  // The same native event reaching a second surface: Δt ≤ 2 ms is dropped.
  harness.commit.set(target, { x: 12, y: 40, t: SAMPLE_DEDUPE_MS - 1 })
  assert.equal(harness.commit.sampleCount(), 1, 'a duplicate sample is dropped')
  // 320 ms of a fast sweep (8 ms sampling steps) keeps only the latest ~120 ms.
  for (let step = 1; step <= 40; step += 1) {
    harness.clock.advance(8)
    harness.commit.set(target, pointerAt(harness, step * 10))
  }
  assert.ok(harness.commit.sampleCount() <= 17, 'old samples are pruned from the window')
  assert.ok(harness.commit.sampleCount() >= 2, 'the recent samples stay')
  harness.commit.cancel()
  assert.equal(harness.commit.sampleCount(), 0, 'cancel clears the window')
  assert.equal(harness.clock.armed(), 0)
})

test('a 0.55 px/ms sweep at 3-9 ms steps over 100+ ms stays above the gate and commits once', () => {
  enablePerf()
  try {
    const harness = makeCommit()
    const first = targetBefore('s1')
    const second = targetAfter('s2')
    // 18 native-style samples, 3-9 ms apart, net motion 0.55 px/ms (above the
    // 0.5 gate) over 104 ms. The ±0.45 px jitter makes some single steps look
    // slow (0.4 px/ms) — the exact case the 100 ms window must tolerate; a
    // per-event gate would commit those.
    const steps = [3, 7, 3, 9, 4, 8, 5, 7, 6, 3, 9, 4, 8, 5, 7, 6, 3, 7]
    const fixtureSpeed = 0.55
    let y = 0
    harness.commit.set(first, pointerAt(harness, y))
    for (let index = 0; index < steps.length; index += 1) {
      const step = steps[index]
      const jitter = index % 2 === 0 ? 0.45 : -0.45
      harness.clock.advance(step)
      y += fixtureSpeed * step + jitter
      harness.commit.set(second, pointerAt(harness, y))
    }
    assert.ok(harness.clock.now() >= 100, 'the sample span covers the 100 ms window')
    assert.ok(y / harness.clock.now() > SPEED_GATE_PX_PER_MS, 'the fixture really is 0.55 px/ms')
    const immediate = perfSnapshot().counters['drag:targetImmediate'] ?? 0
    // The first sample has no window yet, and quantization may allow one edge
    // decision; a per-event gate would fire on every slow single step.
    assert.ok(immediate <= 1, `at most one immediate commit (got ${immediate})`)
    assert.equal(perfSnapshot().counters['drag:frame'], 1, 'exactly one applied commit')
    assert.deepEqual(harness.published, [second], 'the sweeping target publishes once')
    assert.equal(harness.clock.armed(), 0, 'the hold timer is spent')
  } finally {
    delete globalThis.__DSG_PERF__
    perfReset()
  }
})

test('a 0.45 px/ms aim counts an immediate decision and publishes its target exactly once', () => {
  enablePerf()
  try {
    const harness = makeCommit()
    const first = targetBefore('s1')
    const second = targetAfter('s2')
    // The same 3–9 ms native-style sampling step as the 0.55 px/ms sweep, but
    // 0.45 px/ms: below the 0.5 gate. The first target has no window yet, so it
    // holds; the slower samples then let the gate commit the second target
    // without its 70 ms hold. The assertion deliberately does not require the
    // publish on one particular event: an edge sample can read exactly 0.5 and
    // the 40 ms sub-window upgrade then lands one event later (spec §18.1).
    const steps = [3, 7, 3, 9, 4, 8, 5, 7, 6, 3, 9, 4]
    const fixtureSpeed = 0.45
    let y = 0
    harness.commit.set(first, pointerAt(harness, y))
    for (let index = 0; index < steps.length; index += 1) {
      const step = steps[index]
      const jitter = index % 2 === 0 ? 0.45 : -0.45
      harness.clock.advance(step)
      y += fixtureSpeed * step + jitter
      harness.commit.set(second, pointerAt(harness, y))
    }
    assert.ok(harness.clock.now() >= 40, 'the sample span covers the 40 ms upgrade window')
    assert.ok(
      (perfSnapshot().counters['drag:targetImmediate'] ?? 0) >= 1,
      'the speed gate counted at least one immediate decision'
    )
    assert.deepEqual(harness.published, [second], 'the aimed target publishes exactly once')
    assert.equal(harness.clock.armed(), 0, 'the immediate path left no hold timer')
    harness.clock.advance(300)
    assert.deepEqual(harness.published, [second], 'the disarmed hold cannot publish again')
  } finally {
    delete globalThis.__DSG_PERF__
    perfReset()
  }
})

test('resetSamples forgets the previous drag so its motion cannot decide the next', () => {
  enablePerf()
  try {
    const harness = makeCommit()
    const previous = targetBefore('s1')
    const nextDrag = targetBefore('s2')
    const slow = targetAfter('s3')
    // One drag that swept fast: 40 px over 20 ms = 2 px/ms.
    harness.commit.set(previous, { x: 12, y: 0, t: 0 })
    harness.clock.advance(20)
    harness.commit.set(previous, { x: 12, y: 40, t: 20 })
    assert.equal(harness.commit.sampleCount(), 2)
    // The dragend settle (`set(null)` + flush) keeps the sample window: only the
    // next drag start's `resetSamples()` clears it.
    harness.commit.set(null)
    harness.commit.flush()
    assert.equal(harness.commit.sampleCount(), 2, 'settle does not clear the window')
    harness.commit.resetSamples()
    assert.equal(harness.commit.sampleCount(), 0, 'the previous drag motion is forgotten')
    // The next drag starts slow: 1 px over 16 ms = 0.0625 px/ms.
    harness.clock.advance(4)
    harness.commit.set(nextDrag, { x: 12, y: 40, t: harness.clock.now() })
    assert.equal(harness.commit.pending(), true, 'the first sample of the new drag has no window yet')
    harness.clock.advance(16)
    harness.commit.set(slow, { x: 12, y: 41, t: harness.clock.now() })
    assert.deepEqual(harness.published, [slow], 'the slow aim commits immediately, not from stale samples')
    assert.equal(perfSnapshot().counters['drag:targetImmediate'], 1)
    assert.equal(harness.clock.armed(), 0, 'the immediate path left no timer')
  } finally {
    delete globalThis.__DSG_PERF__
    perfReset()
  }
})

test('an equivalent target after a commit starts no new hold', () => {
  const harness = makeCommit()
  const target = { kind: 'group-head', groupId: 'g1' }
  harness.commit.set(target)
  harness.clock.advance(TARGET_HOLD_MS)
  assert.deepEqual(harness.published, [target])
  assert.equal(harness.changes.length, 1)
  harness.commit.set({ kind: 'group-head', groupId: 'g1' })
  assert.equal(harness.commit.pending(), false)
  harness.clock.advance(200)
  assert.deepEqual(harness.published, [target], 'the stable equality kept React out')
  assert.equal(harness.changes.length, 1)
  assert.equal(harness.skips.length, 0, 'no commit ran for the equivalent target')
})

test('flush with nothing pending is a no-op', () => {
  const harness = makeCommit()
  assert.equal(harness.commit.flush(), false)
  assert.deepEqual(harness.published, [])
})

test('drag:targetPending counts hold starts and drag:frame counts applied commits', () => {
  enablePerf()
  try {
    const harness = makeCommit()
    harness.commit.set(targetBefore('s1'))
    assert.equal(perfSnapshot().counters['drag:targetPending'], 1)
    assert.equal(perfSnapshot().counters['drag:frame'] ?? 0, 0, 'a pending candidate is not a commit')
    harness.commit.set(targetBefore('s1'))
    assert.equal(perfSnapshot().counters['drag:targetPending'], 1, 'the same target starts no new hold')
    harness.commit.set(targetAfter('s2'))
    assert.equal(perfSnapshot().counters['drag:targetPending'], 2)
    harness.clock.advance(TARGET_HOLD_MS)
    assert.equal(perfSnapshot().counters['drag:frame'], 1, 'the hold expiry is one applied commit')
    harness.commit.set(null)
    assert.equal(perfSnapshot().counters['drag:targetPending'], 2, 'a null settle is not a target candidate')
    harness.commit.flush()
    assert.equal(perfSnapshot().counters['drag:frame'], 2, 'the synchronous settle is one more commit')
  } finally {
    delete globalThis.__DSG_PERF__
    perfReset()
  }
})

test('the default clock, timers and sinks drive a commit without waiting', () => {
  // No injected clock/sinks: exercises the production defaults (`performance.now`,
  // `setTimeout`/`clearTimeout`, and the no-op lock/change/skip sinks). Every
  // timer is disarmed by a flush before it can fire, so the test never waits.
  let committed = null
  const published = []
  const commit = createDropTargetCommit({
    same: sameDropTarget,
    read: () => committed,
    publish: (next) => {
      committed = next
      published.push(next)
    },
  })
  const target = targetBefore('s1')
  commit.set(target)
  assert.equal(commit.pending(), true, 'the default timer armed the hold')
  assert.equal(commit.flush(), true, 'the default clock/timer/sinks commit on flush')
  assert.equal(commit.pending(), false)
  commit.set(null)
  commit.flush()
  commit.set(null)
  commit.flush()
  assert.deepEqual(published, [target, null], 'the default lock/skip sinks stay idempotent')
  commit.cancel()
})

test('the label cache serves the drag-time snapshot of names', () => {
  const cache = createDragLabelCache()
  const doc = {
    groups: [
      { id: 'g1', name: 'Alpha' },
      { id: 'g2', name: 'Beta' },
    ],
    ungrouped: [],
  }
  cache.build(doc)
  assert.equal(cache.size(), 2)
  assert.equal(cache.nameOf(doc, 'g1'), 'Alpha')
  assert.equal(cache.nameOf(doc, 'g2'), 'Beta')
  // An in-place rename (same document identity) must not change mid-drag labels.
  doc.groups[0].name = 'Renamed in place'
  assert.equal(cache.nameOf(doc, 'g1'), 'Alpha')
})

test('a changed document identity rebuilds the cache (N3)', () => {
  const cache = createDragLabelCache()
  const doc = { groups: [{ id: 'g1', name: 'Alpha' }], ungrouped: [] }
  cache.build(doc)
  assert.equal(cache.nameOf(doc, 'g1'), 'Alpha')
  // A host/optimistic update replaces the document object.
  const nextDoc = { groups: [{ id: 'g1', name: 'Beta' }], ungrouped: [] }
  assert.equal(cache.nameOf(nextDoc, 'g1'), 'Beta')
  assert.equal(cache.size(), 1)
})

test('a cache miss falls back to the live lookup (freshness backstop)', () => {
  const cache = createDragLabelCache()
  const doc = { groups: [{ id: 'g1', name: 'Alpha' }], ungrouped: [] }
  cache.build(doc)
  // A group that appeared in the same document object after the build.
  doc.groups.push({ id: 'g2', name: 'Gamma' })
  assert.equal(cache.nameOf(doc, 'g2'), 'Gamma')
  assert.equal(cache.size(), 1, 'the fallback does not rewrite the snapshot')
  assert.equal(cache.nameOf(doc, 'missing'), '')
})

test('clear forgets the snapshot so the next drag reads the live doc', () => {
  const cache = createDragLabelCache()
  const doc = { groups: [{ id: 'g1', name: 'Alpha' }], ungrouped: [] }
  cache.build(doc)
  doc.groups[0].name = 'Renamed'
  assert.equal(cache.nameOf(doc, 'g1'), 'Alpha')
  cache.clear()
  assert.equal(cache.size(), 0)
  assert.equal(cache.nameOf(doc, 'g1'), 'Renamed', 'after the drag the live name is used')
})

// --- behavioral edge cases, callbacks, and multi-drag lifecycles -----------

test('malformed or non-finite pointer samples are ignored and fall back to the fixed hold', () => {
  const harness = makeCommit()
  const first = targetBefore('s1')
  const second = targetAfter('s2')

  harness.commit.set(first, null)
  harness.commit.set(first, 'bad-pointer')
  harness.commit.set(first, { x: 10, y: Number.NaN, t: 5 })
  harness.commit.set(first, { x: 10, y: 20, t: Number.POSITIVE_INFINITY })
  assert.equal(harness.commit.sampleCount(), 0, 'invalid pointer samples never enter the window')
  assert.equal(harness.commit.pending(), true)

  // Missing `x` is tolerated (defaults to 0) and still participates in the speed gate.
  harness.commit.set(first, { y: 0, t: 10 })
  harness.clock.advance(20)
  harness.commit.set(second, { y: 1, t: 30 }) // 1 px / 20 ms = 0.05 px/ms -> immediate
  assert.deepEqual(harness.published, [second])
  assert.equal(harness.commit.pending(), false)
  assert.equal(harness.commit.sampleCount(), 2)
})

test('a pause on the same pending candidate does not spuriously upgrade it before the hold expires', () => {
  const harness = makeCommit()
  const first = targetBefore('s1')
  const second = targetAfter('s2')
  harness.commit.set(first, pointerAt(harness, 0))
  drive(harness, 4, second, 10) // fast sweep: arms hold for `second`
  assert.equal(harness.commit.pending(), true)
  // A pointer sample whose timestamp jumps past PAUSE_MS while the same target is pending
  // restarts the sample window rather than upgrading on a stale single-sample speed.
  harness.commit.set(second, { x: 12, y: 10, t: harness.clock.now() + PAUSE_MS + 10 })
  assert.deepEqual(harness.published, [], 'paused repeat on the same candidate waits for its hold')
  assert.equal(harness.commit.sampleCount(), 1)
  harness.clock.advance(TARGET_HOLD_MS)
  assert.deepEqual(harness.published, [second])
})

test('onChange runs with (previous, next) before publish, and custom counters track each path', () => {
  const clock = makeClock()
  let committed = null
  const order = []
  const counts = { commit: 0, pending: 0, immediate: 0, skip: 0, lockCleared: 0 }
  const commit = createDropTargetCommit({
    same: sameDropTarget,
    read: () => committed,
    publish: (next) => {
      order.push({ step: 'publish', next })
      committed = next
    },
    clearLock: () => {
      counts.lockCleared += 1
      order.push({ step: 'clearLock' })
    },
    onChange: (previous, next) => {
      order.push({ step: 'onChange', previous, next, committedAtCallback: committed })
    },
    onSkip: () => {
      counts.skip += 1
      order.push({ step: 'onSkip' })
    },
    count: () => { counts.commit += 1 },
    pendingCount: () => { counts.pending += 1 },
    immediateCount: () => { counts.immediate += 1 },
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  })

  const a = targetBefore('s1')
  const b = targetAfter('s2')
  commit.set(a, { x: 0, y: 0, t: 0 })
  clock.advance(TARGET_HOLD_MS)
  assert.equal(counts.pending, 1)
  assert.equal(counts.commit, 1)
  assert.deepEqual(order.slice(0, 2), [
    { step: 'onChange', previous: null, next: a, committedAtCallback: null },
    { step: 'publish', next: a },
  ])

  // Slow aim onto B triggers immediate commit without incrementing pendingCount.
  clock.advance(20)
  commit.set(b, { x: 0, y: 1, t: 90 })
  assert.equal(counts.immediate, 1)
  assert.equal(counts.pending, 1)
  assert.equal(counts.commit, 2)
  assert.equal(order[2].step, 'onChange')
  assert.deepEqual(order[2].previous, a)
  assert.deepEqual(order[2].next, b)

  // Two null settles: first publishes null + clears lock; second dedupes via onSkip + still clears lock.
  commit.set(null)
  commit.flush()
  commit.set(null)
  commit.flush()
  assert.equal(committed, null)
  assert.equal(counts.lockCleared, 2)
  assert.equal(counts.skip, 1)
  assert.equal(counts.commit, 4)
})

test('label cache lazily builds on first read and handles empty docs safely', () => {
  const cache = createDragLabelCache()
  assert.equal(cache.size(), 0)
  cache.build(null)
  assert.equal(cache.size(), 0)
  assert.equal(cache.nameOf({ groups: [], ungrouped: [] }, 'g1'), '')
  assert.equal(cache.size(), 0)

  const doc = { groups: [{ id: 'g1', name: 'Inbox' }], ungrouped: [] }
  assert.equal(cache.nameOf(doc, 'g1'), 'Inbox', 'lazy build resolves without an explicit build() call')
  assert.equal(cache.size(), 1)
  doc.groups[0].name = 'Mutated'
  assert.equal(cache.nameOf(doc, 'g1'), 'Inbox', 'cached snapshot stays stable until clear or doc replacement')
  cache.clear()
  assert.equal(cache.nameOf(doc, 'g1'), 'Mutated')
})

test('full multi-drag lifecycle: hitTest targets, sweep flush, cache clear, resetSamples, and applyDrop', () => {
  let doc = createGroup(emptyDoc(), { name: 'Alpha' })
  const alphaId = doc.groups[0].id
  doc = createGroup(doc, { name: 'Beta' })
  const betaId = doc.groups[1].id
  doc = assignSession(doc, 's1', alphaId)
  doc = assignSession(doc, 's2', betaId)

  const harness = makeCommit()
  const cache = createDragLabelCache()

  // Drag 1: build cache, sweep across rows, then drop synchronously before hold expires.
  cache.build(doc)
  assert.equal(cache.nameOf(doc, betaId), 'Beta')
  const dragSource = { kind: 'session', sessionId: 's1' }
  const firstHit = hitTest({
    source: dragSource,
    rowKind: 'session',
    pointerY: 105,
    rowTop: 100,
    rowHeight: 30,
    targetGroupId: betaId,
    targetSessionId: 's2',
  })
  const secondHit = hitTest({
    source: dragSource,
    rowKind: 'session',
    pointerY: 125,
    rowTop: 100,
    rowHeight: 30,
    targetGroupId: betaId,
    targetSessionId: 's2',
  })
  harness.commit.set(firstHit, pointerAt(harness, 0))
  drive(harness, 4, secondHit, 12) // fast sweep -> stays pending
  assert.equal(harness.commit.pending(), true)
  assert.equal(harness.read(), null)

  // Drop flushes candidate synchronously and applies drop to the doc.
  assert.equal(harness.commit.flush(), true)
  assert.deepEqual(harness.read(), secondHit)
  const dropped = applyDrop(doc, dragSource, harness.read())
  assert.equal(dropped.applied, true)
  assert.deepEqual(dropped.doc.groups[1].sessionIds, ['s2', 's1'])

  // End drag 1: settle null, clear cache, reset samples before drag 2.
  harness.commit.set(null)
  harness.commit.flush()
  cache.clear()
  harness.commit.resetSamples()
  assert.equal(harness.read(), null)
  assert.equal(cache.size(), 0)
  assert.equal(harness.commit.sampleCount(), 0)

  // Drag 2 on updated doc: slow aim into ungrouped commits immediately without stale drag-1 speed.
  cache.build(dropped.doc)
  const ungroupedHit = hitTest({
    source: dragSource,
    rowKind: 'ungrouped',
    pointerY: 10,
    rowTop: 0,
    rowHeight: 24,
  })
  harness.commit.set(firstHit, pointerAt(harness, 100))
  drive(harness, 20, ungroupedHit, 101)
  assert.deepEqual(harness.read(), ungroupedHit)
  const movedOut = applyDrop(dropped.doc, dragSource, harness.read())
  assert.equal(movedOut.applied, true)
  assert.deepEqual(movedOut.doc.ungrouped, ['s1'])

  // Unmount cancel leaves no pending timer or samples.
  harness.commit.cancel()
  assert.equal(harness.clock.armed(), 0)
  assert.equal(harness.commit.sampleCount(), 0)
})
