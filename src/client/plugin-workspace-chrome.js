/**
 * Workspace-mode chrome controller.
 *
 * Official workspace mode has no plugin slot in its header, so this controller
 * owns the overlay toggle next to the shipped search control plus the narrow
 * width-retry timer. The groups view disposes it automatically.
 *
 * 0.4.0-beta.63: it forwards the one-time entry hint (copy + dismissal
 * callback) to the toggle install; `getHint` is read once at install time, and
 * a `null` result means the user already dismissed it.
 */
import { installWorkspaceToggle } from './workspace-toggle.js'

const MAX_SIDEBAR_SYNC_RETRIES = 20
const NARROW_VIEWPORT_WIDTH = 330
const BASE_RETRY_DELAY_MS = 50
const MAX_RETRY_DELAY_MS = 200

export const createWorkspaceChrome = ({
  getMode,
  getLabel,
  getHint = () => null,
  onHintDismiss,
  onToggle,
  syncSidebarWidth,
  isMounted,
  installToggle = installWorkspaceToggle,
  getViewportWidth = () => globalThis.innerWidth,
  setTimeoutImpl = (fn, ms) => setTimeout(fn, ms),
  clearTimeoutImpl = (id) => clearTimeout(id),
}) => {
  let toggle = null
  let retryTimer = null
  let retryCount = 0

  const clearRetry = () => {
    if (retryTimer !== null) clearTimeoutImpl(retryTimer)
    retryTimer = null
  }

  const syncInternal = (fromRetry) => {
    const mode = getMode()
    if (mode === 'workspace') {
      if (toggle === null) {
        toggle = installToggle({
          doc: globalThis.document,
          label: getLabel(),
          hint: getHint(),
          onToggle,
          onHintDismiss,
        })
      } else {
        toggle.setCopy?.({ label: getLabel(), hint: getHint() })
        toggle.update()
      }
    } else {
      toggle?.dispose()
      toggle = null
    }
    if (!fromRetry) retryCount = 0
    if (syncSidebarWidth()) {
      clearRetry()
      retryCount = 0
      return
    }
    const viewportWidth = getViewportWidth()
    if (typeof viewportWidth === 'number' && viewportWidth > 0 && viewportWidth <= NARROW_VIEWPORT_WIDTH) {
      clearRetry()
      return
    }
    if (retryTimer === null && retryCount < MAX_SIDEBAR_SYNC_RETRIES) {
      const delay = Math.min(MAX_RETRY_DELAY_MS, BASE_RETRY_DELAY_MS * (2 ** Math.min(retryCount, 2)))
      retryCount += 1
      retryTimer = setTimeoutImpl(() => {
        retryTimer = null
        if (isMounted()) syncInternal(true)
      }, delay)
    }
  }

  const sync = () => syncInternal(false)

  return {
    sync,
    update: () => toggle?.update(),
    dispose: () => {
      clearRetry()
      retryCount = 0
      toggle?.dispose()
      toggle = null
    },
  }
}
