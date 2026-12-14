// tests/client/optimistic.test.js
//
// 0.2.4 optimistic commit-queue semantics. These tests pin the WYSIWYG contract
// requested by the user: dispatch immediately, coalesce rapid moves, keep the
// last confirmed revision as baseRevision, reconcile on success, roll back on
// failure/conflict, and never write a stale intermediate doc over a newer
// optimistic one.

import test from 'node:test'
import assert from 'node:assert/strict'

import { createApi } from '../../src/client/api.js'
import { createOptimisticQueue } from '../../src/client/optimistic.js'
import { createStore } from '../../src/client/state.js'
import { assignSession, createGroup, emptyDoc } from '../../src/shared/model.js'

const fakeStorage = () => {
  const map = new Map()
  return { getItem: (key) => (map.has(key) ? map.get(key) : null), setItem: (key, value) => map.set(key, String(value)) }
}

const seedDoc = () => {
  let doc = createGroup(emptyDoc(), { name: 'A' })
  const groupId = doc.groups[0].id
  doc = assignSession(doc, 's1', groupId)
  doc = assignSession(doc, 's2', groupId)
  doc = assignSession(doc, 's3', null)
  return doc
}

const makeStore = (doc, revision = 3, profileId = 'default') => {
  const store = createStore({ storage: fakeStorage() })
  store.dispatch('load-success', { doc, revision, profileId })
  return store
}

const deferred = () => {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

/** Commit fake with externally controlled outcomes. */
const controlledCommit = () => {
  const calls = []
  const commit = (doc, baseRevision, profileId) => {
    const gate = deferred()
    calls.push({ doc, baseRevision, profileId, resolve: gate.resolve, reject: gate.reject })
    return gate.promise
  }
  return { calls, commit }
}

const flushTasks = () => new Promise((resolve) => setTimeout(resolve, 0))

const waitFor = async (predicate, label = 'condition') => {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (predicate()) return
    await flushTasks()
  }
  throw new Error(`timed out waiting for ${label}`)
}

test('strict organize commit adopts but rejects a conflict even when it contains the intended content', async () => {
  const base = seedDoc()
  const store = makeStore(base, 7)
  const winning = { ...base, revision: 8 }
  let writes = 0
  const api = createApi({ fetchImpl: async () => {
    writes += 1
    return Response.json({ ok: false, code: 'conflict', doc: winning, revision: 8 }, { status: 409 })
  } })
  const queue = createOptimisticQueue({ store, commit: api.commit })
  await assert.rejects(queue.commitStrict(() => winning, { rejectConflict: true }), { code: 'conflict' })
  assert.equal(writes, 1)
  assert.deepEqual(store.getSnapshot().doc, winning)
})

test('review fix: strict positive old-profile CAS reaches its caller without changing the new view', async () => {
  const store = makeStore(seedDoc(), 7)
  const ongoing = controlledCommit()
  const api = createApi({ fetchImpl: async (_, init) => {
    const { doc, baseRevision, profileId } = JSON.parse(init.body)
    return Response.json(await ongoing.commit(doc, baseRevision, profileId))
  } })
  const queue = createOptimisticQueue({ store, commit: api.commit })
  const request = queue.commitStrict((doc) => doc, { rejectConflict: true })
  await waitFor(() => ongoing.calls.length === 1)
  assert.equal(ongoing.calls[0].profileId, 'default')
  const next = { ...seedDoc(), revision: 4 }
  store.dispatch('load-success', { profileId: 'work', revision: 4, doc: next })
  const old = { ...ongoing.calls[0].doc, revision: 8 }
  ongoing.calls[0].resolve({ ok: true, status: 200, profileId: 'default', revision: 8, doc: old })
  assert.deepEqual(await request, old)
  assert.equal(store.getSnapshot().profileId, 'work')
  assert.equal(store.getSnapshot().doc, next)
})

