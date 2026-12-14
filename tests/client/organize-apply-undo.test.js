// tests/client/organize-apply-undo.test.js
//
// Smart Organize Apply execution, recovery, R3 Apply settlement and Undo restoration.

import test from 'node:test'
import assert from 'node:assert/strict'
import { createApi, ORGANIZE_PROTOCOL } from '../../src/client/api.js'
import { canonicalGroupDoc } from '../../src/core/organize-canonical.js'
import { createOptimisticQueue } from '../../src/client/optimistic.js'
import { createUndoStore } from '../../src/client/organize-undo.js'
import { registryUnhealthyResponse } from '../../src/host/http/respond.js'
import { organizePaths } from '../host/helpers.js'
import {
  NOW,
  memoryStorage,
  baseDoc,
  planItems,
  planGroups,
  okEstimate,
  okPlan,
  appliedDoc,
  appliedEntries,
  settleRun,
  envelope,
  emptyEdits,
  digestDoc,
  makeRunStatus,
  createFakeLock,
  createHarness,
  skipFirstUse,
  openAndRefresh,
  estimateForConfirmation,
  startQuick,
  confirmCurrentPrompt,
  findItem,
  renameEdits,
  retargetEdits,
  holdApplyDigest,
  applyPosts,
  waitForController,
  createRoutedPreview,
  findTestProps,
  createApplySettlementFixture,
  rejectedStatus,
  refusedApply,
  deniedResult,
  renderedText,
  successfulApply,
} from './organize-test-helpers.js'

test('apply flushes, sends the exact draft identity and performs only one host write', async () => {
  const harness = createHarness()
  await startQuick(harness)
  harness.calls.order.length = 0
  assert.equal(await harness.run.apply(), true)
  assert.deepEqual(harness.calls.order, ['flush', 'refresh'])
  assert.equal(harness.calls.commit, 0, 'only Undo uses the generic strict commit')
  assert.equal(harness.api.hostWrites.length, 1)
  const payload = harness.api.calls.find((call) => call.name === 'apply').payload
  assert.deepEqual(payload, { profileId: 'default', runId: 'orgRun-1', hostEpoch: 'host-fixture', planId: 'plan-1',
    baseRevision: 5, draftRevision: 0, applyRevision: 0, attemptId: 'orgApply-2' })
  assert.deepEqual(harness.api.hostWrites[0].groups, [planGroups()[0]])
  assert.deepEqual(harness.api.hostWrites[0].assignments, [
    { sessionId: 's-high', target: { kind: 'new', ref: 'n1' } },
    { sessionId: 's-med', target: { kind: 'existing', id: 'g-1' } },
  ])
  const snapshot = harness.run.getSnapshot()
  assert.equal(snapshot.state, 'done')
  assert.equal(snapshot.applied.length, 2)
  assert.equal(snapshot.plan, null)
  assert.equal(harness.lock.calls.releases, 1)
  assert.equal(snapshot.undo.available, true, 'the baseline was captured after a successful post-check')
  assert.equal(harness.undo.getSnapshot().beforeRevision, 5)
  assert.equal(harness.undo.getSnapshot().afterRevision, 6)
})

test('apply refuses to start the POST when a local write moved the plan revision', async () => {
  const harness = createHarness()
  await startQuick(harness)
  harness.store.dispatch('doc', { doc: { ...baseDoc(), revision: 6 }, revision: 6 })
  // The revision warning disables apply, so force the race through the guard:
  const snapshot = harness.run.getSnapshot()
  assert.equal(snapshot.canApply, false)
  assert.equal(await harness.run.apply(), false)
  assert.equal(harness.api.calls.some((call) => call.name === 'apply'), false)
})

test('a definite server stale result preserves a read-only preview without releasing the host or editor', async () => {
  let stale = false
  const harness = createHarness({ api: {
    plan: () => okPlan(stale ? { code: 'organize-stale', docRevision: 6 } : {}),
    apply: (_input, { reject }) => {
      stale = true
      return { ...reject('organize-stale'), docRevision: 6 }
    },
  } })
  await startQuick(harness)
  assert.equal(await harness.run.apply(), false)
  await settleRun()
  const snapshot = harness.run.getSnapshot()
  assert.equal(snapshot.state, 'ready')
  assert.equal(snapshot.error.key, 'organize.apply.stale')
  assert.equal(snapshot.error.stage, 'apply')
  assert.equal(snapshot.plan.planId, 'plan-1')
  assert.equal(snapshot.canEdit, false)
  assert.equal(snapshot.canRegenerate, true)
  assert.equal(snapshot.canApply, false)
  assert.equal(harness.lock.calls.releases, 0)
  assert.equal(harness.api.calls.some((call) => call.name === 'stop'), false)
  assert.equal(harness.calls.commit, 0)
  assert.equal(harness.undo.getSnapshot(), null)
})

test('host baseline rejection after a competing write keeps the preview and sends no generic commit', async () => {
  const harness = createHarness()
  await startQuick(harness)
  harness.api.handlers.apply = (_input, { reject }) => {
    harness.store.dispatch('doc', { doc: { ...baseDoc(), revision: 6 }, revision: 6 })
    return reject('organize-stale')
  }
  assert.equal(await harness.run.apply(), false)
  const awaiting = harness.run.getSnapshot()
  assert.equal(awaiting.canDeferPreview, false)
  assert.equal(awaiting.canApply, false)
  await settleRun()
  const snapshot = harness.run.getSnapshot()
  assert.equal(snapshot.state, 'ready')
  assert.equal(snapshot.error.key, 'organize.apply.stale')
  assert.notEqual(snapshot.plan, null, 'plan kept for a retry')
  assert.equal(harness.calls.commit, 0)
  assert.equal(harness.api.hostWrites.length, 0)
  assert.equal(harness.undo.getSnapshot(), null)
  assert.equal(snapshot.undo.available, false)
  assert.equal(harness.lock.calls.releases, 0, 'the lock is retained with the preview')
})

test('an old candidate-document response cannot authorize a write or discard', async () => {
  const harness = createHarness()
  await startQuick(harness)
  harness.api.handlers.apply = () => ({ ok: true, status: 200, doc: appliedDoc(), baseRevision: 5, applied: appliedEntries() })
  assert.equal(await harness.run.apply(), false)
  const snapshot = harness.run.getSnapshot()
  assert.equal(snapshot.state, 'ready')
  assert.equal(snapshot.applyUnknown, true)
  assert.equal(harness.run.requestStop(), false)
  assert.equal(harness.calls.commit, 0)
  assert.notEqual(snapshot.plan, null)
  assert.equal(harness.undo.getSnapshot(), null)
  assert.equal(harness.lock.calls.releases, 0)
})

test('a competing document at base+1 is never proof of this Apply', async () => {
  const harness = createHarness()
  await startQuick(harness)
  // Another window committed once: revision matches base+1 but the content is not ours.
  harness.api.handlers.apply = () => {
    harness.store.dispatch('doc', { doc: { ...baseDoc(), revision: 6 }, revision: 6 })
    return { ok: false, status: 409, code: 'conflict' }
  }
  assert.equal(await harness.run.apply(), false)
  const snapshot = harness.run.getSnapshot()
  assert.equal(snapshot.state, 'ready')
  assert.equal(snapshot.applyUnknown, true)
  assert.equal(harness.undo.getSnapshot(), null)
})

test('apply failures keep the preview editable and never capture undo', async () => {
  const failing = createHarness({ api: { apply: (_input, { reject }) => reject() } })
  await startQuick(failing)
  assert.equal(await failing.run.apply(), false)
  await settleRun()
  assert.equal(failing.run.getSnapshot().state, 'ready')
  assert.equal(failing.run.getSnapshot().error.key, 'organize.failed.body')
  assert.equal(failing.undo.getSnapshot(), null)
  assert.equal(await failing.run.apply(), false, 'a retry re-posts instead of committing a stale doc')
  assert.equal(failing.api.calls.filter((call) => call.name === 'apply').length, 2)
  const [first, second] = failing.api.calls.filter(({ name }) => name === 'apply').map(({ payload }) => payload)
  assert.equal(second.applyRevision, first.applyRevision + 1)
  assert.notEqual(second.attemptId, first.attemptId)
  assert.equal(failing.calls.commit, 0)
})

test('apply re-reads the baseline after its own flush and fails when that flush moved the doc', async () => {
  let flushes = 0
  const harness = createHarness({
    onFlush: (store) => {
      flushes += 1
      if (flushes !== 2) return
      // The apply-time flush lands a queued write: the plan snapshot is stale
      // even though nothing else changed, so the POST must never happen.
      store.dispatch('doc', { doc: { ...baseDoc(), revision: 6 }, revision: 6 })
    },
  })
  await startQuick(harness)
  assert.equal(harness.run.getSnapshot().state, 'ready')
  assert.equal(await harness.run.apply(), false)
  const snapshot = harness.run.getSnapshot()
  assert.equal(snapshot.state, 'ready')
  assert.equal(snapshot.plan.planId, 'plan-1')
  assert.equal(snapshot.error.key, 'organize.apply.stale')
  assert.equal(harness.api.calls.some((call) => call.name === 'apply'), false)
  assert.equal(harness.calls.commit, 0)
  assert.equal(harness.undo.getSnapshot(), null)
  assert.equal(harness.lock.calls.releases, 0)
  assert.equal(harness.api.calls.some((call) => call.name === 'stop'), false)
})

test('apply cannot run outside ready and never writes when nothing is selected', async () => {
  const harness = createHarness()
  assert.equal(await harness.run.apply(), false)
  await openAndRefresh(harness)
  assert.equal(await harness.run.apply(), false)
  assert.equal(harness.calls.commit, 0)
})

for (const boundary of ['document flush', 'draft ACK']) {
  test(`Apply refuses a different same-revision GroupDoc during ${boundary}`, async (t) => {
    const gate = Promise.withResolvers()
    const entered = Promise.withResolvers()
    let applyClick = false
    const h = createHarness({
      onFlush: () => {
        if (!applyClick || boundary !== 'document flush') return
        entered.resolve()
        return gate.promise
      },
    })
    t.after(() => h.run.dispose())
    await startQuick(h)
    if (boundary === 'draft ACK') {
      assert.equal(h.run.setTarget('s-med', { kind: 'new', ref: 'n1' }), true)
      h.api.handlers.draft = async ({ edits }) => {
        h.api.setDraft(1, edits)
        entered.resolve()
        await gate.promise
        return { ok: true, status: 200, draftRevision: 1, edits }
      }
    }
    applyClick = true
    const applying = h.run.apply()
    await entered.promise
    assert.deepEqual(applyPosts(h), [])
    const replacement = baseDoc()
    replacement.groups[0].name = 'Same revision, different document'
    h.store.dispatch('doc', { doc: replacement, revision: replacement.revision })
    assert.deepEqual(h.store.getSnapshot().doc, replacement)
    gate.resolve()
    assert.equal(await applying, false)
    assert.deepEqual(applyPosts(h), [])
    assert.equal(h.api.hostWrites.length, 0)
    assert.equal(h.calls.commit, 0)
    const snapshot = h.run.getSnapshot()
    assert.equal(snapshot.state, 'ready')
    assert.equal(snapshot.error.key, 'organize.apply.stale')
    assert.equal(h.undo.getSnapshot(), null)
    if (boundary === 'draft ACK') {
      assert.equal(snapshot.draftStatus.kind, 'saved')
      assert.equal(snapshot.draftStatus.draftRevision, 1)
      assert.equal(findItem(snapshot, 's-med').target.ref, 'n1')
    }
  })
}

test('undo from the controller clears the snapshot on success and keeps it on conflict', async () => {
  const harness = createHarness()
  await startQuick(harness)
  await harness.run.apply()
  assert.equal(harness.run.getSnapshot().undo.available, true)
  assert.equal(await harness.run.undo(), true)
  assert.equal(harness.undo.getSnapshot(), null)
  assert.equal(harness.calls.notify.at(-1).message, 'organize.undo.done')
  assert.equal(harness.run.getSnapshot().undoOutcome, 'organize.undo.done')
  assert.deepEqual(harness.run.getSnapshot().applied, [])

  const conflict = createHarness()
  await startQuick(conflict)
  await conflict.run.apply()
  conflict.calls.commitOverride = () => Object.assign(new Error('conflict'), { code: 'conflict', definitive: true })
  assert.equal(await conflict.run.undo(), false)
  assert.notEqual(conflict.undo.getSnapshot(), null)
  assert.equal(conflict.calls.notify.at(-1).message, 'organize.undo.failed')
})

