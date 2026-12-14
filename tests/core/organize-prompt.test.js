import assert from 'node:assert/strict'
import test from 'node:test'
import {
  FIRST_TEXT_LIMIT,
  ORGANIZE_LIMITS,
  OUTLINE_PROMPT_LIMIT,
  OUTLINE_RESPONSE_LIMIT,
} from '../../src/core/organize-limits.js'
import {
  QUICK_SYSTEM_PROMPT,
  SUMMARY_SYSTEM_PROMPT,
  buildClusterInput,
  buildQuickInput,
  buildSummaryInput,
  clusterEntryId,
  logicForBatch,
  mergeClusterOutputs,
  nonEmptyGroupId,
  workspaceBuckets,
} from '../../src/core/organize-prompt.js'

const sampleDoc = () => ({
  version: 1,
  revision: 7,
  groups: [
    { id: 'g-root', name: 'Platform', parentId: null, sessionIds: [] },
    { id: 'g-mid', name: 'Backend', parentId: 'g-root', sessionIds: ['s-old-1', 's-old-2'] },
    { id: 'g-leaf', name: 'Auth', parentId: 'g-mid', sessionIds: ['s-old-3'] },
    { id: 'g-frozen', name: 'Archived', parentId: 'g-root', archived: true, sessionIds: ['s-arch-1'] },
    { id: 'g-frozen-child', name: 'Archived Child', parentId: 'g-frozen', sessionIds: ['s-arch-2'] },
  ],
  ungrouped: [],
})

test('system prompts carry hierarchy and objective-stage contracts without hardcoded Chinese labels', () => {
  assert.match(QUICK_SYSTEM_PROMPT, /container parent \(childCount > 0, sessionCount === 0\)/)
  assert.match(QUICK_SYSTEM_PROMPT, /Reply with ONE JSON object, no markdown, no prose\./)
  assert.match(SUMMARY_SYSTEM_PROMPT, /"stage":"objective phase: design, in-progress, done, blocked, or empty"/)
  assert.equal(/[\u4e00-\u9fff]/.test(QUICK_SYSTEM_PROMPT), false)
  assert.equal(/[\u4e00-\u9fff]/.test(SUMMARY_SYSTEM_PROMPT), false)
})

test('buildQuickInput encodes hierarchy topology, logic defaults, timeBuckets, and conditional reorganizeRule', () => {
  const ungrouped = JSON.parse(buildQuickInput({
    doc: sampleDoc(),
    candidates: [
      { id: 's-1', title: 'Fix token refresh', cwd: '/repo/api', updatedAt: 100, groupId: '' },
      { id: 's-2', updatedAt: Number.NaN },
    ],
    logic: { preset: 'time', text: '', timeBuckets: { 's-1': 'today', 's-2': 'older' } },
  }))

  assert.equal(ungrouped.version, 1)
  assert.deepEqual(ungrouped.limits, { maxNewGroups: ORGANIZE_LIMITS.MAX_NEW_GROUPS })
  assert.deepEqual(ungrouped.logic, { preset: 'time', text: '', timeBuckets: { 's-1': 'today', 's-2': 'older' } })
  assert.equal(Object.hasOwn(ungrouped, 'reorganizeRule'), false)
  assert.deepEqual(ungrouped.groups, [
    { id: 'g-root', name: 'Platform', path: 'Platform', depth: 1, childCount: 1, sessionCount: 0 },
    { id: 'g-mid', name: 'Backend', path: 'Platform / Backend', depth: 2, childCount: 1, sessionCount: 2 },
    { id: 'g-leaf', name: 'Auth', path: 'Platform / Backend / Auth', depth: 3, childCount: 0, sessionCount: 1 },
  ])
  assert.deepEqual(ungrouped.sessions, [
    { id: 's-1', title: 'Fix token refresh', cwd: '/repo/api', updatedAt: 100 },
    { id: 's-2', title: null, cwd: null, updatedAt: 0 },
  ])

  const grouped = JSON.parse(buildQuickInput({
    groups: [{ id: 'g-leaf', name: 'Auth', path: 'Platform / Backend / Auth', depth: 3, childCount: 0, sessionCount: 1 }],
    candidates: [
      { id: 's-3', title: 'Move me', cwd: '/repo/api', updatedAt: 200, groupId: 'g-leaf' },
    ],
  }))
  assert.deepEqual(grouped.logic, { preset: '', text: '' })
  assert.match(grouped.reorganizeRule, /currentGroupId/)
  assert.deepEqual(grouped.sessions, [
    { id: 's-3', title: 'Move me', cwd: '/repo/api', updatedAt: 200, currentGroupId: 'g-leaf' },
  ])
})

