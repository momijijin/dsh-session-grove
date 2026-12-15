/**
 * The host routes.
 *
 * GET  /dsh-session-grove/load         -> active profile id + revision + document
 * POST /dsh-session-grove/commit       -> compare-and-set write to the active profile
 * POST /dsh-session-grove/diagnostics  -> append-only drag trace (0.2.5)
 * POST /dsh-session-grove/perf         -> append-only perf capture (0.4.0-beta.66)
 * GET  /dsh-session-grove/profiles     -> profile list (mounted with a profile manager)
 * GET  /dsh-session-grove/profiles/preview?id= -> read-only target preview + token
 * POST /dsh-session-grove/profiles/{create,rename,archive,activate} -> registry writes
 *
 * Frozen contract: docs/CONTRACTS.md §2.
 * Multi-profile: SPEC §4.6/4.7/5.1/5.2/5.3-5.10 (the default profile keeps the
 * legacy load/commit semantics; named profiles are health-checked with the
 * side-effect-free `peek()` before they are served or written).
 * Status matrix: 200 / 400 (unreadable body) / 405+Allow / 409 conflict /
 * 409 archive-frozen / 409 unsupported-version / 409 profile-missing|profile-unhealthy|profile-changed|
 * profile-archived|profile-in-use|profile-limit|preview-stale|registry-unhealthy /
 * 413 / 415 / 422 invalid-profile-id|profile-name-* / 503 fence-unavailable|io.
 * Responses are JSON, `cache-control: no-store`, and never set CORS headers.
 * The fence runs before method/body handling. Diagnostics writes only the
 * dedicated `.ndjson` file under `storages/`, never the official host data.
 * The 0.4.0-beta.66 `/perf` ingest is the same shape (append-only NDJSON, one
 * record per POST, bounded body/file).
 */

import { appendFile, mkdir, stat, writeFile } from 'node:fs/promises'
import { timingSafeEqual } from 'node:crypto'
import { dirname, join, resolve } from 'node:path'
import { repairManagedSkill } from './skill-install.js'
import { registerSessionRoutes } from './session-routes.js'
import { registerControlRoutes } from './control-routes.js'
import { registerOrganizeRoutes } from './organize-routes.js'
import { projectOrganizeEvent } from './organize-run-diagnostics.js'
import { registerProfileRoutes } from './profile-routes.js'
import { storageIdentity } from './storage-identity.js'
import { captureManagedStorageRead } from './managed-storage-fence.js'
import { COMMIT_PATH, DEBUG_PATH, DIAGNOSTICS_PATH, LOAD_PATH, MAX_BODY_BYTES, MAX_CONTROL_BODY_BYTES, MAX_DIAGNOSTICS_BODY_BYTES, MAX_DIAGNOSTICS_FILE_BYTES, MAX_ORGANIZE_LOG_FILE_BYTES, MAX_PERF_BODY_BYTES, MAX_PERF_FILE_BYTES, ORGANIZE_LOG_FILE_NAME, PERF_PATH, SKILL_REPAIR_PATH, DEFAULT_PROFILE_ID } from './constants.js'
import { serviceOf } from '../adapters/dsh-capabilities.js'
import { fenceRequest, probeConnection, routeAuthFor } from './fence.js'
import { logInfo, logWarn } from './log.js'
import { createLegacyProfileManager, isProfileManager } from './legacy-profile-manager.js'

import { sendJson, sendEmpty, sendMethodNotAllowed, contentTypeOf, readBoundedBody, unexpectedControlField, parseCommitBody, parseDiagnosticsBody } from './http/wire.js'
import { loadResponse, commitResponse, profileFailureResponse, profileChangedResponse, registryUnhealthyResponse, profileHealth } from './http/respond.js'

/** Record kinds the `/perf` route accepts (spec §3.2). */
const PERF_KINDS = new Set(['gesture', 'window', 'final'])
const PERF_RUN_ID_MAX = 64
const PERF_SCHEMA_VERSION = 1

/**
 * Validate one perf record envelope. The host never inspects the counters,
 * samples or state blocks (the client owns that schema): it only checks that a
 * referenced run can be reconstructed, so one request cannot append garbage.
 *
 * @returns {{ ok: true, runId: string, schemaVersion: number, record: object } | { ok: false, message: string }}
 */
const parsePerfBody = (body) => {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, message: 'body must be a JSON object' }
  }
  const { runId, schemaVersion, record } = body
  if (typeof runId !== 'string' || runId.length === 0 || runId.length > PERF_RUN_ID_MAX) {
    return { ok: false, message: `runId must be a non-empty string of at most ${String(PERF_RUN_ID_MAX)} characters` }
  }
  if (schemaVersion !== PERF_SCHEMA_VERSION) {
    return { ok: false, message: `schemaVersion must be ${String(PERF_SCHEMA_VERSION)}` }
  }
  if (record === null || typeof record !== 'object' || Array.isArray(record)) {
    return { ok: false, message: 'record must be a JSON object' }
  }
  if (!PERF_KINDS.has(record.kind)) {
    return { ok: false, message: 'record.kind must be gesture, window or final' }
  }
  return { ok: true, runId, schemaVersion, record }
}

