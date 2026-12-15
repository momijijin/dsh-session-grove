// tests/client/organize-preview-edits.test.js
//
// Smart Organize preview editing, target/rename/parent/merge/skip operations, draft autosave CAS, conflict resolution and Keep Mine.

import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import fs from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { basename } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { createApi, ORGANIZE_PROTOCOL } from '../../src/client/api.js'
import { createOptimisticQueue } from '../../src/client/optimistic.js'
import { createOrganizeRunCoordinator } from '../../src/host/organize-run-coordinator.js'
import { organizePaths } from '../host/helpers.js'
import {
  NOW,
  baseDoc,
  archivedDoc,
  planItems,
  planGroups,
  okPlan,
  settleRun,
  envelope,
  emptyEdits,
  makeRunStatus,
  createHarness,
  openAndRefresh,
  startQuick,
  confirmCurrentPrompt,
  findItem,
  renameEdits,
  retargetEdits,
  holdApplyDigest,
  applyPosts,
  waitForController,
  createRoutedPreview,
  findTestButton,
  loadOrganizeDialog,
  stopPosts,
} from './organize-test-helpers.js'

test('confidence defaults: high/medium selected, low pending; current/running are badges only', async () => {
  const harness = createHarness()
  await startQuick(harness)
  const snapshot = harness.run.getSnapshot()
  const high = findItem(snapshot, 's-high')
  const low = findItem(snapshot, 's-low')
  const med = findItem(snapshot, 's-med')
  assert.equal(high.selected, true)
  assert.equal(high.current, true)
  assert.equal(med.selected, true)
  assert.equal(low.selected, false)
  assert.equal(low.pending, true)
  assert.equal(low.running, true)
  assert.equal(low.current, false)
})

test('toggleItem and toggleGroup retain unchecked group cards in place and update summary.newGroups', async () => {
  const harness = createHarness()
  await startQuick(harness)
  // Unchecking the only selected member keeps New One as a dimmed card (selectedCount === 0) instead of moving it to pending.
  assert.equal(harness.run.toggleItem('s-high'), true)
  let snapshot = harness.run.getSnapshot()
  assert.equal(snapshot.preview.groups.length, 2)
  assert.equal(snapshot.preview.groups.find((group) => group.ref === 'n1').selectedCount, 0)
  assert.equal(snapshot.preview.summary.newGroups, 0)
  assert.equal(snapshot.preview.pending.some((item) => item.sessionId === 's-high'), false)
  assert.equal(snapshot.selectedCount, 1)
  // Re-checking restores selectedCount on n1.
  assert.equal(harness.run.toggleItem('s-high'), true)
  snapshot = harness.run.getSnapshot()
  assert.equal(snapshot.preview.groups.find((group) => group.ref === 'n1').selectedCount, 1)
  assert.equal(snapshot.preview.summary.newGroups, 1)

  // Group checkbox selects the whole group / clears it while keeping the card in place.
  assert.equal(harness.run.toggleGroup('new:n1'), true)
  assert.equal(harness.run.getSnapshot().preview.groups.find((group) => group.ref === 'n1').selectedCount, 0)
  assert.equal(harness.run.getSnapshot().preview.summary.newGroups, 0)
  assert.equal(harness.run.toggleGroup('new:n1'), true, 'the unchecked group card is re-selectable in place')
  assert.equal(harness.run.getSnapshot().preview.groups.find((group) => group.ref === 'n1').selectedCount, 1)
  assert.equal(harness.run.getSnapshot().preview.summary.newGroups, 1)

  // Selecting the low-confidence item activates its group (n2) and clears pending flag.
  assert.equal(harness.run.toggleItem('s-low'), true)
  snapshot = harness.run.getSnapshot()
  assert.deepEqual(
    snapshot.preview.groups.map((group) => group.ref).sort(),
    ['n1', 'n2'],
  )
  assert.equal(snapshot.preview.groups.find((group) => group.ref === 'n2').selectedCount, 1)
  assert.equal(snapshot.preview.summary.newGroups, 2)
  assert.equal(findItem(snapshot, 's-low').pending, false)
  // Group-level toggle covers the existing-group section too, keeping the card visible with selectedCount === 0.
  assert.equal(harness.run.toggleGroup('existing:g-1'), true)
  snapshot = harness.run.getSnapshot()
  assert.equal(snapshot.preview.existing.length, 1)
  assert.equal(snapshot.preview.existing[0].selectedCount, 0)
  assert.equal(harness.run.toggleGroup('bogus'), false)
})

test('skipped rows expose copies, restore prior selection, and stay out of Apply', async () => {
  const h = createHarness()
  const apply = h.api.handlers.apply
  await startQuick(h)
  assert.deepEqual(h.run.getSnapshot().preview.skipped, [])
  assert.equal(h.run.skipItem('s-med'), true)
  assert.equal(h.run.getSnapshot().preview.existing.length, 0)
  assert.equal(findItem(h.run.getSnapshot(), 's-med'), undefined)
  assert.equal(h.run.skipItem('s-med'), true)
  assert.equal(h.run.getSnapshot().preview.existing.length, 1)
  assert.equal(h.run.skipItem('s-high'), true)
  assert.equal(h.run.skipItem('s-low'), true)
  let snapshot = h.run.getSnapshot()
  assert.equal(snapshot.preview.groups.length, 0)
  assert.equal(snapshot.selectedCount, 1)
  assert.equal(findItem(snapshot, 's-high'), undefined)
  assert.equal(findItem(snapshot, 's-low'), undefined)
  assert.deepEqual(snapshot.preview.skipped.map(({ sessionId, title, selected, wasSelected }) => ({ sessionId, title, selected, wasSelected })), [
    { sessionId: 's-high', title: 'High confidence', selected: false, wasSelected: true },
    { sessionId: 's-low', title: 'Low confidence', selected: false, wasSelected: false },
  ])
  snapshot.preview.skipped[0].target.ref = 'tampered'
  snapshot.preview.skipped[0].warnings.length = 0

  h.api.handlers.apply = (_input, { reject }) => reject('organize-run-io')
  assert.equal(await h.run.apply(), false)
  await settleRun()
  const writes = () => h.api.calls.filter(({ name }) => name === 'apply').map(({ payload }) => payload)
  assert.deepEqual(writes(), [{
    profileId: 'default', runId: 'orgRun-1', hostEpoch: 'host-fixture', planId: 'plan-1',
    baseRevision: 5, draftRevision: 1, applyRevision: 0, attemptId: 'orgApply-2',
  }])
  assert.deepEqual(h.api.calls.find(({ name }) => name === 'draft').payload.edits.items, [
    { sessionId: 's-high', target: { kind: 'new', ref: 'n1' }, selected: false, skipped: true, wasSelected: true, allowed: false },
    { sessionId: 's-low', target: { kind: 'new', ref: 'n2' }, selected: false, skipped: true, wasSelected: false, allowed: false },
  ])
  assert.equal(h.api.hostWrites.length, 0)
  assert.equal(h.calls.commit, 0)
  assert.deepEqual(h.run.getSnapshot().preview.skipped[0].target, { kind: 'new', ref: 'n1' })

  assert.equal(h.run.skipItem('s-high'), true)
  assert.equal(h.run.skipItem('s-low'), true)
  assert.equal(h.run.skipItem('missing'), false)
  snapshot = h.run.getSnapshot()
  assert.deepEqual(snapshot.preview.skipped, [])
  assert.equal(findItem(snapshot, 's-high').selected, true)
  assert.equal(findItem(snapshot, 's-low').selected, false)
  assert.equal(findItem(snapshot, 's-low').pending, true)
  h.api.handlers.apply = apply
  assert.equal(await h.run.apply(), true)
  assert.deepEqual(writes()[1], {
    profileId: 'default', runId: 'orgRun-1', hostEpoch: 'host-fixture', planId: 'plan-1',
    baseRevision: 5, draftRevision: 2, applyRevision: 1, attemptId: 'orgApply-3',
  })
  assert.deepEqual(h.api.hostWrites[0].assignments, [
    { sessionId: 's-high', target: { kind: 'new', ref: 'n1' } },
    { sessionId: 's-med', target: { kind: 'existing', id: 'g-1' } },
  ])
  assert.deepEqual(h.api.calls.filter(({ name }) => name === 'draft').at(-1).payload.edits, emptyEdits())
})

test('setTarget switches to existing/new groups and rejects archived or unknown targets', async () => {
  const doc = archivedDoc()
  const harness = createHarness({ doc })
  await startQuick(harness)
  assert.equal(harness.run.setTarget('s-none', { kind: 'existing', id: 'g-1' }), true)
  let snapshot = harness.run.getSnapshot()
  assert.deepEqual(findItem(snapshot, 's-none').target, { kind: 'existing', id: 'g-1' })
  assert.equal(harness.run.setTarget('s-none', { kind: 'existing', id: 'g-arch' }), false)
  assert.equal(harness.run.setTarget('s-none', { kind: 'existing', id: 'missing' }), false)
  assert.equal(harness.run.setTarget('s-none', { kind: 'new', ref: 'n9' }), false)
  assert.equal(
    harness.run.setTarget('s-none', { kind: 'new', ref: 'n9', name: '  New   Nine  ', parentId: 'g-1' }),
    true,
  )
  snapshot = harness.run.getSnapshot()
  assert.deepEqual(findItem(snapshot, 's-none').target, { kind: 'new', ref: 'n9' })
  // The fresh group renders immediately as an unchecked card (selectedCount === 0) without inflating summary.newGroups.
  assert.equal(snapshot.preview.groups.find((group) => group.ref === 'n9').selectedCount, 0)
  assert.equal(snapshot.preview.summary.newGroups, 1)
  assert.equal(harness.run.toggleItem('s-none'), true)
  snapshot = harness.run.getSnapshot()
  assert.equal(snapshot.preview.groups.find((group) => group.ref === 'n9').name, 'New Nine')
  assert.equal(snapshot.preview.groups.find((group) => group.ref === 'n9').parentId, 'g-1')
  assert.equal(snapshot.preview.groups.find((group) => group.ref === 'n9').selectedCount, 1)
  assert.equal(snapshot.preview.summary.newGroups, 2)
  assert.equal(harness.run.setTarget('s-none', null), true)
  snapshot = harness.run.getSnapshot()
  assert.equal(findItem(snapshot, 's-none').target, null)
  assert.equal(findItem(snapshot, 's-none').selected, false)
})

test('renameGroup normalizes names, rejects empty ones and setParent only accepts live groups', async () => {
  const harness = createHarness({ doc: archivedDoc() })
  await startQuick(harness)
  assert.equal(harness.run.renameGroup('n1', '  Renamed   Group '), true)
  let snapshot = harness.run.getSnapshot()
  assert.equal(snapshot.preview.groups[0].name, 'Renamed Group')
  assert.equal(harness.run.renameGroup('n1', '   '), false)
  assert.equal(harness.run.renameGroup('missing', 'x'), false)
  assert.equal(harness.run.setParent('n1', 'g-1'), true)
  snapshot = harness.run.getSnapshot()
  assert.equal(snapshot.preview.groups[0].parentId, 'g-1')
  assert.equal(harness.run.setParent('n1', 'g-arch'), true)
  assert.equal(harness.run.getSnapshot().preview.groups[0].parentId, null, 'archived parents degrade to root')
  assert.equal(harness.run.setParent('n1', null), true)
  assert.equal(harness.run.getSnapshot().preview.groups[0].parentId, null)
  assert.equal(harness.run.setParent('missing', null), false)
})

test('mergeGroup retargets items into an existing group or another new group', async () => {
  const harness = createHarness()
  await startQuick(harness)
  assert.equal(harness.run.mergeGroup('n1', { kind: 'existing', id: 'g-1' }), true)
  let snapshot = harness.run.getSnapshot()
  assert.deepEqual(snapshot.preview.groups.map((group) => group.ref), ['n2'], 'the merged group n1 disappears while n2 stays')
  assert.equal(snapshot.preview.summary.newGroups, 0)
  assert.equal(findItem(snapshot, 's-high').target.id, 'g-1')
  assert.equal(snapshot.preview.existing.find((section) => section.id === 'g-1').items.length, 2)

  // Select the low item, then merge its group into the existing one.
  assert.equal(harness.run.toggleItem('s-low'), true)
  assert.equal(harness.run.getSnapshot().preview.groups[0].ref, 'n2')
  assert.equal(harness.run.getSnapshot().preview.summary.newGroups, 1)
  assert.equal(harness.run.mergeGroup('n2', { kind: 'existing', id: 'g-1' }), true)
  snapshot = harness.run.getSnapshot()
  assert.equal(snapshot.preview.groups.length, 0)
  assert.equal(snapshot.preview.existing[0].items.length, 3)
  assert.equal(harness.run.mergeGroup('n2', { kind: 'existing', id: 'g-1' }), false, 'the ref is gone')
  assert.equal(harness.run.mergeGroup('n1', { kind: 'new', ref: 'n1' }), false, 'a group cannot merge into itself')
})

test('v2 Apply shows titled skips for changes and removal that happened after the preview', async () => {
  const changed = [
    { sessionId: 's-high', reason: 'titleChanged', title: 'High confidence' },
    { sessionId: 's-med', reason: 'removed', title: 'Medium confidence' },
  ]
  const h = createHarness({ api: { apply: (_input, { succeed }) => succeed({ applied: [], skipped: changed }, baseDoc()) } })
  await startQuick(h)
  assert.equal(h.run.getSnapshot().selectedCount, 2)
  assert.equal(h.run.allowChanged('s-high'), false, 'a durable preview does not authorize racing changes')
  assert.equal(h.run.allowChanged('s-med'), false)
  assert.equal(await h.run.apply(), true)
  assert.deepEqual(h.run.getSnapshot().applied, [])
  assert.deepEqual(h.run.getSnapshot().skipped, changed)
  assert.deepEqual(h.store.getSnapshot().doc, { ...baseDoc(), revision: 6 })
  assert.equal(h.api.hostWrites.length, 1)
  assert.equal(h.calls.commit, 0)
})