test('buildSummaryInput clamps excerpts safely across Unicode code points and respects turn limits', () => {
  const astral = '🚀'.repeat(FIRST_TEXT_LIMIT + 20)
  const payload = JSON.parse(buildSummaryInput({
    id: 's-sum',
    title: 'Investigate startup',
    cwd: '/work/app',
    turns: 4,
    steps: 12,
    firstText: astral,
    outlineHead: { prompt: 'p'.repeat(OUTLINE_PROMPT_LIMIT + 10), response: 'r'.repeat(OUTLINE_RESPONSE_LIMIT + 10) },
    outlineTail: { prompt: 'tail-p', response: 'tail-r' },
  }))

  assert.equal(payload.id, 's-sum')
  assert.equal(payload.turns, 4)
  assert.equal(payload.steps, 12)
  assert.equal([...payload.first].length, FIRST_TEXT_LIMIT)
  assert.equal(payload.head.prompt.length, OUTLINE_PROMPT_LIMIT)
  assert.equal(payload.head.response.length, OUTLINE_RESPONSE_LIMIT)
  assert.deepEqual(payload.tail, { prompt: 'tail-p', response: 'tail-r' })

  const narrowed = JSON.parse(buildSummaryInput({
    id: 's-small',
    turns: Infinity,
    steps: null,
    firstText: 'abcdef',
    outlineHead: { prompt: 'abcdefghij', response: '0123456789' },
    outlineTail: null,
  }, 5))
  assert.deepEqual(narrowed, {
    id: 's-small',
    title: null,
    cwd: null,
    turns: 0,
    steps: 0,
    first: 'abcde',
    head: { prompt: 'abcde', response: '01234' },
    tail: null,
  })
})

test('buildClusterInput resolves sessionId/id, clamps topics to 4 strings, and emits hierarchy + reorganizeRule', () => {
  assert.equal(nonEmptyGroupId('g-1'), 'g-1')
  assert.equal(nonEmptyGroupId(''), null)
  assert.equal(nonEmptyGroupId(null), null)
  assert.equal(clusterEntryId({ id: 'est-1', sessionId: 'sum-1' }), 'est-1')
  assert.equal(clusterEntryId({ sessionId: 'sum-2' }), 'sum-2')

  const payload = JSON.parse(buildClusterInput({
    doc: sampleDoc(),
    logic: { preset: 'project', text: 'Group by repo and stage' },
    entries: [
      {
        sessionId: 's-10',
        title: 'Build parser',
        cwd: '/repo/core',
        updatedAt: 500,
        groupId: 'g-mid',
        summary: 'Implemented streaming parser',
        project: 'core',
        stage: 'done',
        topics: ['parser', 42, 'ast', 'lexer', 'tests', 'overflow'],
        workItem: 'parser-v2',
      },
      {
        id: 's-11',
        summary: 123,
        topics: 'not-an-array',
      },
    ],
  }))

  assert.equal(payload.groups.length, 3)
  assert.match(payload.reorganizeRule, /currentGroupId/)
  assert.deepEqual(payload.sessions, [
    {
      id: 's-10',
      title: 'Build parser',
      cwd: '/repo/core',
      updatedAt: 500,
      currentGroupId: 'g-mid',
      summary: 'Implemented streaming parser',
      project: 'core',
      stage: 'done',
      topics: ['parser', 'ast', 'lexer', 'tests'],
      workItem: 'parser-v2',
    },
    {
      id: 's-11',
      title: null,
      cwd: null,
      updatedAt: 0,
      summary: '',
      project: '',
      stage: '',
      topics: [],
      workItem: '',
    },
  ])
})

test('workspaceBuckets groups entries by cwd in first-seen order without mutating input', () => {
  const entries = [
    { id: 's1', cwd: '/b' },
    { id: 's2', cwd: '/a' },
    { id: 's3', cwd: '/b' },
    { id: 's4', cwd: null },
    { id: 's5' },
    { id: 's6', cwd: '/a' },
  ]
  const buckets = [...workspaceBuckets(entries)].map((bucket) => bucket.map((entry) => entry.id))
  assert.deepEqual(buckets, [
    ['s1', 's3'],
    ['s2', 's6'],
    ['s4', 's5'],
  ])
})

test('logicForBatch narrows timeBuckets to batch IDs only when scoped and ignores prototype keys', () => {
  const logic = {
    preset: 'time',
    text: '',
    timeBuckets: { 's1': 'today', 's2': 'this-week', 's3': 'older' },
  }
  assert.equal(logicForBatch(logic, [{ id: 's1' }], (e) => e.id, false), logic)
  const noBuckets = { preset: 'topic', text: 'by topic' }
  assert.equal(logicForBatch(noBuckets, [{ id: 's1' }], (e) => e.id, true), noBuckets)

  const narrowed = logicForBatch(
    logic,
    [{ id: 's2' }, { id: 'toString' }, { id: 'missing' }, { id: 's1' }],
    (e) => e.id,
    true,
  )
  assert.deepEqual(narrowed, {
    preset: 'time',
    text: '',
    timeBuckets: { s2: 'this-week', s1: 'today' },
  })
})

