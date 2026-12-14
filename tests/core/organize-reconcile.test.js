import test from 'node:test'
import assert from 'node:assert/strict'
import { assignSession, createGroup, emptyDoc, setGroupArchived } from '../../src/shared/model.js'
import {
  buildApplyPlan,
  docContainsApplied,
  docEqualsIgnoringRevision,
} from '../../src/core/organize-apply.js'
import { fingerprintOf, reconcile } from '../../src/core/organize-reconcile.js'

const idOf = (doc, name) => {
  const group = doc.groups.find((item) => item.name === name)
  assert.ok(group, `missing group ${name}`)
  return group.id
}

const applyDoc = () => {
  let doc = emptyDoc()
  doc = createGroup(doc, { name: 'Work' })
  doc = createGroup(doc, { name: 'Old' })
  doc = setGroupArchived(doc, idOf(doc, 'Old'), true)
  return doc
}

const emptyReconcile = () => ({
  unchanged: [],
  changed: [],
  removed: [],
  groupedElsewhere: [],
  archived: [],
  changedReasons: {},
})

const snapshotOf = (sessions, mode = 'quick') => ({ mode, sessions })

const currentEntry = (overrides = {}) => ({
  exists: true,
  title: 'Title',
  fingerprint: 'Title',
  groupId: null,
  archived: false,
  ...overrides,
})

test('fingerprintOf uses title for quick, seq for live deep and revision+size for cold deep', () => {
  assert.equal(fingerprintOf({ mode: 'quick', title: 'Hello' }), 'Hello')
  assert.equal(fingerprintOf({ title: 'Hello' }), 'Hello')
  assert.equal(fingerprintOf({ mode: 'deep', live: true, seq: 42 }), 'seq:42')
  // snapshot.asOfSeq is seq - 1 and must never feed the fingerprint.
  assert.notEqual(
    fingerprintOf({ mode: 'deep', live: true, seq: 42 }),
    fingerprintOf({ mode: 'deep', live: true, seq: 41 }),
  )
  assert.equal(fingerprintOf({ mode: 'deep', live: false, stat: { revision: 7, sizeBytes: 1024 } }), 'fs:7|1024')
  assert.equal(fingerprintOf({ mode: 'deep', live: false, stat: { revision: 7, sizeBytes: 1024 } }), 'fs:7|1024')
  assert.equal(fingerprintOf({ mode: 'deep', live: false, stat: null }), 'fs:|')
  assert.equal(fingerprintOf({ mode: 'deep', live: true }), 'seq:')
})

test('reconcile classifies removed, grouped, archived, changed and unchanged sessions', () => {
  const snapshot = snapshotOf([
    { id: 'a', title: 'A', fingerprint: 'A' },
    { id: 'b', title: 'B', fingerprint: 'B' },
    { id: 'c', title: 'C', fingerprint: 'C' },
    { id: 'd', title: 'D', fingerprint: 'D' },
    { id: 'e', title: 'E', fingerprint: 'E' },
  ])
  const current = {
    a: currentEntry({ title: 'A', fingerprint: 'A' }),
    b: currentEntry({ title: 'B2', fingerprint: 'B' }),
    d: currentEntry({ title: 'D', fingerprint: 'D', groupId: 'g-1' }),
    e: currentEntry({ title: 'E', fingerprint: 'E', archived: true }),
  }
  const result = reconcile({ snapshot, current, allowChanged: [] })
  assert.deepEqual(result, {
    unchanged: ['a'],
    changed: ['b'],
    removed: ['c'],
    groupedElsewhere: ['d'],
    archived: ['e'],
    changedReasons: { b: 'titleChanged' },
  })
})

test('reconcile honors allowChanged and reports content changes for deep mode', () => {
  const snapshot = snapshotOf(
    [
      { id: 'a', title: 'A', fingerprint: 'seq:1' },
      { id: 'b', title: 'B', fingerprint: 'seq:2' },
      { id: 'c', title: 'C', fingerprint: 'seq:3' },
    ],
    'deep',
  )
  const current = {
    a: currentEntry({ title: 'A', fingerprint: 'seq:9' }),
    b: currentEntry({ title: 'B2', fingerprint: 'seq:2' }),
    c: currentEntry({ title: 'C', fingerprint: 'seq:3' }),
  }
  const result = reconcile({ snapshot, current, allowChanged: ['a'] })
  assert.deepEqual(result.unchanged, ['a', 'c'])
  assert.deepEqual(result.changed, ['b'])
  assert.deepEqual(result.changedReasons, { b: 'titleChanged' })

  const content = reconcile({
    snapshot: snapshotOf([{ id: 'a', title: 'A', fingerprint: 'seq:1' }], 'deep'),
    current: { a: currentEntry({ title: 'A', fingerprint: 'fs:2|3' }) },
    allowChanged: [],
  })
  assert.deepEqual(content.changed, ['a'])
  assert.deepEqual(content.changedReasons, { a: 'contentChanged' })
})