test('review fix: an opaque late CAS conflict is still an unknown outcome', async () => {
  const store = makeStore(seedDoc(), 7)
  const ongoing = controlledCommit()
  const queue = createOptimisticQueue({ store, commit: ongoing.commit })
  const request = queue.commitStrict((doc) => doc, { rejectConflict: true })
  await waitFor(() => ongoing.calls.length === 1)
  store.dispatch('load-success', { profileId: 'work', revision: 4, doc: { ...seedDoc(), revision: 4 } })
  // The generic client classifier uses this shape for an opaque HTTP 409 too.
  ongoing.calls[0].resolve({ ok: false, status: 409, code: 'conflict', conflict: true })
  await assert.rejects(request, { code: 'organize-commit-unknown' })
})

test('T5 round 2: strict CAS only adopts a canonical conflict with a valid GroupDoc', async () => {
  const base = { ...seedDoc(), revision: 7 }
  const winning = { ...base, revision: 8 }
  for (const [status, body] of [
    [409, { ok: false, revision: 8, doc: winning }],
    [409, { ok: true, code: 'conflict', revision: 8, doc: winning }],
    [409, { ok: false, code: 'conflict', revision: 8, doc: { revision: 8 } }],
    [200, { ok: true, profileId: 'default', revision: 8, doc: { revision: 8 } }],
  ]) {
    const store = makeStore(base, 7)
    const api = createApi({ fetchImpl: async () => Response.json(body, { status }) })
    const queue = createOptimisticQueue({ store, commit: api.commit })
    await assert.rejects(queue.commitStrict(() => winning, { rejectConflict: true }), (error) =>
      error.code === 'organize-commit-unknown' && error.definitive !== true)
    assert.deepEqual(store.getSnapshot().doc, base)
  }
  const store = makeStore(base, 7)
  const api = createApi({ fetchImpl: async () => Response.json({ ok: false, code: 'conflict', doc: winning, revision: 8 }, { status: 409 }) })
  const queue = createOptimisticQueue({ store, commit: api.commit })
  await assert.rejects(queue.commitStrict(() => winning, { rejectConflict: true }), { code: 'conflict', definitive: true })
  assert.deepEqual(store.getSnapshot().doc, winning)
})

for (const switched of [false, true]) {
  test(`T5 round 3: strict 409 requires semantic proof (${switched ? 'old' : 'current'} view)`, async () => {
    const base = { ...seedDoc(), revision: 7 }
    const conflict = { ok: false, code: 'conflict' }
    const profileChange = { ok: false, code: 'profile-changed' }
    const verify = async (body, expectedCode, definitive = false) => {
      const store = makeStore(base, 7)
      const entered = Promise.withResolvers()
      const release = Promise.withResolvers()
      const api = createApi({ fetchImpl: async (_, init) => {
        entered.resolve(JSON.parse(init.body))
        await release.promise
        return Response.json(body, { status: 409 })
      } })
      const queue = createOptimisticQueue({ store, commit: api.commit })
      const writing = queue.commitStrict(() => base, { rejectConflict: true })
      const result = assert.rejects(writing, (error) => error.code === expectedCode && (error.definitive === true) === definitive)
      assert.equal((await entered.promise).baseRevision, 7)
      const next = { ...seedDoc(), revision: 4 }
      if (switched) store.dispatch('load-success', { profileId: 'work', revision: 4, doc: next })
      release.resolve()
      await result
      const winner = definitive && expectedCode === 'conflict' ? body.doc : base
      assert.deepEqual(store.getSnapshot().doc, switched ? next : winner)
      if (switched || !definitive) assert.equal(store.getSnapshot().banner, null)
    }
    const unknown = 'organize-commit-unknown'
    await verify({ ...conflict, revision: 7, doc: { ...base, ungrouped: ['different'] } }, unknown)
    await verify({ ...profileChange, activeId: 'default', revision: 8 }, unknown)
    await verify({ ...profileChange, activeId: '../../work', revision: 8 }, unknown)
    await verify({ ...profileChange, activeId: 'work' }, unknown)
    await verify({ ...profileChange, activeId: 'work', revision: -1 }, unknown)
    await verify({ ...profileChange, activeId: 'work', revision: 8, registryRevision: -1 }, unknown)
    await verify({ ...conflict, revision: 8, doc: { ...base, revision: 8 } }, 'conflict', true)
    await verify({ ...profileChange, activeId: 'work', revision: 8, registryRevision: 1 }, 'profile-changed', true)
    await verify({ ...profileChange, activeId: 'work', revision: null }, 'profile-changed', true)
  })
}