for (const lostReply of [true, false]) {
  test('reopening a retained result restores the undo outcome (lost reply=' + lostReply + ')', async () => {
    let hostDoc = baseDoc()
    const h = createHarness({
      onHostApply: (doc) => { hostDoc = doc },
      commit: (store) => {
        const api = createApi({ fetchImpl: async (_url, init) => {
          const request = JSON.parse(init.body)
          assert.equal(request.baseRevision, hostDoc.revision)
          const revision = request.baseRevision + 1
          hostDoc = { ...request.doc, revision }
          if (lostReply && revision === 7) throw new TypeError('undo response lost')
          return Response.json({ ok: true, profileId: request.profileId, revision, doc: hostDoc })
        } })
        return createOptimisticQueue({ store, commit: api.commit }).commitStrict
      },
    })
    await startQuick(h)
    assert.equal(await h.run.apply(), true)
    const target = h.run.getSnapshot().run
    const baseline = h.undo.getSnapshot().beforeDoc
    assert.equal(await h.run.undo(), !lostReply)
    assert.deepEqual(hostDoc, { ...baseline, revision: 7 })
    const outcome = lostReply ? 'organize.undo.unknown' : 'organize.undo.done'
    assert.equal(h.run.getSnapshot().undoOutcome, outcome)

    assert.equal(h.run.requestClose(), true)
    assert.equal(h.run.open(), true)
    await settleRun()
    const reopened = h.run.getSnapshot()
    assert.equal(reopened.state, 'done')
    assert.equal(reopened.run.runId, target.runId)
    assert.equal(reopened.run.hostEpoch, target.hostEpoch)
    assert.equal(reopened.undoOutcome, outcome)
    assert.deepEqual(reopened.applied, lostReply ? appliedEntries() : [])
    assert.equal(reopened.undo.reason, lostReply ? 'unknown' : 'empty')
    assert.equal(reopened.undo.available, false)
    assert.equal(reopened.canApply, false)

    if (lostReply) {
      h.store.dispatch('load-success', { doc: baseDoc(), revision: 5, profileId: 'work' })
      h.store.dispatch('load-success', { doc: hostDoc, revision: 7, profileId: 'default' })
      assert.equal(h.run.open({ observeOnly: true }), true)
      await settleRun()
      const newEpoch = h.run.getSnapshot()
      assert.equal(newEpoch.run.runId, target.runId)
      assert.equal(newEpoch.undoOutcome, null)
      assert.deepEqual(newEpoch.applied, appliedEntries())
      assert.equal(newEpoch.applyUnknown, false)
      assert.equal(newEpoch.undo.available, false)
      assert.equal(newEpoch.canApply, false)
    }
  })
}

for (const lostReply of [false, true]) {
  for (const reopenBeforeReply of [false, true]) {
    test(`menu undo survives closing the checking view (lost reply=${lostReply}, early reopen=${reopenBeforeReply})`, async () => {
      let hostDoc = baseDoc()
      const undoWritten = Promise.withResolvers()
      const reply = Promise.withResolvers()
      const h = createHarness({
        onHostApply: (doc) => { hostDoc = doc },
        commit: (store) => {
          const api = createApi({ fetchImpl: async (_url, init) => {
            const request = JSON.parse(init.body)
            assert.equal(request.baseRevision, hostDoc.revision)
            const revision = request.baseRevision + 1
            hostDoc = { ...request.doc, revision }
            if (revision === 7) {
              undoWritten.resolve()
              await reply.promise
              if (lostReply) throw new TypeError('undo response lost')
            }
            return Response.json({ ok: true, profileId: request.profileId, revision, doc: hostDoc })
          } })
          return createOptimisticQueue({ store, commit: api.commit }).commitStrict
        },
      })
      await startQuick(h)
      assert.equal(await h.run.apply(), true)
      const target = h.run.getSnapshot().run
      const baseline = h.undo.getSnapshot().beforeDoc
      assert.equal(h.run.requestClose(), true)
      const undo = h.run.undo()
      await undoWritten.promise
      assert.deepEqual(hostDoc, { ...baseline, revision: 7 })

      assert.equal(h.run.open({ observeOnly: true }), true)
      assert.equal(h.run.getSnapshot().state, 'checking')
      assert.equal(h.run.requestClose(), true)
      if (reopenBeforeReply) {
        assert.equal(h.run.open({ observeOnly: true }), true)
        await settleRun()
        assert.equal(h.run.getSnapshot().state, 'done')
        assert.equal(h.run.getSnapshot().undo.reason, 'pending')
      }

      reply.resolve()
      assert.equal(await undo, !lostReply)
      assert.deepEqual(h.calls.notify, [], 'the closed view does not send a late toast')
      if (!reopenBeforeReply) {
        assert.equal(h.run.open({ observeOnly: true }), true)
        await settleRun()
      }
      const reopened = h.run.getSnapshot()
      assert.equal(reopened.state, 'done')
      assert.equal(reopened.run.runId, target.runId)
      assert.equal(reopened.run.hostEpoch, target.hostEpoch)
      assert.equal(reopened.undoOutcome, lostReply ? 'organize.undo.unknown' : 'organize.undo.done')
      assert.deepEqual(reopened.applied, lostReply ? appliedEntries() : [])
      assert.deepEqual(reopened.undo, { available: false, reason: lostReply ? 'unknown' : 'empty' })
      assert.equal(reopened.canApply, false)
    })
  }
}

test('result undo can retry a verified pre-CAS rejection after recovery', async (t) => {
  const { status, body } = registryUnhealthyResponse()
  const fence = { ok: false, code: 'fence-unavailable', message: 'connection.requestRejection is unavailable; refusing to serve group routes' }
  const cases = [
    ['verified registry 409', () => Response.json(body, { status }), true],
    ['generic 409', () => Response.json({ ok: false, message: 'Conflict' }, { status })],
    ['non-JSON 409', () => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'text/html' } })],
    ['malformed registry rejection', () => Response.json({ ...body, message: null }, { status })],
    ['verified fence 503', () => Response.json(fence, { status: 503 }), true],
    ['generic 503', () => Response.json({ ok: false, message: 'Unavailable' }, { status: 503 })],
    ['I/O 503', () => Response.json({ ...fence, code: 'io' }, { status: 503 })],
    ['non-JSON 503', () => new Response(JSON.stringify(fence), { status: 503, headers: { 'content-type': 'text/html' } })],
    ['malformed fence rejection', () => Response.json({ ...fence, message: ' ' }, { status: 503 })],
    ['fence rejection at wrong HTTP status', () => Response.json(fence, { status: 409 })],
    ['registry rejection at wrong HTTP status', () => Response.json(body, { status: 503 })],
  ]
  for (const [name, rejectUndo, definitive = false] of cases) {
    await t.test(name, async () => {
      let available = true
      const attempted = []
      const h = createHarness({ commit: (store) => {
        const api = createApi({ fetchImpl: async (url, init) => {
          assert.equal(new URL(url).pathname, '/dsh-session-grove/commit')
          assert.equal(init.method, 'POST')
          const request = JSON.parse(init.body)
          attempted.push(request)
          if (!available) return rejectUndo()
          const revision = request.baseRevision + 1
          return Response.json({ ok: true, profileId: request.profileId, revision, doc: { ...request.doc, revision } })
        } })
        return createOptimisticQueue({ store, commit: api.commit }).commitStrict
      } })
      await startQuick(h)
      assert.equal(await h.run.apply(), true)
      const applied = h.store.getSnapshot().doc
      const undo = h.undo.getSnapshot()
      available = false
      assert.equal(await h.run.undo(), false)
      assert.deepEqual(h.store.getSnapshot().doc, applied)
      assert.deepEqual(h.run.getSnapshot().applied, appliedEntries())
      assert.equal(h.run.getSnapshot().undoOutcome, definitive ? 'organize.undo.failed' : 'organize.undo.unknown')
      assert.equal(h.run.getSnapshot().undo.available, definitive)
      assert.deepEqual(h.undo.getSnapshot(), definitive ? undo : { ...undo, unknown: true })

      available = true
      assert.equal(await h.run.undo(), definitive)
      assert.deepEqual(attempted, Array(definitive ? 2 : 1).fill({
        profileId: 'default', baseRevision: applied.revision, doc: undo.beforeDoc,
      }))
      assert.deepEqual(h.store.getSnapshot().doc, definitive ? { ...undo.beforeDoc, revision: applied.revision + 1 } : applied)
      assert.equal(h.run.getSnapshot().undoOutcome, definitive ? 'organize.undo.done' : 'organize.undo.unknown')
    })
  }
})

for (const returnToOriginal of [false, true]) {
  test('queued undo sends no CAS after a same-revision profile change (return=' + returnToOriginal + ')', async () => {
    const writes = []
    let resume
    const wait = new Promise((resolve) => { resume = resolve })
    const h = createHarness({ commit: (store) => {
      const queue = createOptimisticQueue({ store, commit: async (candidate, revision, profileId, options) => {
        writes.push({ candidate, revision, profileId, options })
        const doc = { ...candidate, revision: revision + 1 }
        return { ok: true, commitEnvelope: 'accepted', profileId, revision: doc.revision, doc }
      } })
      return async (updater, options) => {
        await wait
        return queue.commitStrict(updater, options)
      }
    } })
    await startQuick(h)
    assert.equal(await h.run.apply(), true)
    assert.equal(writes.length, 0)
    const applied = h.store.getSnapshot().doc
    const queued = h.run.undo()
    assert.equal(h.run.getSnapshot().undoOutcome, 'pending')
    assert.equal(await h.run.undo(), false)
    assert.equal(h.run.requestClose(), false)
    h.store.dispatch('load-success', { doc: applied, revision: applied.revision, profileId: 'work' })
    if (returnToOriginal) h.store.dispatch('load-success', { doc: applied, revision: applied.revision, profileId: 'default' })
    resume()
    assert.equal(await queued, false)
    assert.equal(writes.length, 0, 'no undo commit HTTP call after the profile epoch changed')
    assert.deepEqual(h.store.getSnapshot().doc, applied)
    assert.deepEqual(h.calls.notify, [])
  })
}

