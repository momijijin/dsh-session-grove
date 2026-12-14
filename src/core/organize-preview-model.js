/**
 * Pure smart-organize preview view-model derivation, warning projection, and
 * immutable preview editing transforms.
 *
 * Strictly pure: zero React, DOM, DSH, `node:*`, `Intl`, or client-layer
 * dependencies. All contextual dependencies (`doc`, `baselineStale`, `logicUsed`,
 * translator) are passed explicitly.
 */
import { MAX_NEW_GROUPS } from './organize-limits.js'
import { effectiveArchived } from '../shared/archive.js'
import { MAX_GROUP_NAME } from '../shared/constants.js'
import { findGroup } from '../shared/model.js'

/** Preset label keys; used to render `organize.preview.logicUsed`. */
const LOGIC_PRESET_KEYS = Object.freeze({
  'project-stage': 'organize.logic.preset.projectStage',
  'work-item': 'organize.logic.preset.workItem',
  topic: 'organize.logic.preset.topic',
  time: 'organize.logic.preset.time',
  'existing-only': 'organize.logic.preset.existingOnly',
})

/** Per-item reconcile warnings the preview can explain without new keys. */
const ITEM_WARNING_KEYS = Object.freeze({
  titleChanged: 'organize.warning.titleChanged',
  contentChanged: 'organize.warning.contentChanged',
  removed: 'organize.warning.removed',
  groupedElsewhere: 'organize.warning.groupedElsewhere',
  archived: 'organize.warning.removed',
})

const BLOCKING_WARNINGS = new Set(['removed', 'groupedElsewhere', 'archived'])
const CHANGED_WARNINGS = new Set(['titleChanged', 'contentChanged'])

export const normalizeGroupName = (value) => {
  const text = typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : ''
  return text.slice(0, MAX_GROUP_NAME)
}

const normalizeTarget = (target) => {
  if (!target || typeof target !== 'object' || Array.isArray(target)) return null
  if (target.kind === 'existing' && typeof target.id === 'string' && target.id !== '') {
    return { kind: 'existing', id: target.id }
  }
  if (target.kind === 'new' && typeof target.ref === 'string' && target.ref !== '') {
    return { kind: 'new', ref: target.ref }
  }
  return null
}

export const isUnchangedItem = (item) =>
  typeof item?.sourceGroupId === 'string' && item.sourceGroupId !== '' &&
  item.target?.kind === 'existing' && item.target.id === item.sourceGroupId

export const isAppliedItem = (item) =>
  item?.selected === true && item.skipped !== true && item.target !== null && !isUnchangedItem(item)

const itemSelectable = (item) =>
  !isUnchangedItem(item) && item.blocked !== true && !(item.changed === true && item.allowed !== true) && item.target !== null

const copyItem = (item) => ({
  sessionId: item.sessionId,
  title: item.title,
  updatedAt: item.updatedAt,
  current: item.current,
  running: item.running,
  confidence: item.confidence,
  selected: item.selected,
  pending: item.pending,
  skipped: item.skipped,
  allowed: item.allowed,
  wasSelected: item.wasSelected,
  blocked: item.blocked,
  changed: item.changed,
  selectable: item.selectable,
  target: item.target === null ? null : { ...item.target },
  sourceGroupId: item.sourceGroupId ?? null,
  reason: item.reason,
  warnings: [...item.warnings],
})

const lookupGroup = (doc, groupId) => {
  if (!doc || !Array.isArray(doc.groups)) return null
  return findGroup(doc, groupId)
}

/** An existing target must still exist and must not be effectively archived. */
const isUsableExistingTarget = (doc, groupId) => {
  if (!doc || !Array.isArray(doc.groups) || !findGroup(doc, groupId)) return false
  return effectiveArchived(doc, groupId) !== true
}

const normalizeParent = (doc, parentId) => {
  if (parentId === null || parentId === undefined || parentId === '') return null
  if (typeof parentId !== 'string') return null
  return isUsableExistingTarget(doc, parentId) ? parentId : null
}

