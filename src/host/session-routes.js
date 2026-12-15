/**
 * Session-control HTTP routes, delegating core session operations to
 * `session-control.js` while preserving HTTP-specific request validation and
 * response contracts.
 */
import {
  CONTROL_SESSION_ARCHIVE_PATH,
  CONTROL_SESSION_INSPECT_PATH,
  CONTROL_SESSION_RENAME_PATH,
} from './constants.js'
import { hasControlChars } from '../shared/model.js'
import { inspectSession, renameSession, setSessionArchived } from './session-control.js'

export const registerSessionRoutes = ({
  register,
  controlUnavailable,
  controlDenied,
  controlSessionsEnabled,
  readControlJson,
  getService,
  sendJson,
  sendMethodNotAllowed,
  unexpectedControlField,
}) => {
  const sessionBody = async (req, res) => {
    if (controlUnavailable(res)) return null
    if (!controlSessionsEnabled()) {
      sendJson(res, 404, { ok: false, code: 'session-controls-disabled' })
      return null
    }
    if (controlDenied(req, res)) return null
    if (req.method !== 'POST') {
      sendMethodNotAllowed(res, 'POST')
      return null
    }
    return await readControlJson(req, res)
  }

  const sessionInspectPath = register(
    CONTROL_SESSION_INSPECT_PATH,
    async (req, res) => {
      const body = await sessionBody(req, res)
      if (body === null) return
      const unexpected = unexpectedControlField(body, new Set(['sessionId']))
      if (unexpected !== null) {
        sendJson(res, 422, { ok: false, code: 'unexpected-field', message: `unexpected top-level field "${unexpected}"`, field: unexpected })
        return
      }
      if (typeof body.sessionId !== 'string' || body.sessionId.length === 0 || hasControlChars(body.sessionId)) {
        sendJson(res, 422, { ok: false, code: 'invalid-session-id', field: 'sessionId' })
        return
      }
      const result = inspectSession(getService, body.sessionId)
      sendJson(res, result.status, result.body)
    },
    `dsh-session-grove: POST ${CONTROL_SESSION_INSPECT_PATH}`,
    { allowControlToken: true },
  )

  const sessionRenamePath = register(
    CONTROL_SESSION_RENAME_PATH,
    async (req, res) => {
      const body = await sessionBody(req, res)
      if (body === null) return
      const unexpected = unexpectedControlField(body, new Set(['sessionId', 'title', 'expectedTitle']))
      if (unexpected !== null) {
        sendJson(res, 422, { ok: false, code: 'unexpected-field', message: `unexpected top-level field "${unexpected}"`, field: unexpected })
        return
      }
      if (typeof body.sessionId !== 'string' || body.sessionId.length === 0 || hasControlChars(body.sessionId)) {
        sendJson(res, 422, { ok: false, code: 'invalid-session-id', field: 'sessionId' })
        return
      }
      if (typeof body.title !== 'string' || body.title.length === 0 || hasControlChars(body.title)) {
        sendJson(res, 422, { ok: false, code: 'invalid-title', field: 'title' })
        return
      }
      if (body.expectedTitle !== undefined && (typeof body.expectedTitle !== 'string' || hasControlChars(body.expectedTitle))) {
        sendJson(res, 422, { ok: false, code: 'invalid-title', field: 'expectedTitle' })
        return
      }
      const result = renameSession(
        getService,
        { sessionId: body.sessionId, title: body.title, expectedTitle: body.expectedTitle },
        { requireServicesFirst: true },
      )
      sendJson(res, result.status, result.body)
    },
    `dsh-session-grove: POST ${CONTROL_SESSION_RENAME_PATH}`,
    { allowControlToken: true },
  )

  const sessionArchivePath = register(
    CONTROL_SESSION_ARCHIVE_PATH,
    async (req, res) => {
      const body = await sessionBody(req, res)
      if (body === null) return
      const unexpected = unexpectedControlField(body, new Set(['sessionId', 'archived', 'expectedArchived', 'stopActivity']))
      if (unexpected !== null) {
        sendJson(res, 422, { ok: false, code: 'unexpected-field', message: `unexpected top-level field "${unexpected}"`, field: unexpected })
        return
      }
      if (typeof body.sessionId !== 'string' || body.sessionId.length === 0 || hasControlChars(body.sessionId)) {
        sendJson(res, 422, { ok: false, code: 'invalid-session-id', field: 'sessionId' })
        return
      }
      if (typeof body.archived !== 'boolean') {
        sendJson(res, 422, { ok: false, code: 'invalid-archived', field: 'archived' })
        return
      }
      if (body.expectedArchived !== undefined && typeof body.expectedArchived !== 'boolean') {
        sendJson(res, 422, { ok: false, code: 'invalid-archived', field: 'expectedArchived' })
        return
      }
      if (body.stopActivity !== undefined && typeof body.stopActivity !== 'boolean') {
        sendJson(res, 422, { ok: false, code: 'invalid-stop-activity', field: 'stopActivity' })
        return
      }
      const result = await setSessionArchived(getService, {
        sessionId: body.sessionId,
        archived: body.archived,
        expectedArchived: body.expectedArchived,
        stopActivity: body.stopActivity,
      })
      sendJson(res, result.status, result.body)
    },
    `dsh-session-grove: POST ${CONTROL_SESSION_ARCHIVE_PATH}`,
    { allowControlToken: true },
  )

  return { sessionInspectPath, sessionRenamePath, sessionArchivePath }
}
