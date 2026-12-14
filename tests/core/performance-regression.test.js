import test from 'node:test'
import assert from 'node:assert/strict'
import { performance } from 'node:perf_hooks'
import { buildRenderTree } from '../../src/shared/model.js'
import { findArchiveViolation } from '../../src/shared/archive.js'
import { buildSearchIndex } from '../../src/core/search.js'
import { buildPreview, pendingDisplayItems, toEditableItem } from '../../src/core/organize-preview-model.js'
import { createTranslator, dictionaryFor, registerRuntimeDictionary } from '../../src/client/i18n/translator.js'
import { formatDateTime } from '../../src/client/i18n/date-format.js'
import { localeCandidates } from '../../src/client/i18n/locale-id.js'

const SESSION_COUNT = 1500
const GROUP_COUNT = 60

const buildLargeCatalog = () => {
  const groups = []
  // 20 roots, 20 depth-2 children, 20 depth-3 grandchildren (60 groups total).
  // Every 4th root (0, 4, 8, 12, 16) has its grandchild archived so ancestors
  // exercise bottom-up `hasArchivedDescendant`, `path` and archive invariants.
  for (let i = 0; i < 20; i += 1) {
    groups.push({
      id: `g-root-${i}`,
      name: `Root ${i}`,
      icon: 'folder',
      color: 'blue',
      parentId: null,
      sessionIds: [],
    })
  }
  for (let i = 0; i < 20; i += 1) {
    groups.push({
      id: `g-mid-${i}`,
      name: `Mid ${i}`,
      icon: 'folder',
      color: 'green',
      parentId: `g-root-${i}`,
      sessionIds: [],
    })
  }
  for (let i = 0; i < 20; i += 1) {
    groups.push({
      id: `g-leaf-${i}`,
      name: `Leaf ${i}`,
      icon: 'folder',
      color: 'purple',
      parentId: `g-mid-${i}`,
      sessionIds: [],
      ...(i % 4 === 0 ? { archived: true } : {}),
    })
  }

  const sessionsById = {}
  const ungrouped = []
  const archivedSessionIds = []
  const workspaces = Array.from({ length: 10 }, (_, index) => ({
    workspaceId: `ws-${index}`,
    title: `Workspace ${index}`,
    path: `/work/ws-${index}`,
    sessionIds: [],
  }))

  for (let i = 0; i < SESSION_COUNT; i += 1) {
    const id = `s-${i}`
    sessionsById[id] = {
      id,
      displayTitle: `Session ${i}`,
      updatedAt: 1_700_000_000_000 + i * 1000,
    }
    workspaces[i % workspaces.length].sessionIds.push(id)
    if (i % 15 === 0) archivedSessionIds.push(id)
    if (i < 1200) {
      groups[i % GROUP_COUNT].sessionIds.push(id)
    } else if (i < 1350) {
      ungrouped.push(id)
    }
    // Last 150 remain host-derived ungrouped sessions.
  }

  const doc = { version: 1, revision: 12, groups, ungrouped }
  return { doc, sessionsById, workspaces, archivedSessionIds }
}

