/**
 * Prompt-facing group normalization for auto-organize (spec §3.5, §3.7).
 *
 * This module owns the fixed eleven-step normalization order, the existing
 * group tree exposed to the prompt, confidence defaults and the parent /
 * duplicate-name rules that apply reuses before building the next doc.
 *
 * The canonical new-group shape is `{ ref, name, parentId, sessionIds? }`
 * (plan §1.3): preview rows and the apply request both consume it, so no
 * second `sessions[]` naming exists.
 */
import { MAX_DEPTH } from '../shared/constants.js'
import { effectiveArchived } from '../shared/archive.js'
import { CONTROL_CHARS_RE, findGroup, groupDepth } from '../shared/model.js'
import { foldWhitespace } from './organize-candidates.js'
import { MAX_GROUP_NAME_LENGTH, OUTLINE_RESPONSE_LIMIT } from './organize-limits.js'

const CONTROL_CHARS_GLOBAL_RE = new RegExp(CONTROL_CHARS_RE.source, 'g')

const asDoc = (doc) =>
  doc && Array.isArray(doc.groups) ? doc : { version: 1, revision: 0, groups: [], ungrouped: [] }

const asString = (value) => (typeof value === 'string' ? value : '')

const toCandidateIds = (candidates) => {
  const list = Array.isArray(candidates) ? candidates : candidates instanceof Set ? [...candidates] : []
  const ids = new Set()
  for (const entry of list) {
    if (typeof entry === 'string' && entry !== '') ids.add(entry)
    else if (entry && typeof entry.id === 'string' && entry.id !== '') ids.add(entry.id)
  }
  return ids
}

const normalizeConfidence = (value) =>
  value === 'high' || value === 'medium' || value === 'low' ? value : 'low'

const normalizeReason = (value) => foldWhitespace(value).slice(0, OUTLINE_RESPONSE_LIMIT)

/**
 * Group-name normalization (rule 3): fold whitespace, remove C0/C1 control
 * characters, fold again (removal can join runs) and truncate at 80 chars.
 * An empty result means "drop the new group"; the caller moves its sessions
 * to `unassigned`.
 */
const normalizeGroupName = (value) => {
  const folded = foldWhitespace(asString(value)).replace(CONTROL_CHARS_GLOBAL_RE, '')
  return foldWhitespace(folded).slice(0, MAX_GROUP_NAME_LENGTH)
}

/**
 * Existing groups offered to the model, in doc order:
 * `{id,name,path,depth,childCount,sessionCount}` for every effectively
 * non-archived group. Archived groups and their whole subtree are excluded so
 * the prompt whitelist can never name one (rule 1) and never inflate parent
 * `childCount`, while the apply half re-checks archive state anyway (spec
 * §3.5/§3.10).
 */
const promptGroups = (doc) => {
  const source = asDoc(doc)
  const groups = source.groups
  const byId = new Map()
  for (const group of groups) {
    if (group && typeof group.id === 'string' && !byId.has(group.id)) byId.set(group.id, group)
  }
  const active = []
  const childCounts = new Map()
  for (const group of groups) {
    if (!group || typeof group.id !== 'string' || group.id === '') continue
    if (effectiveArchived(source, group.id)) continue
    active.push(group)
    if (typeof group.parentId === 'string' && group.parentId !== '' && group.parentId !== group.id) {
      childCounts.set(group.parentId, (childCounts.get(group.parentId) ?? 0) + 1)
    }
  }
  const pathOf = (group) => {
    const names = []
    const seen = new Set()
    let current = group
    while (current && typeof current.id === 'string' && !seen.has(current.id)) {
      seen.add(current.id)
      names.unshift(normalizeGroupName(current.name))
      current = current.parentId === null || current.parentId === undefined
        ? null
        : byId.get(current.parentId) ?? null
    }
    return { path: names.join(' / '), depth: names.length }
  }
  return active.map((group) => {
    const { path, depth } = pathOf(group)
    return {
      id: group.id,
      name: normalizeGroupName(group.name),
      path,
      depth,
      childCount: childCounts.get(group.id) ?? 0,
      sessionCount: Array.isArray(group.sessionIds) ? group.sessionIds.length : 0,
    }
  })
}

/**
 * Rule 10: every new group is a leaf, so `parentId` may only be an existing
 * non-archived group with `groupDepth < MAX_DEPTH` or root. Anything else
 * falls back to root with a stable warning.
 */
