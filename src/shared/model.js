import {
  ARCHIVE_FILTERS,
  DEFAULT_GROUP_COLOR,
  DEFAULT_ICON,
  DEFAULT_NEW_GROUP_ICON,
  DOC_VERSION,
  GROUP_COLORS,
  GROUP_ICONS,
  MAX_COLOR_HEX_LENGTH,
  MAX_COLOR_LENGTH,
  MAX_DEPTH,
  MAX_GROUP_NAME,
  MAX_ICON_LENGTH,
} from './constants.js'
import { assertArchiveInvariant, computeGroupVisibility, groupArchivedTypeError, isOwnArchived } from './archive.js'
import { cloneDoc, normalizeColorHex } from './doc-utils.js'

export { cloneDoc, normalizeColorHex } from './doc-utils.js'

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const asString = (value) => (typeof value === 'string' ? value : '')

export const emptyDoc = () => ({
  version: DOC_VERSION,
  revision: 0,
  groups: [],
  ungrouped: [],
})

export const newGroupId = () => {
  const uuid = globalThis.crypto?.randomUUID?.()
  if (uuid) return `g-${uuid.replace(/-/g, '').slice(0, 12)}`
  return `g-${Math.random().toString(16).slice(2, 14).padEnd(12, '0')}`
}

export const isKnownIcon = (icon) => GROUP_ICONS.includes(icon)

export const normalizeIcon = (icon) => (isKnownIcon(icon) ? icon : DEFAULT_ICON)

export const isKnownColor = (color) => GROUP_COLORS.includes(color)

/** Unknown/missing colors fall back to the blue default (0.2.6 additive). */
export const normalizeColor = (color) => (isKnownColor(color) ? color : DEFAULT_GROUP_COLOR)

/**
 * Display color of a group: the persisted palette id or the blue default.
 * 0.2.7 keeps this palette helper stable for the existing `data-color` contract;
 * `groupColorHex` adds the custom-color precedence.
 */
export const groupColor = (group) => normalizeColor(group?.color)

/** Canonical custom color shape persisted in `colorHex`. */
export const COLOR_HEX_RE = /^#[0-9a-f]{6}$/

/** True only for the canonical lowercase 6-digit form (no alpha). */
export const isColorHex = (value) => typeof value === 'string' && COLOR_HEX_RE.test(value)

/** Custom color of a group, or null when absent/invalid (display falls back to palette). */
export const groupColorHex = (group) => (isColorHex(group?.colorHex) ? group.colorHex : null)



/** C0/C1 control characters are forbidden in user-visible group names. */
export const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f-\u009f]/

export const hasControlChars = (value) => typeof value === 'string' && CONTROL_CHARS_RE.test(value)

export const normalizeName = (name) => {
  const text = asString(name).trim()
  if (text.length === 0) throw new Error('name-required')
  if (text.length > MAX_GROUP_NAME) throw new Error('name-too-long')
  if (hasControlChars(text)) throw new Error('name-control-chars')
  return text
}

const findGroupIndex = (doc, groupId) => doc.groups.findIndex((group) => group.id === groupId)

export const findGroup = (doc, groupId) => {
  const index = findGroupIndex(doc, groupId)
  return index === -1 ? null : doc.groups[index]
}

export const childrenOf = (doc, parentId) =>
  doc.groups.filter((group) => group.parentId === parentId)

export const groupDepth = (doc, groupId) => {
  let depth = 0
  let current = findGroup(doc, groupId)
  const seen = new Set()
  while (current) {
    if (seen.has(current.id)) throw new Error('cycle')
    seen.add(current.id)
    depth += 1
    current = current.parentId === null ? null : findGroup(doc, current.parentId)
  }
  return depth
}

export const isDescendant = (doc, groupId, maybeAncestorId) => {
  if (!maybeAncestorId) return false
  let current = findGroup(doc, groupId)
  const seen = new Set()
  while (current && current.parentId !== null) {
    if (seen.has(current.id)) throw new Error('cycle')
    seen.add(current.id)
    if (current.parentId === maybeAncestorId) return true
    current = findGroup(doc, current.parentId)
  }
  return false
}