for (const switched of [false, true]) {
  for (const [activeId, revision, expectedCode, definitive] of [
    ['default', null, 'organize-commit-unknown', undefined],
    ['default', 0, 'profile-changed', true],
    ['unhealthy', null, 'profile-changed', true],
  ]) {
    test(`T5 round 4: strict profile-changed ${activeId}:${revision} (${switched ? 'switched' : 'current'} view)`, async () => {
      const base = { ...seedDoc(), revision: 7 }
      const store = makeStore(base, 7, 'work')
      const candidate = assignSession(base, 's3', base.groups[0].id)
      const entered = Promise.withResolvers()
      const release = Promise.withResolvers()
      const api = createApi({ fetchImpl: async (url, init) => {
        entered.resolve({ path: new URL(url).pathname, method: init.method, body: JSON.parse(init.body) })
        await release.promise
        return Response.json({ ok: false, code: 'profile-changed', activeId, revision, registryRevision: 3 }, { status: 409 })
      } })
      const queue = createOptimisticQueue({ store, commit: api.commit })
      const writing = queue.commitStrict(candidate, { rejectConflict: true })
      const result = assert.rejects(writing, (error) => {
        assert.deepEqual({ code: error.code, definitive: error.definitive }, { code: expectedCode, definitive })
        return true
      })
      const request = await entered.promise
      if (switched) store.dispatch('load-success', { profileId: 'later', revision: 4, doc: { ...seedDoc(), revision: 4 } })
      const before = store.getSnapshot()
      release.resolve()
      await result

      assert.deepEqual(request, { path: '/dsh-session-grove/commit', method: 'POST', body: { baseRevision: 7, doc: candidate, profileId: 'work' } })
      const after = store.getSnapshot()
      if (switched || !definitive) assert.equal(after, before, 'leave the current view untouched')
      else assert.deepEqual(after, { ...before, banner: { kind: 'warning', code: 'conflict' } })
    })
  }
}

test('optimistic: dispatches the next doc immediately and keeps the confirmed revision', async () => {
  const base = seedDoc()
  const store = makeStore(base, 7)
  const commit = controlledCommit()
  const queue = createOptimisticQueue({ store, commit: commit.commit })
  const next = assignSession(base, 's3', base.groups[0].id, 0)
  const task = queue.commitOptimistic(next)

  // Synchronous dispatch: the view is already updated before the HTTP write.
  assert.equal(store.getSnapshot().doc, next)
  assert.equal(store.getSnapshot().revision, 7, 'revision stays server-confirmed')
  assert.equal(store.getSnapshot().lastConfirmed, base)
  assert.equal(store.getSnapshot().optimistic, true)

  await waitFor(() => commit.calls.length === 1, 'optimistic request')
  assert.equal(commit.calls[0].doc, next)
  assert.equal(commit.calls[0].baseRevision, 7)
  commit.calls[0].resolve({ ok: true, doc: next, revision: 8 })
  assert.equal(await task, next)
  assert.equal(store.getSnapshot().doc, next)
  assert.equal(store.getSnapshot().revision, 8)
  assert.equal(store.getSnapshot().lastConfirmed, next)
  assert.equal(store.getSnapshot().optimistic, false)
})