test('group and pending toggles only flip selectable rows in the v2 draft', async () => {
  const items = planItems().map((item) => item.sessionId === 's-low'
    ? { ...item, target: { kind: 'new', ref: 'n1' } }
    : item.sessionId === 's-med' ? { ...item, target: null, selected: false, pending: true } : item)
  const h = createHarness({ api: { plan: () => okPlan({ items }) } })
  await startQuick(h)
  assert.equal(h.run.getSnapshot().preview.groups.length, 1)
  assert.equal(h.run.toggleGroup('new:n1'), true)
  const snapshot = h.run.getSnapshot()
  assert.equal(findItem(snapshot, 's-high').selected, true)
  assert.equal(findItem(snapshot, 's-low').selected, true)
  assert.equal(findItem(snapshot, 's-med').selected, false)
  assert.equal(findItem(snapshot, 's-med').selectable, false)
  assert.equal(h.run.toggleItem('s-med'), false)
  assert.equal(h.run.toggleGroup('pending'), false)
  assert.equal(h.run.allowChanged('s-med'), false)
  assert.equal(snapshot.selectedCount, 2)
  assert.equal(await h.run.apply(), true)
  assert.deepEqual(h.api.calls.find(({ name }) => name === 'draft').payload.edits.items, [
    { sessionId: 's-low', target: { kind: 'new', ref: 'n1' }, selected: true, skipped: false, wasSelected: false, allowed: false },
  ])
  assert.deepEqual(h.api.hostWrites[0].assignments.map(({ sessionId }) => sessionId), ['s-high', 's-low'])
})

test('preview warnings surface the doc revision drift and disable apply', async () => {
  const harness = createHarness()
  await startQuick(harness)
  harness.store.dispatch('doc', { doc: { ...baseDoc(), revision: 6 }, revision: 6 })
  const snapshot = harness.run.getSnapshot()
  assert.equal(snapshot.preview.warnings.some((warning) => warning.key === 'organize.warning.revision'), true)
  assert.equal(snapshot.canApply, false)
  assert.equal(await harness.run.apply(), false)
})

test('Apply saves the clicked edit after an earlier autosave is confirmed', async () => {
  const ack = Promise.withResolvers()
  let save
  const h = createHarness({ timers: {
    setTimeout(callback, ms) { if (ms === 250) save = callback },
    clearTimeout() {},
  } })
  await startQuick(h)
  h.api.handlers.draft = (input) => {
    h.api.handlers.draft = null
    h.api.setDraft(1, input.edits)
    return ack.promise
  }
  assert.equal(h.run.renameGroup('n1', 'Earlier edit'), true)
  save()
  assert.equal(h.run.renameGroup('n1', 'Clicked edit'), true)
  const applying = h.run.apply()
  await settleRun()
  const draftPosts = () => h.api.calls.filter(({ name }) => name === 'draft').map(({ payload }) => payload)
  assert.deepEqual(draftPosts().map(({ edits }) => edits), [renameEdits('Earlier edit')])
  assert.deepEqual(applyPosts(h), [])
  ack.resolve({ ok: true, status: 200, draftRevision: 1, edits: renameEdits('Earlier edit') })

  assert.equal(await applying, true)
  assert.deepEqual(draftPosts().map(({ draftRevision }) => draftRevision), [0, 1])
  assert.deepEqual(draftPosts().map(({ edits }) => edits), [renameEdits('Earlier edit'), renameEdits('Clicked edit')])
  assert.deepEqual(applyPosts(h).map(({ draftRevision }) => draftRevision), [2])
  assert.equal(h.api.hostWrites.length, 1)
  assert.equal(h.api.hostWrites[0].groups.find(({ ref }) => ref === 'n1')?.name, 'Clicked edit')
})

test('Apply does not borrow a later revision after Result confirms its own draft and the ACK is late', async (t) => {
  const digest = holdApplyDigest(t)
  const h = createHarness()
  const ack = Promise.withResolvers()
  await startQuick(h)
  h.api.handlers.draft = (input) => {
    h.api.setDraft(1, input.edits)
    return ack.promise
  }
  assert.equal(h.run.renameGroup('n2', 'Local rename'), true)
  const applying = h.run.apply()
  await settleRun()
  h.run.retryObservation()
  await digest.entered
  assert.equal(h.run.getSnapshot().draftStatus.draftRevision, 1)

  const remote = { ...renameEdits('External rename'), items: retargetEdits().items }
  h.api.setDraft(2, remote)
  h.run.retryObservation()
  await settleRun()
  assert.equal(h.run.getSnapshot().draftStatus.draftRevision, 2)
  assert.deepEqual(findItem(h.run.getSnapshot(), 's-med').target, { kind: 'new', ref: 'n1' })
  ack.resolve({ ok: true, status: 200, draftRevision: 1, edits: {
    groups: planGroups().map((group) => group.ref === 'n2' ? { ...group, name: 'Local rename' } : group),
    items: [],
  } })
  digest.release()

  const outcome = await applying
  assert.deepEqual(applyPosts(h), [])
  assert.equal(h.api.hostWrites.length, 0)
  assert.equal(outcome, false)
  assert.equal(h.run.getSnapshot().draftStatus.draftRevision, 2)
  assert.equal(h.run.getSnapshot().canApply, true)
})

test('a conflicting Result keeps Apply blocked even after a delayed successful save ACK', async () => {
  const h = createHarness()
  const ack = Promise.withResolvers()
  await startQuick(h)
  h.api.handlers.draft = () => ack.promise
  assert.equal(h.run.renameGroup('n1', 'Local rename'), true)
  const applying = h.run.apply()
  await settleRun()
  assert.equal(h.api.calls.filter(({ name }) => name === 'draft').length, 1)

  h.api.setDraft(2, retargetEdits())
  h.run.retryObservation()
  await settleRun()
  assert.equal(await applying, false)
  ack.resolve({ ok: true, status: 200, draftRevision: 1, edits: renameEdits('Local rename') })
  await settleRun()
  const conflict = h.run.getSnapshot()
  assert.equal(conflict.state, 'ready')
  assert.equal(conflict.preview.groups[0].name, 'Local rename')
  assert.deepEqual(findItem(conflict, 's-med').target, { kind: 'existing', id: 'g-1' })
  assert.equal(conflict.draftStatus.kind, 'conflict')
  assert.deepEqual(conflict.draftStatus.authority, { hostEpoch: 'host-fixture', draftRevision: 2 })
  assert.equal(conflict.canApply, false)
  assert.equal(await h.run.apply(), false)
  assert.equal(await h.run.retryApply(), false)
  assert.deepEqual(applyPosts(h), [])
  assert.equal(h.api.hostWrites.length, 0)
  assert.equal(h.run.resolveDraftConflict('authority', conflict.draftStatus.authority), true)
  assert.deepEqual(findItem(h.run.getSnapshot(), 's-med').target, { kind: 'new', ref: 'n1' })
  assert.equal(await h.run.apply(), true)
  assert.deepEqual(applyPosts(h).map(({ draftRevision }) => draftRevision), [2])
})

test('a failed save keeps a dirty preview open and the retry sends the same draft', async () => {
  const h = createHarness()
  await startQuick(h)
  const calls = () => h.api.calls.filter(({ name }) => name === 'draft').map(({ payload }) => payload)
  h.api.handlers.draft = () => ({ ok: false, status: 503, code: 'organize-run-io' })
  assert.equal(h.run.renameGroup('n1', 'Save me'), true)
  assert.equal(h.run.deferPreview(), true)
  assert.equal(await confirmCurrentPrompt(h.run), false)
  await settleRun()
  assert.equal(h.run.getSnapshot().open, true)
  assert.equal(h.run.getSnapshot().preview.groups[0].name, 'Save me')
  assert.equal(h.run.getSnapshot().draftStatus.kind, 'error')
  assert.equal(h.run.getSnapshot().canApply, false)
  assert.deepEqual(calls(), [{ profileId: 'default', runId: 'orgRun-1', hostEpoch: 'host-fixture',
    planId: 'plan-1', draftRevision: 0, edits: renameEdits('Save me') }])
  h.api.handlers.draft = null
  assert.equal(await h.run.retryDraft(h.run.getSnapshot().draftStatus.retryToken), true)
  assert.deepEqual(calls()[1], calls()[0])
  assert.equal(h.run.getSnapshot().draftStatus.draftRevision, 1)
  assert.equal(h.run.deferPreview(), true)
  assert.equal(h.run.getSnapshot().open, false)
  assert.equal(h.run.open(), true)
  await settleRun()
  assert.equal(h.run.getSnapshot().preview.groups[0].name, 'Save me')
  assert.equal(calls().length, 2, 'reopening and leaving a saved preview perform no additional write')
  assert.equal(h.api.hostWrites.length, 0)
})

test('autosave coalesces rapid edits and uses a second CAS for edits made during the first save', async () => {
  let at = NOW
  let next = 0
  const tasks = new Map()
  const h = createHarness({ now: () => at, timers: {
    setTimeout(callback, ms) { const id = ++next; tasks.set(id, { callback, due: at + ms }); return id },
    clearTimeout(id) { tasks.delete(id) },
  } })
  const advance = async (ms) => {
    at += ms
    for (const [id, { callback, due }] of tasks) {
      if (due > at) continue
      tasks.delete(id)
      callback()
    }
    await settleRun()
  }
  const held = Promise.withResolvers()
  await startQuick(h)
  h.api.handlers.draft = (input) => {
    h.api.handlers.draft = null
    h.api.setDraft(1, input.edits)
    return held.promise
  }
  assert.equal(h.run.renameGroup('n1', 'First'), true)
  assert.equal(h.run.renameGroup('n1', 'Coalesced'), true)
  await advance(249)
  const calls = () => h.api.calls.filter(({ name }) => name === 'draft').map(({ payload }) => payload)
  assert.equal(calls().length, 0)
  await advance(1)
  assert.equal(calls().length, 1)
  assert.deepEqual(calls()[0].edits, renameEdits('Coalesced'))
  assert.equal(h.run.renameGroup('n1', 'Later edit'), true)
  assert.equal(calls().length, 1)
  held.resolve({ ok: true, status: 200, draftRevision: 1, edits: renameEdits('Coalesced') })
  await settleRun()
  assert.deepEqual(calls().map(({ draftRevision }) => draftRevision), [0, 1])
  assert.deepEqual(calls()[1].edits, renameEdits('Later edit'))
  assert.equal(h.run.getSnapshot().draftStatus.kind, 'saved')
  assert.equal(h.run.getSnapshot().draftStatus.draftRevision, 2)
})

test('Result proves a draft was stored even while its POST acknowledgement hangs', async () => {
  const h = createHarness()
  const held = Promise.withResolvers()
  await startQuick(h)
  h.api.handlers.draft = (input) => {
    h.api.setDraft(1, input.edits)
    return held.promise
  }
  assert.equal(h.run.renameGroup('n1', 'Durable'), true)
  assert.equal(h.run.deferPreview(), true)
  const deferred = confirmCurrentPrompt(h.run)
  assert.equal(h.run.getSnapshot().open, true)
  await settleRun()
  h.run.retryObservation()
  await settleRun()
  assert.equal(await deferred, true)
  assert.equal(h.run.getSnapshot().open, false)
  held.resolve({ ok: false, code: 'network' })
  assert.equal(h.run.open(), true)
  await settleRun()
  assert.equal(h.run.getSnapshot().preview.groups[0].name, 'Durable')
  assert.equal(h.api.calls.filter(({ name }) => name === 'draft').length, 1)
})

test('draft conflict keeps local edits and rejects any resolution made against an older authority', async () => {
  const h = createHarness()
  await startQuick(h)
  assert.equal(h.run.renameGroup('n1', 'Mine'), true)
  h.api.setDraft(1, renameEdits('Theirs'))
  assert.equal(h.run.deferPreview(), true)
  assert.equal(await confirmCurrentPrompt(h.run), false)
  await settleRun()
  const conflict = h.run.getSnapshot()
  assert.equal(conflict.preview.groups[0].name, 'Mine')
  assert.equal(conflict.draftStatus.kind, 'conflict')
  assert.equal(conflict.canApply, false)
  assert.deepEqual(conflict.draftStatus.authority, { hostEpoch: 'host-fixture', draftRevision: 1 })

  h.api.setDraft(2, renameEdits('Newer'))
  h.run.retryObservation()
  await settleRun()
  const current = h.run.getSnapshot().draftStatus.authority
  assert.deepEqual(current, { hostEpoch: 'host-fixture', draftRevision: 2 })
  assert.equal(await h.run.resolveDraftConflict('local', conflict.draftStatus.authority), false)
  assert.equal(h.api.calls.filter(({ name }) => name === 'draft').length, 1)
  assert.equal(await h.run.resolveDraftConflict('local', current), true)
  const [before, after] = h.api.calls.filter(({ name }) => name === 'draft').map(({ payload }) => payload)
  assert.equal(before.draftRevision, 0)
  assert.equal(after.draftRevision, 2)
  assert.deepEqual(after.edits, renameEdits('Mine'))
  assert.equal(h.run.getSnapshot().draftStatus.draftRevision, 3)
})

test('a matching interim Result keeps the local draft available throughout a conflict', async (t) => {
  const h = createHarness()
  t.after(() => h.run.dispose())
  await startQuick(h)
  assert.equal(h.run.renameGroup('n1', 'Mine'), true)
  h.api.setDraft(1, renameEdits('Theirs'))
  assert.equal(h.run.deferPreview(), true)
  assert.equal(await confirmCurrentPrompt(h.run), false)

  const observeConflict = async (revision) => {
    const snapshot = await waitForController(h, ({ draftStatus }) =>
      draftStatus?.authorityReady && draftStatus.authority.draftRevision === revision)
    assert.equal(snapshot.draftStatus.kind, 'conflict')
    assert.equal(snapshot.preview.groups[0].name, 'Mine')
    assert.equal(snapshot.canApply, false)
    return snapshot.draftStatus.authority
  }
  const first = await observeConflict(1)
  h.api.setDraft(2, renameEdits('Mine'))
  h.run.retryObservation()
  const interim = await observeConflict(2)
  h.api.setDraft(3, renameEdits('Newer'))
  h.run.retryObservation()
  const current = await observeConflict(3)

  assert.deepEqual(current, { hostEpoch: 'host-fixture', draftRevision: 3 })
  assert.equal(await h.run.resolveDraftConflict('local', first), false)
  assert.equal(await h.run.resolveDraftConflict('local', interim), false)
  const draftPosts = () => h.api.calls.filter(({ name }) => name === 'draft').map(({ payload }) => payload)
  assert.deepEqual(draftPosts().map(({ draftRevision }) => draftRevision), [0])
  assert.equal(await h.run.resolveDraftConflict('local', current), true)
  assert.deepEqual(draftPosts().map(({ draftRevision, edits }) => [draftRevision, edits]),
    [[0, renameEdits('Mine')], [3, renameEdits('Mine')]])
  const saved = h.run.getSnapshot()
  assert.equal(saved.draftStatus.kind, 'saved')
  assert.equal(saved.draftStatus.draftRevision, 4)
  assert.equal(saved.preview.groups[0].name, 'Mine')
  assert.equal(saved.canApply, true)
})