/** Height of the group's subtree below it (0 for a leaf; child chain adds 1 each). */
export const groupSubtreeHeight = (doc, groupId) => {
  const children = childrenOf(doc, groupId)
  if (children.length === 0) return 0
  return 1 + Math.max(...children.map((child) => groupSubtreeHeight(doc, child.id)))
}

const insertGroupAt = (doc, group, index) => {
  const siblings = childrenOf(doc, group.parentId)
  if (siblings.length === 0) {
    doc.groups.push(group)
    return
  }
  const at = Math.max(0, Math.min(Number.isInteger(index) ? index : siblings.length, siblings.length))
  if (at >= siblings.length) {
    const last = siblings[siblings.length - 1]
    doc.groups.splice(doc.groups.indexOf(last) + 1, 0, group)
    return
  }
  doc.groups.splice(doc.groups.indexOf(siblings[at]), 0, group)
}

export const createGroup = (doc, { name, icon = DEFAULT_NEW_GROUP_ICON, color = DEFAULT_GROUP_COLOR, colorHex, parentId = null, index } = {}, id = newGroupId()) => {
  const next = cloneDoc(doc)
  const cleanName = normalizeName(name)
  if (parentId !== null && !findGroup(next, parentId)) throw new Error('parent-not-found')
  if (parentId !== null && groupDepth(next, parentId) >= MAX_DEPTH) throw new Error('depth-exceeded')
  const hex = colorHex === undefined ? null : normalizeColorHex(colorHex)
  const group = {
    id,
    name: cleanName,
    icon: normalizeIcon(icon),
    color: normalizeColor(color),
    ...(hex ? { colorHex: hex } : {}),
    parentId,
    sessionIds: [],
  }
  insertGroupAt(next, group, index)
  assertArchiveInvariant(doc, next)
  return next
}

export const renameGroup = (doc, groupId, name) => {
  const next = cloneDoc(doc)
  const group = findGroup(next, groupId)
  if (!group) throw new Error('group-not-found')
  group.name = normalizeName(name)
  assertArchiveInvariant(doc, next)
  return next
}

export const setGroupIcon = (doc, groupId, icon) => {
  const next = cloneDoc(doc)
  const group = findGroup(next, groupId)
  if (!group) throw new Error('group-not-found')
  group.icon = normalizeIcon(icon)
  assertArchiveInvariant(doc, next)
  return next
}

/** Set a group's palette color (0.2.6). Unknown ids normalize to blue. */
export const setGroupColor = (doc, groupId, color) => {
  const next = cloneDoc(doc)
  const group = findGroup(next, groupId)
  if (!group) throw new Error('group-not-found')
  group.color = normalizeColor(color)
  // Picking a preset is an explicit switch back from a custom color.
  delete group.colorHex
  assertArchiveInvariant(doc, next)
  return next
}

/** Set a group's custom color (0.2.7). Accepts #RGB/RGB too; persisted lowercase #rrggbb. */
export const setGroupColorHex = (doc, groupId, colorHex) => {
  const next = cloneDoc(doc)
  const group = findGroup(next, groupId)
  if (!group) throw new Error('group-not-found')
  const hex = normalizeColorHex(colorHex)
  if (!hex) throw new Error('invalid-color')
  group.colorHex = hex
  assertArchiveInvariant(doc, next)
  return next
}

/**
 * Toggle a group's own `archived` flag (0.4.0-beta.62); the implementation
 * lives in the archive kernel. Re-exported here so the historic `model.js`
 * import path keeps working for the host, control layer and tests.
 */
export { setGroupArchived } from './archive.js'

export const moveGroup = (doc, groupId, parentId, index) => {
  const next = cloneDoc(doc)
  const group = findGroup(next, groupId)
  if (!group) throw new Error('group-not-found')
  if (parentId === groupId || isDescendant(next, parentId, groupId)) throw new Error('cycle')
  if (parentId !== null && !findGroup(next, parentId)) throw new Error('parent-not-found')
  const parentDepth = parentId === null ? 0 : groupDepth(next, parentId)
  if (parentDepth + 1 + groupSubtreeHeight(next, groupId) > MAX_DEPTH) throw new Error('depth-exceeded')
  next.groups.splice(findGroupIndex(next, groupId), 1)
  group.parentId = parentId
  insertGroupAt(next, group, index)
  assertArchiveInvariant(doc, next)
  return next
}