test('buildRenderTree scales linearly for 1,500 sessions / 60 groups and attaches path & hasArchivedDescendant', () => {
  const { doc, sessionsById, workspaces, archivedSessionIds } = buildLargeCatalog()

  // Warmup once, then measure.
  buildRenderTree(doc, sessionsById, workspaces, { archivedSessionIds, filter: 'all', groupFilter: 'all' })

  const started = performance.now()
  const hiddenTree = buildRenderTree(doc, sessionsById, workspaces, {
    archivedSessionIds,
    filter: 'all',
    groupFilter: 'hidden',
  })
  const allTree = buildRenderTree(doc, sessionsById, workspaces, {
    archivedSessionIds,
    filter: 'all',
    groupFilter: 'all',
  })
  const elapsed = performance.now() - started

  assert.equal(hiddenTree.groups.length, 20)
  assert.equal(hiddenTree.ungrouped.length, 300)
  assert.equal(allTree.groups.length, 20)

  // Under `hidden`, root-0 is live while its grandchild leaf-0 is archived and pruned;
  // precomputed `hasArchivedDescendant` must still report true on root-0 and mid-0.
  const hiddenRoot0 = hiddenTree.groups[0]
  assert.equal(hiddenRoot0.path, 'Root 0')
  assert.equal(hiddenRoot0.hasArchivedDescendant, true)
  const hiddenMid0 = hiddenRoot0.children.find((child) => child.kind === 'group')
  assert.equal(hiddenMid0.path, 'Root 0 / Mid 0')
  assert.equal(hiddenMid0.hasArchivedDescendant, true)
  assert.equal(hiddenMid0.children.some((child) => child.kind === 'group'), false, 'archived leaf-0 is pruned under hidden')

  // Live branch without archived descendants reports false.
  const hiddenRoot1 = hiddenTree.groups[1]
  assert.equal(hiddenRoot1.hasArchivedDescendant, false)
  const hiddenMid1 = hiddenRoot1.children.find((child) => child.kind === 'group')
  const hiddenLeaf1 = hiddenMid1.children.find((child) => child.kind === 'group')
  assert.equal(hiddenLeaf1.path, 'Root 1 / Mid 1 / Leaf 1')
  assert.equal(hiddenLeaf1.hasArchivedDescendant, false)

  // Workspace pre-index matches session workspace.
  const firstSession = hiddenRoot0.children.find((child) => child.kind === 'session')
  assert.equal(firstSession.workspace?.workspaceId, 'ws-0')

  assert.ok(elapsed < 200, `buildRenderTree (2x 1,500 sessions / 60 groups) took ${elapsed.toFixed(1)}ms, expected < 200ms`)
})

test('buildSearchIndex scales linearly for 1,500 sessions / 60 groups with exact paths and ids', () => {
  const { doc, sessionsById, workspaces, archivedSessionIds } = buildLargeCatalog()

  buildSearchIndex({ doc, sessionsById, workspaces, archivedSessionIds })

  const started = performance.now()
  const entries = buildSearchIndex({ doc, sessionsById, workspaces, archivedSessionIds })
  const elapsed = performance.now() - started

  assert.equal(entries.length, SESSION_COUNT)
  const byId = new Map(entries.map((entry) => [entry.sessionId, entry]))
  const leafEntry = byId.get('s-40') // 40 % 60 === 40 -> g-leaf-0
  assert.equal(leafEntry.groupId, 'g-leaf-0')
  assert.equal(leafEntry.groupPath, 'Root 0 / Mid 0 / Leaf 0')
  assert.deepEqual(leafEntry.groupIds, ['g-root-0', 'g-mid-0', 'g-leaf-0'])
  assert.equal(leafEntry.workspace, 'Workspace 0')
  assert.equal(leafEntry.archived, false)

  const archivedEntry = byId.get('s-15')
  assert.equal(archivedEntry.archived, true)

  const ungroupedEntry = byId.get('s-1400')
  assert.equal(ungroupedEntry.groupId, null)
  assert.equal(ungroupedEntry.groupPath, '')
  assert.deepEqual(ungroupedEntry.groupIds, [])

  assert.ok(elapsed < 200, `buildSearchIndex (1,500 sessions / 60 groups) took ${elapsed.toFixed(1)}ms, expected < 200ms`)
})

test('findArchiveViolation runs linearly across 60 groups with archived subtrees', () => {
  const { doc } = buildLargeCatalog()
  const validAfter = {
    ...doc,
    groups: doc.groups.map((group) =>
      group.id === 'g-leaf-1' ? { ...group, name: 'Leaf 1 Updated' } : group,
    ),
  }
  const invalidAfter = {
    ...doc,
    groups: doc.groups.map((group) =>
      group.id === 'g-leaf-0' ? { ...group, name: 'Tampered Frozen' } : group,
    ),
  }

  findArchiveViolation(doc, validAfter)

  const started = performance.now()
  for (let i = 0; i < 20; i += 1) {
    assert.equal(findArchiveViolation(doc, validAfter), null)
    const violation = findArchiveViolation(doc, invalidAfter)
    assert.equal(violation?.code, 'group-archived')
    assert.equal(violation?.groupId, 'g-leaf-0')
  }
  const elapsed = performance.now() - started

  assert.ok(elapsed < 200, `findArchiveViolation (40x 60 groups) took ${elapsed.toFixed(1)}ms, expected < 200ms`)
})

