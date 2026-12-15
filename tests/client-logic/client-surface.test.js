// tests/client-logic/client-surface.test.js
//
// Cross-cutting behavioral checks across the client interaction surface:
// store persistence & dispatch (`state.js`), archive/tree filtering (`filter.js`),
// geometry hit-testing & drop mutation (`drag.js`), and tree presentation
// helpers (`tree.js`).

import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

import { REPO_ROOT } from '../integration/helpers.js'
import {
  ARCHIVE_FILTER_KEY,
  GROUP_ARCHIVE_FILTER_KEY,
  VIEW_MODE_KEY,
  createStore,
  readArchiveFilter,
  readGroupArchiveFilter,
  readViewMode,
  writeArchiveFilter,
  writeGroupArchiveFilter,
  writeViewMode,
} from '../../src/client/state.js'
import { buildVisibleTree } from '../../src/core/filter.js'
import { applyDrop, hitTest } from '../../src/core/drag.js'
import {
  UI_SOFT_DEPTH,
  displayDepth,
  expandAncestors,
  groupAncestors,
  groupPath,
  isExpanded,
  sessionNeighbors,
  siblingNeighbors,
  statusSectionsByGroup,
} from '../../src/core/tree.js'
import { assignSession, createGroup, emptyDoc } from '../../src/shared/model.js'

const fakeStorage = (seed = {}) => {
  const map = new Map(Object.entries(seed))
  return {
    map,
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => map.set(key, String(value)),
    removeItem: (key) => map.delete(key),
  }
}

test('state: view mode and archive filters default safely, persist at contract keys, and drive store dispatch', () => {
  const storage = fakeStorage()
  assert.equal(readViewMode(storage), 'workspace', 'first install defaults to the official workspace view')
  writeViewMode('groups', storage)
  assert.equal(readViewMode(storage), 'groups')
  assert.equal(storage.map.has(VIEW_MODE_KEY), true)
  writeViewMode('bogus', storage)
  assert.equal(readViewMode(storage), 'workspace', 'unknown persisted values fall back to workspace')

  assert.equal(readArchiveFilter(storage), 'hidden', 'archive filter defaults to hidden')
  writeArchiveFilter('only', storage)
  assert.equal(readArchiveFilter(storage), 'only')
  assert.equal(storage.map.get(ARCHIVE_FILTER_KEY), 'only')

  assert.equal(readGroupArchiveFilter(storage), 'hidden', 'group archive filter defaults to hidden')
  writeGroupArchiveFilter('all', storage)
  assert.equal(readGroupArchiveFilter(storage), 'all')
  assert.equal(storage.map.get(GROUP_ARCHIVE_FILTER_KEY), 'all')

  const store = createStore({ storage: fakeStorage() })
  let notifications = 0
  const unsubscribe = store.subscribe(() => {
    notifications += 1
  })
  store.dispatch('view-mode', { mode: 'groups' })
  store.dispatch('view-mode', { mode: 'groups' })
  assert.equal(store.getSnapshot().viewMode, 'groups')
  assert.equal(notifications, 1, 'duplicate view-mode dispatch is a no-op')

  store.dispatch('archive-filter', { filter: 'invalid' })
  assert.equal(store.getSnapshot().archiveFilter, 'hidden')
  store.dispatch('archive-filter', { filter: 'all' })
  assert.equal(store.getSnapshot().archiveFilter, 'all')

  store.dispatch('collapse-group', { id: 'g1' })
  assert.equal(isExpanded(store.getSnapshot().collapsed, 'g1'), false)
  store.dispatch('expand-group', { id: 'g1' })
  assert.equal(isExpanded(store.getSnapshot().collapsed, 'g1'), true)
  store.dispatch('locale-changed')
  assert.equal(store.getSnapshot().localeRevision, 1)

  unsubscribe()
  const countBefore = notifications
  store.dispatch('locale-changed')
  assert.equal(notifications, countBefore, 'unsubscribed listeners stop receiving notifications')
})