/**
 * Delete a group after relocating its direct sessions and direct child groups
 * to `destinationId` (`null` = ungrouped/root). Child groups keep their whole
 * subtree; only their `parentId` changes. Sessions are prepended to the chosen
 * destination (0.2.4 drop semantics / previous delete-group behavior) and the
 * mutation is one cloned document (single atomic commit).
 *
 * Throws `group-not-found` for an unknown group, `parent-not-found` for an
 * unknown destination, `cycle` for the group itself or any recursive
 * descendant, and `depth-exceeded` when a child subtree would not fit below the
 * destination. The root destination is always allowed.
 */
export const deleteGroupTo = (doc, groupId, destinationId) => {
  const next = cloneDoc(doc)
  const group = findGroup(next, groupId)
  if (!group) throw new Error('group-not-found')
  const destination = destinationId === null ? null : findGroup(next, destinationId)
  if (destinationId !== null && !destination) throw new Error('parent-not-found')
  if (destinationId === groupId || (destinationId !== null && isDescendant(next, destinationId, groupId))) {
    throw new Error('cycle')
  }
  const childGroups = childrenOf(next, groupId)
  if (destination !== null && childGroups.length > 0) {
    const destinationDepth = groupDepth(next, destination.id)
    for (const child of childGroups) {
      if (destinationDepth + 1 + groupSubtreeHeight(next, child.id) > MAX_DEPTH) {
        throw new Error('depth-exceeded')
      }
    }
  }
  next.groups.splice(findGroupIndex(next, groupId), 1)
  if (destination === null) {
    next.ungrouped = [...group.sessionIds, ...next.ungrouped]
  } else {
    destination.sessionIds = [...group.sessionIds, ...destination.sessionIds]
  }
  for (const child of next.groups) {
    if (child.parentId === groupId) child.parentId = destinationId
  }
  assertArchiveInvariant(doc, next)
  return next
}

/** Back-compat wrapper: delete into the group's current parent (0.2.8 behavior). */
export const deleteGroup = (doc, groupId) => {
  const group = findGroup(doc, groupId)
  if (!group) throw new Error('group-not-found')
  return deleteGroupTo(doc, groupId, group.parentId)
}

const removeSessionEverywhere = (doc, sessionId) => {
  for (const group of doc.groups) {
    group.sessionIds = group.sessionIds.filter((id) => id !== sessionId)
  }
  doc.ungrouped = doc.ungrouped.filter((id) => id !== sessionId)
}

export const assignSession = (doc, sessionId, groupId, index) => {
  const next = cloneDoc(doc)
  if (typeof sessionId !== 'string' || sessionId === '') throw new Error('session-required')
  const group = groupId === null ? null : findGroup(next, groupId)
  if (groupId !== null && !group) throw new Error('group-not-found')
  removeSessionEverywhere(next, sessionId)
  if (group) {
    const at = Math.max(0, Math.min(Number.isInteger(index) ? index : group.sessionIds.length, group.sessionIds.length))
    group.sessionIds.splice(at, 0, sessionId)
  } else {
    const at = Math.max(0, Math.min(Number.isInteger(index) ? index : next.ungrouped.length, next.ungrouped.length))
    next.ungrouped.splice(at, 0, sessionId)
  }
  assertArchiveInvariant(doc, next)
  return next
}

/** Remove a session from its group or the explicit ungrouped list. */
export const detachSession = (doc, sessionId) => {
  if (typeof sessionId !== 'string' || sessionId === '') throw new Error('session-required')
  const next = cloneDoc(doc)
  removeSessionEverywhere(next, sessionId)
  assertArchiveInvariant(doc, next)
  return next
}

