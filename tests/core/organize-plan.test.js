import test from 'node:test'
import assert from 'node:assert/strict'
import { createGroup, emptyDoc, setGroupArchived } from '../../src/shared/model.js'
import {
  buildTimeBuckets,
  classifyCandidate,
  deriveUpdatedAt,
  firstTextOf,
  foldWhitespace,
  isEligibleCandidate,
  runAvailable,
  summarizeCounts,
  timeBucketOf,
  TIME_BUCKETS,
} from '../../src/core/organize-candidates.js'
import {
  confidenceFlags,
  legalizeParents,
  mergeDuplicateGroups,
  normalizeGroupName,
  normalizeOrganizeOutput,
  parseModelJson,
  promptGroups,
} from '../../src/core/organize-plan.js'

const idOf = (doc, name) => {
  const group = doc.groups.find((item) => item.name === name)
  assert.ok(group, `missing group ${name}`)
  return group.id
}

const ts = (year, month, day, hour = 0, minute = 0, second = 0) =>
  new Date(year, month, day, hour, minute, second).getTime()

const fixtureDoc = () => {
  let doc = emptyDoc()
  doc = createGroup(doc, { name: 'Work' })
  doc = createGroup(doc, { name: 'Child', parentId: idOf(doc, 'Work') })
  doc = createGroup(doc, { name: 'Ideas' })
  doc = createGroup(doc, { name: 'Old' })
  doc = createGroup(doc, { name: 'OldChild', parentId: idOf(doc, 'Old') })
  doc = setGroupArchived(doc, idOf(doc, 'Old'), true)
  return doc
}

const deepDoc = () => {
  let doc = emptyDoc()
  let parentId = null
  for (let index = 1; index <= 8; index += 1) {
    doc = createGroup(doc, { name: `D${index}`, parentId })
    parentId = idOf(doc, `D${index}`)
  }
  return doc
}

const rawGroup = (ref, name, parentId = null) => ({ ref, name, parentId })
const rawAssignment = (sessionId, target, confidence = 'high', reason = 'because') => ({
  sessionId,
  target,
  confidence,
  reason,
})
const normalize = (raw, { doc = fixtureDoc(), candidates = [], preset = '' } = {}) =>
  normalizeOrganizeOutput(raw, { doc, candidates, preset })
const warningCodes = (result) => result.warnings.map((warning) => warning.code)

test('foldWhitespace collapses all whitespace runs and trims', () => {
  assert.equal(foldWhitespace('  a \n\t b  '), 'a b')
  assert.equal(foldWhitespace('a\u00a0b'), 'a b')
  assert.equal(foldWhitespace(''), '')
  assert.equal(foldWhitespace(null), '')
  assert.equal(foldWhitespace(42), '')
})

test('isEligibleCandidate keeps top-level ungrouped non-archived sessions', () => {
  assert.equal(isEligibleCandidate({ origin: 'user' }), true)
  assert.equal(isEligibleCandidate({}), true)
  assert.equal(isEligibleCandidate({ origin: 'subagent' }), false)
  assert.equal(isEligibleCandidate({ origin: 'user', archived: true }), false)
  assert.equal(isEligibleCandidate({ origin: 'user', assigned: true }), false)
})

test('deriveUpdatedAt prefers the client hint and falls back to the official formula', () => {
  assert.equal(deriveUpdatedAt({ createdAt: 10, lastPromptAt: 20 }), 20)
  assert.equal(deriveUpdatedAt({ createdAt: 30, lastPromptAt: 20 }), 30)
  assert.equal(deriveUpdatedAt({ createdAt: 10, lastPromptAt: 20, hintedAt: 5 }), 5)
  assert.equal(deriveUpdatedAt({ hintedAt: 7 }), 7)
  assert.equal(deriveUpdatedAt({ hintedAt: -1, createdAt: 3, lastPromptAt: 9 }), 9)
  assert.equal(deriveUpdatedAt({}), 0)
  assert.equal(deriveUpdatedAt({ createdAt: 'x', lastPromptAt: Number.NaN }), 0)
})

test('timeBucketOf uses local calendar days, Monday weeks and calendar months', () => {
  const now = ts(2026, 10, 17, 12) // Tuesday 2026-11-17
  assert.deepEqual(TIME_BUCKETS, ['today', 'this-week', 'this-month', 'older'])
  assert.equal(timeBucketOf(ts(2026, 10, 17, 0, 0, 0), now), 'today')
  assert.equal(timeBucketOf(ts(2026, 10, 16, 23, 59, 59), now), 'this-week') // Monday
  assert.equal(timeBucketOf(ts(2026, 10, 16, 0, 0, 0), now), 'this-week')
  assert.equal(timeBucketOf(ts(2026, 10, 15, 23, 59, 59), now), 'this-month') // Sunday before
  assert.equal(timeBucketOf(ts(2026, 10, 2, 9), now), 'this-month')
  assert.equal(timeBucketOf(ts(2026, 9, 31, 23, 59, 59), now), 'older')
  assert.equal(timeBucketOf(Number.NaN, now), 'older')
  assert.equal(timeBucketOf(ts(2026, 10, 17), Number.NaN), 'older')

  // A Monday that falls in the previous month is still "this week".
  const crossing = ts(2026, 11, 1, 12) // Tuesday 2026-12-01, week starts Monday 11-30
  assert.equal(timeBucketOf(ts(2026, 10, 30, 10), crossing), 'this-week')
  assert.equal(timeBucketOf(ts(2026, 10, 29, 10), crossing), 'older')
})

