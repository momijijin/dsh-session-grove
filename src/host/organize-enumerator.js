/**
 * Auto-organize candidate enumeration (spec §3.2).
 *
 * One `sessionQuery.listSessions()` call plus in-memory projection reads via
 * the versioned DSH adapter ports (`src/adapters/dsh-selector.js`): live rows
 * read projections, live state cells, `sessionTitle.get` and `session.seq`;
 * cold rows read cached projections, lower-format predecessor titles and
 * persistence stats. Session logs are never read — `readTitleSnapshots`,
 * `readSession` and `open().read()` are deliberately absent (spec §1.2 / §3.2,
 * test-pinned).
 *
 * Capability probing is fail-closed: a missing service yields a stable reason
 * instead of an empty candidate list (never "0 candidates").
 */

import { serviceOf as resolveService } from '../adapters/dsh-capabilities.js'
import {
  probeProjectionHost,
  readColdPredecessorTitle,
  readColdProjection,
  readColdStat,
  readLiveProjection,
  readLiveState,
} from '../adapters/dsh-selector.js'
import {
  classifyCandidate,
  deriveUpdatedAt,
  firstTextOf,
  isEligibleCandidate,
  isOrganizeSessionId,
  runAvailable,
  summarizeCounts,
} from '../core/organize-candidates.js'
import { fingerprintOf } from '../core/organize-reconcile.js'
import { effectiveArchivedSet } from '../shared/archive.js'
import { emptyDoc } from '../shared/model.js'
import { probeLlm } from './organize-llm.js'
import { runConcurrentPool } from './organize-pool.js'

/** Projection units read per session; never includes `titleInput` (no wire). */
const PROJECTION_KEYS = Object.freeze(['title', 'turnOutline', 'sessionStats', 'sessionListMetadata'])
const COLD_STAT_CONCURRENCY = 16

const serviceOf = (getService, name) => resolveService(getService, name) ?? null

/**
 * Full capability probe: the four LLM layers plus every host service the
 * organizer needs (spec §3.13). Returns `{available, reason, model}` and never
 * throws. `no-projections` here means the projection *service* is missing; the
 * projection-row variant is produced by enumeration (`no-projections` too).
 *
 * @param {(name: string) => any} getService
 */
export const probeOrganize = async (getService, { model: checkedModel } = {}) => {
  const llm = checkedModel === undefined ? await probeLlm(getService) : { available: true, model: checkedModel }
  if (!llm.available) return { available: false, reason: llm.reason, model: null }
  const model = llm.model
  const unavailable = (reason) => ({ available: false, reason, model })
  const query = serviceOf(getService, 'sessionQuery')
  if (typeof query?.listSessions !== 'function') return unavailable('no-query')
  const sessions = serviceOf(getService, 'sessions')
  if (typeof sessions?.get !== 'function') return unavailable('no-query')
  const projectionProblem = probeProjectionHost(getService)
  if (projectionProblem !== null) return unavailable(projectionProblem)
  const agents = serviceOf(getService, 'agents')
  if (typeof agents?.get !== 'function') return unavailable('no-agent')
  const registry = serviceOf(getService, 'workspaceRegistry')
  try {
    if (!Array.isArray(registry?.archivedSessionIds)) return unavailable('no-registry')
  } catch {
    return unavailable('no-registry')
  }
  return { available: true, reason: null, model }
}

/**
 * Enumerator over one profile manager. `enumerate()` returns the candidate
 * snapshot plus `all`, the header-keyed reconciliation view (spec §3.10).
 *
 * @param {{profileManager: object, getService: (name: string) => any}} options
 */