test('optimistic: rapid moves coalesce into one request carrying the latest doc', async () => {
  const base = seedDoc()
  const store = makeStore(base, 2)
  const commit = controlledCommit()
  const queue = createOptimisticQueue({ store, commit: commit.commit })
  const first = assignSession(base, 's3', base.groups[0].id, 0)
  const second = assignSession(first, 's2', base.groups[0].id, 0)

  const taskA = queue.commitOptimistic(first)
  const taskB = queue.commitOptimistic(second)
  assert.equal(store.getSnapshot().doc, second, 'both drops render immediately')
  assert.equal(store.getSnapshot().revision, 2)

  await waitFor(() => commit.calls.length === 1, 'coalesced request')
  await flushTasks()
  assert.equal(commit.calls.length, 1, 'two same-tick drops -> one request')
  assert.equal(commit.calls[0].doc, second, 'request carries the newest doc, never the intermediate')
  assert.equal(commit.calls[0].baseRevision, 2)

  commit.calls[0].resolve({ ok: true, doc: second, revision: 3 })
  await Promise.all([taskA, taskB])
  assert.equal(store.getSnapshot().revision, 3)
  assert.equal(store.getSnapshot().doc, second)
})

test('optimistic: a drop during an in-flight write is written next with the new base revision', async () => {
  const base = seedDoc()
  const store = makeStore(base, 4)
  const commit = controlledCommit()
  const queue = createOptimisticQueue({ store, commit: commit.commit })
  const first = assignSession(base, 's3', base.groups[0].id, 0)
  const second = assignSession(first, 's2', base.groups[0].id, 0)

  const taskA = queue.commitOptimistic(first)
  await waitFor(() => commit.calls.length === 1, 'first request')
  const taskB = queue.commitOptimistic(second)
  assert.equal(store.getSnapshot().doc, second)
  assert.equal(store.getSnapshot().revision, 4)

  commit.calls[0].resolve({ ok: true, doc: first, revision: 5 })
  await taskA
  // The newer optimistic doc is not clobbered by the first server response.
  assert.equal(store.getSnapshot().doc, second, 'newer optimistic doc survives reconciliation')
  assert.equal(store.getSnapshot().revision, 5)
  assert.equal(store.getSnapshot().lastConfirmed, first)

  await waitFor(() => commit.calls.length === 2, 'second request')
  assert.equal(commit.calls[1].doc, second)
  assert.equal(commit.calls[1].baseRevision, 5, 'serial queue uses the latest confirmed revision')
  commit.calls[1].resolve({ ok: true, doc: second, revision: 6 })
  await taskB
  assert.equal(store.getSnapshot().revision, 6)
  assert.equal(store.getSnapshot().doc, second)
  assert.equal(store.getSnapshot().optimistic, false)
})

test('optimistic: failure rolls back to the last confirmed doc/revision and reports once', async () => {
  const base = seedDoc()
  const store = makeStore(base, 9)
  const commit = controlledCommit()
  const toasts = []
  const queue = createOptimisticQueue({
    store,
    commit: commit.commit,
    notify: (toast) => toasts.push(toast),
    t: (key) => key,
  })
  const next = assignSession(base, 's3', base.groups[0].id, 0)
  const task = queue.commitOptimistic(next)
  await waitFor(() => commit.calls.length === 1, 'optimistic request')

  commit.calls[0].resolve({ ok: false, code: 'io', message: 'disk full' })
  await assert.rejects(task, (error) => error.reported === true && error.code === 'io')
  assert.equal(store.getSnapshot().doc, base, 'rolled back to the confirmed doc')
  assert.equal(store.getSnapshot().revision, 9, 'revision never advanced optimistically')
  assert.equal(store.getSnapshot().optimistic, false)
  assert.equal(store.getSnapshot().banner.code, 'io')
  assert.deepEqual(toasts, [{ kind: 'error', message: 'toast.dropFailed' }])
})