test('previous Undo survives preparation, failures, and background observation until a new Apply succeeds', async () => {
  const h = createHarness()
  await startQuick(h)
  assert.equal(await h.run.apply(), true)
  const previousUndo = h.undo.getSnapshot()
  assert.ok(previousUndo)
  const checkPreviousUndo = () => {
    assert.deepEqual(h.undo.getSnapshot(), previousUndo)
    assert.deepEqual(h.run.getSnapshot().undo, { available: true, reason: null })
  }
  assert.equal(h.run.requestClose(), true)
  assert.equal(h.run.open(), true)
  await settleRun()
  checkPreviousUndo()
  assert.equal(h.run.getSnapshot().canAdjust, true)
  assert.equal(h.run.adjust(), true)
  checkPreviousUndo()

  const estimate = Promise.withResolvers()
  h.api.handlers.estimate = () => estimate.promise
  const estimating = estimateForConfirmation(h)
  await settleRun()
  assert.equal(h.run.getSnapshot().state, 'estimating')
  checkPreviousUndo()
  estimate.resolve({ ok: false, code: 'io' })
  assert.equal(await estimating, false)
  assert.equal(h.run.getSnapshot().state, 'failed')
  checkPreviousUndo()

  h.api.handlers.estimate = () => okEstimate()
  h.api.handlers.runState = 'failed'
  h.api.handlers.runError = { code: 'organize-llm-failed', reason: 'timeout', stage: 'cluster' }
  assert.equal(await estimateForConfirmation(h), true)
  checkPreviousUndo()
  assert.equal(await h.run.confirm(), true)
  await settleRun()
  assert.equal(h.run.getSnapshot().state, 'failed')
  checkPreviousUndo()

  h.api.handlers.runState = 'running'
  h.api.handlers.runError = null
  assert.equal(await estimateForConfirmation(h), true)
  assert.equal(await h.run.confirm(), true)
  await settleRun()
  assert.equal(h.run.getSnapshot().state, 'running')
  assert.equal(h.run.requestClose(), true)
  checkPreviousUndo()
  assert.equal(h.run.open(), true)
  await settleRun()
  assert.equal(h.run.getSnapshot().state, 'running')
  checkPreviousUndo()
  assert.equal(h.api.calls.filter(({ name }) => name === 'start').length, 3)

  const { runId } = h.run.getSnapshot().run
  const beforeDoc = h.store.getSnapshot().doc
  h.api.handlers.plan = () => okPlan({
    planId: 'plan-2',
    snapshot: { ...okPlan().snapshot, docRevision: 6 },
    items: [{
      ...planItems()[1], confidence: 'medium', selected: true, pending: false, target: { kind: 'existing', id: 'g-1' },
    }],
    groups: [],
  })
  h.api.setRunState('ready')
  assert.equal(h.run.requestClose(), true)
  assert.equal(h.run.open(), true)
  await settleRun()
  assert.equal(h.run.getSnapshot().state, 'ready')
  assert.equal(await h.run.claimEditor(), true)
  h.api.handlers.apply = (_input, { reject }) => reject('organize-run-io')
  assert.equal(await h.run.apply(), false)
  await settleRun()
  checkPreviousUndo()
  const nextDoc = {
    ...beforeDoc,
    groups: beforeDoc.groups.map((group) => group.id === 'g-1' ? { ...group, sessionIds: [...group.sessionIds, 's-low'] } : group),
  }
  h.api.handlers.apply = (_input, { reject }) => reject('organize-run-io')
  assert.equal(await h.run.apply(), false)
  await settleRun()
  checkPreviousUndo()
  h.api.handlers.apply = (_input, { succeed }) => succeed({}, nextDoc)
  assert.equal(await h.run.apply(), true)
  const replacement = h.undo.getSnapshot()
  assert.equal(replacement.runId, runId)
  assert.notEqual(replacement.runId, previousUndo.runId)
  assert.equal(replacement.beforeRevision, 6)
  assert.equal(replacement.afterRevision, 7)
  assert.deepEqual(replacement.beforeDoc, beforeDoc)
  assert.equal(h.run.getSnapshot().undo.available, true)
  assert.equal(await h.run.undo(), true)
  assert.deepEqual(h.store.getSnapshot().doc, { ...beforeDoc, revision: 8 })
})

test('undo is unavailable without a snapshot and after the document revision moves', async () => {
  const harness = createHarness()
  assert.equal(await harness.run.undo(), false)
  assert.equal(harness.calls.notify.at(-1).message, 'organize.undoUnavailable')
  await startQuick(harness)
  await harness.run.apply()
  assert.equal(harness.run.requestClose(), true)
  assert.equal(harness.run.open(), true)
  await settleRun()
  assert.equal(harness.run.adjust(), true)
  assert.equal(await estimateForConfirmation(harness), true)
  assert.equal(harness.run.getSnapshot().undo.available, true)
  harness.store.dispatch('doc', { doc: { ...baseDoc(), revision: 7 }, revision: 7 })
  assert.deepEqual(harness.run.getSnapshot().undo, { available: false, reason: 'revision' })
  assert.equal(await harness.run.undo(), false)
  assert.equal(harness.calls.notify.at(-1).message, 'organize.undoUnavailable')
})

test('failed apply never releases and successful CAS stays pinned when release fails', async () => {
  const failing = createHarness()
  await startQuick(failing)
  failing.api.handlers.apply = (_input, { reject }) => reject('organize-run-io')
  assert.equal(await failing.run.apply(), false)
  assert.equal(failing.calls.commit, 0)
  assert.equal(failing.api.hostWrites.length, 0)
  assert.equal(failing.api.calls.some((call) => call.name === 'stop'), false)
  assert.equal(failing.undo.getSnapshot(), null)
  failing.run.dispose()

  const completed = createHarness({ api: { stop: () => ({ ok: false, code: 'network' }) } })
  await startQuick(completed)
  assert.deepEqual(await Promise.all([completed.run.apply(), completed.run.apply()]), [true, false])
  assert.equal(completed.run.getSnapshot().state, 'done')
  assert.equal(await completed.run.apply(), false)
  completed.run.requestClose()
  assert.equal(completed.run.open(), true)
  await settleRun()
  assert.equal(completed.run.getSnapshot().state, 'done')
  assert.equal(await completed.run.apply(), false)
  assert.equal(completed.calls.commit, 0)
  assert.equal(completed.api.hostWrites.length, 1)
  assert.equal(completed.api.calls.filter((call) => call.name === 'stop').length, 0)
  completed.run.dispose()
})

test('a confirmed CAS returns done while the host terminal write is settling', async () => {
  const h = createHarness()
  h.api.handlers.apply = (_input, { succeed }) => {
    h.api.setSettling(true)
    return succeed()
  }
  await startQuick(h)
  assert.equal(await h.run.apply(), true)
  await settleRun()
  assert.equal(h.run.getSnapshot().state, 'done')
  assert.equal(h.run.getSnapshot().run.settling, true)
  assert.equal(await h.run.apply(), false)
  assert.equal(h.api.hostWrites.length, 1)
  assert.equal(h.calls.commit, 0)
  assert.equal(h.api.calls.filter(({ name }) => name === 'stop').length, 0)
})

test('review fix: ambiguous CAS retains preview but blocks any further CAS or release', async () => {
  const h = createHarness()
  await startQuick(h)
  h.api.handlers.apply = () => { throw new TypeError('response dropped') }
  assert.equal(await h.run.apply(), false)
  assert.equal(h.run.getSnapshot().plan.planId, 'plan-1')
  assert.equal(h.run.getSnapshot().canApply, false)
  assert.equal(await h.run.apply(), false)
  assert.equal(h.run.requestStop(), false)
  assert.equal(h.run.requestClose(), true)
  assert.equal(h.run.open(), true)
  await settleRun()
  assert.equal(await h.run.claimEditor(), false)
  assert.equal(await h.run.apply(), false)
  assert.equal(h.calls.commit, 0)
  assert.equal(h.api.calls.filter(({ name }) => name === 'apply').length, 1)
  assert.equal(h.api.calls.some((call) => call.name === 'stop'), false)
  assert.equal(h.undo.getSnapshot(), null)
  const pointer = { profileId: 'default', runId: 'orgRun-1' }
  assert.deepEqual(JSON.parse(h.storage.getItem('dsh-session-grove.organize.commit.v1')), {
    ...pointer, input: h.api.calls.find(({ name }) => name === 'apply').payload,
  })
  h.run.dispose()
  const afterReload = createHarness({ storage: h.storage, api: { runStatus: () => ({
    ok: true, status: 200, run: makeRunStatus(pointer, 'ready'),
  }) } })
  await openAndRefresh(afterReload)
  assert.equal(afterReload.run.getSnapshot().applyUnknown, true)
  assert.equal(afterReload.run.requestStop(), false)
  assert.equal(await afterReload.run.apply(), false)
  assert.equal(afterReload.calls.commit, 0)
})

for (const withAdmission of [false, true]) {
  test(`Apply recovery after reload requires named closure (${withAdmission ? 'matching admission' : 'commit only'})`, async () => {
    const storage = memoryStorage()
    const pointer = { profileId: 'default', runId: 'previous-window' }
    const commitKey = 'dsh-session-grove.organize.commit.v1'
    storage.setItem(commitKey, JSON.stringify(pointer))
    if (withAdmission) storage.setItem('dsh-session-grove.organize.admission.v1', JSON.stringify(pointer))
    let namedReply = { ok: false, status: 404, code: 'not-json' }
    const h = createHarness({ storage, api: {
      runStatus: ({ runId }) => runId ? namedReply : { ok: true, status: 200, run: null },
      candidates: (profileId) => ({ ok: true, profileId, candidates: [{ id: 's-high', title: null, cwd: null }] }),
    } })
    skipFirstUse(h)
    await openAndRefresh(h)
    assert.equal(h.run.getSnapshot().editable, false)
    assert.deepEqual(JSON.parse(storage.getItem(commitKey)), pointer)
    assert.equal(await h.run.start(), false)
    assert.equal(h.api.calls.some(({ name }) => ['candidates', 'estimate', 'start'].includes(name)), false)
    assert.deepEqual(h.api.calls.filter(({ name }) => name === 'run-status').map(({ payload }) => payload), [pointer])

    assert.equal(h.run.requestClose(), true)
    namedReply = { ok: false, status: 404, code: 'organize-run-not-found', admissionState: 'closed' }
    assert.equal(h.run.open(), true)
    await settleRun()
    assert.equal(storage.getItem(commitKey), null)
    assert.deepEqual(h.api.calls.filter(({ name }) => name === 'run-status').map(({ payload }) => payload), [
      pointer, pointer, { profileId: 'default' },
    ])
    assert.equal(h.run.getSnapshot().candidatePicker.state, 'ready')
    assert.equal(h.run.selectCandidates(true), true)
    assert.equal(await h.run.start(), true)
    assert.deepEqual(h.api.calls.find(({ name }) => name === 'estimate').payload.selectedIds, ['s-high'])
    assert.equal(h.api.calls.some(({ name }) => name === 'start'), false)
  })
}

test('Apply recovery waits for active lookup after a named closed run before enabling candidates', async () => {
  const storage = memoryStorage()
  const closed = { profileId: 'default', runId: 'previous-apply' }
  const queued = { profileId: 'default', runId: 'other-window' }
  const commitKey = 'dsh-session-grove.organize.commit.v1'
  storage.setItem(commitKey, JSON.stringify(closed))
  const activeLookup = Promise.withResolvers()
  const h = createHarness({ storage, api: {
    runStatus: ({ runId }) => runId
      ? { ok: true, status: 200, run: makeRunStatus(closed, 'closed') }
      : activeLookup.promise,
    candidates: (profileId) => ({ ok: true, profileId, candidates: [{ id: 's-high', title: null, cwd: null }] }),
  } })
  skipFirstUse(h)
  await openAndRefresh(h)

  assert.equal(storage.getItem(commitKey), null)
  assert.equal(h.run.getSnapshot().checkingRun, true, 'the active lookup has not settled')
  assert.equal(h.run.getSnapshot().editable, false)
  assert.equal(h.run.getSnapshot().canStart, false)
  assert.equal(h.run.getSnapshot().candidatePicker.state, 'idle')
  assert.deepEqual(h.api.calls.filter(({ name }) => name === 'run-status').map(({ payload }) => payload), [
    closed, { profileId: 'default' },
  ])

  activeLookup.resolve({ ok: true, status: 200, run: makeRunStatus(queued, 'queued') })
  await settleRun()
  const snapshot = h.run.getSnapshot()
  assert.equal(snapshot.checkingRun, false)
  assert.equal(snapshot.run.runId, queued.runId)
  assert.equal(snapshot.run.state, 'queued')
  assert.equal(snapshot.editable, false)
  assert.equal(snapshot.canStart, false)
  assert.equal(h.api.calls.every(({ name }) => ['status', 'run-status'].includes(name)), true)
})

test('Apply recovery discovers the active run after an observed ready run closes', async () => {
  const storage = memoryStorage()
  const previous = { profileId: 'default', runId: 'previous-apply' }
  const queued = { profileId: 'default', runId: 'other-window' }
  const commitKey = 'dsh-session-grove.organize.commit.v1'
  storage.setItem(commitKey, JSON.stringify(previous))
  const activeLookup = Promise.withResolvers()
  let namedRun = makeRunStatus(previous, 'ready')
  let at = NOW
  let poll
  const h = createHarness({ storage, now: () => at, timers: {
    setTimeout(fn) { poll = fn; return fn }, clearTimeout() {},
  }, api: {
    runStatus: ({ runId }) => runId ? { ok: true, status: 200, run: namedRun } : activeLookup.promise,
    candidates: (profileId) => ({ ok: true, profileId, candidates: [{ id: 's-high', title: null, cwd: null }] }),
  } })
  const queries = () => h.api.calls.filter(({ name }) => name === 'run-status').map(({ payload }) => payload)
  skipFirstUse(h)
  await openAndRefresh(h)

  assert.equal(h.run.getSnapshot().run.state, 'ready')
  assert.equal(h.run.getSnapshot().editable, false)
  assert.deepEqual(JSON.parse(storage.getItem(commitKey)), previous)
  assert.deepEqual(queries(), [previous])

  namedRun = makeRunStatus(previous, 'closed', 2)
  at += 2000
  poll()
  await settleRun()

  assert.deepEqual(queries(), [previous, previous, { profileId: 'default' }])
  assert.equal(storage.getItem(commitKey), null)
  assert.equal(h.run.getSnapshot().checkingRun, true)
  assert.equal(h.run.getSnapshot().editable, false)
  assert.equal(h.run.getSnapshot().canStart, false)
  assert.equal(h.run.getSnapshot().candidatePicker.state, 'idle')

  activeLookup.resolve({ ok: true, status: 200, run: makeRunStatus(queued, 'queued') })
  await settleRun()
  const snapshot = h.run.getSnapshot()
  assert.equal(snapshot.checkingRun, false)
  assert.equal(snapshot.run.runId, queued.runId)
  assert.equal(snapshot.run.state, 'queued')
  assert.equal(snapshot.editable, false)
  assert.equal(snapshot.canStart, false)
  assert.deepEqual(queries(), [previous, previous, { profileId: 'default' }])
  assert.equal(h.api.calls.some(({ name }) => ['candidates', 'estimate', 'start'].includes(name)), false)
})