test('buildTimeBuckets maps every session id and degrades invalid timestamps', () => {
  const now = ts(2026, 10, 17, 12)
  const buckets = buildTimeBuckets(
    { a: ts(2026, 10, 17, 9), b: ts(2026, 9, 1), c: 'nope', d: null },
    now,
  )
  assert.deepEqual(buckets, { a: 'today', b: 'older', c: 'older', d: 'older' })
  assert.deepEqual(buildTimeBuckets(null, now), {})
  assert.deepEqual(buildTimeBuckets([], now), {})
})

test('classifyCandidate applies blank first, then the two projection rows', () => {
  assert.deepEqual(
    classifyCandidate({ live: true, liveSnapshotFailed: true, blank: false }),
    { kind: 'unverified', reason: 'snapshot-failed' },
  )
  // blank === true wins over row contents.
  assert.deepEqual(
    classifyCandidate({ live: true, blank: true, hasOutlineRow: true, hasStatsRow: true, outlineTurns: 4, statsTurns: 4 }),
    { kind: 'empty', reason: 'blank' },
  )
  // blank === false is non-empty even with zero turns (in-progress session).
  assert.deepEqual(
    classifyCandidate({ live: true, blank: false, outlineTurns: 0, statsTurns: 0 }),
    { kind: 'candidate', reason: 'blank-false' },
  )
  assert.deepEqual(
    classifyCandidate({ live: true, blank: false, outlineTurns: 1, statsTurns: 0 }),
    { kind: 'candidate', reason: 'blank-false' },
  )
  // Only a title row would leave both row flags false.
  assert.deepEqual(
    classifyCandidate({ live: true }),
    { kind: 'unverified', reason: 'missing-projections' },
  )
  assert.deepEqual(
    classifyCandidate({ live: true, hasStatsRow: true, statsTurns: 0 }),
    { kind: 'empty', reason: 'empty-turns' },
  )
  assert.deepEqual(
    classifyCandidate({ live: true, hasOutlineRow: true, outlineTurns: 2 }),
    { kind: 'candidate', reason: 'turns' },
  )
  assert.deepEqual(
    classifyCandidate({ live: true, hasStatsRow: true, statsTurns: 3 }),
    { kind: 'candidate', reason: 'turns' },
  )
  assert.deepEqual(
    classifyCandidate({ live: false, blank: false, coldStat: { revision: 1, sizeBytes: 2 } }),
    { kind: 'candidate', reason: 'blank-false' },
  )
  assert.deepEqual(
    classifyCandidate({ live: false, blank: false }),
    { kind: 'unverified', reason: 'missing-stat' },
  )
  assert.deepEqual(
    classifyCandidate({ live: false, hasOutlineRow: true, outlineTurns: 2 }),
    { kind: 'unverified', reason: 'missing-stat' },
  )
  assert.deepEqual(
    classifyCandidate({ live: false, blank: true }),
    { kind: 'empty', reason: 'blank' },
  )
})

test('summarizeCounts derives candidates from eligibleTotal - unverified - empty', () => {
  const rows = [
    classifyCandidate({ live: true, blank: true }),
    classifyCandidate({ live: true, blank: false, outlineTurns: 1 }),
    classifyCandidate({ live: false, blank: false }),
    classifyCandidate({ live: true, blank: false }),
  ]
  assert.deepEqual(summarizeCounts(rows), { eligibleTotal: 4, candidates: 2, empty: 1, unverified: 1 })
  assert.deepEqual(summarizeCounts([]), { eligibleTotal: 0, candidates: 0, empty: 0, unverified: 0 })
  assert.deepEqual(summarizeCounts(null), { eligibleTotal: 0, candidates: 0, empty: 0, unverified: 0 })
  assert.deepEqual(summarizeCounts([null, 'candidate', 'empty', { kind: 'unverified' }]), {
    eligibleTotal: 4,
    candidates: 2,
    empty: 1,
    unverified: 1,
  })
})

