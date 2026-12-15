/**
 * Pure auto-organize prompt construction, batching helpers, and cluster output
 * merging (spec §3.4, §3.5).
 *
 * Strictly pure: zero React, DOM, DSH, `node:*`, `Intl`, or host dependencies.
 */

import {
  FIRST_TEXT_LIMIT,
  ORGANIZE_LIMITS,
  OUTLINE_PROMPT_LIMIT,
  OUTLINE_RESPONSE_LIMIT,
} from './organize-limits.js'
import { normalizeGroupName, promptGroups } from './organize-plan.js'

/** Maximum new groups carried in the prompt (rule 4 / plan §2.3). */
const MAX_NEW_GROUPS = ORGANIZE_LIMITS.MAX_NEW_GROUPS

/**
 * Fixed English system prompt (spec §3.5). User-visible copy never comes from
 * here: this text only steers the model.
 */
export const QUICK_SYSTEM_PROMPT = [
  'You group AI coding-assistant sessions into folders.',
  'Rules:',
  '1. Use ONLY ids from input.groups[].id as parentId. Never invent ids.',
  "2. New groups are leaves: a new group cannot be another new group's parent.",
  '3. Prefer the deepest matching existing group. Avoid assigning to a container parent (childCount > 0, sessionCount === 0) or creating siblings beside its child buckets; nest new leaves inside a matching child bucket, or use null only when none fits.',
  '4. Create at most 8 new groups; fewer is better.',
  '5. Assign every session exactly once, or put it in unassigned with a short reason.',
  '6. confidence must be "high", "medium" or "low".',
  '7. Reply with ONE JSON object, no markdown, no prose.',
  '8. When logic.preset is "time", group only by the bucket names carried in input.logic.timeBuckets (today, this-week, this-month, older); never invent time labels.',
  '9. Infer project and stage from sessions[].cwd, title, and summaries. A generic child group name alone is not enough without its path.',
  '10. assignments[].target and groups[].parentId must be an exact input.groups[].id or one of your declared new refs. A group path or name is context, never a target id.',
].join('\n')

/** Deep-mode per-session summary prompt (spec §3.4.1 output contract). */
export const SUMMARY_SYSTEM_PROMPT = [
  'You summarize one AI coding-assistant session for later folder clustering.',
  'Reply with ONE JSON object and nothing else:',
  '{"summary":"<=160 chars","project":"short name","stage":"objective phase: design, in-progress, done, blocked, or empty","topics":["<=4 short labels"],"workItem":"short name"}',
  'Base the summary only on the provided title, workspace, counts and message excerpts.',
  'Never invent content that is not in the input; keep it factual and short.',
].join('\n')

const REORGANIZE_RULE =
  'Sessions with currentGroupId are already in that group; keep currentGroupId if it fits well, or assign another group only when it clearly fits better.'

const asString = (value) => (typeof value === 'string' ? value : '')

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

export const nonEmptyGroupId = (value) => (typeof value === 'string' && value !== '' ? value : null)

const candidateWire = (candidate) => {
  const currentGroupId = nonEmptyGroupId(candidate?.groupId)
  return {
    id: asString(candidate?.id),
    title: candidate?.title ?? null,
    cwd: candidate?.cwd ?? null,
    updatedAt: Number.isFinite(candidate?.updatedAt) ? candidate.updatedAt : 0,
    ...(currentGroupId === null ? {} : { currentGroupId }),
  }
}

/**
 * Fast-mode input JSON (spec §3.5): non-archived group tree, candidate
 * identities and the logic block (`timeBuckets` passes through verbatim).
 */
export const buildQuickInput = ({ doc, groups, candidates, logic } = {}) => {
  const list = Array.isArray(candidates) ? candidates : []
  const sessions = list.map(candidateWire)
  const hasGrouped = sessions.some((session) => session.currentGroupId !== undefined)
  return JSON.stringify({
    version: 1,
    logic: logic ?? { preset: '', text: '' },
    limits: { maxNewGroups: MAX_NEW_GROUPS },
    ...(hasGrouped ? { reorganizeRule: REORGANIZE_RULE } : {}),
    groups: groups ?? promptGroups(doc),
    sessions,
  })
}

const excerpt = (value, limit) => [...asString(value)].slice(0, limit).join('')

const turnExcerpt = (turn, limit) => turn == null ? null : {
  prompt: excerpt(turn.prompt, Math.min(limit, OUTLINE_PROMPT_LIMIT)),
  response: excerpt(turn.response, Math.min(limit, OUTLINE_RESPONSE_LIMIT)),
}

/** Render only the projected first/head/tail snippets, never session logs. */
export const buildSummaryInput = (candidate, limit = FIRST_TEXT_LIMIT) =>
  JSON.stringify({
    id: asString(candidate?.id),
    title: candidate?.title ?? null,
    cwd: candidate?.cwd ?? null,
    turns: Number.isFinite(candidate?.turns) ? candidate.turns : 0,
    steps: Number.isFinite(candidate?.steps) ? candidate.steps : 0,
    first: excerpt(candidate?.firstText, limit),
    head: turnExcerpt(candidate?.outlineHead, limit),
    tail: turnExcerpt(candidate?.outlineTail, limit),
  })

/** Estimate entries carry `id`; the actual summary rows carry `sessionId`. */
export const clusterEntryId = (entry) => asString(entry?.id ?? entry?.sessionId)

