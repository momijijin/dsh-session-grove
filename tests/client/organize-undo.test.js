import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createUndoStore } from '../../src/client/organize-undo.js'

const doc = (revision, extra = {}) => ({
  version: 1,
  revision,
  groups: [{ id: 'g-1', name: 'Group', parentId: null, sessionIds: ['s1'], icon: 'hash', color: 'blue' }],
  ungrouped: [],
  ...extra,
})

const captureValue = (overrides = {}) => ({
  profileId: 'default',
  beforeDoc: doc(4),
  beforeRevision: 4,
  afterRevision: 5,
  runId: 'orgRun-1',
  ...overrides,
})

/** Commit fake: resolves against the current doc, then returns `result`. */
const fakeCommit = (current, result) => {
  const calls = []
  const commit = async (updater, options) => {
    assert.deepEqual(options, { rejectConflict: true })
    const next = updater(current)
    calls.push(next)
    if (result instanceof Error) throw result
    if (result !== undefined) return result
    const committed = { ...next, revision: current.revision + 1 }
    return committed
  }
  commit.calls = calls
  return commit
}

test('capture validates the baseline and getSnapshot exposes it', () => {
  const store = createUndoStore({ now: () => 1234 })
  assert.equal(store.capture(null), false)
  assert.equal(store.capture(captureValue({ profileId: '' })), false)
  assert.equal(store.capture(captureValue({ beforeDoc: null })), false)
  assert.equal(store.capture(captureValue({ beforeRevision: -1 })), false)
  assert.equal(store.capture(captureValue({ afterRevision: 4 })), false, 'after must move forward')
  assert.equal(store.getSnapshot(), null)
  assert.equal(store.capture(captureValue()), true)
  const snapshot = store.getSnapshot()
  assert.equal(snapshot.profileId, 'default')
  assert.equal(snapshot.beforeRevision, 4)
  assert.equal(snapshot.afterRevision, 5)
  assert.equal(snapshot.runId, 'orgRun-1')
  assert.equal(snapshot.createdAt, 1234)
  assert.equal(store.capture(captureValue({ runId: null })), true)
  assert.equal(store.getSnapshot().runId, null)
})

test('availability covers every reason and the all-clear case', () => {
  const store = createUndoStore()
  assert.deepEqual(store.available({ profileId: 'default', revision: 5, docState: 'ready' }), {
    available: false,
    reason: 'empty',
  })
  store.capture(captureValue())
  const base = { profileId: 'default', optimistic: false, revision: 5, docState: 'ready' }
  assert.deepEqual(store.available(base), { available: true, reason: null })
  assert.equal(store.available({ ...base, profileId: 'work' }).reason, 'profile')
  assert.equal(store.available({ ...base, optimistic: true }).reason, 'optimistic')
  assert.equal(store.available({ ...base, revision: 6 }).reason, 'revision')
  assert.equal(store.available({ ...base, docState: 'loading' }).reason, 'docState')
})

test('undo commits the before doc through one guarded updater and clears on success', async () => {
  const store = createUndoStore()
  store.capture(captureValue())
  const current = doc(5)
  const commit = fakeCommit(current)
  const result = await store.undo({
    commit,
    profileId: 'default',
    snapshot: { revision: 5, optimistic: false, docState: 'ready' },
  })
  assert.equal(result.ok, true)
  assert.equal(result.revision, 6)
  assert.equal(commit.calls.length, 1)
  const committed = commit.calls[0]
  assert.equal(committed.revision, 4)
  assert.deepEqual(committed.groups, doc(4).groups)
  assert.equal(store.getSnapshot(), null, 'a successful undo clears the snapshot')
})