test('runAvailable separates all-unverified from a legitimately empty run', () => {
  assert.deepEqual(
    runAvailable({ eligibleTotal: 5, candidates: 0, unverified: 3, empty: 2 }),
    { available: false, reason: 'no-projections' },
  )
  assert.deepEqual(
    runAvailable({ eligibleTotal: 3, candidates: 0, unverified: 0, empty: 3 }),
    { available: true },
  )
  assert.deepEqual(
    runAvailable({ eligibleTotal: 0, candidates: 0, unverified: 0, empty: 0 }),
    { available: true },
  )
  assert.deepEqual(
    runAvailable({ eligibleTotal: 4, candidates: 2, unverified: 1, empty: 1 }),
    { available: true },
  )
  assert.deepEqual(runAvailable(null), { available: true })
  assert.deepEqual(runAvailable({ eligibleTotal: 1 }), { available: true })
})

test('firstTextOf reads live state up to 600 chars and previews fall back to 50', () => {
  assert.deepEqual(firstTextOf({ live: true, rawFirstText: ' a  b ', outlinePrompt: 'preview' }), {
    text: 'a b',
    source: 'live-state',
    degraded: false,
  })
  const liveLong = firstTextOf({ live: true, rawFirstText: 'x'.repeat(700), outlinePrompt: 'p' })
  assert.equal(liveLong.text.length, 600)
  assert.equal(liveLong.source, 'live-state')
  assert.equal(liveLong.degraded, false)
  assert.deepEqual(firstTextOf({ live: true, rawFirstText: '   ', outlinePrompt: ' p  q ' }), {
    text: 'p q',
    source: 'preview',
    degraded: true,
  })
  assert.deepEqual(firstTextOf({ live: false, rawFirstText: 'ignored', outlinePrompt: 'cold' }), {
    text: 'cold',
    source: 'preview',
    degraded: true,
  })
  const coldLong = firstTextOf({ live: false, outlinePrompt: 'y'.repeat(60) })
  assert.equal(coldLong.text.length, 50)
  assert.deepEqual(firstTextOf({ live: true, rawFirstText: 42, outlinePrompt: null }), {
    text: '',
    source: 'preview',
    degraded: true,
  })
})

test('parseModelJson strips markdown fences and rejects non-object payloads', () => {
  assert.deepEqual(parseModelJson('{"a":1}'), { a: 1 })
  assert.deepEqual(parseModelJson('  {"a":1}  '), { a: 1 })
  assert.deepEqual(parseModelJson('```json\n{"a":1}\n```'), { a: 1 })
  assert.deepEqual(parseModelJson('```\n{"a":1}\n```'), { a: 1 })
  assert.deepEqual(parseModelJson('```JSON\r\n{"a":1}\r\n```'), { a: 1 })
  assert.throws(() => parseModelJson('not json'), /parse/)
  assert.throws(() => parseModelJson('```json\nnot json\n```'), /parse/)
  assert.throws(() => parseModelJson('[]'), /parse/)
  assert.throws(() => parseModelJson('null'), /parse/)
  assert.throws(() => parseModelJson(null), /parse/)
})

test('confidenceFlags selects high/medium and leaves low in the pending bucket', () => {
  assert.deepEqual(confidenceFlags({ confidence: 'high' }), { selected: true, pending: false })
  assert.deepEqual(confidenceFlags({ confidence: 'medium' }), { selected: true, pending: false })
  assert.deepEqual(confidenceFlags({ confidence: 'low' }), { selected: false, pending: true })
  assert.deepEqual(confidenceFlags({}), { selected: false, pending: true })
  assert.deepEqual(confidenceFlags({ confidence: 'HIGH' }), { selected: false, pending: true })
  assert.deepEqual(confidenceFlags('medium'), { selected: true, pending: false })
})

test('promptGroups carries only effective non-archived groups with paths', () => {
  const doc = fixtureDoc()
  const groups = promptGroups(doc)
  const names = groups.map((group) => group.name).sort()
  assert.deepEqual(names, ['Child', 'Ideas', 'Work'])
  const child = groups.find((group) => group.name === 'Child')
  assert.equal(child.path, 'Work / Child')
  const work = groups.find((group) => group.name === 'Work')
  assert.equal(work.path, 'Work')
  assert.equal(groups.some((group) => group.name === 'OldChild'), false)
  assert.deepEqual(promptGroups(emptyDoc()), [])
})

test('normalizeGroupName folds whitespace, strips controls and truncates at 80', () => {
  assert.equal(normalizeGroupName('  A \n\t B  '), 'A B')
  assert.equal(normalizeGroupName('A\u0001B'), 'AB')
  assert.equal(normalizeGroupName('x'.repeat(120)).length, 80)
  assert.equal(normalizeGroupName('   '), '')
  assert.equal(normalizeGroupName(null), '')
})

