import assert from 'node:assert/strict'
import test from 'node:test'
import { MAX_NEW_GROUPS } from '../../src/core/organize-limits.js'
import {
  allowChanged,
  buildPreview,
  formatLogicUsed,
  isAppliedItem,
  isUnchangedItem,
  mergeGroup,
  normalizeGroupName,
  normalizePlanGroups,
  pendingDisplayItems,
  previewWarnings,
  renameGroup,
  setParent,
  setTarget,
  skipItem,
  toEditableItem,
  toggleGroup,
  toggleItem,
} from '../../src/core/organize-preview-model.js'
import { MAX_GROUP_NAME } from '../../src/shared/constants.js'

const sampleDoc = () => ({
  version: 1,
  revision: 3,
  groups: [
    { id: 'g-work', name: 'Work', parentId: null, archived: false, sessionIds: ['s-stay'] },
    { id: 'g-fe', name: 'Frontend', parentId: 'g-work', archived: false, sessionIds: ['s-move'] },
    { id: 'g-arch', name: 'Archived', parentId: null, archived: true, sessionIds: [] },
    { id: 'g-arch-child', name: 'Archived Child', parentId: 'g-arch', archived: false, sessionIds: [] },
  ],
})

const sampleItems = () => [
  toEditableItem({
    sessionId: 's-1',
    title: 'Alpha',
    confidence: 'high',
    selected: true,
    target: { kind: 'new', ref: 'n1' },
    reason: 'matches project',
  }),
  toEditableItem({
    sessionId: 's-2',
    title: 'Beta',
    confidence: 'low',
    selected: false,
    target: { kind: 'new', ref: 'n1' },
  }),
  toEditableItem({
    sessionId: 's-move',
    title: 'Move from Frontend',
    confidence: 'medium',
    selected: true,
    sourceGroupId: 'g-fe',
    target: { kind: 'existing', id: 'g-work' },
  }),
  toEditableItem({
    sessionId: 's-stay',
    title: 'Keep in Work',
    confidence: 'high',
    selected: true,
    sourceGroupId: 'g-work',
    target: { kind: 'existing', id: 'g-work' },
  }),
  toEditableItem({
    sessionId: 's-changed',
    title: 'Edited externally',
    confidence: 'high',
    selected: true,
    target: { kind: 'new', ref: 'n2' },
    warnings: [{ code: 'titleChanged' }],
  }),
  toEditableItem({
    sessionId: 's-blocked',
    title: 'Deleted externally',
    confidence: 'high',
    selected: true,
    target: { kind: 'new', ref: 'n2' },
    warnings: ['removed'],
  }),
]

const sampleGroups = () => normalizePlanGroups([
  { ref: 'n1', name: '  New   Alpha  ', parentId: 'g-work' },
  { ref: 'n2', name: 'Idle Bucket', parentId: null },
])

test('toEditableItem normalizes confidence, warnings, target, and sourceGroupId unchanged guards', () => {
  const unchanged = toEditableItem({
    sessionId: 's-keep',
    title: 'Stay',
    confidence: 'high',
    selected: true,
    sourceGroupId: 'g-work',
    target: { kind: 'existing', id: 'g-work' },
  })
  assert.equal(isUnchangedItem(unchanged), true)
  assert.equal(unchanged.selected, false)
  assert.equal(unchanged.pending, false)
  assert.equal(unchanged.selectable, false)
  assert.equal(isAppliedItem(unchanged), false)

  const blocked = toEditableItem({
    sessionId: 's-rem',
    confidence: 'high',
    selected: true,
    target: { kind: 'new', ref: 'n1' },
    warnings: ['archived'],
  })
  assert.equal(blocked.blocked, true)
  assert.equal(blocked.selected, false)
  assert.equal(blocked.selectable, false)
  assert.equal(blocked.pending, true)

  const changed = toEditableItem({
    sessionId: 's-chg',
    confidence: 'medium',
    selected: true,
    target: { kind: 'existing', id: 'g-work' },
    warnings: [{ code: 'contentChanged' }],
  })
  assert.equal(changed.changed, true)
  assert.equal(changed.blocked, false)
  assert.equal(changed.selected, false)
  assert.equal(changed.selectable, false)
  assert.equal(changed.pending, true)

  const noTarget = toEditableItem({
    sessionId: 's-none',
    confidence: 'unknown',
    selected: true,
    target: { kind: 'invalid', id: 'x' },
  })
  assert.equal(noTarget.confidence, 'low')
  assert.equal(noTarget.target, null)
  assert.equal(noTarget.selected, false)
  assert.equal(noTarget.selectable, false)
  assert.equal(noTarget.pending, true)
})