test('optimistic: 409 conflict with server doc adopts confirmed doc/revision and raises conflict toast', async () => {
  const base = seedDoc()
  const store = makeStore(base, 5)
  const commit = controlledCommit()
  const toasts = []
  const errors = []
  const queue = createOptimisticQueue({
    store,
    commit: commit.commit,
    notify: (toast) => toasts.push(toast),
    t: (key) => key,
    onError: (error, result) => errors.push({ error, result }),
  })
  const next = assignSession(base, 's3', base.groups[0].id, 0)
  const task = queue.commitOptimistic(next)
  await waitFor(() => commit.calls.length === 1, 'optimistic request')

  const serverDoc = seedDoc()
  const reply = { ok: false, code: 'conflict', doc: serverDoc, revision: 12 }
  commit.calls[0].resolve(reply)
  await assert.rejects(task, (error) => error.reported === true && error.code === 'conflict')
  assert.equal(store.getSnapshot().doc, serverDoc, 'conflict adopts server-confirmed doc')
  assert.equal(store.getSnapshot().lastConfirmed, serverDoc, 'lastConfirmed advances to server doc')
  assert.equal(store.getSnapshot().revision, 12, 'revision advances to server revision')
  assert.equal(store.getSnapshot().optimistic, false)
  assert.equal(store.getSnapshot().banner.code, 'conflict')
  assert.deepEqual(toasts, [{ kind: 'error', message: 'banner.conflict' }])
  assert.equal(errors.length, 1)
  assert.equal(errors[0].result, reply)
})

test('optimistic: 409 conflict without server doc rolls back to last confirmed state and fires onError', async () => {
  const base = seedDoc()
  const store = makeStore(base, 5)
  const commit = controlledCommit()
  const toasts = []
  const errors = []
  const queue = createOptimisticQueue({
    store,
    commit: commit.commit,
    notify: (toast) => toasts.push(toast),
    t: (key) => key,
    onError: (error, result) => errors.push({ error, result }),
  })
  const next = assignSession(base, 's3', base.groups[0].id, 0)
  const task = queue.commitOptimistic(next)
  await waitFor(() => commit.calls.length === 1, 'optimistic request')

  const reply = { ok: false, code: 'conflict' }
  commit.calls[0].resolve(reply)
  await assert.rejects(task, (error) => error.reported === true && error.code === 'conflict')
  assert.equal(store.getSnapshot().doc, base, 'conflict without doc reverts to last confirmed doc')
  assert.equal(store.getSnapshot().revision, 5)
  assert.equal(store.getSnapshot().optimistic, false)
  assert.equal(store.getSnapshot().banner.code, 'conflict')
  assert.deepEqual(toasts, [{ kind: 'error', message: 'banner.conflict' }])
  assert.equal(errors.length, 1)
  assert.equal(errors[0].error.code, 'conflict')
  assert.equal(errors[0].result, reply)
})

test('optimistic: strict commit flushes pending writes and resolves against the latest doc/revision', async () => {
  const base = seedDoc()
  const store = makeStore(base, 1)
  const commit = controlledCommit()
  const queue = createOptimisticQueue({ store, commit: commit.commit })
  const optimisticDoc = assignSession(base, 's3', base.groups[0].id, 0)

  const taskOptimistic = queue.commitOptimistic(optimisticDoc)
  await waitFor(() => commit.calls.length === 1, 'optimistic request')
  let strictDoc = null
  const strict = queue.commitStrict((latest) => {
    strictDoc = latest
    return { ...latest, groups: latest.groups.map((group) => ({ ...group, name: 'renamed' })) }
  })
  await flushTasks()
  assert.equal(commit.calls.length, 1, 'strict write waits for the optimistic flush')

  commit.calls[0].resolve({ ok: true, doc: optimisticDoc, revision: 2 })
  await taskOptimistic
  await waitFor(() => commit.calls.length === 2, 'strict request')
  assert.equal(strictDoc, optimisticDoc, 'strict updater sees the reconciled optimistic doc')
  assert.equal(commit.calls[1].baseRevision, 2)
  const renamed = commit.calls[1].doc
  commit.calls[1].resolve({ ok: true, doc: renamed, revision: 3 })
  await strict
  assert.equal(store.getSnapshot().doc, renamed)
  assert.equal(store.getSnapshot().revision, 3)
})