test('mergeClusterOutputs (unscoped) deduplicates same name/parent across batches and remaps targets', () => {
  const single = mergeClusterOutputs([
    {
      groups: [{ ref: 'n1', name: 'Core', parentId: null, reason: 'main repo' }],
      assignments: [{ sessionId: 's1', target: 'n1', confidence: 'high' }],
      unassigned: [],
    },
  ])
  assert.deepEqual(single.warnings, [])
  assert.deepEqual(single.groups, [{ ref: 'c0:n1', name: 'Core', parentId: null, reason: 'main repo' }])
  assert.deepEqual(single.assignments, [{ sessionId: 's1', target: 'c0:n1', confidence: 'high' }])

  const merged = mergeClusterOutputs([
    {
      groups: [
        { ref: 'a', name: '  Backend ', parentId: null },
        { ref: 'b', name: 'API', parentId: 'a' },
        { ref: '', name: 'Ignored' },
        null,
      ],
      assignments: [{ sessionId: 's1', target: 'b', confidence: 'high' }],
      unassigned: [{ sessionId: 's2', reason: 'unclear' }],
    },
    {
      groups: [
        { ref: 'x', name: 'Backend\t', parentId: null },
        { ref: 'y', name: 'Backend', parentId: 'g-existing' },
      ],
      assignments: [
        { sessionId: 's3', target: 'x', confidence: 'medium' },
        { sessionId: 's4', target: 'y', confidence: 'high' },
      ],
      unassigned: [],
    },
  ])

  assert.deepEqual(merged.warnings, [
    { code: 'merged-chunk' },
    { code: 'merged-duplicate', ref: 'x' },
  ])
  assert.deepEqual(merged.groups, [
    { ref: 'c0:a', name: '  Backend ', parentId: null },
    { ref: 'c0:b', name: 'API', parentId: 'c0:a' },
    { ref: 'c1:y', name: 'Backend', parentId: 'g-existing' },
  ])
  assert.deepEqual(merged.assignments, [
    { sessionId: 's1', target: 'c0:b', confidence: 'high' },
    { sessionId: 's3', target: 'c0:a', confidence: 'medium' },
    { sessionId: 's4', target: 'c1:y', confidence: 'high' },
  ])
  assert.deepEqual(merged.unassigned, [{ sessionId: 's2', reason: 'unclear' }])
})

test('mergeClusterOutputs (scoped) avoids ref collisions, keeps existing parentIds, and drops foreign sessions', () => {
  const merged = mergeClusterOutputs(
    [
      {
        groups: [
          { ref: ' g-exist ', name: 'Shadows Existing', parentId: 'g-exist' },
          { ref: 'g-exist', name: 'Dup Within Batch', parentId: null },
          { ref: 'child', name: 'Child', parentId: ' g-exist ' },
        ],
        assignments: [
          { sessionId: 's1', target: ' g-exist ', confidence: 'high' },
          { sessionId: 's-foreign', target: 'c1', confidence: 'low' },
        ],
        unassigned: [
          { sessionId: 's2', reason: 'ambiguous' },
          { sessionId: 's-foreign-2', reason: 'bad' },
        ],
      },
      {
        groups: [{ ref: 'n1', name: 'Batch 2 Group', parentId: 'c0' }],
        assignments: [{ sessionId: 's3', target: 'n1', confidence: 'high' }],
        unassigned: [],
      },
    ],
    {
      sessionIdsByBatch: [['s1', 's2'], ['s3']],
      existingGroups: [{ id: 'g-exist' }, { id: 'c2' }],
    },
  )

  // c0 (raw parentId in batch 2), c1 (raw target in batch 1), and c2 (existing group) are reserved.
  assert.deepEqual(merged.groups, [
    { ref: 'c3', name: 'Shadows Existing', parentId: 'g-exist' },
    { ref: 'c4', name: 'Child', parentId: 'c3' },
    { ref: 'c5', name: 'Batch 2 Group', parentId: 'c0' },
  ])
  assert.deepEqual(merged.assignments, [
    { sessionId: 's1', target: 'c3', confidence: 'high' },
    { sessionId: 's3', target: 'c5', confidence: 'high' },
  ])
  assert.deepEqual(merged.unassigned, [{ sessionId: 's2', reason: 'ambiguous' }])
  assert.deepEqual(merged.warnings, [
    { code: 'merged-chunk' },
    { code: 'merged-duplicate', ref: 'g-exist' },
    { code: 'unknown-session', sessionId: 's-foreign' },
    { code: 'unknown-session', sessionId: 's-foreign-2' },
  ])
})