test('legalizeParents drops archived, unknown, deep and self-referential parents', () => {
  const doc = fixtureDoc()
  const workId = idOf(doc, 'Work')
  const oldId = idOf(doc, 'Old')
  const deep = deepDoc()
  const deepId = idOf(deep, 'D8')

  const valid = legalizeParents([{ ref: 'n1', name: 'X', parentId: workId }], doc)
  assert.equal(valid.groups[0].parentId, workId)
  assert.deepEqual(valid.warnings, [])

  const archived = legalizeParents([{ ref: 'n1', name: 'X', parentId: oldId }], doc)
  assert.equal(archived.groups[0].parentId, null)
  assert.deepEqual(warningCodes(archived), ['archived-skip'])

  const unknown = legalizeParents([{ ref: 'n1', name: 'X', parentId: 'ghost' }], doc)
  assert.equal(unknown.groups[0].parentId, null)
  assert.deepEqual(warningCodes(unknown), ['parent-repaired'])

  const deepParent = legalizeParents([{ ref: 'n1', name: 'X', parentId: deepId }], deep)
  assert.equal(deepParent.groups[0].parentId, null)
  assert.deepEqual(warningCodes(deepParent), ['parent-repaired'])

  const root = legalizeParents([{ ref: 'n1', name: 'X' }], doc)
  assert.equal(root.groups[0].parentId, null)
  assert.deepEqual(root.warnings, [])
})

test('mergeDuplicateGroups merges same-name new groups and non-archived doc groups', () => {
  const doc = fixtureDoc()
  const workId = idOf(doc, 'Work')

  const newGroups = mergeDuplicateGroups(
    [{ ref: 'n1', name: ' Same ' }, { ref: 'n2', name: 'Same' }, { ref: 'n3', name: 'Other' }],
    doc,
  )
  assert.deepEqual(newGroups.groups.map((group) => group.ref), ['n1', 'n3'])
  assert.equal(newGroups.remap.n2, 'n1')
  assert.deepEqual(warningCodes(newGroups), ['merged-duplicate'])

  const intoDoc = mergeDuplicateGroups([{ ref: 'n1', name: 'Work' }], doc)
  assert.deepEqual(intoDoc.groups, [])
  assert.equal(intoDoc.remap.n1, workId)
  assert.deepEqual(warningCodes(intoDoc), ['merged-duplicate'])

  // Same name but only archived doc groups: keep it as a new group.
  const archivedName = mergeDuplicateGroups([{ ref: 'n1', name: 'Old' }], doc)
  assert.deepEqual(archivedName.groups.map((group) => group.ref), ['n1'])
  assert.deepEqual(warningCodes(archivedName), ['archived-skip'])

  const plain = mergeDuplicateGroups([{ ref: 'n1', name: 'Fresh' }], doc)
  assert.equal(plain.groups.length, 1)
  assert.deepEqual(plain.remap, {})
  assert.deepEqual(plain.warnings, [])
})

test('normalizeOrganizeOutput resolves new groups, existing targets and parents', () => {
  const doc = fixtureDoc()
  const workId = idOf(doc, 'Work')
  const ideasId = idOf(doc, 'Ideas')
  const result = normalize(
    {
      groups: [rawGroup('n1', 'Projects'), rawGroup('n2', 'Ideas Two', workId)],
      assignments: [
        rawAssignment('s1', 'n1', 'high'),
        rawAssignment('s2', 'n2', 'medium'),
        rawAssignment('s3', ideasId, 'low'),
      ],
      unassigned: [],
    },
    { doc, candidates: ['s1', 's2', 's3'] },
  )
  assert.deepEqual(result.groups, [
    { ref: 'n1', name: 'Projects', parentId: null, sessionIds: ['s1'] },
    { ref: 'n2', name: 'Ideas Two', parentId: workId, sessionIds: ['s2'] },
  ])
  assert.deepEqual(result.assignments, [
    { sessionId: 's1', target: { kind: 'new', ref: 'n1' }, confidence: 'high', reason: 'because' },
    { sessionId: 's2', target: { kind: 'new', ref: 'n2' }, confidence: 'medium', reason: 'because' },
    { sessionId: 's3', target: { kind: 'existing', id: ideasId }, confidence: 'low', reason: 'because' },
  ])
  assert.deepEqual(result.unassigned, [])
  assert.deepEqual(result.warnings, [])
})

test('normalizeOrganizeOutput resolves a unique group name or path target', () => {
  const doc = fixtureDoc()
  const childId = idOf(doc, 'Child')
  const byPath = normalize(
    { groups: [], assignments: [rawAssignment('s1', 'Work / Child', 'high')] },
    { doc, candidates: ['s1'] },
  )
  assert.deepEqual(byPath.assignments, [
    { sessionId: 's1', target: { kind: 'existing', id: childId }, confidence: 'high', reason: 'because' },
  ])
  assert.deepEqual(byPath.unassigned, [])

  const byName = normalize(
    { groups: [], assignments: [rawAssignment('s1', 'Ideas', 'medium')] },
    { doc, candidates: ['s1'] },
  )
  assert.equal(byName.assignments[0].target.id, idOf(doc, 'Ideas'))
})

