/**
 * Apply-plan generation for auto-organize (spec §3.10).
 *
 * The host route never writes the doc: this module turns the accepted
 * preview (new groups + assignments) plus the reconciliation result into the
 * next candidate GroupDoc. It re-runs the same normalization/merge rules as
 * plan generation, creates only non-empty new groups, skips archived/unknown
 * targets per session and reuses the shared model mutators so archive
 * invariants and session ownership stay authoritative.
 *
 * Pinned shapes:
 * - new groups: `{ ref, name, parentId, sessionIds? }` (no `sessions[]`)
 * - assignments: `[{ sessionId, target: {kind:'existing',id} | {kind:'new',ref} }]`
 * - `applied`: `[{ sessionId, groupId }]`; `skipped`: `[{ sessionId, reason }]`
 */
import { effectiveArchived } from '../shared/archive.js'
import { assignSession, createGroup, findGroup, newGroupId } from '../shared/model.js'
import { legalizeParents, mergeDuplicateGroups } from './organize-plan.js'

const EMPTY_DOC = Object.freeze({ version: 1, revision: 0, groups: [], ungrouped: [] })

const asDoc = (doc) => (doc && Array.isArray(doc.groups) ? doc : EMPTY_DOC)

const idSet = (value) =>
  new Set((Array.isArray(value) ? value : []).filter((id) => typeof id === 'string' && id !== ''))

const groupIdOfSession = (doc, sessionId) => {
  for (const group of doc.groups) {
    if (Array.isArray(group.sessionIds) && group.sessionIds.includes(sessionId)) return group.id
  }
  return null
}

const normalizeGroupId = (value) => (typeof value === 'string' && value !== '' ? value : null)

const expectedSourceGroupOf = (sourceGroupBySession, sessionId) => {
  if (sourceGroupBySession instanceof Map) return normalizeGroupId(sourceGroupBySession.get(sessionId))
  if (
    sourceGroupBySession &&
    typeof sourceGroupBySession === 'object' &&
    Object.hasOwn(sourceGroupBySession, sessionId)
  ) {
    return normalizeGroupId(sourceGroupBySession[sessionId])
  }
  return null
}

/**
 * Build the next doc for one apply. Pure: `doc` is never mutated.
 *
 * `allowChanged` is the per-session allow list from the preview. A changed
 * session is normally skipped with `titleChanged` / `contentChanged`; listing
 * it here overrides that skip (reconcile may already have folded it into
 * `unchanged`, so both layers are tolerated).
 */
