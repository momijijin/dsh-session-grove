import assert from 'node:assert/strict'
import test from 'node:test'
import {
  UNGROUPED_NODE_KEY,
  buildCandidateTree,
  filterCandidateTree,
  findNodeInTree,
  groupCheckState,
  toggleGroupSelection,
} from '../../src/core/organize-tree.js'

const sampleGroups = () => [
  { id: 'g-work', name: 'Work', parentId: null },
  { id: 'g-fe', name: 'Frontend', parentId: 'g-work' },
  { id: 'g-be', name: 'Backend', parentId: 'g-work' },
  { id: 'g-empty-parent', name: 'Empty Wrapper', parentId: null },
  { id: 'g-deep', name: 'Deep Child', parentId: 'g-empty-parent' },
  { id: 'g-unused', name: 'Completely Empty', parentId: null },
]

const sampleCandidates = () => [
  { id: 's-u1', title: 'Loose note', cwd: '/home/notes', groupId: null },
  { id: 's-u2', title: 'Orphaned group ref', cwd: '/tmp', groupId: 'g-missing' },
  { id: 's-fe1', title: 'React layout', cwd: '/repo/web', groupId: 'g-fe' },
  { id: 's-be1', title: 'API router', cwd: '/repo/api', groupId: 'g-be' },
  { id: 's-be2', title: 'Database migration', cwd: '/repo/db', groupId: 'g-be' },
  { id: 's-deep1', title: 'Nested leaf', cwd: '/repo/deep', groupId: 'g-deep' },
]

test('buildCandidateTree buckets unknown groupIds into ungrouped, preserves order and prunes empty subtrees', () => {
  const tree = buildCandidateTree(sampleCandidates(), sampleGroups())

  assert.ok(tree.ungrouped)
  assert.equal(tree.ungrouped.key, UNGROUPED_NODE_KEY)
  assert.equal(tree.ungrouped.id, null)
  assert.deepEqual(tree.ungrouped.descendantIds, ['s-u1', 's-u2'])
  assert.deepEqual(tree.ungrouped.children, [])

  // g-unused is pruned; g-empty-parent is kept because its child g-deep has s-deep1.
  assert.deepEqual(tree.groups.map((g) => g.id), ['g-work', 'g-empty-parent'])
  const [work, emptyParent] = tree.groups
  assert.deepEqual(work.directSessions, [])
  assert.deepEqual(work.children.map((g) => g.id), ['g-fe', 'g-be'])
  assert.deepEqual(work.descendantIds, ['s-fe1', 's-be1', 's-be2'])

  assert.deepEqual(emptyParent.directSessions, [])
  assert.deepEqual(emptyParent.children.map((g) => g.id), ['g-deep'])
  assert.deepEqual(emptyParent.descendantIds, ['s-deep1'])

  assert.equal(tree.allNodesByKey.has(UNGROUPED_NODE_KEY), true)
  assert.equal(tree.allNodesByKey.has('g-work'), true)
  assert.equal(tree.allNodesByKey.has('g-deep'), true)
  assert.equal(tree.allNodesByKey.has('g-unused'), false)
})

test('buildCandidateTree returns ungrouped=null when only grouped candidates exist and handles empty/duplicate inputs', () => {
  const groupedOnly = buildCandidateTree(
    [
      { id: 's-1', title: 'One', cwd: '/a', groupId: 'g-1' },
      { id: 's-1', title: 'Duplicate', cwd: '/dup', groupId: 'g-1' },
    ],
    [
      { id: 'g-1', name: 'Alpha', parentId: null },
      { id: 'g-1', name: 'Alpha Dup', parentId: null },
    ],
  )
  assert.equal(groupedOnly.ungrouped, null)
  assert.equal(groupedOnly.groups.length, 1)
  assert.deepEqual(groupedOnly.groups[0].descendantIds, ['s-1'])
  assert.equal(groupedOnly.groups[0].name, 'Alpha')

  const empty = buildCandidateTree([], [])
  assert.equal(empty.ungrouped, null)
  assert.deepEqual(empty.groups, [])
  assert.equal(empty.allNodesByKey.size, 0)

  const malformed = buildCandidateTree(null, undefined)
  assert.equal(malformed.ungrouped, null)
  assert.deepEqual(malformed.groups, [])
})