for (const replacement of ['different run', 'same run with a new plan']) {
  for (const choice of ['authority', 'local']) {
    test(`draft conflict rejects stale ${choice} for a ${replacement} at the same epoch and revision`, async (t) => {
      const h = createHarness()
      t.after(() => h.run.dispose())
      const runA = { ...makeRunStatus({ profileId: 'default', runId: 'run-a' }, 'ready'), planId: 'plan-1' }
      const runB = { ...runA, runId: replacement === 'different run' ? 'run-b' : runA.runId, planId: 'plan-2' }
      let current = runA
      h.storage.setItem('dsh-session-grove.organize.run.v1', JSON.stringify({ profileId: runA.profileId, runId: runA.runId }))
      h.api.handlers.runStatus = ({ runId }) => !runId || runId === current.runId ? envelope(current)
        : { ok: false, status: 404, code: 'organize-run-not-found', admissionState: 'closed' }
      h.api.handlers.plan = () => okPlan({ planId: current.planId })

      const conflictFor = async (label) => {
        const planId = current.planId
        await waitForController(h, (snapshot) => snapshot.plan?.planId === planId && snapshot.canClaimEditor)
        assert.equal(await h.run.claimEditor(), true)
        assert.equal(h.run.renameGroup('n1', `Local ${label}`), true)
        h.api.setDraft(1, renameEdits(`Saved ${label}`))
        current = { ...current, seq: current.seq + 1, draftRevision: 1 }
        h.run.retryObservation()
        return waitForController(h, (snapshot) => snapshot.draftStatus?.kind === 'conflict' &&
          snapshot.draftStatus.authorityReady)
      }
      await openAndRefresh(h)
      const a = await conflictFor('A')
      current = runB
      h.api.setDraft(0, emptyEdits())
      h.run.retryObservation()
      const b = await conflictFor('B')
      assert.equal(a.run.runId, runA.runId)
      assert.equal(b.run.runId, runB.runId)
      assert.equal(a.run.hostEpoch, b.run.hostEpoch)
      assert.equal(a.draftStatus.authority.draftRevision, b.draftStatus.authority.draftRevision)
      assert.equal(b.draftStatus.authority.draftRevision, 1)
      assert.equal(b.preview.groups[0].name, 'Local B')

      if (choice === 'local') assert.equal(await h.run.claimEditor(), true)
      assert.equal(await h.run.resolveDraftConflict(choice, a.draftStatus.authority), false)
      assert.equal(h.run.getSnapshot().draftStatus.kind, 'conflict')
      assert.equal(h.run.getSnapshot().preview.groups[0].name, 'Local B')
      const draftPosts = () => h.api.calls.filter(({ name }) => name === 'draft').map(({ payload }) => payload)
      assert.deepEqual(draftPosts(), [])

      const resultReads = () => h.api.calls.filter(({ name }) => name === 'result').length
      const readsBeforeRefresh = resultReads()
      h.run.retryObservation()
      await settleRun()
      assert.ok(resultReads() > readsBeforeRefresh)
      assert.equal(await h.run.resolveDraftConflict(choice, b.draftStatus.authority), true)
      assert.equal(h.run.getSnapshot().draftStatus.kind, 'saved')
      assert.equal(h.run.getSnapshot().preview.groups[0].name, choice === 'authority' ? 'Saved B' : 'Local B')
      assert.deepEqual(draftPosts(), choice === 'authority' ? [] : [{
        profileId: runB.profileId, runId: runB.runId, hostEpoch: runB.hostEpoch,
        planId: runB.planId, draftRevision: 1, edits: renameEdits('Local B'),
      }])
    })
  }
}

test('an unconfirmed draft across a host epoch needs explicit resolution and ignores the old ACK', async () => {
  const h = createHarness()
  const oldReply = Promise.withResolvers()
  await startQuick(h)
  h.api.handlers.draft = () => oldReply.promise
  assert.equal(h.run.renameGroup('n1', 'Old local edit'), true)
  assert.equal(h.run.deferPreview(), true)
  const deferred = confirmCurrentPrompt(h.run)
  h.api.setHostEpoch('new-host')
  h.api.setDraft(0, emptyEdits())
  h.run.retryObservation()
  await settleRun()
  assert.equal(await deferred, false)
  let snapshot = h.run.getSnapshot()
  assert.equal(snapshot.draftStatus.kind, 'conflict')
  assert.equal(snapshot.preview.groups[0].name, 'Old local edit')
  oldReply.resolve({ ok: true, status: 200, draftRevision: 1, edits: renameEdits('Old local edit') })
  await settleRun()
  snapshot = h.run.getSnapshot()
  assert.deepEqual(snapshot.draftStatus.authority, { hostEpoch: 'new-host', draftRevision: 0 })
  assert.equal(h.run.resolveDraftConflict('authority', snapshot.draftStatus.authority), true)
  assert.equal(h.run.getSnapshot().preview.groups[0].name, 'New One')
  assert.equal(h.api.calls.filter(({ name }) => name === 'draft').length, 1)
})

test('an unsaved initial preview is read-only and can retry the same run without a model call', async () => {
  const h = createHarness({ api: { runState: 'preview-unsaved' } })
  await startQuick(h)
  assert.equal(h.run.getSnapshot().draftStatus.kind, 'unsaved')
  assert.equal(h.run.getSnapshot().canEdit, false)
  assert.equal(h.run.getSnapshot().canClaimEditor, false)
  assert.equal(await h.run.apply(), false)
  assert.equal(await h.run.retryDraft(h.run.getSnapshot().draftStatus.retryToken), true)
  await settleRun()
  assert.equal(h.run.getSnapshot().run.state, 'ready')
  assert.equal(h.run.getSnapshot().draftStatus.kind, 'saved')
  assert.equal(h.run.getSnapshot().canEdit, true)
  assert.deepEqual(h.api.calls.filter(({ name }) => name === 'draft').map(({ payload }) => payload), [
    { profileId: 'default', runId: 'orgRun-1', hostEpoch: 'host-fixture', planId: 'plan-1', action: 'retryReady' },
  ])
  assert.equal(h.api.calls.filter(({ name }) => name === 'start').length, 1)
})

test('a stale release prompt cannot discard a concurrent draft version', async () => {
  const h = createHarness()
  await startQuick(h)
  assert.equal(h.run.requestDismiss(), true)
  const oldPrompt = h.run.getSnapshot().cancelPromptToken
  h.api.setDraft(1, renameEdits('Other window'))
  h.run.retryObservation()
  await settleRun()
  assert.equal(await h.run.confirmCancel(oldPrompt), false)
  assert.equal(h.run.getSnapshot().preview.groups[0].name, 'Other window')
  assert.equal(h.run.requestDismiss(), true)
  assert.equal(await h.run.confirmCancel(oldPrompt), false)
  assert.equal(h.api.calls.filter(({ name }) => name === 'stop').length, 0)
  assert.equal(await confirmCurrentPrompt(h.run), true)
  assert.deepEqual(h.api.calls.filter(({ name }) => name === 'stop').map(({ payload }) => payload), [{
    profileId: 'default', runId: 'orgRun-1', hostEpoch: 'host-fixture', action: 'release',
    planId: 'plan-1', draftRevision: 1, applyRevision: 0, expectedState: 'ready',
  }])
})

test('stale document revision disables initial Retry Save and invalidates its rendered action', async (t) => {
  const { OrganizeDialog } = await loadOrganizeDialog()
  const h = createHarness({ api: { runState: 'preview-unsaved' } })
  t.after(() => h.run.dispose())
  const retryButton = () => findTestButton(OrganizeDialog({ controller: h.run, store: h.store.getSnapshot() }),
    'session-groups-organize-draft-retry')
  await startQuick(h)
  const oldRetry = retryButton()
  assert.equal(oldRetry.disabled, false)
  const profileId = h.store.getSnapshot().profileId
  h.store.dispatch('doc', { doc: { ...baseDoc(), revision: 6 }, revision: 6 })
  assert.equal(h.store.getSnapshot().profileId, profileId)
  assert.equal(h.store.getSnapshot().revision, 6)

  const stale = h.run.getSnapshot()
  assert.equal(stale.state, 'ready')
  assert.equal(stale.run.state, 'preview-unsaved')
  assert.equal(stale.preview.groups[0].name, 'New One')
  assert.ok(stale.preview.warnings.some(({ key }) => key === 'organize.warning.revision'))
  assert.equal(stale.canEdit, false)
  assert.equal(stale.canApply, false)
  assert.equal(stale.stopAction, 'release')

  h.api.handlers.draft = () => ({ ok: false, status: 503, code: 'organize-preview-unsaved' })
  const renderedDisabled = retryButton().disabled
  assert.equal(await oldRetry.onClick(), false)
  assert.equal(await retryButton().onClick(), false)
  assert.deepEqual({
    renderedDisabled,
    retryToken: h.run.getSnapshot().draftStatus.retryToken,
    posts: h.api.calls.filter(({ name }) => name === 'draft').map(({ payload }) => payload.action),
  }, { renderedDisabled: true, retryToken: null, posts: [] })

  assert.deepEqual(stopPosts(h), [])
  assert.equal(h.run.requestDismiss(), true)
  assert.deepEqual(stopPosts(h), [])
  assert.equal(await confirmCurrentPrompt(h.run), true)
  assert.deepEqual(stopPosts(h), [{
    profileId, runId: 'orgRun-1', hostEpoch: 'host-fixture', planId: 'plan-1',
    action: 'release', expectedState: 'preview-unsaved', draftRevision: null, applyRevision: 0,
  }])
})

test('an older load cannot restore Initial Save after observing a newer document revision', async (t) => {
  const { OrganizeDialog } = await loadOrganizeDialog()
  const h = createHarness({ api: { runState: 'preview-unsaved' } })
  t.after(() => h.run.dispose())
  const retryButton = () => findTestButton(OrganizeDialog({ controller: h.run, store: h.store.getSnapshot() }),
    'session-groups-organize-draft-retry')
  await startQuick(h)
  const oldAction = retryButton()
  assert.equal(oldAction.disabled, false)
  const { profileId, profileEpoch } = h.store.getSnapshot()
  const newer = { ...baseDoc(), revision: 6 }
  h.store.dispatch('doc', { doc: newer, revision: newer.revision })
  assert.equal(retryButton().disabled, true)

  h.store.dispatch('load-success', { doc: baseDoc(), revision: 5, profileId })
  assert.equal(h.store.getSnapshot().revision, 5)
  assert.equal(h.store.getSnapshot().profileEpoch, profileEpoch)
  h.run.retryObservation()
  await settleRun()
  const stale = h.run.getSnapshot()
  const stillStale = retryButton()
  assert.equal(stale.run.state, 'preview-unsaved')
  assert.equal(stale.canEdit, false)
  assert.equal(stale.canApply, false)
  assert.equal(stale.stopAction, 'release')
  assert.ok(stale.preview.warnings.some(({ key }) => key === 'organize.warning.revision'))
  assert.equal(stillStale.disabled, true)
  assert.equal(await oldAction.onClick(), false)
  assert.equal(await stillStale.onClick(), false)
  assert.deepEqual(h.api.calls.filter(({ name }) => name === 'draft'), [])

  h.api.setRunState('ready')
  h.run.retryObservation()
  await settleRun()
  assert.equal(h.run.getSnapshot().canEdit, true)
  assert.equal(h.run.getSnapshot().draftStatus.kind, 'saved')
  assert.equal(retryButton(), null)
  assert.equal(h.run.getSnapshot().preview.warnings.some(({ key }) => key === 'organize.warning.revision'), false)
  assert.deepEqual(h.api.calls.filter(({ name }) => name === 'draft'), [])
})