test('Apply recovery keeps a different admission as the first named query', async () => {
  const storage = memoryStorage()
  const commitKey = 'dsh-session-grove.organize.commit.v1'
  const admissionKey = 'dsh-session-grove.organize.admission.v1'
  const committing = { profileId: 'default', runId: 'previous-apply' }
  const posted = { profileId: 'default', runId: 'new-admission' }
  storage.setItem(commitKey, JSON.stringify(committing))
  storage.setItem(admissionKey, JSON.stringify(posted))
  const h = createHarness({ storage, api: {
    runStatus: ({ runId }) => {
      if (runId === posted.runId) return { ok: false, status: 404, code: 'organize-run-not-found', admissionState: 'closed' }
      if (runId === committing.runId) return { ok: true, status: 200, run: makeRunStatus(committing, 'closed') }
      return { ok: true, status: 200, run: null }
    },
  } })
  skipFirstUse(h)
  await openAndRefresh(h)
  assert.deepEqual(h.api.calls.filter(({ name }) => name === 'run-status').map(({ payload }) => payload), [
    posted, { profileId: 'default' },
  ])
  assert.equal(storage.getItem(admissionKey), null)
  assert.deepEqual(JSON.parse(storage.getItem(commitKey)), committing)
  assert.equal(await h.run.start(), false)

  assert.equal(h.run.requestClose(), true)
  assert.equal(h.run.open(), true)
  await settleRun()
  assert.deepEqual(h.api.calls.filter(({ name }) => name === 'run-status').map(({ payload }) => payload), [
    posted, { profileId: 'default' }, committing, { profileId: 'default' },
  ])
  assert.equal(storage.getItem(commitKey), null)
  assert.equal(h.run.getSnapshot().canStart, true)
  assert.equal(h.api.calls.some(({ name }) => name === 'start'), false)
})

test('Apply recovery can observe an in-memory attempt after closing before terminal status', async () => {
  const storage = memoryStorage()
  const { setItem } = storage
  const commitKey = 'dsh-session-grove.organize.commit.v1'
  storage.setItem = (key, value) => { if (key !== commitKey) setItem(key, value) }
  const h = createHarness({ storage, api: { apply: () => ({ ok: false, code: 'network' }) } })
  await startQuick(h)
  assert.equal(await h.run.apply(), false)
  assert.equal(h.run.requestClose(), true)
  assert.equal(storage.getItem(commitKey), null)
  assert.equal(storage.getItem('dsh-session-grove.organize.admission.v1'), null)
  storage.removeItem('dsh-session-grove.organize.run.v1')
  h.api.calls.length = 0
  h.api.handlers.runStatus = ({ runId }) => runId
    ? { ok: false, status: 404, code: 'organize-run-not-found', admissionState: 'closed' }
    : { ok: true, status: 200, run: null }

  assert.equal(h.run.open(), true)
  await settleRun()
  assert.deepEqual(h.api.calls.filter(({ name }) => name === 'run-status').map(({ payload }) => payload), [
    { profileId: 'default', runId: 'orgRun-1' }, { profileId: 'default' },
  ])
  assert.equal(h.run.getSnapshot().canStart, true)
  assert.equal(h.api.calls.some(({ name }) => name === 'start'), false)
})

test('an unresolved local Apply blocks old Undo until exact rejection', async () => {
  const delivery = Promise.withResolvers()
  const entered = Promise.withResolvers()
  const h = createHarness({ api: { async apply(input, { reject }) {
    entered.resolve(input)
    await delivery.promise
    return reject()
  } } })
  await startQuick(h)
  h.undo.capture({ profileId: 'default', beforeDoc: baseDoc(), beforeRevision: 4, afterRevision: 5 })
  const applying = h.run.apply()
  await entered.promise
  assert.equal(h.run.getSnapshot().undo.available, false)
  assert.equal(await h.run.undo(), false)
  assert.equal(h.calls.commit, 0)
  delivery.resolve()
  assert.equal(await applying, false)
  assert.equal(h.run.getSnapshot().undo.available, true)
  assert.equal(await h.run.undo(), true)
  assert.equal(h.calls.commit, 1)
})

test('Apply accepts the confirmed canonical document when it is restored at the same revision before posting', async (t) => {
  const digest = holdApplyDigest(t)
  const h = createHarness()
  t.after(() => { digest.release(); h.run.dispose() })
  await startQuick(h)
  const before = h.store.getSnapshot().doc
  const applying = h.run.apply()
  await digest.entered
  assert.deepEqual(applyPosts(h), [])

  const changed = structuredClone(before)
  changed.groups[0].name = 'Temporary replacement'
  h.store.dispatch('doc', { doc: changed, revision: before.revision })
  assert.notEqual(canonicalGroupDoc(h.store.getSnapshot().doc), canonicalGroupDoc(before))
  h.store.dispatch('doc', { doc: structuredClone(before), revision: before.revision })
  digest.release()

  assert.equal(await applying, true)
  assert.deepEqual(applyPosts(h).map(({ baseRevision }) => baseRevision), [before.revision])
  assert.equal(h.api.hostWrites.length, 1)
  assert.equal(h.calls.commit, 0)
})

for (const change of ['different content', 'different revision', 'equivalent copy', 'lost editor lock']) {
  test(`Apply checks the last synchronous notification before the first POST: ${change}`, async (t) => {
    const digest = holdApplyDigest(t)
    const h = createHarness()
    t.after(() => { digest.release(); h.run.dispose() })
    await startQuick(h)
    const before = h.store.getSnapshot().doc
    h.undo.capture({ profileId: 'default', beforeDoc: { ...baseDoc(), revision: 4 }, beforeRevision: 4, afterRevision: 5 })
    const oldUndo = h.undo.getSnapshot()
    const applying = h.run.apply()
    await digest.entered

    const replacement = structuredClone(before)
    if (change === 'different content') replacement.groups[0].name = 'Changed in the last notification'
    if (change === 'different revision') replacement.revision += 1
    let postsAtNotification
    const unsubscribe = h.run.subscribe((snapshot) => {
      if (snapshot.state !== 'applying' || postsAtNotification !== undefined) return
      postsAtNotification = applyPosts(h).length
      if (change === 'lost editor lock') {
        h.lock.mine = false
        h.lock.other = true
      } else {
        h.store.dispatch('doc', { doc: replacement, revision: replacement.revision })
      }
    })
    t.after(unsubscribe)
    digest.release()

    const outcome = await applying
    assert.equal(postsAtNotification, 0, 'the subscriber runs before the first transport call')
    if (change === 'equivalent copy') {
      assert.equal(outcome, true)
      assert.deepEqual(applyPosts(h).map(({ baseRevision }) => baseRevision), [before.revision])
      assert.equal(h.api.hostWrites.length, 1)
      return
    }
    assert.deepEqual(applyPosts(h), [])
    assert.equal(outcome, false)
    assert.equal(h.api.hostWrites.length, 0)
    assert.equal(h.calls.commit, 0)
    assert.equal(h.storage.getItem('dsh-session-grove.organize.commit.v1'), null)
    assert.equal(await h.run.retryApply(), false)
    const snapshot = h.run.getSnapshot()
    assert.equal(snapshot.state, 'ready')
    assert.equal(snapshot.applyUnknown, false)
    assert.deepEqual(h.undo.getSnapshot(), oldUndo)
    assert.deepEqual(snapshot.undo, change === 'different revision'
      ? { available: false, reason: 'revision' } : { available: true, reason: null })
    if (change === 'different content') assert.equal(snapshot.error.key, 'organize.apply.stale')
    else assert.equal(snapshot.canApply, false)
  })
}

for (const { update, revision, applyRevision, changedContent } of [
  { update: 'new target', revision: 1, applyRevision: 0, changedContent: true },
  { update: 'Result held', revision: 1, applyRevision: 0, changedContent: true },
  { update: 'different edits at the same revision', revision: 0, applyRevision: 0, changedContent: true },
  { update: 'same edits at a newer revision', revision: 1, applyRevision: 0, changedContent: false },
  { update: 'same draft at a newer Apply revision', revision: 0, applyRevision: 1, changedContent: false },
]) {
  test(`Apply requires a new click when draft authority changes during digest: ${update}`, async (t) => {
    const digest = holdApplyDigest(t)
    const h = createHarness()
    await startQuick(h)
    const initial = h.run.getSnapshot()
    assert.deepEqual(findItem(initial, 's-med').target, { kind: 'existing', id: 'g-1' })
    assert.equal(initial.canApply, true)

    const applying = h.run.apply()
    await digest.entered
    const result = Promise.withResolvers()
    const readResult = h.api.organizeRunResult
    if (update === 'Result held') {
      h.api.organizeRunResult = async (input) => {
        await result.promise
        return readResult(input)
      }
    }
    h.api.setDraft(revision, changedContent ? retargetEdits() : emptyEdits())
    h.api.setApplyRevision(applyRevision)
    h.run.retryObservation()
    await settleRun()
    const updated = h.run.getSnapshot()
    assert.equal(updated.run.runId, initial.run.runId)
    assert.equal(updated.run.hostEpoch, initial.run.hostEpoch)
    assert.equal(updated.plan.planId, initial.plan.planId)
    assert.equal(updated.run.draftRevision, revision)
    assert.equal(updated.run.applyRevision, applyRevision)
    assert.equal(updated.draftStatus.draftRevision, update === 'Result held' ? 0 : revision)
    const currentTarget = changedContent ? { kind: 'new', ref: 'n1' } : { kind: 'existing', id: 'g-1' }
    if (update !== 'Result held') assert.deepEqual(findItem(updated, 's-med').target, currentTarget)

    digest.release()
    const outcome = await applying
    assert.deepEqual(applyPosts(h), [], 'the first click must issue zero Apply POSTs')
    assert.equal(h.api.hostWrites.length, 0)
    assert.equal(h.calls.commit, 0)
    assert.equal(outcome, false)
    assert.equal(await h.run.retryApply(), false)
    if (update === 'Result held') assert.equal(h.run.getSnapshot().canApply, false)
    result.resolve()
    await settleRun()

    const current = h.run.getSnapshot()
    assert.equal(current.open, true)
    assert.equal(current.state, 'ready')
    assert.equal(current.canApply, true)
    assert.equal(current.canRegenerate, false)
    assert.deepEqual(findItem(current, 's-med').target, currentTarget)
    assert.equal(await h.run.apply(), true)
    assert.deepEqual(applyPosts(h).map((post) => [post.draftRevision, post.applyRevision]), [[revision, applyRevision]])
    assert.equal(h.api.hostWrites.length, 1)
    assert.deepEqual(h.api.hostWrites[0].assignments.find(({ sessionId }) => sessionId === 's-med')?.target, currentTarget)
  })
}

