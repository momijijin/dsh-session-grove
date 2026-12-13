import test from 'node:test'
import assert from 'node:assert/strict'
import {
  DIALOG_GEOMETRY_KEY,
  clampDialogRect,
  centeredDialogRect,
  clearDialogGeometries,
  createDialogGestureGeometry,
  dialogRectFromElement,
  dragDialogRect,
  projectDialogPreference,
  readDialogGeometries,
  resolveDialogRect,
  resizeDialogRect,
  saveDialogGeometry,
  updateDialogPreference,
} from '../../src/client/dialog-geometry.js'

test('dialog geometry clamps size and keeps the title bar reachable', () => {
  const rect = clampDialogRect({ x: -100, y: -100, width: 100, height: 100 }, 1200, 800)
  assert.equal(rect.x, 8)
  assert.equal(rect.y, 8)
  assert.equal(rect.width, 320)
  assert.equal(rect.height, 120)
  const huge = clampDialogRect({ x: 2000, y: 2000, width: 2000, height: 2000 }, 1200, 800)
  assert.equal(huge.width, 1080) // 90vw
  assert.equal(huge.height, 680) // 85vh
  assert.equal(huge.x, 112)
  assert.equal(huge.y, 756)
})

test('centered, drag and edge resize stay inside the viewport', () => {
  const centered = centeredDialogRect(360, 300, 1200, 800)
  assert.equal(centered.x, 420)
  assert.equal(centered.y, 250)
  const dragged = dragDialogRect(centered, 5000, -5000, 1200, 800)
  assert.equal(dragged.x, 832)
  assert.equal(dragged.y, 8)
  const grown = resizeDialogRect(centered, 'se', 100, 50, 1200, 800)
  assert.deepEqual(grown, { x: 420, y: 250, width: 460, height: 350 })
  const shrunk = resizeDialogRect(centered, 'nw', 100, 50, 1200, 800)
  assert.equal(shrunk.width, 320)
  assert.equal(shrunk.height, 250)
  assert.equal(shrunk.x, 460)
  assert.equal(shrunk.y, 300)
})

test('dialogRectFromElement reads a live DOM rect and rejects unusable boxes', () => {
  const box = (left, top, width, height) => ({ left, top, width, height })
  assert.deepEqual(
    dialogRectFromElement({ getBoundingClientRect: () => box(12, 34, 480, 320) }),
    { x: 12, y: 34, width: 480, height: 320 }
  )
  // Fractional client coordinates survive unrounded (non-1 DPR borders/offsets).
  assert.deepEqual(
    dialogRectFromElement({ getBoundingClientRect: () => box(12.5, 34.25, 480.75, 320.5) }),
    { x: 12.5, y: 34.25, width: 480.75, height: 320.5 }
  )
  assert.equal(dialogRectFromElement(null), null)
  assert.equal(dialogRectFromElement(undefined), null)
  assert.equal(dialogRectFromElement({}), null)
  assert.equal(dialogRectFromElement({ getBoundingClientRect: () => null }), null)
  assert.equal(dialogRectFromElement({ getBoundingClientRect: () => box(0, 0, 0, 320) }), null)
  assert.equal(dialogRectFromElement({ getBoundingClientRect: () => box(0, 0, 320, 0) }), null)
  assert.equal(dialogRectFromElement({ getBoundingClientRect: () => box(0, 0, 320, -10) }), null)
  assert.equal(dialogRectFromElement({ getBoundingClientRect: () => box(Number.NaN, 0, 320, 320) }), null)
  assert.equal(dialogRectFromElement({ getBoundingClientRect: () => box(0, 0, Number.POSITIVE_INFINITY, 320) }), null)
})

test('resolveDialogRect prefers the in-memory rect and clamps only a measured one', () => {
  const refRect = { x: 20, y: 30, width: 400, height: 260 }
  const measured = { x: -500, y: -500, width: 100, height: 100 }
  // The ref is the gesture source of truth: returned as-is, never re-clamped.
  assert.equal(resolveDialogRect(refRect, measured, 1200, 800), refRect)
  assert.deepEqual(resolveDialogRect(null, measured, 1200, 800), { x: 8, y: 8, width: 320, height: 120 })
  assert.deepEqual(measured, { x: -500, y: -500, width: 100, height: 100 })
  assert.equal(resolveDialogRect(null, null, 1200, 800), null)
  assert.equal(resolveDialogRect(undefined, undefined, 1200, 800), null)
})

