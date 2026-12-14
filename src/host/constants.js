/**
 * Host-half constants shared by the store, routes, and the Cordis entry.
 *
 * Frozen contract: docs/CONTRACTS.md §2.
 */

import { ORGANIZE_LIMITS } from '../core/organize-limits.js'

export const BASE_PATH = '/dsh-session-grove'

export const LOAD_PATH = `${BASE_PATH}/load`

export const COMMIT_PATH = `${BASE_PATH}/commit`
export const EVENTS_PATH = `${BASE_PATH}/events`

/** Diagnostics trace ingest route (0.2.5, additive; append-only NDJSON). */
export const DIAGNOSTICS_PATH = `${BASE_PATH}/diagnostics`

/** Opt-in dialog style probe (0.2.36; separate from drag diagnostics). */
export const DEBUG_PATH = `${BASE_PATH}/debug`

/** Perf capture ingest route (0.4.0-beta.66; append-only NDJSON). */
export const PERF_PATH = `${BASE_PATH}/perf`

/**
 * Multi-profile management routes (SPEC 5.3-5.8). Exact paths only: the
 * composition registers exact paths, so preview carries the target id in the
 * query string instead of introducing a path matcher.
 */
export const PROFILES_PATH = `${BASE_PATH}/profiles`
export const PROFILES_PREVIEW_PATH = `${BASE_PATH}/profiles/preview`
export const PROFILES_CREATE_PATH = `${BASE_PATH}/profiles/create`
export const PROFILES_RENAME_PATH = `${BASE_PATH}/profiles/rename`
export const PROFILES_ARCHIVE_PATH = `${BASE_PATH}/profiles/archive`
export const PROFILES_ACTIVATE_PATH = `${BASE_PATH}/profiles/activate`

/** Opt-in AI-control API (default off; registered only when enabled). */
export const CONTROL_STATE_PATH = `${BASE_PATH}/control/state`
export const CONTROL_CATALOG_PATH = `${BASE_PATH}/control/catalog`
export const CONTROL_DOCTOR_PATH = `${BASE_PATH}/control/doctor`
export const CONTROL_RESOLVE_PATH = `${BASE_PATH}/control/resolve`
export const CONTROL_PLAN_PATH = `${BASE_PATH}/control/plan`
export const CONTROL_APPLY_PATH = `${BASE_PATH}/control/apply`
export const CONTROL_SESSION_INSPECT_PATH = `${BASE_PATH}/control/session/inspect`
export const CONTROL_SESSION_RENAME_PATH = `${BASE_PATH}/control/session/rename`
export const CONTROL_SESSION_ARCHIVE_PATH = `${BASE_PATH}/control/session/archive`
export const SKILL_REPAIR_PATH = `${BASE_PATH}/skill/repair`
export const MAX_CONTROL_BODY_BYTES = 256 * 1024
export const CONTROL_TOKEN_FILE_NAME = 'dsh-session-grove.control-token'

/** Diagnostics trace file under the Harness `storages` directory. */
export const DIAGNOSTICS_FILE_NAME = 'dsh-session-grove.diagnostics.ndjson'
export const DEBUG_FILE_NAME = 'dsh-session-grove.debug.ndjson'
/** Perf capture file (0.4.0-beta.66), next to the diagnostics trace. */
export const PERF_FILE_NAME = 'dsh-session-grove.perf.ndjson'

/** Directory under the Harness home that holds the record file. */
export const STORAGE_DIR_NAME = 'storages'

/** Record file name under the storages directory. */
export const RECORD_FILE_NAME = 'dsh-session-grove.json'

/** Multi-profile registry file (SPEC 4.3); lives next to the default record. */
export const REGISTRY_FILE_NAME = 'dsh-session-grove.profiles.json'

/** Registry schema version stored in `dsh-session-grove.profiles.json`. */
export const REGISTRY_VERSION = 1

/** Directory under `storages/` holding one directory per named profile. */
export const PROFILES_DIR_NAME = 'profiles'

/** Fixed id of the default profile; its document stays at the storages root. */
export const DEFAULT_PROFILE_ID = 'default'