test('isUnchangedItem and isAppliedItem enforce exact target, skip, and sourceGroupId boundaries', () => {
  assert.equal(isUnchangedItem(null), false)
  assert.equal(isUnchangedItem({ sourceGroupId: '', target: { kind: 'existing', id: '' } }), false)
  assert.equal(isUnchangedItem({ sourceGroupId: 'g-1', target: { kind: 'new', ref: 'g-1' } }), false)
  assert.equal(isUnchangedItem({ sourceGroupId: 'g-1', target: { kind: 'existing', id: 'g-2' } }), false)
  assert.equal(isUnchangedItem({ sourceGroupId: 'g-1', target: { kind: 'existing', id: 'g-1' } }), true)

  assert.equal(isAppliedItem({ selected: true, skipped: false, target: { kind: 'new', ref: 'n1' }, sourceGroupId: null }), true)
  assert.equal(isAppliedItem({ selected: false, skipped: false, target: { kind: 'new', ref: 'n1' } }), false)
  assert.equal(isAppliedItem({ selected: true, skipped: true, target: { kind: 'new', ref: 'n1' } }), false)
  assert.equal(isAppliedItem({ selected: true, skipped: false, target: null }), false)
  assert.equal(isAppliedItem({ selected: true, skipped: false, target: { kind: 'existing', id: 'g-1' }, sourceGroupId: 'g-1' }), false)
})

test('buildPreview, pendingDisplayItems, and previewWarnings project sections, summaries, and warnings without closures', () => {
  const items = [
    ...sampleItems(),
    toEditableItem({
      sessionId: 's-unassigned',
      title: 'No Target',
      confidence: 'low',
      selected: false,
      target: null,
    }),
    toEditableItem({
      sessionId: 's-archived-target',
      title: 'Archived Target',
      confidence: 'medium',
      selected: false,
      target: { kind: 'existing', id: 'g-arch' },
    }),
  ]
  const groups = sampleGroups()
  const doc = sampleDoc()

  // n1 and n2 both remain as group cards (n2 with selectedCount: 0); pending only collects target === null or unavailable/archived targets.
  const pending = pendingDisplayItems(items, groups, doc)
  assert.deepEqual(pending.map((item) => item.sessionId), ['s-unassigned', 's-archived-target'])

  const preview = buildPreview({
    items,
    groups,
    doc,
    plan: { planId: 'plan-1', warnings: [{ code: 'archived', sessionId: 's-plan' }, { code: 'unknown-code' }] },
    baselineStale: true,
    logicUsed: 'Topic · Custom',
  })

  assert.equal(preview.groups.length, 2)
  assert.equal(preview.groups[0].ref, 'n1')
  assert.equal(preview.groups[0].name, 'New Alpha')
  assert.equal(preview.groups[0].selectedCount, 1)
  assert.equal(preview.groups[0].singleSession, false)
  assert.deepEqual(preview.groups[0].items.map((item) => item.sessionId), ['s-1', 's-2'])
  assert.equal(preview.groups[1].ref, 'n2')
  assert.equal(preview.groups[1].name, 'Idle Bucket')
  assert.equal(preview.groups[1].selectedCount, 0)
  assert.deepEqual(preview.groups[1].items.map((item) => item.sessionId), ['s-changed', 's-blocked'])

  assert.equal(preview.existing.length, 1)
  assert.equal(preview.existing[0].id, 'g-work')
  assert.equal(preview.existing[0].name, 'Work')
  assert.deepEqual(preview.existing[0].items.map((item) => item.sessionId), ['s-move'])

  assert.deepEqual(preview.unchanged.map((item) => item.sessionId), ['s-stay'])
  assert.deepEqual(preview.pending.map((item) => item.sessionId), ['s-unassigned', 's-archived-target'])
  assert.deepEqual(preview.skipped, [])
  assert.deepEqual(preview.summary, {
    newGroups: 1,
    moveCount: 2,
    fromUngrouped: 1,
    fromGrouped: 1,
    unchangedCount: 1,
    pendingCount: 2,
    skippedCount: 0,
  })
  assert.equal(preview.empty, false)
  assert.equal(preview.logicUsed, 'Topic · Custom')
  assert.equal(preview.limitHint, false)

  // Warnings: baseline revision + non-skipped item warnings + plan warnings
  assert.deepEqual(preview.warnings, [
    { key: 'organize.warning.revision', sessionId: null, params: null },
    { key: 'organize.warning.titleChanged', sessionId: 's-changed', params: null },
    { key: 'organize.warning.removed', sessionId: 's-blocked', params: null },
    { key: 'organize.warning.removed', sessionId: 's-plan', params: null },
  ])

  // limitHint flips when group count exceeds MAX_NEW_GROUPS, and empty flips when planId is null or items empty.
  const manyGroups = Array.from({ length: MAX_NEW_GROUPS + 1 }, (_, i) => ({ ref: `n${i + 1}`, name: `G${i + 1}`, parentId: null }))
  const overLimitPreview = buildPreview({ items: [], groups: manyGroups, doc, plan: { planId: 'plan-empty', warnings: [] } })
  assert.equal(overLimitPreview.limitHint, true)
  assert.equal(overLimitPreview.empty, true)

  // Skipped items suppress per-item warnings.
  const skippedChanged = skipItem(items, 's-changed').items
  const warningsAfterSkip = previewWarnings({ items: skippedChanged, planWarnings: [], baselineStale: false })
  assert.deepEqual(warningsAfterSkip, [{ key: 'organize.warning.removed', sessionId: 's-blocked', params: null }])
})

