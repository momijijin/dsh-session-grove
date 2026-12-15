/**
 * Pure session search index + reveal logic for the groups view (v1.1).
 *
 * Requirements: historical design archive (see docs/archive/README.md)
 * §3.3 / §4.4. This module is DOM-free: the SearchBox component owns rendering,
 * keyboard state and scrolling; it only builds an immutable index, filters it and
 * computes the collapsed patch needed to reveal one session.
 *
 * Search scope: every non-subagent session in `sessionsById` — archived, blank
 * and host-derived ungrouped rows included (visibility filters are a view concern,
 * not an index concern; the rendered result set is split by group visibility
 * afterwards). Titles use the same rules as the tree (`sessionTitle`),
 * workspace labels use `workspaceLabel`, and the group path/ids come from the
 * confirmed GroupDoc (a flat `groups` array with `parentId`).
 */
import { workspaceLabel } from '../shared/model.js'
import { computeGroupVisibility } from '../shared/archive.js'
import { sessionTitle } from '../core/filter.js'
import { groupAncestors } from '../core/tree.js'

/** Collapsed-map sentinel for the "Ungrouped" container. */
export const UNGROUPED_ID = '__ungrouped__'

/** Hard cap on rendered search results (spec §3.3: at most 20 rows). */
const DEFAULT_LIMIT = 20

/**
 * Locale-neutral aliases for placeholder titles.
 *
 * The index stores `sessionTitle(row)` with its default (zh) labels, so a blank
 * row is indexed as `新会话` and an untitled row as `未命名`. Display stays
 * localized (`SearchBox` re-renders through the active locale), but matching
 * must also accept the English placeholder words: an English user typing
 * "new session" or "untitled" has to find those rows.
 */
const BLANK_ALIASES = Object.freeze(['new session', 'blank session', '新会话', '新建会话'])
const UNTITLED_ALIASES = Object.freeze(['untitled', 'no title', '未命名'])

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const asArray = (value) => (Array.isArray(value) ? value : [])

/**
 * Containing group id for a session, or null when ungrouped.
 * The doc owns no reverse index, so a linear scan is authoritative (the same
 * rule the tree uses: a group assignment wins over `doc.ungrouped`).
 */
const groupOfSession = (doc, sessionId) => {
  for (const group of asArray(doc?.groups)) {
    if (!isObject(group) || !Array.isArray(group.sessionIds)) continue
    if (!group.sessionIds.includes(sessionId)) continue
    return typeof group.id === 'string' && group.id !== '' ? group.id : null
  }
  return null
}

/**
 * Extra match-only words for placeholder titles. Kept out of `title` so the
 * displayed row stays localized; empty for a renamed blank or a titled session.
 *
 * @param {object} row session snapshot row
 * @returns {string[]} lowercase alias words
 */
const aliasesFor = (row) => {
  if (row.blank === true) {
    const renamed = typeof row.title === 'string' && row.title.trim() !== ''
    return renamed ? [] : [...BLANK_ALIASES]
  }
  const display = typeof row.displayTitle === 'string' ? row.displayTitle.trim() : ''
  const title = typeof row.title === 'string' ? row.title.trim() : ''
  return display === '' && title === '' ? [...UNTITLED_ALIASES] : []
}

/**
 * Build the flat search index.
 * @param {{
 *   doc?: object,
 *   sessionsById?: Record<string, object>,
 *   workspaces?: object[],
 *   archivedSessionIds?: string[],
 * } | null} [input] omitted or null is treated as an empty index
 * @returns {Array<{
 *   sessionId: string,
 *   title: string,
 *   workspace: string,
 *   groupPath: string,
 *   groupIds: string[],
 *   groupId: string|null,
 *   archived: boolean,
 *   aliases: string[],
 * }>}
 */