test('filter: buildVisibleTree honours the archive tri-state and never drops groups (C1/C2)', () => {
  let doc = createGroup(emptyDoc(), { name: '组A' })
  const groupId = doc.groups[0].id
  doc = assignSession(doc, 'live', groupId)
  doc = assignSession(doc, 'archived', groupId)
  doc = assignSession(doc, 'blankOther', null)
  const sessionsById = {
    live: { id: 'live', title: 'live', updatedAt: 2 },
    archived: { id: 'archived', title: 'archived', updatedAt: 3 },
    blankOther: { id: 'blankOther', title: 'blank', updatedAt: 1, blank: true },
  }
  const base = { archivedSessionIds: ['archived'], currentSessionId: null, statuses: new Map() }

  const hidden = buildVisibleTree(doc, sessionsById, [], { ...base, filter: 'hidden' })
  assert.equal(hidden.groups.length, 1, 'groups always stay visible')
  assert.equal(hidden.groups[0].visibleCount, 1)
  assert.deepEqual(
    hidden.groups[0].children.filter((node) => node.kind === 'session').map((node) => node.session.id),
    ['live'],
  )

  const all = buildVisibleTree(doc, sessionsById, [], { ...base, filter: 'all' })
  assert.equal(all.groups[0].visibleCount, 2)
  const archivedNode = all.groups[0].children.find((node) => node.kind === 'session' && node.session.id === 'archived')
  assert.equal(archivedNode.archived, true, 'archived rows are muted in "all"')

  const only = buildVisibleTree(doc, sessionsById, [], { ...base, filter: 'only' })
  assert.deepEqual(
    only.groups[0].children.filter((node) => node.kind === 'session').map((node) => node.session.id),
    ['archived'],
  )
})

test('drag: hitTest maps geometry to before/after/append/ungrouped/invalid; applyDrop mutates doc (C3/C4)', () => {
  const source = { kind: 'session', sessionId: 's1' }
  const row = { rowKind: 'session', rowTop: 100, rowHeight: 30, targetGroupId: 'g1', targetSessionId: 's2' }
  assert.equal(hitTest({ source, pointerY: 105, ...row }).kind, 'session-before')
  assert.equal(hitTest({ source, pointerY: 125, ...row }).kind, 'session-after')
  assert.equal(hitTest({ source, rowKind: 'group', pointerY: 10, rowTop: 0, rowHeight: 24, targetGroupId: 'g1' }).kind, 'group-append')
  assert.equal(hitTest({ source, rowKind: 'ungrouped', pointerY: 10, rowTop: 0, rowHeight: 24 }).kind, 'ungrouped')
  assert.equal(hitTest({ source, pointerY: 105, ...row, targetSessionId: 's1' }).kind, 'invalid', 'self-drop is invalid')
  assert.equal(hitTest({ source, rowKind: 'blank', pointerY: 10, rowTop: 0, rowHeight: 24 }).kind, 'invalid')

  let doc = createGroup(emptyDoc(), { name: '组A' })
  const gid = doc.groups[0].id
  doc = assignSession(doc, 's1', gid)
  doc = assignSession(doc, 's2', gid)

  const sourceS2 = { kind: 'session', sessionId: 's2' }
  const target = hitTest({
    source: sourceS2,
    pointerY: 105,
    rowKind: 'session',
    rowTop: 100,
    rowHeight: 30,
    targetGroupId: gid,
    targetSessionId: 's1',
  })
  assert.equal(target.kind, 'session-before')
  const applied = applyDrop(doc, sourceS2, target)
  assert.equal(applied.applied, true)
  assert.deepEqual(applied.doc.groups[0].sessionIds, ['s2', 's1'], 's2 moved before s1 inside the same group')
  const noop = applyDrop(applied.doc, sourceS2, target)
  assert.equal(noop.applied, false, 'dropping an element onto its current position is a no-op')

  const ungroupedTarget = hitTest({ source: sourceS2, rowKind: 'ungrouped', pointerY: 10, rowTop: 0, rowHeight: 24 })
  const ungroupedDrop = applyDrop(applied.doc, sourceS2, ungroupedTarget)
  assert.equal(ungroupedDrop.applied, true)
  assert.deepEqual(ungroupedDrop.doc.groups[0].sessionIds, ['s1'])
  assert.deepEqual(ungroupedDrop.doc.ungrouped, ['s2'])
})

