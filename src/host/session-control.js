/**
 * Shared host session inspect / rename / archive operations consumed by both
 * the HTTP session-control routes (`session-routes.js`) and the in-process
 * native control tool (`tool.js`).
 *
 * Uses `== null` guards throughout so callers passing either `null` or
 * `undefined` from `getService` behave identically.
 */
import { serviceOf } from '../adapters/dsh-capabilities.js'

const readService = (getService, name) => serviceOf(getService, name) ?? null

const lookupLiveSession = (getService, sessionId) => {
  const sessions = readService(getService, 'sessions')
  if (sessions == null || typeof sessions.get !== 'function') return null
  try {
    return sessions.get(sessionId) ?? null
  } catch {
    return null
  }
}

const readArchivedIds = (getService) => {
  const registry = readService(getService, 'workspaceRegistry')
  return registry != null && Array.isArray(registry.archivedSessionIds) ? registry.archivedSessionIds : null
}

const readLiveTitle = (titleService, live) => {
  if (titleService == null || typeof titleService.get !== 'function') return null
  try {
    return titleService.get(live)?.title ?? null
  } catch {
    return null
  }
}

/**
 * Inspect live/archived status and current title for one session.
 */
export const inspectSession = (getService, sessionId, { includeDefaultMessage = false } = {}) => {
  const live = lookupLiveSession(getService, sessionId)
  const archivedIds = readArchivedIds(getService)
  if (live == null && archivedIds == null) {
    return {
      status: 503,
      body: { ok: false, code: 'service-unavailable', message: 'session services are unavailable' },
    }
  }
  const archived = archivedIds?.includes(sessionId) === true
  if (live == null && !archived) {
    return {
      status: 404,
      body: includeDefaultMessage
        ? { ok: false, code: 'session-not-found', message: 'session not found', sessionId }
        : { ok: false, code: 'session-not-found', sessionId },
    }
  }
  const title = live == null ? null : readLiveTitle(readService(getService, 'sessionTitle'), live)
  return {
    status: 200,
    body: { ok: true, sessionId, live: live != null, archived, title },
  }
}

/**
 * Rename a live session with an optional optimistic `expectedTitle` guard.
 *
 * `requireServicesFirst` preserves the HTTP route ordering (check `sessions` +
 * `sessionTitle` availability before `session-not-live`), whereas the native
 * tool checks `session-not-live` before `sessionTitle` availability.
 */
export const renameSession = (
  getService,
  { sessionId, title, expectedTitle },
  { requireServicesFirst = false, includeDefaultMessage = false } = {},
) => {
  const sessions = readService(getService, 'sessions')
  const titleService = readService(getService, 'sessionTitle')
  if (requireServicesFirst) {
    if (
      sessions == null ||
      typeof sessions.get !== 'function' ||
      titleService == null ||
      typeof titleService.rename !== 'function'
    ) {
      return {
        status: 503,
        body: { ok: false, code: 'service-unavailable', message: 'session services are unavailable' },
      }
    }
  }
  const live = lookupLiveSession(getService, sessionId)
  if (live == null) {
    return {
      status: 409,
      body: { ok: false, code: 'session-not-live', message: 'session title can only be changed while live' },
    }
  }
  if (!requireServicesFirst && (titleService == null || typeof titleService.rename !== 'function')) {
    return {
      status: 503,
      body: { ok: false, code: 'service-unavailable', message: 'session title service is unavailable' },
    }
  }
  const current = readLiveTitle(titleService, live)
  if (expectedTitle !== undefined && expectedTitle !== current) {
    return {
      status: 409,
      body: includeDefaultMessage
        ? { ok: false, code: 'title-changed', message: 'session title changed', expectedTitle, title: current }
        : { ok: false, code: 'title-changed', expectedTitle, title: current },
    }
  }
  if (current === title) {
    return { status: 200, body: { ok: true, sessionId, title } }
  }
  try {
    const next = titleService.rename(live, title)
    return { status: 200, body: { ok: true, sessionId, title: next?.title ?? title } }
  } catch (error) {
    return {
      status: 422,
      body: {
        ok: false,
        code: 'session-operation-failed',
        message: error instanceof Error ? error.message : String(error),
      },
    }
  }
}

/**
 * Archive or unarchive a session via `workspaceRegistry` with an optional
 * optimistic `expectedArchived` precondition.
 */
export const setSessionArchived = async (
  getService,
  { sessionId, archived, expectedArchived, stopActivity },
  { includeDefaultMessage = false } = {},
) => {
  const registry = readService(getService, 'workspaceRegistry')
  if (
    registry == null ||
    typeof registry.archiveSession !== 'function' ||
    typeof registry.unarchiveSession !== 'function'
  ) {
    return {
      status: 503,
      body: { ok: false, code: 'service-unavailable', message: 'workspace registry is unavailable' },
    }
  }
  const current = Array.isArray(registry.archivedSessionIds) && registry.archivedSessionIds.includes(sessionId)
  if (expectedArchived !== undefined && expectedArchived !== current) {
    return {
      status: 409,
      body: includeDefaultMessage
        ? {
            ok: false,
            code: 'archive-changed',
            message: 'archived state changed',
            expectedArchived,
            archived: current,
          }
        : { ok: false, code: 'archive-changed', expectedArchived, archived: current },
    }
  }
  if (current === archived) {
    return { status: 200, body: { ok: true, sessionId, archived: current } }
  }
  try {
    if (archived) {
      await registry.archiveSession(sessionId, stopActivity === true ? { stopActivity: true } : {})
    } else {
      await registry.unarchiveSession(sessionId)
    }
    return { status: 200, body: { ok: true, sessionId, archived } }
  } catch (error) {
    return {
      status: 409,
      body: {
        ok: false,
        code: 'session-operation-failed',
        message: error instanceof Error ? error.message : String(error),
      },
    }
  }
}