test('normalizeGroupName, normalizePlanGroups, and formatLogicUsed format deterministically', () => {
  assert.equal(normalizeGroupName('  Foo\t\n  Bar  '), 'Foo Bar')
  assert.equal(normalizeGroupName('a'.repeat(MAX_GROUP_NAME + 10)).length, MAX_GROUP_NAME)
  assert.equal(normalizeGroupName(null), '')

  assert.deepEqual(normalizePlanGroups([{ ref: '', name: '   ', parentId: '' }, { ref: 'n9', name: 'Design', parentId: 'g-1' }]), [
    { ref: 'n1', name: 'n1', parentId: null },
    { ref: 'n9', name: 'Design', parentId: 'g-1' },
  ])

  const tr = (key) => `[${key}]`
  assert.equal(
    formatLogicUsed({ planLogic: { preset: 'topic', custom: true }, translate: tr }),
    '[organize.logic.preset.topic] · [organize.logic.custom]',
  )
  assert.equal(
    formatLogicUsed({ planLogic: { preset: '', custom: false }, translate: tr }),
    '[organize.logic.hint]',
  )
  assert.equal(
    formatLogicUsed({ logic: { preset: 'time', text: '  sprint 4  ' }, translate: tr }),
    '[organize.logic.preset.time] · sprint 4',
  )
  assert.equal(formatLogicUsed({ logic: { preset: '', text: '   ' }, translate: tr }), '[organize.logic.hint]')
})