test('reconcile accepts Maps, arrays and exists:false entries', () => {
  const snapshot = snapshotOf([
    { id: 'a', title: 'A', fingerprint: 'A' },
    { id: 'b', title: 'B', fingerprint: 'B' },
  ])
  const asMap = new Map([
    ['a', currentEntry({ title: 'A', fingerprint: 'A' })],
    ['b', currentEntry({ exists: false, title: 'B', fingerprint: 'B' })],
  ])
  assert.deepEqual(reconcile({ snapshot, current: asMap, allowChanged: [] }), {
    unchanged: ['a'],
    changed: [],
    removed: ['b'],
    groupedElsewhere: [],
    archived: [],
    changedReasons: {},
  })

  const asArray = [
    { id: 'a', exists: true, title: 'A', fingerprint: 'A' },
    { id: 'b', exists: true, title: 'B', fingerprint: 'B', groupId: 'g-2' },
  ]
  assert.deepEqual(reconcile({ snapshot, current: asArray, allowChanged: [] }), {
    unchanged: ['a'],
    changed: [],
    removed: [],
    groupedElsewhere: ['b'],
    archived: [],
    changedReasons: {},
  })
})

test('reconcile tolerates an empty or malformed snapshot and allowChanged', () => {
  assert.deepEqual(reconcile({ snapshot: {}, current: {}, allowChanged: [] }), {
    unchanged: [],
    changed: [],
    removed: [],
    groupedElsewhere: [],
    archived: [],
    changedReasons: {},
  })
  assert.deepEqual(reconcile({ snapshot: null, current: null, allowChanged: null }), {
    unchanged: [],
    changed: [],
    removed: [],
    groupedElsewhere: [],
    archived: [],
    changedReasons: {},
  })
})

test('reconcile accepts a bare snapshot array and skips malformed rows', () => {
  const snapshot = [null, 42, { id: '' }, { id: 'a', title: null, fingerprint: '' }]
  const current = { a: currentEntry({ title: '', fingerprint: '', groupId: undefined }) }
  assert.deepEqual(reconcile({ snapshot, current, allowChanged: [] }), {
    unchanged: ['a'],
    changed: [],
    removed: [],
    groupedElsewhere: [],
    archived: [],
    changedReasons: {},
  })
})

test('buildApplyPlan creates only non-empty new groups and assigns existing targets', () => {
  const doc = applyDoc()
  const workId = idOf(doc, 'Work')
  const before = JSON.stringify(doc)
  const result = buildApplyPlan({
    doc,
    groups: [
      { ref: 'n1', name: 'Bucket', parentId: null },
      { ref: 'n2', name: 'Empty', parentId: null },
    ],
    assignments: [
      { sessionId: 's1', target: { kind: 'new', ref: 'n1' } },
      { sessionId: 's2', target: { kind: 'existing', id: workId } },
    ],
    allowChanged: [],
    reconcile: emptyReconcile(),
  })

  const bucket = result.doc.groups.find((group) => group.name === 'Bucket')
  assert.ok(bucket)
  assert.equal(bucket.icon, 'hash')
  assert.equal(bucket.color, 'blue')
  assert.deepEqual(bucket.sessionIds, ['s1'])
  assert.deepEqual(result.doc.groups.find((group) => group.id === workId).sessionIds, ['s2'])
  assert.deepEqual(result.applied, [
    { sessionId: 's1', groupId: bucket.id },
    { sessionId: 's2', groupId: workId },
  ])
  assert.deepEqual(result.groups, [{ ref: 'n1', name: 'Bucket', parentId: null, sessionIds: ['s1'] }])
  assert.deepEqual(result.skipped, [])
  assert.deepEqual(result.warnings, [{ code: 'empty-group-dropped', ref: 'n2' }])
  assert.equal(JSON.stringify(doc), before)
})