test('a foreign window Apply guard arriving during digest cannot be overwritten by this click', async (t) => {
  const digest = holdApplyDigest(t)
  const h = createHarness()
  await startQuick(h)
  const applying = h.run.apply()
  await digest.entered
  const { profileId, runId, hostEpoch, draftRevision, applyRevision } = h.run.getSnapshot().run
  const input = { profileId, runId, hostEpoch, planId: 'plan-1', draftRevision, applyRevision,
    attemptId: 'other-window', baseRevision: 5 }
  const key = 'dsh-session-grove.organize.commit.v1'
  const marker = JSON.stringify({ profileId, runId, input })
  h.storage.setItem(key, marker)
  digest.release()

  const outcome = await applying
  assert.deepEqual(applyPosts(h), [])
  assert.equal(h.api.hostWrites.length, 0)
  assert.equal(h.calls.commit, 0)
  assert.equal(outcome, false)
  assert.equal(h.storage.getItem(key), marker)
  assert.equal(h.run.getSnapshot().canApply, false)
  assert.equal(await h.run.retryApply(), false)
})

for (const proof of ['ACK', 'Result']) {
  test(`Apply commits the clicked dirty draft when its own save is confirmed by ${proof}`, async () => {
    const h = createHarness()
    const ack = Promise.withResolvers()
    await startQuick(h)
    h.api.handlers.draft = (input) => {
      assert.equal(input.draftRevision, 0)
      assert.deepEqual(input.edits, retargetEdits())
      h.api.setDraft(1, input.edits)
      return ack.promise
    }
    assert.equal(h.run.setTarget('s-med', { kind: 'new', ref: 'n1' }), true)
    const applying = h.run.apply()
    await settleRun()
    assert.equal(h.api.calls.filter(({ name }) => name === 'draft').length, 1)
    assert.deepEqual(applyPosts(h), [])
    if (proof === 'ACK') ack.resolve({ ok: true, status: 200, draftRevision: 1, edits: retargetEdits() })
    else h.run.retryObservation()

    assert.equal(await applying, true)
    assert.deepEqual(applyPosts(h).map(({ draftRevision }) => draftRevision), [1])
    assert.equal(h.api.hostWrites.length, 1)
    assert.deepEqual(h.api.hostWrites[0].assignments.find(({ sessionId }) => sessionId === 's-med')?.target,
      { kind: 'new', ref: 'n1' })
    if (proof === 'Result') ack.resolve({ ok: false, code: 'network' })
    await settleRun()
    assert.equal(h.run.getSnapshot().state, 'done')
    assert.equal(applyPosts(h).length, 1)
  })

  test(`Apply rejects a save ${proof} that only confirms the clicked edits at a later revision`, async () => {
    const h = createHarness()
    const ack = Promise.withResolvers()
    await startQuick(h)
    h.api.handlers.draft = (input) => {
      assert.equal(input.draftRevision, 0)
      assert.deepEqual(input.edits, retargetEdits())
      h.api.setDraft(2, input.edits)
      return ack.promise
    }
    assert.equal(h.run.setTarget('s-med', { kind: 'new', ref: 'n1' }), true)
    const applying = h.run.apply()
    await settleRun()
    assert.equal(h.api.calls.filter(({ name }) => name === 'draft').length, 1)
    if (proof === 'ACK') ack.resolve({ ok: true, status: 200, draftRevision: 2, edits: retargetEdits() })
    else h.run.retryObservation()

    const outcome = await applying
    assert.deepEqual(applyPosts(h), [])
    assert.equal(h.api.hostWrites.length, 0)
    assert.equal(h.calls.commit, 0)
    assert.equal(outcome, false)
    assert.equal(await h.run.retryApply(), false)
    ack.resolve({ ok: false, code: 'network' })
    await settleRun()
    const current = h.run.getSnapshot()
    assert.equal(current.state, 'ready')
    assert.equal(current.draftStatus.draftRevision, 2)
    assert.equal(current.canApply, true)
    assert.deepEqual(findItem(current, 's-med').target, { kind: 'new', ref: 'n1' })
    assert.equal(await h.run.apply(), true)
    assert.deepEqual(applyPosts(h).map(({ draftRevision }) => draftRevision), [2])
    assert.equal(h.api.hostWrites.length, 1)
  })
}

test('an unresolved Apply replays only its original bytes and ignores a same-revision document hint', async () => {
  const h = createHarness()
  await startQuick(h)
  let first = true
  h.api.handlers.apply = (input, { succeed }) => {
    if (first) {
      first = false
      return { ok: false, code: 'network' }
    }
    return succeed()
  }
  assert.equal(await h.run.apply(), false)
  assert.equal(h.run.getSnapshot().canRetryApply, true)
  assert.equal(h.run.getSnapshot().applyUnknown, true)
  assert.equal(await h.run.apply(), false)
  assert.equal(h.run.requestDismiss(), false)
  assert.equal(await h.run.retryApply(), true)
  const [initial, replay] = h.api.calls.filter(({ name }) => name === 'apply').map(({ payload }) => JSON.stringify(payload))
  assert.equal(replay, initial)
  assert.equal(h.api.hostWrites.length, 1)
  assert.equal(h.calls.commit, 0)
  assert.equal(h.run.getSnapshot().undo.available, true)
})

test('a named receipt recovers a lost Apply ACK, forces refresh, and captures exactly one Undo', async () => {
  const undo = createUndoStore()
  const capture = undo.capture
  let captures = 0
  undo.capture = (entry) => { captures += 1; return capture(entry) }
  const h = createHarness({ undo, api: { apply(_input, { succeed }) {
    succeed()
    return { ok: false, code: 'network' }
  } } })
  await startQuick(h)
  await h.run.apply()
  await settleRun()
  assert.equal(h.run.getSnapshot().state, 'done')
  assert.equal(h.store.getSnapshot().revision, 6, 'the fake sent no document notification')
  assert.equal(h.calls.order.filter((step) => step === 'refresh').length, 1)
  assert.equal(h.api.hostWrites.length, 1)
  assert.equal(h.calls.commit, 0)
  const read = h.api.calls.filter(({ name }) => name === 'result').at(-1).payload
  assert.deepEqual(read, { profileId: 'default', runId: 'orgRun-1' })
  h.run.retryObservation()
  await settleRun()
  assert.equal(captures, 1)
  assert.equal(h.run.getSnapshot().undo.available, true)
})

test('an accepted 202 pins Apply while a queued status read still says ready', async () => {
  const h = createHarness()
  await startQuick(h)
  const old = h.run.getSnapshot().run
  h.api.organizeRunStatus = async () => envelope(old)
  h.api.handlers.apply = (input) => envelope({
    ...makeRunStatus(input, 'applying', old.seq + 1), attemptId: input.attemptId, applyOutcome: 'applying',
  }, 202)
  await h.run.apply()
  await settleRun()
  assert.equal(h.run.getSnapshot().state, 'applying')
  assert.equal(h.run.getSnapshot().undo.available, false)
  assert.equal(h.run.requestClose(), false)
  assert.equal(await h.run.apply(), false)
  assert.equal(await h.run.retryApply(), false)
  assert.equal(h.api.calls.filter(({ name }) => name === 'apply').length, 1)
  assert.equal(h.calls.commit, 0)
})

for (const reason of ['different baseline digest', 'later document revision']) {
  test(`a matching attempt receipt is visible but cannot supply Undo with a ${reason}`, async () => {
    const h = createHarness({ api: { apply(_input, { succeed }) {
      if (reason === 'later document revision') {
        const result = succeed()
        h.store.dispatch('doc', { doc: { ...baseDoc(), revision: 7 }, revision: 7 })
        return result
      }
      return succeed({ baselineDigest: '0'.repeat(64) })
    } } })
    await startQuick(h)
    assert.equal(await h.run.apply(), true)
    assert.equal(h.run.getSnapshot().state, 'done')
    assert.deepEqual(h.run.getSnapshot().applied, appliedEntries())
    assert.equal(h.run.getSnapshot().undo.available, false)
    assert.equal(h.undo.getSnapshot(), null)
    assert.equal(await h.run.undo(), false)
    assert.equal(h.calls.order.filter((step) => step === 'refresh').length, 1)
    assert.equal(h.calls.commit, 0)
  })
}

test('a local unknown Apply pauses old Undo until confirmed discard, then uses its original revision guard', async (t) => {
  for (const changesRevision of [false, true]) {
    await t.test(changesRevision ? 'revision moves independently' : 'revision unchanged', async () => {
      const discard = Promise.withResolvers()
      const h = createHarness({ api: { stop: () => discard.promise } })
      await startQuick(h)
      h.undo.capture({ profileId: 'default', beforeDoc: { ...baseDoc(), revision: 4 }, beforeRevision: 4, afterRevision: 5 })
      const priorUndo = h.undo.getSnapshot()
      h.api.handlers.apply = (input) => {
        h.api.setOutcome({ attemptId: input.attemptId, applyOutcome: 'unknown' })
        h.api.setRunState('apply-unknown')
        return { ok: false, code: 'network' }
      }
      assert.equal(await h.run.apply(), false)
      await settleRun()
      const authority = h.run.getSnapshot().run
      assert.equal(authority.state, 'apply-unknown')
      assert.deepEqual(h.undo.getSnapshot(), priorUndo)
      assert.deepEqual(h.run.getSnapshot().undo, { available: false, reason: 'pending' })
      assert.equal(await h.run.undo(), false)
      if (changesRevision) h.store.dispatch('doc', { doc: { ...baseDoc(), revision: 6 }, revision: 6 })
      assert.equal(h.run.requestDismiss(), true)
      const stopping = confirmCurrentPrompt(h.run)
      assert.deepEqual(h.run.getSnapshot().undo, { available: false, reason: 'pending' })
      discard.resolve(envelope({ ...authority, state: 'closed', seq: authority.seq + 2 }))
      assert.equal(await stopping, true)
      assert.equal(h.run.getSnapshot().open, false)
      assert.deepEqual(h.undo.getSnapshot(), priorUndo)
      assert.deepEqual(h.run.getSnapshot().undo, changesRevision
        ? { available: false, reason: 'revision' } : { available: true, reason: null })
      assert.equal(h.calls.commit, 0)
      assert.equal(h.api.hostWrites.length, 0)
      assert.equal(await h.run.undo(), !changesRevision)
      assert.equal(h.calls.commit, changesRevision ? 0 : 1)
    })
  }
})

test('cross-window unknown Apply keeps old Undo through authoritative v2 discard', async (t) => {
  for (const localApply of [false, true]) {
    await t.test(localApply ? 'local Apply, other window discards' : 'other window Apply, local discard', async (t) => {
      const host = await createRoutedPreview(t)
      const storage = memoryStorage()
      let deliveredApply
      const intercept = (request, send) => {
        if (request.path !== organizePaths.apply) return send()
        deliveredApply = request.body
        throw new TypeError('synthetic Apply response loss')
      }
      const h = host.window({ storage, ...(localApply && { intercept }) })
      // Exercise a foreign unknown even when this page has no stored Apply marker.
      const other = host.window(localApply ? { storage } : { intercept })
      h.undo.capture({ profileId: 'default', beforeDoc: { ...baseDoc(), revision: 0 }, beforeRevision: 0, afterRevision: 1 })
      const priorUndo = h.undo.getSnapshot()
      const assertPaused = async () => {
        assert.deepEqual(h.undo.getSnapshot(), priorUndo)
        assert.deepEqual(h.run.getSnapshot().undo, { available: false, reason: 'pending' })
        assert.equal(await h.run.undo(), false)
        await host.assertNoWrites(h, other)
      }
      const applying = localApply ? h : other
      await openAndRefresh(applying)
      await waitForController(applying, (snapshot) => snapshot.stopAction === 'release' && snapshot.state === 'ready')
      assert.equal(await applying.run.claimEditor(), true)
      assert.equal(await applying.run.apply(), false)
      assert.equal(deliveredApply.protocol, ORGANIZE_PROTOCOL)
      // Model a crash after the Apply intent became durable and before the document CAS.
      await host.remount(deliveredApply)
      if (localApply) h.run.retryObservation()
      else await openAndRefresh(h)
      await waitForController(h, (snapshot) => snapshot.run?.state === 'apply-unknown' && snapshot.stopAction === 'release')
      await assertPaused()

      const discarding = localApply ? other : h
      if (localApply) {
        await openAndRefresh(other)
        await waitForController(other, (snapshot) => snapshot.stopAction === 'release')
      } else {
        assert.equal(h.run.requestClose(), true)
        await assertPaused()
        assert.equal(h.run.open(), true)
        await waitForController(h, (snapshot) => snapshot.stopAction === 'release')
      }
      assert.equal(discarding.run.requestDismiss(), true)
      assert.equal(await confirmCurrentPrompt(discarding.run), true)
      assert.equal(discarding.run.getSnapshot().open, false)
      if (localApply) {
        await assertPaused()
        h.run.retryObservation()
        await waitForController(h, (snapshot) => snapshot.run?.state === 'closed')
      }
      assert.deepEqual(h.undo.getSnapshot(), priorUndo)
      assert.deepEqual(h.run.getSnapshot().undo, { available: true, reason: null })
      const release = host.requests.filter(({ path }) => path === organizePaths.cancel)
      assert.equal(release.length, 1)
      assert.equal(release[0].body.expectedState, 'apply-unknown')
      await host.assertNoWrites(h, other)
    })
  }
})

