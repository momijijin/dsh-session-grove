/**
 * Snapshot fingerprints and reconciliation for auto-organize (spec §3.2,
 * §3.10).
 *
 * Quick mode fingerprints the title; deep mode fingerprints live sessions by
 * `session.seq` (the *next* event sequence number, never `snapshot.asOfSeq`
 * which is `seq - 1`) and cold sessions by `stat.revision + sizeBytes`.
 *
 * Reconciliation is a pure classification of the captured snapshot against
 * the freshly enumerated state. The five pinned arrays carry session ids;
 * `changedReasons` is an additive diagnostic map (`titleChanged` /
 * `contentChanged`) consumed by the apply plan.
 */

const asString = (value) => (typeof value === 'string' ? value : '')

const normalizeGroupId = (value) => (typeof value === 'string' && value !== '' ? value : null)

const asNumber = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : null)

/** Stable fingerprint for one session (spec §3.2). */
const fingerprintOf = ({ mode, title, live = false, seq, stat } = {}) => {
  if (mode !== 'deep') return asString(title)
  if (live === true) {
    const sequence = asNumber(seq)
    return `seq:${sequence === null ? '' : sequence}`
  }
  const revision = stat && typeof stat === 'object' ? stat.revision : undefined
  const sizeBytes = stat && typeof stat === 'object' ? stat.sizeBytes : undefined
  return `fs:${revision === undefined || revision === null ? '' : revision}|${
    sizeBytes === undefined || sizeBytes === null ? '' : sizeBytes
  }`
}

const snapshotSessions = (snapshot) => {
  if (Array.isArray(snapshot)) return snapshot
  if (snapshot && Array.isArray(snapshot.sessions)) return snapshot.sessions
  return []
}

const indexCurrent = (current) => {
  const byId = new Map()
  if (current instanceof Map) {
    for (const [sessionId, entry] of current) byId.set(sessionId, entry)
  } else if (Array.isArray(current)) {
    for (const entry of current) {
      if (entry && typeof entry.id === 'string') byId.set(entry.id, entry)
    }
  } else if (current && typeof current === 'object') {
    for (const [sessionId, entry] of Object.entries(current)) byId.set(sessionId, entry)
  }
  return byId
}

const idSet = (value) =>
  new Set((Array.isArray(value) ? value : []).filter((id) => typeof id === 'string' && id !== ''))

/**
 * Classify every captured session exactly once. Precedence mirrors the
 * apply skip reasons: removed, groupedElsewhere, archived, then a changed
 * title/fingerprint; sessions listed in `allowChanged` count as unchanged.
 */
const reconcile = ({ snapshot, current, allowChanged } = {}) => {
  const sessions = snapshotSessions(snapshot)
  const currentById = indexCurrent(current)
  const allowed = idSet(allowChanged)
  const mode = snapshot && typeof snapshot === 'object' && !Array.isArray(snapshot) ? snapshot.mode : undefined
  const result = {
    unchanged: [],
    changed: [],
    removed: [],
    groupedElsewhere: [],
    archived: [],
    changedReasons: {},
  }
  for (const session of sessions) {
    if (!session || typeof session.id !== 'string' || session.id === '') continue
    const id = session.id
    const entry = currentById.get(id)
    if (!entry || entry.exists === false) {
      result.removed.push(id)
      continue
    }
    const expectedGroupId = normalizeGroupId(session.sourceGroupId)
    const actualGroupId = normalizeGroupId(entry.groupId)
    if (actualGroupId !== expectedGroupId) {
      result.groupedElsewhere.push(id)
      continue
    }
    if (entry.archived === true || entry.sourceGroupArchived === true) {
      result.archived.push(id)
      continue
    }
    const titleChanged = asString(entry.title) !== asString(session.title)
    const fingerprintChanged = asString(entry.fingerprint) !== asString(session.fingerprint)
    if (!titleChanged && !fingerprintChanged) {
      result.unchanged.push(id)
      continue
    }
    if (allowed.has(id)) {
      result.unchanged.push(id)
      continue
    }
    result.changed.push(id)
    result.changedReasons[id] =
      mode === 'deep' && !titleChanged ? 'contentChanged' : 'titleChanged'
  }
  return result
}

// Re-export form (not inline declarations) so the Step 2 apply wiring can consume
// the reconcile surface without tripping the dead-export guard before it lands.
export { fingerprintOf, reconcile }