/** Convert a raw host plan item into an editable preview row. */
export const toEditableItem = (item) => {
  const warnings = Array.isArray(item?.warnings)
    ? item.warnings.map((warning) => (typeof warning === 'string' ? warning : warning?.code)).filter((code) => typeof code === 'string')
    : []
  const blocked = warnings.some((code) => BLOCKING_WARNINGS.has(code))
  const changed = warnings.some((code) => CHANGED_WARNINGS.has(code))
  const confidence = item?.confidence === 'high' || item?.confidence === 'medium' ? item.confidence : 'low'
  const target = normalizeTarget(item?.target)
  const sourceGroupId = typeof item?.sourceGroupId === 'string' && item.sourceGroupId !== '' ? item.sourceGroupId : null
  const unchanged = sourceGroupId !== null && target?.kind === 'existing' && target.id === sourceGroupId
  const selected = unchanged || blocked || changed ? false : item?.selected === true && target !== null
  return {
    sessionId: String(item?.sessionId ?? ''),
    title: typeof item?.title === 'string' ? item.title : '',
    updatedAt: Number.isFinite(item?.updatedAt) ? item.updatedAt : 0,
    current: item?.current === true,
    running: item?.running === true,
    confidence,
    selected,
    pending: unchanged ? false : (selected ? false : item?.pending === true || confidence === 'low' || blocked || changed),
    skipped: false,
    allowed: false,
    wasSelected: false,
    blocked,
    changed,
    selectable: !unchanged && !blocked && !changed && target !== null,
    target,
    sourceGroupId,
    reason: typeof item?.reason === 'string' ? item.reason : '',
    warnings,
  }
}

/** Normalize raw plan new-group shells into canonical editable group records. */
export const normalizePlanGroups = (rawGroups) =>
  (Array.isArray(rawGroups) ? rawGroups : []).map((group, index) => ({
    ref: typeof group?.ref === 'string' && group.ref !== '' ? group.ref : `n${index + 1}`,
    name: normalizeGroupName(group?.name) || `n${index + 1}`,
    parentId: typeof group?.parentId === 'string' && group.parentId !== '' ? group.parentId : null,
  }))

/** Format the preview `logicUsed` display label using an injected translator. */
export const formatLogicUsed = ({ planLogic = null, logic = { preset: '', text: '' }, translate = (key) => key } = {}) => {
  const parts = []
  const presetKey = LOGIC_PRESET_KEYS[planLogic?.preset ?? logic?.preset]
  if (presetKey) parts.push(translate(presetKey))
  if (planLogic) {
    if (planLogic.custom) parts.push(translate('organize.logic.custom'))
    return parts.length === 0 ? translate('organize.logic.hint') : parts.join(' · ')
  }
  const text = typeof logic?.text === 'string' ? logic.text.trim() : ''
  if (text !== '') parts.push(text)
  return parts.length === 0 ? translate('organize.logic.hint') : parts.join(' · ')
}

const activePreviewItems = (items) =>
  items.filter((item) => item.skipped !== true && !isUnchangedItem(item))

/** Items that do not belong to any active (selected-carrying) new or existing group section. */
export const pendingDisplayItems = (items, groups) => {
  const notSkipped = activePreviewItems(items)
  const visible = new Set()
  for (const group of groups) {
    const list = notSkipped.filter((item) => item.target?.kind === 'new' && item.target.ref === group.ref)
    if (list.some((item) => item.selected)) for (const item of list) visible.add(item.sessionId)
  }
  for (const item of notSkipped) {
    if (item.target?.kind !== 'existing') continue
    const targetId = item.target.id
    const sameTarget = notSkipped.filter(
      (candidate) => candidate.target?.kind === 'existing' && candidate.target.id === targetId,
    )
    if (sameTarget.some((candidate) => candidate.selected)) visible.add(item.sessionId)
  }
  return notSkipped.filter((item) => !visible.has(item.sessionId))
}

/** Collect baseline, per-item, and plan-level warning descriptors for the preview. */
export const previewWarnings = ({ items = [], planWarnings = [], baselineStale = false } = {}) => {
  const list = []
  if (baselineStale) {
    list.push({ key: 'organize.warning.revision', sessionId: null, params: null })
  }
  for (const item of items) {
    if (item.skipped === true) continue
    for (const code of item.warnings) {
      const key = ITEM_WARNING_KEYS[code]
      if (key) list.push({ key, sessionId: item.sessionId, params: null })
    }
  }
  for (const warning of planWarnings ?? []) {
    const key = ITEM_WARNING_KEYS[warning?.code]
    if (key) list.push({ key, sessionId: warning?.sessionId ?? null, params: null })
  }
  return list
}

