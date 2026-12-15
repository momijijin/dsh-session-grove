/**
 * Pure cascading tri-state candidate tree for smart-organize scope selection.
 *
 * Zero DOM, locale, or Intl dependencies. Groups are ordered by their input
 * sequence; unknown groupIds fall back to the virtual ungrouped bucket; cycles
 * in parentId are broken deterministically; empty subtrees are pruned while
 * non-empty descendant branches preserve their ancestors.
 */

const UNGROUPED_NODE_KEY = '__ungrouped__'

const nonEmptyId = (value) => typeof value === 'string' && value !== ''

const collectUniqueIds = (directSessions, children) => {
  const ids = []
  const seen = new Set()
  for (const session of directSessions) {
    if (!seen.has(session.id)) {
      seen.add(session.id)
      ids.push(session.id)
    }
  }
  for (const child of children) {
    for (const id of child.descendantIds) {
      if (!seen.has(id)) {
        seen.add(id)
        ids.push(id)
      }
    }
  }
  return ids
}

/**
 * Build a pruned candidate tree from eligible sessions and non-archived groups.
 *
 * @param {Array<{ id: string, title?: string | null, cwd?: string | null, groupId?: string | null }>} candidates
 * @param {Array<{ id: string, name?: string, parentId?: string | null }>} groups
 * @returns {{ ungrouped: object | null, groups: object[], allNodesByKey: Map<string, object> }}
 */
const buildCandidateTree = (candidates, groups) => {
  const orderedGroups = []
  const groupById = new Map()
  if (Array.isArray(groups)) {
    for (const group of groups) {
      if (!group || !nonEmptyId(group.id) || groupById.has(group.id)) continue
      const entry = {
        id: group.id,
        name: typeof group.name === 'string' ? group.name : '',
        parentId: nonEmptyId(group.parentId) ? group.parentId : null,
      }
      groupById.set(entry.id, entry)
      orderedGroups.push(entry)
    }
  }

  const directByGroup = new Map()
  const ungroupedSessions = []
  const seenSessions = new Set()
  if (Array.isArray(candidates)) {
    for (const candidate of candidates) {
      if (!candidate || !nonEmptyId(candidate.id) || seenSessions.has(candidate.id)) continue
      seenSessions.add(candidate.id)
      const gid = nonEmptyId(candidate.groupId) ? candidate.groupId : null
      if (gid !== null && groupById.has(gid)) {
        let bucket = directByGroup.get(gid)
        if (!bucket) {
          bucket = []
          directByGroup.set(gid, bucket)
        }
        bucket.push(candidate)
      } else {
        ungroupedSessions.push(candidate)
      }
    }
  }

  const resolvedParent = new Map()
  for (const group of orderedGroups) {
    const pid = group.parentId
    if (pid === null || !groupById.has(pid) || pid === group.id) {
      resolvedParent.set(group.id, null)
      continue
    }
    const seen = new Set([group.id])
    let cursor = pid
    let cyclic = false
    while (cursor !== null && groupById.has(cursor)) {
      if (seen.has(cursor)) {
        if (cursor === group.id) cyclic = true
        break
      }
      seen.add(cursor)
      cursor = resolvedParent.has(cursor) ? resolvedParent.get(cursor) : groupById.get(cursor).parentId
    }
    resolvedParent.set(group.id, cyclic ? null : pid)
  }

  const childrenByParent = new Map()
  for (const group of orderedGroups) {
    const pid = resolvedParent.get(group.id) ?? null
    let list = childrenByParent.get(pid)
    if (!list) {
      list = []
      childrenByParent.set(pid, list)
    }
    list.push(group.id)
  }

  const allNodesByKey = new Map()

  const buildNode = (groupId) => {
    const group = groupById.get(groupId)
    const directSessions = [...(directByGroup.get(groupId) ?? [])]
    const children = []
    for (const childId of childrenByParent.get(groupId) ?? []) {
      const childNode = buildNode(childId)
      if (childNode !== null) children.push(childNode)
    }
    const descendantIds = collectUniqueIds(directSessions, children)
    if (descendantIds.length === 0) return null
    const node = {
      key: group.id,
      id: group.id,
      name: group.name,
      parentId: resolvedParent.get(group.id) ?? null,
      directSessions,
      children,
      descendantIds,
    }
    allNodesByKey.set(node.key, node)
    return node
  }

  const rootGroups = []
  for (const rootId of childrenByParent.get(null) ?? []) {
    const node = buildNode(rootId)
    if (node !== null) rootGroups.push(node)
  }

  const ungrouped = ungroupedSessions.length > 0
    ? {
        key: UNGROUPED_NODE_KEY,
        id: null,
        name: null,
        parentId: null,
        directSessions: [...ungroupedSessions],
        children: [],
        descendantIds: ungroupedSessions.map((session) => session.id),
      }
    : null

  if (ungrouped !== null) allNodesByKey.set(UNGROUPED_NODE_KEY, ungrouped)

  return { ungrouped, groups: rootGroups, allNodesByKey }
}

/**
 * Compute tri-state checkbox status for a tree node against selected session IDs.
 *
 * @param {{ descendantIds?: string[] } | null | undefined} node
 * @param {Set<string> | Iterable<string>} selectedSet
 * @returns {{ state: 'unchecked' | 'indeterminate' | 'checked', selected: number, total: number }}
 */