test('buildApplyPlan skips removed, grouped, archived and disallowed changed sessions', () => {
  const doc = applyDoc()
  const result = buildApplyPlan({
    doc,
    groups: [{ ref: 'n1', name: 'Bucket', parentId: null }],
    assignments: [
      { sessionId: 'removed', target: { kind: 'new', ref: 'n1' } },
      { sessionId: 'moved', target: { kind: 'new', ref: 'n1' } },
      { sessionId: 'archived', target: { kind: 'new', ref: 'n1' } },
      { sessionId: 'changed', target: { kind: 'new', ref: 'n1' } },
      { sessionId: 'kept', target: { kind: 'new', ref: 'n1' } },
    ],
    allowChanged: ['allowed'],
    reconcile: {
      unchanged: [],
      changed: ['changed', 'allowed'],
      removed: ['removed'],
      groupedElsewhere: ['moved'],
      archived: ['archived'],
      changedReasons: { changed: 'contentChanged' },
    },
  })
  assert.deepEqual(result.skipped, [
    { sessionId: 'removed', reason: 'removed' },
    { sessionId: 'moved', reason: 'groupedElsewhere' },
    { sessionId: 'archived', reason: 'archived' },
    { sessionId: 'changed', reason: 'contentChanged' },
  ])
  assert.deepEqual(result.groups, [{ ref: 'n1', name: 'Bucket', parentId: null, sessionIds: ['kept'] }])
})

test('buildApplyPlan lets allowChanged override the changed classification', () => {
  const doc = applyDoc()
  const result = buildApplyPlan({
    doc,
    groups: [{ ref: 'n1', name: 'Bucket', parentId: null }],
    assignments: [{ sessionId: 's1', target: { kind: 'new', ref: 'n1' } }],
    allowChanged: ['s1'],
    reconcile: {
      unchanged: [],
      changed: ['s1'],
      removed: [],
      groupedElsewhere: [],
      archived: [],
      changedReasons: { s1: 'titleChanged' },
    },
  })
  assert.deepEqual(result.skipped, [])
  assert.deepEqual(result.applied.length, 1)
  assert.deepEqual(result.groups[0].sessionIds, ['s1'])
})

test('buildApplyPlan skips archived and unknown targets without failing the batch', () => {
  const doc = applyDoc()
  const oldId = idOf(doc, 'Old')
  const result = buildApplyPlan({
    doc,
    groups: [{ ref: 'n1', name: 'Bucket', parentId: null }],
    assignments: [
      { sessionId: 's1', target: { kind: 'existing', id: oldId } },
      { sessionId: 's2', target: { kind: 'existing', id: 'ghost' } },
      { sessionId: 's3', target: { kind: 'new', ref: 'nope' } },
      { sessionId: 's4', target: null },
      { sessionId: 's5', target: { kind: 'new', ref: 'n1' } },
    ],
    allowChanged: [],
    reconcile: emptyReconcile(),
  })
  assert.deepEqual(result.skipped, [
    { sessionId: 's1', reason: 'archived-target' },
    { sessionId: 's2', reason: 'invalid-target' },
    { sessionId: 's3', reason: 'invalid-target' },
    { sessionId: 's4', reason: 'invalid-target' },
  ])
  assert.deepEqual(result.groups, [{ ref: 'n1', name: 'Bucket', parentId: null, sessionIds: ['s5'] }])
})

test('buildApplyPlan roots a new group under an archived parent', () => {
  const doc = applyDoc()
  const oldId = idOf(doc, 'Old')
  const result = buildApplyPlan({
    doc,
    groups: [{ ref: 'n1', name: 'Bucket', parentId: oldId }],
    assignments: [{ sessionId: 's1', target: { kind: 'new', ref: 'n1' } }],
    allowChanged: [],
    reconcile: emptyReconcile(),
  })
  assert.equal(result.groups[0].parentId, null)
  assert.equal(result.warnings.some((warning) => warning.code === 'archived-skip'), true)
})

test('buildApplyPlan merges a same-name non-archived group and keeps all-archived names new', () => {
  const doc = applyDoc()
  const workId = idOf(doc, 'Work')
  const merged = buildApplyPlan({
    doc,
    groups: [{ ref: 'n1', name: ' Work ' }],
    assignments: [{ sessionId: 's1', target: { kind: 'new', ref: 'n1' } }],
    allowChanged: [],
    reconcile: emptyReconcile(),
  })
  assert.deepEqual(merged.groups, [])
  assert.deepEqual(merged.applied, [{ sessionId: 's1', groupId: workId }])
  assert.equal(merged.warnings.some((warning) => warning.code === 'merged-duplicate'), true)

  const archivedName = buildApplyPlan({
    doc,
    groups: [{ ref: 'n1', name: 'Old' }],
    assignments: [{ sessionId: 's1', target: { kind: 'new', ref: 'n1' } }],
    allowChanged: [],
    reconcile: emptyReconcile(),
  })
  assert.equal(archivedName.groups.length, 1)
  assert.equal(archivedName.groups[0].name, 'Old')
  assert.equal(archivedName.warnings.some((warning) => warning.code === 'archived-skip'), true)
})

