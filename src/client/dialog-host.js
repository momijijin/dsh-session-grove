/**
 * Modal dialog shell: geometry, focus/trap, gestures, footer and body assembly.
 * Group/session bodies live in dialog-bodies.js; profile bodies stay in
 * dialog-profile.js and profile-preview.js.
 */
import { createElement, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { clientRuntime as rt } from '../adapters/client-runtime.js'
import { dialogConfirmPayload, initialDialogSelection, isSelectionDialog, selectionIsValid } from '../core/dialog-selection.js'
import { MAX_GROUP_NAME, PLUGIN_VERSION } from '../shared/constants.js'
import { isColorHex } from '../shared/model.js'
import { DIALOG_KEYS, groupDialogBody } from './dialog-bodies.js'
import { OrganizeDialog } from './organize-dialog.js'
import {
  centeredDialogRect, createDialogGestureGeometry, dialogRectFromElement, dragDialogRect, projectDialogPreference,
  readDialogGeometries, resolveDialogRect, resizeDialogRect, saveDialogGeometry, updateDialogPreference,
} from './dialog-geometry.js'
import { createDialogGestureFrame } from './dialog-frame.js'
import { createFrameBatch } from './frame-batch.js'
import { dialogKeyboardDelta } from './dialog-keyboard.js'
import { ScrollArea } from './scroll-area.js'
import { ProfilePreviewActions, ProfilePreviewBody } from './profile-preview.js'
import { perfBeginGesture, perfCount, perfEnabled, perfEndGesture, perfNow, perfRender, perfSample, perfSpan } from './perf.js'
import {
  isProfileDialogKind,
  isProfileFormKind,
  profileDialogActions,
  profileDialogBody,
  profileDialogNameError,
  runProfileDialogAction,
} from './dialog-profile.js'

const h = createElement
const dispatch = (action, payload) => rt()?.store.dispatch(action, payload)
const ORGANIZE_DEFAULT_SIZE = Object.freeze({ width: 920, height: 700 })
const dialogViewport = () => [globalThis.innerWidth, globalThis.innerHeight]
const focusableSelector =
  'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])'

const focusableIn = (element) =>
  Array.from(element?.querySelectorAll?.(focusableSelector) ?? []).filter(
    (candidate) =>
      candidate instanceof (element?.ownerDocument?.defaultView?.HTMLElement ?? globalThis.HTMLElement) &&
      !candidate.matches?.(':disabled') &&
      !candidate.closest('[aria-hidden="true"]') &&
      candidate.getClientRects().length > 0
  )

/**
 * The delayed auto-focus must not steal focus that the user (or a test) has
 * already placed inside the open dialog. The dialog element itself, an outside
 * element, a body-like object and a null activeElement all keep auto-focus.
 */
export const shouldFocusDialogTarget = (activeElement, dialogElement) =>
  !(activeElement && dialogElement?.contains?.(activeElement) && activeElement !== dialogElement)

const canRestoreOrganizerFocus = (element) =>
  element.isConnected && !element.closest('[inert]') && !element.matches(':disabled') &&
  element.getClientRects().length > 0 && element.ownerDocument.defaultView?.getComputedStyle(element).visibility === 'visible'

const applyOrganizerScope = (backdrop, scope, direction) => {
  const { body, defaultView } = backdrop.ownerDocument
  const source = defaultView?.getComputedStyle(scope ?? body)
  backdrop.dir = direction ?? source?.direction ?? 'ltr'
  if (!scope || !source) return
  const bodyStyle = defaultView.getComputedStyle(body)
  const scopedTokens = []
  for (const name of source) {
    if (!name.startsWith('--dsw-')) continue
    const value = source.getPropertyValue(name)
    if (value !== bodyStyle.getPropertyValue(name)) scopedTokens.push([name, value])
  }
  // Leave document-wide theme tokens inherited so host theme changes still flow through.
  backdrop.style.cssText = ''
  backdrop.style.fontSize = source.fontSize
  backdrop.style.fontFamily = source.fontFamily
  if (source.colorScheme !== bodyStyle.colorScheme) backdrop.style.colorScheme = source.colorScheme
  for (const [name, value] of scopedTokens) backdrop.style.setProperty(name, value)
}

export const DialogHost = ({ store, props, sessionsById, rootRef, direction }) => {
  const perfRenderStart = perfEnabled() ? perfNow() : 0
  perfRender('DialogHost')
  const dialog = store.dialog
  const t = rt()?.t
  const dialogKind = dialog?.kind ?? ''
  const isOrganize = dialogKind === 'organize'
  const organizerScope = isOrganize ? rootRef?.current : null
  const ownerDocument = organizerScope?.ownerDocument ?? globalThis.document
  const portalBody = isOrganize && ownerDocument?.body?.nodeType === 1 ? ownerDocument.body : null
  const defaultSize = isOrganize ? ORGANIZE_DEFAULT_SIZE : null
  const isProfilePreview = dialogKind === 'profile-preview'
  const needsNameInput =
    dialogKind === 'new-group' ||
    dialogKind === 'rename-group' ||
    dialogKind === 'rename-session' ||
    isProfileFormKind(dialogKind)
  // Seed from the dialog descriptor when the host is first created (tests call
  // the component directly); the effect below still re-seeds on every dialog
  // change, which is the production path.
  const [value, setValue] = useState(() => dialog?.value ?? '')
  const [selection, setSelection] = useState(undefined)
  const [hexInput, setHexInput] = useState('')
  const [profileBusy, setProfileBusy] = useState(false)
  // Archive-group "don't ask again" checkbox: unchecked on every open, and only
  // the archive-group confirm payload carries it (other dialogs are untouched).
  const [dontAskAgain, setDontAskAgain] = useState(false)
  // Re-seed the local form state only when the edited target changes; an inline
  // error dispatch replaces the descriptor object but must keep the typed value.
  const dialogSeedRef = useRef(null)
  const inputRef = useRef(null)
  const dialogRef = useRef(null)
  const restoreFocusRef = useRef(null)
  const [dialogRect, setDialogRect] = useState(null)
  const dialogRectRef = useRef(null)
  const preferredRectRef = useRef(null)
  const keyboardGeometryChanged = useRef(false)
  const gestureRef = useRef(null)
  const debugSentRef = useRef(null)
  const showDialogRect = (rect) => {
    dialogRectRef.current = rect
    setDialogRect(rect)
  }
  const idleDialogRect = (width, height) =>
    projectDialogPreference(preferredRectRef.current, width, height, isOrganize, defaultSize)

  const refreshDialogRect = () => {
    const [width, height] = dialogViewport()
    showDialogRect(gestureRef.current?.geometry.rectForViewport(width, height) ?? idleDialogRect(width, height))
  }
  useLayoutEffect(() => {
    preferredRectRef.current = dialogKind ? readDialogGeometries()[dialogKind] ?? null : null
    keyboardGeometryChanged.current = false
    showDialogRect(idleDialogRect(...dialogViewport()))
  }, [dialogKind])

  useLayoutEffect(() => {
    if (!portalBody) return
    const backdrop = dialogRef.current?.parentElement
    if (backdrop) applyOrganizerScope(backdrop, rootRef?.current, direction)
  }, [portalBody, organizerScope, direction])

  // SPEC §9.3: Escape closes the preview through the generic dialog action; the
  // preview target/token must be cleared with it, otherwise the next switch
  // starts from a stale diff and disabled confirm.
  useEffect(() => {
    if (dialog) return
    if (store?.profilePreview?.open !== true) return
    dispatch('profile-preview-close')
  }, [dialog, store?.profilePreview?.open])

  useEffect(() => {
    if (!dialog) {
      const previous = restoreFocusRef.current
      restoreFocusRef.current = null
      if (previous && typeof previous.element.focus === 'function') {
        const doc = previous.organizer ? previous.element.ownerDocument : globalThis.document
        const active = doc?.activeElement
        if ((!active || active === doc?.body || dialogRef.current?.contains?.(active)) &&
            (!previous.organizer || canRestoreOrganizerFocus(previous.element))) {
          previous.element.focus({ preventScroll: true })
        }
      }
      return undefined
    }
    const element = dialogRef.current
    const scope = isOrganize && (rootRef?.current ?? element?.closest('.dsg-root'))
    const opener = scope && scope.querySelector('[data-testid="session-groups-profile-trigger"]')
    if (opener) {
      restoreFocusRef.current = { element: opener, organizer: true }
    } else if (!restoreFocusRef.current) {
      const active = ownerDocument?.activeElement
      if (active && active !== ownerDocument.body && !element?.contains(active)) {
        restoreFocusRef.current = { element: active, organizer: isOrganize }
      }
    }
    const timer = setTimeout(() => {
      if (!shouldFocusDialogTarget(ownerDocument?.activeElement, dialogRef.current)) return
      if (needsNameInput) {
        inputRef.current?.focus()
        inputRef.current?.select?.()
        return
      }
      const element = dialogRef.current
      if (!element) return
      const focusable = focusableIn(element)[0]
      if (focusable) {
        focusable.focus({ preventScroll: true })
      } else {
        element.focus?.({ preventScroll: true })
      }
    }, 10)
    return () => clearTimeout(timer)
  }, [dialog, ownerDocument])

  useEffect(() => {
    if (!dialog) return undefined
    const keyWindow = ownerDocument?.defaultView ?? globalThis
    // Capture on window so the shell's document-capture shortcut cannot close
    // the modal before the organizer checks what Escape may do.
    const onWindowEscape = (event) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopImmediatePropagation()
      // Commit the name as on a pointer dismissal, before the preview is disabled.
      const active = dialogRef.current?.ownerDocument.activeElement
      if (active?.matches('.dsg-organize-rename:not(:disabled)') && dialogRef.current.contains(active)) active.blur()
      rt()?.organize?.requestDismiss?.()
    }
    const onKeyDown = (event) => {
      if (event.key === 'Escape') {
        if (isOrganize) return
        event.preventDefault()
        event.stopPropagation()
        // SPEC §9.5: the rename/archive confirm dialogs return to the manage
        // list instead of dropping the whole flow.
        dispatch('dialog', {
          dialog: dialog.returnTo === 'profile-manage' ? { kind: 'profile-manage', titleKey: 'profiles.title' } : null,
        })
        return
      }
      if (event.key !== 'Tab') return
      const element = dialogRef.current
      if (!element) return
      const focusables = focusableIn(element)
      if (focusables.length === 0) {
        event.preventDefault()
        element.focus?.({ preventScroll: true })
        return
      }
      const first = focusables[0]
      const last = focusables[focusables.length - 1]
      const active = ownerDocument?.activeElement
      const inside = element.contains(active)
      const focusBoundary = (target) => target.focus({ preventScroll: !isOrganize })
      if (event.shiftKey) {
        if (!inside || active === element || active === first) {
          event.preventDefault()
          focusBoundary(last)
        }
      } else if (!inside || active === last) {
        event.preventDefault()
        focusBoundary(first)
      }
    }
    ownerDocument?.addEventListener('keydown', onKeyDown, true)
    if (isOrganize) keyWindow.addEventListener?.('keydown', onWindowEscape, true)
    return () => {
      ownerDocument?.removeEventListener('keydown', onKeyDown, true)
      if (isOrganize) keyWindow.removeEventListener?.('keydown', onWindowEscape, true)
    }
  }, [dialog, ownerDocument])

  // Measure the natural dialog once when there is no saved geometry.
  useLayoutEffect(() => {
    if (!dialog || isOrganize || dialogRect !== null) return
    const element = dialogRef.current
    if (!element || preferredRectRef.current) return
    const box = element.getBoundingClientRect()
    const titlebar = element.querySelector('.dsg-dialog-titlebar')
    const content = element.querySelector('.dsg-dialog-content')
    const actions = element.querySelector('.dsg-dialog-actions')
    // The dialog is a column flex with gap/padding chrome; the 0.5px top/bottom
    // border becomes fractional at non-1 DPR, so read it instead of assuming
    // 1px. Every dialog uses 16px padding + 12px gaps (57px); the switch
    // preview tightens to 12px padding + 8px gaps (41px).
    const borderHeight =
      (Number.parseFloat(globalThis.getComputedStyle(element).borderTopWidth) || 0) +
      (Number.parseFloat(globalThis.getComputedStyle(element).borderBottomWidth) || 0)
    const dialogChrome = isProfilePreview ? 41 : 57
    const laidOutHeight = Math.ceil(
      (titlebar?.offsetHeight ?? 0) +
        Math.ceil(content?.scrollHeight ?? 0) +
        (actions?.offsetHeight ?? 0) +
        dialogChrome +
        borderHeight
    )
    const naturalHeight = laidOutHeight || Math.ceil(box.height) || 320
    // SPEC §9.3/§9.5: the switch preview and the manage list are wider (560/420)
    // than the standard 360; save-as/rename/archive stay at 360. The preview
    // opens while its diff is still loading, so the measured natural height is
    // only the spinner row: keep a compact 320px floor (viewport-clamped) so a
    // short diff does not leave a half-empty dialog. The height is also capped
    // at 560px (viewport-clamped as well) so a long diff scrolls inside the
    // body instead of stretching the modal past the screen.
    const wideKind = dialog.kind === 'icon' || dialog.kind === 'profile-preview' || dialog.kind === 'profile-manage'
    const initialHeight = isProfilePreview
      ? Math.min(
          Math.max(naturalHeight, Math.min(Math.max(0, globalThis.innerHeight - 24), 320)),
          Math.min(560, Math.max(0, globalThis.innerHeight - 24))
        )
      : naturalHeight
    const width = isProfilePreview ? 560 : wideKind ? 420 : 360
    const height = initialHeight || 320
    const centered = centeredDialogRect(box.width || width, height, globalThis.innerWidth, globalThis.innerHeight)
    preferredRectRef.current = { ...centered, width, height }
    showDialogRect(centered)
  }, [dialog, dialogRect])

  useEffect(() => {
    if (!dialog || dialogRect === null) return undefined
    globalThis.addEventListener('resize', refreshDialogRect)
    return () => globalThis.removeEventListener('resize', refreshDialogRect)
  }, [dialog?.kind, dialogRect === null])

  useEffect(() => {
    if (rt()?.debugProbe !== true) return undefined
    if (!dialog) {
      debugSentRef.current = null
      return undefined
    }
    if (debugSentRef.current === dialog.kind) return undefined
    debugSentRef.current = dialog.kind
    const timer = setTimeout(() => {
      const element = dialogRef.current
      if (!element || typeof globalThis.getComputedStyle !== 'function') return
      try {
        const bodyStyle = globalThis.getComputedStyle(globalThis.document.body)
        const dialogStyle = globalThis.getComputedStyle(element)
        const content = element.querySelector('.dsg-dialog-content')
        const input = element.querySelector('.dsg-dialog-input')
        const confirm = element.querySelector('.dsg-dialog-confirm')
        const contentStyle = content ? globalThis.getComputedStyle(content) : null
        const inputStyle = input ? globalThis.getComputedStyle(input) : null
        const confirmStyle = confirm ? globalThis.getComputedStyle(confirm) : null
        const tokenNames = [
          '--dsw-alias-bg-layer-1',
          '--dsw-alias-bg-layer-2',
          '--dsw-alias-button-primary-fill',
          '--dsw-alias-button-primary-hover',
          '--dsw-alias-label-primary-foreground',
          '--dsw-alias-border-l3',
          '--dsw-alias-border-l4',
          '--dsw-alias-label-primary',
          '--dsw-alias-label-secondary',
          '--dsh-scrollbar-thumb',
          '--dsh-scrollbar-thumb-hover',
          '--dsw-radius-panel',
        ]
        const tokens = Object.fromEntries(tokenNames.map((name) => [name, bodyStyle.getPropertyValue(name).trim()]))
        const payload = {
          pluginVersion: PLUGIN_VERSION,
          kind: dialog.kind,
          dark: globalThis.document.body?.getAttribute?.('data-ds-dark-theme'),
          dialog: {
            rect: element.getBoundingClientRect().toJSON?.() ?? null,
            background: dialogStyle.backgroundColor,
            color: dialogStyle.color,
            border: dialogStyle.border,
            borderRadius: dialogStyle.borderRadius,
            padding: dialogStyle.padding,
          },
          content: content
            ? {
                rect: content.getBoundingClientRect().toJSON?.() ?? null,
                flex: contentStyle?.flex,
                height: contentStyle?.height,
                scrollHeight: content.scrollHeight,
              }
            : null,
          input: input
            ? {
                rect: input.getBoundingClientRect().toJSON?.() ?? null,
                display: inputStyle?.display,
                height: inputStyle?.height,
                flex: inputStyle?.flex,
                opacity: inputStyle?.opacity,
                background: inputStyle?.backgroundColor,
                color: inputStyle?.color,
                border: inputStyle?.border,
              }
            : null,
          confirm: confirm
            ? {
                background: confirmStyle?.backgroundColor,
                color: confirmStyle?.color,
                height: confirmStyle?.height,
              }
            : null,
          scrollAreas: [...element.querySelectorAll('.dsg-scroll-area')].map((area) => {
            const scroller = area.firstElementChild
            const rail = [...area.children].find((child) => child.classList?.contains('dsg-scroll-rail')) ?? null
            const thumb = rail ? [...rail.children].find((child) => child.classList?.contains('dsg-scroll-thumb')) ?? null : null
            return {
              className: scroller?.className ?? '',
              clientHeight: scroller?.clientHeight ?? null,
              scrollHeight: scroller?.scrollHeight ?? null,
              max: scroller ? scroller.scrollHeight - scroller.clientHeight : null,
              rail: rail
                ? {
                    rect: rail.getBoundingClientRect().toJSON?.() ?? null,
                    display: getComputedStyle(rail).display,
                    opacity: getComputedStyle(rail).opacity,
                    zIndex: getComputedStyle(rail).zIndex,
                  }
                : null,
              thumb: thumb
                ? {
                    rect: thumb.getBoundingClientRect().toJSON?.() ?? null,
                    display: getComputedStyle(thumb).display,
                    background: getComputedStyle(thumb).backgroundColor,
                  }
                : null,
            }
          }),
          tokens,
        }
        void globalThis.fetch?.('/dsh-session-grove/debug', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
        }).catch(() => {})
      } catch {
        /* debug probe must never affect the dialog */
      }
    }, 50)
    return () => clearTimeout(timer)
  }, [dialog?.kind])

  // The viewport can change before its resize notification. Resolve the input
  // baseline against the live bounds before deciding which axes the user edited.
  const currentDialogRect = (width, height) =>
    gestureRef.current?.geometry.rectForViewport(width, height) ?? idleDialogRect(width, height) ?? resolveDialogRect(
      dialogRectRef.current,
      dialogRectFromElement(dialogRef.current),
      width,
      height,
      isOrganize
    )

  const preferredFor = (start) =>
    preferredRectRef.current ?? { ...start, ...defaultSize }

  const keyboardDialogGeometry = () => {
    const gesture = gestureRef.current
    // Apply any earlier pointer sample before resolving the keyboard baseline.
    gesture?.batch.flush()
    const [width, height] = dialogViewport()
    const current = currentDialogRect(width, height)
    const idle = gesture
      ? idleDialogRect(width, height) ?? projectDialogPreference(gesture.start, width, height, isOrganize)
      : current
    return { width, height, current, idle, geometry: gesture?.geometry }
  }

  const beginDialogGesture = (event, dir = null) => {
    if (!dialog || event.button !== 0 || gestureRef.current) return
    if (dir === null && event.target?.closest?.('button, input, textarea, select, a')) return
    const [viewportWidth, viewportHeight] = dialogViewport()
    const start = currentDialogRect(viewportWidth, viewportHeight)
    if (!start) return
    event.preventDefault()
    event.stopPropagation()
    const gestureName = dir === null ? 'dialog-move' : 'dialog-resize'
    perfBeginGesture(gestureName)
    const doc = event.currentTarget?.ownerDocument ?? globalThis.document
    const geometry = createDialogGestureGeometry({
      start, preferred: preferredRectRef.current, dir, x: event.clientX, y: event.clientY,
      viewportWidth, viewportHeight, fullyVisible: isOrganize, defaultSize,
    })
    const batch = createFrameBatch()
    const gesture = {
      pointerId: event.pointerId,
      geometry,
      batch,
      start,
      dispose() {
        detachListeners()
        frame.dispose()
        perfEndGesture(gestureName)
      },
    }
    // SPEC §14.2.1: pointermoves only record the newest sample; one frame solves
    // and commits the rect. Viewport changes can reproject the current sample.
    const frame = createDialogGestureFrame({
      batch,
      solve: (x, y) => {
        if (gestureRef.current !== gesture) return null
        // P4: the sample covers one applied frame, not every pointermove.
        const stopMove = perfSpan('dialogGestureMoveMs')
        try {
          return geometry.move(x, y, ...dialogViewport())
        } finally {
          stopMove()
        }
      },
      rectRef: dialogRectRef,
      setRect: setDialogRect,
    })
    const ownsPointer = (pointerEvent) =>
      gestureRef.current === gesture && pointerEvent.pointerId === gesture.pointerId
    const onMove = (moveEvent) => {
      if (!ownsPointer(moveEvent)) return
      perfCount('dialog:gestureMove')
      frame.move(moveEvent.clientX, moveEvent.clientY)
    }
    const onEnd = (endEvent) => {
      if (!ownsPointer(endEvent)) return
      detachListeners()
      // pointerup/pointercancel: drop the queued frame and land the release
      // position synchronously, so the saved geometry matches the last sample.
      // Chromium reports pointercancel with clientX/clientY = 0 when scrolling
      // takes over, so only a real pointerup contributes release coordinates; a
      // cancel settles from the frame's newest pending sample instead.
      const release = endEvent.type === 'pointerup' ? endEvent : null
      try {
        frame.end(release?.clientX, release?.clientY)
        const preferred = geometry.getPreference()
        const current = preferredRectRef.current
        if (preferred && Object.keys(preferred).some((key) => preferred[key] !== current?.[key])) {
          preferredRectRef.current = preferred
          saveDialogGeometry(dialog.kind, preferred)
        }
        showDialogRect(idleDialogRect(...dialogViewport()))
      } finally {
        gestureRef.current = null
        perfEndGesture(gestureName)
      }
    }
    const detachListeners = () => {
      doc?.removeEventListener?.('pointermove', onMove)
      doc?.removeEventListener?.('pointerup', onEnd)
      doc?.removeEventListener?.('pointercancel', onEnd)
    }
    gestureRef.current = gesture
    doc?.addEventListener?.('pointermove', onMove)
    doc?.addEventListener?.('pointerup', onEnd)
    doc?.addEventListener?.('pointercancel', onEnd)
  }

  // A dialog can unmount mid-gesture; cancel its frame and document listeners
  // when the dialog is removed or replaced in the layout commit.
  useLayoutEffect(
    () => () => {
      const gesture = gestureRef.current
      gestureRef.current = null
      gesture?.dispose()
    },
    [dialogKind]
  )
  useEffect(() => {
    const seedKey = dialog
      ? `${dialog.kind}:${dialog.groupId ?? dialog.sessionId ?? dialog.profileId ?? ''}`
      : null
    if (dialogSeedRef.current === seedKey) return undefined
    dialogSeedRef.current = seedKey
    setValue(dialog?.value ?? '')
    // A new dialog/edit target starts a fresh request slot for the profile
    // footer's loading guard; an inline error on the same target keeps it.
    setProfileBusy(false)
    // The archive opt-out is per confirmation, never sticky across dialogs.
    setDontAskAgain(false)
    // Every selection dialog opens with a visible current/inferred highlight;
    // when nothing usable exists Confirm stays disabled until the user picks.
    const initial = dialog ? initialDialogSelection(dialog, store.doc) : undefined
    setSelection(initial)
    setHexInput(dialog?.kind === 'group-color' && isColorHex(initial) ? initial : '')
  }, [dialog])
  if (perfEnabled()) {
    perfCount('dialog:render')
    perfSample('dialogRenderMs', perfNow() - perfRenderStart)
  }
  if (!dialog) return null
  const close = () => {
    // SPEC §9.5: cancel/Escape on the rename/archive confirm returns to manage.
    dispatch('dialog', {
      dialog: dialog.returnTo === 'profile-manage' ? { kind: 'profile-manage', titleKey: 'profiles.title' } : null,
    })
  }
  const confirm = (payload) => rt()?.confirmDialog(dialog, payload)
  const persistDialogRect = () => {
    if (!keyboardGeometryChanged.current) return
    keyboardGeometryChanged.current = false
    saveDialogGeometry(dialog.kind, preferredRectRef.current)
  }
  const editDialogByKeyboard = (event, dir = null) => {
    const delta = dialogKeyboardDelta(event.key, event.shiftKey)
    if (delta.dx === 0 && delta.dy === 0) return
    event.preventDefault()
    const { width, height, current, idle, geometry } = keyboardDialogGeometry()
    if (!current) return
    const adjust = (rect) => dir
      ? resizeDialogRect(rect, dir, delta.dx, delta.dy, width, height, isOrganize)
      : dragDialogRect(rect, delta.dx, delta.dy, width, height, isOrganize)
    const next = adjust(current)
    const previous = preferredFor(idle)
    const pending = geometry?.getPreference() ?? previous
    const combined = updateDialogPreference(pending, current, next)
    if (combined !== pending) {
      geometry?.rebase(next, combined)
      // Keyup persists the same keyboard action on the pointer-free baseline.
      const preferred = geometry ? updateDialogPreference(previous, idle, adjust(idle)) : combined
      if (preferred !== previous) {
        preferredRectRef.current = preferred
        keyboardGeometryChanged.current = true
      }
    }
    showDialogRect(next)
  }
  const resetDialogRect = () => {
    const { width, height, current, idle, geometry } = keyboardDialogGeometry()
    if (!current) return
    const preferred = preferredFor(idle)
    const center = (rect) => centeredDialogRect(rect.width, rect.height, width, height, isOrganize)
    // Center the size that fits this viewport and persist only the position.
    const next = center(idle)
    preferredRectRef.current = { ...preferred, x: next.x, y: next.y }
    if (geometry) {
      const preview = center(current)
      const pending = { ...(geometry.getPreference() ?? preferred), x: preview.x, y: preview.y }
      showDialogRect(geometry.rebase(preview, pending))
    } else {
      showDialogRect(next)
    }
    saveDialogGeometry(dialog.kind, preferredRectRef.current)
  }
  const frameProps = {
    ref: dialogRef,
    role: 'dialog',
    tabindex: '-1',
    'aria-modal': 'true',
    'aria-labelledby': isOrganize ? 'dsg-organize-title' : 'dsg-dialog-title',
    'data-kind': dialog.kind,
    'data-positioned': dialogRect ? 'true' : 'false',
    style: dialogRect
      ? {
          left: `${dialogRect.x}px`,
          top: `${dialogRect.y}px`,
          width: `${dialogRect.width}px`,
          height: `${dialogRect.height}px`,
        }
      : undefined,
  }
  const renderTitlebar = (title, extra) => h(
    'div',
    {
      class: isOrganize ? 'dsg-dialog-titlebar dsg-organize-titlebar' : 'dsg-dialog-titlebar',
      'data-testid': 'session-groups-dialog-titlebar',
      tabindex: '0',
      'aria-label': t('dialog.moveDialog'),
      onPointerDown: (event) => beginDialogGesture(event),
      onKeyDown: (event) => {
        if (event.target !== event.currentTarget) return
        if (event.key === 'Home') {
          event.preventDefault()
          resetDialogRect()
          return
        }
        editDialogByKeyboard(event)
      },
      onKeyUp: (event) => {
        if (event.target === event.currentTarget && /^Arrow(?:Up|Down|Left|Right)$/.test(event.key)) persistDialogRect()
      },
    },
    h('div', { id: frameProps['aria-labelledby'], class: 'dsg-dialog-title' }, title),
    extra
  )
  const handles = ['n', 'e', 's', 'w', 'ne', 'nw', 'se', 'sw'].map((dir) => {
    const keyboardResizable = dir === 'se'
    return h('div', {
      key: dir,
      class: 'dsg-dialog-resizer',
      'data-dir': dir,
      ...(keyboardResizable
        ? {
            'data-testid': 'session-groups-dialog-resizer',
            tabindex: '0',
            role: 'separator',
            'aria-label': t('dialog.resizeDialog'),
          }
        : { 'aria-hidden': 'true' }),
      onKeyDown: keyboardResizable
        ? (event) => {
            if (event.key === 'Home') {
              event.preventDefault()
              resetDialogRect()
              return
            }
            editDialogByKeyboard(event, dir)
          }
        : undefined,
      onKeyUp: keyboardResizable
        ? (event) => {
            if (/^Arrow(?:Up|Down|Left|Right)$/.test(event.key)) persistDialogRect()
          }
        : undefined,
      onPointerDown: (event) => beginDialogGesture(event, dir),
    })
  })
  if (isOrganize) {
    const organizer = h(OrganizeDialog, { store, t, frameProps, renderTitlebar, handles })
    return portalBody ? createPortal(organizer, portalBody) : organizer
  }
  const errorText = dialog.error
    ? t(dialog.error === 'name-required' ? 'dialog.nameRequired' : dialog.error, dialog.errorParams ?? undefined)
    : null
  const title = isProfilePreview
    ? t('profiles.previewTitle', {
        name: dialog.targetName ?? store?.profilePreview?.targetName ?? dialog.targetId ?? '',
      })
    : t(dialog.titleKey)
  // SPEC §9.4: save-as/rename validate the name client-first (the host re-checks
  // under CAS); the error is inline and also blocks the confirm button.
  const profileNameError = profileDialogNameError({ kind: dialogKind, value, store, dialog })
  const changeProfileName = (next) => {
    setValue(next)
    if (dialog.error) dispatch('dialog', { dialog: { ...dialog, error: null, errorParams: null } })
  }
  const submitProfileForm = (event) => {
    if (event?.key !== 'Enter' || profileBusy || profileNameError !== null) return
    event.preventDefault()
    void runProfileAction()
  }
  const bodyNodes = []
  if (isProfilePreview) {
    bodyNodes.push(h(ProfilePreviewBody, { store, t, byId: sessionsById }))
  }
  const profileBody = profileDialogBody({
    store,
    t,
    dialog,
    value,
    onValueChange: changeProfileName,
    onKeyDown: submitProfileForm,
    inputRef,
  })
  if (profileBody !== null) bodyNodes.push(profileBody)
  // Group/session bodies (delete/archive/move/icon/color) live in
  // dialog-bodies.js; the shell only assembles them in order.
  const submitSelection = (nextSelection) => {
    if (!selectionIsValid(dialog, nextSelection, store.doc)) return
    confirm(dialogConfirmPayload(dialog, nextSelection))
  }
  bodyNodes.push(
    ...groupDialogBody({
      store,
      t,
      dialog,
      selection,
      onSelect: setSelection,
      dontAskAgain,
      onDontAskAgain: setDontAskAgain,
      hexInput,
      onHexInput: setHexInput,
      onClose: close,
      onSubmit: submitSelection,
    })
  )
  const needsInput = dialog.kind === 'new-group' || dialog.kind === 'rename-group' || dialog.kind === 'rename-session'
  const selectable = isSelectionDialog(dialog.kind)
  const danger = dialog.kind === 'delete-group' || dialog.kind === 'archive-running'
  const canConfirm = needsInput ? value.trim().length > 0 : selectable ? selectionIsValid(dialog, selection, store.doc) : true
  // Footer copy: delete keeps "Move and delete", archive-running keeps
  // "Stop and archive", the new archive-group confirm names its action.
  const confirmLabel = danger
    ? (dialog.kind === 'delete-group' ? t('dialog.moveAndDelete') : t('dialog.stopAndArchive'))
    : dialog.kind === 'archive-group'
      ? t(DIALOG_KEYS.archiveConfirm)
      : t('dialog.confirm')
  // SPEC §9.4/§9.5 footer: Create/Rename/Archive carry the request loading guard
  // and the client-side name error; none of them is the initial focus target.
  const runProfileAction = async () => {
    if (profileBusy) return
    setProfileBusy(true)
    try {
      await runProfileDialogAction({
        kind: dialog.kind,
        store,
        t,
        name: value,
        profileId: dialog.profileId,
      })
    } finally {
      setProfileBusy(false)
    }
  }
  const profileActions = profileDialogActions({
    kind: dialog.kind,
    t,
    busy: profileBusy,
    nameError: profileNameError,
    onClose: close,
    onRun: runProfileAction,
  })
  return h(
    'div',
    {
      class: 'dsg-dialog-backdrop',
      // Backdrop click deliberately does not close independent dialogs. The
      // user closes via Cancel/Escape or the explicit action.
    },
    h(
      'div',
      { ...frameProps, class: 'dsg-dialog', 'data-testid': 'session-groups-dialog' },
      renderTitlebar(title),
      h(
        ScrollArea,
        { className: 'dsg-dialog-content' },
        ...bodyNodes,
        needsInput
          ? h('input', {
              ref: inputRef,
              class: 'dsg-dialog-input',
              'data-testid': 'session-groups-dialog-input',
              value,
              maxlength: String(MAX_GROUP_NAME),
              placeholder: t(dialog.kind === 'rename-session' ? 'dialog.sessionNamePlaceholder' : 'dialog.namePlaceholder'),
              onChange: (event) => setValue(event.target.value),
              onKeyDown: (event) => {
                if (event.key === 'Enter' && canConfirm) confirm({ value: value.trim() })
              },
            })
          : null,
        profileNameError
          ? h(
              'div',
              {
                class: 'dsg-dialog-error',
                'data-testid': 'session-groups-profile-dialog-error',
                'aria-live': 'polite',
              },
              t(profileNameError)
            )
          : errorText
            ? h(
                'div',
                {
                  class: 'dsg-dialog-error',
                  ...(isProfileDialogKind(dialog.kind)
                    ? { 'data-testid': 'session-groups-profile-dialog-error' }
                    : {}),
                },
                errorText
              )
            : null
      ),
      h(
        'div',
        { class: isProfilePreview ? 'dsg-dialog-actions dsg-profile-preview-actions' : 'dsg-dialog-actions' },
        ...(isProfilePreview
          ? // SPEC §9.3 footer: [x] switch directly / Cancel / Switch. Confirm is
            // never the initial focus target; DialogHost focuses the checkbox.
            ProfilePreviewActions({ store, t })
          : profileActions ?? [
              h('button', { type: 'button', class: 'dsg-dialog-cancel', 'data-testid': 'session-groups-dialog-cancel', onClick: close }, t('dialog.cancel')),
              h(
                'button',
                {
                  type: 'button',
                  class: 'dsg-dialog-confirm',
                  'data-testid': 'session-groups-dialog-confirm',
                  'data-variant': danger ? 'danger' : 'primary',
                  disabled: !canConfirm,
                  onClick: () =>
                    confirm(
                      needsInput
                        ? { value: value.trim() }
                        : selectable
                          ? dialogConfirmPayload(dialog, selection)
                          : dialog.kind === 'archive-group'
                            ? { dontAskAgain }
                            : {}
                    ),
                },
                confirmLabel
              ),
            ])
      ),
      ...handles
    )
  )
}