test('initial Draft baseline evidence survives delayed Result and Ready status', async (t) => {
  for (const order of ['before first Result', 'while awaiting Ready Result', 'older initial load']) {
    await t.test(order, async (t) => {
      const first = Promise.withResolvers()
      const ready = Promise.withResolvers()
      const h = createHarness({ api: { runState: 'preview-unsaved', planId: 'plan-1',
        plan: () => order === 'before first Result' ? first.promise : okPlan(),
      } })
      t.after(() => { first.resolve(okPlan()); ready.resolve(okPlan()); h.run.dispose() })
      const warning = (snapshot) => snapshot.preview.warnings.some(({ key }) => key === 'organize.warning.revision')
      const draftPosts = () => h.api.calls.filter(({ name }) => name === 'draft')
      const { profileId, profileEpoch } = h.store.getSnapshot()
      const load = (revision) => h.store.dispatch('load-success', { doc: { ...baseDoc(), revision }, revision, profileId })
      if (order === 'older initial load') load(4)
      await startQuick(h)
      if (order === 'before first Result') {
        assert.equal(h.run.getSnapshot().run.state, 'preview-unsaved')
        assert.equal(h.run.getSnapshot().plan, null)
        load(6)
        load(5)
        first.resolve(okPlan())
      }
      const initial = await waitForController(h, ({ draftStatus }) => draftStatus?.kind === 'unsaved')
      if (order === 'older initial load') {
        assert.equal(warning(initial), true)
        assert.equal(initial.draftStatus.retryToken, null)
        load(5)
        const current = h.run.getSnapshot()
        assert.equal(warning(current), false)
        assert.ok(current.draftStatus.retryToken)
        assert.deepEqual(draftPosts(), [])
        return
      }
      if (order === 'while awaiting Ready Result') {
        assert.ok(initial.draftStatus.retryToken)
        load(6)
      }
      assert.equal(warning(h.run.getSnapshot()), true)
      assert.equal(h.run.getSnapshot().draftStatus.retryToken, null)
      assert.equal(h.run.getSnapshot().stopAction, 'release')

      h.api.handlers.plan = () => ready.promise
      h.api.setRunState('ready')
      h.run.retryObservation()
      await waitForController(h, ({ run }) => run?.state === 'ready')
      load(5)
      assert.equal(h.store.getSnapshot().profileEpoch, profileEpoch)
      const waiting = h.run.getSnapshot()
      assert.equal(waiting.draftStatus.draftRevision, null)
      assert.equal(warning(waiting), true)
      assert.equal(waiting.draftStatus.retryToken, null)
      assert.equal(waiting.canEdit, false)
      assert.equal(waiting.canApply, false)
      assert.equal(await h.run.retryDraft(initial.draftStatus.retryToken), false)
      assert.deepEqual(draftPosts(), [])

      ready.resolve(okPlan({ code: 'organize-run-io' }))
      const readOnly = await waitForController(h, ({ draftStatus }) => draftStatus?.draftRevision === 0)
      assert.equal(warning(readOnly), true)
      assert.equal(readOnly.draftStatus.code, 'organize-run-io')
      assert.equal(readOnly.canEdit, false)
      assert.equal(readOnly.canApply, false)
      assert.equal(readOnly.draftStatus.retryToken, null)

      h.api.handlers.plan = () => okPlan()
      h.run.retryObservation()
      const confirmed = await waitForController(h, ({ canEdit }) => canEdit)
      assert.equal(warning(confirmed), false)
      assert.equal(confirmed.draftStatus.kind, 'saved')
      assert.deepEqual(draftPosts(), [])
    })
  }
})

test('initial Draft baseline evidence is scoped to the observed host and open view', async (t) => {
  for (const replacement of ['host epoch', 'view']) {
    await t.test(replacement, async (t) => {
      const h = createHarness({ api: { runState: 'preview-unsaved', planId: 'plan-1' } })
      t.after(() => h.run.dispose())
      const load = (revision) => h.store.dispatch('load-success', { doc: { ...baseDoc(), revision }, revision, profileId: 'default' })
      await startQuick(h)
      load(6)
      load(5)
      assert.equal(h.run.getSnapshot().draftStatus.retryToken, null)

      if (replacement === 'host epoch') {
        h.api.setHostEpoch('replacement-host')
        h.run.retryObservation()
      } else {
        assert.equal(h.run.deferPreview(), true)
        assert.equal(h.run.getSnapshot().open, false)
        assert.equal(h.run.open(), true)
      }
      const fresh = await waitForController(h, ({ draftStatus }) => draftStatus?.retryToken != null)
      assert.equal(fresh.draftStatus.kind, 'unsaved')
      assert.equal(fresh.preview.warnings.some(({ key }) => key === 'organize.warning.revision'), false)
      assert.deepEqual(h.api.calls.filter(({ name }) => name === 'draft'), [])
    })
  }
})

test('initial Retry Save retains host baseline rejection through equivalent unsaved reads', async (t) => {
  const { OrganizeDialog } = await loadOrganizeDialog()
  const h = createHarness({ api: { runState: 'preview-unsaved' } })
  t.after(() => h.run.dispose())
  const retryButton = () => findTestButton(OrganizeDialog({ controller: h.run, store: h.store.getSnapshot() }),
    'session-groups-organize-draft-retry')
  const posts = () => h.api.calls.filter(({ name }) => name === 'draft').map(({ payload }) => payload.action)
  await startQuick(h)
  const initial = h.run.getSnapshot()
  assert.equal(h.store.getSnapshot().revision, initial.plan.snapshot.docRevision)
  const retry = retryButton()
  assert.equal(retry.disabled, false)
  h.api.handlers.draft = () => ({ ok: false, status: 409, code: 'organize-stale' })
  assert.equal(await retry.onClick(), false)
  const hasWarning = () => h.run.getSnapshot().preview.warnings.some(({ key }) => key === 'organize.warning.revision')
  const warningOnReply = hasWarning()
  const readsBeforeRefresh = h.api.calls.filter(({ name }) => name === 'result').length
  h.run.retryObservation()
  await settleRun()
  assert.ok(h.api.calls.filter(({ name }) => name === 'result').length > readsBeforeRefresh)

  const stale = h.run.getSnapshot()
  const warningAfterRead = hasWarning()
  const newRetry = retryButton()
  assert.equal(stale.state, 'ready')
  assert.equal(stale.run.state, 'preview-unsaved')
  assert.equal(stale.draftStatus.kind, 'unsaved')
  assert.equal(stale.draftStatus.code, 'organize-stale')
  assert.equal(stale.canEdit, false)
  assert.equal(stale.canApply, false)
  assert.equal(stale.stopAction, 'release')
  assert.equal(await retry.onClick(), false)
  assert.equal(await newRetry.onClick(), false)
  assert.deepEqual({ warningOnReply, warningAfterRead, disabled: newRetry.disabled, posts: posts() },
    { warningOnReply: true, warningAfterRead: true, disabled: true, posts: ['retryReady'] })

  h.api.setRunState('ready')
  h.api.handlers.plan = () => okPlan({ code: 'organize-run-io' })
  h.run.retryObservation()
  const readOnly = await waitForController(h, ({ draftStatus }) => draftStatus?.draftRevision === 0)
  assert.equal(hasWarning(), true)
  assert.equal(readOnly.draftStatus.code, 'organize-run-io')
  assert.equal(readOnly.canEdit, false)
  assert.equal(readOnly.canApply, false)

  h.api.handlers.plan = () => okPlan()
  h.run.retryObservation()
  const ready = await waitForController(h, ({ canEdit }) => canEdit)
  assert.equal(ready.draftStatus.kind, 'saved')
  assert.equal(ready.canEdit, true)
  assert.equal(hasWarning(), false)
  assert.equal(retryButton(), null)
  assert.equal(await newRetry.onClick(), false)
  assert.deepEqual(posts(), ['retryReady'])
})

test('rendered initial Retry Save preserves a concurrently saved draft', async (t) => {
  const { OrganizeDialog } = await loadOrganizeDialog()
  for (const outcome of ['late 503', 'network timeout', 'stale ready acknowledgement']) {
    await t.test(outcome, { timeout: 10000 }, async (t) => {
      const deadlines = new Set()
      const h = createHarness({ api: { runState: 'preview-unsaved', planId: 'plan-1' }, timers: {
        setTimeout(callback, ms) {
          if (ms !== 15000) return
          deadlines.add(callback)
          return callback
        },
        clearTimeout: (callback) => deadlines.delete(callback),
      } })
      const held = Promise.withResolvers()
      t.after(() => { held.resolve(); h.run.dispose() })
      const button = (id) => findTestButton(
        OrganizeDialog({ controller: h.run, store: h.store.getSnapshot() }), `session-groups-organize-${id}`)
      const saveOnHost = h.api.organizeDraft.bind(h.api)
      const posted = []
      const unsaved = { ok: false, status: 503, code: 'organize-preview-unsaved' }
      const draftClient = (intercept) => createApi({
        baseURI: 'http://127.0.0.1:4400/',
        fetchImpl: async (url, { method, body }) => {
          assert.equal(new URL(url).pathname, organizePaths.draft)
          assert.equal(method, 'POST')
          const input = JSON.parse(body)
          const { status, ...reply } = await intercept(input)
          return new Response(JSON.stringify(reply), { status, headers: { 'content-type': 'application/json' } })
        },
      })
      h.api.organizeDraft = draftClient((input) => {
        posted.push(input)
        return posted.length === 1 ? held.promise : saveOnHost(input)
      }).organizeDraft
      const writer = draftClient(saveOnHost)
      await startQuick(h)
      const initial = h.run.getSnapshot()
      assert.equal(initial.run.state, 'preview-unsaved')
      assert.equal(initial.draftStatus.kind, 'unsaved')
      h.undo.capture({ profileId: 'default', beforeDoc: { ...baseDoc(), revision: 4 }, beforeRevision: 4, afterRevision: 5 })
      h.run.retryObservation()
      assert.equal(h.run.getSnapshot().undo.available, true)

      const retry = button('draft-retry')
      assert.equal(retry.children, 'organize.draft.retry')
      assert.equal(retry.disabled, false)
      const retrying = retry.onClick()
      const { profileId, runId, hostEpoch } = initial.run
      const identity = { profileId, runId, hostEpoch, planId: initial.plan.planId }
      const retryReady = { ...identity, action: 'retryReady' }
      assert.deepEqual(posted, [{ protocol: ORGANIZE_PROTOCOL, ...retryReady }])
      const readyZero = await writer.organizeDraft(retryReady)
      assert.equal(readyZero.status, 200)
      assert.equal(readyZero.run.state, 'ready')
      assert.equal(readyZero.run.draftRevision, 0)
      const edits = renameEdits('Other window edit')
      const remote = await writer.organizeDraft({ ...identity, draftRevision: 0, edits })
      assert.equal(remote.status, 200)
      assert.equal(remote.draftRevision, 1)
      h.run.retryObservation()
      const observed = await waitForController(h, ({ run, draftStatus }) =>
        run?.state === 'ready' && run.draftRevision === 1 && draftStatus?.draftRevision === 1)
      assert.equal(observed.draftStatus.kind, 'saving')
      assert.equal(observed.canApply, false)
      assert.equal(observed.canEdit, false)
      assert.equal(observed.canClaimEditor, false)
      assert.equal(observed.canDismiss, false)
      assert.equal(observed.stopAction, null)
      assert.deepEqual(observed.undo, { available: false, reason: 'pending' })
      assert.equal(await h.run.undo(), false)
      assert.equal(await retry.onClick(), false)

      if (outcome === 'network timeout') {
        assert.equal(deadlines.size, 1)
        for (const timeout of deadlines) timeout()
      } else {
        held.resolve(outcome === 'late 503' ? unsaved : readyZero)
      }
      assert.equal(await retrying, outcome === 'stale ready acknowledgement')
      held.resolve(unsaved)
      await settleRun()

      // Exercise both the newly rendered action, if any, and the stale callback.
      const renderedRetry = button('draft-retry')
      if (renderedRetry) await renderedRetry.onClick()
      await retry.onClick()
      const hostStatus = await h.api.organizeRunStatus({ profileId, runId })
      const hostResult = await h.api.organizeRunResult({ profileId, runId })
      assert.deepEqual({ posted, revision: hostStatus.run.draftRevision, edits: hostResult.edits },
        { posted: [{ protocol: ORGANIZE_PROTOCOL, ...retryReady }], revision: 1, edits },
        'Retry Save must never post ordinary empty edits against the other window’s revision')
      const conflict = await waitForController(h, ({ draftStatus }) => draftStatus?.authorityReady)
      assert.equal(conflict.draftStatus.kind, 'conflict')
      assert.deepEqual(conflict.draftStatus.authority, { hostEpoch, draftRevision: 1 })
      assert.equal(conflict.preview.groups[0].name, 'New One')
      assert.equal(conflict.canApply, false)
      assert.equal(conflict.undo.available, true)
      assert.equal(h.run.deferPreview(), true)
      assert.equal(await confirmCurrentPrompt(h.run), false)
      assert.equal(posted.length, 1)
      assert.equal(button('draft-use-saved').onClick(), true)
      assert.equal(h.run.getSnapshot().draftStatus.kind, 'saved')
      assert.equal(h.run.getSnapshot().preview.groups[0].name, 'Other window edit')
      assert.equal(await retry.onClick(), false)
      assert.equal(posted.length, 1)

      h.api.handlers.draft = () => ({ ok: false, status: 503, code: 'organize-run-io' })
      assert.equal(h.run.renameGroup('n1', 'Local edit after recovery'), true)
      assert.equal(h.run.deferPreview(), true)
      assert.equal(await confirmCurrentPrompt(h.run), false)
      assert.equal(h.run.getSnapshot().draftStatus.kind, 'error')
      const ordinaryRetry = button('draft-retry')
      assert.equal(ordinaryRetry.disabled, false)
      const ordinaryInput = { protocol: ORGANIZE_PROTOCOL, ...identity, draftRevision: 1,
        edits: renameEdits('Local edit after recovery') }
      assert.deepEqual(posted, [{ protocol: ORGANIZE_PROTOCOL, ...retryReady }, ordinaryInput])
      h.api.handlers.draft = null
      assert.equal(await retry.onClick(), false, 'the retired initial button cannot retry the ordinary save')
      assert.equal(await h.run.retryDraft(), false, 'missing render authority cannot write the draft')
      assert.equal(posted.length, 2)
      assert.equal(await ordinaryRetry.onClick(), true)
      assert.deepEqual(posted, [{ protocol: ORGANIZE_PROTOCOL, ...retryReady }, ordinaryInput, ordinaryInput])
      assert.equal(h.run.getSnapshot().draftStatus.draftRevision, 2)
      assert.equal(h.run.getSnapshot().preview.groups[0].name, 'Local edit after recovery')
      assert.equal(h.calls.commit, 0)
      assert.deepEqual(applyPosts(h), [])
      assert.deepEqual(stopPosts(h), [])
    })
  }
})