const clusterEntry = (entry) => {
  const currentGroupId = nonEmptyGroupId(entry?.groupId)
  return {
    id: clusterEntryId(entry),
    title: entry?.title ?? null,
    cwd: entry?.cwd ?? null,
    updatedAt: Number.isFinite(entry?.updatedAt) ? entry.updatedAt : 0,
    ...(currentGroupId === null ? {} : { currentGroupId }),
    summary: asString(entry?.summary),
    project: asString(entry?.project),
    stage: asString(entry?.stage),
    topics: Array.isArray(entry?.topics)
      ? entry.topics.filter((topic) => typeof topic === 'string').slice(0, 4)
      : [],
    workItem: asString(entry?.workItem),
  }
}

/** Cluster input JSON (same output schema as fast mode, spec §3.4.2). */
export const buildClusterInput = ({ doc, groups, logic, entries } = {}) => {
  const list = Array.isArray(entries) ? entries : []
  const tree = Array.isArray(groups) ? groups : promptGroups(doc)
  const sessions = list.map(clusterEntry)
  const hasGrouped = sessions.some((session) => session.currentGroupId !== undefined)
  return JSON.stringify({
    version: 1,
    logic: logic ?? { preset: '', text: '' },
    limits: { maxNewGroups: MAX_NEW_GROUPS },
    ...(hasGrouped ? { reorganizeRule: REORGANIZE_RULE } : {}),
    groups: tree,
    sessions,
  })
}

/** Partition entries into insertion-ordered buckets keyed by workspace `cwd`. */
export const workspaceBuckets = (entries) => {
  const byWorkspace = new Map()
  for (const entry of entries) {
    const key = asString(entry?.cwd)
    const bucket = byWorkspace.get(key) ?? []
    bucket.push(entry)
    byWorkspace.set(key, bucket)
  }
  return byWorkspace.values()
}

/** Narrow `logic.timeBuckets` to the IDs present in one planned batch when scoped. */
export const logicForBatch = (logic, batch, idOf, scopeTimeBuckets) => {
  if (!scopeTimeBuckets || logic?.timeBuckets === undefined) return logic
  const buckets = logic.timeBuckets
  const ids = batch.map(idOf).filter((id) => Object.hasOwn(buckets, id))
  return { ...logic, timeBuckets: Object.fromEntries(ids.map((id) => [id, buckets[id]])) }
}

/**
 * Combine cluster replies. Scoped deep replies can only refer to sessions
 * they were sent. Their names are merged by the normalizer after parent repair.
 * Unscoped callers retain the legacy name/parent merge.
 */
export const mergeClusterOutputs = (outputs, { sessionIdsByBatch, existingGroups = [] } = {}) => {
  const scoped = sessionIdsByBatch !== undefined
  const existingIds = new Set(Array.isArray(existingGroups) ? existingGroups.map((group) => group?.id) : [])
  const reserved = new Set(existingIds)
  if (scoped) {
    // A raw reference which did not resolve within its batch must also stay
    // clear of every generated ref, including after target trimming.
    for (const raw of outputs) {
      for (const group of Array.isArray(raw?.groups) ? raw.groups : []) {
        reserved.add(asString(group?.parentId).trim())
      }
      for (const entry of Array.isArray(raw?.assignments) ? raw.assignments : []) {
        reserved.add(asString(entry?.target).trim())
      }
    }
  }
  let nextRef = 0
  const allocateRef = () => {
    while (reserved.has(`c${nextRef}`)) nextRef += 1
    return `c${nextRef++}`
  }
  const warnings = []
  if (outputs.length > 1) warnings.push({ code: 'merged-chunk' })
  const groups = []
  const byKey = new Map()
  const assignments = []
  const unassigned = []
  for (const [index, raw] of outputs.entries()) {
    const firstGroup = groups.length
    const map = new Map()
    for (const group of Array.isArray(raw?.groups) ? raw.groups : []) {
      if (!isObject(group)) continue
      const ref = scoped ? asString(group.ref).trim() : asString(group.ref)
      if (ref === '') continue
      if (scoped && map.has(ref)) {
        warnings.push({ code: 'merged-duplicate', ref })
        continue
      }
      const parentId = typeof group.parentId === 'string' && group.parentId !== '' ? group.parentId : null
      const merged = { ref: scoped ? allocateRef() : `c${index}:${ref}`, name: group.name, parentId }
      if (!scoped) {
        const name = normalizeGroupName(group.name)
        const key = `${name}\u0000${parentId ?? ''}`
        const hit = name === '' ? undefined : byKey.get(key)
        if (hit !== undefined) {
          map.set(ref, hit.ref)
          warnings.push({ code: 'merged-duplicate', ref })
          continue
        }
        if (name !== '') byKey.set(key, merged)
      }
      if (typeof group.reason === 'string' && group.reason !== '') merged.reason = group.reason
      groups.push(merged)
      map.set(ref, merged.ref)
    }
    const localRef = (value) => map.get(scoped ? asString(value).trim() : value)
    for (const group of groups.slice(firstGroup)) {
      if (!scoped || !existingIds.has(group.parentId)) {
        group.parentId = localRef(group.parentId) ?? group.parentId
      }
    }
    const sessionIds = scoped ? new Set(sessionIdsByBatch[index]) : null
    const belongsToBatch = (entry) => {
      if (!isObject(entry)) return false
      if (sessionIds === null || sessionIds.has(entry.sessionId)) return true
      warnings.push({ code: 'unknown-session', sessionId: entry.sessionId })
      return false
    }
    for (const entry of Array.isArray(raw?.assignments) ? raw.assignments : []) {
      if (belongsToBatch(entry)) assignments.push({ ...entry, target: localRef(entry.target) ?? entry.target })
    }
    for (const entry of Array.isArray(raw?.unassigned) ? raw.unassigned : []) {
      if (belongsToBatch(entry)) unassigned.push(entry)
    }
  }
  return { groups, assignments, unassigned, warnings }
}