test('buildCandidateTree breaks self-loops, 2-cycles, 3-cycles and branches into cycles safely', () => {
  const groups = [
    { id: 'g-self', name: 'Self', parentId: 'g-self' },
    { id: 'g-a', name: 'Cycle A', parentId: 'g-b' },
    { id: 'g-b', name: 'Cycle B', parentId: 'g-a' },
    { id: 'g-branch', name: 'Branch', parentId: 'g-c1' },
    { id: 'g-c1', name: 'C1', parentId: 'g-c2' },
    { id: 'g-c2', name: 'C2', parentId: 'g-c3' },
    { id: 'g-c3', name: 'C3', parentId: 'g-c1' },
  ]
  const candidates = [
    { id: 's-self', title: 'S', cwd: null, groupId: 'g-self' },
    { id: 's-a', title: 'A', cwd: null, groupId: 'g-a' },
    { id: 's-b', title: 'B', cwd: null, groupId: 'g-b' },
    { id: 's-br', title: 'Br', cwd: null, groupId: 'g-branch' },
    { id: 's-c1', title: 'C1', cwd: null, groupId: 'g-c1' },
    { id: 's-c2', title: 'C2', cwd: null, groupId: 'g-c2' },
    { id: 's-c3', title: 'C3', cwd: null, groupId: 'g-c3' },
  ]
  const tree = buildCandidateTree(candidates, groups)
  const allSeen = new Set()
  const walk = (nodes) => {
    for (const node of nodes) {
      assert.equal(allSeen.has(node.id), false, `cycle detected at ${node.id}`)
      allSeen.add(node.id)
      walk(node.children)
    }
  }
  walk(tree.groups)
  assert.equal(allSeen.size, 7)
  const allIds = new Set(tree.groups.flatMap((g) => g.descendantIds))
  assert.equal(allIds.size, 7)
})

test('groupCheckState and toggleGroupSelection implement cascading tri-state semantics without mutating input', () => {
  const tree = buildCandidateTree(sampleCandidates(), sampleGroups())
  const work = tree.allNodesByKey.get('g-work')
  const fe = tree.allNodesByKey.get('g-fe')

  const initial = new Set(['s-u1'])
  assert.deepEqual(groupCheckState(work, initial), { state: 'unchecked', selected: 0, total: 3 })
  assert.deepEqual(groupCheckState(null, initial), { state: 'unchecked', selected: 0, total: 0 })

  // unchecked -> checked (adds all descendants, keeps unrelated s-u1)
  const allWork = toggleGroupSelection(work, initial)
  assert.equal(initial.size, 1, 'input Set must not be mutated')
  assert.deepEqual([...allWork].sort(), ['s-be1', 's-be2', 's-fe1', 's-u1'])
  assert.deepEqual(groupCheckState(work, allWork), { state: 'checked', selected: 3, total: 3 })
  assert.deepEqual(groupCheckState(fe, allWork), { state: 'checked', selected: 1, total: 1 })

  // uncheck child -> parent becomes indeterminate
  const partial = toggleGroupSelection(fe, allWork)
  assert.deepEqual([...partial].sort(), ['s-be1', 's-be2', 's-u1'])
  assert.deepEqual(groupCheckState(fe, partial), { state: 'unchecked', selected: 0, total: 1 })
  assert.deepEqual(groupCheckState(work, partial), { state: 'indeterminate', selected: 2, total: 3 })

  // indeterminate -> checked (adds missing s-fe1)
  const promoted = toggleGroupSelection(work, partial)
  assert.deepEqual([...promoted].sort(), ['s-be1', 's-be2', 's-fe1', 's-u1'])
  assert.deepEqual(groupCheckState(work, promoted), { state: 'checked', selected: 3, total: 3 })

  // checked -> unchecked (removes only work descendants, keeps s-u1)
  const cleared = toggleGroupSelection(work, promoted)
  assert.deepEqual([...cleared], ['s-u1'])
  assert.deepEqual(groupCheckState(work, cleared), { state: 'unchecked', selected: 0, total: 3 })
})