test('optimistic: strict writer defers a concurrent drop so it computes on the new doc', async () => {
  const base = seedDoc()
  const store = makeStore(base, 2)
  const commit = controlledCommit()
  const queue = createOptimisticQueue({ store, commit: commit.commit })
  const renamedDoc = { ...base, groups: base.groups.map((group) => ({ ...group, name: 'renamed' })) }

  const strict = queue.commitStrict(renamedDoc)
  await waitFor(() => commit.calls.length === 1, 'strict request')

  let updaterSaw = null
  const drop = queue.commitOptimistic((latest) => {
    updaterSaw = latest
    return assignSession(latest, 's3', latest.groups[0].id, 0)
  })
  assert.equal(store.getSnapshot().doc, base, 'drop waits for the strict writer instead of dispatching a stale doc')

  commit.calls[0].resolve({ ok: true, doc: renamedDoc, revision: 3 })
  await strict
  await waitFor(() => commit.calls.length === 2, 'deferred optimistic request')
  assert.equal(updaterSaw, renamedDoc, 'deferred drop resolves against the server-confirmed doc')
  assert.equal(commit.calls[1].baseRevision, 3)
  commit.calls[1].resolve({ ok: true, doc: commit.calls[1].doc, revision: 4 })
  await drop
  assert.equal(store.getSnapshot().revision, 4)
})

test('optimistic: updater errors and non-document returns reject without dispatching', async () => {
  const base = seedDoc()
  const store = makeStore(base, 1)
  const queue = createOptimisticQueue({ store, commit: async () => ({ ok: true, doc: base, revision: 2 }) })
  await assert.rejects(() => queue.commitOptimistic(() => { throw new Error('updater-failed') }), /updater-failed/)
  await assert.rejects(() => queue.commitOptimistic(() => null), /doc-required/)
  assert.equal(store.getSnapshot().doc, base)
  assert.equal(store.getSnapshot().revision, 1)
})

test('optimistic: thrown commits roll back, report once and preserve the error code', async () => {
  const base = seedDoc()
  const store = makeStore(base, 4)
  const toasts = []
  const errors = []
  const queue = createOptimisticQueue({
    store,
    commit: async () => { throw new Error('network-down') },
    notify: (toast) => toasts.push(toast),
    t: (key) => key,
    onError: (error) => errors.push(error),
  })
  await assert.rejects(() => queue.commitOptimistic((doc) => doc), /network-down/)
  assert.equal(store.getSnapshot().doc, base)
  assert.equal(store.getSnapshot().optimistic, false)
  assert.deepEqual(toasts, [{ kind: 'error', message: 'toast.dropFailed' }])
  assert.equal(errors.length, 1)
  assert.equal(errors[0].reported, true)
})

test('optimistic: strict commit failure dispatches commit-error and throws the server code', async () => {
  const base = seedDoc()
  const store = makeStore(base, 2)
  const queue = createOptimisticQueue({
    store,
    commit: async () => ({ ok: false, code: 'fence-unavailable', message: 'fence down' }),
  })
  await assert.rejects(() => queue.commitStrict((doc) => doc), (error) => error.code === 'fence-unavailable')
  assert.equal(store.getSnapshot().doc, base)
})

test('optimistic: dispose rejects a queued write and leaves the confirmed doc intact', async () => {
  const base = seedDoc()
  const store = makeStore(base, 1)
  const queue = createOptimisticQueue({
    store,
    commit: () => new Promise(() => {}),
  })
  const pending = queue.commitOptimistic((doc) => doc)
  queue.dispose()
  await assert.rejects(() => pending, /optimistic-queue-disposed/)
  assert.equal(store.getSnapshot().doc, base)
})

