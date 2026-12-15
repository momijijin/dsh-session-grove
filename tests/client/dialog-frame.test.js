/**
 * Dialog move/resize frame coalescing (0.4.0-beta.66 v8, spec §14.2.1).
 *
 * The gesture seam is driven directly with a fake frame queue: several moves in
 * one frame must commit once, a pointerup must land the release position even
 * when no rAF ever ran, and the committed ref must be written before React state
 * (N2 — `onEnd` persists the ref, never the state).
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { createDialogGestureFrame } from '../../src/client/dialog-frame.js'
import { createFrameBatch } from '../../src/client/frame-batch.js'
import { perfReset, perfSnapshot } from '../../src/client/perf.js'

/** Manual rAF queue: `run()` executes exactly the frames armed so far. */
const makeFrames = () => {
  const queue = new Map()
  const cancelled = []
  let nextId = 0
  return {
    requestFrame(callback) {
      nextId += 1
      queue.set(nextId, callback)
      return nextId
    },
    cancelFrame(id) {
      cancelled.push(id)
      queue.delete(id)
    },
    run() {
      const callbacks = [...queue.values()]
      queue.clear()
      for (const callback of callbacks) callback()
    },
    armed: () => queue.size,
    cancelled,
  }
}

/** Pointerdown at (10, 10) on a 400×300 dialog whose top-left is (100, 100). */
const GESTURE_START = { x: 100, y: 100, width: 400, height: 300 }
const POINTER_ORIGIN = { x: 10, y: 10 }

const makeGesture = () => {
  const frames = makeFrames()
  const batch = createFrameBatch(frames)
  const rectRef = { current: { ...GESTURE_START } }
  const commits = []
  const frame = createDialogGestureFrame({
    batch,
    // Same shape as the host's solve closure: pointer delta → clamped rect.
    solve: (x, y) => ({
      x: GESTURE_START.x + (x - POINTER_ORIGIN.x),
      y: GESTURE_START.y + (y - POINTER_ORIGIN.y),
      width: GESTURE_START.width,
      height: GESTURE_START.height,
    }),
    rectRef,
    setRect: (rect) => commits.push({ rect, refAtSet: rectRef.current }),
  })
  return { frames, batch, frame, rectRef, commits }
}

test('one frame commits only the newest pointer position', () => {
  const { frames, frame, commits } = makeGesture()
  frame.move(20, 10)
  frame.move(30, 30)
  frame.move(50, 40)
  assert.equal(commits.length, 0, 'no commit before the frame runs')
  assert.equal(frames.armed(), 1, 'three pointermoves share one frame')
  frames.run()
  assert.equal(commits.length, 1)
  assert.deepEqual(commits[0].rect, { x: 140, y: 130, width: 400, height: 300 })
})

test('the committed rect is written to the ref before React state (N2)', () => {
  const { frames, frame, rectRef, commits } = makeGesture()
  frame.move(50, 40)
  frames.run()
  assert.deepEqual(commits[0].refAtSet, commits[0].rect, 'setRect already sees the new ref value')
  assert.deepEqual(rectRef.current, commits[0].rect, 'the persisted ref is the committed rect')
})

test('pointerup lands the release position without ever running the frame', () => {
  const { frames, frame, rectRef, commits } = makeGesture()
  frame.move(20, 10)
  frame.move(50, 60)
  assert.equal(commits.length, 0)
  const committed = frame.end(70, 80)
  assert.equal(committed, true)
  assert.equal(commits.length, 1, 'exactly one final commit')
  assert.deepEqual(commits[0].rect, { x: 160, y: 170, width: 400, height: 300 })
  assert.deepEqual(rectRef.current, commits[0].rect)
  assert.equal(frames.armed(), 0, 'the queued frame was cancelled by the settle')
  frames.run()
  assert.equal(commits.length, 1, 'the cancelled frame never commits again')
})

test('the release event coordinates win over the newest queued move', () => {
  const { frame, commits } = makeGesture()
  frame.move(20, 10)
  frame.end(30, 20)
  assert.deepEqual(commits[0].rect, { x: 120, y: 110, width: 400, height: 300 })
})

test('a press that never moved commits nothing', () => {
  const { frames, frame, rectRef, commits } = makeGesture()
  const committed = frame.end(80, 80)
  assert.equal(committed, false)
  assert.equal(commits.length, 0)
  assert.equal(frames.armed(), 0)
  assert.deepEqual(rectRef.current, GESTURE_START, 'the stored geometry is untouched')
})

test('a release after the queued frame already ran still lands the release position', () => {
  const { frames, frame, commits } = makeGesture()
  frame.move(20, 10)
  frames.run()
  assert.equal(commits.length, 1)
  const committed = frame.end(40, 10)
  assert.equal(committed, true)
  assert.equal(commits.length, 2)
  assert.deepEqual(commits[1].rect, { x: 130, y: 100, width: 400, height: 300 })
})