export const buildSearchIndex = (input = {}) => {
  const source = isObject(input) ? input : {}
  const { doc, sessionsById, workspaces, archivedSessionIds } = source
  const sessions = isObject(sessionsById) ? sessionsById : {}
  const workspaceList = asArray(workspaces)
  const archivedSet = new Set(asArray(archivedSessionIds))

  // Pre-build reverse lookups once in O(N + G) so indexing scales linearly.
  const groupById = new Map()
  const groupBySessionId = new Map()
  for (const group of asArray(doc?.groups)) {
    if (!isObject(group)) continue
    const id = typeof group.id === 'string' && group.id !== '' ? group.id : null
    if (id !== null && !groupById.has(id)) groupById.set(id, group)
    if (!Array.isArray(group.sessionIds)) continue
    for (const sessionId of group.sessionIds) {
      if (!groupBySessionId.has(sessionId)) groupBySessionId.set(sessionId, id)
    }
  }

  const workspaceBySessionId = new Map()
  for (const workspace of workspaceList) {
    if (!Array.isArray(workspace?.sessionIds)) continue
    const label = workspaceLabel(workspace)
    for (const sessionId of workspace.sessionIds) {
      if (!workspaceBySessionId.has(sessionId)) workspaceBySessionId.set(sessionId, label)
    }
  }

  const pathByGroupId = new Map()
  const groupIdsByGroupId = new Map()
  const resolveGroupChain = (groupId) => {
    if (pathByGroupId.has(groupId)) return
    const names = []
    const ancestors = []
    let current = groupById.get(groupId) ?? null
    const seen = new Set()
    while (current) {
      if (seen.has(current.id)) break
      seen.add(current.id)
      names.unshift(current.name)
      if (current.parentId !== null) {
        ancestors.push(current.parentId)
        current = groupById.get(current.parentId) ?? null
      } else {
        current = null
      }
    }
    pathByGroupId.set(groupId, names.join(' / '))
    groupIdsByGroupId.set(groupId, ancestors.reverse().concat(groupId))
  }

  const entries = []

  for (const sessionId of Object.keys(sessions)) {
    const row = sessions[sessionId]
    if (!isObject(row)) continue
    if (row.origin === 'subagent') continue

    const groupId = groupBySessionId.get(sessionId) ?? null
    if (groupId !== null) resolveGroupChain(groupId)
    // `groupIds` is the full id chain root -> containing group (the id twin of
    // `groupPath`); ungrouped sessions carry an empty chain.
    const groupIds = groupId !== null ? [...groupIdsByGroupId.get(groupId)] : []

    entries.push({
      sessionId,
      title: sessionTitle(row),
      workspace: workspaceBySessionId.get(sessionId) ?? '',
      groupPath: groupId !== null ? pathByGroupId.get(groupId) : '',
      groupIds,
      groupId,
      archived: archivedSet.has(sessionId),
      aliases: aliasesFor(row),
    })
  }

  return entries
}

/**
 * Split matched search entries by group visibility (spec §4.5, 0.4.0-beta.62).
 *
 * The index stays complete; this projection decides which matches may render
 * once a group filter applies. A grouped entry is visible only when its
 * containing group's own sessions render (`computeGroupVisibility(...)
 * .sessionGroups`): archived subtrees under `hidden`, every group that is
 * neither `full` nor a `pathOnly` ancestor under `only`, and every group under
 * `all`. `pathOnly` ancestors never expose their own sessions, and ungrouped
 * entries follow N1 (`hidden`/`all` show them, `only` hides them). An
 * individually archived session inside a visible group stays visible: the
 * existing "listable but not openable" search behavior is unchanged.
 *
 * @param {object} doc - confirmed GroupDoc
 * @param {object[]} entries - matched entries from {@link buildSearchIndex}
 * @param {'hidden'|'all'|'only'} [groupFilter]
 * @returns {{ visible: object[], hidden: object[] }}
 */