test('dialog geometry persists per kind without touching other storage', () => {
  const map = new Map()
  const storage = { getItem: (key) => map.get(key) ?? null, setItem: (key, value) => map.set(key, String(value)) }
  saveDialogGeometry('new-group', { x: 20, y: 30, width: 400, height: 260 }, storage)
  saveDialogGeometry('icon', { x: 50, y: 60, width: 500, height: 350 }, storage)
  assert.deepEqual(readDialogGeometries(storage), {
    'new-group': { x: 20, y: 30, width: 400, height: 260 },
    icon: { x: 50, y: 60, width: 500, height: 350 },
  })
  assert.ok(map.has(DIALOG_GEOMETRY_KEY))
  map.set(DIALOG_GEOMETRY_KEY, '{broken')
  assert.deepEqual(readDialogGeometries(storage), {})
})

test('clearDialogGeometries removes only the geometry key', () => {
  const map = new Map([
    [DIALOG_GEOMETRY_KEY, JSON.stringify({ icon: { x: 1, y: 2, width: 420, height: 300 } })],
    ['unrelated', 'keep'],
  ])
  const storage = {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => map.set(key, String(value)),
    removeItem: (key) => map.delete(key),
  }
  clearDialogGeometries(storage)
  assert.equal(map.has(DIALOG_GEOMETRY_KEY), false)
  assert.equal(map.get('unrelated'), 'keep')
})

test('geometry constraints are reversible and changes preserve untouched dimensions', () => {
  const preferred = { x: 275, y: 80, width: 620, height: 600 }
  const start = clampDialogRect(preferred, 350, 410, true)
  assert.deepEqual(start, { x: 27, y: 54, width: 315, height: 348 })
  assert.deepEqual(clampDialogRect(preferred, 1200, 800, true), preferred)
  assert.equal(updateDialogPreference(preferred, start, start), preferred)

  const moved = dragDialogRect(start, -10, -12, 350, 410, true)
  assert.deepEqual(updateDialogPreference(preferred, start, moved), { x: 17, y: 42, width: 620, height: 600 })
  const resized = resizeDialogRect(start, 's', 0, -24, 350, 410, true)
  assert.deepEqual(resized, { x: 27, y: 54, width: 315, height: 324 })
  const saved = updateDialogPreference(preferred, start, resized)
  assert.deepEqual(saved, { x: 275, y: 54, width: 620, height: 324 })
  assert.deepEqual(clampDialogRect(saved, 350, 410, true), resized)
})

test('horizontal resize keeps the rendered left and right edges when the clip lifts', () => {
  const preferred = { x: 299, y: 114, width: 570, height: 600 }
  const start = clampDialogRect(preferred, 420, 410, true)
  assert.deepEqual(start, { x: 34, y: 54, width: 378, height: 348 })

  // East is the pointer handle and southeast also handles keyboard resizing.
  for (const direction of ['e', 'se']) {
    const resized = resizeDialogRect(start, direction, -30, 0, 420, 410, true)
    assert.deepEqual(resized, { x: 34, y: 54, width: 348, height: 348 })
    const saved = updateDialogPreference(preferred, start, resized)
    assert.deepEqual(saved, { x: 34, y: 114, width: 348, height: 600 })
    assert.deepEqual(clampDialogRect(saved, 420, 410, true), resized)
    assert.deepEqual(clampDialogRect(saved, 1100, 800, true), saved)
  }
})

test('diagonal resize saves both changed axes and clipped no-ops preserve the preference', () => {
  const preferred = { x: 299, y: 114, width: 570, height: 600 }
  const start = clampDialogRect(preferred, 420, 410, true)
  const blocked = resizeDialogRect(start, 'se', 30, 24, 420, 410, true)
  assert.deepEqual(blocked, start)
  assert.equal(updateDialogPreference(preferred, start, blocked), preferred)

  const resized = resizeDialogRect(start, 'nw', 30, 24, 420, 410, true)
  assert.deepEqual(resized, { x: 64, y: 78, width: 348, height: 324 })
  const saved = updateDialogPreference(preferred, start, resized)
  assert.deepEqual(saved, resized)
  assert.deepEqual(clampDialogRect(saved, 420, 410, true), resized)
  assert.deepEqual(clampDialogRect(saved, 1100, 800, true), resized)
})