test('toggleItem, toggleGroup, skipItem, and allowChanged are immutable and honor selectability locks', () => {
  const initialItems = sampleItems()
  const initialGroups = sampleGroups()
  const snapshotBefore = structuredClone(initialItems)

  // Toggle selectable item off -> becomes not selected (high confidence stays non-pending).
  const t1 = toggleItem(initialItems, 's-1')
  assert.equal(t1.changed, true)
  assert.deepEqual(initialItems, snapshotBefore, 'toggleItem must not mutate input')
  assert.equal(t1.items.find((i) => i.sessionId === 's-1').selected, false)

  // Unchanged / blocked / changed-unallowed / unknown items refuse toggle.
  assert.equal(toggleItem(initialItems, 's-stay').changed, false)
  assert.equal(toggleItem(initialItems, 's-blocked').changed, false)
  assert.equal(toggleItem(initialItems, 's-changed').changed, false)
  assert.equal(toggleItem(initialItems, 's-missing').changed, false)

  // toggleGroup on new:n1 selects both s-1 and s-2 (since s-2 is unselected), then deselects both on second toggle.
  const g1 = toggleGroup(initialItems, initialGroups, 'new:n1')
  assert.equal(g1.changed, true)
  assert.equal(g1.items.find((i) => i.sessionId === 's-1').selected, true)
  assert.equal(g1.items.find((i) => i.sessionId === 's-2').selected, true)
  assert.equal(g1.items.find((i) => i.sessionId === 's-2').pending, false)

  const g2 = toggleGroup(g1.items, initialGroups, 'new:n1')
  assert.equal(g2.items.find((i) => i.sessionId === 's-1').selected, false)
  assert.equal(g2.items.find((i) => i.sessionId === 's-2').selected, false)
  assert.equal(g2.items.find((i) => i.sessionId === 's-2').pending, true)

  // toggleGroup on existing:g-work only flips s-move, leaving unchanged s-stay alone.
  const gExisting = toggleGroup(initialItems, initialGroups, 'existing:g-work')
  assert.equal(gExisting.changed, true)
  assert.equal(gExisting.items.find((i) => i.sessionId === 's-move').selected, false)
  assert.equal(gExisting.items.find((i) => i.sessionId === 's-stay').selected, false)
  assert.equal(toggleGroup(initialItems, initialGroups, 'unknown:key').changed, false)

  // allowChanged unlocks s-changed and selects it; refuses blocked or non-changed items.
  const allowed = allowChanged(initialItems, 's-changed')
  assert.equal(allowed.changed, true)
  const unlocked = allowed.items.find((i) => i.sessionId === 's-changed')
  assert.equal(unlocked.allowed, true)
  assert.equal(unlocked.selectable, true)
  assert.equal(unlocked.selected, true)
  assert.equal(unlocked.pending, false)
  assert.equal(allowChanged(initialItems, 's-blocked').changed, false)
  assert.equal(allowChanged(initialItems, 's-1').changed, false)

  // skipItem saves wasSelected and restores on unskip; unchanged item remains unselected on unskip.
  const skipped = skipItem(initialItems, 's-1')
  assert.equal(skipped.changed, true)
  assert.equal(skipped.items.find((i) => i.sessionId === 's-1').skipped, true)
  assert.equal(skipped.items.find((i) => i.sessionId === 's-1').selected, false)
  assert.equal(toggleItem(skipped.items, 's-1').changed, false)

  const restored = skipItem(skipped.items, 's-1')
  assert.equal(restored.items.find((i) => i.sessionId === 's-1').skipped, false)
  assert.equal(restored.items.find((i) => i.sessionId === 's-1').selected, true)

  const staySkipped = skipItem(initialItems, 's-stay')
  const stayRestored = skipItem(staySkipped.items, 's-stay')
  assert.equal(stayRestored.items.find((i) => i.sessionId === 's-stay').selected, false)
  assert.equal(stayRestored.items.find((i) => i.sessionId === 's-stay').pending, false)
})