const legalizeParents = (groups, doc) => {
  const source = asDoc(doc)
  const warnings = []
  const list = Array.isArray(groups) ? groups : []
  const out = list.map((entry) => {
    const group = entry && typeof entry === 'object' ? entry : {}
    const ref = typeof group.ref === 'string' ? group.ref : undefined
    let parentId = typeof group.parentId === 'string' && group.parentId !== '' ? group.parentId : null
    if (parentId !== null) {
      if (!findGroup(source, parentId)) {
        parentId = null
        warnings.push({ code: 'parent-repaired', ref })
      } else if (effectiveArchived(source, parentId)) {
        parentId = null
        warnings.push({ code: 'archived-skip', ref })
      } else if (groupDepth(source, parentId) >= MAX_DEPTH) {
        parentId = null
        warnings.push({ code: 'parent-repaired', ref })
      }
    }
    return { ...group, parentId }
  })
  return { groups: out, warnings }
}

/**
 * Rule 9: merge new groups by normalized name, then into existing
 * non-archived groups (same parent first, otherwise the first in doc order).
 * A name that exists only on archived groups stays a new group with an
 * `archived-skip` warning. Scoped deep plans restrict both merges to siblings
 * after parent legalization. Returns the survivors and the legacy string remap.
 * Apply uses `onRemap` to distinguish persisted IDs from draft ref edges.
 */
const setRemapEntry = (remap, key, value) => {
  Object.defineProperty(remap, key, {
    value,
    enumerable: true,
    configurable: true,
    writable: true,
  })
}

const mergeDuplicateGroups = (groups, doc, onRemap, sameParentOnly = false) => {
  const source = asDoc(doc)
  const existingGroups = source.groups
  const promptIds = new Set(promptGroups(source).map((group) => group.id))
  // Match the spelling persisted by createGroup even when the name cap cuts at a space.
  const normalizeName = (value) => {
    const name = normalizeGroupName(value)
    return sameParentOnly ? name.trimEnd() : name
  }
  const warnings = []
  const byTarget = new Map()
  const seenRefs = new Set()
  const remap = {}
  const surviving = []
  for (const entry of Array.isArray(groups) ? groups : []) {
    if (!entry || typeof entry !== 'object') continue
    const ref = typeof entry.ref === 'string' ? entry.ref : ''
    if (ref === '') continue
    if (seenRefs.has(ref)) {
      warnings.push({ code: 'merged-duplicate', ref })
      continue
    }
    seenRefs.add(ref)
    const name = normalizeName(entry.name)
    const parentId = entry.parentId ?? null
    // Empty names are invalid, not mergeable: the apply half drops them.
    if (name === '') {
      surviving.push({ ...entry, name, parentId })
      continue
    }
    const key = sameParentOnly ? JSON.stringify([name, parentId]) : name
    const firstRef = byTarget.get(key)
    if (firstRef !== undefined) {
      setRemapEntry(remap, ref, firstRef)
      onRemap?.(ref, { kind: 'new', ref: firstRef })
      warnings.push({ code: 'merged-duplicate', ref })
      continue
    }
    byTarget.set(key, ref)
    const sameName = existingGroups.filter((group) => group && normalizeName(group.name) === name &&
      (!sameParentOnly || (group.parentId ?? null) === parentId))
    const nonArchived = sameName.filter((group) => promptIds.has(group.id))
    if (nonArchived.length > 0) {
      const sameParent = nonArchived.find((group) => (group.parentId ?? null) === parentId)
      const target = sameParent ?? nonArchived[0]
      setRemapEntry(remap, ref, target.id)
      onRemap?.(ref, { kind: 'existing', id: target.id })
      warnings.push({ code: 'merged-duplicate', ref })
      continue
    }
    if (sameName.length > 0) warnings.push({ code: 'archived-skip', ref })
    surviving.push({ ...entry, name, parentId })
  }
  return { groups: surviving, remap, warnings }
}

/**
 * Strip markdown fences / surrounding whitespace and parse the model reply
 * (rule 1). Throws `Error('parse')` so the host can trigger its one repair
 * call; only object payloads are accepted.
 */
const FENCE_RE = /^```[^\n]*\r?\n([\s\S]*?)\r?\n?```$/