test('rendered initial Retry Save recovers from a real unsaved failure when ready Result arrives later',
  { timeout: 10000 }, async (t) => {
    const { OrganizeDialog } = await loadOrganizeDialog()
    const h = createHarness({ api: { runState: 'preview-unsaved' } })
    const readyRead = Promise.withResolvers()
    const deliver = Promise.withResolvers()
    t.after(() => { deliver.resolve(); h.run.dispose() })
    const retryButton = () => findTestButton(OrganizeDialog({ controller: h.run, store: h.store.getSnapshot() }),
      'session-groups-organize-draft-retry')
    const posts = () => h.api.calls.filter(({ name }) => name === 'draft').map(({ payload }) => payload)
    await startQuick(h)
    const retry = retryButton()
    h.api.handlers.draft = () => ({ ok: false, status: 503, code: 'organize-preview-unsaved' })
    assert.equal(await retry.onClick(), false)
    assert.equal(h.run.getSnapshot().draftStatus.kind, 'unsaved')
    assert.equal(retryButton().disabled, false)
    assert.equal(await retry.onClick(), false, 'an initial failure grants a fresh rendered attempt')
    assert.equal(posts().length, 1)
    assert.equal(h.run.getSnapshot().canEdit, false)

    h.api.handlers.draft = () => ({ ok: false, code: 'network' })
    assert.equal(await retryButton().onClick(), false)
    assert.equal(h.run.getSnapshot().draftStatus.kind, 'unsaved')
    assert.equal(h.run.getSnapshot().draftStatus.code, 'network')
    assert.equal(h.run.getSnapshot().preview.warnings.some(({ key }) => key === 'organize.warning.revision'), false)
    assert.equal(retryButton().disabled, false)
    assert.equal(posts().length, 2)

    h.api.handlers.draft = null
    const read = h.api.organizeRunResult.bind(h.api)
    h.api.organizeRunResult = async (input) => {
      const result = await read(input)
      if (result.run.state === 'ready') {
        readyRead.resolve()
        await deliver.promise
      }
      return result
    }
    assert.equal(await retryButton().onClick(), true)
    await readyRead.promise
    assert.equal(h.run.getSnapshot().run.state, 'ready')
    assert.equal(h.run.getSnapshot().draftStatus.draftRevision, null)
    assert.equal(h.run.getSnapshot().draftStatus.kind, 'saving')
    assert.equal(h.run.getSnapshot().canEdit, false)
    deliver.resolve()
    const ready = await waitForController(h, ({ draftStatus }) => draftStatus?.draftRevision === 0)
    assert.equal(ready.draftStatus.kind, 'saved')
    assert.equal(ready.canEdit, true)
    assert.equal(retryButton(), null)
    assert.equal(await retry.onClick(), false)
    assert.deepEqual(posts(), Array.from({ length: 3 }, () => ({
      profileId: 'default', runId: 'orgRun-1', hostEpoch: 'host-fixture', planId: 'plan-1', action: 'retryReady',
    })))
    assert.equal(h.api.calls.filter(({ name }) => name === 'start').length, 1)
  })

test('acknowledged initial Retry Save waits through stale reads and a delayed authoritative Result',
  { timeout: 10000 }, async (t) => {
    const { OrganizeDialog } = await loadOrganizeDialog()
    const h = createHarness()
    const preview = okPlan()
    const runId = 'initial-save'
    const identity = { profileId: 'default', runId, hostEpoch: 'host-fixture', planId: preview.planId }
    const { profileId, hostEpoch } = identity
    const deliverAck = Promise.withResolvers()
    const readyRead = Promise.withResolvers()
    const deliverResult = Promise.withResolvers()
    let stored = null
    let failInitialSave = true
    let staleReads = true
    const host = createOrganizeRunCoordinator({
      hostEpoch, now: () => NOW, validateBaseline: () => true, validateDraft: (_run, edits) => edits,
      execute: () => ({ ...preview, record: { profileId, planId: preview.planId, docRevision: 5 } }),
      recovery: {
        load: async () => stored,
        write: async (next, _previous, verify) => {
          await verify?.()
          if (next.active?.state === 'ready' && failInitialSave) {
            failInitialSave = false
            return 'unchanged'
          }
          stored = next
          return 'written'
        },
        dispose: async () => {},
      },
    })
    t.after(async () => {
      deliverAck.resolve()
      deliverResult.resolve()
      h.run.dispose()
      await host.dispose()
    })
    const admission = host.issue({ profileId, runId, docRevision: 5, request: { mode: 'quick' }, estimate: preview.estimate })
    await host.start({ profileId, runId, ticket: admission.token, confirmDeep: false, allowOverLimit: false })
    let staleStatus
    do {
      await delay(5)
      staleStatus = await host.status(profileId, runId)
    } while (['queued', 'running'].includes(staleStatus.state))
    assert.equal(staleStatus.state, 'preview-unsaved')
    const staleResult = await host.result(profileId, runId)
    const posts = []
    const api = createApi({ baseURI: 'http://127.0.0.1:4400/', fetchImpl: async (url, init) => {
      const { pathname } = new URL(url)
      if (pathname === organizePaths.status) {
        return Response.json({ ok: true, protocol: ORGANIZE_PROTOCOL,
          run: staleReads ? staleStatus : await host.status(profileId, runId) })
      }
      if (pathname === organizePaths.result) {
        if (staleReads) return Response.json(staleResult)
        readyRead.resolve()
        await deliverResult.promise
        return Response.json(await host.result(profileId, runId))
      }
      assert.equal(pathname, organizePaths.draft)
      assert.equal(init.method, 'POST')
      const body = JSON.parse(init.body)
      posts.push(body)
      const reply = await host.draft(body)
      assert.equal(reply.run.state, 'ready')
      assert.equal(reply.draftRevision, 0)
      await deliverAck.promise
      return Response.json(reply, { status: 200 })
    } })
    Object.assign(h.api, {
      organizeRunStatus: api.organizeRunStatus, organizeRunResult: api.organizeRunResult, organizeDraft: api.organizeDraft,
    })
    const retryButton = () => findTestButton(OrganizeDialog({ controller: h.run, store: h.store.getSnapshot() }),
      'session-groups-organize-draft-retry')
    await openAndRefresh(h)
    const retry = retryButton()
    assert.equal(retry.disabled, false)
    const retrying = retry.onClick()
    assert.equal(h.run.deferPreview(), false)
    deliverAck.resolve()
    assert.equal(await retrying, true)
    const expectedPosts = [{ protocol: ORGANIZE_PROTOCOL, ...identity, action: 'retryReady' }]
    const assertWaiting = async () => {
      const current = h.run.getSnapshot()
      assert.equal(current.draftStatus.kind, 'saving')
      assert.equal(current.draftStatus.retryToken, null)
      assert.equal(current.stopAction, null)
      assert.equal(current.canClaimEditor, false)
      assert.equal(current.canEdit, false)
      assert.equal(current.canApply, false)
      assert.equal(current.canDeferPreview, true)
      assert.equal(retryButton(), null)
      assert.equal(await retry.onClick(), false)
      assert.equal(h.run.requestStop(), false)
      assert.equal(await h.run.claimEditor(), false)
      assert.equal(await h.run.apply(), false)
      assert.deepEqual(posts, expectedPosts)
    }
    await assertWaiting()
    for (let index = 0; index < 2; index += 1) {
      h.run.retryObservation()
      await settleRun()
      assert.equal(h.run.getSnapshot().run.state, 'preview-unsaved')
      await assertWaiting()
    }
    const edits = renameEdits('Other window edit')
    assert.equal((await host.draft({ ...identity, draftRevision: 0, edits })).draftRevision, 1)
    staleReads = false
    h.run.retryObservation()
    await readyRead.promise
    assert.equal(h.run.getSnapshot().run.draftRevision, 1)
    await assertWaiting()
    deliverResult.resolve()
    const ready = await waitForController(h, ({ draftStatus }) => draftStatus?.draftRevision === 1)
    assert.equal(ready.draftStatus.kind, 'saved')
    assert.equal(ready.preview.groups[0].name, 'Other window edit')
    assert.equal(ready.canDeferPreview, true)
    assert.equal(ready.stopAction, 'release')
    assert.equal(ready.canClaimEditor, true)
    assert.equal(await h.run.claimEditor(), true)
    assert.equal(h.run.getSnapshot().canApply, true)
    assert.equal(await retry.onClick(), false)
    assert.equal(h.run.deferPreview(), true)
    assert.equal(h.run.getSnapshot().open, false)
    assert.deepEqual(posts, expectedPosts)
    assert.deepEqual(stopPosts(h), [])
    assert.deepEqual(applyPosts(h), [])
  })

test('an acknowledged initial save retires with its host epoch or view', async (t) => {
  for (const boundary of ['host epoch', 'safe close after a failed Result read']) {
    await t.test(boundary, async (t) => {
      const h = createHarness({ api: { runState: 'preview-unsaved', planId: 'plan-1' } })
      const save = h.api.organizeDraft.bind(h.api)
      t.after(() => h.run.dispose())
      await startQuick(h)
      const original = h.run.getSnapshot()
      const initialRetry = () => h.run.retryDraft(original.draftStatus.retryToken)
      h.api.organizeDraft = async (input) => {
        const reply = await save(input)
        h.api.setRunState('preview-unsaved')
        return reply
      }
      assert.equal(await initialRetry(), true)
      assert.equal(h.run.getSnapshot().draftStatus.kind, 'saving')
      if (boundary === 'host epoch') {
        h.api.setHostEpoch('replacement-host')
        h.run.retryObservation()
      } else {
        h.api.handlers.plan = () => ({ ok: false, status: 409, code: 'organize-run-recovery-invalid' })
        h.run.retryObservation()
        const failed = await waitForController(h, ({ error }) => error?.code === 'organize-run-recovery-invalid')
        assert.equal(failed.canDismiss, true)
        assert.equal(failed.canDeferPreview, true)
        assert.equal(failed.stopAction, null)
        assert.equal(failed.draftStatus.retryToken, null)
        assert.equal(h.run.requestDismiss(), true)
        assert.equal(h.run.getSnapshot().open, false)
        h.api.handlers.plan = () => okPlan()
        assert.equal(h.run.open(), true)
      }
      const fresh = await waitForController(h, ({ draftStatus }) => draftStatus?.retryToken != null)
      assert.equal(fresh.draftStatus.kind, 'unsaved')
      assert.equal(fresh.stopAction, 'release')
      assert.equal(await initialRetry(), false)
      assert.equal(h.api.calls.filter(({ name }) => name === 'draft').length, 1)
      assert.deepEqual(stopPosts(h), [])
    })
  }
})

test('rendered ordinary Draft Retry belongs to one failed attempt across equivalent reads', async (t) => {
  const { OrganizeDialog } = await loadOrganizeDialog()
  const h = createHarness()
  t.after(() => h.run.dispose())
  const retryButton = () => findTestButton(OrganizeDialog({ controller: h.run, store: h.store.getSnapshot() }),
    'session-groups-organize-draft-retry')
  const requests = () => h.api.calls.filter(({ name }) => name === 'draft').map(({ payload }) => payload)

  await startQuick(h)
  h.api.handlers.draft = () => ({ ok: false, status: 503, code: 'organize-run-io' })
  assert.equal(h.run.renameGroup('n1', 'Retry exactly this edit'), true)
  assert.equal(h.run.deferPreview(), true)
  assert.equal(await confirmCurrentPrompt(h.run), false)
  const firstRender = retryButton()
  h.run.retryObservation()
  await settleRun()
  const sameAction = retryButton()
  assert.equal(firstRender.disabled, false)
  assert.equal(sameAction.disabled, false)
  const [input] = requests()
  assert.equal(input.draftRevision, 0)
  assert.deepEqual(input.edits, renameEdits('Retry exactly this edit'))
  assert.equal(await firstRender.onClick(), false)
  assert.deepEqual(requests(), [input, input], 'equivalent reads preserve the original action')

  h.api.handlers.draft = null
  assert.equal(await sameAction.onClick(), false, 'the earlier render cannot act on a new failure with identical inputs')
  assert.equal(await h.run.retryDraft(Symbol()), false)
  assert.deepEqual(requests(), [input, input])
  const current = retryButton()
  assert.equal(current.disabled, false)
  const released = Promise.withResolvers()
  t.after(() => released.resolve())
  const save = h.api.organizeDraft.bind(h.api)
  h.api.organizeDraft = async (payload) => {
    await released.promise
    return save(payload)
  }
  assert.equal(h.run.getSnapshot().canDeferPreview, true)
  const retrying = current.onClick()
  assert.equal(h.run.getSnapshot().canDeferPreview, false)
  assert.equal(h.run.deferPreview(), false)
  assert.equal(await current.onClick(), false, 'the same action is consumed before the POST can settle')
  released.resolve()
  assert.equal(await retrying, true)
  assert.deepEqual(requests(), [input, input, input])
  assert.equal(h.run.getSnapshot().draftStatus.kind, 'saved')
  assert.equal(h.run.getSnapshot().draftStatus.draftRevision, 1)
  assert.equal(h.run.getSnapshot().canDeferPreview, true)
  assert.equal(h.run.deferPreview(), true)
  assert.equal(h.run.getSnapshot().open, false)
  assert.equal(h.run.getSnapshot().canDeferPreview, false)
})