test('existing root and child path aliases stay distinct at the group-name cap', () => {
  const rootName = 'a'.repeat(79)
  const withRoot = createGroup(emptyDoc(), { name: rootName }, 'g-root')
  const doc = createGroup(withRoot, { name: 'Child', parentId: 'g-root' }, 'g-child')
  const candidates = ['path', 'name', 'explicit']
  const result = normalize({ assignments: [
    rawAssignment('path', rootName + ' / Child'),
    rawAssignment('name', rootName),
    rawAssignment('explicit', 'g-child'),
  ] }, { doc, candidates })
  assert.deepEqual(result.assignments.map(({ sessionId, target }) => [sessionId, target]), [
    ['path', { kind: 'existing', id: 'g-child' }],
    ['name', { kind: 'existing', id: 'g-root' }],
    ['explicit', { kind: 'existing', id: 'g-child' }],
  ])
  assert.deepEqual(result.unassigned, [])
  assert.deepEqual(result.warnings, [])
})

test('normalizeOrganizeOutput repairs parents (new ref, invented id, archived, too deep)', () => {
  const doc = fixtureDoc()
  const oldId = idOf(doc, 'Old')
  const repaired = normalize(
    {
      groups: [rawGroup('n1', 'A', 'n2'), rawGroup('n2', 'B', 'ghost')],
      assignments: [rawAssignment('s1', 'n1'), rawAssignment('s2', 'n2')],
    },
    { doc, candidates: ['s1', 's2'] },
  )
  assert.deepEqual(repaired.groups.map((group) => group.parentId), [null, null])
  assert.equal(warningCodes(repaired).filter((code) => code === 'parent-repaired').length, 1)
  assert.equal(warningCodes(repaired).includes('unknown-parent'), true)

  const archived = normalize(
    { groups: [rawGroup('n1', 'X', oldId)], assignments: [rawAssignment('s1', 'n1')] },
    { doc, candidates: ['s1'] },
  )
  assert.equal(archived.groups[0].parentId, null)
  assert.equal(warningCodes(archived).includes('archived-skip'), true)

  const deep = deepDoc()
  const deepId = idOf(deep, 'D8')
  const tooDeep = normalize(
    { groups: [rawGroup('n1', 'X', deepId)], assignments: [rawAssignment('s1', 'n1')] },
    { doc: deep, candidates: ['s1'] },
  )
  assert.equal(tooDeep.groups[0].parentId, null)
  assert.equal(warningCodes(tooDeep).includes('parent-repaired'), true)
})

test('normalizeOrganizeOutput normalizes names, drops empty names and unassigns their sessions', () => {
  const result = normalize(
    {
      groups: [
        rawGroup('n1', '   '),
        rawGroup('n2', '  Alpha \n Beta '),
        rawGroup('n3', 'Ctrl\u0001Name'),
        rawGroup('n4', 'x'.repeat(120)),
      ],
      assignments: [
        rawAssignment('s1', 'n1'),
        rawAssignment('s2', 'n2'),
        rawAssignment('s3', 'n3'),
        rawAssignment('s4', 'n4'),
      ],
    },
    { candidates: ['s1', 's2', 's3', 's4'] },
  )
  assert.deepEqual(
    result.groups.map((group) => [group.ref, group.name, group.sessionIds]),
    [
      ['n2', 'Alpha Beta', ['s2']],
      ['n3', 'CtrlName', ['s3']],
      ['n4', 'x'.repeat(80), ['s4']],
    ],
  )
  assert.deepEqual(result.unassigned, [{ sessionId: 's1', reason: 'invalid-group' }])
  assert.equal(warningCodes(result).filter((code) => code === 'empty-group-dropped').length, 1)
})

test('normalizeOrganizeOutput merges duplicate names and remaps their assignments', () => {
  const doc = fixtureDoc()
  const workId = idOf(doc, 'Work')

  const duplicateNew = normalize(
    {
      groups: [rawGroup('n1', 'Same'), rawGroup('n2', ' Same ')],
      assignments: [rawAssignment('s1', 'n1'), rawAssignment('s2', 'n2')],
    },
    { doc, candidates: ['s1', 's2'] },
  )
  assert.deepEqual(duplicateNew.groups, [
    { ref: 'n1', name: 'Same', parentId: null, sessionIds: ['s1', 's2'] },
  ])
  assert.deepEqual(duplicateNew.assignments[1].target, { kind: 'new', ref: 'n1' })
  assert.equal(warningCodes(duplicateNew).includes('merged-duplicate'), true)

  const intoExisting = normalize(
    { groups: [rawGroup('n1', ' Work ')], assignments: [rawAssignment('s1', 'n1')] },
    { doc, candidates: ['s1'] },
  )
  assert.deepEqual(intoExisting.groups, [])
  assert.deepEqual(intoExisting.assignments, [
    { sessionId: 's1', target: { kind: 'existing', id: workId }, confidence: 'high', reason: 'because' },
  ])
  assert.equal(warningCodes(intoExisting).includes('merged-duplicate'), true)

  const archivedName = normalize(
    { groups: [rawGroup('n1', 'Old')], assignments: [rawAssignment('s1', 'n1')] },
    { doc, candidates: ['s1'] },
  )
  assert.deepEqual(archivedName.groups, [{ ref: 'n1', name: 'Old', parentId: null, sessionIds: ['s1'] }])
  assert.equal(warningCodes(archivedName).includes('archived-skip'), true)
  assert.equal(warningCodes(archivedName).includes('merged-duplicate'), false)
})