test('i18n hot path caches locale resolution, Intl.PluralRules and Intl.DateTimeFormat with bounded eviction', () => {
  const tRu = createTranslator(() => 'ru-RU')
  const tEn = createTranslator(() => 'en-US')

  // Warm up formatters once.
  assert.equal(tRu('group.sessionCount', { n: 1 }), '1 сессия')
  assert.equal(tRu('group.sessionCount', { n: 2 }), '2 сессии')
  assert.equal(tRu('group.sessionCount', { n: 5 }), '5 сессий')
  assert.equal(tEn('group.sessionCount', { n: 1 }), '1 session')
  assert.equal(tEn('group.sessionCount', { n: 3 }), '3 sessions')

  const started = performance.now()
  let lastText = ''
  for (let i = 0; i < 4000; i += 1) {
    lastText = i % 2 === 0 ? tRu('group.sessionCount', { n: i }) : tEn('group.sessionCount', { n: i })
  }
  let lastDate = null
  for (let i = 0; i < 500; i += 1) {
    lastDate = formatDateTime(1_700_000_000_000 + i * 60_000, i % 2 === 0 ? 'ru-RU' : 'en-US')
  }
  const elapsed = performance.now() - started

  assert.equal(lastText, '3999 sessions')
  assert.equal(typeof lastDate, 'string')
  assert.ok(lastDate.length > 0)
  assert.ok(elapsed < 300, `4,000x t() + 500x formatDateTime() took ${elapsed.toFixed(1)}ms, expected < 300ms`)

  // Bounded cache safety: cycling > 40 distinct locale ids never throws and keeps resolving accurately.
  for (let i = 0; i < 45; i += 1) {
    const tag = `en-x-synthetic${i}`
    const candidates = localeCandidates(tag)
    assert.ok(candidates.includes('en'))
    assert.equal(dictionaryFor(tag), dictionaryFor('en'))
    assert.ok(typeof formatDateTime(1_700_000_000_000, tag) === 'string')
  }

  // registerRuntimeDictionary invalidates dictionaryFor cache for a custom tag.
  const before = dictionaryFor('zz-Test')
  const customDict = { 'view.title': 'Custom Title' }
  registerRuntimeDictionary('zz', customDict)
  assert.notEqual(before, customDict)
  assert.equal(dictionaryFor('zz-Test'), customDict)
})

test('pendingDisplayItems and buildPreview scale linearly for 1,500 items across 60 existing and 20 new groups', () => {
  const { doc } = buildLargeCatalog()
  const newGroups = Array.from({ length: 20 }, (_, i) => ({ ref: `n-${i}`, name: `New Group ${i}`, parentId: null }))
  const items = []
  let newCursor = 0
  let existingCursor = 0
  for (let i = 0; i < SESSION_COUNT; i += 1) {
    let target
    if (i % 10 === 0) {
      target = null
    } else if (i % 10 === 1) {
      // Points at an archived leaf group (g-leaf-0 is archived in buildLargeCatalog).
      target = { kind: 'existing', id: 'g-leaf-0' }
    } else if (i % 2 === 0) {
      target = { kind: 'new', ref: `n-${newCursor % newGroups.length}` }
      newCursor += 1
    } else {
      target = { kind: 'existing', id: `g-root-${existingCursor % 20}` }
      existingCursor += 1
    }
    items.push(toEditableItem({
      sessionId: `s-${i}`,
      title: `Session ${i}`,
      confidence: i % 3 === 0 ? 'low' : 'high',
      selected: i % 3 !== 0 && target !== null,
      target,
    }))
  }

  // Warmup once, then measure.
  pendingDisplayItems(items, newGroups, doc)
  buildPreview({ items, groups: newGroups, doc, plan: { planId: 'perf-plan', warnings: [] } })

  const started = performance.now()
  const pending = pendingDisplayItems(items, newGroups, doc)
  const preview = buildPreview({ items, groups: newGroups, doc, plan: { planId: 'perf-plan', warnings: [] } })
  const elapsed = performance.now() - started

  // 150 null targets + 150 archived g-leaf-0 targets = 300 pending items.
  assert.equal(pending.length, 300)
  assert.equal(preview.pending.length, 300)
  assert.equal(preview.summary.pendingCount, 300)
  assert.equal(preview.groups.length, 20)
  assert.equal(preview.existing.length, 20)
  assert.ok(elapsed < 150, `pendingDisplayItems + buildPreview (1,500 items) took ${elapsed.toFixed(1)}ms, expected < 150ms`)
})