export const reorderUngrouped = (doc, sessionIds) => {
  const next = cloneDoc(doc)
  const seen = new Set()
  const ids = []
  for (const id of Array.isArray(sessionIds) ? sessionIds : []) {
    if (typeof id === 'string' && id !== '' && !seen.has(id)) {
      seen.add(id)
      ids.push(id)
    }
  }
  next.ungrouped = ids
  return next
}

const toArray = (value) => {
  if (Array.isArray(value)) return value
  if (value instanceof Set) return [...value]
  return []
}

export const workspaceOfSession = (workspaces, sessionId) => {
  for (const workspace of Array.isArray(workspaces) ? workspaces : []) {
    if (Array.isArray(workspace?.sessionIds) && workspace.sessionIds.includes(sessionId)) return workspace
  }
  return null
}

export const workspaceLabel = (workspace) => {
  if (!workspace) return ''
  const title = asString(workspace.title).trim()
  if (title) return title
  const path = asString(workspace.path).replace(/[\\/]+$/, '')
  const base = path.split(/[\\/]/).filter(Boolean).pop()
  return base || asString(workspace.workspaceId) || ''
}

export const inferWorkspaceId = (doc, groupId, sessionsById, workspaces, currentSessionId) => {
  const current = currentSessionId
    ? workspaceOfSession(workspaces, currentSessionId)?.workspaceId ?? null
    : null
  const group = groupId ? findGroup(doc, groupId) : null
  if (!group) return current
  const ids = new Set()
  const sessions = isObject(sessionsById) ? sessionsById : null
  for (const sessionId of group.sessionIds) {
    if (!sessions || !Object.hasOwn(sessions, sessionId) || !sessions[sessionId]) continue
    const workspace = workspaceOfSession(workspaces, sessionId)
    if (workspace?.workspaceId) ids.add(workspace.workspaceId)
  }
  if (ids.size === 1) return [...ids][0]
  return current
}

const sessionVisible = (row, id, archivedSet, filter, currentSessionId) => {
  if (!row) return false
  if (row.origin === 'subagent') return false
  if (row.blank === true && id !== currentSessionId) return false
  if (filter === 'hidden' && archivedSet.has(id)) return false
  if (filter === 'only' && !archivedSet.has(id)) return false
  return true
}

const EMPTY_GROUPS = Object.freeze([])

const sessionNode = (row, archivedSet, statuses, workspaceBySessionId, subagentCounts) => {
  const projected = typeof subagentCounts?.get === 'function' ? subagentCounts.get(row.id) : 0
  return {
    kind: 'session',
    session: row,
    workspace: workspaceBySessionId.get(row.id) ?? null,
    archived: archivedSet.has(row.id),
    status: typeof statuses?.get === 'function' ? statuses.get(row.id) ?? null : null,
    runningSubagentCount: Number.isInteger(projected) && projected > 0 ? projected : 0,
  }
}