test('optimistic: every write carries the profileId the doc was loaded for', async () => {
  const base = seedDoc()
  const store = makeStore(base, 7, 'work-1')
  const commit = controlledCommit()
  const queue = createOptimisticQueue({ store, commit: commit.commit })
  const next = assignSession(base, 's3', base.groups[0].id, 0)
  const task = queue.commitOptimistic(next)
  await waitFor(() => commit.calls.length === 1, 'optimistic request')
  assert.equal(commit.calls[0].profileId, 'work-1')
  commit.calls[0].resolve({ ok: true, doc: next, revision: 8 })
  await task
  assert.equal(store.getSnapshot().revision, 8)
})

test('optimistic: 409 profile-changed rolls back and marks the switch without adopting the doc', async () => {
  const base = seedDoc()
  const store = makeStore(base, 5, 'default')
  const commit = controlledCommit()
  const toasts = []
  const queue = createOptimisticQueue({
    store,
    commit: commit.commit,
    notify: (toast) => toasts.push(toast),
    t: (key) => key,
  })
  const next = assignSession(base, 's3', base.groups[0].id, 0)
  const task = queue.commitOptimistic(next)
  await waitFor(() => commit.calls.length === 1, 'optimistic request')

  commit.calls[0].resolve({ ok: false, code: 'profile-changed', activeId: 'work-1', revision: 12 })
  await assert.rejects(task, (error) => error.reported === true && error.code === 'profile-changed')
  const snapshot = store.getSnapshot()
  assert.equal(snapshot.doc, base, 'the optimistic doc is rolled back')
  assert.equal(snapshot.revision, 5)
  assert.equal(snapshot.lastConfirmed, base)
  assert.equal(snapshot.optimistic, false)
  assert.equal(snapshot.profileId, 'default')
  assert.equal(snapshot.banner.code, 'conflict')
  assert.deepEqual(toasts, [{ kind: 'error', message: 'banner.conflict' }])
})

test('optimistic: a profile switch during an in-flight write discards the old response', async () => {
  const base = seedDoc()
  const store = makeStore(base, 4, 'default')
  const commit = controlledCommit()
  const toasts = []
  const queue = createOptimisticQueue({
    store,
    commit: commit.commit,
    notify: (toast) => toasts.push(toast),
    t: (key) => key,
  })
  const next = assignSession(base, 's3', base.groups[0].id, 0)
  const task = queue.commitOptimistic(next)
  await waitFor(() => commit.calls.length === 1, 'optimistic request')
  assert.equal(commit.calls[0].profileId, 'default')

  const other = seedDoc()
  store.dispatch('profile-switch-success', { profileId: 'work-1', doc: other, revision: 2, registryRevision: 3 })
  commit.calls[0].resolve({ ok: true, doc: next, revision: 5 })
  await task

  const snapshot = store.getSnapshot()
  assert.equal(snapshot.profileId, 'work-1')
  assert.equal(snapshot.doc, other, 'the old profile response never overwrites the new doc')
  assert.equal(snapshot.revision, 2)
  assert.equal(snapshot.lastConfirmed, other)
  assert.deepEqual(toasts, [])
})

test('optimistic: discardPending drops queued work without sending it', async () => {
  const base = seedDoc()
  const store = makeStore(base, 1, 'default')
  const commit = controlledCommit()
  const queue = createOptimisticQueue({ store, commit: commit.commit })
  const task = queue.commitOptimistic((doc) => assignSession(doc, 's3', doc.groups[0].id, 0))
  queue.discardPending()
  await assert.rejects(task, (error) => error.reported === true && error.code === 'profile-changed')
  await flushTasks()
  assert.equal(commit.calls.length, 0)
  assert.equal(store.getSnapshot().revision, 1, 'the revision is still the confirmed base')
  assert.equal(queue.isPending(), false)
})