test('tree: ancestor paths, expansion, neighbors, depth clamping, and status buckets stay consistent', () => {
  let doc = createGroup(emptyDoc(), { name: '根' })
  const rootId = doc.groups[0].id
  doc = createGroup(doc, { name: '子1', parentId: rootId })
  const child1Id = doc.groups[1].id
  doc = createGroup(doc, { name: '子2', parentId: rootId })
  const child2Id = doc.groups[2].id
  doc = createGroup(doc, { name: '叶', parentId: child1Id })
  const leafId = doc.groups[3].id
  doc = assignSession(doc, 's1', leafId)
  doc = assignSession(doc, 's2', leafId)

  assert.deepEqual(groupAncestors(doc, leafId), [child1Id, rootId], 'ancestors are returned nearest-first')
  assert.equal(groupPath(doc, leafId), '根 / 子1 / 叶')
  assert.equal(displayDepth(-2), 0)
  assert.equal(displayDepth(UI_SOFT_DEPTH + 3), UI_SOFT_DEPTH)

  const collapsed = { [rootId]: true, [child1Id]: true, [child2Id]: true }
  const expanded = expandAncestors(collapsed, doc, leafId)
  assert.equal(isExpanded(expanded, rootId), true)
  assert.equal(isExpanded(expanded, child1Id), true)
  assert.equal(isExpanded(expanded, child2Id), false, 'unrelated sibling remains collapsed')
  assert.equal(expandAncestors(expanded, doc, leafId), expanded, 'no-op expansion returns the same object')

  assert.deepEqual(siblingNeighbors(doc, child1Id), { previous: null, next: child2Id })
  assert.deepEqual(siblingNeighbors(doc, child2Id), { previous: child1Id, next: null })
  assert.deepEqual(sessionNeighbors(doc, 's1'), { previous: null, next: 's2' })
  assert.deepEqual(sessionNeighbors(doc, 's2'), { previous: 's1', next: null })

  const sessionsById = {
    s1: { id: 's1', title: 'run', updatedAt: 2 },
    s2: { id: 's2', title: 'wait', updatedAt: 1 },
  }
  const statuses = new Map([
    ['s1', { running: true }],
    ['s2', { pendingInteraction: { kind: 'approval' } }],
  ])
  const buckets = statusSectionsByGroup(doc, sessionsById, statuses)
  assert.equal(buckets.running.count, 1)
  assert.equal(buckets.blocked.count, 1)
  assert.equal(buckets.unread.count, 0)
})

test('client bundle source: no removed @deepseek-ai/dsh-client-runtime dependency and react is external', async () => {
  const indexSource = await readFile(join(REPO_ROOT, 'src', 'client', 'index.js'), 'utf8')
  assert.equal(indexSource.includes('dsh-client-runtime'), false, 'CONTRACTS §7 forbids @deepseek-ai/dsh-client-runtime')
  assert.equal(indexSource.includes('__ModuleLoader__.load'), true, 'client entry must use window.__ModuleLoader__.load({id, factory})')
  const buildSource = await readFile(join(REPO_ROOT, 'scripts', 'build-client.mjs'), 'utf8')
  assert.equal(
    buildSource.includes("'react'") && buildSource.includes("'react/jsx-runtime'"),
    true,
    'react / react/jsx-runtime must stay external (no second React copy)',
  )
})

test('cross-module interaction surface: store doc update, drop move, ancestor expansion, and visible tree stay in sync', () => {
  const storage = fakeStorage()
  const store = createStore({ storage })
  let doc = createGroup(emptyDoc(), { name: 'Alpha' })
  const alphaId = doc.groups[0].id
  doc = createGroup(doc, { name: 'Beta' })
  const betaId = doc.groups[1].id
  doc = assignSession(doc, 's1', alphaId)
  doc = assignSession(doc, 's2', betaId)

  store.dispatch('load-success', { doc, revision: 1, profileId: 'default' })
  store.dispatch('collapse-group', { id: betaId })
  assert.equal(isExpanded(store.getSnapshot().collapsed, betaId), false)

  const dropTarget = hitTest({
    source: { kind: 'session', sessionId: 's1' },
    rowKind: 'group',
    pointerY: 12,
    rowTop: 0,
    rowHeight: 24,
    targetGroupId: betaId,
  })
  const moved = applyDrop(store.getSnapshot().doc, { kind: 'session', sessionId: 's1' }, dropTarget)
  assert.equal(moved.applied, true)
  store.dispatch('optimistic-doc', { doc: moved.doc })
  store.dispatch('expand-group', { id: betaId })

  const sessionsById = {
    s1: { id: 's1', title: 'first', updatedAt: 10 },
    s2: { id: 's2', title: 'second', updatedAt: 20 },
  }
  const tree = buildVisibleTree(store.getSnapshot().doc, sessionsById, [], {
    filter: store.getSnapshot().archiveFilter,
    archivedSessionIds: [],
    currentSessionId: 's1',
    statuses: new Map(),
  })
  const betaNode = tree.groups.find((group) => group.group.id === betaId)
  assert.equal(betaNode.visibleCount, 2)
  assert.deepEqual(
    betaNode.children.filter((node) => node.kind === 'session').map((node) => node.session.id),
    ['s2', 's1'],
  )
  assert.equal(isExpanded(store.getSnapshot().collapsed, betaId), true)
})