export const buildRenderTree = (doc, sessionsById = {}, workspaces = [], options = {}) => {
  const filter = options.filter === 'all' || options.filter === 'only' ? options.filter : 'hidden'
  const groupFilter = ARCHIVE_FILTERS.includes(options.groupFilter) ? options.groupFilter : 'hidden'
  const archivedSet = new Set(toArray(options.archivedSessionIds))
  const currentSessionId = typeof options.currentSessionId === 'string' ? options.currentSessionId : null
  const statuses = options.statuses instanceof Map ? options.statuses : null
  const subagentCounts = options.subagentCounts instanceof Map ? options.subagentCounts : null
  const sessions = isObject(sessionsById) ? sessionsById : {}
  const sessionOf = (id) => (Object.hasOwn(sessions, id) ? sessions[id] : undefined)
  const visible = (id) => sessionVisible(sessionOf(id), id, archivedSet, filter, currentSessionId)

  const workspaceBySessionId = new Map()
  for (const workspace of Array.isArray(workspaces) ? workspaces : []) {
    if (!Array.isArray(workspace?.sessionIds)) continue
    for (const sessionId of workspace.sessionIds) {
      if (!workspaceBySessionId.has(sessionId)) workspaceBySessionId.set(sessionId, workspace)
    }
  }
  const makeSession = (id) => sessionNode(sessionOf(id), archivedSet, statuses, workspaceBySessionId, subagentCounts)

  // Group filtering owns the tree shape; the session tri-state only applies
  // inside groups that survive it (spec §4.2/§4.3). One shared projection feeds
  // the tree, search and status counters.
  const visibility = computeGroupVisibility(doc, groupFilter)
  const renderable = (group) => visibility.sessionGroups.has(group.id) || visibility.path.has(group.id)

  // `assigned` must come from the complete doc, before any pruning: a session
  // owned by a hidden group must never surface as derived ungrouped.
  // Pre-index parent -> children in the same O(N + G) pass.
  const assigned = new Set()
  const childrenByParentId = new Map()
  for (const group of doc.groups) {
    let siblings = childrenByParentId.get(group.parentId)
    if (siblings === undefined) {
      siblings = []
      childrenByParentId.set(group.parentId, siblings)
    }
    siblings.push(group)
    for (const id of group.sessionIds) assigned.add(id)
  }
  const childrenOfParent = (parentId) => childrenByParentId.get(parentId) ?? EMPTY_GROUPS

  // Bottom-up `hasArchivedDescendant` over the complete unpruned doc (O(G)),
  // so live ancestors under `hidden` still know a frozen subtree sits below.
  const hasArchivedDescendantMemo = new Map()
  const visitingArchived = new Set()
  const computeHasArchivedDescendant = (groupId) => {
    if (hasArchivedDescendantMemo.has(groupId)) return hasArchivedDescendantMemo.get(groupId)
    if (visitingArchived.has(groupId)) return false
    visitingArchived.add(groupId)
    let found = false
    for (const child of childrenOfParent(groupId)) {
      if (visibility.full.has(child.id) || computeHasArchivedDescendant(child.id)) {
        found = true
        break
      }
    }
    visitingArchived.delete(groupId)
    hasArchivedDescendantMemo.set(groupId, found)
    return found
  }

  // Derived archive state and group paths are computed once on the way down
  // (spec §11): the nearest own-archived ancestor is inherited, so no node
  // re-walks the doc.
  const groupNode = (group, inheritedArchivedBy = null, parentPath = null) => {
    const ownArchived = isOwnArchived(group)
    const archivedBy = ownArchived ? group.id : inheritedArchivedBy
    const pathOnly = visibility.path.has(group.id)
    const nameText = String(group.name ?? '')
    const path = parentPath === null ? nameText : `${parentPath} / ${nameText}`
    const childGroups = childrenOfParent(group.id)
      .filter(renderable)
      .map((child) => groupNode(child, archivedBy, path))
    const groupSessions = visibility.sessionGroups.has(group.id)
      ? group.sessionIds.filter(visible).map(makeSession)
      : []
    const visibleCount = groupSessions.length + childGroups.reduce((sum, child) => sum + child.visibleCount, 0)
    return {
      kind: 'group',
      group,
      path,
      children: [...childGroups, ...groupSessions],
      effectiveArchived: archivedBy !== null,
      ownArchived,
      archivedBy,
      hasArchivedDescendant: computeHasArchivedDescendant(group.id),
      pathOnly,
      visibleCount,
      emptyVisible: visibleCount === 0,
    }
  }

  const groups = childrenOfParent(null).filter(renderable).map((group) => groupNode(group))
  const stored = visibility.ungroupedVisible ? doc.ungrouped.filter((id) => !assigned.has(id) && visible(id)) : []
  const storedSet = new Set(stored)
  const derived = visibility.ungroupedVisible
    ? Object.keys(sessions)
        .filter((id) => !assigned.has(id) && !storedSet.has(id) && visible(id))
        .sort((a, b) => Number(sessions[b]?.updatedAt || 0) - Number(sessions[a]?.updatedAt || 0))
    : []
  const ungrouped = [...derived, ...stored].map(makeSession)

  return { groups, ungrouped }
}