test('end without event coordinates falls back to the newest queued move', () => {
  const { frame, commits } = makeGesture()
  frame.move(20, 10)
  frame.move(45, 15)
  const committed = frame.end(undefined, undefined)
  assert.equal(committed, true)
  assert.deepEqual(commits[0].rect, { x: 135, y: 105, width: 400, height: 300 })
})

test('end ignores non-finite event coordinates', () => {
  const { frame, commits } = makeGesture()
  frame.move(25, 25)
  const committed = frame.end(Number.NaN, 40)
  assert.equal(committed, true)
  assert.deepEqual(commits[0].rect, { x: 115, y: 115, width: 400, height: 300 })
})

/**
 * Release-coordinate guard: only a real pointerup contributes its coordinates;
 * a pointercancel settles from the frame's newest pending sample.
 */
const releaseFor = (event) =>
  event?.type === 'pointerup' ? [event.clientX, event.clientY] : [undefined, undefined]

test('a pointercancel with 0/0 coordinates settles on the pending sample', () => {
  const { frames, frame, commits } = makeGesture()
  frame.move(20, 10)
  frame.move(30, 20)
  // Chromium reports the scroll-takeover cancel as clientX=0, clientY=0; those
  // coordinates would have solved to the top-left instead of the last sample.
  const [x, y] = releaseFor({ type: 'pointercancel', clientX: 0, clientY: 0 })
  frame.end(x, y)
  assert.equal(commits.length, 1)
  assert.deepEqual(commits[0].rect, { x: 120, y: 110, width: 400, height: 300 })
  assert.equal(frames.armed(), 0, 'the queued frame was settled synchronously')
})

test('flushing before a key edit consumes the queued sample without ending the gesture', () => {
  const { frames, batch, frame, commits } = makeGesture()
  frame.move(20, 10)
  frame.move(30, 20)
  batch.flush()
  assert.equal(frame.pending(), false)
  assert.equal(frames.armed(), 0)
  assert.deepEqual(commits.map(({ rect }) => rect), [{ x: 120, y: 110, width: 400, height: 300 }])

  frame.move(35, 25)
  const [x, y] = releaseFor({ type: 'pointercancel', clientX: 0, clientY: 0 })
  assert.equal(frame.end(x, y), true, 'cancel still settles a newer sample')
  assert.deepEqual(commits[1].rect, { x: 125, y: 115, width: 400, height: 300 })
  frames.run()
  assert.equal(commits.length, 2, 'no queued frame can reapply an older sample')
})

test('pointerup still settles on the release coordinates', () => {
  const { frame, commits } = makeGesture()
  frame.move(20, 10)
  const [x, y] = releaseFor({ type: 'pointerup', clientX: 70, clientY: 80 })
  frame.end(x, y)
  assert.deepEqual(commits[0].rect, { x: 160, y: 170, width: 400, height: 300 })
})

test('a non-finite pointer sample never arms a frame', () => {
  const { frames, frame } = makeGesture()
  frame.move(Number.NaN, 10)
  frame.move(10, Number.POSITIVE_INFINITY)
  assert.equal(frames.armed(), 0)
  assert.equal(frame.pending(), false)
})

test('dispose cancels the queued frame and forgets the sample', () => {
  const { frames, frame, commits } = makeGesture()
  frame.move(20, 10)
  frame.dispose()
  assert.equal(frame.pending(), false)
  assert.equal(frames.armed(), 0)
  frames.run()
  assert.equal(commits.length, 0)
})

test('each applied frame increments the dialog:frame counter', () => {
  // The `.66` release build ships with capture off; this case opts in.
  globalThis.__DSG_PERF__ = true
  perfReset()
  try {
    const { frames, frame } = makeGesture()
    frame.move(20, 10)
    frame.move(30, 20)
    assert.equal(perfSnapshot().counters['dialog:frame'] ?? 0, 0, 'moves alone are not frames')
    frames.run()
    assert.equal(perfSnapshot().counters['dialog:frame'], 1)
    frame.end(35, 25)
    assert.equal(perfSnapshot().counters['dialog:frame'], 2, 'the synchronous settle is one more frame')
  } finally {
    delete globalThis.__DSG_PERF__
    perfReset()
  }
})

// --- multi-frame, resize, cleanup, and re-entrancy behavior ----------------

