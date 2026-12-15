/**
 * Cordis host plugin entry for dsh-session-grove.
 *
 * Frozen contract: docs/CONTRACTS.md §2 / §6.5.
 * - Host half mounts load/commit, diagnostics/debug, control/session routes,
 *   skill repair and the SSE revision stream; every route is guarded by the
 *   host connection fence and the relevant config gate.
 * - Records live under `dshHomePath('storages')` (fallback chain logged).
 * - Never writes workspace.json, session logs, or the official workspace
 *   registry. Session title/archive changes go through Host session services
 *   only when `controlSessions` is enabled.
 * - `apply` returns void: Cordis 4.0.5 treats a plugin's return value as its
 *   effect list, so returning data would unload the plugin. The entry is also
 *   synchronous (home resolution is sync) so route registration happens before
 *   Cordis inspects the effect list.
 *
 * @module dsh-session-grove
 */

import { dirname, join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { mkdirSync, unlinkSync, writeFileSync } from 'node:fs'
import z from '@deepseek-ai/schemastery'
import { probeConnection } from './host/fence.js'
import { resolveRecordPath } from './host/home.js'
import { logInfo, logWarn } from './host/log.js'
import { CONTROL_TOKEN_FILE_NAME, DEBUG_FILE_NAME, DEFAULT_PROFILE_ID, DIAGNOSTICS_FILE_NAME, PERF_FILE_NAME } from './host/constants.js'
import { registerRoutes } from './host/routes.js'
import { createProfileManager } from './host/profile-manager.js'
import { createChangeHub } from './host/change-hub.js'
import { removeManagedSkill, repairManagedSkill } from './host/skill-install.js'
import { createControlTool } from './host/tool.js'
import { inspectOrganizeRecoveryHealth, inspectStorageHealth } from './host/storage-health.js'
import {
  HOST_DOCTOR_SERVICES,
  HOST_ORGANIZE_REQUIRED,
  HOST_REQUIRED,
  SUPPORTED_DSH_RANGE,
  compatibilityReport,
  detectHostCapabilities,
  serviceOf,
} from './adapters/dsh-capabilities.js'
import { resolveDshVersion, selectDshAdapter } from './adapters/dsh-selector.js'
import { PLUGIN_VERSION, PERF_MEASURE_BUILD } from './shared/constants.js'

/** Cordis function-plugin name (matches the bundle patch row id). */
export const name = 'dsh-session-grove'

/**
 * Plugin-manager configuration schema (Settings → Plugins → this plugin).
 * Diagnostics are off by default; the form switch turns the local trace/HUD on.
 */
export const Config = z.object({
  diagnostics: z.boolean().default(false).volatile().description('Enable local drag diagnostics (HUD + NDJSON trace)'),
  debugProbe: z
    .boolean()
    .default(false)
    .volatile()
    .description('Enable the temporary dialog layout probe and its local .debug.ndjson route'),
  controlApi: z
    .boolean()
    .default(false)
    .volatile()
    .description('Enable the local AI control API (state/plan/apply); default off'),
  controlDestructive: z
    .boolean()
    .default(false)
    .volatile()
    .description('Allow destructive AI control operations such as group deletion'),
  controlSessions: z
    .boolean()
    .default(false)
    .volatile()
    .description('Allow AI control of session title and archived status; requires controlApi'),
  // 0.4.0-beta.66 perf capture: a config switch position only (deliberately
  // absent from the settings card, skill-repair.js CONFIG_FIELDS). The build
  // ships with `PERF_MEASURE_BUILD = false`, so this key is the host half of a
  // two-end opt-in: the client must also set the localStorage key
  // `dsh-session-grove.perf = '1'` (or `globalThis.__DSG_PERF__ = true`) to
  // start posting.
  perf: z
    .boolean()
    .default(false)
    .volatile()
    .description('Enable the local perf capture route (off by default; the client needs its own opt-in too)'),
  // 0.4.0-beta.67 auto-organize (spec §3.13): default off, volatile so the
  // settings card can toggle it without a restart. Turning it off disables the
  // entry point; the routes stay mounted and answer 403 organize-disabled.
  organize: z
    .boolean()
    .default(false)
    .volatile()
    .description('Enable AI organize (host model calls, preview then one commit); default off'),
})

/**
 * The route carrier is required. `connection` is feature-detected per request
 * (it is provided by a sibling row and may be absent from synthetic
 * compositions); a missing fence fails the routes closed with 503.
 */
export const inject = ['webServer']

/** Cordis function plugin body. Must not return data (see module comment). */
export const apply = (ctx, config = {}) => {
  const declaredVersion = resolveDshVersion(ctx)
  const selectedAdapter = selectDshAdapter(declaredVersion)
  if (declaredVersion !== null && selectedAdapter === null) {
    logWarn(ctx, `dsh-session-grove: unsupported DSH runtime version ${declaredVersion}; refusing to mount`)
    return
  }
  const hostCapabilities = selectedAdapter === null ? detectHostCapabilities(ctx) : selectedAdapter.detectHost(ctx)
  const requiredHost = selectedAdapter?.requiredHost ?? HOST_REQUIRED
  const hostCompatibility = compatibilityReport(hostCapabilities, requiredHost)
  if (!hostCompatibility.supported) {
    logWarn(ctx, `dsh-session-grove: missing host capabilities: ${hostCompatibility.missing.join(', ')}`)
  }
  const readFlag = (key) => {
    const value = config?.[key]
    if (value !== null && typeof value === 'object' && typeof value.get === 'function') return value.get() === true
    return value === true
  }
  const record = resolveRecordPath(ctx, config)
  // One manager owns every profile store; the default store comes from it so
  // the store identity stays unique (the client store and routes share it).
  const profileManager = createProfileManager({
    storageDir: record.storageDir,
    defaultRecordPath: record.filePath,
  })
  const store = profileManager.storeFor(DEFAULT_PROFILE_ID)
  const changeHub = createChangeHub()
  ctx.effect(
    () => () => changeHub.close(),
    'dsh-session-grove: close change stream',
  )
  const diagnosticsFilePath =
    typeof config.diagnosticsFilePath === 'string' && config.diagnosticsFilePath.length > 0
      ? config.diagnosticsFilePath
      : // Global artifacts are anchored to the storages directory, never to a
        // per-profile document directory (SPEC 4.6). A test seam that overrides
        // `storageDir`/`filePath` can never point diagnostics at the real home.
        join(record.storageDir, DIAGNOSTICS_FILE_NAME)
  const debugFilePath = join(record.storageDir, DEBUG_FILE_NAME)
  // 0.4.0-beta.66: the perf trace lives next to the diagnostics/debug artifacts
  // under `storages/`, never in a profile dir.
  const perfFilePath = join(record.storageDir, PERF_FILE_NAME)
  let controlToken = null
  let controlTokenPath = null
  const dshHome = dirname(record.storageDir)
  let skillStatus = null
  if (readFlag('controlApi')) {
    try {
      skillStatus = repairManagedSkill({ dshHome })
      ctx.effect(
        () => () => {
          try {
            removeManagedSkill(dshHome)
          } catch {
            /* managed skill cleanup is best effort */
          }
        },
        'dsh-session-grove: remove managed skill',
      )
    } catch (error) {
      logWarn(ctx, `dsh-session-grove: skill install failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  {
    controlToken = randomBytes(32).toString('hex')
    controlTokenPath = join(record.storageDir, CONTROL_TOKEN_FILE_NAME)
    try {
      mkdirSync(dirname(controlTokenPath), { recursive: true })
      writeFileSync(controlTokenPath, controlToken, { encoding: 'utf8', mode: 0o600 })
      ctx.effect(
        () => () => {
          try {
            unlinkSync(controlTokenPath)
          } catch {
            /* token already removed */
          }
        },
        'dsh-session-grove: remove control token',
      )
    } catch (error) {
      controlToken = null
      logWarn(ctx, `dsh-session-grove: control token unavailable: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  let doctorReport = null
  const mounted = registerRoutes(ctx, profileManager, {
    profileManager,
    diagnosticsFilePath,
    debugFilePath,
    perfFilePath,
    diagnosticsEnabled: () => readFlag('diagnostics'),
    debugProbeEnabled: () => readFlag('debugProbe'),
    // .66 capture ships off: the build constant is false, so the route only
    // accepts once the plugin's `perf` key is true AND the client opted in.
    perfEnabled: () => PERF_MEASURE_BUILD || readFlag('perf'),
    controlApiEnabled: () => readFlag('controlApi'),
    controlDestructiveEnabled: () => readFlag('controlDestructive'),
    controlSessionsEnabled: () => readFlag('controlSessions'),
    organizeEnabled: () => readFlag('organize'),
    controlToken,
    skillDshHome: dshHome,
    changeHub,
    doctorReport: () => doctorReport?.(),
  })
  doctorReport = async () => {
    const services = {}
    for (const serviceName of HOST_DOCTOR_SERVICES) {
      services[serviceName] = serviceOf(ctx, serviceName) !== undefined
    }
    const probe = probeConnection(ctx)
    const liveHostCapabilities = detectHostCapabilities(ctx)
    const liveHostCompatibility = compatibilityReport(liveHostCapabilities, requiredHost)
    const requiredOrganizeHost = selectedAdapter?.requiredOrganizeHost ?? HOST_ORGANIZE_REQUIRED
    const organizeCompatibility = compatibilityReport(liveHostCapabilities, requiredOrganizeHost)
    let storageHealth
    try {
      storageHealth = await inspectStorageHealth(record.filePath)
    } catch (error) {
      storageHealth = {
        status: 'unreadable',
        revision: null,
        error: error instanceof Error ? error.message : String(error),
        backup: false,
        quarantined: 0,
      }
    }
    let organizeRecoveryHealth
    try {
      organizeRecoveryHealth = await inspectOrganizeRecoveryHealth(record.storageDir)
    } catch (error) {
      organizeRecoveryHealth = {
        status: 'unreadable',
        error: error instanceof Error ? error.message : String(error),
        quarantined: 0,
      }
    }
    return {
      ok: true,
      protocol: 1,
      plugin: {
        name,
        version: PLUGIN_VERSION,
        supportedRange: SUPPORTED_DSH_RANGE,
        adapter: selectedAdapter?.id ?? null,
      },
      host: {
        declaredVersion,
        capabilities: liveHostCapabilities,
        startupCapabilities: hostCapabilities,
        required: [...requiredHost],
        compatibility: liveHostCompatibility,
        startupCompatibility: hostCompatibility,
        organize: {
          required: [...requiredOrganizeHost],
          compatibility: organizeCompatibility,
        },
        connection: probe.connection === undefined ? 'deferred' : 'present',
        webServerPort: Number.isInteger(ctx?.webServer?.port) ? ctx.webServer.port : null,
      },
      gates: {
        controlApi: readFlag('controlApi'),
        controlDestructive: readFlag('controlDestructive'),
        controlSessions: readFlag('controlSessions'),
      },
      storage: {
        filePath: record.filePath,
        storageDir: record.storageDir,
        source: record.storageSource,
        health: storageHealth,
        organizeRecovery: organizeRecoveryHealth,
      },
      services,
      routes: [...mounted.routes],
    }
  }
  const registerControlTool = (toolCtx) => {
    if (toolCtx?.tools === undefined || typeof toolCtx.tools.register !== 'function') return
    const effect = toolCtx.effect ?? ctx.effect
    effect(
      () =>
        toolCtx.tools.register(
          createControlTool({
            store,
            profileManager,
            getService: (serviceName) => {
              try {
                return toolCtx.get?.(serviceName) ?? ctx.get?.(serviceName) ?? null
              } catch {
                return null
              }
            },
            controlApiEnabled: () => readFlag('controlApi'),
            controlSessionsEnabled: () => readFlag('controlSessions'),
            controlDestructiveEnabled: () => readFlag('controlDestructive'),
            onCommit: (revision, source, profileId) => changeHub.publish(revision, source, profileId),
            doctorReport,
          }),
        ),
      'dsh-session-grove: register control tool',
    )
  }
  if (typeof ctx.inject === 'function') {
    ctx.inject(['tools'], registerControlTool)
  } else {
    const tools = ctx.get?.('tools')
    if (tools !== undefined) registerControlTool({ ...ctx, tools })
  }
  const probe = probeConnection(ctx)

  logInfo(
    ctx,
    `[dsh-session-grove] host ready: file=${record.filePath} storageSource=${
      record.storageSource
    } diagnostics=${diagnosticsFilePath} routes=${mounted.routes.join(',')} connectionAtApply=${
      probe.connection === undefined ? 'deferred' : 'present'
    } webServerPort=${String(ctx?.webServer?.port)}`,
  )

  // Test seam only; production callers do not pass onReady.
  if (typeof config.onReady === 'function') {
    config.onReady({
      store,
      profileManager,
      filePath: record.filePath,
      storageDir: record.storageDir,
      storageSource: record.storageSource,
      diagnosticsFilePath,
      debugFilePath,
      mounted,
    })
  }
}
