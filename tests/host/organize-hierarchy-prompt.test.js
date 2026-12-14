import assert from 'node:assert/strict'
import test from 'node:test'
import {
  buildClusterInput,
  buildQuickInput,
  QUICK_SYSTEM_PROMPT,
  SUMMARY_SYSTEM_PROMPT,
} from '../../src/host/organize-llm.js'

test('QUICK_SYSTEM_PROMPT carries generic hierarchy guidance without hardcoded Chinese status names', () => {
  assert.equal(QUICK_SYSTEM_PROMPT.includes('Prefer the deepest matching existing group.'), true)
  assert.equal(QUICK_SYSTEM_PROMPT.includes('container parent (childCount > 0, sessionCount === 0)'), true)
  assert.equal(QUICK_SYSTEM_PROMPT.includes('nest new leaves inside a matching child bucket'), true)
  assert.equal(QUICK_SYSTEM_PROMPT.includes('Infer project and stage from sessions[].cwd, title, and summaries.'), true)
  assert.equal(QUICK_SYSTEM_PROMPT.includes('A generic child group name alone is not enough without its path.'), true)
  assert.equal(QUICK_SYSTEM_PROMPT.includes('设计中'), false)
  assert.equal(/[\u4e00-\u9fff]/.test(QUICK_SYSTEM_PROMPT), false)
})

test('SUMMARY_SYSTEM_PROMPT guides objective stage extraction without hardcoded Chinese status names', () => {
  assert.equal(
    SUMMARY_SYSTEM_PROMPT.includes('"stage":"objective phase: design, in-progress, done, blocked, or empty"'),
    true,
  )
  assert.equal(SUMMARY_SYSTEM_PROMPT.includes('设计中'), false)
  assert.equal(/[\u4e00-\u9fff]/.test(SUMMARY_SYSTEM_PROMPT), false)
})

test('buildQuickInput and buildClusterInput carry depth, childCount and sessionCount while excluding archived children', () => {
  const doc = {
    version: 1,
    revision: 4,
    groups: [
      { id: 'g-proj', name: 'Workspace', parentId: null, sessionIds: [] },
      { id: 'g-stage', name: 'Active', parentId: 'g-proj', sessionIds: ['s-old-1', 's-old-2'] },
      { id: 'g-leaf', name: 'Parser', parentId: 'g-stage', sessionIds: ['s-old-3'] },
      { id: 'g-arch', name: 'Old', parentId: 'g-proj', archived: true, sessionIds: ['s-arch-1'] },
      { id: 'g-arch-leaf', name: 'Old Leaf', parentId: 'g-arch', sessionIds: ['s-arch-2'] },
    ],
    ungrouped: [],
  }
  const expectedGroups = [
    { id: 'g-proj', name: 'Workspace', path: 'Workspace', depth: 1, childCount: 1, sessionCount: 0 },
    { id: 'g-stage', name: 'Active', path: 'Workspace / Active', depth: 2, childCount: 1, sessionCount: 2 },
    { id: 'g-leaf', name: 'Parser', path: 'Workspace / Active / Parser', depth: 3, childCount: 0, sessionCount: 1 },
  ]
  const quick = JSON.parse(buildQuickInput({
    doc,
    candidates: [{ id: 's-1', title: 'Draft parser', cwd: '/w/app', updatedAt: 10 }],
    logic: { preset: 'topic', text: '' },
  }))
  assert.deepEqual(quick.groups, expectedGroups)

  const cluster = JSON.parse(buildClusterInput({
    doc,
    entries: [{
      id: 's-1',
      title: 'Draft parser',
      cwd: '/w/app',
      updatedAt: 10,
      summary: 'Working on parser recovery',
      project: 'app',
      stage: 'in-progress',
      topics: ['parser'],
      workItem: 'recovery',
    }],
    logic: { preset: 'topic', text: '' },
  }))
  assert.deepEqual(cluster.groups, expectedGroups)
})