/** Derive the immutable preview view-model consumed by the preview panel. */
export const buildPreview = ({
  items = [],
  groups = [],
  doc = null,
  plan = null,
  baselineStale = false,
  logicUsed = '',
} = {}) => {
  const notSkipped = activePreviewItems(items)
  const unchangedItems = items.filter((item) => item.skipped !== true && isUnchangedItem(item))
  const groupSections = []
  for (const group of groups) {
    const list = notSkipped.filter((item) => item.target?.kind === 'new' && item.target.ref === group.ref)
    if (!list.some((item) => item.selected)) continue
    groupSections.push({
      ref: group.ref,
      name: group.name,
      parentId: group.parentId,
      items: list.map(copyItem),
      selectedCount: list.filter((item) => item.selected).length,
      singleSession: list.length === 1,
    })
  }
  const existingMap = new Map()
  for (const item of notSkipped) {
    if (item.target?.kind !== 'existing') continue
    const list = existingMap.get(item.target.id) ?? []
    list.push(item)
    existingMap.set(item.target.id, list)
  }
  const existingSections = []
  for (const [id, list] of existingMap) {
    if (!list.some((item) => item.selected)) continue
    existingSections.push({
      id,
      name: lookupGroup(doc, id)?.name ?? id,
      items: list.map(copyItem),
      selectedCount: list.filter((item) => item.selected).length,
    })
  }
  const pendingList = pendingDisplayItems(items, groups).map(copyItem)
  const unchangedList = unchangedItems.map(copyItem)
  const skippedList = items.filter((item) => item.skipped).map(copyItem)
  const appliedList = items.filter(isAppliedItem)
  const fromGrouped = appliedList.filter((item) => typeof item.sourceGroupId === 'string' && item.sourceGroupId !== '').length
  return {
    groups: groupSections,
    existing: existingSections,
    pending: pendingList,
    unchanged: unchangedList,
    skipped: skippedList,
    summary: {
      newGroups: groupSections.length,
      moveCount: appliedList.length,
      fromUngrouped: appliedList.length - fromGrouped,
      fromGrouped,
      unchangedCount: unchangedList.length,
      pendingCount: pendingList.length,
      skippedCount: skippedList.length,
    },
    warnings: previewWarnings({ items, planWarnings: plan?.warnings, baselineStale }),
    empty: plan !== null && (plan.planId === null || items.length === 0),
    logicUsed,
    limitHint: groups.length > MAX_NEW_GROUPS,
  }
}

// --- immutable preview edit transforms --------------------------------------

const replaceAt = (list, index, value) => list.map((entry, current) => (current === index ? value : entry))

const groupKeyItems = (items, groups, key) => {
  if (typeof key !== 'string') return []
  if (key === 'pending') return pendingDisplayItems(items, groups)
  if (key.startsWith('new:')) {
    const ref = key.slice(4)
    return items.filter((item) => item.skipped !== true && item.target?.kind === 'new' && item.target.ref === ref)
  }
  if (key.startsWith('existing:')) {
    const id = key.slice(9)
    return items.filter((item) => item.skipped !== true && !isUnchangedItem(item) && item.target?.kind === 'existing' && item.target.id === id)
  }
  return []
}

/** Toggle a single selectable preview item without mutating `items`. */
export const toggleItem = (items, sessionId) => {
  const index = items.findIndex((item) => item.sessionId === sessionId)
  if (index === -1) return { changed: false, items }
  const item = items[index]
  if (item.skipped === true || !itemSelectable(item)) return { changed: false, items }
  const selected = item.selected !== true
  const next = {
    ...copyItem(item),
    selected,
    pending: selected ? false : item.confidence === 'low',
  }
  return { changed: true, items: replaceAt(items, index, next) }
}

/** Toggle all selectable items in a preview section (`pending`, `new:<ref>`, `existing:<id>`). */
export const toggleGroup = (items, groups, key) => {
  const list = groupKeyItems(items, groups, key).filter(itemSelectable)
  if (list.length === 0) return { changed: false, items }
  const selectAll = list.some((item) => item.selected !== true)
  const targetIds = new Set(list.map((item) => item.sessionId))
  const nextItems = items.map((item) => {
    if (!targetIds.has(item.sessionId)) return item
    return {
      ...copyItem(item),
      selected: selectAll,
      pending: selectAll ? false : item.confidence === 'low',
    }
  })
  return { changed: true, items: nextItems }
}