export const validateDoc = (doc) => {
  const errors = []
  if (!isObject(doc)) return { ok: false, errors: ['doc-not-object'] }
  if (doc.version !== DOC_VERSION) errors.push('version')
  if (!Number.isInteger(doc.revision) || doc.revision < 0) errors.push('revision')
  if (!Array.isArray(doc.groups)) errors.push('groups')
  if (!Array.isArray(doc.ungrouped)) errors.push('ungrouped')
  if (errors.length > 0) return { ok: false, errors }

  const ids = new Set()
  const sessionOwners = new Map()
  for (const group of doc.groups) {
    if (!isObject(group)) { errors.push('group-not-object'); continue }
    if (typeof group.id !== 'string' || group.id === '') errors.push('group-id')
    else if (ids.has(group.id)) errors.push(`duplicate-group:${group.id}`)
    else ids.add(group.id)
    if (
      typeof group.name !== 'string' ||
      group.name.trim() === '' ||
      group.name.trim().length > MAX_GROUP_NAME ||
      hasControlChars(group.name)
    ) {
      errors.push(`group-name:${group.id}`)
    }
    if (typeof group.icon !== 'string' || group.icon.length > MAX_ICON_LENGTH) errors.push(`group-icon:${group.id}`)
    // 0.2.6 additive: `color` is optional (legacy docs) but, when present, must
    // be one of the frozen palette ids; the host rejects anything else.
    if (group.color !== undefined) {
      if (
        typeof group.color !== 'string' ||
        group.color.length > MAX_COLOR_LENGTH ||
        !GROUP_COLORS.includes(group.color)
      ) {
        errors.push(`group-color:${group.id}`)
      }
    }
    // 0.2.7 additive: `colorHex` is optional; when present it must already be
    // the canonical lowercase #rrggbb (the host normalizes valid input before
    // validation). Hand-edited invalid values therefore keep the existing
    // quarantine policy instead of being silently repaired.
    if (group.colorHex !== undefined) {
      if (!isColorHex(group.colorHex) || group.colorHex.length > MAX_COLOR_HEX_LENGTH) {
        errors.push(`group-color-hex:${group.id}`)
      }
    }
    // 0.4.0-beta.62 additive: `archived` is optional (missing = false) but,
    // when present, must be a boolean. The type error keeps its own
    // `group-archived-type:<id>` shape so it never mixes with the operation
    // error codes (`group-archived` etc.).
    if (group.archived !== undefined && typeof group.archived !== 'boolean') {
      errors.push(groupArchivedTypeError(group.id))
    }
    if (group.parentId !== null && typeof group.parentId !== 'string') errors.push(`group-parent:${group.id}`)
    if (!Array.isArray(group.sessionIds)) errors.push(`group-sessions:${group.id}`)
    else {
      for (const sessionId of group.sessionIds) {
        if (typeof sessionId !== 'string' || sessionId === '') { errors.push('session-id'); continue }
        const owner = sessionOwners.get(sessionId)
        if (owner !== undefined) errors.push(`duplicate-session:${sessionId}`)
        else sessionOwners.set(sessionId, group.id)
      }
    }
  }
  for (const group of doc.groups) {
    if (group.parentId !== null && !ids.has(group.parentId)) errors.push(`missing-parent:${group.id}`)
  }
  for (const sessionId of doc.ungrouped) {
    if (typeof sessionId !== 'string' || sessionId === '') errors.push('ungrouped-session-id')
    else if (sessionOwners.has(sessionId)) errors.push(`duplicate-session:${sessionId}`)
    else sessionOwners.set(sessionId, null)
  }
  const state = new Map()
  const visit = (id) => {
    if (state.get(id) === 1) { errors.push(`cycle:${id}`); return }
    if (state.get(id) === 2) return
    state.set(id, 1)
    const group = doc.groups.find((item) => item.id === id)
    if (group && group.parentId !== null) visit(group.parentId)
    state.set(id, 2)
  }
  for (const id of ids) visit(id)
  for (const group of doc.groups) {
    try {
      if (groupDepth(doc, group.id) > MAX_DEPTH) errors.push(`depth:${group.id}`)
    } catch {
      errors.push(`cycle:${group.id}`)
    }
  }
  return { ok: errors.length === 0, errors }
}