// Keep per-file write tails across route mounts and module re-evaluations.
const organizeLogWriteRegistry = Symbol.for('dsh-session-grove.organize-log-writes.v1')
const organizeLogWrites = (globalThis[organizeLogWriteRegistry] ??= new Map())
const boundedLogWriteRegistry = Symbol.for('dsh-session-grove.bounded-log-writes.v1')
const boundedLogWrites = (globalThis[boundedLogWriteRegistry] ??= new Map())
const MAX_DEBUG_FILE_BYTES = 2 * 1024 * 1024
const DEFAULT_ORGANIZE_LOG_DRAIN_TIMEOUT_MS = 2000

const normalizeOrganizeLogDrainTimeout = (timeoutMs) =>
  typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0
    ? timeoutMs
    : DEFAULT_ORGANIZE_LOG_DRAIN_TIMEOUT_MS

const drainOrganizeLog = async (key, timeoutMs = DEFAULT_ORGANIZE_LOG_DRAIN_TIMEOUT_MS) => {
  if (key === null || organizeLogWrites.get(key) === undefined) return
  const boundMs = normalizeOrganizeLogDrainTimeout(timeoutMs)
  const timedOut = Symbol('timeout')
  let timer
  const timeoutPromise = new Promise((resolveTimeout) => {
    timer = setTimeout(() => resolveTimeout(timedOut), boundMs)
    timer.unref?.()
  })
  try {
    while (true) {
      const pending = organizeLogWrites.get(key)
      if (pending === undefined) break
      const outcome = await Promise.race([pending, timeoutPromise])
      if (outcome === timedOut) break
    }
  } catch {
    /* local logging drain must never reject teardown */
  } finally {
    clearTimeout(timer)
  }
}

const organizeLogKeyFor = (filePath) => {
  if (filePath === null) return null
  try {
    return storageIdentity(filePath)
  } catch {
    // Identity lookup is best effort for this diagnostic file.
    return process.platform === 'win32' ? filePath.toLowerCase() : filePath
  }
}

const appendBoundedLog = (filePath, payload, maxBytes) => {
  const key = organizeLogKeyFor(filePath)
  const previous = boundedLogWrites.get(key) ?? Promise.resolve()
  const write = previous.then(async () => {
    await mkdir(dirname(filePath), { recursive: true })
    try {
      const info = await stat(filePath)
      if (info.size + Buffer.byteLength(payload, 'utf8') > maxBytes) {
        // Bounded local trace: truncate rather than grow without limit.
        await writeFile(filePath, '', 'utf8')
      }
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
    }
    await appendFile(filePath, payload, 'utf8')
  })
  const settled = write.catch(() => undefined).finally(() => {
    if (boundedLogWrites.get(key) === settled) boundedLogWrites.delete(key)
  })
  boundedLogWrites.set(key, settled)
  return write
}

const enqueueOrganizeLog = (key, filePath, line) => {
  const write = (organizeLogWrites.get(key) ?? Promise.resolve()).then(async () => {
    await mkdir(dirname(filePath), { recursive: true })
    try {
      const info = await stat(filePath)
      if (info.size + Buffer.byteLength(line, 'utf8') > MAX_ORGANIZE_LOG_FILE_BYTES) {
        await writeFile(filePath, '', 'utf8')
      }
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
    }
    await appendFile(filePath, line, 'utf8')
  }).catch(() => {
    /* local logging must never break a model run */
  }).finally(() => {
    if (organizeLogWrites.get(key) === write) organizeLogWrites.delete(key)
  })
  organizeLogWrites.set(key, write)
}