test('gesture reprojects its pending width and unedited height and continues from the last pointer', () => {
  const preferred = Object.freeze({ x: 299, y: 114, width: 570, height: 600 })
  const start = clampDialogRect(preferred, 1100, 410, true)
  const makeGesture = () => createDialogGestureGeometry({
    start, preferred, dir: 'e', x: 869, y: 228, viewportWidth: 1100, viewportHeight: 410, fullyVisible: true,
  })
  const gesture = makeGesture()
  assert.deepEqual(gesture.move(839, 228, 1100, 410), { x: 299, y: 54, width: 540, height: 348 })
  assert.deepEqual(gesture.rectForViewport(1100, 800), { ...preferred, width: 540 })
  assert.deepEqual(gesture.move(838, 228, 1100, 800), { ...preferred, width: 539 })
  assert.deepEqual(gesture.getPreference(), { ...preferred, width: 539 })

  const beforeNotification = makeGesture()
  beforeNotification.move(839, 228, 1100, 410)
  assert.deepEqual(beforeNotification.move(838, 228, 1100, 800), { ...preferred, width: 539 })
  assert.deepEqual(beforeNotification.rectForViewport(1100, 800), { ...preferred, width: 539 })
})

test('a keyboard edit rebases a held pointer without discarding either input', () => {
  const preferred = { x: 299, y: 114, width: 570, height: 600 }
  const start = clampDialogRect(preferred, 1100, 410, true)
  const gesture = createDialogGestureGeometry({
    start, preferred, dir: 'e', x: 869, y: 228, viewportWidth: 1100, viewportHeight: 410, fullyVisible: true,
  })
  gesture.move(839, 228, 1100, 410)
  const expanded = gesture.rectForViewport(1100, 800)
  const resizedByKey = { ...expanded, height: 590 }
  gesture.rebase(resizedByKey, updateDialogPreference(gesture.getPreference(), expanded, resizedByKey))
  assert.deepEqual(gesture.rectForViewport(1100, 800), { ...preferred, width: 540, height: 590 })
  assert.deepEqual(gesture.move(839, 228, 1100, 800), resizedByKey, 'a stationary release preserves the edit')

  const sameAxisEdit = { ...resizedByKey, width: 550 }
  gesture.rebase(sameAxisEdit, updateDialogPreference(gesture.getPreference(), resizedByKey, sameAxisEdit))
  assert.deepEqual(gesture.move(834, 228, 1100, 800), { ...resizedByKey, width: 545 }, 'only the new pointer delta is applied')
  assert.deepEqual(gesture.rectForViewport(1100, 410), { x: 299, y: 54, width: 545, height: 348 })
  assert.deepEqual(gesture.getPreference(), { ...preferred, width: 545, height: 590 })
  assert.deepEqual(gesture.rectForViewport(1100, 800), gesture.getPreference())
})

test('a viewport change and a stationary release keep the original preference', () => {
  const preferred = { x: 299, y: 114, width: 570, height: 600 }
  const start = clampDialogRect(preferred, 420, 410, true)
  const gesture = createDialogGestureGeometry({
    start, preferred, dir: 'se', x: 411, y: 400, viewportWidth: 420, viewportHeight: 410, fullyVisible: true,
  })
  assert.deepEqual(gesture.move(420, 409, 420, 410), start, 'blocked resize leaves the current rect intact')
  assert.deepEqual(gesture.rectForViewport(1100, 800), preferred)
  assert.deepEqual(gesture.move(420, 409, 1100, 800), preferred, 'stationary release preserves projected geometry')
  assert.equal(gesture.getPreference(), preferred)
})

test('preferred geometry projects to the bounds for its dialog kind and centers an unset organizer', () => {
  const size = { width: 560, height: 600 }
  const preferred = { x: 299, y: 114, width: 570, height: 600 }
  assert.deepEqual(projectDialogPreference(null, 1100, 800, true, size), { x: 270, y: 100, ...size })
  assert.deepEqual(projectDialogPreference(null, 350, 410, true, size), { x: 17.5, y: 31, width: 315, height: 348 })
  assert.deepEqual(projectDialogPreference(preferred, 1100, 410, true, size), { ...preferred, y: 54, height: 348 })
  assert.deepEqual(projectDialogPreference(preferred, 1100, 410, false, null), { ...preferred, height: 348 })
  assert.equal(projectDialogPreference(null, 1100, 410, false, null), null)
})
