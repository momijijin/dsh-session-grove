import { randomUUID } from 'node:crypto'
import { MAX_DEPTH, MAX_GROUP_NAME } from '../shared/constants.js'
import { effectiveArchived } from '../shared/archive.js'
import { groupDepth, hasControlChars, normalizeName } from '../shared/model.js'
import { hashOrganizeValue, organizeDocDigest, organizeFailure } from './organize-profile.js'

const titleLimit = 512
export const organizeDraftLimit = 2 * 1024 * 1024
export const backgroundProtocol = 'background-v2'
export const initialEdits = Object.freeze({ groups: null, items: Object.freeze([]) })
export const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
export const fields = (value, required, optional = []) =>
  isObject(value) && required.every((key) => Object.hasOwn(value, key)) &&
  Object.keys(value).every((key) => required.includes(key) || optional.includes(key))
export const count = (value) => Number.isSafeInteger(value) && value >= 0
export const token = (value) => typeof value === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(value)
export const shortId = (value) => typeof value === 'string' && value.length > 0 && value.length <= 128 && !hasControlChars(value)
export const digest = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
export const instant = (value) => Number.isFinite(value) && value >= 0
const boolean = (value) => typeof value === 'boolean'
const confidence = (value) => ['low', 'medium', 'high'].includes(value)
const title = (value) => value === null || (typeof value === 'string' && value.length <= titleLimit && !hasControlChars(value))
const safeTitle = (value) => typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').slice(0, titleLimit) : null
const unique = (items, key) => new Set(items.map((item) => item[key])).size === items.length
const estimates = ['calls', 'inputTokens', 'outputTokens', 'totalTokens', 'timeMs']
const usage = ['calls', 'inputTokens', 'outputTokens', 'totalTokens', 'completeness']
const warningCodes = new Set([
  'merged-chunk', 'parent-repaired', 'archived-skip', 'merged-duplicate', 'unknown-parent', 'empty-group-dropped',
  'unknown-session', 'duplicate-assignment', 'invalid-target', 'missing-assignment',
])
const presets = new Set(['', 'project-stage', 'work-item', 'topic', 'time', 'existing-only'])

export const validTarget = (target) => target === null ||
  (fields(target, ['kind', 'ref']) && target.kind === 'new' && shortId(target.ref)) ||
  (fields(target, ['kind', 'id']) && target.kind === 'existing' && shortId(target.id))
const validGroup = (value) => fields(value, ['ref', 'name', 'parentId']) && shortId(value.ref) &&
  typeof value.name === 'string' && value.name.length <= MAX_GROUP_NAME && value.name.trim() !== '' &&
  !hasControlChars(value.name) && (value.parentId === null || shortId(value.parentId))
const validGroups = (value) => Array.isArray(value) && value.every(validGroup) && unique(value, 'ref')
const editBools = ['selected', 'skipped', 'wasSelected', 'allowed']
const validEdit = (value) => fields(value, ['sessionId', 'target', ...editBools]) && shortId(value.sessionId) &&
  editBools.every((key) => boolean(value[key])) && validTarget(value.target) &&
  (!value.selected || (!value.skipped && value.target !== null)) && (!value.wasSelected || value.skipped)
export const validEdits = (value) => fields(value, ['groups', 'items']) &&
  (value.groups === null || validGroups(value.groups)) &&
  Array.isArray(value.items) && value.items.every(validEdit) && unique(value.items, 'sessionId')

const warning = (value) => fields(value, ['code'], ['sessionId', 'ref']) && warningCodes.has(value.code) &&
  (value.sessionId === undefined || shortId(value.sessionId)) && (value.ref === undefined || shortId(value.ref))
const itemKeys = ['sessionId', 'title', 'updatedAt', 'current', 'running', 'confidence', 'selected', 'pending', 'target', 'warnings']
const optionalGroupId = (value) => value === undefined || value === null || shortId(value)
const validItem = (item) => fields(item, itemKeys, ['sourceGroupId']) && shortId(item.sessionId) && title(item.title) &&
  (item.updatedAt === null || instant(item.updatedAt)) && ['current', 'running', 'selected', 'pending'].every((key) => boolean(item[key])) &&
  confidence(item.confidence) && validTarget(item.target) && (!item.selected || item.target !== null) &&
  optionalGroupId(item.sourceGroupId) &&
  Array.isArray(item.warnings) && item.warnings.length === 0
const targetRefsKnown = (items, groups) => {
  const refs = new Set(groups.map((group) => group.ref))
  return items.every(({ target }) => target?.kind !== 'new' || refs.has(target.ref))
}
const validUsage = (value) => value === null || (fields(value, usage) &&
  ['reported', 'partial', 'unreported'].includes(value.completeness) && count(value.calls) &&
  usage.slice(1, -1).every((key) => value[key] === null || count(value[key])))