test('normalizeOrganizeOutput drops new groups under existing-only and unassigns them', () => {
  const doc = fixtureDoc()
  const workId = idOf(doc, 'Work')
  const result = normalize(
    {
      groups: [rawGroup('n1', 'New')],
      assignments: [rawAssignment('s1', 'n1'), rawAssignment('s2', workId)],
    },
    { doc, candidates: ['s1', 's2'], preset: 'existing-only' },
  )
  assert.deepEqual(result.groups, [])
  assert.deepEqual(result.assignments, [
    { sessionId: 's2', target: { kind: 'existing', id: workId }, confidence: 'high', reason: 'because' },
  ])
  assert.deepEqual(result.unassigned, [{ sessionId: 's1', reason: 'existing-only' }])
  assert.equal(warningCodes(result).includes('invalid-target'), true)
})

test('normalizeOrganizeOutput filters unknown and duplicate assignments and fills missing ones', () => {
  const result = normalize(
    {
      groups: [rawGroup('n1', 'A'), rawGroup('n2', 'B')],
      assignments: [
        rawAssignment('s1', 'n1'),
        rawAssignment('s1', 'n2'),
        rawAssignment('ghost', 'n1'),
      ],
      unassigned: [{ sessionId: 's2', reason: 'later' }],
    },
    { candidates: ['s1', 's2', 's3'] },
  )
  assert.deepEqual(result.assignments, [
    { sessionId: 's1', target: { kind: 'new', ref: 'n1' }, confidence: 'high', reason: 'because' },
  ])
  assert.deepEqual(result.groups, [{ ref: 'n1', name: 'A', parentId: null, sessionIds: ['s1'] }])
  assert.deepEqual(result.unassigned, [
    { sessionId: 's2', reason: 'later' },
    { sessionId: 's3', reason: 'missing' },
  ])
  const codes = warningCodes(result)
  assert.equal(codes.includes('unknown-session'), true)
  assert.equal(codes.includes('duplicate-assignment'), true)
  assert.equal(codes.includes('empty-group-dropped'), true)
  assert.equal(codes.includes('missing-assignment'), true)
})

test('normalizeOrganizeOutput rejects invalid targets and drops the emptied group', () => {
  const result = normalize(
    { groups: [rawGroup('n1', 'A')], assignments: [rawAssignment('s1', 'nope')] },
    { candidates: ['s1'] },
  )
  assert.deepEqual(result.assignments, [])
  assert.deepEqual(result.groups, [])
  assert.deepEqual(result.unassigned, [{ sessionId: 's1', reason: 'invalid-target' }])
  const codes = warningCodes(result)
  assert.equal(codes.includes('invalid-target'), true)
  assert.equal(codes.includes('empty-group-dropped'), true)
})

test('normalizeOrganizeOutput drops empty new groups and validates unassigned entries', () => {
  const result = normalize(
    {
      groups: [rawGroup('n1', 'A'), rawGroup('n2', 'B')],
      assignments: [rawAssignment('s1', 'n1')],
      unassigned: [
        { sessionId: 'ghost', reason: 'x' },
        { sessionId: 's1', reason: 'also' },
        { sessionId: 's2', reason: '  spaced  reason  ' },
      ],
    },
    { candidates: ['s1', 's2'] },
  )
  assert.deepEqual(result.groups, [{ ref: 'n1', name: 'A', parentId: null, sessionIds: ['s1'] }])
  assert.deepEqual(result.unassigned, [{ sessionId: 's2', reason: 'spaced reason' }])
  const codes = warningCodes(result)
  assert.equal(codes.includes('empty-group-dropped'), true)
  assert.equal(codes.includes('unknown-session'), true)
  assert.equal(codes.includes('duplicate-assignment'), true)
})