const groupCheckState = (node, selectedSet) => {
  const ids = Array.isArray(node?.descendantIds) ? node.descendantIds : []
  const total = ids.length
  if (total === 0) return { state: 'unchecked', selected: 0, total: 0 }
  const set = selectedSet instanceof Set ? selectedSet : new Set(selectedSet ?? [])
  let selected = 0
  for (const id of ids) {
    if (set.has(id)) selected += 1
  }
  const state = selected === 0 ? 'unchecked' : selected === total ? 'checked' : 'indeterminate'
  return { state, selected, total }
}

/**
 * Toggle all descendant session IDs of a tree node in a new Set.
 * Checked -> remove all descendants; unchecked or indeterminate -> add all descendants.
 *
 * @param {{ descendantIds?: string[] } | null | undefined} node
 * @param {Set<string> | Iterable<string>} selectedSet
 * @returns {Set<string>}
 */
const toggleGroupSelection = (node, selectedSet) => {
  const next = new Set(selectedSet instanceof Set ? selectedSet : selectedSet ?? [])
  const ids = Array.isArray(node?.descendantIds) ? node.descendantIds : []
  if (ids.length === 0) return next
  const { state } = groupCheckState(node, next)
  if (state === 'checked') {
    for (const id of ids) next.delete(id)
  } else {
    for (const id of ids) next.add(id)
  }
  return next
}

const collectVisibleIds = (ungrouped, groups) => {
  const ids = []
  const seen = new Set()
  const addId = (id) => {
    if (!seen.has(id)) {
      seen.add(id)
      ids.push(id)
    }
  }
  if (ungrouped) {
    for (const id of ungrouped.descendantIds) addId(id)
  }
  const visit = (node) => {
    for (const session of node.directSessions) addId(session.id)
    for (const child of node.children) visit(child)
  }
  for (const group of groups) visit(group)
  return ids
}

/**
 * Filter a candidate tree by group name or session title/cwd.
 *
 * @param {{ ungrouped?: object | null, groups?: object[] } | null | undefined} tree
 * @param {string} query
 * @returns {{ ungrouped: object | null, groups: object[], visibleIds: string[], matchCount: number, autoExpandKeys: Set<string> }}
 */
const filterCandidateTree = (tree, query) => {
  if (!tree) {
    return { ungrouped: null, groups: [], visibleIds: [], matchCount: 0, autoExpandKeys: new Set() }
  }
  const normalizedQuery = typeof query === 'string' ? query.trim().toLowerCase() : ''
  const rawUngrouped = tree.ungrouped ?? null
  const rawGroups = Array.isArray(tree.groups) ? tree.groups : []
  if (normalizedQuery === '') {
    const visibleIds = collectVisibleIds(rawUngrouped, rawGroups)
    return {
      ungrouped: rawUngrouped,
      groups: rawGroups,
      visibleIds,
      matchCount: visibleIds.length,
      autoExpandKeys: new Set(),
    }
  }

  const matchesSession = (session) =>
    (typeof session?.title === 'string' && session.title.toLowerCase().includes(normalizedQuery)) ||
    (typeof session?.cwd === 'string' && session.cwd.toLowerCase().includes(normalizedQuery))
  const matchesGroupName = (node) =>
    typeof node?.name === 'string' && node.name.toLowerCase().includes(normalizedQuery)

  const autoExpandKeys = new Set()

  let filteredUngrouped = null
  if (rawUngrouped) {
    const directSessions = rawUngrouped.directSessions.filter(matchesSession)
    if (directSessions.length > 0) {
      filteredUngrouped = {
        ...rawUngrouped,
        directSessions,
        descendantIds: directSessions.map((session) => session.id),
      }
      autoExpandKeys.add(UNGROUPED_NODE_KEY)
    }
  }

  const filterGroup = (node, ancestors) => {
    if (matchesGroupName(node)) {
      for (const ancestorKey of ancestors) autoExpandKeys.add(ancestorKey)
      autoExpandKeys.add(node.key)
      return node
    }
    const directSessions = node.directSessions.filter(matchesSession)
    const nextAncestors = [...ancestors, node.key]
    const children = []
    for (const child of node.children) {
      const filteredChild = filterGroup(child, nextAncestors)
      if (filteredChild !== null) children.push(filteredChild)
    }
    const descendantIds = collectUniqueIds(directSessions, children)
    if (descendantIds.length === 0) return null
    for (const ancestorKey of ancestors) autoExpandKeys.add(ancestorKey)
    autoExpandKeys.add(node.key)
    return {
      ...node,
      directSessions,
      children,
      descendantIds,
    }
  }

  const filteredGroups = []
  for (const group of rawGroups) {
    const filtered = filterGroup(group, [])
    if (filtered !== null) filteredGroups.push(filtered)
  }

  const visibleIds = collectVisibleIds(filteredUngrouped, filteredGroups)
  return {
    ungrouped: filteredUngrouped,
    groups: filteredGroups,
    visibleIds,
    matchCount: visibleIds.length,
    autoExpandKeys,
  }
}

/**
 * Find a tree node by key (either the virtual ungrouped bucket or a nested group).
 *
 * @param {{ ungrouped?: object | null, groups?: object[] } | null | undefined} tree
 * @param {string} groupKey
 * @returns {object | null}
 */
const findNodeInTree = (tree, groupKey) => {
  if (!tree || typeof groupKey !== 'string' || groupKey === '') return null
  if (tree.ungrouped?.key === groupKey) return tree.ungrouped
  const visit = (nodes) => {
    for (const node of nodes) {
      if (node.key === groupKey) return node
      const found = visit(node.children)
      if (found) return found
    }
    return null
  }
  return visit(tree.groups ?? [])
}

export {
  UNGROUPED_NODE_KEY,
  buildCandidateTree,
  groupCheckState,
  toggleGroupSelection,
  filterCandidateTree,
  findNodeInTree,
}