test('undo refuses to run when any availability condition fails', async () => {
  const store = createUndoStore()
  store.capture(captureValue())
  const commit = fakeCommit(doc(5))
  for (const snapshot of [
    { revision: 6, optimistic: false, docState: 'ready' },
    { revision: 5, optimistic: true, docState: 'ready' },
    { revision: 5, optimistic: false, docState: 'loading' },
  ]) {
    const result = await store.undo({ commit, profileId: 'default', snapshot })
    assert.equal(result.ok, false)
    assert.equal(result.code, 'organize-undo-unavailable')
  }
  const profile = await store.undo({
    commit,
    profileId: 'work',
    snapshot: { revision: 5, optimistic: false, docState: 'ready' },
  })
  assert.equal(profile.reason, 'profile')
  assert.equal(commit.calls.length, 0)
  assert.ok(store.getSnapshot(), 'a refused undo keeps the snapshot')
})

test('the updater guard refuses a moved local revision and keeps the snapshot', async () => {
  const store = createUndoStore()
  store.capture(captureValue())
  // The commit path sees a newer local doc than the one availability checked.
  const commit = fakeCommit(doc(7))
  const result = await store.undo({
    commit,
    profileId: 'default',
    snapshot: { revision: 5, optimistic: false, docState: 'ready' },
  })
  assert.equal(result.ok, false)
  assert.equal(result.code, 'organize-stale')
  assert.ok(store.getSnapshot())
})

test('an invalid returned revision is unknown and blocks further undo for the snapshot', async () => {
  const store = createUndoStore()
  store.capture(captureValue())
  const conflictDoc = doc(5, { groups: [] })
  const commit = fakeCommit(doc(5), conflictDoc)
  const result = await store.undo({
    commit,
    profileId: 'default',
    snapshot: { revision: 5, optimistic: false, docState: 'ready' },
  })
  assert.equal(result.ok, false)
  assert.equal(result.code, 'organize-undo-unknown')
  assert.ok(store.getSnapshot())
})

test('the post-check requires the original group contents even with revision+1', async () => {
  const store = createUndoStore()
  store.capture(captureValue())
  // Another window committed once: revision is +1 but the content is not ours.
  const commit = fakeCommit(doc(5), doc(6, { groups: [] }))
  const result = await store.undo({
    commit,
    profileId: 'default',
    snapshot: { revision: 5, optimistic: false, docState: 'ready' },
  })
  assert.equal(result.ok, false)
  assert.equal(result.code, 'organize-undo-unknown')
  assert.ok(store.getSnapshot())
})

test('a thrown transport failure keeps the snapshot but disables another attempt', async () => {
  const store = createUndoStore()
  store.capture(captureValue())
  const commit = fakeCommit(doc(5), new Error('boom'))
  const result = await store.undo({
    commit,
    profileId: 'default',
    snapshot: { revision: 5, optimistic: false, docState: 'ready' },
  })
  assert.equal(result.ok, false)
  assert.equal(result.code, 'organize-undo-unknown')
  assert.ok(store.getSnapshot())
  assert.equal(store.available({ profileId: 'default', revision: 5, docState: 'ready' }).reason, 'unknown')
  store.capture(captureValue())
  const noCommit = await store.undo({
    commit: null,
    profileId: 'default',
    snapshot: { revision: 5, optimistic: false, docState: 'ready' },
  })
  assert.equal(noCommit.ok, false)
  assert.equal(noCommit.code, 'organize-undo-failed')
  assert.equal(store.getSnapshot().profileId, 'default')
})

test('clear drops the snapshot without touching the committed doc', () => {
  const store = createUndoStore()
  store.capture(captureValue())
  store.clear()
  assert.equal(store.getSnapshot(), null)
  assert.equal(store.available({ profileId: 'default', revision: 5, docState: 'ready' }).reason, 'empty')
})

test('the undo module stays React-free and imports only core helpers', () => {
  const source = readFileSync(new URL('../../src/client/organize-undo.js', import.meta.url), 'utf8')
  assert.equal(/from 'react'/.test(source), false)
  assert.equal(/localStorage|document\./.test(source), false)
  assert.match(source, /from '\.\.\/core\/organize-apply\.js'/)
})