test('optimistic: strict commit sends the loaded profileId and rejects profile-changed', async () => {
  const base = seedDoc()
  const store = makeStore(base, 2, 'work-1')
  const commit = controlledCommit()
  const queue = createOptimisticQueue({ store, commit: commit.commit })
  const strict = queue.commitStrict((latest) => ({ ...latest, groups: [] }))
  await waitFor(() => commit.calls.length === 1, 'strict request')
  assert.equal(commit.calls[0].profileId, 'work-1')

  commit.calls[0].resolve({ ok: false, code: 'profile-changed', activeId: 'default', revision: 9 })
  await assert.rejects(strict, (error) => error.code === 'profile-changed')
  assert.equal(store.getSnapshot().doc, base)
  assert.equal(store.getSnapshot().revision, 2)
  assert.equal(store.getSnapshot().banner.code, 'conflict')
})

// ---------------------------------------------------------------------------
// 0.4.0-beta.62 §6.4/§8: archive-frozen failures keep rollback + precise reason
// ---------------------------------------------------------------------------

test('optimistic: archive-frozen rolls back, keeps the precise reason and never retries', async () => {
  const base = seedDoc()
  const store = makeStore(base, 6)
  const commit = controlledCommit()
  const toasts = []
  const errors = []
  const queue = createOptimisticQueue({
    store,
    commit: commit.commit,
    notify: (toast) => toasts.push(toast),
    t: (key) => key,
    onError: (error) => errors.push(error),
  })
  const next = assignSession(base, 's3', base.groups[0].id, 0)
  const task = queue.commitOptimistic(next)
  await waitFor(() => commit.calls.length === 1, 'optimistic request')

  commit.calls[0].resolve({
    ok: false,
    code: 'archive-frozen',
    reason: 'group-archived',
    groupId: base.groups[0].id,
    field: 'sessionIds',
    message: 'group-archived',
  })
  await assert.rejects(
    task,
    (error) =>
      error.reported === true &&
      error.code === 'archive-frozen' &&
      error.reason === 'group-archived' &&
      error.groupId === base.groups[0].id &&
      error.field === 'sessionIds',
  )
  assert.equal(store.getSnapshot().doc, base, 'the frozen write is rolled back')
  assert.equal(store.getSnapshot().revision, 6, 'the revision never advances')
  assert.equal(store.getSnapshot().optimistic, false)
  assert.deepEqual(toasts, [{ kind: 'error', message: 'drag.archivedDestination' }], 'no generic dropFailed toast')
  assert.equal(errors.length, 1)
  await flushTasks()
  assert.equal(commit.calls.length, 1, 'archive-frozen failures are not retried')
})

test('optimistic: archive-frozen falls back to the generic archive toast for unknown reasons', async () => {
  const base = seedDoc()
  const store = makeStore(base, 1)
  const commit = controlledCommit()
  const toasts = []
  const queue = createOptimisticQueue({
    store,
    commit: commit.commit,
    notify: (toast) => toasts.push(toast),
    t: (key) => key,
  })
  const task = queue.commitOptimistic((doc) => assignSession(doc, 's3', doc.groups[0].id, 0))
  await waitFor(() => commit.calls.length === 1, 'optimistic request')
  commit.calls[0].resolve({ ok: false, code: 'archive-frozen', message: 'archive-frozen' })
  await assert.rejects(task, (error) => error.code === 'archive-frozen')
  assert.deepEqual(toasts, [{ kind: 'error', message: 'toast.archiveFrozen' }])
})

test('optimistic: strict archive-frozen failure attaches the structured target', async () => {
  const base = seedDoc()
  const store = makeStore(base, 2)
  const queue = createOptimisticQueue({
    store,
    commit: async () => ({
      ok: false,
      code: 'archive-frozen',
      reason: 'group-position-locked',
      groupId: 'g-2',
      field: 'children',
      message: 'group-position-locked',
    }),
  })
  await assert.rejects(
    () => queue.commitStrict((latest) => latest),
    (error) =>
      error.code === 'archive-frozen' &&
      error.reason === 'group-position-locked' &&
      error.groupId === 'g-2' &&
      error.field === 'children',
  )
  assert.equal(store.getSnapshot().doc, base)
  assert.equal(store.getSnapshot().banner.code, 'archive-frozen')
})