test('normalizeOrganizeOutput normalizes confidence and truncates reasons', () => {
  const result = normalize(
    {
      groups: [rawGroup('n1', 'A')],
      assignments: [
        rawAssignment('s1', 'n1', 'HIGH', 'r'.repeat(200)),
        { sessionId: 's2', target: 'n1', reason: '' },
      ],
    },
    { candidates: ['s1', 's2'] },
  )
  assert.equal(result.assignments[0].confidence, 'low')
  assert.equal(result.assignments[0].reason.length, 120)
  assert.equal(result.assignments[1].confidence, 'low')
  assert.equal(result.assignments[1].reason, '')
})

test('normalizeOrganizeOutput accepts candidate Sets and {id} rows', () => {
  const doc = fixtureDoc()
  const result = normalizeOrganizeOutput(
    {
      groups: [rawGroup('n1', 'A')],
      assignments: [rawAssignment('s1', 'n1'), rawAssignment('s2', 'n1')],
    },
    { doc, candidates: new Set(['s1', { id: 's2' }, '', { id: '' }, 42]) },
  )
  assert.deepEqual(result.groups, [{ ref: 'n1', name: 'A', parentId: null, sessionIds: ['s1', 's2'] }])
})

test('normalizeOrganizeOutput defaults malformed raw containers', () => {
  assert.deepEqual(normalizeOrganizeOutput(null, {}), {
    groups: [],
    assignments: [],
    unassigned: [],
    warnings: [],
  })
  assert.deepEqual(normalizeOrganizeOutput({ groups: 'x', assignments: 7, unassigned: {} }, {}), {
    groups: [],
    assignments: [],
    unassigned: [],
    warnings: [],
  })
})

test('normalizeOrganizeOutput ignores malformed rows, duplicate refs and duplicate unassigned ids', () => {
  const doc = fixtureDoc()
  const result = normalizeOrganizeOutput(
    {
      groups: [
        null,
        42,
        { ref: 7, name: 'A' },
        { ref: '', name: 'B' },
        { ref: 'n1', name: 'One' },
        { ref: 'n1', name: 'Two' },
      ],
      assignments: [null, 42, { sessionId: 's1', target: 'n1' }, { sessionId: 's3', target: 42 }],
      unassigned: [null, 42, { sessionId: 's2', reason: '' }, { sessionId: 's2', reason: 'again' }],
    },
    { doc, candidates: ['s1', 's2', 's3'] },
  )
  assert.deepEqual(result.groups, [{ ref: 'n1', name: 'One', parentId: null, sessionIds: ['s1'] }])
  assert.deepEqual(result.unassigned, [
    { sessionId: 's3', reason: 'invalid-target' },
    { sessionId: 's2', reason: 'unassigned' },
  ])
  assert.equal(warningCodes(result).filter((code) => code === 'merged-duplicate').length, 1)
  assert.equal(result.warnings.some((warning) => warning.sessionId === 's3'), true)
})

test('normalizeOrganizeOutput lets a later valid assignment clear an earlier rejection', () => {
  const doc = fixtureDoc()
  const result = normalizeOrganizeOutput(
    {
      groups: [rawGroup('n1', 'A')],
      assignments: [
        { sessionId: 's1', target: 'ghost' },
        { sessionId: 's1', target: 'n1' },
      ],
    },
    { doc, candidates: ['s1'] },
  )
  assert.deepEqual(result.unassigned, [])
  assert.deepEqual(result.assignments.map((assignment) => assignment.sessionId), ['s1'])
  assert.deepEqual(result.groups[0].sessionIds, ['s1'])
})

test('promptGroups tolerates malformed rows and dangling parents', () => {
  const doc = {
    groups: [
      { id: 'g1', name: 'A', parentId: 'ghost', sessionIds: [] },
      { id: '', name: 'B', parentId: null, sessionIds: [] },
      null,
    ],
  }
  assert.deepEqual(promptGroups(doc), [
    { id: 'g1', name: 'A', path: 'A', depth: 1, childCount: 0, sessionCount: 0 },
  ])
})

test('promptGroups emits structural depth, childCount and sessionCount while excluding archived subtrees', () => {
  const doc = {
    groups: [
      { id: 'root', name: 'Project', parentId: null, sessionIds: [] },
      { id: 'stage-a', name: 'Design', parentId: 'root', sessionIds: ['s1', 's2'] },
      { id: 'leaf', name: 'Auth', parentId: 'stage-a', sessionIds: ['s3'] },
      { id: 'stage-arch', name: 'Archived Stage', parentId: 'root', archived: true, sessionIds: ['s4'] },
      { id: 'arch-child', name: 'Hidden Leaf', parentId: 'stage-arch', sessionIds: ['s5'] },
      { id: 'no-sessions', name: 'Sparse', parentId: 'root' },
    ],
  }
  assert.deepEqual(promptGroups(doc), [
    { id: 'root', name: 'Project', path: 'Project', depth: 1, childCount: 2, sessionCount: 0 },
    { id: 'stage-a', name: 'Design', path: 'Project / Design', depth: 2, childCount: 1, sessionCount: 2 },
    { id: 'leaf', name: 'Auth', path: 'Project / Design / Auth', depth: 3, childCount: 0, sessionCount: 1 },
    { id: 'no-sessions', name: 'Sparse', path: 'Project / Sparse', depth: 2, childCount: 0, sessionCount: 0 },
  ])
})