const buildApplyPlan = ({
  doc,
  groups,
  assignments,
  allowChanged,
  reconcile,
  allocateGroupId,
  sameParentOnly = false,
  sourceGroupBySession,
} = {}) => {
  const baseDoc = asDoc(doc)
  const reconciliation = reconcile && typeof reconcile === 'object' ? reconcile : {}
  const allowed = idSet(allowChanged)
  const removed = idSet(reconciliation.removed)
  const groupedElsewhere = idSet(reconciliation.groupedElsewhere)
  const archived = idSet(reconciliation.archived)
  const changed = idSet(reconciliation.changed)
  const changedReasons =
    reconciliation.changedReasons && typeof reconciliation.changedReasons === 'object'
      ? reconciliation.changedReasons
      : {}
  const warnings = []

  // Rules 3/9/10: names, duplicate merging and leaf-parent legalization.
  if (sameParentOnly) {
    const legalized = legalizeParents(groups, baseDoc)
    warnings.push(...legalized.warnings)
    groups = legalized.groups
  }
  const remap = new Map()
  const merged = mergeDuplicateGroups(groups, baseDoc, (ref, target) => remap.set(ref, target), sameParentOnly)
  warnings.push(...merged.warnings)
  let usable = merged.groups.filter((group) => group.name !== '')
  for (const group of merged.groups) {
    if (group.name === '') warnings.push({ code: 'empty-group-dropped', ref: group.ref })
  }
  if (!sameParentOnly) {
    const legalized = legalizeParents(usable, baseDoc)
    warnings.push(...legalized.warnings)
    usable = legalized.groups
  }
  // The length cap can leave a trailing space that createGroup would trim.
  // Only this new spelling can pick up a stored sibling the legacy merge missed.
  const survivors = []
  const firstByTarget = new Map()
  for (const group of usable) {
    const name = group.name.trimEnd()
    const sibling = name === group.name ? undefined : baseDoc.groups.find((existing) =>
      existing.name === name && (existing.parentId ?? null) === group.parentId && !effectiveArchived(baseDoc, existing.id))
    const key = JSON.stringify([name, group.parentId])
    const first = firstByTarget.get(key)
    if (sibling || first !== undefined) {
      remap.set(group.ref, sibling ? { kind: 'existing', id: sibling.id } : { kind: 'new', ref: first })
      warnings.push({ code: 'merged-duplicate', ref: group.ref })
    } else {
      firstByTarget.set(key, group.ref)
      survivors.push({ ...group, name })
    }
  }
  const survivorRefs = new Set(survivors.map((group) => group.ref))
  const existingIds = new Set(baseDoc.groups.map((group) => group.id))

  const resolveNewRef = (ref) => {
    let current = ref
    const seen = new Set()
    while (!seen.has(current)) {
      const target = remap.get(current)
      if (!target) break
      if (target.kind === 'existing') return target // an existing group ID is not a new-group ref
      seen.add(current)
      current = target.ref
    }
    if (survivorRefs.has(current)) return { kind: 'new', ref: current }
    if (existingIds.has(current)) return { kind: 'existing', id: current }
    return null
  }

  // Resolve each assignment once: skip reasons first, then target validity.
  const planEntries = []
  const seenSessions = new Set()
  for (const entry of Array.isArray(assignments) ? assignments : []) {
    if (!entry || typeof entry !== 'object') continue
    const sessionId = entry.sessionId
    if (typeof sessionId !== 'string' || sessionId === '') continue
    if (seenSessions.has(sessionId)) {
      warnings.push({ code: 'duplicate-assignment', sessionId })
      continue
    }
    seenSessions.add(sessionId)
    let reason = null
    if (removed.has(sessionId)) reason = 'removed'
    else if (groupedElsewhere.has(sessionId)) reason = 'groupedElsewhere'
    else if (archived.has(sessionId)) reason = 'archived'
    else if (changed.has(sessionId) && !allowed.has(sessionId)) {
      reason = changedReasons[sessionId] ?? 'titleChanged'
    }
    const actualGroupId = groupIdOfSession(baseDoc, sessionId)
    const expectedSourceGroupId = expectedSourceGroupOf(sourceGroupBySession, sessionId)
    if (!reason && actualGroupId !== expectedSourceGroupId) reason = 'groupedElsewhere'
    if (!reason && actualGroupId !== null && effectiveArchived(baseDoc, actualGroupId)) reason = 'archived'

    let destination = null
    if (!reason) {
      const target = entry.target
      if (target && typeof target === 'object' && target.kind === 'existing' && typeof target.id === 'string' && target.id !== '') {
        const group = findGroup(baseDoc, target.id)
        if (!group) reason = 'invalid-target'
        else if (effectiveArchived(baseDoc, target.id)) reason = 'archived-target'
        else destination = { kind: 'existing', id: target.id }
      } else if (target && typeof target === 'object' && target.kind === 'new' && typeof target.ref === 'string' && target.ref !== '') {
        const resolved = resolveNewRef(target.ref)
        // A new ref only survives as a fresh group or remaps to a non-archived
        // existing group (mergeDuplicateGroups never targets archived groups).
        if (!resolved) reason = 'invalid-target'
        else destination = resolved
      } else {
        reason = 'invalid-target'
      }
    }
    if (!reason && destination.kind === 'existing' && actualGroupId !== null && destination.id === actualGroupId) {
      continue
    }
    planEntries.push(reason ? { sessionId, reason } : { sessionId, destination })
  }

  // Rule 11: a new group only survives when at least one session is applied.
  const perRef = new Map()
  for (const entry of planEntries) {
    if (!entry.destination || entry.destination.kind !== 'new') continue
    perRef.set(entry.destination.ref, (perRef.get(entry.destination.ref) ?? 0) + 1)
  }
  const createdRefs = new Set()
  for (const group of survivors) {
    if ((perRef.get(group.ref) ?? 0) === 0) {
      warnings.push({ code: 'empty-group-dropped', ref: group.ref })
      continue
    }
    createdRefs.add(group.ref)
  }

  let nextDoc = baseDoc
  const createdIds = new Map()
  for (const group of survivors) {
    if (!createdRefs.has(group.ref)) continue
    const { name, parentId } = group
    const id = allocateGroupId?.({ name, parentId }, existingIds) ?? newGroupId()
    nextDoc = createGroup(nextDoc, { name, parentId }, id)
    existingIds.add(id)
    createdIds.set(group.ref, id)
  }

  const applied = []
  const skipped = []
  const sessionsByGroup = new Map()
  for (const entry of planEntries) {
    if (entry.reason) {
      skipped.push({ sessionId: entry.sessionId, reason: entry.reason })
      continue
    }
    const groupId =
      entry.destination.kind === 'existing'
        ? entry.destination.id
        : createdIds.get(entry.destination.ref)
    nextDoc = assignSession(nextDoc, entry.sessionId, groupId)
    applied.push({ sessionId: entry.sessionId, groupId })
    const sessionIds = sessionsByGroup.get(groupId) ?? []
    sessionIds.push(entry.sessionId)
    sessionsByGroup.set(groupId, sessionIds)
  }

  const appliedGroups = survivors
    .filter((group) => createdIds.has(group.ref))
    .map((group) => ({
      ref: group.ref,
      name: group.name,
      parentId: group.parentId,
      sessionIds: sessionsByGroup.get(createdIds.get(group.ref)),
    }))

  return { doc: nextDoc, applied, skipped, groups: appliedGroups, warnings }
}