test('buildApplyPlan refuses sessions already grouped in the current doc', () => {
  let doc = applyDoc()
  const workId = idOf(doc, 'Work')
  doc = assignSession(doc, 's9', workId)
  const result = buildApplyPlan({
    doc,
    groups: [{ ref: 'n1', name: 'Bucket', parentId: null }],
    assignments: [{ sessionId: 's9', target: { kind: 'new', ref: 'n1' } }],
    allowChanged: [],
    reconcile: emptyReconcile(),
  })
  assert.deepEqual(result.skipped, [{ sessionId: 's9', reason: 'groupedElsewhere' }])
  assert.deepEqual(result.groups, [])
})

test('buildApplyPlan deduplicates assignments and drops groups left without sessions', () => {
  const doc = applyDoc()
  const result = buildApplyPlan({
    doc,
    groups: [{ ref: 'n1', name: '   ' }, { ref: 'n2', name: 'Bucket' }],
    assignments: [
      { sessionId: 's1', target: { kind: 'new', ref: 'n2' } },
      { sessionId: 's1', target: { kind: 'new', ref: 'n2' } },
      { sessionId: 's2', target: { kind: 'new', ref: 'n1' } },
    ],
    allowChanged: [],
    reconcile: emptyReconcile(),
  })
  assert.deepEqual(result.applied, [{ sessionId: 's1', groupId: idOf(result.doc, 'Bucket') }])
  assert.deepEqual(result.skipped, [{ sessionId: 's2', reason: 'invalid-target' }])
  assert.equal(result.warnings.some((warning) => warning.code === 'duplicate-assignment'), true)
  assert.equal(result.warnings.some((warning) => warning.code === 'empty-group-dropped'), true)
  assert.deepEqual(result.groups.map((group) => group.name), ['Bucket'])
})

test('buildApplyPlan tolerates a missing doc, reconcile, allow list and assignment list', () => {
  const result = buildApplyPlan({
    groups: [{ ref: 'n1', name: 'Fresh' }],
    assignments: [{ sessionId: 's1', target: { kind: 'new', ref: 'n1' } }],
  })
  assert.equal(result.doc.groups.length, 1)
  assert.deepEqual(result.groups, [{ ref: 'n1', name: 'Fresh', parentId: null, sessionIds: ['s1'] }])

  const noAssignments = buildApplyPlan({
    doc: applyDoc(),
    groups: [{ ref: 'n1', name: 'Empty' }],
    assignments: null,
  })
  assert.deepEqual(noAssignments.applied, [])
  assert.deepEqual(noAssignments.groups, [])
  assert.equal(noAssignments.warnings.some((warning) => warning.code === 'empty-group-dropped'), true)
})

test('buildApplyPlan defaults changed reasons and skips malformed assignments', () => {
  const doc = applyDoc()
  const workId = idOf(doc, 'Work')
  const result = buildApplyPlan({
    doc,
    groups: [{ ref: 'n1', name: 'Bucket' }],
    assignments: [
      null,
      42,
      { sessionId: '' },
      { sessionId: 's1', target: { kind: 'new', ref: 'n1' } },
      { sessionId: 's2', target: { kind: 'existing', id: workId } },
    ],
    allowChanged: null,
    reconcile: { changed: ['s2'] },
  })
  assert.deepEqual(result.skipped, [{ sessionId: 's2', reason: 'titleChanged' }])
  assert.deepEqual(result.groups, [{ ref: 'n1', name: 'Bucket', parentId: null, sessionIds: ['s1'] }])
})

test('docContainsApplied checks every applied session/group pair', () => {
  const doc = applyDoc()
  const workId = idOf(doc, 'Work')
  const result = buildApplyPlan({
    doc,
    groups: [{ ref: 'n1', name: 'Bucket' }],
    assignments: [
      { sessionId: 's1', target: { kind: 'new', ref: 'n1' } },
      { sessionId: 's2', target: { kind: 'existing', id: workId } },
    ],
    allowChanged: [],
    reconcile: emptyReconcile(),
  })
  assert.equal(docContainsApplied(result.doc, result.applied), true)
  assert.equal(docContainsApplied(result.doc, []), true)
  assert.equal(docContainsApplied(result.doc, null), true)
  assert.equal(docContainsApplied(result.doc, [null]), false)
  assert.equal(
    docContainsApplied(result.doc, [...result.applied, { sessionId: 's1', groupId: workId }]),
    false,
  )
  assert.equal(docContainsApplied(result.doc, [{ sessionId: 's1', groupId: 'ghost' }]), false)
  assert.equal(docContainsApplied(null, result.applied), false)
})