/** Reassign a preview item to a new/existing group or clear its target (`null`). */
export const setTarget = (items, groups, doc, sessionId, target) => {
  const index = items.findIndex((item) => item.sessionId === sessionId)
  if (index === -1) return { changed: false, items, groups }
  const item = items[index]
  if (target === null || target === undefined) {
    const next = {
      ...copyItem(item),
      target: null,
      selected: false,
      pending: true,
      selectable: false,
    }
    return { changed: true, items: replaceAt(items, index, next), groups }
  }
  const normalized = normalizeTarget(target)
  if (normalized === null) return { changed: false, items, groups }
  let nextGroups = groups
  if (normalized.kind === 'existing') {
    if (!isUsableExistingTarget(doc, normalized.id)) return { changed: false, items, groups }
  } else if (!groups.some((group) => group.ref === normalized.ref)) {
    const name = normalizeGroupName(target.name)
    if (name === '') return { changed: false, items, groups }
    nextGroups = [...groups, { ref: normalized.ref, name, parentId: normalizeParent(doc, target.parentId), sessionIds: [] }]
  }
  const wasUnchanged = isUnchangedItem(item)
  const next = { ...copyItem(item), target: { ...normalized } }
  next.selectable = itemSelectable(next)
  if (isUnchangedItem(next)) {
    next.selected = false
    next.pending = false
  } else {
    if (wasUnchanged && next.skipped !== true) next.selected = itemSelectable(next)
    next.pending = next.selected ? false : (next.confidence === 'low' || (wasUnchanged && !next.selectable))
  }
  return { changed: true, items: replaceAt(items, index, next), groups: nextGroups }
}

/** Rename a proposed new group without mutating `groups`. */
export const renameGroup = (groups, ref, name) => {
  const index = groups.findIndex((candidate) => candidate.ref === ref)
  if (index === -1) return { changed: false, groups }
  const next = normalizeGroupName(name)
  if (next === '') return { changed: false, groups }
  return { changed: true, groups: replaceAt(groups, index, { ...groups[index], name: next }) }
}

/** Update a proposed new group's existing parent group without mutating `groups`. */
export const setParent = (groups, doc, ref, parentId) => {
  const index = groups.findIndex((candidate) => candidate.ref === ref)
  if (index === -1) return { changed: false, groups }
  return { changed: true, groups: replaceAt(groups, index, { ...groups[index], parentId: normalizeParent(doc, parentId) }) }
}

/** Merge a proposed new group into another proposed or existing target group. */
export const mergeGroup = (items, groups, doc, ref, target) => {
  if (!groups.some((candidate) => candidate.ref === ref)) return { changed: false, items, groups }
  const normalized = normalizeTarget(target)
  if (normalized === null) return { changed: false, items, groups }
  if (normalized.kind === 'new' && normalized.ref === ref) return { changed: false, items, groups }
  if (normalized.kind === 'new' && !groups.some((candidate) => candidate.ref === normalized.ref)) {
    return { changed: false, items, groups }
  }
  if (normalized.kind === 'existing' && !isUsableExistingTarget(doc, normalized.id)) {
    return { changed: false, items, groups }
  }
  const nextItems = items.map((item) => {
    if (item.target?.kind !== 'new' || item.target.ref !== ref) return item
    const next = { ...copyItem(item), target: { ...normalized } }
    next.selectable = itemSelectable(next)
    if (isUnchangedItem(next)) {
      next.selected = false
      next.pending = false
    }
    return next
  })
  const nextGroups = groups.filter((candidate) => candidate.ref !== ref)
  return { changed: true, items: nextItems, groups: nextGroups }
}

/** Toggle an item between skipped and restored without mutating `items`. */
export const skipItem = (items, sessionId) => {
  const index = items.findIndex((item) => item.sessionId === sessionId)
  if (index === -1) return { changed: false, items }
  const item = items[index]
  const next = copyItem(item)
  if (next.skipped === true) {
    next.skipped = false
    if (isUnchangedItem(next)) {
      next.selected = false
      next.pending = false
    } else {
      next.selected = next.wasSelected === true && itemSelectable(next)
      next.pending = next.selected ? false : next.confidence === 'low'
    }
    next.wasSelected = false
  } else {
    next.wasSelected = next.selected
    next.skipped = true
    next.selected = false
    next.pending = false
  }
  return { changed: true, items: replaceAt(items, index, next) }
}

/** Release a changed item for selection without mutating `items`. */
export const allowChanged = (items, sessionId) => {
  const index = items.findIndex((item) => item.sessionId === sessionId)
  if (index === -1) return { changed: false, items }
  const item = items[index]
  if (!item.changed || item.blocked || item.skipped) return { changed: false, items }
  const next = { ...copyItem(item), allowed: true }
  next.selectable = itemSelectable(next)
  next.selected = itemSelectable(next)
  next.pending = false
  return { changed: true, items: replaceAt(items, index, next) }
}