test('ordinary Draft Retry replays the exact request after a routed recovery fault', { timeout: 10000 }, async (t) => {
  const { OrganizeDialog } = await loadOrganizeDialog()
  const host = await createRoutedPreview(t, { initialDraftRevision: 0 })
  const { open, rename } = fs
  let marker
  let unreadable = 0
  let renameAttempts = 0
  const io = () => Object.assign(new Error('synthetic recovery I/O failure'), { code: 'EIO' })
  const mocks = [
    t.mock.method(fs, 'rename', async (from, to) => {
      if (basename(to) === 'organize-run-recovery.json' &&
          JSON.parse(readFileSync(from, 'utf8')).active.runId === host.runId && ++renameAttempts === 1) {
        marker = to
        unreadable = 2
        throw io()
      }
      return rename(from, to)
    }),
    t.mock.method(fs, 'open', async (path, ...args) => {
      if (path === marker && unreadable > 0) {
        unreadable -= 1
        throw io()
      }
      return open(path, ...args)
    }),
  ]
  syncBuiltinESMExports()
  t.after(() => {
    for (const mock of mocks) mock.mock.restore()
    syncBuiltinESMExports()
  })

  const posts = () => host.requests.filter(({ path, body }) => path === organizePaths.draft && body).map(({ body }) => body)
  const before = host.readRecovery()
  const h = host.window()
  const retryButton = () => findTestButton(OrganizeDialog({ controller: h.run, store: h.store.getSnapshot() }),
    'session-groups-organize-draft-retry')
  await openAndRefresh(h)
  const original = await waitForController(h, ({ canClaimEditor }) => canClaimEditor)
  assert.equal(await h.run.claimEditor(), true)
  assert.equal(h.run.renameGroup('n1', 'Keep my unsaved edit'), true)
  assert.equal(h.run.deferPreview(), true)
  assert.equal(await confirmCurrentPrompt(h.run), false)
  assert.equal(unreadable, 0)
  const guarded = await waitForController(h, ({ canEdit, canClaimEditor, draftStatus }) =>
    !canEdit && !canClaimEditor && draftStatus?.code === 'organize-run-io')
  assert.equal(guarded.run.state, 'ready')
  assert.equal(guarded.canApply, false)
  assert.equal(guarded.preview.groups[0].name, 'Keep my unsaved edit')
  assert.deepEqual(host.readRecovery(), before)
  const submitted = {
    protocol: ORGANIZE_PROTOCOL, profileId: original.run.profileId, runId: original.run.runId,
    hostEpoch: original.run.hostEpoch, planId: original.run.planId, draftRevision: 0, edits: renameEdits('Keep my unsaved edit'),
  }
  assert.deepEqual(posts(), [submitted])
  assert.equal(h.run.renameGroup('n1', 'Cannot edit while guarded'), false)
  assert.equal(await h.run.apply(), false)
  assert.equal(h.run.deferPreview(), true)
  assert.equal(await confirmCurrentPrompt(h.run), false)
  assert.deepEqual(posts(), [submitted], 'Later cannot authorize a guarded replay')

  const reader = host.window()
  await openAndRefresh(reader)
  await waitForController(reader, ({ draftStatus }) => draftStatus?.code === 'organize-run-io')
  assert.equal(await reader.run.retryDraft(guarded.draftStatus.retryToken), false)
  assert.deepEqual(posts(), [submitted], 'a separate window owns no request to replay')

  const retry = retryButton()
  assert.equal(retry.disabled, false)
  const retrying = retry.onClick()
  assert.equal(await retry.onClick(), false)
  assert.equal(await retrying, true)
  assert.deepEqual(posts(), [submitted, submitted])
  assert.equal(renameAttempts, 2)
  const saved = await waitForController(h, ({ canEdit, draftStatus }) => canEdit && draftStatus?.kind === 'saved')
  assert.equal(saved.draftStatus.draftRevision, 1)
  assert.deepEqual(JSON.parse(host.readRecovery().bytes).active.edits, submitted.edits)
  assert.equal(h.run.deferPreview(), true)
  assert.equal(h.run.getSnapshot().open, false)
  assert.deepEqual(posts(), [submitted, submitted])
  assert.deepEqual(host.requests.filter(({ path, body }) => body && path !== organizePaths.draft), [])
  await host.assertNoWrites(h, reader)
})

test('guarded ordinary Draft Retry cannot send a mismatched or stale request', async (t) => {
  const { OrganizeDialog } = await loadOrganizeDialog()
  for (const boundary of ['other read-only code', 'no retained request', 'new draft revision',
    'new apply revision', 'stale baseline', 'new host epoch', 'new profile']) {
    await t.test(boundary, async (t) => {
      const h = createHarness({ api: { planId: 'plan-1' } })
      t.after(() => h.run.dispose())
      const retryButton = () => findTestButton(OrganizeDialog({ controller: h.run, store: h.store.getSnapshot() }),
        'session-groups-organize-draft-retry')
      const posts = () => h.api.calls.filter(({ name }) => name === 'draft').map(({ payload }) => payload)
      await startQuick(h)
      h.api.handlers.draft = boundary === 'no retained request'
        ? () => ({ ok: false, status: 400, code: 'organize-invalid' })
        : () => ({ ok: false, status: 503, code: 'organize-run-io' })
      h.api.handlers.plan = () => okPlan({ code: 'organize-run-io' })
      assert.equal(h.run.renameGroup('n1', 'Local failed save'), true)
      assert.equal(h.run.deferPreview(), true)
      assert.equal(await confirmCurrentPrompt(h.run), false)
      await settleRun()
      assert.equal(h.run.getSnapshot().canEdit, false)
      const oldAction = retryButton()
      assert.ok(oldAction)
      const before = posts()
      assert.equal(before.length, 1)

      if (boundary === 'other read-only code') {
        h.api.handlers.plan = () => okPlan({ code: 'organize-run-recovery-invalid' })
        h.run.retryObservation()
      } else if (boundary === 'new draft revision') {
        h.api.setDraft(1, renameEdits('Elsewhere'))
        h.run.retryObservation()
      } else if (boundary === 'new apply revision') {
        h.api.setApplyRevision(1)
        h.run.retryObservation()
      } else if (boundary === 'stale baseline') {
        h.store.dispatch('doc', { doc: { ...baseDoc(), revision: 6 }, revision: 6 })
      } else if (boundary === 'new host epoch') {
        h.api.setHostEpoch('new-host')
        h.run.retryObservation()
      } else if (boundary === 'new profile') {
        h.store.dispatch('load-success', { doc: baseDoc(), revision: baseDoc().revision, profileId: 'other' })
      }
      await settleRun()

      assert.equal(await oldAction.onClick(), false)
      const currentAction = retryButton()
      if (currentAction) assert.equal(await currentAction.onClick(), false)
      await settleRun()
      assert.deepEqual(posts(), before)
    })
  }
})

test('a guarded ordinary Draft replay keeps later edits until normal write authority returns', async (t) => {
  let save
  const h = createHarness({ timers: {
    setTimeout(callback, ms) { if (ms === 250) save = callback },
    clearTimeout() {},
  } })
  t.after(() => h.run.dispose())
  const first = Promise.withResolvers()
  const posts = () => h.api.calls.filter(({ name }) => name === 'draft').map(({ payload }) => payload)
  await startQuick(h)
  h.api.handlers.draft = () => first.promise
  assert.equal(h.run.renameGroup('n1', 'First edit'), true)
  save()
  assert.equal(posts().length, 1)
  assert.equal(h.run.renameGroup('n1', 'Later edit'), true)
  h.api.handlers.plan = () => okPlan({ code: 'organize-run-io' })
  first.resolve({ ok: false, status: 503, code: 'organize-run-io' })
  await settleRun()
  assert.equal(h.run.getSnapshot().canEdit, false)
  const [original] = posts()
  assert.deepEqual(original.edits, renameEdits('First edit'))

  h.api.handlers.draft = null
  assert.equal(await h.run.retryDraft(h.run.getSnapshot().draftStatus.retryToken), true)
  await settleRun()
  assert.deepEqual(posts(), [original, original])
  assert.equal(h.run.getSnapshot().preview.groups[0].name, 'Later edit')
  assert.equal(h.run.getSnapshot().canEdit, false)
  assert.equal(h.run.deferPreview(), true)
  assert.equal(await confirmCurrentPrompt(h.run), false)
  assert.deepEqual(posts(), [original, original])

  h.api.handlers.plan = () => okPlan()
  h.run.retryObservation()
  await settleRun()
  assert.equal(h.run.getSnapshot().canEdit, true)
  assert.equal(await h.run.retryDraft(h.run.getSnapshot().draftStatus.retryToken), true)
  assert.deepEqual(posts(), [original, original,
    { ...original, draftRevision: 1, edits: renameEdits('Later edit') }])
  assert.equal(h.run.deferPreview(), true)
  assert.equal(h.run.getSnapshot().open, false)
})

test('guarded Draft replay preserves a newer edit that reverted to the previous durable value', async (t) => {
  let save
  const h = createHarness({ api: { planId: 'plan-1' }, timers: {
    setTimeout(callback, ms) {
      if (ms !== 250) return
      save = callback
      return callback
    },
    clearTimeout(callback) { if (save === callback) save = null },
  } })
  const held = Promise.withResolvers()
  const io = { ok: false, status: 503, code: 'organize-run-io' }
  t.after(() => { held.resolve(io); h.run.dispose() })
  const posts = () => h.api.calls.filter(({ name }) => name === 'draft').map(({ payload }) => payload)
  const fireSave = () => {
    assert.equal(typeof save, 'function')
    const callback = save
    save = null
    callback()
  }
  await startQuick(h)
  h.api.handlers.draft = () => held.promise
  assert.equal(h.run.renameGroup('n1', 'Attempted edit'), true)
  fireSave()
  const [original] = posts()
  assert.deepEqual(original.edits, renameEdits('Attempted edit'))
  assert.equal(h.run.renameGroup('n1', 'New One'), true)
  assert.equal(h.run.getSnapshot().previewDirty, false)

  h.api.handlers.plan = () => okPlan({ code: 'organize-run-io' })
  h.run.retryObservation()
  await settleRun()
  assert.equal(h.run.getSnapshot().draftStatus.kind, 'saving')
  assert.equal(h.run.getSnapshot().canEdit, false)
  assert.deepEqual(posts(), [original])
  held.resolve(io)
  await settleRun()
  const guarded = h.run.getSnapshot()
  assert.equal(guarded.canEdit, false)
  assert.equal(guarded.draftStatus.kind, 'error')
  assert.equal(guarded.draftStatus.code, 'organize-run-io')
  assert.ok(guarded.draftStatus.retryToken)
  assert.equal(guarded.preview.groups[0].name, 'New One')
  assert.equal(h.run.deferPreview(), true)
  assert.equal(h.run.getSnapshot().cancelPrompt, 'later')
  assert.equal(await confirmCurrentPrompt(h.run), false)
  assert.equal(h.run.getSnapshot().open, true)
  assert.deepEqual(posts(), [original])
  assert.equal(save, null)

  h.api.handlers.draft = null
  assert.equal(await h.run.retryDraft(h.run.getSnapshot().draftStatus.retryToken), true)
  await settleRun()
  assert.deepEqual(posts(), [original, original])
  assert.equal(h.run.getSnapshot().canEdit, false)
  assert.equal(h.run.getSnapshot().previewDirty, true)
  assert.equal(h.run.getSnapshot().preview.groups[0].name, 'New One')
  assert.equal(save, null)

  h.api.handlers.plan = () => okPlan()
  h.run.retryObservation()
  await settleRun()
  assert.equal(h.run.getSnapshot().canEdit, true)
  assert.deepEqual(posts(), [original, original])
  fireSave()
  await settleRun()
  assert.deepEqual(posts(), [original, original, { ...original, draftRevision: 1, edits: emptyEdits() }])
  const saved = h.run.getSnapshot()
  assert.equal(saved.draftStatus.kind, 'saved')
  assert.equal(saved.draftStatus.draftRevision, 2)
  assert.equal(saved.preview.groups[0].name, 'New One')
  assert.deepEqual(applyPosts(h), [])
  assert.deepEqual(stopPosts(h), [])
  assert.equal(h.calls.commit, 0)
})

test('rendered Draft Check Status cannot replay a later ordinary save', { timeout: 10000 }, async (t) => {
  const { OrganizeDialog } = await loadOrganizeDialog()
  const h = createHarness()
  const deliver = Promise.withResolvers()
  t.after(() => { deliver.resolve(); h.run.dispose() })
  const button = (id) => findTestButton(
    OrganizeDialog({ controller: h.run, store: h.store.getSnapshot() }), `session-groups-organize-${id}`)
  const requests = () => h.api.calls.filter(({ name }) => name === 'draft').map(({ payload }) => payload)
  await startQuick(h)
  const read = h.api.organizeRunResult.bind(h.api)
  h.api.organizeRunResult = async (input) => {
    const result = await read(input)
    if (result.draftRevision === 1) await deliver.promise
    return result
  }
  assert.equal(h.run.renameGroup('n1', 'Local before conflict'), true)
  h.api.setDraft(1, renameEdits('Other window'))
  assert.equal(h.run.deferPreview(), true)
  assert.equal(await confirmCurrentPrompt(h.run), false)
  const checkStatus = button('draft-retry')
  assert.equal(checkStatus.children, 'organize.run.checkStatus')
  assert.equal(checkStatus.disabled, false)

  deliver.resolve()
  await waitForController(h, ({ draftStatus }) => draftStatus?.authorityReady)
  assert.equal(button('draft-use-saved').onClick(), true)
  assert.equal(h.run.renameGroup('n1', 'Local after conflict'), true)
  h.api.handlers.draft = () => ({ ok: false, status: 503, code: 'organize-run-io' })
  assert.equal(h.run.deferPreview(), true)
  assert.equal(await confirmCurrentPrompt(h.run), false)
  const ordinaryRetry = button('draft-retry')
  assert.equal(ordinaryRetry.children, 'organize.draft.retry')
  const beforeRetry = requests()
  assert.deepEqual(beforeRetry.map(({ draftRevision, edits }) => [draftRevision, edits]),
    [[0, renameEdits('Local before conflict')], [1, renameEdits('Local after conflict')]])

  h.api.handlers.draft = null
  assert.equal(await checkStatus.onClick(), false)
  assert.deepEqual(requests(), beforeRetry)
  assert.equal(await ordinaryRetry.onClick(), true)
  assert.deepEqual(requests(), [...beforeRetry, beforeRetry[1]])
})