export const validPreview = (value, record) => {
  if (!fields(value, ['ok', 'planId', 'snapshot', 'items', 'groups', 'estimate', 'usage', 'warnings']) ||
      value.ok !== true || value.planId !== record.planId ||
      !fields(value.snapshot, ['profileId', 'docRevision', 'capturedAt', 'mode', 'logic']) ||
      value.snapshot.profileId !== record.profileId || value.snapshot.docRevision !== record.docRevision ||
      !instant(value.snapshot.capturedAt) || value.snapshot.mode !== record.mode ||
      !fields(value.snapshot.logic, ['preset', 'custom']) || !presets.has(value.snapshot.logic.preset) ||
      !boolean(value.snapshot.logic.custom) ||
      !Array.isArray(value.items) || !value.items.every(validItem) || !unique(value.items, 'sessionId') ||
      !validGroups(value.groups) || !targetRefsKnown(value.items, value.groups) ||
      !fields(value.estimate, estimates) || !estimates.every((key) => instant(value.estimate[key])) ||
      !validUsage(value.usage) || !Array.isArray(value.warnings) || !value.warnings.every(warning)) return false
  const ids = new Set(record.sessions.map(({ id }) => id))
  const refs = new Set(value.groups.map(({ ref }) => ref))
  return value.items.length === ids.size && value.items.every(({ sessionId }) => ids.has(sessionId)) &&
    value.warnings.every(({ sessionId, ref }) => (sessionId === undefined || ids.has(sessionId)) &&
      (ref === undefined || refs.has(ref)))
}

export const validRecord = (value, marker) => {
  if (!fields(value, ['planId', 'profileId', 'docRevision', 'baselineDigest', 'explicitModel', 'sameParentOnly',
    'mode', 'deduplicate', 'groupIdNonce', 'sessions'], ['includeGrouped'])) return false
  return token(value.planId) && marker.profileId === value.profileId && count(value.docRevision) &&
    digest(value.baselineDigest) && ['explicitModel', 'sameParentOnly', 'deduplicate'].every((key) => boolean(value[key])) &&
    (value.includeGrouped === undefined || boolean(value.includeGrouped)) &&
    ['quick', 'deep'].includes(value.mode) && token(value.groupIdNonce) && Array.isArray(value.sessions) &&
    value.sessions.every((item) => fields(item, ['id', 'title', 'fingerprint'], ['sourceGroupId']) && shortId(item.id) &&
      digest(item.title) && digest(item.fingerprint) && optionalGroupId(item.sourceGroupId)) && unique(value.sessions, 'id')
}

export const comparisonHashes = ({ title: originalTitle, fingerprint }) => ({
  title: hashOrganizeValue(typeof originalTitle === 'string' ? originalTitle : ''),
  fingerprint: hashOrganizeValue(typeof fingerprint === 'string' ? fingerprint : ''),
})

// Each candidate can create or edit a group; the bound includes JSON escaping,
// escaped IDs and full item edits. Count before any paid dispatch.
export const assertPreviewCapacity = ({ candidates, doc }) => {
  const tooLarge = candidates.length * 1_500 + 1024 > organizeDraftLimit ||
    !unique(candidates, 'id') || candidates.some(({ id }) => !shortId(id)) ||
    doc.groups.some(({ id }) => !shortId(id))
  if (tooLarge) throw organizeFailure(409, 'organize-too-large', { reason: 'too-large' })
}