test('promptGroups excludes self-loops from childCount and terminates safely on two-node cycles', () => {
  const doc = {
    groups: [
      { id: 'self', name: 'Loop', parentId: 'self', sessionIds: ['s1'] },
      { id: 'self-child', name: 'Child', parentId: 'self', sessionIds: [] },
      { id: 'cyc-a', name: 'Alpha', parentId: 'cyc-b', sessionIds: ['s2', 's3'] },
      { id: 'cyc-b', name: 'Beta', parentId: 'cyc-a', sessionIds: [] },
    ],
  }
  assert.deepEqual(promptGroups(doc), [
    { id: 'self', name: 'Loop', path: 'Loop', depth: 1, childCount: 1, sessionCount: 1 },
    { id: 'self-child', name: 'Child', path: 'Loop / Child', depth: 2, childCount: 0, sessionCount: 0 },
    { id: 'cyc-a', name: 'Alpha', path: 'Beta / Alpha', depth: 2, childCount: 1, sessionCount: 2 },
    { id: 'cyc-b', name: 'Beta', path: 'Alpha / Beta', depth: 2, childCount: 1, sessionCount: 0 },
  ])
})

test('legalizeParents tolerates non-array input and groups without refs', () => {
  assert.deepEqual(legalizeParents(null, fixtureDoc()), { groups: [], warnings: [] })
  const result = legalizeParents([null, { name: 'X' }], fixtureDoc())
  assert.equal(result.groups[0].parentId, null)
  assert.equal(result.groups[1].parentId, null)
  assert.equal(result.groups[1].ref, undefined)
  assert.deepEqual(result.warnings, [])
})

test('mergeDuplicateGroups tolerates malformed rows and falls back to the first same-name group', () => {
  assert.deepEqual(mergeDuplicateGroups(null, fixtureDoc()), { groups: [], remap: {}, warnings: [] })
  const doc = fixtureDoc()
  const malformed = mergeDuplicateGroups(
    [null, 42, { ref: 7 }, { ref: '' }, { ref: 'n1', name: 'A' }, { ref: 'n1', name: 'B' }],
    doc,
  )
  assert.deepEqual(malformed.groups.map((group) => group.name), ['A'])
  assert.equal(malformed.warnings.filter((warning) => warning.code === 'merged-duplicate').length, 1)

  // Same name as a non-archived group but a different parent: merge into the
  // first same-name group in doc order.
  const ideasId = idOf(doc, 'Ideas')
  const fallback = mergeDuplicateGroups([{ ref: 'n1', name: 'Work', parentId: ideasId }], doc)
  assert.deepEqual(fallback.groups, [])
  assert.equal(fallback.remap.n1, idOf(doc, 'Work'))
})

test('mergeDuplicateGroups and normalizeOrganizeOutput safely handle prototype-key refs such as __proto__ and toString', () => {
  const doc = fixtureDoc()
  const merged = mergeDuplicateGroups(
    [
      { ref: 'n1', name: 'Topic', parentId: null },
      { ref: '__proto__', name: 'Topic', parentId: null },
      { ref: 'toString', name: 'Work', parentId: null },
    ],
    doc,
  )
  assert.equal(Object.getPrototypeOf(merged.remap), Object.prototype)
  assert.equal(Object.hasOwn(merged.remap, '__proto__'), true)
  assert.equal(merged.remap['__proto__'], 'n1')
  assert.equal(merged.remap.toString, idOf(doc, 'Work'))
  assert.equal(({}).n1, undefined, 'Object.prototype must never be polluted')

  const plan = normalizeOrganizeOutput(
    {
      groups: [
        { ref: 'n1', name: 'Topic', parentId: null },
        { ref: '__proto__', name: 'Topic', parentId: null },
        { ref: 'constructor', name: 'Unique', parentId: null },
      ],
      assignments: [
        { sessionId: 's1', target: '__proto__', confidence: 'high', reason: 'dup' },
        { sessionId: 's2', target: 'constructor', confidence: 'high', reason: 'own' },
      ],
      unassigned: [],
    },
    { doc, candidates: ['s1', 's2'] },
  )
  assert.deepEqual(
    plan.assignments.find((entry) => entry.sessionId === 's1')?.target,
    { kind: 'new', ref: 'n1' },
  )
  assert.deepEqual(
    plan.assignments.find((entry) => entry.sessionId === 's2')?.target,
    { kind: 'new', ref: 'constructor' },
  )
})