test('Keep Mine confirms rendered equal edits through the Draft route', async (t) => {
  const { OrganizeDialog } = await loadOrganizeDialog()

  const cases = [
    { name: 'host has Newer at revision 3', advanced: true },
    { name: 'host still has Mine at revision 2' },
    { name: 'an equal confirmation pauses mutations until Retry is acknowledged', replay: 'success' },
    { name: 'a failed Retry retains the exact request for another click', replay: 'failure' },
    { name: 'switching profiles cancels Retry and ignores its late acknowledgement', replay: 'profile-switch' },
  ]
  for (const { name, advanced, replay } of cases) {
    await t.test(name, { timeout: 10000 }, async (t) => {
      const host = await createRoutedPreview(t, { initialDraftRevision: 0 })
      const posted = []
      const statuses = []
      const delivery = Promise.withResolvers()
      const replayDelivery = Promise.withResolvers()
      const replayResponse = Promise.withResolvers()
      let reread = Promise.withResolvers()
      const h = host.window({ intercept: async (request, send) => {
        if (request.path === organizePaths.draft) {
          posted.push(request.body)
          if (posted.length === 1) {
            await delivery.promise
            if (replay) throw new Error('fixture delivery failed')
          } else if (replay && posted.length === 2) {
            await replayDelivery.promise
            if (replay === 'failure') throw new Error('fixture replay failed')
          }
          const response = await send()
          statuses.push(response.status)
          replayResponse.resolve()
          return response
        }
        const response = await send()
        if (posted.length && request.path === organizePaths.result) reread.resolve()
        return response
      } })
      t.after(() => {
        delivery.resolve()
        replayDelivery.resolve()
      })
      const writer = host.window()
      await openAndRefresh(h)
      const ready = await waitForController(h, (snapshot) => snapshot.canClaimEditor)
      assert.equal(await h.run.claimEditor(), true)
      assert.equal(h.run.renameGroup('n1', 'Mine'), true)
      const { profileId, runId, hostEpoch } = ready.run
      const identity = { profileId, runId, hostEpoch, planId: ready.plan.planId }
      const write = (draftRevision, name) => writer.api.organizeDraft({ ...identity, draftRevision, edits: renameEdits(name) })
      const observeConflict = async (revision) => {
        h.run.retryObservation()
        const snapshot = await waitForController(h, ({ draftStatus }) =>
          draftStatus?.authority?.draftRevision === revision)
        assert.equal(snapshot.draftStatus.kind, 'conflict')
        assert.equal(snapshot.preview.groups[0].name, 'Mine')
        assert.equal(snapshot.canApply, false)
        return snapshot
      }

      assert.equal((await write(0, 'Theirs')).draftRevision, 1)
      await observeConflict(1)
      assert.equal((await write(1, 'Mine')).draftRevision, 2)
      const shown = await observeConflict(2)
      const draftButton = (action) => findTestButton(
        OrganizeDialog({ controller: h.run, store: h.store.getSnapshot() }), `session-groups-organize-draft-${action}`)
      const button = draftButton('keep-local')
      assert.ok(button)
      assert.equal(button.disabled, false)
      if (advanced) assert.equal((await write(2, 'Newer')).draftRevision, 3)
      const before = host.readRecovery()
      assert.equal(h.run.getSnapshot().draftStatus.authority, shown.draftStatus.authority)

      const keeping = button.onClick()
      await settleRun()
      if (advanced) {
        delivery.resolve()
        assert.equal(await keeping, false, 'a stale rendered choice must report the Draft conflict')
      }
      assert.deepEqual(posted, [{ protocol: ORGANIZE_PROTOCOL, ...identity, draftRevision: 2, edits: renameEdits('Mine') }])
      if (!advanced) {
        h.run.retryObservation()
        await reread.promise
        await settleRun()
        assert.equal(h.run.getSnapshot().draftStatus.kind, 'saving', 'the old equal Result cannot settle the POST')
        assert.equal(h.run.getSnapshot().canApply, false)
        reread = Promise.withResolvers()
        delivery.resolve()
        assert.equal(await keeping, !replay)
        if (replay) {
          await reread.promise
          await settleRun()
          assert.equal(h.run.getSnapshot().draftStatus.kind, 'error')
          assert.equal(h.run.getSnapshot().canApply, false)
          h.undo.capture({ profileId, beforeDoc: { ...h.store.getSnapshot().doc, revision: 0 },
            beforeRevision: 0, afterRevision: 1 })
          h.run.retryObservation()
          assert.equal(h.run.getSnapshot().undo.available, true)
          const retryButton = draftButton('retry')
          assert.ok(retryButton)
          assert.equal(retryButton.disabled, false)
          const snapshots = []
          let racedApply
          const unsubscribe = h.run.subscribe((snapshot) => {
            snapshots.push(snapshot)
            if (snapshot.canApply && !racedApply) racedApply = h.run.apply()
          })
          const claiming = h.run.claimEditor()
          reread = Promise.withResolvers()
          const retrying = retryButton.onClick()
          h.run.retryObservation()
          await reread.promise
          await settleRun()
          assert.ok(snapshots.length > 0)
          assert.deepEqual([...new Set(snapshots.map(({ draftStatus }) => draftStatus.kind))], ['saving'])
          assert.ok(snapshots.every(({ canApply, canEdit, canClaimEditor, stopAction, undo }) =>
            !canApply && !canEdit && !canClaimEditor && stopAction === null && !undo.available))
          assert.equal(racedApply, undefined, 'a synchronous subscriber must not be authorized to Apply')
          assert.equal(await claiming, false)
          assert.equal(h.lock.mine, true, 'a claim finishing during Retry must keep the existing editor lock')
          assert.equal(await h.run.apply(), false)
          assert.equal(await h.run.undo(), false)
          assert.equal(h.run.requestStop(), false)
          assert.equal(await retryButton.onClick(), false, 'the old Retry button cannot send a concurrent POST')
          assert.deepEqual(posted, [posted[0], posted[0]])
          unsubscribe()
          assert.deepEqual(host.requests.filter(({ path, body }) => body &&
            (path === organizePaths.apply || path === organizePaths.stop)), [])

          if (replay === 'profile-switch') {
            h.store.dispatch('load-success', { doc: h.store.getSnapshot().doc, revision: 1, profileId: 'work' })
            assert.equal(await retrying, false)
            replayDelivery.resolve()
            await replayResponse.promise
            await settleRun()
            const current = h.run.getSnapshot()
            assert.equal(current.profileId, 'work')
            assert.equal(current.state, 'idle')
            assert.equal(current.draftStatus, null)
            assert.equal(current.canApply, false)
            assert.equal(h.lock.mine, false)
            assert.equal(posted.length, 2)
            assert.deepEqual(statuses, [200])
            await host.assertNoWrites(h)
            return
          }

          replayDelivery.resolve()
          assert.equal(await retrying, replay === 'success')
          if (replay === 'failure') {
            assert.equal(h.run.getSnapshot().draftStatus.kind, 'error')
            assert.equal(h.run.getSnapshot().canApply, false)
            assert.equal(await draftButton('retry').onClick(), true)
            assert.deepEqual(posted, [posted[0], posted[0], posted[0]])
          }
          assert.equal(h.run.getSnapshot().canApply, true)
          assert.equal(h.run.getSnapshot().undo.available, true)
        }
      }
      assert.deepEqual(statuses, [advanced ? 409 : 200])
      assert.deepEqual(host.readRecovery(), before, 'the first click did not replace the saved record')

      if (advanced) {
        await observeConflict(3)
        assert.equal(await button.onClick(), false, 'the old rendered choice is spent')
        assert.equal(posted.length, 1)
        assert.equal(await draftButton('keep-local').onClick(), true)
        assert.deepEqual(posted.map(({ draftRevision }) => draftRevision), [2, 3])
      } else {
        assert.equal(h.run.getSnapshot().draftStatus.draftRevision, 2)
        assert.equal(h.run.deferPreview(), true)
        assert.equal(h.run.getSnapshot().open, false)
        const expectedPosts = replay === 'failure' ? 3 : replay === 'success' ? 2 : 1
        assert.equal(posted.length, expectedPosts, 'a normal no-change flush sends no Draft POST')
        assert.deepEqual(host.readRecovery(), before)
        assert.equal(h.run.open(), true)
      }
      const saved = await waitForController(h, ({ draftStatus }) =>
        draftStatus?.kind === 'saved' && draftStatus.draftRevision === (advanced ? 4 : 2))
      assert.equal(saved.preview.groups[0].name, 'Mine')
      await host.assertNoWrites(h)
    })
  }
})

test('explicit Draft Retry owns the exact replay and queued save as one transaction', async (t) => {
  const { OrganizeDialog } = await loadOrganizeDialog()
  for (const outcome of ['success', 'network failure', 'conflict', 'timeout', 'profile change', 'host change']) {
    await t.test(outcome, { timeout: 10000 }, async (t) => {
      const deadlines = new Set()
      const h = createHarness({ api: { planId: 'plan-1' }, timers: {
        setTimeout(callback, ms) {
          if (ms !== 15000) return
          deadlines.add(callback)
          return callback
        },
        clearTimeout: (callback) => deadlines.delete(callback),
      } })
      t.after(() => h.run.dispose())
      const button = (id) => findTestButton(
        OrganizeDialog({ controller: h.run, store: h.store.getSnapshot(), renderTitlebar: (_title, close) => close }),
        `session-groups-organize-${id}`)
      const posts = () => h.api.calls.filter(({ name }) => name === 'draft').map(({ payload }) => payload)
      const noWrites = () => {
        assert.deepEqual(applyPosts(h), [])
        assert.deepEqual(stopPosts(h), [])
        assert.deepEqual(h.api.hostWrites, [])
        assert.equal(h.calls.commit, 0)
      }
      const locked = ({ canApply, canEdit, canClaimEditor, canDismiss, stopAction, cancelPrompt, undo, draftStatus }) =>
        !canApply && !canEdit && !canClaimEditor && !canDismiss && stopAction === null && cancelPrompt === false &&
        !undo.available && undo.reason === 'pending' && draftStatus?.kind === 'saving'
      const success = (revision, name) => {
        const edits = renameEdits(name)
        h.api.setDraft(revision, edits)
        return { ok: true, status: 200, draftRevision: revision, edits }
      }
      const network = { ok: false, code: 'network' }
      await startQuick(h)
      assert.equal(await h.run.claimEditor(), true)
      await waitForController(h, (snapshot) => snapshot.stopAction === 'release')
      const staleDismiss = button('request-close')
      assert.ok(staleDismiss)
      assert.equal(h.run.renameGroup('n1', 'Mine'), true)
      for (const [revision, name] of [[1, 'Theirs'], [2, 'Mine']]) {
        h.api.setDraft(revision, renameEdits(name))
        h.run.retryObservation()
        await waitForController(h, ({ draftStatus }) => draftStatus?.authority?.draftRevision === revision)
      }
      h.api.handlers.draft = () => network
      assert.equal(await button('draft-keep-local').onClick(), false)
      assert.equal(h.run.getSnapshot().draftStatus.kind, 'error')
      assert.equal(h.run.renameGroup('n1', 'Later'), true)
      h.undo.capture({ profileId: 'default', beforeDoc: { ...baseDoc(), revision: 4 }, beforeRevision: 4, afterRevision: 5 })
      const originalUndo = h.undo.getSnapshot()
      h.run.retryObservation()
      assert.equal(h.run.getSnapshot().undo.available, true)

      const retry = button('draft-retry')
      assert.equal(retry.disabled, false)
      const staleLater = button('later')
      const staleApply = button('apply')
      const replay = Promise.withResolvers()
      const queued = Promise.withResolvers()
      const queuedStarted = Promise.withResolvers()
      t.after(() => { replay.resolve(network); queued.resolve(network) })
      h.api.handlers.draft = (input) => {
        if (posts().length === 2) return replay.promise
        queuedStarted.resolve(input)
        return queued.promise
      }
      const snapshots = []
      let settling = false
      let racedApply
      const unsubscribe = h.run.subscribe((snapshot) => {
        snapshots.push(snapshot)
        if (!settling && snapshot.canApply && racedApply === undefined) {
          racedApply = button('apply').onClick()
        }
      })
      t.after(unsubscribe)
      const assertCallbacksBlocked = async () => {
        assert.equal(await staleApply.onClick(), false)
        assert.equal(await staleLater.onClick(), false)
        assert.equal(await staleDismiss.onClick(), false)
        assert.equal(await h.run.requestClose(), false)
        assert.equal(await h.run.requestStop(), false)
        assert.equal(await h.run.undo(), false)
        assert.equal(h.run.renameGroup('n1', 'Racing edit'), false)
        assert.equal(await h.run.claimEditor(), false)
        assert.equal(await retry.onClick(), false)
      }
      const retrying = retry.onClick()
      h.run.retryObservation()
      await settleRun()
      assert.deepEqual(posts(), [posts()[0], posts()[0]])
      assert.deepEqual(posts()[0].edits, renameEdits('Mine'))
      assert.equal(posts()[0].draftRevision, 2)
      replay.resolve(success(2, 'Mine'))
      const next = await Promise.race([queuedStarted.promise, retrying])
      assert.ok(snapshots.length > 1)
      assert.ok(snapshots.every(locked), 'every snapshot through the second POST must keep the Retry guard')
      assert.equal(racedApply, undefined)
      assert.deepEqual(next, { ...posts()[0], edits: renameEdits('Later') })
      await assertCallbacksBlocked()
      assert.deepEqual(posts(), [posts()[0], posts()[0], next])
      assert.equal(h.lock.mine, true)
      assert.deepEqual(h.undo.getSnapshot(), originalUndo)
      noWrites()

      settling = true
      if (outcome === 'profile change') {
        h.store.dispatch('load-success', { doc: baseDoc(), revision: 5, profileId: 'work' })
        assert.equal(await retrying, false)
        assert.equal(h.run.getSnapshot().profileId, 'work')
        assert.equal(h.run.getSnapshot().draftStatus, null)
        assert.equal(h.lock.mine, false)

        // Return to the same preview under a new profile epoch and start a new Retry.
        h.store.dispatch('load-success', { doc: baseDoc(), revision: 5, profileId: 'default' })
        h.api.handlers.draft = () => network
        await openAndRefresh(h)
        await waitForController(h, (snapshot) => snapshot.canClaimEditor)
        assert.equal(await h.run.claimEditor(), true)
        assert.equal(h.run.renameGroup('n1', 'New owner'), true)
        assert.equal(h.run.deferPreview(), true)
        assert.equal(await confirmCurrentPrompt(h.run), false)
        const newReply = Promise.withResolvers()
        t.after(() => newReply.resolve(network))
        h.api.handlers.draft = () => newReply.promise
        const newRetry = button('draft-retry')
        const beforeStale = posts()
        assert.equal(await retry.onClick(), false, 'returning to the same profile does not revive its old Retry')
        assert.deepEqual(posts(), beforeStale)
        const saving = newRetry.onClick()
        await settleRun()
        const beforeLateAck = h.run.getSnapshot()
        assert.ok(locked(beforeLateAck))
        const postsBeforeLateAck = posts()
        queued.resolve({ ok: true, status: 200, draftRevision: 3, edits: renameEdits('Later') })
        await settleRun()
        assert.equal(h.run.getSnapshot(), beforeLateAck, 'the old reply cannot publish or unlock the new owner')
        assert.equal(await newRetry.onClick(), false)
        assert.equal(await h.run.apply(), false)
        assert.deepEqual(posts(), postsBeforeLateAck)
        newReply.resolve(success(3, 'New owner'))
        assert.equal(await saving, true)
        assert.equal(h.run.getSnapshot().preview.groups[0].name, 'New owner')
      } else if (outcome === 'host change') {
        h.api.setHostEpoch('replacement-host')
        h.api.setDraft(3, renameEdits('Recovered'))
        h.run.retryObservation()
        assert.equal(await retrying, false)
        const recovered = await waitForController(h, ({ draftStatus }) => draftStatus?.authorityReady)
        assert.deepEqual(recovered.draftStatus.authority, { hostEpoch: 'replacement-host', draftRevision: 3 })
        assert.equal(recovered.preview.groups[0].name, 'Later')
        assert.equal(recovered.canApply, false)
        queued.resolve({ ok: false, status: 409, code: 'organize-draft-conflict', draftRevision: 4 })
        await settleRun()
        assert.equal(h.run.getSnapshot(), recovered, 'the retired host response cannot change current authority')
        assert.equal(button('draft-use-saved').onClick(), true)
        assert.equal(h.run.getSnapshot().preview.groups[0].name, 'Recovered')
        assert.deepEqual(posts(), [posts()[0], posts()[0], next])
      } else {
        if (outcome === 'success') queued.resolve(success(3, 'Later'))
        else if (outcome === 'conflict') {
          h.api.setDraft(3, renameEdits('Remote'))
          queued.resolve({ ok: false, status: 409, code: 'organize-draft-conflict', draftRevision: 3 })
        } else if (outcome === 'timeout') {
          assert.equal(deadlines.size, 1, 'only the current Draft ACK deadline is active')
          const [expire] = deadlines
          expire()
        } else queued.resolve(network)
        assert.equal(await retrying, outcome === 'success')
        const finalKind = outcome === 'success' ? 'saved' : outcome === 'conflict' ? 'conflict' : 'error'
        const final = snapshots.findIndex(({ draftStatus }) => draftStatus?.kind === finalKind)
        assert.ok(final > 0)
        assert.ok(snapshots.slice(0, final).every(locked), 'the final POST acknowledgement must hand off to Retry completion')
        assert.ok(snapshots.slice(final).every(({ draftStatus }) => draftStatus?.kind === finalKind))
        unsubscribe()
        const current = h.run.getSnapshot()
        assert.equal(current.preview.groups[0].name, 'Later')
        assert.equal(current.canApply, outcome === 'success')
        assert.equal(current.undo.available, true)
        assert.deepEqual(h.undo.getSnapshot(), originalUndo)
        if (outcome === 'timeout') {
          assert.equal(deadlines.size, 0)
          await settleRun()
          const timedOut = h.run.getSnapshot()
          assert.equal(timedOut.draftStatus.code, 'network')
          queued.resolve({ ok: false, status: 409, code: 'organize-draft-conflict', draftRevision: 3 })
          await settleRun()
          assert.equal(h.run.getSnapshot(), timedOut, 'the timed out flight ignores its late conflict')
        }
        if (outcome === 'network failure' || outcome === 'timeout') {
          const delivery = Promise.withResolvers()
          t.after(() => delivery.resolve(network))
          h.api.handlers.draft = (input) => {
            h.api.setDraft(3, input.edits)
            return delivery.promise
          }
          const replaying = button('draft-retry').onClick()
          h.run.retryObservation()
          const matching = await waitForController(h, ({ draftStatus }) => draftStatus?.draftRevision === 3)
          assert.ok(locked(matching), 'a matching Result cannot settle the exact replay with different starting edits')
          delivery.resolve(success(3, 'Later'))
          assert.equal(await replaying, true)
          assert.deepEqual(posts(), [posts()[0], posts()[0], next, next])
          assert.equal(h.run.getSnapshot().draftStatus.draftRevision, 3)
        }
        if (outcome === 'conflict') {
          const conflict = await waitForController(h, ({ draftStatus }) => draftStatus?.authorityReady)
          assert.deepEqual(conflict.draftStatus.authority, { hostEpoch: 'host-fixture', draftRevision: 3 })
          assert.equal(button('draft-use-saved').onClick(), true)
          assert.equal(h.run.getSnapshot().preview.groups[0].name, 'Remote')
          assert.equal(posts().length, 3)
        }
      }
      assert.equal(h.run.getSnapshot().draftStatus.kind, 'saved')
      assert.equal(h.run.getSnapshot().canApply, true)
      assert.equal(h.run.getSnapshot().stopAction, 'release')
      assert.equal(h.lock.mine, true)
      noWrites()
    })
  }
})