export const buildDurablePreview = (result, snapshot, body, sameParentOnly) => {
  const existing = new Set(snapshot.doc.groups.map(({ id }) => id))
  const refs = new Map(result.groups.map(({ ref }, index) => [ref, `proposal-${index + 1}`]))
  const groups = result.groups.map(({ ref, name, parentId }) => ({ ref: refs.get(ref), name, parentId }))
  const safeTarget = (target) => {
    if (target?.kind === 'new' && refs.has(target.ref)) return { kind: 'new', ref: refs.get(target.ref) }
    if (target?.kind === 'existing' && existing.has(target.id)) return { kind: 'existing', id: target.id }
    return null
  }
  const sourceGroupById = new Map(snapshot.candidates.map((candidate) => [
    candidate.id,
    typeof candidate.groupId === 'string' && candidate.groupId !== '' ? candidate.groupId : null,
  ]))
  const items = result.items.map(({ sessionId, title, updatedAt, current, running, confidence, selected, pending, target, sourceGroupId: itemSourceGroupId }) => {
    const safe = safeTarget(target)
    const sourceGroupId = sourceGroupById.has(sessionId)
      ? sourceGroupById.get(sessionId)
      : (typeof itemSourceGroupId === 'string' && itemSourceGroupId !== '' ? itemSourceGroupId : null)
    const unchanged = sourceGroupId !== null && safe?.kind === 'existing' && safe.id === sourceGroupId
    return {
      sessionId, title: safeTitle(title), updatedAt, current, running, confidence,
      selected: !unchanged && safe !== null && selected,
      pending: !unchanged && (safe === null || pending),
      target: safe,
      ...(sourceGroupId === null ? {} : { sourceGroupId }),
      warnings: [],
    }
  })
  const ids = new Set(items.map(({ sessionId }) => sessionId))
  const warningRows = new Map()
  for (const { code, ref, sessionId } of result.warnings) {
    if (!warningCodes.has(code)) continue
    const row = { code, ...(refs.has(ref) ? { ref: refs.get(ref) } : {}), ...(ids.has(sessionId) ? { sessionId } : {}) }
    warningRows.set(JSON.stringify(row), row)
  }
  const record = {
    planId: result.planId, profileId: body.profileId, docRevision: result.snapshot.docRevision,
    baselineDigest: organizeDocDigest(snapshot.doc), explicitModel: body.modelSelection !== undefined,
    sameParentOnly, mode: body.mode, deduplicate: body.selectedIds !== undefined,
    ...(body.includeGrouped === true ? { includeGrouped: true } : {}),
    groupIdNonce: randomUUID(),
    sessions: snapshot.candidates.map((candidate) => ({
      id: candidate.id,
      ...comparisonHashes(candidate),
      ...(typeof candidate.groupId === 'string' && candidate.groupId !== '' ? { sourceGroupId: candidate.groupId } : {}),
    })),
  }
  return { ...result, snapshot: { ...result.snapshot, mode: body.mode,
    logic: { preset: body.logic.preset, custom: body.logic.text?.trim().length > 0 } },
  groups, items, warnings: [...warningRows.values()], record }
}

export const draftItems = (preview, edits) => {
  const changes = new Map(edits.items.map((item) => [item.sessionId, item]))
  return preview.items.map((item) => ({ ...item, ...changes.get(item.sessionId) }))
}

export const validStoredEdits = (preview, edits) => {
  if (!validEdits(edits)) return false
  const candidates = new Set(preview.items.map(({ sessionId }) => sessionId))
  return edits.items.every(({ sessionId }) => candidates.has(sessionId)) &&
    targetRefsKnown(draftItems(preview, edits), edits.groups ?? preview.groups)
}

export const assertDraft = (preview, edits, doc) => {
  const invalid = () => organizeFailure(422, 'organize-invalid', { reason: 'edits' })
  if (!validStoredEdits(preview, edits)) throw invalid()
  const groups = edits.groups ?? preview.groups
  const validExisting = new Set(doc.groups.filter(({ id }) => !effectiveArchived(doc, id)).map(({ id }) => id))
  for (const group of groups) {
    if (group.parentId !== null && (!validExisting.has(group.parentId) || groupDepth(doc, group.parentId) >= MAX_DEPTH)) throw invalid()
    try { normalizeName(group.name) } catch { throw invalid() }
  }
  const items = draftItems(preview, edits)
  if (items.some(({ target }) => target?.kind === 'existing' && !validExisting.has(target.id))) {
    throw invalid()
  }
  return edits
}

const receiptKeys = ['profileId', 'runId', 'planId', 'attemptId', 'draftRevision', 'baseRevision', 'afterRevision',
  'baselineDigest', 'applied', 'skipped']
const skipReasons = new Set(['removed', 'groupedElsewhere', 'archived', 'titleChanged', 'contentChanged', 'invalid-target', 'archived-target'])
const validApplied = (item) => fields(item, ['sessionId', 'groupId', 'title']) && shortId(item.sessionId) && shortId(item.groupId) && title(item.title)
const validSkipped = (item) => fields(item, ['sessionId', 'reason', 'title']) && shortId(item.sessionId) && skipReasons.has(item.reason) && title(item.title)
export const validReceipt = (value) => fields(value, receiptKeys) && shortId(value.profileId) &&
  ['runId', 'planId', 'attemptId'].every((key) => token(value[key])) &&
  ['draftRevision', 'baseRevision', 'afterRevision'].every((key) => count(value[key])) &&
  value.afterRevision === value.baseRevision + 1 && digest(value.baselineDigest) &&
  Array.isArray(value.applied) && value.applied.every(validApplied) &&
  Array.isArray(value.skipped) && value.skipped.every(validSkipped) &&
  unique([...value.applied, ...value.skipped], 'sessionId')