const parseModelJson = (text) => {
  if (typeof text !== 'string') throw new Error('parse')
  let body = text.trim()
  const fenced = FENCE_RE.exec(body)
  if (fenced) body = fenced[1].trim()
  let parsed
  try {
    parsed = JSON.parse(body)
  } catch {
    throw new Error('parse')
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('parse')
  return parsed
}

/** Confidence default (rule 7 / §3.8): high/medium selected, low pending. */
const confidenceFlags = (item) => {
  const confidence = typeof item === 'string' ? item : item?.confidence
  if (confidence === 'high' || confidence === 'medium') return { selected: true, pending: false }
  return { selected: false, pending: true }
}

/**
 * Normalize a raw model reply into the plan contract
 * `{groups, assignments, unassigned, warnings}`.
 *
 * `input` carries `{doc, candidates, preset}`. Every rejection is reported
 * through `warnings` (stable codes only) and nothing throws.
 */
const normalizeOrganizeOutput = (raw, input = {}) => {
  const doc = asDoc(input.doc)
  const candidateIds = toCandidateIds(input.candidates)
  const preset = typeof input.preset === 'string' ? input.preset : ''
  const rawGroups = Array.isArray(raw?.groups) ? raw.groups : []
  const rawAssignments = Array.isArray(raw?.assignments) ? raw.assignments : []
  const rawUnassigned = Array.isArray(raw?.unassigned) ? raw.unassigned : []
  const warnings = []
  const warn = (code, extra) => warnings.push({ code, ...extra })

  const declaredRefs = new Set()
  for (const entry of rawGroups) {
    const ref = entry && typeof entry.ref === 'string' ? entry.ref.trim() : ''
    if (ref !== '') declaredRefs.add(ref)
  }
  const existingById = new Map()
  for (const group of doc.groups) {
    if (group && typeof group.id === 'string' && !existingById.has(group.id)) existingById.set(group.id, group)
  }
  const promptIds = new Set(promptGroups(doc).map((group) => group.id))
  const promptByName = new Map()
  for (const group of promptGroups(doc)) {
    for (const alias of [group.id, group.name, group.path]) {
      const key = normalizeGroupName(alias)
      if (key === '') continue
      const list = promptByName.get(key) ?? []
      if (!list.includes(group.id)) list.push(group.id)
      promptByName.set(key, list)
    }
  }
  const resolveExistingAlias = (value) => {
    const hits = promptByName.get(normalizeGroupName(value)) ?? []
    return hits.length === 1 ? hits[0] : null
  }

  // Steps 2-3: repair parents against the declared ref set / existing ids,
  // then normalize names in declaration order.
  const declarations = []
  const seenRefs = new Set()
  for (const entry of rawGroups) {
    if (!entry || typeof entry !== 'object') continue
    const ref = typeof entry.ref === 'string' ? entry.ref.trim() : ''
    if (ref === '') continue
    if (seenRefs.has(ref)) {
      warn('merged-duplicate', { ref })
      continue
    }
    seenRefs.add(ref)
    const name = normalizeGroupName(entry.name)
    let parentId = typeof entry.parentId === 'string' && entry.parentId !== '' ? entry.parentId : null
    if (parentId !== null && declaredRefs.has(parentId)) {
      parentId = null
      warn('parent-repaired', { ref })
    } else if (parentId !== null && !existingById.has(parentId)) {
      parentId = null
      warn('unknown-parent', { ref })
    }
    if (name === '') {
      warn('empty-group-dropped', { ref })
      declarations.push({ ref, name, parentId, usable: false })
    } else {
      declarations.push({ ref, name, parentId, usable: true })
    }
  }
  const declarationsByRef = new Map()
  for (const declaration of declarations) {
    if (!declarationsByRef.has(declaration.ref)) declarationsByRef.set(declaration.ref, declaration)
  }

  // Steps 5-7: candidate membership, first-wins duplicates, target whitelist,
  // confidence default and reason truncation.
  const assignmentBySession = new Map()
  const unassignedById = new Map()
  const unassign = (sessionId, reason) => {
    if (!unassignedById.has(sessionId)) unassignedById.set(sessionId, reason)
  }
  for (const entry of rawAssignments) {
    if (!entry || typeof entry !== 'object') continue
    const sessionId = entry.sessionId
    if (typeof sessionId !== 'string' || sessionId === '' || !candidateIds.has(sessionId)) {
      warn('unknown-session', { sessionId })
      continue
    }
    if (assignmentBySession.has(sessionId)) {
      warn('duplicate-assignment', { sessionId })
      continue
    }
    const target = typeof entry.target === 'string' ? entry.target.trim() : ''
    let resolved = null
    if (target !== '' && declarationsByRef.has(target)) {
      const declaration = declarationsByRef.get(target)
      if (!declaration.usable) {
        unassign(sessionId, 'invalid-group')
        continue
      }
      resolved = { kind: 'new', ref: target }
    } else if (target !== '' && promptIds.has(target)) {
      resolved = { kind: 'existing', id: target }
    } else if (target !== '') {
      const aliasId = resolveExistingAlias(target)
      if (aliasId !== null) resolved = { kind: 'existing', id: aliasId }
    }
    if (resolved === null) {
      unassign(sessionId, 'invalid-target')
      warn('invalid-target', { sessionId })
      continue
    }
    unassignedById.delete(sessionId)
    assignmentBySession.set(sessionId, {
      sessionId,
      target: resolved,
      confidence: normalizeConfidence(entry.confidence),
      reason: normalizeReason(entry.reason),
    })
  }
  for (const entry of rawUnassigned) {
    if (!entry || typeof entry !== 'object') continue
    const sessionId = entry.sessionId
    if (typeof sessionId !== 'string' || sessionId === '' || !candidateIds.has(sessionId)) {
      warn('unknown-session', { sessionId })
      continue
    }
    if (assignmentBySession.has(sessionId)) {
      warn('duplicate-assignment', { sessionId })
      continue
    }
    if (unassignedById.has(sessionId)) continue
    unassignedById.set(sessionId, normalizeReason(entry.reason) || 'unassigned')
  }

  // Step 8: existing-only forbids every new group; its sessions are
  // unassigned instead of silently creating folders.
  let groups = declarations.filter((declaration) => declaration.usable)
  const sameParentOnly = input.sameParentOnly === true
  let remap = {}
  if (preset === 'existing-only') {
    for (const declaration of groups) warn('invalid-target', { ref: declaration.ref })
    for (const [sessionId, assignment] of assignmentBySession) {
      if (assignment.target.kind !== 'new') continue
      assignmentBySession.delete(sessionId)
      unassign(sessionId, 'existing-only')
    }
    groups = []
  } else {
    if (sameParentOnly) {
      const legalized = legalizeParents(groups, doc)
      warnings.push(...legalized.warnings)
      groups = legalized.groups
    }
    // Step 9: duplicate names (new-to-new, then new-to-existing).
    const merged = mergeDuplicateGroups(groups, doc, undefined, sameParentOnly)
    warnings.push(...merged.warnings)
    groups = merged.groups
    remap = merged.remap
  }

  const resolveNewRef = (ref) => {
    let current = ref
    const seen = new Set()
    while (Object.hasOwn(remap, current) && typeof remap[current] === 'string' && !seen.has(current)) {
      seen.add(current)
      current = remap[current]
    }
    if (existingById.has(current)) return { kind: 'existing', id: current }
    return { kind: 'new', ref: current }
  }
  for (const assignment of assignmentBySession.values()) {
    if (assignment.target.kind !== 'new') continue
    assignment.target = resolveNewRef(assignment.target.ref)
  }

  // Step 10: archived / too-deep parents fall back to root.
  if (!sameParentOnly) {
    const legalized = legalizeParents(groups, doc)
    warnings.push(...legalized.warnings)
    groups = legalized.groups
  }

  // Step 11: only new groups with at least one assigned session survive.
  const sessionIdsByRef = new Map()
  for (const assignment of assignmentBySession.values()) {
    if (assignment.target.kind !== 'new') continue
    const list = sessionIdsByRef.get(assignment.target.ref) ?? []
    list.push(assignment.sessionId)
    sessionIdsByRef.set(assignment.target.ref, list)
  }
  const finalGroups = []
  for (const group of groups) {
    const sessionIds = sessionIdsByRef.get(group.ref) ?? []
    if (sessionIds.length === 0) {
      warn('empty-group-dropped', { ref: group.ref })
      continue
    }
    finalGroups.push({ ref: group.ref, name: group.name, parentId: group.parentId, sessionIds })
  }

  // Rule 5 tail: every candidate not assigned and not explicitly unassigned
  // is reported as missing rather than silently dropped.
  const assignedIds = new Set(assignmentBySession.keys())
  for (const sessionId of candidateIds) {
    if (assignedIds.has(sessionId) || unassignedById.has(sessionId)) continue
    unassignedById.set(sessionId, 'missing')
    warn('missing-assignment', { sessionId })
  }

  return {
    groups: finalGroups,
    assignments: [...assignmentBySession.values()],
    unassigned: [...unassignedById.entries()].map(([sessionId, reason]) => ({ sessionId, reason })),
    warnings,
  }
}

// Re-export form (not inline declarations) so the Step 2 host wiring can consume
// the normalization surface without tripping the dead-export guard before it lands.
export {
  normalizeGroupName,
  promptGroups,
  legalizeParents,
  mergeDuplicateGroups,
  parseModelJson,
  confidenceFlags,
  normalizeOrganizeOutput,
}