test('a matching read from another window cannot settle a queued explicit Draft Retry save', { timeout: 10000 }, async (t) => {
  const { OrganizeDialog } = await loadOrganizeDialog()
  const host = await createRoutedPreview(t, { initialDraftRevision: 0 })
  const posted = []
  const queued = Promise.withResolvers()
  const sendQueued = Promise.withResolvers()
  const conflictReceived = Promise.withResolvers()
  const deliverConflict = Promise.withResolvers()
  t.after(() => { sendQueued.resolve(); deliverConflict.resolve() })
  const h = host.window({ intercept: async (request, send) => {
    if (request.path !== organizePaths.draft) return send()
    posted.push(request.body)
    if (posted.length === 1) throw new TypeError('initial Draft transport failed')
    if (posted.length !== 3) return send()
    queued.resolve()
    await sendQueued.promise
    const reply = await send()
    conflictReceived.resolve({ status: reply.status, body: await reply.clone().json() })
    await deliverConflict.promise
    return reply
  } })
  const writer = host.window()
  const button = (id) => findTestButton(
    OrganizeDialog({ controller: h.run, store: h.store.getSnapshot() }), `session-groups-organize-${id}`)

  await openAndRefresh(h)
  const ready = await waitForController(h, ({ canClaimEditor }) => canClaimEditor)
  assert.equal(await h.run.claimEditor(), true)
  assert.equal(h.run.renameGroup('n1', 'Earlier Mine'), true)
  const { profileId, runId, hostEpoch } = ready.run
  const identity = { profileId, runId, hostEpoch, planId: ready.plan.planId }
  const write = async (revision, name) => {
    const result = await writer.api.organizeDraft({ ...identity, draftRevision: revision, edits: renameEdits(name) })
    assert.equal(result.status, 200)
    assert.equal(result.draftRevision, revision + 1)
  }
  const observe = (revision) => {
    h.run.retryObservation()
    return waitForController(h, ({ draftStatus }) => draftStatus?.draftRevision === revision)
  }
  await write(0, 'Theirs')
  await observe(1)
  await write(1, 'Earlier Mine')
  assert.equal((await observe(2)).draftStatus.authorityReady, true)
  assert.equal(await button('draft-keep-local').onClick(), false)
  assert.equal(h.run.getSnapshot().draftStatus.kind, 'error')
  assert.equal(h.run.renameGroup('n1', 'Mine'), true)
  h.undo.capture({ profileId, beforeDoc: { ...baseDoc(), revision: 0 }, beforeRevision: 0, afterRevision: 1 })
  h.run.retryObservation()
  assert.equal(h.run.getSnapshot().undo.available, true)

  const retry = button('draft-retry')
  const apply = button('apply')
  const later = button('later')
  assert.equal(retry.disabled, false)
  const snapshots = []
  t.after(h.run.subscribe((snapshot) => snapshots.push(snapshot)))
  let outcome
  const retrying = retry.onClick().then((result) => { outcome = result; return result })
  await Promise.race([queued.promise, retrying])
  assert.deepEqual(posted, [posted[0], posted[0], { ...posted[0], edits: renameEdits('Mine') }])
  assert.equal(posted[2].draftRevision, 2)
  await write(2, 'Remote')
  sendQueued.resolve()
  const rejected = await conflictReceived.promise
  assert.equal(rejected.status, 409)
  assert.equal(rejected.body.code, 'organize-draft-conflict')
  assert.equal(rejected.body.draftRevision, 3)
  await write(3, 'Mine')
  const equal = await observe(4)

  assert.equal(equal.draftStatus.kind, 'saving')
  assert.equal(equal.preview.groups[0].name, 'Mine')
  assert.equal(outcome, undefined)
  assert.equal(await retry.onClick(), false)
  assert.equal(await apply.onClick(), false)
  assert.equal(await later.onClick(), false)
  assert.equal(await h.run.undo(), false)
  assert.equal(h.run.requestDismiss(), false)

  deliverConflict.resolve()
  assert.equal(await retrying, false)
  const conflict = await waitForController(h, ({ draftStatus }) => draftStatus?.authorityReady)
  assert.deepEqual(conflict.draftStatus.authority, { hostEpoch, draftRevision: 4 })
  assert.equal(conflict.draftStatus.kind, 'conflict')
  assert.equal(conflict.preview.groups[0].name, 'Mine')
  assert.equal(conflict.undo.available, true)
  const terminal = snapshots.findIndex(({ draftStatus }) => draftStatus?.kind === 'conflict')
  assert.ok(terminal > 0)
  assert.ok(snapshots.slice(0, terminal).every(({ draftStatus, canEdit, canClaimEditor, canDismiss, stopAction, undo }) =>
    draftStatus?.kind === 'saving' && !canEdit && !canClaimEditor && !canDismiss && stopAction === null && undo.reason === 'pending'))
  assert.ok(snapshots.slice(terminal).every(({ draftStatus }) => draftStatus?.kind === 'conflict'))
  assert.ok(snapshots.every(({ canApply }) => !canApply))

  await write(4, 'Newest')
  const updated = await observe(5)
  assert.deepEqual(updated.draftStatus.authority, { hostEpoch, draftRevision: 5 })
  assert.equal(updated.preview.groups[0].name, 'Mine', 'a later divergent read proves the local draft was retained')
  assert.equal(posted.length, 3)
  assert.deepEqual(host.requests.filter(({ path, body }) => body && [organizePaths.apply, organizePaths.stop].includes(path)), [])
  await host.assertNoWrites(h, writer)
})

test('rendered Draft Retry respects a previously started strict Undo', async (t) => {
  const { OrganizeDialog } = await loadOrganizeDialog()
  for (const accepted of [false, true]) {
    await t.test(accepted ? 'late Undo acceptance' : 'late Undo rejection', { timeout: 10000 }, async (t) => {
      const entered = Promise.withResolvers()
      const reply = Promise.withResolvers()
      const h = createHarness({ commit: (store) => createOptimisticQueue({
        store,
        commit: (doc, revision, profileId, options) => {
          entered.resolve({ doc, revision, profileId, options })
          return reply.promise
        },
      }).commitStrict })
      const rejected = { ok: false, code: 'fence-unavailable', commitEnvelope: 'fence-unavailable' }
      t.after(() => { reply.resolve(rejected); h.run.dispose() })
      const retryButton = () => findTestButton(OrganizeDialog({ controller: h.run, store: h.store.getSnapshot() }),
        'session-groups-organize-draft-retry')
      const posts = () => h.api.calls.filter(({ name }) => name === 'draft').map(({ payload }) => payload)

      await startQuick(h)
      assert.equal(h.run.renameGroup('n1', 'Mine'), true)
      h.api.handlers.draft = () => ({ ok: false, code: 'network' })
      assert.equal(h.run.deferPreview(), true)
      assert.equal(await confirmCurrentPrompt(h.run), false)
      const failed = posts()
      assert.equal(failed.length, 1)
      h.api.handlers.draft = null
      const beforeDoc = { ...baseDoc(), revision: 4 }
      h.undo.capture({ profileId: 'default', beforeDoc, beforeRevision: 4, afterRevision: 5 })
      h.run.retryObservation()
      const retry = retryButton()
      assert.equal(retry.disabled, false)

      const undoing = h.run.undo()
      const request = await Promise.race([entered.promise, undoing])
      assert.deepEqual(request, { doc: beforeDoc, revision: 5, profileId: 'default', options: { strictEnvelope: true } })
      assert.deepEqual(h.run.getSnapshot().undo, { available: false, reason: 'pending' })
      const pending = retryButton()
      assert.equal(await retry.onClick(), false, 'a stale enabled button rechecks pending Undo')
      assert.equal(pending.disabled, true)
      assert.equal(await pending.onClick(), false, 'the controller also rejects the disabled button callback')
      assert.deepEqual(posts(), failed)

      const doc = { ...beforeDoc, revision: 6 }
      reply.resolve(accepted ? { ok: true, commitEnvelope: 'accepted', profileId: 'default', revision: 6, doc } : rejected)
      assert.equal(await undoing, accepted)
      assert.equal(h.run.getSnapshot().preview.groups[0].name, 'Mine')
      assert.equal(h.run.getSnapshot().draftStatus.kind, 'error')
      assert.deepEqual(posts(), failed, 'Undo completion never schedules a Draft Retry')
      if (accepted) {
        assert.deepEqual(h.store.getSnapshot().doc, doc)
        assert.equal(await retryButton().onClick(), false, 'the previous Draft baseline is stale')
        assert.deepEqual(posts(), failed)
      } else {
        const current = retryButton()
        assert.equal(current.disabled, false)
        assert.equal(await current.onClick(), true)
        assert.deepEqual(posts(), [failed[0], failed[0]])
        assert.equal(h.run.getSnapshot().draftStatus.kind, 'saved')
        assert.equal(h.run.getSnapshot().canApply, true)
        assert.equal(h.run.getSnapshot().undo.available, true)
      }
      assert.deepEqual(applyPosts(h), [])
      assert.deepEqual(stopPosts(h), [])
      assert.deepEqual(h.api.hostWrites, [])
    })
  }
})