test('docEqualsIgnoringRevision compares content and ignores only revision', () => {
  const before = {
    version: 1,
    revision: 4,
    groups: [{ id: 'g1', name: 'A', parentId: null, sessionIds: ['s1'] }],
    ungrouped: ['s2'],
  }
  const after = JSON.parse(JSON.stringify(before))
  after.revision = 5
  assert.equal(docEqualsIgnoringRevision(before, after), true)

  const reordered = JSON.parse(JSON.stringify(before))
  reordered.groups[0].sessionIds = ['s1']
  reordered.groups.push({ id: 'g2', name: 'B', parentId: null, sessionIds: [] })
  assert.equal(docEqualsIgnoringRevision(before, reordered), false)

  const swappedSessions = JSON.parse(JSON.stringify(before))
  swappedSessions.groups[0].sessionIds = ['s1', 's3']
  assert.equal(docEqualsIgnoringRevision(before, swappedSessions), false)

  const extra = { ...JSON.parse(JSON.stringify(before)), revision: 4, extra: true }
  assert.equal(docEqualsIgnoringRevision(before, extra), false)
  assert.equal(docEqualsIgnoringRevision(null, before), false)
  assert.equal(docEqualsIgnoringRevision(before, null), false)
})

test('reconcile tracks grouped baselines, empty-string normalization and sourceGroupArchived', () => {
  const snapshot = snapshotOf([
    { id: 'same-group', title: 'Same', fingerprint: 'Same', sourceGroupId: 'g-1' },
    { id: 'moved-other', title: 'Moved', fingerprint: 'Moved', sourceGroupId: 'g-1' },
    { id: 'moved-ungrouped', title: 'Ungrouped', fingerprint: 'Ungrouped', sourceGroupId: 'g-1' },
    { id: 'source-archived', title: 'Frozen', fingerprint: 'Frozen', sourceGroupId: 'g-1' },
    { id: 'moved-and-archived', title: 'Both', fingerprint: 'Both', sourceGroupId: 'g-1' },
    { id: 'empty-baseline', title: 'Empty', fingerprint: 'Empty', sourceGroupId: '' },
  ])
  const current = {
    'same-group': currentEntry({ title: 'Same', fingerprint: 'Same', groupId: 'g-1', sourceGroupArchived: false }),
    'moved-other': currentEntry({ title: 'Moved', fingerprint: 'Moved', groupId: 'g-2', sourceGroupArchived: false }),
    'moved-ungrouped': currentEntry({ title: 'Ungrouped', fingerprint: 'Ungrouped', groupId: '', sourceGroupArchived: false }),
    'source-archived': currentEntry({ title: 'Frozen', fingerprint: 'Frozen', groupId: 'g-1', sourceGroupArchived: true }),
    'moved-and-archived': currentEntry({ title: 'Both', fingerprint: 'Both', groupId: 'g-2', sourceGroupArchived: true }),
    'empty-baseline': currentEntry({ title: 'Empty', fingerprint: 'Empty', groupId: '' }),
  }
  const result = reconcile({ snapshot, current, allowChanged: [] })
  assert.deepEqual(result, {
    unchanged: ['same-group', 'empty-baseline'],
    changed: [],
    removed: [],
    groupedElsewhere: ['moved-other', 'moved-ungrouped', 'moved-and-archived'],
    archived: ['source-archived'],
    changedReasons: {},
  })
})