test('a foreign successful Apply pauses old Undo until its receipt is read', async () => {
  const h = createHarness()
  await startQuick(h)
  h.undo.capture({ profileId: 'default', beforeDoc: { ...baseDoc(), revision: 4 }, beforeRevision: 4, afterRevision: 5 })
  const priorUndo = h.undo.getSnapshot()
  const run = h.run.getSnapshot().run
  const result = Promise.withResolvers()
  h.api.handlers.runResult = () => result.promise
  h.api.setOutcome({ attemptId: 'foreign-success', applyOutcome: 'success' })
  h.api.setRunState('closed')
  h.run.retryObservation()
  await settleRun()
  assert.equal(h.run.getSnapshot().state, 'applying')
  assert.deepEqual(h.undo.getSnapshot(), priorUndo)
  assert.deepEqual(h.run.getSnapshot().undo, { available: false, reason: 'pending' })
  assert.equal(await h.run.undo(), false)
  assert.equal(h.calls.commit, 0)

  result.resolve({
    ok: true, status: 200, protocol: ORGANIZE_PROTOCOL, runId: run.runId,
    receipt: {
      profileId: run.profileId, runId: run.runId, planId: 'plan-1', attemptId: 'foreign-success',
      draftRevision: run.draftRevision, baseRevision: 5, afterRevision: 6, baselineDigest: digestDoc(baseDoc()),
      applied: appliedEntries(), skipped: [],
    },
  })
  await settleRun()
  assert.equal(h.run.getSnapshot().state, 'done')
  assert.equal(h.undo.getSnapshot(), null)
  assert.deepEqual(h.run.getSnapshot().undo, { available: false, reason: 'empty' })
  assert.equal(h.calls.order.filter((step) => step === 'refresh').length, 1)
})

test('exact Apply receipt takes precedence over cached Applying in the wizard', async (t) => {
  for (const scenario of ['held Status', 'forbidden Status', 'missing matching Undo', 'different Applying attempt']) {
    await t.test(scenario, async (t) => {
      const before = baseDoc()
      const after = { ...before, revision: 6, groups: [{ ...before.groups[0], sessionIds: ['s-high'] }] }
      const h = await createApplySettlementFixture(t, {}, null, {
        refreshDocument: async (store) => store.dispatch('doc', { doc: after, revision: after.revision }),
      })
      const { input, resolve, finished } = await h.post()
      const applying = { state: 'applying', stage: 'apply', attemptId: input.attemptId, applyOutcome: 'applying' }
      await h.poll(applying, deniedResult)
      assert.equal(h.run.getSnapshot().run.attemptId, input.attemptId)
      assert.equal(h.run.getSnapshot().run.state, 'applying')
      assert.ok(h.view('applying', 'div'))
      assert.equal(h.run.requestClose(), false)
      assert.deepEqual(h.run.getSnapshot().undo, { available: false, reason: 'pending' })

      const nextRead = h.reads.status + 1
      const status = scenario === 'different Applying attempt' ? null : h.holdStatus()
      const noUndo = scenario === 'missing matching Undo'
      resolve(successfulApply(input, noUndo ? { baselineDigest: '0'.repeat(64) } : {}))
      assert.equal(await finished, true)
      await waitForController(h, () => h.reads.status >= nextRead)
      if (scenario === 'forbidden Status') {
        status.resolve(deniedResult())
        await waitForController(h, (frame) => frame.statusError?.code === 'forbidden')
      }
      const complete = h.run.getSnapshot()
      assert.equal(complete.state, 'done')
      assert.equal(complete.run.state, 'applying', 'the cached Status is still Applying')
      assert.equal(complete.run.attemptId, input.attemptId)
      assert.deepEqual(h.store.getSnapshot().doc, after)
      assert.equal(h.calls.order.filter((step) => step === 'refresh').length, 1)
      if (scenario === 'forbidden Status') assert.deepEqual(complete.undo, { available: true, reason: null })
      const tree = h.render((key, params) => params ? key + ' ' + Object.values(params).join(' ') : key)
      assert.equal(findTestProps(tree, 'session-groups-organize-done', 'div')?.children, 'organize.done.summary 1')
      assert.match(renderedText(tree), /Skipped session.*organize\.apply\.skipped organize\.warning\.titleChanged/)
      assert.equal(findTestProps(tree, 'session-groups-organize-applying'), null)
      assert.equal(h.button('close').disabled, false)
      assert.equal(h.button('undo').disabled, noUndo)

      if (scenario === 'different Applying attempt') {
        await h.poll({ ...applying, attemptId: 'another-attempt', applyRevision: input.applyRevision + 1 }, deniedResult)
        assert.equal(h.run.getSnapshot().run.attemptId, 'another-attempt')
        assert.ok(h.view('applying', 'div'))
        assert.deepEqual(h.run.getSnapshot().undo, { available: false, reason: 'pending' })
        assert.equal(h.run.requestClose(), false)
        assert.equal(await h.run.undo(), false)
        assert.equal(h.calls.commit, 0)
      } else if (scenario === 'held Status') {
        assert.equal(h.button('close').onClick(), true)
        assert.equal(h.run.getSnapshot().open, false)
        assert.equal(await h.run.undo(), true)
        assert.equal(await h.run.undo(), false)
        assert.deepEqual(h.store.getSnapshot().doc, { ...before, revision: 7 })
        assert.equal(h.calls.commit, 1)
      } else {
        assert.equal(await h.button('undo').onClick(), !noUndo)
        assert.equal(await h.run.undo(), false)
        assert.deepEqual(h.store.getSnapshot().doc, noUndo ? after : { ...before, revision: 7 })
        assert.equal(h.calls.commit, noUndo ? 0 : 1)
        assert.equal(h.button('close').onClick(), true)
        assert.equal(h.run.getSnapshot().open, false)
      }
      assert.deepEqual(h.posts.map(({ path }) => path), [organizePaths.apply])
    })
  }
})

test('a late successful Apply ACK cannot replace the current Applying attempt', async (t) => {
  const h = await createApplySettlementFixture(t)
  const { input, resolve, finished } = await h.post()
  await h.poll({
    state: 'applying', attemptId: 'new-attempt', applyOutcome: 'applying', applyRevision: input.applyRevision + 1,
  }, deniedResult)
  const { run } = h.run.getSnapshot()
  assert.equal(run.attemptId, 'new-attempt')
  resolve(successfulApply(input))
  await finished
  assert.equal(h.run.getSnapshot().state, 'applying')
  assert.deepEqual(h.run.getSnapshot().applied, [])
  assert.equal(h.run.getSnapshot().run, run)
  assert.deepEqual(h.run.getSnapshot().undo, { available: false, reason: 'pending' })
  assert.equal(h.run.requestClose(), false)
  assert.equal(h.calls.order.includes('refresh'), false)
  assert.equal(h.calls.commit, 0)
})

test('R3 Apply settlement locks a draft-advanced predecessor through the exact rejection and Result', async (t) => {
  for (const resultBeforeAck of [false, true]) {
    await t.test(resultBeforeAck ? 'predecessor Result before ACK' : 'predecessor Result after ACK', async (t) => {
      const h = await createApplySettlementFixture(t)
      const oldLater = h.button('later').onClick
      const oldApply = h.button('apply').onClick
      const oldRelease = h.button('request-close').onClick
      const frameStart = h.frames.length
      const { input, finished, resolve } = await h.post()
      assert.equal(input.draftRevision, 2)
      assert.equal(input.applyRevision, 0)
      const saved = { items: [], groups: planGroups().map((group) => group.ref === 'n1'
        ? { ...group, name: 'Host revision 6' } : group) }
      const predecessor = Promise.withResolvers()
      const settledRead = Promise.withResolvers()
      t.after(() => {
        predecessor.resolve()
        settledRead.resolve()
      })
      const readsBefore = h.reads.result
      await h.poll({ draftRevision: 6 }, (respond) => {
        const captured = respond()
        return predecessor.promise.then(() => captured)
      }, saved)
      assert.equal(h.reads.result, readsBefore + 1)
      const advanced = h.run.getSnapshot()
      assert.deepEqual([advanced.run.state, advanced.run.draftRevision, advanced.run.applyRevision], ['ready', 6, 0])
      if (resultBeforeAck) {
        predecessor.resolve()
        await waitForController(h, (frame) => frame.draftStatus?.draftRevision === 6)
      } else {
        assert.equal(advanced.draftStatus.draftRevision, 2)
      }

      resolve(refusedApply(input, 'organize-draft-conflict', 6, false))
      assert.equal(await finished, false)
      assert.equal(h.storage.getItem('dsh-session-grove.organize.commit.v1'), null)
      predecessor.resolve()
      await waitForController(h, (frame) => frame.draftStatus?.draftRevision === 6)

      const rejected = { ...rejectedStatus(input, 6), state: 'ready', settling: false }
      const predecessorFrames = h.frames.slice(frameStart)
      assert.ok(predecessorFrames.some((frame) => frame.run?.draftRevision === 6 && frame.run.applyRevision === 0))
      await h.poll(rejected, (respond) => {
        const captured = respond()
        return settledRead.promise.then(() => captured)
      })
      const waiting = h.run.getSnapshot()
      assert.deepEqual([waiting.run.attemptId, waiting.run.applyRevision], [input.attemptId, 1])
      const locked = (frame) => [frame.state, frame.canDeferPreview, frame.canEdit, frame.canApply,
        frame.canClaimEditor, frame.canDismiss, frame.canRetryApply, frame.canRetryRelease, frame.canCloseAndKeepRun,
        frame.stopAction]
      const protectedActions = ['applying', false, false, false, false, false, false, false, false, null]
      for (const frame of h.frames.slice(frameStart)) {
        assert.deepEqual(locked(frame), protectedActions)
        if (frame.run?.applyRevision === 1) assert.equal(frame.applyRejected, true)
      }
      assert.ok(predecessorFrames.some((frame) => frame.run?.applyRevision === 0 && frame.applyRejected))
      assert.equal(waiting.error?.key, 'organize.failed.body')
      assert.deepEqual([oldLater(), await oldApply(), oldRelease(), h.run.requestClose(),
        h.run.renameGroup('n1', 'unsafe'), await h.run.retryApply(), await h.run.retryRelease(), h.run.requestCloseAndKeepRun()],
      [false, false, false, false, false, false, false, false])

      settledRead.resolve()
      const ready = await waitForController(h, (frame) => frame.canApply)
      assert.deepEqual([ready.state, ready.canDeferPreview, ready.canEdit, ready.stopAction], ['ready', true, true, 'release'])
      assert.equal(ready.draftStatus.draftRevision, 6)
      assert.equal(ready.preview.groups.find(({ ref }) => ref === 'n1').name, 'Host revision 6')
      assert.deepEqual(h.posts.map(({ path }) => path), [organizePaths.apply])
      assert.equal(h.calls.commit, 0)
    })
  }
})