test('multi-frame move and resize sequences coalesce per frame and land the final release', () => {
  const frames = makeFrames()
  const batch = createFrameBatch(frames)
  const rectRef = { current: { ...GESTURE_START } }
  const commits = []
  let countCalls = 0
  const frame = createDialogGestureFrame({
    batch,
    // Resize-style solver: grows width & height from the initial rect with a minimum floor.
    solve: (x, y) => ({
      x: GESTURE_START.x,
      y: GESTURE_START.y,
      width: Math.max(200, GESTURE_START.width + (x - POINTER_ORIGIN.x)),
      height: Math.max(150, GESTURE_START.height + (y - POINTER_ORIGIN.y)),
    }),
    rectRef,
    setRect: (rect) => commits.push({ rect, refAtSet: rectRef.current }),
    count: () => { countCalls += 1 },
  })

  // Frame 1: three pointer moves collapse to one resize commit.
  frame.move(20, 15)
  frame.move(40, 25)
  frame.move(60, 50)
  assert.equal(frames.armed(), 1)
  frames.run()
  assert.equal(commits.length, 1)
  assert.deepEqual(commits[0].rect, { x: 100, y: 100, width: 450, height: 340 })

  // Frame 2: two more resize moves collapse to one commit.
  frame.move(70, 55)
  frame.move(90, 80)
  assert.equal(frames.armed(), 1)
  frames.run()
  assert.equal(commits.length, 2)
  assert.deepEqual(commits[1].rect, { x: 100, y: 100, width: 480, height: 370 })

  // Final release lands immediately without waiting for another frame.
  assert.equal(frame.end(110, 90), true)
  assert.equal(commits.length, 3)
  assert.equal(countCalls, 3)
  assert.deepEqual(rectRef.current, { x: 100, y: 100, width: 500, height: 380 })
  assert.deepEqual(commits[2].refAtSet, commits[2].rect)
})

test('a null solver result skips ref mutation, setRect, and counter increments', () => {
  const frames = makeFrames()
  const rectRef = { current: { ...GESTURE_START } }
  const commits = []
  let countCalls = 0
  const frame = createDialogGestureFrame({
    batch: createFrameBatch(frames),
    solve: () => null,
    rectRef,
    setRect: (rect) => commits.push(rect),
    count: () => { countCalls += 1 },
  })

  frame.move(50, 50)
  frames.run()
  assert.equal(commits.length, 0)
  assert.equal(countCalls, 0)
  assert.deepEqual(rectRef.current, GESTURE_START)

  assert.equal(frame.end(60, 60), false)
  assert.equal(commits.length, 0)
  assert.equal(countCalls, 0)
  assert.deepEqual(rectRef.current, GESTURE_START)
})

test('end and dispose are idempotent, and dispose prevents any late end from committing', () => {
  const { frames, frame, rectRef, commits } = makeGesture()

  // Calling dispose with nothing armed is a safe no-op.
  frame.dispose()
  assert.equal(frames.armed(), 0)
  assert.equal(frame.pending(), false)

  // Move -> end settles once; a repeated end is a no-op.
  frame.move(30, 20)
  assert.equal(frame.end(40, 30), true)
  assert.equal(frame.end(90, 90), false, 'second end after settlement must not commit again')
  assert.equal(commits.length, 1)

  // Start a fresh gesture after end, then unmount mid-gesture via dispose().
  frame.move(50, 50)
  assert.equal(frame.pending(), true)
  assert.equal(frames.armed(), 1)
  frame.dispose()
  assert.equal(frame.pending(), false)
  assert.equal(frames.armed(), 0)
  assert.equal(frame.end(70, 80), false, 'end after dispose cannot resurrect an unmounted gesture')
  frames.run()
  assert.equal(commits.length, 1)
  assert.deepEqual(rectRef.current, { x: 130, y: 120, width: 400, height: 300 })
})

test('pointercancel after the queued frame already ran does not duplicate a commit', () => {
  const { frames, frame, commits } = makeGesture()
  frame.move(25, 35)
  frames.run()
  assert.equal(commits.length, 1)
  assert.equal(frame.pending(), false)
  const [x, y] = releaseFor({ type: 'pointercancel', clientX: 0, clientY: 0 })
  assert.equal(frame.end(x, y), false, 'no pending sample and no pointerup coords -> no extra commit')
  assert.equal(commits.length, 1)
})

test('re-entrant move triggered inside setRect schedules a follow-up frame cleanly', () => {
  const frames = makeFrames()
  const batch = createFrameBatch(frames)
  const rectRef = { current: { ...GESTURE_START } }
  const commits = []
  let triggeredReentry = false
  const frame = createDialogGestureFrame({
    batch,
    solve: (x, y) => ({
      x: GESTURE_START.x + (x - POINTER_ORIGIN.x),
      y: GESTURE_START.y + (y - POINTER_ORIGIN.y),
      width: GESTURE_START.width,
      height: GESTURE_START.height,
    }),
    rectRef,
    setRect: (rect) => {
      commits.push(rect)
      if (!triggeredReentry) {
        triggeredReentry = true
        frame.move(60, 70)
      }
    },
  })

  frame.move(20, 30)
  frames.run()
  assert.equal(commits.length, 1)
  assert.deepEqual(commits[0], { x: 110, y: 120, width: 400, height: 300 })
  assert.equal(frame.pending(), true, 're-entrant move stays queued for the next frame')
  assert.equal(frames.armed(), 1)

  frames.run()
  assert.equal(commits.length, 2)
  assert.deepEqual(commits[1], { x: 150, y: 160, width: 400, height: 300 })
  assert.equal(frame.pending(), false)
})