export const registerRoutes = (ctx, store, options = {}) => {
  if (typeof ctx?.webServer?.register !== 'function') {
    logWarn(ctx, 'dsh-session-grove: webServer.register is unavailable; host routes are not mounted')
    return { registered: false, routes: [] }
  }
  const suppliedManager = isProfileManager(options.profileManager)
    ? options.profileManager
    : isProfileManager(store)
      ? store
      : null
  const profileManager = suppliedManager ?? createLegacyProfileManager(store)
  // The profile management routes need the registry; the legacy single-store
  // adapter keeps the historical route set (no /profiles surface at all).
  const manageProfiles =
    suppliedManager !== null && typeof suppliedManager.registry?.createProfile === 'function'
  // Legacy load/commit paths keep the default store; the control routes resolve
  // their target store per request through the manager (SPEC 6.1).
  const defaultStore = profileManager.storeFor(DEFAULT_PROFILE_ID)
  const diagnosticsFilePath =
    typeof options.diagnosticsFilePath === 'string' && options.diagnosticsFilePath.length > 0
      ? options.diagnosticsFilePath
      : null
  const debugFilePath =
    typeof options.debugFilePath === 'string' && options.debugFilePath.length > 0 ? options.debugFilePath : null
  const perfFilePath =
    typeof options.perfFilePath === 'string' && options.perfFilePath.length > 0 ? options.perfFilePath : null
  // Auto-organize records projected request, run, model and error metadata in one
  // bounded NDJSON file next to the record. The log is always on and independent
  // of opt-in drag diagnostics.
  const organizeStorageDir = profileManager.storageDir ?? (diagnosticsFilePath === null ? null : dirname(diagnosticsFilePath))
  const organizeLogFilePath = organizeStorageDir === null ? null : resolve(organizeStorageDir, ORGANIZE_LOG_FILE_NAME)
  const organizeLogKey = organizeLogKeyFor(organizeLogFilePath)
  const organizeLogDrainTimeoutMs = normalizeOrganizeLogDrainTimeout(options.organizeLogDrainTimeoutMs)
  const appendOrganizeLog = (event) => {
    if (organizeLogFilePath === null) return
    try {
      const row = projectOrganizeEvent(event)
      if (row === null) return
      enqueueOrganizeLog(organizeLogKey, organizeLogFilePath, `${JSON.stringify({ at: new Date().toISOString(), ...row })}\n`)
    } catch {
      /* local logging must never break a model run */
    }
  }
  const perfEnabled = () =>
    typeof options.perfEnabled === 'function' ? options.perfEnabled() === true : options.perfEnabled === true
  const diagnosticsEnabled = () =>
    typeof options.diagnosticsEnabled === 'function'
      ? options.diagnosticsEnabled() === true
      : options.diagnosticsEnabled !== false
  const debugProbeEnabled = () =>
    typeof options.debugProbeEnabled === 'function'
      ? options.debugProbeEnabled() === true
      : options.debugProbeEnabled === true
  const controlApiEnabled = () => (typeof options.controlApiEnabled === 'function' ? options.controlApiEnabled() === true : options.controlApiEnabled === true)
  const controlDestructiveEnabled = () => (typeof options.controlDestructiveEnabled === 'function' ? options.controlDestructiveEnabled() === true : options.controlDestructiveEnabled === true)
  const controlSessionsEnabled = () => (typeof options.controlSessionsEnabled === 'function' ? options.controlSessionsEnabled() === true : options.controlSessionsEnabled === true)
  const skillDshHome = typeof options.skillDshHome === 'string' && options.skillDshHome.length > 0 ? options.skillDshHome : null
  const organizeEnabled = () =>
    typeof options.organizeEnabled === 'function' ? options.organizeEnabled() === true : options.organizeEnabled === true
  const now = typeof options.now === 'function' ? options.now : () => Date.now()
  const changeHub = options.changeHub ?? null
  const publishChange = (revision, source, profileId = DEFAULT_PROFILE_ID) => {
    try {
      changeHub?.publish?.(revision, source, profileId)
    } catch {
      /* notification must never fail a committed write */
    }
  }
  /** SPEC 5.8/5.9: announce a global active-profile switch after create/activate. */
  const publishActive = (activeId, registryRevision) => {
    try {
      changeHub?.publishActive?.(activeId, registryRevision)
    } catch {
      /* notification must never fail a registry write */
    }
  }
  const logLoadWarning = (result) => {
    if (result.warning === undefined) return
    logWarn(
      ctx,
      `dsh-session-grove: load warning ${result.warning}: ${result.detail ?? ''} (quarantined: ${
        result.quarantinedTo ?? 'no'
      })`,
    )
  }
  const sendProfileFailure = (res, peek, activeId) => {
    const code = peek.kind === 'missing' ? 'profile-missing' : 'profile-unhealthy'
    sendJson(res, 409, profileFailureResponse(code, activeId, profileHealth(peek)).body)
  }
  const getService = (name) => serviceOf(ctx, name) ?? null
  const controlToken = typeof options.controlToken === 'string' && options.controlToken.length > 0 ? options.controlToken : null
  const hasControlToken = (req) => {
    if (controlToken === null) return false
    const header = req?.headers?.authorization
    if (typeof header !== 'string' || !header.startsWith('Bearer ')) return false
    const value = header.slice(7)
    const supplied = Buffer.from(value, 'utf8')
    const expected = Buffer.from(controlToken, 'utf8')
    return supplied.length === expected.length && timingSafeEqual(supplied, expected)
  }
  const controlDenied = (req, res) => (hasControlToken(req) ? false : fenceDenied(req, res))
  const controlUnavailable = (res) => {
    if (controlApiEnabled()) return false
    sendJson(res, 404, { ok: false, code: 'control-disabled' })
    return true
  }
  const readControlJson = async (req, res) => {
    if (contentTypeOf(req) !== 'application/json') {
      sendJson(res, 415, { ok: false, code: 'unsupported-media-type', message: 'content-type must be application/json' })
      return null
    }
    try {
      const read = await readBoundedBody(req, MAX_CONTROL_BODY_BYTES)
      if (read.tooLarge === true) {
        sendJson(res, 413, { ok: false, code: 'payload-too-large', message: 'request body is too large' })
        return null
      }
      const body = JSON.parse(read.text)
      if (body === null || typeof body !== 'object' || Array.isArray(body)) {
        sendJson(res, 422, { ok: false, code: 'invalid-body', message: 'body must be a JSON object' })
        return null
      }
      return body
    } catch {
      sendJson(res, 422, { ok: false, code: 'invalid', message: 'body is not valid JSON' })
      return null
    }
  }

  // The composition's `connection` service may arrive through a sibling row
  // after this plugin activates, so the fence is resolved per request and the
  // winning mechanism is logged once for Gate 1 diagnostics.
  const admittedPeers = new WeakMap()
  let fenceLogged = false
  const fenceDenied = (req, res) => {
    const peer = req !== null && typeof req === 'object' ? admittedPeers.get(req) : undefined
    const fence = fenceRequest(ctx, req, peer)
    if (!fenceLogged) {
      fenceLogged = true
      const probe = probeConnection(ctx)
      logInfo(
        ctx,
        `[dsh-session-grove] request fence: ${fence.via} (mode=${probe.mode} requestRejection=${String(
          probe.requestRejection,
        )} webServerAuthorize=${String(probe.webServerAuthorize)} fetchRegister=${String(probe.fetchRegister)})${
          fence.allowed ? '' : `; first request rejected: ${String(fence.status)}`
        }`,
      )
    }
    if (fence.allowed) return false
    if (!fence.available) {
      sendJson(res, 503, {
        ok: false,
        code: 'fence-unavailable',
        message: fence.clientMessage ?? 'no supported host request fence is available; refusing to serve group routes',
      })
      return true
    }
    sendEmpty(res, fence.status ?? 403)
    return true
  }

  const register = (path, handler, label, routeOptions = {}) => {
    const authFields = routeAuthFor(ctx, {
      allowControlToken: routeOptions.allowControlToken === true,
      hasControlToken,
    })
    ctx.effect(
      () =>
        ctx.webServer.register({
          kind: 'exact',
          path,
          ...authFields,
          handler: async (req, res, peer) => {
            const trackPeer = peer !== undefined && req !== null && typeof req === 'object'
            if (trackPeer) admittedPeers.set(req, peer)
            try {
              return await handler(req, res)
            } finally {
              if (trackPeer) admittedPeers.delete(req)
            }
          },
        }),
      label,
    )
    return path
  }

  const loadPath = register(
    LOAD_PATH,
    async (req, res) => {
      if (fenceDenied(req, res)) return
      if (req.method !== 'GET') {
        sendMethodNotAllowed(res, 'GET')
        return
      }
      try {
        const registryState = await profileManager.loadRegistry()
        if (registryState.degraded === true) {
          // SPEC 4.3/5.1: a degraded registry still serves the default
          // document (legacy read semantics) with an explicit warning.
          logWarn(
            ctx,
            `dsh-session-grove: profile registry degraded: ${registryState.detail ?? registryState.warning ?? ''}`,
          )
          const result = await defaultStore.load()
          logLoadWarning(result)
          const { status, body } = loadResponse(result, DEFAULT_PROFILE_ID)
          if (status === 200) body.warning = 'registry-degraded'
          sendJson(res, status, { ...body, diagnostics: diagnosticsEnabled(), debugProbe: debugProbeEnabled() })
          return
        }
        const activeId = registryState.registry.activeId
        if (activeId === DEFAULT_PROFILE_ID) {
          // The default profile keeps the legacy load semantics: a missing
          // file is a healthy empty document and corrupt/unsupported files
          // keep their historical warnings/status codes.
          const result = await defaultStore.load()
          logLoadWarning(result)
          const { status, body } = loadResponse(result, activeId)
          sendJson(res, status, { ...body, diagnostics: diagnosticsEnabled(), debugProbe: debugProbeEnabled() })
          return
        }
        // A named active profile is checked read-only first: `peek()` never
        // quarantines, so an unhealthy document is not rewritten by a read. The
        // entry comes from the same registry snapshot (one read, no TOCTOU).
        const entry = registryState.registry.profiles.find((profile) => profile.id === activeId) ?? null
        if (entry === null) {
          sendJson(res, 409, profileFailureResponse('profile-missing', activeId, { kind: 'missing' }).body)
          return
        }
        if (entry.archivedAt !== null) {
          sendJson(res, 409, profileFailureResponse('profile-unhealthy', activeId, { kind: 'archived' }).body)
          return
        }
        const peek = await profileManager.peekFor(activeId)
        if (peek.kind !== 'ok') {
          sendProfileFailure(res, peek, activeId)
          return
        }
        const { status, body } = loadResponse({ kind: 'ok', revision: peek.revision, doc: peek.doc }, activeId)
        sendJson(res, status, { ...body, diagnostics: diagnosticsEnabled(), debugProbe: debugProbeEnabled() })
      } catch (error) {
        logWarn(ctx, `dsh-session-grove: load failed: ${error instanceof Error ? error.message : String(error)}`)
        sendJson(res, 503, { ok: false, code: 'io', message: error instanceof Error ? error.message : String(error) })
      }
    },
    `dsh-session-grove: GET ${LOAD_PATH}`,
  )

  const commitPath = register(
    COMMIT_PATH,
    async (req, res) => {
      if (fenceDenied(req, res)) return
      if (req.method !== 'POST') {
        sendMethodNotAllowed(res, 'POST')
        return
      }
      if (contentTypeOf(req) !== 'application/json') {
        sendJson(res, 415, {
          ok: false,
          code: 'unsupported-media-type',
          message: 'content-type must be application/json',
        })
        return
      }

      let text
      try {
        const read = await readBoundedBody(req)
        if (read.tooLarge === true) {
          sendJson(res, 413, { ok: false, code: 'payload-too-large', message: 'request body is too large' })
          return
        }
        text = read.text
      } catch (error) {
        sendJson(res, 400, {
          ok: false,
          code: 'bad-request',
          message: `request body unreadable: ${error instanceof Error ? error.message : String(error)}`,
        })
        return
      }

      let body
      try {
        body = JSON.parse(text)
      } catch {
        sendJson(res, 422, { ok: false, code: 'invalid', message: 'body is not valid JSON' })
        return
      }

      const parsed = parseCommitBody(body)
      if (!parsed.ok) {
        sendJson(res, 422, { ok: false, code: 'invalid', message: parsed.message })
        return
      }

      try {
        const registryPath = profileManager.registryFilePath ?? profileManager.registry?.path ?? null
        const registryFresh = registryPath !== null ? captureManagedStorageRead([registryPath]) : null
        const registryState = await profileManager.loadRegistry()
        if (registryState.degraded === true) {
          sendJson(res, 409, registryUnhealthyResponse().body)
          return
        }
        const activeId = registryState.registry.activeId
        // Missing `profileId` means "the active profile" for old clients. An
        // explicit different id is rejected, never silently rewritten.
        const requestedProfileId = parsed.profileId ?? activeId
        if (requestedProfileId !== activeId) {
          const activeHealth = await profileManager.peekFor(activeId)
          const revision =
            activeHealth.kind === 'ok'
              ? activeHealth.revision
              : activeId === DEFAULT_PROFILE_ID
                ? 0
                : null
          const { status, body: payload } = profileChangedResponse(activeId, revision, registryState.revision)
          sendJson(res, status, payload)
          return
        }
        if (activeId !== DEFAULT_PROFILE_ID) {
          // Health is pre-checked read-only so a commit against a corrupt
          // named document cannot quarantine it before the CAS runs. The entry
          // comes from the same registry snapshot (one read, no TOCTOU).
          const entry = registryState.registry.profiles.find((profile) => profile.id === activeId) ?? null
          if (entry === null) {
            sendJson(res, 409, profileFailureResponse('profile-missing', activeId, { kind: 'missing' }).body)
            return
          }
          if (entry.archivedAt !== null) {
            sendJson(res, 409, profileFailureResponse('profile-unhealthy', activeId, { kind: 'archived' }).body)
            return
          }
          const health = await profileManager.peekFor(activeId)
          if (health.kind !== 'ok') {
            sendProfileFailure(res, health, activeId)
            return
          }
        }
        const verifyActiveProfileBeforeWrite = async () => {
          const fencedBefore = registryFresh !== null && !registryFresh()
          let currentRegistry =
            typeof profileManager.peekRegistry === 'function'
              ? await profileManager.peekRegistry()
              : await profileManager.loadRegistry()
          if (currentRegistry !== null && currentRegistry !== undefined && currentRegistry.kind !== 'ok' && currentRegistry.kind !== 'missing') {
            return { kind: 'registry-unhealthy' }
          }
          // If a managed registry write occurred or is currently in flight,
          // serialize through `loadRegistry()` so any concurrent switch/archive
          // settles before verifying the active non-archived profile.
          if (fencedBefore || (registryFresh !== null && !registryFresh())) {
            currentRegistry = await profileManager.loadRegistry()
          }
          if (currentRegistry?.degraded === true) {
            return { kind: 'registry-unhealthy' }
          }
          let currentActiveId = DEFAULT_PROFILE_ID
          let currentRegistryRevision = 0
          let targetEntry = activeId === DEFAULT_PROFILE_ID ? { id: DEFAULT_PROFILE_ID, archivedAt: null } : null
          if (currentRegistry?.kind === 'ok') {
            currentActiveId = currentRegistry.registry.activeId
            currentRegistryRevision = currentRegistry.revision ?? currentRegistry.registry.revision ?? 0
            targetEntry = currentRegistry.registry.profiles.find((profile) => profile.id === activeId) ?? null
          }
          if (currentActiveId !== activeId || targetEntry === null || targetEntry.archivedAt !== null) {
            const activeHealth = await profileManager.peekFor(currentActiveId).catch(() => ({ kind: 'missing' }))
            const revision =
              activeHealth.kind === 'ok'
                ? activeHealth.revision
                : currentActiveId === DEFAULT_PROFILE_ID
                  ? 0
                  : null
            return {
              kind: 'profile-changed',
              activeId: currentActiveId,
              revision,
              registryRevision: currentRegistryRevision,
            }
          }
          return null
        }
        const result = await profileManager.storeFor(activeId).commit(parsed.baseRevision, parsed.doc, {
          beforeWrite: verifyActiveProfileBeforeWrite,
        })
        if (result.kind === 'profile-changed') {
          const { status, body: payload } = profileChangedResponse(
            result.activeId,
            result.revision,
            result.registryRevision,
          )
          sendJson(res, status, payload)
          return
        }
        if (result.kind === 'registry-unhealthy') {
          sendJson(res, 409, registryUnhealthyResponse().body)
          return
        }
        const { status, body: payload } = commitResponse(result, activeId)
        if (status === 200) publishChange(payload.revision, 'http-commit', activeId)
        sendJson(res, status, payload)
      } catch (error) {
        logWarn(ctx, `dsh-session-grove: commit failed: ${error instanceof Error ? error.message : String(error)}`)
        sendJson(res, 503, { ok: false, code: 'io', message: error instanceof Error ? error.message : String(error) })
      }
    },
    `dsh-session-grove: POST ${COMMIT_PATH}`,
  )

  const diagnosticsPath = register(
    DIAGNOSTICS_PATH,
    async (req, res) => {
      if (fenceDenied(req, res)) return
      if (req.method !== 'POST') {
        sendMethodNotAllowed(res, 'POST')
        return
      }
      if (!diagnosticsEnabled()) {
        sendJson(res, 403, { ok: false, code: 'diagnostics-disabled', message: 'diagnostics are disabled' })
        return
      }
      if (contentTypeOf(req) !== 'application/json') {
        sendJson(res, 415, {
          ok: false,
          code: 'unsupported-media-type',
          message: 'content-type must be application/json',
        })
        return
      }
      if (diagnosticsFilePath === null) {
        sendJson(res, 503, { ok: false, code: 'io', message: 'diagnostics path is not configured' })
        return
      }

      let text
      try {
        const read = await readBoundedBody(req, MAX_DIAGNOSTICS_BODY_BYTES)
        if (read.tooLarge === true) {
          sendJson(res, 413, { ok: false, code: 'payload-too-large', message: 'request body is too large' })
          return
        }
        text = read.text
      } catch (error) {
        sendJson(res, 400, {
          ok: false,
          code: 'bad-request',
          message: `request body unreadable: ${error instanceof Error ? error.message : String(error)}`,
        })
        return
      }

      let body
      try {
        body = JSON.parse(text)
      } catch {
        sendJson(res, 422, { ok: false, code: 'invalid', message: 'body is not valid JSON' })
        return
      }
      const parsed = parseDiagnosticsBody(body)
      if (!parsed.ok) {
        sendJson(res, 422, { ok: false, code: 'invalid', message: parsed.message })
        return
      }

      // Append-only NDJSON; one line per event so a truncated tail loses at
      // most one record. create dir, no fsync, never touch the record file.
      const lines = parsed.events
        .map((event) =>
          JSON.stringify({
            receivedAt: new Date().toISOString(),
            runId: parsed.runId,
            schemaVersion: parsed.schemaVersion,
            event,
          })
        )
        .join('\n')
      try {
        await appendBoundedLog(diagnosticsFilePath, `${lines}\n`, MAX_DIAGNOSTICS_FILE_BYTES)
        sendJson(res, 200, { ok: true, appended: parsed.events.length })
      } catch (error) {
        logWarn(
          ctx,
          `dsh-session-grove: diagnostics append failed: ${error instanceof Error ? error.message : String(error)}`,
        )
        sendJson(res, 503, { ok: false, code: 'io', message: error instanceof Error ? error.message : String(error) })
      }
    },
    `dsh-session-grove: POST ${DIAGNOSTICS_PATH}`,
  )

  // 0.4.0-beta.66 perf ingest (spec §3.5): one record per POST,
  // append-only NDJSON, same fence / bounded body / bounded file strategy as
  // the diagnostics trace. Client opt-out only stops the POSTs; the route stays
  // registered so a reload cannot change the mounted surface.
  const perfPath = register(
    PERF_PATH,
    async (req, res) => {
      if (fenceDenied(req, res)) return
      if (req.method !== 'POST') {
        sendMethodNotAllowed(res, 'POST')
        return
      }
      if (!perfEnabled()) {
        sendJson(res, 403, { ok: false, code: 'perf-disabled', message: 'perf capture is disabled' })
        return
      }
      if (contentTypeOf(req) !== 'application/json') {
        sendJson(res, 415, {
          ok: false,
          code: 'unsupported-media-type',
          message: 'content-type must be application/json',
        })
        return
      }
      if (perfFilePath === null) {
        sendJson(res, 503, { ok: false, code: 'io', message: 'perf path is not configured' })
        return
      }

      let text
      try {
        const read = await readBoundedBody(req, MAX_PERF_BODY_BYTES)
        if (read.tooLarge === true) {
          sendJson(res, 413, { ok: false, code: 'payload-too-large', message: 'request body is too large' })
          return
        }
        text = read.text
      } catch (error) {
        sendJson(res, 400, {
          ok: false,
          code: 'bad-request',
          message: `request body unreadable: ${error instanceof Error ? error.message : String(error)}`,
        })
        return
      }

      let body
      try {
        body = JSON.parse(text)
      } catch {
        // Spec §3.5: a body that is not JSON at all is a bad request, while an
        // envelope that parses but fails validation below is 422.
        //
        // This 400 is a deliberate deviation from the diagnostics route, which
        // answers an unparseable body with 422: spec §3.5 explicitly requires
        // 400 for the perf ingest. Do not "unify" the 4xx codes here — the
        // split is the spec, not an oversight.
        sendJson(res, 400, { ok: false, code: 'bad-request', message: 'body is not valid JSON' })
        return
      }
      const parsed = parsePerfBody(body)
      if (!parsed.ok) {
        sendJson(res, 422, { ok: false, code: 'invalid', message: parsed.message })
        return
      }

      const line = JSON.stringify({
        receivedAt: new Date().toISOString(),
        runId: parsed.runId,
        schemaVersion: parsed.schemaVersion,
        record: parsed.record,
      })
      try {
        await appendBoundedLog(perfFilePath, `${line}\n`, MAX_PERF_FILE_BYTES)
        sendJson(res, 200, { ok: true })
      } catch (error) {
        logWarn(ctx, `dsh-session-grove: perf append failed: ${error instanceof Error ? error.message : String(error)}`)
        sendJson(res, 503, { ok: false, code: 'io', message: error instanceof Error ? error.message : String(error) })
      }
    },
    `dsh-session-grove: POST ${PERF_PATH}`,
  )

  const debugPath = register(
    DEBUG_PATH,
    async (req, res) => {
      if (fenceDenied(req, res)) return
      if (req.method !== 'POST') {
        sendMethodNotAllowed(res, 'POST')
        return
      }
      if (!debugProbeEnabled()) {
        sendJson(res, 404, { ok: false, code: 'debug-disabled', message: 'debug probe is disabled' })
        return
      }
      if (contentTypeOf(req) !== 'application/json') {
        sendJson(res, 415, { ok: false, code: 'unsupported-media-type', message: 'content-type must be application/json' })
        return
      }
      if (debugFilePath === null) {
        sendJson(res, 503, { ok: false, code: 'io', message: 'debug path is not configured' })
        return
      }
      let body
      try {
        const read = await readBoundedBody(req, MAX_BODY_BYTES)
        if (read.tooLarge === true) {
          sendJson(res, 413, { ok: false, code: 'payload-too-large', message: 'request body is too large' })
          return
        }
        body = JSON.parse(read.text)
      } catch (error) {
        sendJson(res, 422, {
          ok: false,
          code: 'invalid',
          message: error instanceof Error ? error.message : String(error),
        })
        return
      }
      try {
        await appendBoundedLog(
          debugFilePath,
          `${JSON.stringify({ receivedAt: new Date().toISOString(), body })}\n`,
          MAX_DEBUG_FILE_BYTES,
        )
        sendJson(res, 200, { ok: true })
      } catch (error) {
        logWarn(ctx, `dsh-session-grove: debug append failed: ${error instanceof Error ? error.message : String(error)}`)
        sendJson(res, 503, { ok: false, code: 'io', message: error instanceof Error ? error.message : String(error) })
      }
    },
    `dsh-session-grove: POST ${DEBUG_PATH}`,
  )

  // 0.4.0-beta.67 auto-organize: mounted after the debug probe and before the
  // control surface (plan §2.2). The routes stay registered and read the
  // `organize` config flag per request, exactly like the perf capture.
  const organizeRoutes = registerOrganizeRoutes({
    register,
    profileManager,
    storageDir: organizeStorageDir,
    getService,
    organizeEnabled,
    fenceDenied,
    effect: (body, label) => ctx.effect(body, label),
    now,
    log: appendOrganizeLog,
    flushLog: () => drainOrganizeLog(organizeLogKey, organizeLogDrainTimeoutMs),
    publishChange,
  })

  let controlStatePath = null
  let controlCatalogPath = null
  let controlDoctorPath = null
  let controlResolvePath = null
  let controlPlanPath = null
  let controlApplyPath = null
  let sessionInspectPath = null
  let sessionRenamePath = null
  let sessionArchivePath = null
  let skillRepairPath = null
  let eventsPath = null
  const controlRoutes = registerControlRoutes({
    register,
    profileManager,
    ctx,
    options,
    changeHub,
    fenceDenied,
    controlDenied,
    controlUnavailable,
    controlDestructiveEnabled,
    sendJson,
    sendMethodNotAllowed,
    contentTypeOf,
    readBoundedBody,
    unexpectedControlField,
    loadResponse,
    commitResponse,
    publishChange,
    logInfo,
  })
  eventsPath = controlRoutes.eventsPath
  controlDoctorPath = controlRoutes.controlDoctorPath
  controlStatePath = controlRoutes.controlStatePath
  controlCatalogPath = controlRoutes.controlCatalogPath
  controlResolvePath = controlRoutes.controlResolvePath
  controlPlanPath = controlRoutes.controlPlanPath
  controlApplyPath = controlRoutes.controlApplyPath

const sessionRoutes = registerSessionRoutes({
    register,
    controlUnavailable,
    controlDenied,
    controlSessionsEnabled,
    readControlJson,
    getService,
    sendJson,
    sendMethodNotAllowed,
    unexpectedControlField,
  })
  sessionInspectPath = sessionRoutes.sessionInspectPath
  sessionRenamePath = sessionRoutes.sessionRenamePath
  sessionArchivePath = sessionRoutes.sessionArchivePath

  if (skillDshHome !== null) {
    skillRepairPath = register(
      SKILL_REPAIR_PATH,
      async (req, res) => {
        if (fenceDenied(req, res)) return
        if (req.method !== 'POST') {
          sendMethodNotAllowed(res, 'POST')
          return
        }
        if (!controlApiEnabled()) {
          sendJson(res, 409, {
            ok: false,
            code: 'control-api-disabled',
            message: 'enable controlApi before installing or repairing the control skill',
          })
          return
        }
        try {
          const result = repairManagedSkill({ dshHome: skillDshHome })
          if (result.status === 'skipped-user-owned') {
            sendJson(res, 409, {
              ...result,
              ok: false,
              code: 'skill-user-owned',
              message: 'the existing skill is user-owned; refusing to overwrite it',
            })
            return
          }
          sendJson(res, 200, result)
        } catch (error) {
          sendJson(res, 503, {
            ok: false,
            code: 'skill-install-failed',
            message: error instanceof Error ? error.message : String(error),
          })
        }
      },
      `dsh-session-grove: POST ${SKILL_REPAIR_PATH}`,
    )
  }

  let profilesPath = null
  let profilesPreviewPath = null
  let profilesCreatePath = null
  let profilesRenamePath = null
  let profilesArchivePath = null
  let profilesActivatePath = null
  if (manageProfiles) {
    const profileRoutes = registerProfileRoutes({
      register,
      profileManager,
      fenceDenied,
      publishActive,
    })
    profilesPath = profileRoutes.profilesPath
    profilesPreviewPath = profileRoutes.previewPath
    profilesCreatePath = profileRoutes.createPath
    profilesRenamePath = profileRoutes.renamePath
    profilesArchivePath = profileRoutes.archivePath
    profilesActivatePath = profileRoutes.activatePath
  }

  return {
    registered: true,
    // Fixtures can observe the tail when they read or remove their temporary log.
    pendingOrganizeLogWrite: () => organizeLogWrites.get(organizeLogKey),
    routes: [
      loadPath,
      commitPath,
      diagnosticsPath,
      perfPath,
      ...(eventsPath === null ? [] : [eventsPath]),
      debugPath,
      organizeRoutes.statusPath,
      organizeRoutes.estimatePath,
      organizeRoutes.planPath,
      organizeRoutes.applyPath,
      organizeRoutes.cancelPath,
      organizeRoutes.runStartPath,
      organizeRoutes.runStatusPath,
      organizeRoutes.runResultPath,
      organizeRoutes.runDraftPath,
      ...(controlDoctorPath === null ? [] : [controlDoctorPath]),
      ...(controlStatePath === null ? [] : [controlStatePath, controlCatalogPath, controlResolvePath, controlPlanPath, controlApplyPath]),
      ...(sessionInspectPath === null ? [] : [sessionInspectPath, sessionRenamePath, sessionArchivePath]),
      ...(skillRepairPath === null ? [] : [skillRepairPath]),
      ...(profilesPath === null
        ? []
        : [
            profilesPath,
            profilesPreviewPath,
            profilesCreatePath,
            profilesRenamePath,
            profilesArchivePath,
            profilesActivatePath,
          ]),
    ],
  }
}