test('R3 Apply settlement publishes rejection and protected actions in every frame', async (t) => {
  for (const statusFirst of [false, true]) {
    for (const conflict of [false, true]) {
      await t.test(`${statusFirst ? 'Status' : 'ACK'} first, ${conflict ? 'draft conflict rev2 to rev6' : 'stale baseline'}`, async (t) => {
        const h = await createApplySettlementFixture(t)
        const oldLater = h.button('later').onClick
        const oldApply = h.button('apply').onClick
        const oldRelease = h.button('request-close').onClick
        const { input, finished, resolve } = await h.post()
        assert.equal(input.draftRevision, 2)
        assert.equal(input.applyRevision, 0)
        const revision = conflict ? 6 : 2
        const rejected = rejectedStatus(input, revision)
        const code = conflict ? 'organize-draft-conflict' : 'organize-stale'
        const key = conflict ? 'organize.failed.body' : 'organize.apply.stale'
        const frameStart = h.frames.length
        const deny = Promise.withResolvers()
        t.after(() => deny.resolve(deniedResult()))
        let beforeAck
        if (statusFirst) {
          await h.poll(rejected, deniedResult)
          const snapshot = await waitForController(h, (frame) => frame.run?.applyOutcome === 'rejected')
          assert.equal(snapshot.error?.key, 'organize.failed.body')
          assert.equal(snapshot.applyResultError?.code, 'forbidden')
          beforeAck = snapshot
          assert.equal(h.storage.getItem('dsh-session-grove.organize.commit.v1'), null)
        }
        resolve(refusedApply(input, code, conflict ? 6 : undefined))
        assert.equal(await finished, false)
        if (statusFirst) assert.notEqual(h.run.getSnapshot(), beforeAck, 'the exact ACK supplements the current rejection')
        assert.equal(h.run.getSnapshot().error?.key, key)
        assert.equal(h.storage.getItem('dsh-session-grove.organize.commit.v1'), null)
        assert.ok(h.frames.slice(frameStart).every((frame) => frame.state === 'applying' && !frame.canDeferPreview),
          'rejection cannot publish a transient ready frame')
        if (!statusFirst) {
          if (conflict) {
            // This read captured the newer draft before the host advanced the Apply revision.
            await h.poll({ state: 'ready', draftRevision: 6 }, deniedResult)
            assert.equal(h.run.getSnapshot().state, 'applying')
            assert.equal(h.run.getSnapshot().canDeferPreview, false)
          }
          await h.poll(rejected, deniedResult)
        }
        assert.equal(h.run.getSnapshot().applyResultError?.code, 'forbidden')

        const next = { ...rejected, state: 'ready', settling: false }
        await h.poll(next, () => deny.promise)
        const awaiting = h.run.getSnapshot()
        assert.equal(awaiting.applyResultError?.code, 'forbidden', 'retry does not imply Result success')
        assert.equal(awaiting.run.draftRevision, revision)
        assert.ok(h.button('check-status'))
        assert.equal(h.button('applying'), null)
        assert.equal(h.button('later'), null)
        assert.equal(h.button('request-close'), null)
        assert.deepEqual([oldLater(), await oldApply(), oldRelease(), h.run.requestClose(),
          h.run.renameGroup('n1', 'unsafe'), await h.run.retryApply(), h.run.requestCloseAndKeepRun()],
        [false, false, false, false, false, false, false])
        assert.ok(h.frames.length > frameStart)
        for (const frame of h.frames.slice(frameStart)) {
          assert.equal(frame.state, 'applying')
          assert.deepEqual([frame.canDeferPreview, frame.canEdit, frame.canApply, frame.canDismiss,
            frame.canRetryApply, frame.canRetryRelease, frame.canCloseAndKeepRun, frame.stopAction],
          [false, false, false, false, false, false, false, null])
        }
        deny.resolve(deniedResult())
        await settleRun()

        const saved = { items: [], groups: planGroups().map((group) => group.ref === 'n1'
          ? { ...group, name: 'Host revision' } : group) }
        await h.poll(next, null, saved)
        const settled = await waitForController(h, (frame) => frame.state === 'ready' && frame.canDeferPreview)
        assert.equal(settled.error?.key, key)
        assert.equal(settled.applyResultError, null)
        assert.equal(settled.draftStatus.draftRevision, revision)
        assert.equal(settled.preview.groups.find(({ ref }) => ref === 'n1').name, 'Host revision')
        assert.deepEqual(h.posts.map(({ path }) => path), [organizePaths.apply])
        assert.equal(h.calls.commit, 0)
      })
    }
  }
})

test('R3 Apply settlement stays complete after an acknowledged draft advances ahead of Result', async (t) => {
  const h = await createApplySettlementFixture(t, { draftRevision: 6 })
  const { input, finished, resolve } = await h.post()
  assert.equal(input.draftRevision, 6)
  const rejected = rejectedStatus(input)
  const ready = { ...rejected, state: 'ready', settling: false }
  const firstResult = Promise.withResolvers()
  const nextResult = Promise.withResolvers()
  t.after(() => { firstResult.resolve(); nextResult.resolve() })

  resolve(refusedApply(input, 'organize-stale', 6))
  assert.equal(await finished, false)
  await h.poll(rejected)
  await h.poll(ready, (respond) => {
    const captured = respond()
    return firstResult.promise.then(() => captured)
  })
  const waiting = h.run.getSnapshot()
  assert.deepEqual([waiting.run.state, waiting.state, waiting.canEdit, waiting.canApply, waiting.canDeferPreview],
    ['ready', 'applying', false, false, false])
  assert.equal(waiting.error?.key, 'organize.apply.stale')

  firstResult.resolve()
  const settled = await waitForController(h, (frame) => frame.canApply)
  assert.equal(settled.draftStatus.draftRevision, 6)
  assert.equal(settled.error?.key, 'organize.apply.stale')
  assert.equal(h.run.renameGroup('n1', 'Saved from this window'), true)
  h.advance(250)
  assert.deepEqual(h.posts.map(({ path }) => path), [organizePaths.apply, organizePaths.draft])
  const save = h.replies[1]
  const edits = renameEdits('Saved from this window')
  assert.equal(save.input.draftRevision, 6)
  assert.deepEqual(save.input.edits, edits)
  save.resolve(Response.json({ ok: true, draftRevision: 7, edits }))
  const acknowledged = await waitForController(h, (frame) =>
    frame.draftStatus?.kind === 'saved' && frame.draftStatus.draftRevision === 7)
  assert.equal(acknowledged.run.draftRevision, 6, 'the save ACK precedes the updated Status')

  const readsBefore = h.reads.result
  const frameStart = h.frames.length
  await h.poll({ ...ready, draftRevision: 7 }, (respond) => {
    const captured = respond()
    return nextResult.promise.then(() => captured)
  }, edits)
  assert.equal(h.reads.result, readsBefore + 1)
  const advanced = h.run.getSnapshot()
  assert.deepEqual([advanced.run.state, advanced.run.draftRevision, advanced.run.attemptId, advanced.run.applyOutcome],
    ['ready', 7, input.attemptId, 'rejected'])
  assert.equal(advanced.state, 'ready', 'a newer draft awaiting Result cannot reopen a completed rejection')
  const advancedFrames = h.frames.slice(frameStart).filter((frame) => frame.run?.draftRevision === 7)
  assert.ok(advancedFrames.length > 0)
  for (const frame of advancedFrames) {
    assert.deepEqual([frame.state, frame.canEdit, frame.canApply, frame.canDeferPreview], ['ready', true, true, true])
    assert.equal(frame.applyRejected, false)
    assert.equal(frame.error, null)
  }
  assert.equal(h.button('apply')?.disabled, false)
  assert.equal(h.button('later')?.disabled, false)

  nextResult.resolve()
  await settleRun()
  assert.equal(h.run.getSnapshot().preview.groups.find(({ ref }) => ref === 'n1').name, 'Saved from this window')
  assert.deepEqual(h.posts.map(({ path }) => path), [organizePaths.apply, organizePaths.draft])
  assert.equal(h.calls.commit, 0)
})

test('R3 Apply settlement ignores obsolete ACKs after draft advance or a different attempt', async (t) => {
  await t.test('a different applying attempt at the same revision owns the view', async (t) => {
    const h = await createApplySettlementFixture(t)
    const a = await h.post()
    await h.poll({ state: 'applying', attemptId: 'other-attempt', applyOutcome: 'applying',
      draftRevision: 6, applyRevision: a.input.applyRevision })
    const before = h.run.getSnapshot()
    assert.equal(before.run.attemptId, 'other-attempt')
    assert.equal(before.state, 'applying')
    assert.equal(before.applyRejected, false)
    a.resolve(refusedApply(a.input, 'organize-draft-conflict', 6, false))
    assert.equal(await a.finished, false)
    assert.equal(h.run.getSnapshot(), before)
    assert.equal(h.posts.length, 1)
  })

  for (const change of ['newer draft', 'different attempt', 'legacy ACK with missing draft revision',
    'ready Result already verified', 'success']) {
    await t.test(change, async (t) => {
      const h = await createApplySettlementFixture(t)
      const a = await h.post()
      const newerDraft = change === 'newer draft' || change === 'legacy ACK with missing draft revision'
      const rejected = rejectedStatus(a.input, newerDraft ? 6 : 2)
      const ready = { ...rejected, state: 'ready', settling: false }
      if (change === 'different attempt') {
        await h.poll({ ...rejected, applyOutcome: 'applying', settling: false, attemptId: 'attempt-b' })
      } else if (change === 'success') {
        await h.poll({ ...rejected, state: 'closed', settling: false, applyOutcome: 'success' }, deniedResult)
      } else if (newerDraft) {
        await h.poll(rejected)
        if (change === 'newer draft') await h.poll({ ...ready, draftRevision: 7 })
      } else {
        // Status skipped the settling phase and its ready Result already authorizes this view.
        await h.poll(ready)
        assert.equal(h.run.getSnapshot().canDeferPreview, true)
        assert.equal(h.run.getSnapshot().error?.key, 'organize.failed.body')
      }
      const before = h.run.getSnapshot()
      a.resolve(refusedApply(a.input, newerDraft ? 'organize-draft-conflict' : 'organize-stale',
        change === 'legacy ACK with missing draft revision' ? undefined : newerDraft ? 6 : 2))
      assert.equal(await a.finished, false)
      await settleRun()
      const after = h.run.getSnapshot()
      if (change === 'ready Result already verified') {
        assert.equal(after.error?.key, 'organize.apply.stale')
        assert.equal(after.state, 'ready')
        assert.equal(after.canDeferPreview, true)
        assert.equal(after.canEdit, before.canEdit)
        assert.equal(after.canApply, before.canApply)
        assert.ok(h.button('apply'))
      } else {
        assert.equal(after, before)
        assert.equal(after.error?.key ?? null,
          change === 'legacy ACK with missing draft revision' ? 'organize.failed.body' : null)
      }
      assert.equal(h.storage.getItem('dsh-session-grove.organize.commit.v1'), null)
      assert.equal(h.posts.length, 1)
    })
  }

  await t.test('a local B posts from a ready A marker before the late A ACK', async (t) => {
    const h = await createApplySettlementFixture(t)
    const a = await h.post()
    const history = { ...rejectedStatus(a.input), state: 'ready', settling: false }
    await h.poll(history)
    assert.equal(h.run.getSnapshot().canApply, true)
    const b = await h.post()
    assert.equal(b.input.applyRevision, a.input.applyRevision + 1)
    assert.notEqual(b.input.attemptId, a.input.attemptId)
    const marker = 'dsh-session-grove.organize.commit.v1'
    const bGuard = h.storage.getItem(marker)
    assert.equal(JSON.parse(bGuard).input.attemptId, b.input.attemptId)
    const before = h.run.getSnapshot()
    a.resolve(refusedApply(a.input, 'organize-stale', 2))
    assert.equal(await a.finished, false)
    assert.equal(h.run.getSnapshot(), before)
    assert.equal(h.storage.getItem(marker), bGuard)

    await h.poll({ state: 'applying', attemptId: b.input.attemptId,
      applyRevision: b.input.applyRevision, applyOutcome: 'applying' })
    assert.equal(h.run.getSnapshot().error, null)
    b.resolve(refusedApply(b.input, 'organize-stale', 2))
    assert.equal(await b.finished, false)
    assert.equal(h.run.getSnapshot().error?.key, 'organize.apply.stale')
    assert.equal(h.run.getSnapshot().canDeferPreview, false)
    assert.equal(h.storage.getItem(marker), null)
    await h.poll({ ...rejectedStatus(b.input), state: 'ready', settling: false })
    assert.equal(h.run.getSnapshot().canApply, true)
    assert.deepEqual(h.posts.map(({ input }) => input.attemptId), [a.input.attemptId, b.input.attemptId])
  })

  await t.test('a reopened view cannot be updated by the old view ACK', async (t) => {
    const h = await createApplySettlementFixture(t)
    const a = await h.post()
    await h.poll({ ...rejectedStatus(a.input), state: 'ready', settling: false })
    assert.equal(h.run.deferPreview(), true)
    await openAndRefresh(h)
    await waitForController(h, (frame) => frame.plan?.planId === 'plan-1')
    const before = h.run.getSnapshot()
    assert.equal(before.error, null)
    a.resolve(refusedApply(a.input, 'organize-stale', undefined))
    assert.equal(await a.finished, false)
    assert.equal(h.run.getSnapshot(), before)
    assert.equal(h.posts.length, 1)
  })

  await t.test('Status learns the plan before a matching ready Result arrives', async (t) => {
    const rejected = { state: 'applying', applyOutcome: 'rejected', settling: true, attemptId: 'observed-rejection', applyRevision: 1 }
    const h = await createApplySettlementFixture(t, { ...rejected, planId: undefined }, deniedResult)
    await waitForController(h, (frame) => frame.applyResultError?.code === 'forbidden')
    const held = Promise.withResolvers()
    t.after(() => held.resolve(deniedResult()))
    const ready = { ...rejected, state: 'ready', settling: false, planId: 'plan-1' }
    await h.poll(ready, () => held.promise)
    assert.equal(h.run.getSnapshot().run.planId, 'plan-1')
    assert.equal(h.run.getSnapshot().state, 'applying')
    assert.equal(h.run.getSnapshot().error?.key, 'organize.failed.body')
    assert.equal(h.run.getSnapshot().canDeferPreview, false)
    held.resolve(deniedResult())
    await settleRun()
    await h.poll(ready)
    assert.equal(h.run.getSnapshot().state, 'ready')
    assert.equal(h.run.getSnapshot().canDeferPreview, true)
    assert.equal(h.run.getSnapshot().applyResultError, null)
    assert.deepEqual(h.posts, [])
  })

  await t.test('initial recovered ready with historical rejection', async (t) => {
    const h = await createApplySettlementFixture(t, { applyOutcome: 'rejected', attemptId: 'historical', applyRevision: 1 })
    const snapshot = h.run.getSnapshot()
    assert.equal(snapshot.error, null)
    assert.equal(snapshot.canApply, true)
    assert.deepEqual(h.posts, [])
  })
})