/** True when every `{sessionId, groupId}` pair landed in the committed doc. */
const docContainsApplied = (committedDoc, applied) => {
  const list = Array.isArray(applied) ? applied : []
  if (!committedDoc || !Array.isArray(committedDoc.groups)) return list.length === 0
  for (const entry of list) {
    if (!entry || typeof entry.sessionId !== 'string' || typeof entry.groupId !== 'string') return false
    const group = committedDoc.groups.find((item) => item.id === entry.groupId)
    if (!group || !Array.isArray(group.sessionIds) || !group.sessionIds.includes(entry.sessionId)) return false
  }
  return true
}

const canonical = (value) => {
  if (Array.isArray(value)) return value.map(canonical)
  if (value && typeof value === 'object') {
    const out = {}
    for (const key of Object.keys(value).sort()) out[key] = canonical(value[key])
    return out
  }
  return value
}

const withoutRevision = (doc) => {
  const copy = { ...doc }
  delete copy.revision
  return copy
}

/**
 * Structural doc equality that ignores only the top-level `revision`
 * (spec §3.10 / §3.11 post-check). Object key order is normalized; array
 * order stays significant because group/session order is part of the doc.
 */
const docEqualsIgnoringRevision = (left, right) => {
  if (!left || typeof left !== 'object' || Array.isArray(left)) return false
  if (!right || typeof right !== 'object' || Array.isArray(right)) return false
  return (
    JSON.stringify(canonical(withoutRevision(left))) === JSON.stringify(canonical(withoutRevision(right)))
  )
}

// Re-export form (not inline declarations) so the Step 2 apply route can consume
// the apply surface without tripping the dead-export guard before it lands.
export { buildApplyPlan, docContainsApplied, docEqualsIgnoringRevision }