test('setTarget, renameGroup, setParent, and mergeGroup enforce archived/unchanged/immutability invariants', () => {
  const doc = sampleDoc()
  const items = sampleItems()
  const groups = sampleGroups()
  const origItems = structuredClone(items)
  const origGroups = structuredClone(groups)

  // Rejects archived existing target and inherited-archived existing target.
  assert.equal(setTarget(items, groups, doc, 's-1', { kind: 'existing', id: 'g-arch' }).changed, false)
  assert.equal(setTarget(items, groups, doc, 's-1', { kind: 'existing', id: 'g-arch-child' }).changed, false)
  assert.equal(setTarget(items, groups, doc, 's-1', { kind: 'existing', id: 'g-missing' }).changed, false)

  // Moving unchanged item s-stay away from sourceGroupId g-work to a newly created group auto-selects it and adds the group.
  const movedAway = setTarget(items, groups, doc, 's-stay', { kind: 'new', ref: 'n3', name: '  Fresh  ', parentId: 'g-arch' })
  assert.equal(movedAway.changed, true)
  assert.deepEqual(items, origItems, 'setTarget must not mutate input items')
  assert.deepEqual(groups, origGroups, 'setTarget must not mutate input groups')
  assert.equal(movedAway.groups.find((g) => g.ref === 'n3').name, 'Fresh')
  assert.equal(movedAway.groups.find((g) => g.ref === 'n3').parentId, null, 'archived parentId must normalize to null')
  const stayMoved = movedAway.items.find((i) => i.sessionId === 's-stay')
  assert.equal(stayMoved.selected, true)
  assert.equal(stayMoved.selectable, true)

  // Moving s-move back into its own sourceGroupId g-fe turns it into unchanged (selected=false, pending=false, selectable=false).
  const movedBack = setTarget(items, groups, doc, 's-move', { kind: 'existing', id: 'g-fe' })
  assert.equal(movedBack.changed, true)
  const backRow = movedBack.items.find((i) => i.sessionId === 's-move')
  assert.equal(isUnchangedItem(backRow), true)
  assert.equal(backRow.selected, false)
  assert.equal(backRow.pending, false)
  assert.equal(backRow.selectable, false)

  // Clearing target with null moves item to pending and non-selectable.
  const cleared = setTarget(items, groups, doc, 's-1', null)
  assert.equal(cleared.changed, true)
  assert.equal(cleared.items.find((i) => i.sessionId === 's-1').target, null)
  assert.equal(cleared.items.find((i) => i.sessionId === 's-1').pending, true)
  assert.equal(cleared.items.find((i) => i.sessionId === 's-1').selectable, false)

  // renameGroup & setParent
  assert.equal(renameGroup(groups, 'n1', '   ').changed, false)
  assert.equal(renameGroup(groups, 'missing', 'Valid').changed, false)
  const renamed = renameGroup(groups, 'n1', '  Renamed   Group  ')
  assert.equal(renamed.changed, true)
  assert.equal(renamed.groups.find((g) => g.ref === 'n1').name, 'Renamed Group')
  assert.equal(groups.find((g) => g.ref === 'n1').name, 'New Alpha', 'renameGroup must not mutate input')

  const reparented = setParent(groups, doc, 'n1', 'g-fe')
  assert.equal(reparented.groups.find((g) => g.ref === 'n1').parentId, 'g-fe')
  const archivedParent = setParent(groups, doc, 'n1', 'g-arch-child')
  assert.equal(archivedParent.groups.find((g) => g.ref === 'n1').parentId, null)

  // mergeGroup rejects self-merge, missing target, and archived target; succeeds into live existing group and updates unchanged status.
  assert.equal(mergeGroup(items, groups, doc, 'n1', { kind: 'new', ref: 'n1' }).changed, false)
  assert.equal(mergeGroup(items, groups, doc, 'n1', { kind: 'new', ref: 'n-missing' }).changed, false)
  assert.equal(mergeGroup(items, groups, doc, 'n1', { kind: 'existing', id: 'g-arch' }).changed, false)

  const withSourceInN1 = items.map((item) => (item.sessionId === 's-1' ? { ...item, sourceGroupId: 'g-work' } : item))
  const merged = mergeGroup(withSourceInN1, groups, doc, 'n1', { kind: 'existing', id: 'g-work' })
  assert.equal(merged.changed, true)
  assert.equal(merged.groups.some((g) => g.ref === 'n1'), false)
  const mergedS1 = merged.items.find((i) => i.sessionId === 's-1')
  assert.deepEqual(mergedS1.target, { kind: 'existing', id: 'g-work' })
  assert.equal(isUnchangedItem(mergedS1), true)
  assert.equal(mergedS1.selected, false)
  assert.equal(mergedS1.selectable, false)
  assert.deepEqual(merged.items.find((i) => i.sessionId === 's-2').target, { kind: 'existing', id: 'g-work' })
})