test('R3 Apply settlement keeps Result reads independent across retry, polling and attempt changes', async (t) => {
  await t.test('a Result notice follows the observed draft revision through rereads', async (t) => {
    const rejected = { state: 'applying', settling: true, attemptId: 'live-a', applyOutcome: 'rejected',
      draftRevision: 6, applyRevision: 1 }
    const h = await createApplySettlementFixture(t, rejected, deniedResult)
    const denied = await waitForController(h, (frame) => frame.applyResultError?.code === 'forbidden')
    const reread = Promise.withResolvers()
    const advanced = Promise.withResolvers()
    t.after(() => {
      reread.resolve()
      advanced.resolve()
    })
    await h.poll(rejected, () => reread.promise.then(deniedResult))
    assert.deepEqual(h.run.getSnapshot().applyResultError, denied.applyResultError)
    reread.resolve()
    await settleRun()

    const frameStart = h.frames.length
    await h.poll({ ...rejected, draftRevision: 7 }, (respond) => {
      const captured = respond()
      return advanced.promise.then(() => captured)
    })
    const atNewDraft = h.frames.slice(frameStart).filter((frame) => frame.run?.draftRevision === 7)
    assert.ok(atNewDraft.length > 0)
    for (const frame of atNewDraft) {
      assert.equal(frame.applyResultError, null)
      assert.equal(frame.applyRejected, true)
      assert.equal(frame.canDeferPreview, false)
    }
    assert.equal(h.button('check-status'), null)

    advanced.resolve()
    const loaded = await waitForController(h, (frame) => frame.draftStatus?.draftRevision === 7)
    assert.equal(loaded.applyResultError, null)
    assert.deepEqual(h.posts, [])
  })

  await t.test('compatibility Result without a cached preview', async (t) => {
    const code = 'organize-client-refresh-required'
    const h = await createApplySettlementFixture(t, { state: 'applying', attemptId: 'live-a', applyOutcome: 'applying' },
      () => Response.json({ ok: false, code, message: 'Refresh client' }, { status: 409 }))
    const applying = await waitForController(h, (frame) => h.reads.result > 0 && frame.state === 'applying')
    assert.equal(applying.plan, null)
    assert.equal(applying.error, null)
    assert.deepEqual(applying.applyResultError, { code, key: 'organize.run.refreshRequired' })
    assert.ok(h.button('applying'))
    assert.equal(h.button('check-status'), null)
    assert.deepEqual(h.posts, [])
  })
  await t.test('an unresolved local attempt keeps its notice after a new host epoch', async (t) => {
    const h = await createApplySettlementFixture(t)
    const attempt = await h.post()
    attempt.resolve(Response.json({
      ok: false, code: 'organize-apply-unknown', message: 'Unknown Apply', applyOutcome: 'unknown',
      attemptId: attempt.input.attemptId, applyRevision: attempt.input.applyRevision,
    }, { status: 409 }))
    assert.equal(await attempt.finished, false)
    const code = 'organize-client-refresh-required'
    await h.poll({ hostEpoch: 'next-host' }, () => Response.json({ ok: false, code, message: 'Refresh client' }, { status: 409 }))
    const snapshot = h.run.getSnapshot()
    assert.equal(snapshot.applyUnknown, true)
    assert.equal(snapshot.error?.key, 'organize.apply.unknown')
    assert.deepEqual(snapshot.applyResultError, { code, key: 'organize.run.refreshRequired' })
    assert.equal(snapshot.canApply, false)
    assert.equal(snapshot.canRetryApply, false)
    assert.equal(h.posts.length, 1)
  })
  for (const code of ['forbidden', 'organize-client-refresh-required', 'not-json']) {
    await t.test(code, async (t) => {
      const h = await createApplySettlementFixture(t)
      const applies = { state: 'applying', attemptId: 'live-a', applyOutcome: 'applying' }
      const fails = code === 'not-json' ? () => new Response('<html>Missing</html>', { status: 404 })
        : () => Response.json({ ok: false, code, message: 'Result failed' }, { status: code === 'forbidden' ? 403 : 409 })
      const key = code === 'forbidden' ? 'organize.run.statusUnavailable' : 'organize.run.refreshRequired'
      await h.poll(applies, fails)
      const snapshot = h.run.getSnapshot()
      assert.equal(snapshot.state, 'applying')
      assert.equal(snapshot.error, null)
      assert.deepEqual(snapshot.applyResultError, { code, key })
      const deniedAt = { ...h.reads }
      await h.poll(applies, fails, undefined, { refresh: false })
      assert.deepEqual(h.reads, { status: deniedAt.status + 1, result: deniedAt.result })
      assert.deepEqual(h.run.getSnapshot().applyResultError, { code, key })
      const next = Promise.withResolvers()
      t.after(() => next.resolve(fails()))
      await h.poll(applies, () => next.promise)
      assert.deepEqual(h.run.getSnapshot().applyResultError, { code, key })
      next.resolve(fails())
      await settleRun()

      const unknown = { state: 'apply-unknown', attemptId: 'live-a', applyOutcome: 'unknown' }
      await h.poll(unknown, fails)
      assert.equal(h.run.getSnapshot().canCloseAndKeepRun, true, 'R2 Status can authorize read-only close')
      assert.equal(h.run.getSnapshot().applyUnknown, true)
      assert.deepEqual(h.run.getSnapshot().applyResultError, { code, key })

      const held = Promise.withResolvers()
      t.after(() => held.resolve(fails()))
      await h.poll({ ...applies, attemptId: 'live-b', applyRevision: 1 }, () => held.promise)
      assert.equal(h.run.getSnapshot().applyResultError, null)
      await h.poll({ ...applies, attemptId: 'live-b', applyRevision: 1 }, fails)
      held.resolve(fails())
      await waitForController(h, (frame) => frame.applyResultError?.code === code)
      await h.poll({ ...applies, attemptId: 'live-b', applyRevision: 1 })
      assert.equal(h.run.getSnapshot().applyResultError, null)
      assert.deepEqual(h.posts, [])
    })
  }
})

test('R3 Apply settlement renders another window applying after a failed editor claim and denied Result', async (t) => {
  const lock = createFakeLock({ acquire: () => false })
  const h = await createApplySettlementFixture(t, {}, null, { lock, claimEditor: false })
  const edit = h.button('edit')
  assert.equal(edit?.disabled, false)
  assert.equal(await edit.onClick(), false)
  assert.equal(h.run.getSnapshot().error?.code, 'organize-lock')
  assert.equal(h.view('error')?.children, 'organize.run.editorUnavailable')

  await h.poll({ state: 'applying', attemptId: 'other-window', applyOutcome: 'applying' }, deniedResult)
  const frame = h.run.getSnapshot()
  assert.deepEqual([frame.run.state, frame.state, frame.applyRejected], ['applying', 'applying', false])
  assert.deepEqual([frame.canEdit, frame.canApply, frame.canDeferPreview, frame.canDismiss], [false, false, false, false])
  assert.equal(h.view('applying', 'div')?.children.at(-1).props.children, 'organize.applying')
  assert.equal(h.button('applying')?.children, 'organize.applying')
  assert.equal(h.button('applying')?.disabled, true)
  assert.equal(h.view('status-error')?.children, 'organize.run.statusUnavailable')
  assert.equal(h.view('status-error')?.['data-error-code'], 'forbidden')
  assert.equal(h.view('stage-preview')?.['data-state'], 'done')
  assert.equal(h.view('stage-apply')?.['data-state'], 'active')
  assert.equal(h.view('stages')?.['data-failed'], 'false')
  assert.equal(h.view('failed'), null)
  assert.equal(h.view('error'), null)
  for (const id of ['apply', 'edit', 'later', 'request-close']) assert.equal(h.button(id), null, id)
  assert.deepEqual(h.posts, [])
  assert.equal(h.calls.commit, 0)
})

test('R3 Apply settlement shows a new editor claim error after a previous rejection settles', async (t) => {
  let allowAcquire = true
  const lock = createFakeLock({ acquire: () => allowAcquire })
  const h = await createApplySettlementFixture(t, {}, null, { lock })
  const { input, finished, resolve } = await h.post()
  const rejected = rejectedStatus(input)
  await h.poll(rejected, deniedResult)
  resolve(refusedApply(input, 'organize-stale', input.draftRevision))
  assert.equal(await finished, false)
  assert.equal(h.view('stage-apply')?.['data-state'], 'failed')
  assert.equal(h.view('failed')?.children, 'organize.apply.stale')
  assert.equal(h.view('status-error')?.['data-error-code'], 'forbidden')
  assert.equal(h.button('applying'), null)
  assert.equal(h.button('later'), null)

  await h.poll({ ...rejected, state: 'ready', settling: false })
  const settled = h.run.getSnapshot()
  assert.deepEqual([settled.state, settled.canEdit, settled.canApply, settled.canDeferPreview, settled.stopAction],
    ['ready', true, true, true, 'release'])
  assert.equal(h.view('error')?.children, 'organize.apply.stale')
  assert.equal(h.view('status-error'), null)

  assert.equal(lock.release(), true)
  allowAcquire = false
  const callsBeforeClaim = lock.calls.acquires
  assert.equal(await h.run.claimEditor(), false)
  assert.equal(lock.calls.acquires, callsBeforeClaim + 1)
  const denied = h.run.getSnapshot()
  assert.deepEqual([denied.state, denied.canEdit, denied.canApply, denied.canDeferPreview, denied.stopAction],
    ['ready', false, false, true, 'release'])
  assert.equal(h.view('error')?.children, 'organize.run.editorUnavailable')
  assert.equal(denied.error?.code, 'organize-lock')
  assert.equal(h.view('preview-editor')?.disabled, true)
  assert.equal(h.button('apply'), null)
  assert.equal(h.button('later')?.disabled, false)
  assert.ok(h.button('request-close'))

  allowAcquire = true
  assert.equal(await h.button('edit').onClick(), true)
  assert.equal(h.view('preview-editor')?.disabled, false)
  assert.equal(h.button('apply')?.disabled, false)
  assert.equal(h.button('later').onClick(), true)
  assert.equal(h.run.getSnapshot().open, false)
  assert.deepEqual(h.posts.map(({ path }) => path), [organizePaths.apply])
  assert.equal(h.calls.commit, 0)
})