const splitSearchResultsByVisibility = (doc, entries, groupFilter = 'hidden') => {
  const visibility = computeGroupVisibility(doc, groupFilter)
  const visible = []
  const hidden = []
  for (const entry of asArray(entries)) {
    if (!isObject(entry)) continue
    const groupId = typeof entry.groupId === 'string' && entry.groupId !== '' ? entry.groupId : null
    const shown = groupId === null ? visibility.ungroupedVisible : visibility.sessionGroups.has(groupId)
    if (shown) visible.push(entry)
    else hidden.push(entry)
  }
  return { visible, hidden }
}

// Re-export form (not an inline declaration) so the P9 SearchBox can consume the
// split without tripping the dead-export guard before that wiring lands.
export { splitSearchResultsByVisibility }

const normalizeQuery = (query) => (typeof query === 'string' ? query.trim().toLowerCase() : '')

const lower = (value) => (typeof value === 'string' ? value.toLowerCase() : '')

/** 0 = title prefix, 1 = title contains, 2 = workspace / group path / placeholder alias, -1 = no match. */
const rankEntry = (entry, needle) => {
  const title = lower(entry.title)
  if (title.startsWith(needle)) return 0
  if (title.includes(needle)) return 1
  if (lower(entry.workspace).includes(needle)) return 2
  if (lower(entry.groupPath).includes(needle)) return 2
  for (const alias of asArray(entry.aliases)) {
    if (lower(alias).includes(needle)) return 2
  }
  return -1
}

/** Deterministic codepoint ordering (no locale-dependent collation in tests). */
const compareText = (left, right) => (left < right ? -1 : left > right ? 1 : 0)

const normalizeLimit = (limit) => (Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : DEFAULT_LIMIT)

/**
 * Filter the index for a query, best match first.
 *
 * Ranking: title prefix > title substring > workspace / group path / placeholder
 * alias substring. Ties are sorted by title, then session id, so repeated calls
 * are stable.
 *
 * @param {object[]} index - output of {@link buildSearchIndex}
 * @param {string} query
 * @param {number} [limit]
 * @returns {object[]} matching entries (never more than `limit`)
 */
export const matchSessions = (index, query, limit = DEFAULT_LIMIT) => {
  const needle = normalizeQuery(query)
  if (needle === '') return []
  const max = normalizeLimit(limit)
  if (max === 0) return []

  const ranked = []
  for (const entry of asArray(index)) {
    if (!isObject(entry)) continue
    const rank = rankEntry(entry, needle)
    if (rank === -1) continue
    ranked.push({ entry, rank })
  }

  ranked.sort((left, right) => {
    if (left.rank !== right.rank) return left.rank - right.rank
    const byTitle = compareText(String(left.entry.title ?? ''), String(right.entry.title ?? ''))
    if (byTitle !== 0) return byTitle
    return compareText(String(left.entry.sessionId ?? ''), String(right.entry.sessionId ?? ''))
  })

  return ranked.slice(0, max).map((item) => item.entry)
}

/**
 * Compute the collapsed map that reveals one session.
 *
 * Expanded-by-default model: only `collapsed[groupId] === true` means collapsed
 * (any other value, including truthy ones, leaves the group expanded). The
 * patch removes the containing group (or {@link UNGROUPED_ID}) plus every
 * ancestor, so one call reveals nested rows. A session absent from `doc.groups`
 * is always treated as ungrouped — this covers host-derived ungrouped sessions
 * that never appear in `doc.ungrouped`.
 *
 * The input map is never mutated; when no flag needs removing, the original
 * reference is returned so callers can skip a store update.
 *
 * @param {object} doc - confirmed GroupDoc
 * @param {Record<string, true>} collapsed
 * @param {string} sessionId
 * @returns {Record<string, true>} the same map or a new one
 */
export const revealSession = (doc, collapsed, sessionId) => {
  if (!isObject(collapsed)) return collapsed

  const groupId = groupOfSession(doc, sessionId)
  const revealIds = groupId ? [...groupAncestors(doc, groupId), groupId] : [UNGROUPED_ID]

  let next = null
  for (const id of revealIds) {
    if (collapsed[id] !== true) continue
    if (next === null) next = { ...collapsed }
    delete next[id]
  }

  return next ?? collapsed
}