/**
 * Upper bound of unarchived profiles, default included (SPEC 4.3), and the
 * display-name length cap: defined once in `src/shared/profile-limits.js` and
 * re-exported here for the existing host importers.
 */
export { MAX_PROFILE_NAME, MAX_PROFILES } from '../shared/profile-limits.js'

/**
 * 0.4.0-beta.67 auto-organize surface (spec §3.15). Five exact paths, additive
 * only: there is deliberately **no** `/organize/signal` route (spec §3.12 — the
 * change hub has no arbitrary event channel, so cross-window consistency rides
 * on `storage` events plus a `visibilitychange` re-read).
 *
 * The numeric contract is taken from the core limit table so prompt budget,
 * preview hint and estimate can never drift apart (plan §2.2 / R2).
 */
export const ORGANIZE_BASE_PATH = `${BASE_PATH}/organize`
export const ORGANIZE_STATUS_PATH = `${ORGANIZE_BASE_PATH}/status`
export const ORGANIZE_RUN_START_PATH = `${ORGANIZE_BASE_PATH}/run/start`
export const ORGANIZE_RUN_STATUS_PATH = `${ORGANIZE_BASE_PATH}/run/status`
export const ORGANIZE_RUN_RESULT_PATH = `${ORGANIZE_BASE_PATH}/run/result`
export const ORGANIZE_ESTIMATE_PATH = `${ORGANIZE_BASE_PATH}/estimate`
export const ORGANIZE_PLAN_PATH = `${ORGANIZE_BASE_PATH}/plan`
export const ORGANIZE_APPLY_PATH = `${ORGANIZE_BASE_PATH}/apply`
export const ORGANIZE_CANCEL_PATH = `${ORGANIZE_BASE_PATH}/cancel`

/** Organize request bodies are preview payloads, so 64 KiB is generous (spec §3.15). */
export const MAX_ORGANIZE_BODY_BYTES = 64 * 1024

/** A generated plan stays replayable for 15 minutes (spec §3.10). */
export const ORGANIZE_PLAN_TTL_MS = 15 * 60 * 1000

/** `organize/status` enumeration cache: profileId + doc revision, 30 seconds (spec §3.2). */
export const ORGANIZE_STATUS_CACHE_MS = 30 * 1000

/** Deep summary calls run three at a time (spec §3.4, core limit table). */
export const ORGANIZE_DEEP_CONCURRENCY = ORGANIZE_LIMITS.ORGANIZE_CONCURRENCY

/** One quick/cluster call is abandoned after 90 seconds (spec §3.3). */
export const ORGANIZE_QUICK_DEADLINE_MS = 90 * 1000

/** One deep per-session summary is abandoned after 45 seconds (spec §3.4). */
export const ORGANIZE_SUMMARY_DEADLINE_MS = 45 * 1000

/** Wire body ceiling from the contract: 256 KiB. */
export const MAX_BODY_BYTES = 256 * 1024

/** Diagnostics batch ceiling: bounded body and bounded event count. */
export const MAX_DIAGNOSTICS_BODY_BYTES = 256 * 1024
export const MAX_DIAGNOSTICS_EVENTS = 500

/** 0.2.18: keep the local trace bounded; truncate before appending past 8 MiB. */
export const MAX_DIAGNOSTICS_FILE_BYTES = 8 * 1024 * 1024

/** Auto-organize run log: durable metadata, bounded and separate from drag trace. */
export const ORGANIZE_LOG_FILE_NAME = 'dsh-session-grove.organize.ndjson'
export const MAX_ORGANIZE_LOG_FILE_BYTES = 2 * 1024 * 1024

/**
 * 0.4.0-beta.66 perf capture bounds. One record per POST is tiny
 * (counters + summaries + at most 20 raw LoAF entries), so the body ceiling is
 * deliberately smaller than the diagnostics batch, and the file is truncated
 * instead of growing forever.
 */
export const MAX_PERF_BODY_BYTES = 64 * 1024
export const MAX_PERF_FILE_BYTES = 4 * 1024 * 1024
