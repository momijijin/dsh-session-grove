/**
 * DSH client adapter for dialog geometry.
 *
 * Pure viewport math lives in src/core/dialog-geometry.js. This layer projects
 * the client preference for display and owns its localStorage representation.
 */
import { centeredDialogRect, clampDialogRect, dragDialogRect, resizeDialogRect } from '../core/dialog-geometry.js'
import { safeStorage } from './state.js'

export {
  centeredDialogRect,
  clampDialogRect,
  dragDialogRect,
  MIN_DIALOG_HEIGHT,
  MIN_DIALOG_WIDTH,
  resizeDialogRect,
} from '../core/dialog-geometry.js'

/**
 * Measure one rendered element into the plain rect the dialog state stores.
 * A missing element/method, a non-finite coordinate or a non-positive box
 * returns null so callers can fall back to the other rect source instead of
 * starting a gesture from NaN.
 */
export const dialogRectFromElement = (element) => {
  const box = element?.getBoundingClientRect?.()
  if (!box) return null
  const { left, top, width, height } = box
  if (![left, top, width, height].every((value) => Number.isFinite(value))) return null
  if (width <= 0 || height <= 0) return null
  return { x: left, y: top, width, height }
}

/**
 * Prefer the in-memory rect (the gesture source of truth) and fall back to the
 * element's live box, viewport-clamped so a CSS-centered dialog stays reachable
 * before the first measurement lands. Both missing -> null, which keeps Home
 * and reset a no-op exactly as before.
 */
export const resolveDialogRect = (refRect, measuredRect, viewportWidth, viewportHeight, fullyVisible = false) => {
  if (refRect) return refRect
  return measuredRect ? clampDialogRect(measuredRect, viewportWidth, viewportHeight, fullyVisible) : null
}

/** Save both the size and position of a resized axis so clamping reproduces its visible edges. */
export const updateDialogPreference = (preferred, start, next) => {
  const widthChanged = start.width !== next.width
  const heightChanged = start.height !== next.height
  const saveX = widthChanged || start.x !== next.x
  const saveY = heightChanged || start.y !== next.y
  if (!saveX && !saveY) return preferred
  return {
    x: saveX ? next.x : preferred.x,
    y: saveY ? next.y : preferred.y,
    width: widthChanged ? next.width : preferred.width,
    height: heightChanged ? next.height : preferred.height,
  }
}

export const projectDialogPreference = (preferred, width, height, fullyVisible, defaultSize) => {
  if (preferred) return clampDialogRect(preferred, width, height, fullyVisible)
  if (defaultSize) return centeredDialogRect(defaultSize.width, defaultSize.height, width, height, fullyVisible)
  return null
}

/** Track pointer edits in memory until the host settles the gesture. */
export const createDialogGestureGeometry = ({
  start, preferred, dir, x, y, viewportWidth, viewportHeight, fullyVisible, defaultSize,
}) => {
  let anchor = { x, y, rect: start, preferred }
  let latest = anchor
  let width = viewportWidth
  let height = viewportHeight

  // Start future pointer deltas at the last sample applied to this rectangle.
  const rebase = (rect, preferred) => {
    anchor = { ...latest, rect, preferred }
    latest = anchor
    return rect
  }

  const rectForViewport = (nextWidth, nextHeight) => {
    if (nextWidth === width && nextHeight === height) return latest.rect
    width = nextWidth
    height = nextHeight
    // Carry the edited axes forward, let the untouched ones restore from the
    // preference, and use the last pointer position as the new delta origin.
    const rect = projectDialogPreference(latest.preferred, width, height, fullyVisible, defaultSize) ??
      clampDialogRect(latest.rect, width, height, fullyVisible)
    return rebase(rect, latest.preferred)
  }

  return {
    rebase,
    rectForViewport,
    move(nextX, nextY, nextWidth, nextHeight) {
      rectForViewport(nextWidth, nextHeight)
      const dx = nextX - anchor.x
      const dy = nextY - anchor.y
      const rect = dir
        ? resizeDialogRect(anchor.rect, dir, dx, dy, width, height, fullyVisible)
        : dragDialogRect(anchor.rect, dx, dy, width, height, fullyVisible)
      const base = anchor.preferred ?? { ...anchor.rect, ...defaultSize }
      const edited = updateDialogPreference(base, anchor.rect, rect)
      latest = { x: nextX, y: nextY, rect, preferred: edited === base ? anchor.preferred : edited }
      return rect
    },
    getPreference: () => latest.preferred,
  }
}

export const DIALOG_GEOMETRY_KEY = 'dsh-session-grove.dialog.geometry.v9'

export const readDialogGeometries = (storage = safeStorage()) => {
  try {
    const raw = storage?.getItem(DIALOG_GEOMETRY_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const result = {}
    for (const [kind, rect] of Object.entries(parsed)) {
      if (!kind || !rect || typeof rect !== 'object') continue
      if (['x', 'y', 'width', 'height'].every((key) => Number.isFinite(rect[key]))) {
        result[kind] = { x: rect.x, y: rect.y, width: rect.width, height: rect.height }
      }
    }
    return result
  } catch {
    return {}
  }
}

export const saveDialogGeometry = (kind, rect, storage = safeStorage()) => {
  if (!kind || !rect) return
  try {
    const all = readDialogGeometries(storage)
    all[kind] = { x: rect.x, y: rect.y, width: rect.width, height: rect.height }
    storage?.setItem(DIALOG_GEOMETRY_KEY, JSON.stringify(all))
  } catch {
    /* blocked storage keeps the in-memory geometry */
  }
}

/** Clear all remembered dialog positions/sizes (used by Reset layout). */
export const clearDialogGeometries = (storage = safeStorage()) => {
  try {
    storage?.removeItem(DIALOG_GEOMETRY_KEY)
  } catch {
    /* ignore */
  }
}