export const createOrganizeEnumerator = ({ profileManager, getService, readProfile } = {}) => {
  const titleOf = (liveSession, projection) => {
    if (liveSession !== null && liveSession !== undefined) {
      try {
        const title = serviceOf(getService, 'sessionTitle')?.get?.(liveSession)?.title
        if (typeof title === 'string') return title
      } catch {
        /* title service is optional (spec §3.2 degradation) */
      }
    }
    const projected = projection?.values?.title
    return typeof projected === 'string' ? projected : null
  }

  const predecessorTitleOf = (header) => readColdPredecessorTitle(getService, header)

  const coldStatOf = (sessionId, signal) => readColdStat(getService, sessionId, signal)

  const liveSessionOf = (sessionId) => {
    try {
      return serviceOf(getService, 'sessions')?.get?.(sessionId) ?? null
    } catch {
      return null
    }
  }

  const liveProjectionOf = (liveSession) => readLiveProjection(getService, liveSession, PROJECTION_KEYS)

  const coldProjectionOf = (header) => readColdProjection(getService, header, PROJECTION_KEYS)

  const firstTextOfRow = (liveSession, outlinePrompt) => {
    const raw =
      liveSession !== null && liveSession !== undefined
        ? readLiveState(getService, liveSession, 'titleInput')?.first?.text
        : undefined
    return firstTextOf({ live: liveSession !== null && liveSession !== undefined, rawFirstText: raw, outlinePrompt })
  }

  const runningOf = (sessionId) => {
    try {
      return serviceOf(getService, 'agents')?.get?.(sessionId)?.status === 'running'
    } catch {
      return false
    }
  }

  /**
   * @param {{mode?: 'quick'|'deep', hint?: object, probe?: object, signal?: AbortSignal, profileId?: string, beforeMetadata?: () => Promise<void>, deduplicate?: boolean, includeExcerpts?: boolean, includeGrouped?: boolean}} options
   */
  const enumerate = async ({
    mode = 'quick', hint = {}, probe: knownProbe, signal, profileId: pinnedProfileId, beforeMetadata,
    deduplicate = false, includeExcerpts = true, includeGrouped = false,
  } = {}) => {
    signal?.throwIfAborted()
    const capability = knownProbe ?? (await probeOrganize(getService))
    signal?.throwIfAborted()
    const trusted = await readProfile?.(pinnedProfileId)
    const profileId = trusted?.profileId ?? pinnedProfileId ?? await profileManager.activeId()
    signal?.throwIfAborted()
    if (!capability.available) {
      return {
        available: false,
        reason: capability.reason,
        model: capability.model,
        profileId,
        doc: null,
        docRevision: null,
        counts: null,
        candidates: [],
        all: new Map(),
      }
    }
    const peek = trusted ? { kind: 'ok', doc: trusted.doc, revision: trusted.revision } : await profileManager.peekFor(profileId)
    signal?.throwIfAborted()
    let doc
    let docRevision
    if (peek.kind === 'ok') {
      doc = peek.doc
      docRevision = peek.revision
    } else if (peek.kind === 'missing') {
      doc = emptyDoc()
      docRevision = 0
    } else {
      return {
        available: false,
        reason: 'profile-unavailable',
        model: capability.model,
        profileId,
        doc: null,
        docRevision: null,
        counts: null,
        candidates: [],
        all: new Map(),
      }
    }
    let records
    try {
      records = await serviceOf(getService, 'sessionQuery')?.listSessions?.()
    } catch {
      records = null
    }
    if (beforeMetadata) await beforeMetadata()
    signal?.throwIfAborted()
    let archivedIds
    try {
      archivedIds = serviceOf(getService, 'workspaceRegistry')?.archivedSessionIds
    } catch {
      archivedIds = undefined
    }
    if (!Array.isArray(archivedIds) || !Array.isArray(records)) {
      // Fail closed: a missing registry must not look like an empty archive.
      return {
        available: false,
        reason: !Array.isArray(archivedIds) ? 'no-registry' : 'no-query',
        model: capability.model,
        profileId,
        doc,
        docRevision,
        counts: null,
        candidates: [],
        all: new Map(),
      }
    }
    const assigned = new Map()
    for (const group of doc.groups) {
      for (const sessionId of Array.isArray(group.sessionIds) ? group.sessionIds : []) {
        if (!assigned.has(sessionId)) assigned.set(sessionId, group.id)
      }
    }
    const archivedGroups = effectiveArchivedSet(doc)
    const archived = new Set(archivedIds.filter((id) => typeof id === 'string' && id !== ''))
    const rows = []
    const candidates = []
    const all = new Map()
    const eligible = []
    const coldJobs = []
    let running = 0
    let excluded = 0
    for (const record of records) {
      signal?.throwIfAborted()
      const header = record?.header
      if (header === null || typeof header !== 'object' || typeof header.id !== 'string') continue
      const id = header.id
      if (deduplicate && (!isOrganizeSessionId(id) || all.has(id))) continue
      const live = record.live === true
      const groupId = assigned.get(id) ?? null
      const sourceGroupArchived = groupId !== null && archivedGroups.has(groupId)
      const archivedFlag = archived.has(id)
      if (!isEligibleCandidate({
        origin: header.origin,
        archived: archivedFlag,
        assigned: groupId !== null,
        includeGrouped,
        sourceGroupArchived,
      })) {
        excluded += 1
        all.set(id, {
          exists: true,
          origin: header.origin ?? null,
          archived: archivedFlag,
          groupId,
          sourceGroupArchived,
          title: null,
          fingerprint: null,
          live,
        })
        continue
      }
      const liveSession = live ? liveSessionOf(id) : null
      const isLive = live && liveSession !== null
      const projection = isLive ? liveProjectionOf(liveSession) : coldProjectionOf(header)
      const liveSnapshotFailed = isLive && projection === undefined
      const eligibleIndex = eligible.length
      eligible.push({
        id,
        header,
        groupId,
        sourceGroupArchived,
        archivedFlag,
        liveSession,
        isLive,
        projection,
        liveSnapshotFailed,
        stat: undefined,
      })
      all.set(id, null)
      if (!isLive) coldJobs.push({ eligibleIndex, id })
    }
    if (coldJobs.length > 0) {
      const stats = await runConcurrentPool(
        coldJobs,
        { concurrency: COLD_STAT_CONCURRENCY, signal },
        (job, { signal: workerSignal }) => coldStatOf(job.id, workerSignal),
      )
      for (let index = 0; index < coldJobs.length; index += 1) {
        eligible[coldJobs[index].eligibleIndex].stat = stats[index]
      }
    }
    signal?.throwIfAborted()
    for (const item of eligible) {
      const {
        id,
        header,
        groupId,
        sourceGroupArchived,
        archivedFlag,
        liveSession,
        isLive,
        projection,
        liveSnapshotFailed,
        stat,
      } = item
      const title = isLive
        ? titleOf(liveSession, projection)
        : titleOf(null, projection) ?? predecessorTitleOf(header)
      const outline = projection?.values?.turnOutline?.turns
      const turns = Array.isArray(outline) ? outline : []
      const stats = projection?.values?.sessionStats
      const blank = projection?.values?.sessionListMetadata?.blank
      const fingerprint = fingerprintOf({
        mode,
        title,
        live: isLive,
        seq: isLive ? liveSession?.seq : undefined,
        stat,
      })
      all.set(id, {
        exists: true,
        origin: header.origin ?? null,
        archived: archivedFlag,
        groupId,
        sourceGroupArchived,
        title,
        fingerprint,
        live: isLive,
      })
      const classification = classifyCandidate({
        live: isLive,
        liveSnapshotFailed,
        blank,
        hasOutlineRow: projection?.values?.turnOutline !== undefined,
        hasStatsRow: stats !== undefined,
        outlineTurns: turns.length,
        statsTurns: Number.isFinite(stats?.turns) ? stats.turns : undefined,
        coldStat: stat,
      })
      rows.push(classification)
      if (classification.kind !== 'candidate') continue
      const runningFlag = runningOf(id)
      if (runningFlag) running += 1
      const text = includeExcerpts ? firstTextOfRow(isLive ? liveSession : null, turns[0]?.prompt ?? '') : null
      candidates.push({
        id,
        title,
        live: isLive,
        turns: Number.isFinite(stats?.turns) ? stats.turns : turns.length,
        steps: Number.isFinite(stats?.steps) ? stats.steps : 0,
        ...(text === null ? {} : {
          firstText: text.text,
          firstTextSource: text.source,
          firstTextDegraded: text.degraded,
          outlineHead: turns[0] ?? null,
          outlineTail: turns.length > 1 ? turns[turns.length - 1] : null,
        }),
        current: id === hint.currentSessionId,
        running: runningFlag,
        cwd: typeof header.cwd === 'string' ? header.cwd : null,
        updatedAt: deriveUpdatedAt({
          createdAt: header.createdAt,
          lastPromptAt: projection?.values?.sessionListMetadata?.lastPromptAt,
          hintedAt: hint.updatedAtById?.[id],
        }),
        groupId,
        archived: false,
        fingerprint,
      })
    }
    const counts = { ...summarizeCounts(rows), excluded, groups: doc.groups.length, running }
    const verdict = runAvailable(counts)
    await trusted?.recheckRegistry()
    trusted?.verify()
    return {
      available: verdict.available,
      reason: verdict.reason ?? null,
      model: capability.model,
      profileId,
      doc,
      docRevision,
      counts,
      candidates,
      all,
    }
  }

  return { probe: (options) => probeOrganize(getService, options), enumerate }
}