test('buildApplyPlan moves grouped sessions across groups, preserves source containers, skips drifted/frozen and ignores keep-in-place no-ops', () => {
  let doc = emptyDoc()
  doc = createGroup(doc, { name: 'Alpha' })
  doc = createGroup(doc, { name: 'Beta' })
  doc = createGroup(doc, { name: 'FrozenParent' })
  const alphaId = idOf(doc, 'Alpha')
  const betaId = idOf(doc, 'Beta')
  const frozenParentId = idOf(doc, 'FrozenParent')
  doc = createGroup(doc, { name: 'FrozenChild', parentId: frozenParentId })
  const frozenChildId = idOf(doc, 'FrozenChild')
  doc = assignSession(doc, 's-stay-1', alphaId)
  doc = assignSession(doc, 's-stay-2', alphaId)
  doc = assignSession(doc, 's-move-existing', alphaId)
  doc = assignSession(doc, 's-move-new', betaId)
  doc = assignSession(doc, 's-drifted', betaId)
  doc = assignSession(doc, 's-frozen', frozenChildId)
  doc = setGroupArchived(doc, frozenParentId, true)

  const result = buildApplyPlan({
    doc,
    groups: [
      { ref: 'n1', name: 'Fresh', parentId: null },
      { ref: 'n-dup-alpha', name: 'Alpha', parentId: null },
    ],
    assignments: [
      { sessionId: 's-stay-1', target: { kind: 'existing', id: alphaId } },
      { sessionId: 's-stay-1', target: { kind: 'existing', id: betaId } },
      { sessionId: 's-stay-2', target: { kind: 'new', ref: 'n-dup-alpha' } },
      { sessionId: 's-move-existing', target: { kind: 'existing', id: betaId } },
      { sessionId: 's-move-new', target: { kind: 'new', ref: 'n1' } },
      { sessionId: 's-drifted', target: { kind: 'existing', id: alphaId } },
      { sessionId: 's-frozen', target: { kind: 'existing', id: alphaId } },
    ],
    allowChanged: [],
    reconcile: emptyReconcile(),
    sourceGroupBySession: new Map([
      ['s-stay-1', alphaId],
      ['s-stay-2', alphaId],
      ['s-move-existing', alphaId],
      ['s-move-new', betaId],
      ['s-drifted', alphaId],
      ['s-frozen', frozenChildId],
    ]),
  })

  const fresh = result.doc.groups.find((group) => group.name === 'Fresh')
  assert.ok(fresh)
  assert.deepEqual(result.applied, [
    { sessionId: 's-move-existing', groupId: betaId },
    { sessionId: 's-move-new', groupId: fresh.id },
  ])
  assert.deepEqual(result.skipped, [
    { sessionId: 's-drifted', reason: 'groupedElsewhere' },
    { sessionId: 's-frozen', reason: 'archived' },
  ])
  // Keep-in-place sessions stay untouched in original order and are absent from applied/skipped.
  assert.deepEqual(result.doc.groups.find((group) => group.id === alphaId).sessionIds, ['s-stay-1', 's-stay-2'])
  // Source container Beta remains intact; s-move-new left, s-drifted stayed, s-move-existing moved in.
  assert.deepEqual(result.doc.groups.find((group) => group.id === betaId).sessionIds, ['s-drifted', 's-move-existing'])
  assert.deepEqual(fresh.sessionIds, ['s-move-new'])
  assert.equal(result.warnings.some((warning) => warning.code === 'duplicate-assignment' && warning.sessionId === 's-stay-1'), true)

  // Moving the last session out of a group keeps the empty source container intact.
  let soloDoc = emptyDoc()
  soloDoc = createGroup(soloDoc, { name: 'Source' })
  soloDoc = createGroup(soloDoc, { name: 'Dest' })
  const sourceId = idOf(soloDoc, 'Source')
  const destId = idOf(soloDoc, 'Dest')
  soloDoc = assignSession(soloDoc, 's-last', sourceId)
  const emptied = buildApplyPlan({
    doc: soloDoc,
    groups: [],
    assignments: [{ sessionId: 's-last', target: { kind: 'existing', id: destId } }],
    allowChanged: [],
    reconcile: emptyReconcile(),
    sourceGroupBySession: { 's-last': sourceId },
  })
  assert.deepEqual(emptied.applied, [{ sessionId: 's-last', groupId: destId }])
  assert.deepEqual(emptied.skipped, [])
  assert.deepEqual(emptied.doc.groups.find((group) => group.id === sourceId)?.sessionIds, [])
  assert.deepEqual(emptied.doc.groups.find((group) => group.id === destId)?.sessionIds, ['s-last'])

  // Prototype-key safety on plain-object sourceGroupBySession.
  const protoCheck = buildApplyPlan({
    doc: soloDoc,
    groups: [],
    assignments: [{ sessionId: 'toString', target: { kind: 'existing', id: destId } }],
    allowChanged: [],
    reconcile: emptyReconcile(),
    sourceGroupBySession: {},
  })
  assert.deepEqual(protoCheck.applied, [{ sessionId: 'toString', groupId: destId }])
})