test('filterCandidateTree handles empty query, group-name subtree matches, session title/cwd matches and misses', () => {
  const tree = buildCandidateTree(sampleCandidates(), sampleGroups())

  // Empty / whitespace query
  const emptyQuery = filterCandidateTree(tree, '   ')
  assert.equal(emptyQuery.matchCount, 6)
  assert.equal(emptyQuery.autoExpandKeys.size, 0)
  assert.deepEqual(emptyQuery.visibleIds, ['s-u1', 's-u2', 's-fe1', 's-be1', 's-be2', 's-deep1'])

  // Match group name -> preserves full non-empty subtree and expands group + ancestors
  const byGroupName = filterCandidateTree(tree, '  backend ')
  assert.equal(byGroupName.ungrouped, null)
  assert.deepEqual(byGroupName.groups.map((g) => g.id), ['g-work'])
  assert.deepEqual(byGroupName.groups[0].children.map((g) => g.id), ['g-be'])
  assert.deepEqual(byGroupName.visibleIds, ['s-be1', 's-be2'])
  assert.equal(byGroupName.matchCount, 2)
  assert.deepEqual([...byGroupName.autoExpandKeys].sort(), ['g-be', 'g-work'])

  // Match parent group name -> retains all nested children
  const byParentName = filterCandidateTree(tree, 'work')
  assert.deepEqual(byParentName.visibleIds, ['s-fe1', 's-be1', 's-be2'])
  assert.equal(byParentName.autoExpandKeys.has('g-work'), true)

  // Match session cwd inside deeply nested group
  const byCwd = filterCandidateTree(tree, '/REPO/DEEP')
  assert.equal(byCwd.ungrouped, null)
  assert.deepEqual(byCwd.visibleIds, ['s-deep1'])
  assert.deepEqual([...byCwd.autoExpandKeys].sort(), ['g-deep', 'g-empty-parent'])

  // Match session title in ungrouped bucket
  const byUngroupedTitle = filterCandidateTree(tree, 'loose')
  assert.ok(byUngroupedTitle.ungrouped)
  assert.deepEqual(byUngroupedTitle.visibleIds, ['s-u1'])
  assert.deepEqual(byUngroupedTitle.groups, [])
  assert.equal(byUngroupedTitle.autoExpandKeys.has(UNGROUPED_NODE_KEY), true)

  // No matches
  const none = filterCandidateTree(tree, 'does-not-exist')
  assert.equal(none.ungrouped, null)
  assert.deepEqual(none.groups, [])
  assert.deepEqual(none.visibleIds, [])
  assert.equal(none.matchCount, 0)
  assert.equal(none.autoExpandKeys.size, 0)

  // Null tree
  const nullTree = filterCandidateTree(null, 'anything')
  assert.equal(nullTree.matchCount, 0)
})

test('findNodeInTree locates ungrouped, root, and deeply nested nodes and rejects missing or empty inputs', () => {
  const tree = buildCandidateTree(sampleCandidates(), sampleGroups())

  const ungrouped = findNodeInTree(tree, UNGROUPED_NODE_KEY)
  assert.ok(ungrouped)
  assert.equal(ungrouped.key, UNGROUPED_NODE_KEY)
  assert.deepEqual(ungrouped.descendantIds, ['s-u1', 's-u2'])

  const root = findNodeInTree(tree, 'g-work')
  assert.ok(root)
  assert.equal(root.id, 'g-work')
  assert.equal(root.name, 'Work')

  const nested = findNodeInTree(tree, 'g-deep')
  assert.ok(nested)
  assert.equal(nested.id, 'g-deep')
  assert.deepEqual(nested.descendantIds, ['s-deep1'])

  assert.equal(findNodeInTree(tree, 'g-does-not-exist'), null)
  assert.equal(findNodeInTree(tree, 'g-unused'), null)
  assert.equal(findNodeInTree(tree, ''), null)
  assert.equal(findNodeInTree(tree, null), null)
  assert.equal(findNodeInTree(null, 'g-work'), null)
  assert.equal(findNodeInTree({ ungrouped: null, groups: [] }, 'g-work'), null)
})
