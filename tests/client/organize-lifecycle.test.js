// tests/client/organize-lifecycle.test.js
//
// Smart Organize long-run lifecycle: cancel, detach, close, unknown-state discard and R6 release authority.

import test from 'node:test'
import assert from 'node:assert/strict'
import { createApi, ORGANIZE_PROTOCOL } from '../../src/client/api.js'
import { createOrganizeRunCoordinator } from '../../src/host/organize-run-coordinator.js'
import { organizePaths } from '../host/helpers.js'
import {
  NOW,
  baseDoc,
  planGroups,
  okEstimate,
  okPlan,
  settleRun,
  envelope,
  emptyEdits,
  digestDoc,
  makeRunStatus,
  createHarness,
  skipFirstUse,
  openAndRefresh,
  estimateForConfirmation,
  startQuick,
  confirmCurrentPrompt,
  renameEdits,
  applyPosts,
  waitForController,
  createRoutedPreview,
  findTestButton,
  loadOrganizeDialog,
  stopPosts,
  receiptFor,
} from './organize-test-helpers.js'

test('closing a preview detaches, and only explicit discard releases it', async () => {
  const h = createHarness()
  await startQuick(h)
  assert.equal(h.run.requestClose(), true)
  assert.equal(h.api.calls.some((call) => call.name === 'stop'), false)
  assert.equal(h.lock.calls.releases, 1)
  assert.equal(h.run.open(), true)
  await settleRun()
  assert.equal(h.run.getSnapshot().state, 'ready')
  assert.equal(h.run.requestStop(), true)
  assert.equal(h.run.getSnapshot().cancelPrompt, 'release')
  const firstPrompt = h.run.getSnapshot().cancelPromptToken
  assert.equal(h.run.dismissCancel(firstPrompt), true)
  assert.equal(h.api.calls.some((call) => call.name === 'stop'), false)
  assert.equal(h.run.requestStop(), true)
  assert.equal(await h.run.confirmCancel(firstPrompt), false)
  assert.equal(h.run.dismissCancel(firstPrompt), false)
  assert.equal(h.run.getSnapshot().cancelPrompt, 'release')
  assert.equal(h.api.calls.some((call) => call.name === 'stop'), false)
  assert.equal(await confirmCurrentPrompt(h.run), true)
  await settleRun()
  assert.equal(h.run.getSnapshot().open, false)
  assert.deepEqual(h.api.calls.find((call) => call.name === 'stop').payload, { profileId: 'default', runId: 'orgRun-1', hostEpoch: 'host-fixture', action: 'release', planId: 'plan-1', draftRevision: 0, applyRevision: 0, expectedState: 'ready' })
  assert.equal(h.calls.commit, 0)
})

test('a release prompt expires across a profile round trip even if the same preview returns', async (t) => {
  const h = createHarness()
  t.after(() => h.run.dispose())
  await startQuick(h)
  assert.equal(h.run.requestStop(), true)
  const original = h.run.getSnapshot().cancelPromptToken
  h.store.dispatch('load-success', { doc: baseDoc(), revision: 5, profileId: 'work' })
  h.store.dispatch('load-success', { doc: baseDoc(), revision: 5, profileId: 'default' })
  await openAndRefresh(h)
  assert.equal(h.run.requestStop(), true)
  assert.equal(await h.run.confirmCancel(original), false)
  assert.equal(h.api.calls.some(({ name }) => name === 'stop'), false)
  assert.equal(await confirmCurrentPrompt(h.run), true)
})

test('closing during estimate detaches and fences a late admission ticket', async () => {
  let resolveEstimate
  const harness = createHarness({ api: { estimate: () => new Promise((resolve) => { resolveEstimate = resolve }) } })
  skipFirstUse(harness)
  await openAndRefresh(harness)
  const starting = harness.run.start()
  await settleRun()
  assert.equal(harness.run.getSnapshot().state, 'estimating')
  assert.equal(harness.run.requestClose(), true)
  resolveEstimate(okEstimate())
  assert.equal(await starting, false)
  assert.equal(harness.api.calls.some((call) => call.name === 'start' || call.name === 'stop'), false)
  assert.equal(harness.lock.calls.releases, 1)
})

test('release losing the expiry race unlocks the UI and preserves the actual terminal state', async () => {
  let finishStop
  const h = createHarness({ api: { stop: () => new Promise((resolve) => { finishStop = resolve }) } })
  await startQuick(h)
  const target = h.run.getSnapshot().run
  assert.equal(h.run.requestDismiss(), true)
  assert.equal(h.run.getSnapshot().cancelPrompt, 'release')
  assert.equal(await h.run.apply(), false)
  const promptToken = h.run.getSnapshot().cancelPromptToken
  const stopping = h.run.confirmCancel(promptToken)
  assert.equal(h.run.getSnapshot().stopPending, 'release')
  assert.equal(await h.run.confirmCancel(promptToken), false)
  assert.equal(await h.run.apply(), false)
  finishStop({ ok: true, status: 200, run: makeRunStatus(target, 'expired', target.seq + 1) })
  assert.equal(await stopping, false)
  assert.equal(h.run.getSnapshot().stopPending, null)
  assert.equal(h.run.getSnapshot().state, 'expired')
  assert.deepEqual(h.run.getSnapshot().stopError, { code: 'expired', key: 'organize.run.releaseFailed' })
  assert.equal(h.run.getSnapshot().open, true)
  assert.equal(h.run.requestDismiss(), true)
  assert.equal(h.calls.commit, 0)
  assert.equal(h.api.calls.filter(({ name }) => name === 'stop').length, 1)
})

test('a stop response for another host epoch cannot close the preview', async () => {
  const h = createHarness({ api: { stop: (input) => ({
    ok: true, status: 200, run: { ...makeRunStatus(input, 'closed', 99), hostEpoch: 'old-host' },
  }) } })
  await startQuick(h)
  // Keep the authoritative status in the current epoch regardless of the POST reply.
  const target = h.run.getSnapshot().run
  h.api.organizeRunStatus = async () => envelope(target)
  h.run.requestDismiss()
  assert.equal(await confirmCurrentPrompt(h.run), false)
  await settleRun()
  assert.equal(h.run.getSnapshot().open, true)
  assert.equal(h.run.getSnapshot().state, 'ready')
  assert.equal(h.run.getSnapshot().stopPending, 'release')
  assert.equal(h.run.getSnapshot().canApply, false)
  assert.deepEqual(h.run.getSnapshot().stopError, { code: 'organize-run-changed', key: 'organize.run.releaseFailed' })
  assert.equal(h.run.requestClose(), true, 'the explicit close still detaches')
  assert.equal(h.run.getSnapshot().open, false)
})

test('only an authoritative restart interruption retires a pending cancel before its late reply', async () => {
  let now = NOW
  let poll
  const stop = Promise.withResolvers()
  const h = createHarness({ api: { runState: 'running', stop: () => stop.promise }, now: () => now, timers: {
    setTimeout(fn) { poll = fn; return fn }, clearTimeout() {},
  } })
  await startQuick(h)
  const target = h.run.getSnapshot().run
  const interrupted = { ...makeRunStatus(target, 'interrupted', 0), hostEpoch: 'restarted-host' }
  assert.equal(h.run.requestDismiss(), true)
  const stopping = confirmCurrentPrompt(h.run)

  let status
  h.api.organizeRunStatus = async () => envelope(status)
  const receiveStatus = async (run) => {
    status = run
    now += 10000
    poll()
    await settleRun()
  }
  for (const run of [null, { ...interrupted, progress: null }, { ...interrupted, runId: 'another-run' }]) {
    await receiveStatus(run)
    assert.equal(h.run.getSnapshot().run, target)
    assert.equal(h.run.getSnapshot().stopPending, 'cancel')
    assert.equal(h.run.getSnapshot().canAdjust, false)
  }

  await receiveStatus(interrupted)
  const snapshot = h.run.getSnapshot()
  assert.equal(snapshot.run, interrupted)
  assert.equal(snapshot.state, 'interrupted')
  assert.equal(snapshot.stopPending, null)
  assert.equal(snapshot.connection, 'connected')
  assert.equal(snapshot.open, true)
  assert.equal(snapshot.canAdjust, true)
  assert.equal(snapshot.canStart, true)

  stop.resolve({ ok: true, status: 200, run: makeRunStatus(target, 'cancelled', target.seq + 1) })
  assert.equal(await stopping, false)
  assert.equal(h.run.getSnapshot(), snapshot)
})

test('unusable stop responses keep the preview fenced until a matching terminal status arrives', async (t) => {
  const hostRejection = { ok: false, code: 'organize-run-not-found', message: 'organize-run-not-found' }
  const cases = [
    ['HTML 404', () => new Response('<h1>Not found</h1>', { status: 404, headers: { 'content-type': 'text/html' } })],
    ['JSON carried as HTML', () => new Response(JSON.stringify(hostRejection), { status: 404, headers: { 'content-type': 'text/html' } })],
    ['unknown JSON rejection', () => Response.json({ ...hostRejection, code: 'not-found' }, { status: 404 })],
    ['malformed host rejection', () => Response.json({ ...hostRejection, ok: null }, { status: 404 })],
    ['missing terminal snapshot fields', (run) => Response.json({ ok: true, protocol: ORGANIZE_PROTOCOL, run: { ...run, stage: null } })],
    ['malformed terminal progress', (run) => Response.json({ ok: true, protocol: ORGANIZE_PROTOCOL, run: { ...run, progress: true } })],
    ['malformed terminal error', (run) => Response.json({ ok: true, protocol: ORGANIZE_PROTOCOL, run: { ...run, error: false } })],
    ['verified host rejection', () => Response.json(hostRejection, { status: 404 }), true],
  ]
  for (const [name, respond, rejected = false] of cases) {
    await t.test(name, async () => {
      const h = createHarness({ api: { planId: 'plan-1' } })
      await startQuick(h)
      const target = h.run.getSnapshot().run
      const terminal = { ...target, state: 'closed', seq: target.seq + 1 }
      const status = Promise.withResolvers()
      h.api.organizeRunStatus = () => status.promise
      h.api.organizeStop = createApi({ fetchImpl: async () => respond(terminal) }).organizeStop
      assert.equal(h.run.requestDismiss(), true)
      assert.equal(await confirmCurrentPrompt(h.run), false)
      assert.equal(h.run.getSnapshot().open, true)
      assert.equal(h.run.getSnapshot().stopPending, rejected ? null : 'release')
      assert.equal(h.run.getSnapshot().canApply, rejected)
      if (!rejected) {
        assert.equal(await h.run.apply(), false)
        assert.equal(h.api.calls.some(({ name }) => name === 'apply'), false)
      }
      status.resolve(envelope(terminal))
      await settleRun()
      assert.equal(h.run.getSnapshot().open, rejected, 'only pending discard intent closes on the later terminal read')
      assert.equal(h.calls.commit, 0)
    })
  }
})

test('confirmed cancel and release use their own error key for explicit and opaque v2 failures', async (t) => {
  for (const action of ['cancel', 'release']) {
    for (const [status, code] of [[409, 'organize-run-conflict'], [503, 'organize-run-io']]) {
      await t.test(`${action} ${status}`, async (t) => {
        const h = createHarness({ api: { planId: 'plan-1', runState: action === 'cancel' ? 'running' : 'ready' } })
        t.after(() => h.run.dispose())
        await startQuick(h)
        const writes = []
        const api = createApi({ fetchImpl: async (url, init) => {
          assert.equal(new URL(url).pathname, organizePaths.cancel)
          assert.equal(init.method, 'POST')
          writes.push(JSON.parse(init.body))
          return Response.json({ ok: false, code, message: code }, { status })
        } })
        h.api.organizeStop = api.organizeStop
        assert.equal(h.run.requestDismiss(), true)
        assert.equal(h.run.getSnapshot().cancelPrompt, action)
        assert.equal(await confirmCurrentPrompt(h.run), false)
        await settleRun()
        const { open, stopPending, stopError } = h.run.getSnapshot()
        assert.equal(open, true)
        assert.equal(stopPending, status === 409 ? null : action)
        assert.deepEqual(stopError, { code, key: action === 'release' ? 'organize.run.releaseFailed' : 'organize.run.stopFailed' })
        assert.deepEqual(writes.map((write) => write.action), [action])
        assert.equal(h.calls.commit, 0)
      })
    }
  }
})

test('a cancel prompt cannot release a preview that becomes ready while it is open', async () => {
  let at = NOW
  let tick
  const h = createHarness({ api: { runState: 'running' }, now: () => at, timers: {
    setTimeout(fn) { tick = fn; return fn }, clearTimeout() {},
  } })
  await startQuick(h)
  const target = h.run.getSnapshot().run
  assert.equal(h.run.requestDismiss(), true)
  assert.equal(h.run.getSnapshot().cancelPrompt, 'cancel')
  const cancelToken = h.run.getSnapshot().cancelPromptToken
  h.api.organizeRunStatus = async () => envelope(makeRunStatus(target, 'ready', target.seq + 1))
  at += 2500
  tick()
  await settleRun()
  assert.equal(h.run.getSnapshot().state, 'ready')
  assert.equal(h.run.getSnapshot().cancelPrompt, false)
  assert.equal(await h.run.confirmCancel(cancelToken), false)
  assert.equal(h.run.requestDismiss(), true)
  assert.equal(h.run.getSnapshot().cancelPrompt, 'release')
  assert.equal(await h.run.confirmCancel(cancelToken), false)
  assert.equal(h.api.calls.some(({ name }) => name === 'stop'), false)
})

test('only authoritative ready retires an opaque cancel and allows a new release', async () => {
  let now = NOW
  let poll
  const h = createHarness({ api: { runState: 'running' }, now: () => now, timers: {
    setTimeout(fn) { poll = fn; return fn }, clearTimeout() {},
  } })
  await startQuick(h)
  const target = h.run.getSnapshot().run
  const ready = makeRunStatus(target, 'ready', target.seq + 1)
  const closed = { ...ready, state: 'closed', seq: ready.seq + 1 }
  let status = { ...ready, progress: { counts: {} } }
  const writes = []
  const api = createApi({ fetchImpl: async (url, init) => {
    if (init.method === 'GET') {
      assert.equal(new URL(url).searchParams.get('runId'), target.runId)
      return Response.json({ ok: true, protocol: ORGANIZE_PROTOCOL, run: status })
    }
    writes.push(JSON.parse(init.body).action)
    return writes.length === 1 ? new Response('<h1>Not found</h1>', { status: 404, headers: { 'content-type': 'text/html' } })
      : Response.json({ ok: true, protocol: ORGANIZE_PROTOCOL, run: closed })
  } })
  h.api.organizeRunStatus = api.organizeRunStatus
  h.api.organizeStop = api.organizeStop
  assert.equal(h.run.requestDismiss(), true)
  assert.equal(h.run.getSnapshot().cancelPrompt, 'cancel')
  assert.equal(await confirmCurrentPrompt(h.run), false)
  await settleRun()
  assert.equal(h.run.getSnapshot().run.state, 'running')
  assert.equal(h.run.getSnapshot().stopPending, 'cancel')
  assert.equal(h.run.getSnapshot().connection, 'reconnecting')
  assert.equal(h.run.requestDismiss(), false)
  assert.equal(h.api.calls.some(({ name }) => name === 'result'), false)

  status = ready
  now += 10000
  poll()
  await settleRun()
  assert.equal(h.run.getSnapshot().state, 'ready')
  assert.equal(h.run.getSnapshot().stopPending, null)
  assert.equal(h.run.getSnapshot().canApply, true)
  assert.equal(h.run.getSnapshot().open, true)
  assert.deepEqual(writes, ['cancel'])
  assert.equal(h.run.requestDismiss(), true)
  assert.equal(h.run.getSnapshot().cancelPrompt, 'release')
  assert.equal(await confirmCurrentPrompt(h.run), true)
  assert.equal(h.run.getSnapshot().open, false)
  assert.deepEqual(writes, ['cancel', 'release'])
  assert.equal(h.calls.commit, 0)
})

test('a lost stop response can be completed by polling the same run', async () => {
  const h = createHarness({ api: { runState: 'running', stop: () => ({ ok: false, code: 'network' }) } })
  await startQuick(h)
  const target = h.run.getSnapshot().run
  h.api.organizeRunStatus = async () => envelope(makeRunStatus(target, 'cancelled', target.seq + 1))
  assert.equal(h.run.requestDismiss(), true)
  await confirmCurrentPrompt(h.run)
  await settleRun()
  assert.equal(h.run.getSnapshot().open, false)
  assert.equal(h.api.calls.filter(({ name }) => name === 'stop').length, 1)
  assert.equal(h.calls.commit, 0)
})

test('a matching terminal stop reply with an error never counts as a successful discard', async () => {
  const error = { code: 'organize-run-io', stage: 'summary' }
  const h = createHarness({ api: { runState: 'running', stop: (input) => ({
    ok: true, status: 200, run: makeRunStatus(input, 'cancelled', 99, error),
  }) } })
  await startQuick(h)
  assert.equal(h.run.requestDismiss(), true)
  assert.equal(await confirmCurrentPrompt(h.run), false)
  assert.equal(h.run.getSnapshot().open, true)
  assert.equal(h.run.getSnapshot().state, 'cancelled')
  assert.equal(h.run.getSnapshot().stopPending, null)
  assert.deepEqual(h.run.getSnapshot().stopError, { code: error.code, key: 'organize.run.stopFailed' })
})

test('dirty preview deferral preserves edits on Escape and only detaches on acceptance', async () => {
  const h = createHarness()
  await startQuick(h)
  assert.equal(h.run.getSnapshot().previewDirty, false)
  assert.equal(h.run.renameGroup('n1', '   New  One   '), true)
  assert.equal(h.run.getSnapshot().previewDirty, false)
  assert.equal(h.run.renameGroup('n1', 'Custom'), true)
  assert.equal(h.run.getSnapshot().previewDirty, true)
  assert.equal(h.run.deferPreview(), true)
  assert.equal(h.run.getSnapshot().cancelPrompt, 'later')
  const firstPrompt = h.run.getSnapshot().cancelPromptToken
  assert.equal(await h.run.apply(), false)
  assert.equal(h.run.requestDismiss(), true)
  assert.equal(h.run.getSnapshot().preview.groups[0].name, 'Custom')
  assert.equal(h.run.deferPreview(), true)
  assert.equal(await h.run.confirmCancel(firstPrompt), false)
  assert.equal(h.api.calls.some(({ name }) => name === 'draft'), false)
  assert.equal(await confirmCurrentPrompt(h.run), true)
  assert.equal(h.run.getSnapshot().open, false)
  assert.equal(h.api.calls.some(({ name }) => name === 'stop'), false)
  assert.equal(h.calls.commit, 0)
  assert.equal(h.run.open(), true)
  await settleRun()
  assert.equal(h.run.getSnapshot().preview.groups[0].name, 'Custom')
})

test('closing while applying is refused and closing a done run keeps the terminal state', async () => {
  const applying = createHarness({
    api: {
      apply: () =>
        new Promise(() => {
          /* never settles */
        }),
    },
  })
  await startQuick(applying)
  void applying.run.apply()
  await settleRun()
  assert.equal(applying.run.getSnapshot().state, 'applying')
  assert.equal(applying.run.requestClose(), false)
  assert.equal(await applying.run.confirmCancel(), false, 'there is no live cancellation confirmation')
  assert.equal(applying.calls.commit, 0)

  const done = createHarness()
  await startQuick(done)
  await done.run.apply()
  assert.equal(done.run.requestClose(), true)
  assert.equal(done.run.getSnapshot().state, 'done')
  assert.equal(done.run.getSnapshot().open, false)
})

test('an authoritative unknown preview permits inspection and exact discard with no document writes', async () => {
  const h = createHarness()
  await startQuick(h)
  h.api.handlers.apply = (input) => {
    h.api.setOutcome({ attemptId: input.attemptId, applyOutcome: 'unknown' })
    h.api.setRunState('apply-unknown')
    return { ok: false, status: 409, code: 'organize-apply-unknown',
      attemptId: input.attemptId, applyOutcome: 'unknown', applyRevision: input.applyRevision }
  }
  assert.equal(await h.run.apply(), false)
  await settleRun()
  const snapshot = h.run.getSnapshot()
  assert.equal(snapshot.run.state, 'apply-unknown')
  assert.equal(snapshot.applyUnknown, true)
  assert.equal(snapshot.canRetryApply, false)
  assert.equal(snapshot.canEdit, false)
  assert.equal(snapshot.canApply, false)
  assert.equal(await h.run.checkDocument(), true)
  assert.equal(h.calls.order.filter((step) => step === 'refresh').length, 1)
  assert.equal(h.run.requestDismiss(), true)
  assert.equal(await confirmCurrentPrompt(h.run), true)
  assert.equal(h.run.getSnapshot().open, false)
  assert.equal(h.api.calls.find(({ name }) => name === 'stop').payload.expectedState, 'apply-unknown')
  assert.equal(h.calls.commit, 0)
  assert.equal(h.api.hostWrites.length, 0)
})

test('matching local Apply uncertainty can detach without translating it into a Later save', async (t) => {
  const entered = Promise.withResolvers()
  const reply = Promise.withResolvers()
  const h = createHarness({ api: { apply: () => {
    entered.resolve()
    return reply.promise
  } } })
  t.after(() => h.run.dispose())
  await startQuick(h)
  assert.equal(h.run.getSnapshot().canCloseAndKeepRun, false)
  assert.equal(h.run.requestCloseAndKeepRun(true), false)
  const applying = h.run.apply()
  await entered.promise
  assert.equal(h.run.getSnapshot().state, 'applying')
  assert.equal(h.run.requestCloseAndKeepRun(), false)
  reply.reject(new TypeError('Apply acknowledgement lost'))
  assert.equal(await applying, false)
  await settleRun()

  const { run, canCloseAndKeepRun } = h.run.getSnapshot()
  assert.equal(run.state, 'ready', 'the host has yet to confirm Unknown')
  assert.equal(canCloseAndKeepRun, true)
  assert.equal(h.run.deferPreview(), false)
  assert.equal(h.run.requestCloseAndKeepRun(true), true)
  assert.equal(h.run.getSnapshot().cancelPrompt, 'detach')
  const token = h.run.getSnapshot().cancelPromptToken
  h.run.retryObservation()
  await settleRun()
  assert.equal(h.run.getSnapshot().cancelPromptToken, token, 'equivalent status and result keep the prompt')

  h.api.setDraft(run.draftRevision + 1, emptyEdits())
  h.run.retryObservation()
  await settleRun()
  assert.equal(h.run.getSnapshot().cancelPrompt, false)
  assert.equal(h.run.getSnapshot().canCloseAndKeepRun, false, 'the guard belongs to an older draft')
  assert.equal(await h.run.confirmCancel(token), false)
  assert.equal(h.run.dismissCancel(token), false)
  assert.equal(h.run.getSnapshot().open, true)
  assert.deepEqual(h.api.calls.filter(({ name }) => ['draft', 'stop', 'apply'].includes(name)).map(({ name }) => name), ['apply'])
  assert.deepEqual(h.api.hostWrites, [])
  assert.equal(h.calls.commit, 0)
})

test('the local Unknown guard survives detach and only an exact reopened preview offers the action', async (t) => {
  const h = createHarness({ api: { apply: () => { throw new TypeError('Apply acknowledgement lost') } } })
  t.after(() => h.run.dispose())
  await startQuick(h)
  const guardKey = 'dsh-session-grove.organize.commit.v1'
  assert.equal(await h.run.apply(), false)
  await settleRun()
  const guard = h.storage.getItem(guardKey)
  assert.ok(guard)
  assert.equal(h.run.requestCloseAndKeepRun(), true)
  assert.equal(h.run.getSnapshot().open, false)
  assert.equal(h.storage.getItem(guardKey), guard)
  assert.equal(h.run.open(), true)
  await settleRun()
  assert.equal(h.run.getSnapshot().canCloseAndKeepRun, true)
  assert.equal(h.run.getSnapshot().canApply, false)
  assert.equal(h.run.requestCloseAndKeepRun(), true)
  assert.equal(h.storage.getItem(guardKey), guard)

  const { profileId, runId } = JSON.parse(guard)
  const markerOnly = createHarness({ storage: h.storage })
  t.after(() => markerOnly.run.dispose())
  h.storage.setItem(guardKey, JSON.stringify({ profileId, runId }))
  markerOnly.api.organizeRunStatus = h.api.organizeRunStatus
  markerOnly.api.organizeRunResult = h.api.organizeRunResult
  await openAndRefresh(markerOnly)
  const view = markerOnly.run.getSnapshot()
  assert.equal(view.state, 'ready')
  assert.equal(view.applyUnknown, true, 'the run marker still fences writes')
  assert.equal(view.canCloseAndKeepRun, false, 'the marker lacks an exact attempt identity')
  assert.equal(markerOnly.run.requestCloseAndKeepRun(), false)
  assert.deepEqual(h.api.calls.filter(({ name }) => ['draft', 'stop', 'apply'].includes(name)).map(({ name }) => name), ['apply'])
  assert.deepEqual(h.api.hostWrites, [])
  assert.equal(h.calls.commit, 0)
})

test('Unknown close confirmation expires on incompatible host or profile authority', async (t) => {
  const changes = {
    'attempt': (h) => h.api.setOutcome({ attemptId: 'replacement-attempt', applyOutcome: 'unknown' }),
    'draft revision': (h, run) => h.api.setDraft(run.draftRevision + 1, emptyEdits()),
    'apply revision': (h, run) => h.api.setApplyRevision(run.applyRevision + 1),
    'host epoch': (h) => h.api.setHostEpoch('replacement-host'),
    'plan': (h, _run, api) => {
      api.planId = 'replacement-plan'
      h.api.handlers.plan = () => okPlan({ planId: api.planId })
    },
    'actual applying': (h) => {
      h.api.setOutcome({ attemptId: 'in-flight', applyOutcome: 'applying' })
      h.api.setRunState('applying')
    },
    'definitive rejection': (h, run) => {
      h.api.setOutcome({ attemptId: run.attemptId, applyOutcome: 'rejected' })
      h.api.setApplyRevision(run.applyRevision + 1)
      h.api.setRunState('ready')
    },
    'profile': (h) => h.store.dispatch('load-success', { doc: baseDoc(), revision: 5, profileId: 'work' }),
  }
  for (const [label, change] of Object.entries(changes)) {
    await t.test(label, async (t) => {
      const api = { planId: 'plan-1' }
      const h = createHarness({ api })
      t.after(() => h.run.dispose())
      await startQuick(h)
      h.api.setOutcome({ attemptId: 'foreign-attempt', applyOutcome: 'unknown' })
      h.api.setRunState('apply-unknown')
      h.run.retryObservation()
      await settleRun()
      const { run } = h.run.getSnapshot()
      assert.equal(run.state, 'apply-unknown')
      assert.equal(h.run.requestCloseAndKeepRun(true), true)
      const token = h.run.getSnapshot().cancelPromptToken

      change(h, run, api)
      h.run.retryObservation()
      await settleRun()
      const current = h.run.getSnapshot()
      assert.equal(current.cancelPrompt, false)
      assert.equal(current.open, label !== 'profile')
      assert.equal(current.canCloseAndKeepRun, ['attempt', 'draft revision', 'apply revision', 'host epoch', 'plan'].includes(label))
      assert.equal(await h.run.confirmCancel(token), false)
      assert.equal(h.run.dismissCancel(token), false)
      assert.deepEqual(h.api.calls.filter(({ name }) => ['draft', 'stop', 'apply'].includes(name)), [])
      assert.deepEqual(h.api.hostWrites, [])
      assert.equal(h.calls.commit, 0)
    })
  }
})

test('dedicated Unknown close leaves an exact in-flight discard to settle', async (t) => {
  const reply = Promise.withResolvers()
  const h = createHarness({ api: { stop: () => reply.promise } })
  t.after(() => h.run.dispose())
  await startQuick(h)
  h.api.setOutcome({ attemptId: 'foreign-attempt', applyOutcome: 'unknown' })
  h.api.setRunState('apply-unknown')
  h.run.retryObservation()
  await settleRun()
  const { run } = h.run.getSnapshot()
  assert.equal(h.run.getSnapshot().canCloseAndKeepRun, true)
  assert.equal(h.run.requestDismiss(), true)
  const discard = confirmCurrentPrompt(h.run)
  assert.equal(h.run.getSnapshot().stopPending, 'release')
  assert.equal(h.run.getSnapshot().canCloseAndKeepRun, false)
  assert.equal(h.run.requestCloseAndKeepRun(true), false)
  reply.resolve(envelope({ ...run, state: 'closed', seq: run.seq + 1 }))
  assert.equal(await discard, true)
  assert.equal(h.run.getSnapshot().open, false)
  assert.deepEqual(h.api.calls.filter(({ name }) => ['draft', 'stop', 'apply'].includes(name)).map(({ name }) => name), ['stop'])
  assert.deepEqual(h.api.hostWrites, [])
  assert.equal(h.calls.commit, 0)
})

test('verified Unknown Status renders a local close independently of Result', async (t) => {
  const { OrganizeDialog } = await loadOrganizeDialog()
  for (const oldPreview of [false, true]) {
    for (const denied of [false, true]) {
      await t.test(`${oldPreview ? 'dirty old preview' : 'no preview'}, Result ${denied ? '403' : 'pending'}`, async (t) => {
        const h = createHarness({ api: { planId: 'plan-1' } })
        const resultEntered = Promise.withResolvers()
        const resultReply = Promise.withResolvers()
        t.after(() => { h.run.dispose(); resultReply.resolve(okPlan()) })
        const markUnknown = () => {
          h.api.setOutcome({ attemptId: 'foreign-attempt', applyOutcome: 'unknown' })
          h.api.setRunState('apply-unknown')
        }
        const holdResult = () => {
          h.api.handlers.plan = () => {
            resultEntered.resolve()
            return denied ? { ok: false, status: 403, code: 'forbidden' } : resultReply.promise
          }
        }
        if (oldPreview) {
          await startQuick(h)
          assert.equal(h.run.renameGroup('n1', 'Only in this window'), true)
          assert.equal(h.run.deferPreview(), true)
          holdResult()
          markUnknown()
          h.run.retryObservation()
        } else {
          holdResult()
          h.api.handlers.start = (input) => {
            markUnknown()
            return envelope(makeRunStatus(input, 'queued', 0), 202)
          }
          await startQuick(h)
        }
        await resultEntered.promise
        await settleRun()
        const snapshot = h.run.getSnapshot()
        assert.equal(snapshot.run.state, 'apply-unknown')
        assert.equal(snapshot.run.planId, 'plan-1')
        assert.equal(snapshot.error?.key ?? null, denied ? 'organize.run.statusUnavailable' : null)
        assert.equal(snapshot.cancelPrompt, false)
        assert.equal(snapshot.previewDirty, oldPreview)
        assert.equal(snapshot.canCloseAndKeepRun, true)
        assert.equal(snapshot.stopAction, null, 'Status alone cannot authorize discard')

        const button = (id) => findTestButton(OrganizeDialog({
          controller: h.run, store: h.store.getSnapshot(), renderTitlebar: (_title, close) => close,
        }), `session-groups-organize-${id}`)
        const close = button('cancel')
        assert.equal(close?.children, 'organize.run.detach')
        assert.equal(Boolean(button('request-close')), !oldPreview && denied, 'the existing generic titlebar close remains available on failure')
        const requestsBeforeClose = h.api.calls.slice()
        assert.equal(await close.onClick(), true)
        if (oldPreview) {
          assert.equal(h.run.getSnapshot().cancelPrompt, 'detach')
          assert.equal(h.run.getSnapshot().preview.groups[0].name, 'Only in this window')
          assert.equal(await button('cancel-confirm').onClick(), true)
        }
        assert.equal(h.run.getSnapshot().cancelPrompt, false)
        assert.equal(h.run.getSnapshot().open, false)
        resultReply.resolve(okPlan())
        await settleRun()
        assert.equal(h.run.getSnapshot().open, false)
        assert.deepEqual(h.api.calls, requestsBeforeClose)
        assert.deepEqual(h.api.calls.filter(({ name }) => ['draft', 'stop', 'apply'].includes(name)), [])
        assert.deepEqual(h.api.hostWrites, [])
        assert.equal(h.calls.commit, 0)
      })
    }
  }
})

test('a matching Ready Result after restart permits local detach and replaces the old confirmation', async (t) => {
  const h = createHarness({ api: { planId: 'plan-1', apply: () => { throw new TypeError('Apply POST was not delivered') } } })
  t.after(() => h.run.dispose())
  await startQuick(h)
  h.undo.capture({ profileId: 'default', beforeDoc: { ...baseDoc(), revision: 4 }, beforeRevision: 4, afterRevision: 5 })
  const priorUndo = h.undo.getSnapshot()
  h.api.setDraft(1, renameEdits('Saved draft'))
  h.run.retryObservation()
  await settleRun()
  assert.equal(h.run.getSnapshot().preview.groups[0].name, 'Saved draft')
  assert.equal(await h.run.apply(), false)
  await settleRun()
  const guardKey = 'dsh-session-grove.organize.commit.v1'
  const guard = h.storage.getItem(guardKey)
  assert.ok(guard)
  assert.equal(h.run.requestCloseAndKeepRun(true), true)
  const oldPrompt = h.run.getSnapshot().cancelPromptToken

  const entered = Promise.withResolvers()
  const resume = Promise.withResolvers()
  const readResult = h.api.organizeRunResult
  h.api.organizeRunResult = async (input) => {
    const result = await readResult(input)
    entered.resolve(result)
    await resume.promise
    return result
  }
  t.after(() => resume.resolve())
  h.api.setHostEpoch('restarted-host')
  h.run.retryObservation()
  const result = await entered.promise
  assert.equal(result.run.hostEpoch, 'restarted-host')
  const pending = h.run.getSnapshot()
  assert.equal(pending.run.hostEpoch, result.run.hostEpoch)
  assert.equal(pending.cancelPrompt, false)
  assert.equal(pending.canCloseAndKeepRun, false, 'the old Result cannot authorize detach in the new epoch')
  assert.equal(h.run.requestCloseAndKeepRun(true), false)
  assert.equal(await h.run.confirmCancel(oldPrompt), false)
  resume.resolve()
  await settleRun()

  const recovered = h.run.getSnapshot()
  assert.equal(recovered.canCloseAndKeepRun, true)
  assert.equal(recovered.stopAction, 'release')
  assert.equal(recovered.canEdit, false)
  assert.equal(recovered.canApply, false)
  assert.equal(recovered.canRetryApply, false)
  assert.deepEqual(recovered.undo, { available: false, reason: 'pending' })
  assert.equal(await h.run.retryApply(), false)
  assert.equal(h.run.requestCloseAndKeepRun(true), true)
  const newPrompt = h.run.getSnapshot().cancelPromptToken
  assert.notEqual(newPrompt, oldPrompt)
  assert.equal(await h.run.confirmCancel(oldPrompt), false)
  assert.equal(h.run.getSnapshot().cancelPromptToken, newPrompt)
  assert.equal(await h.run.confirmCancel(newPrompt), true)
  assert.equal(h.run.getSnapshot().open, false)
  assert.equal(h.storage.getItem(guardKey), guard)
  assert.deepEqual(h.undo.getSnapshot(), priorUndo)
  assert.equal(await h.run.undo(), false)

  await openAndRefresh(h)
  const reopened = h.run.getSnapshot()
  assert.equal(reopened.run.hostEpoch, 'restarted-host')
  assert.equal(reopened.preview.groups[0].name, 'Saved draft')
  assert.equal(reopened.previewDirty, false)
  assert.equal(reopened.canEdit, false)
  assert.equal(reopened.canApply, false)
  assert.deepEqual(reopened.undo, { available: false, reason: 'pending' })
  assert.equal(h.run.requestCloseAndKeepRun(), true)
  assert.equal(h.run.getSnapshot().open, false)
  assert.deepEqual(h.api.calls.filter(({ name }) => ['draft', 'stop', 'apply'].includes(name)).map(({ name }) => name), ['apply'])
  assert.deepEqual(h.api.hostWrites, [])
  assert.equal(h.calls.commit, 0)
})

test('a recovered ready preview stays read-only and requires discard confirmation for its current epoch and revisions', async () => {
  const h = createHarness({ api: { apply: () => ({ ok: false, code: 'network' }) } })
  await startQuick(h)
  const initial = h.run.getSnapshot().run
  assert.equal(await h.run.apply(), false)
  assert.equal(h.run.getSnapshot().stopAction, null)
  assert.equal(await h.run.checkDocument(), true)
  assert.equal(h.run.getSnapshot().applyUnknown, true, 'the unchanged document gives no attempt outcome')

  const previewReply = Promise.withResolvers()
  const readPreview = h.api.organizeRunResult
  h.api.organizeRunResult = async (input) => {
    await previewReply.promise
    return readPreview(input)
  }
  h.api.setHostEpoch('restarted-host')
  h.run.retryObservation()
  await settleRun()
  assert.equal(h.run.getSnapshot().run.hostEpoch, 'restarted-host')
  assert.equal(h.run.getSnapshot().stopAction, null, 'the new status alone has no matching preview identity')
  assert.equal(h.run.requestDismiss(), false)
  previewReply.resolve()
  await settleRun()
  const recovered = h.run.getSnapshot()
  assert.equal(recovered.run.runId, initial.runId)
  assert.equal(recovered.run.state, 'ready')
  assert.equal(recovered.run.hostEpoch, 'restarted-host')
  assert.equal(recovered.applyUnknown, true)
  assert.equal(recovered.canRetryApply, false)
  assert.equal(recovered.canClaimEditor, false)
  assert.equal(recovered.canApply, false)
  assert.equal(recovered.stopAction, 'release')
  assert.equal(await h.run.retryApply(), false)
  assert.equal(h.run.renameGroup('n1', 'Must not save'), false)
  assert.equal(h.run.requestDismiss(), true)
  const oldEpochPrompt = h.run.getSnapshot().cancelPromptToken

  h.api.setHostEpoch('latest-host')
  h.run.retryObservation()
  await settleRun()
  assert.equal(await h.run.confirmCancel(oldEpochPrompt), false, 'a confirmation from a retired epoch must not issue a request')
  assert.equal(h.run.requestDismiss(), true)
  const oldDraftPrompt = h.run.getSnapshot().cancelPromptToken

  h.api.setDraft(1, renameEdits('Saved by another viewer'))
  h.run.retryObservation()
  await settleRun()
  assert.equal(await h.run.confirmCancel(oldDraftPrompt), false, 'a confirmation for an older draft must not issue a request')
  assert.equal(h.run.getSnapshot().preview.groups[0].name, 'Saved by another viewer')
  assert.equal(h.run.getSnapshot().canCloseAndKeepRun, false, 'the recovered draft does not match the local Apply intent')
  assert.equal(h.run.requestDismiss(), true)
  assert.equal(await confirmCurrentPrompt(h.run), true)
  assert.equal(h.run.getSnapshot().open, false)
  assert.deepEqual(h.api.calls.filter(({ name }) => name === 'stop').map(({ payload }) => payload), [{
    profileId: 'default', runId: initial.runId, hostEpoch: 'latest-host', action: 'release',
    planId: 'plan-1', draftRevision: 1, applyRevision: 0, expectedState: 'ready',
  }])
  assert.equal(h.api.calls.filter(({ name }) => name === 'apply').length, 1)
  assert.equal(h.api.calls.filter(({ name }) => name === 'draft').length, 0)
  assert.equal(h.api.hostWrites.length, 0)
  assert.equal(h.calls.commit, 0)
})

test('a same-version unknown state supersedes a ready discard whose conflict response was lost', async () => {
  const oldReply = Promise.withResolvers()
  const newReply = Promise.withResolvers()
  const h = createHarness({ api: { stop: ({ expectedState }) =>
    expectedState === 'ready' ? oldReply.promise : newReply.promise,
  } })
  await startQuick(h)
  const initial = h.run.getSnapshot().run
  assert.equal(h.run.requestDismiss(), true)
  const oldPrompt = h.run.getSnapshot().cancelPromptToken
  const oldStop = h.run.confirmCancel(oldPrompt)
  assert.equal(h.run.getSnapshot().stopPending, 'release')

  h.api.setOutcome({ attemptId: 'other-attempt', applyOutcome: 'unknown' })
  h.api.setRunState('apply-unknown')
  h.run.retryObservation()
  await settleRun()
  const current = h.run.getSnapshot()
  assert.equal(current.run.draftRevision, initial.draftRevision)
  assert.equal(current.run.applyRevision, initial.applyRevision)
  assert.equal(current.applyUnknown, true)
  assert.equal(current.stopPending, null)
  assert.equal(current.stopAction, 'release')
  assert.equal(await h.run.confirmCancel(oldPrompt), false)
  assert.equal(h.run.requestDismiss(), true)
  const newStop = confirmCurrentPrompt(h.run)
  oldReply.reject(new TypeError('discard conflict acknowledgement lost'))
  assert.equal(await oldStop, false)
  assert.equal(h.run.getSnapshot().stopPending, 'release')
  assert.equal(h.run.getSnapshot().stopError, null)
  assert.equal(h.run.getSnapshot().open, true)
  newReply.resolve(envelope({ ...current.run, state: 'closed', seq: current.run.seq + 2 }))
  assert.equal(await newStop, true)
  assert.equal(h.run.getSnapshot().open, false)
  assert.deepEqual(h.api.calls.filter(({ name }) => name === 'stop').map(({ payload }) => payload.expectedState),
    ['ready', 'apply-unknown'])
  assert.equal(h.api.hostWrites.length, 0)
  assert.equal(h.calls.commit, 0)
})

test('a ready regenerate does not consume a same-version unknown discard from another window', async (t) => {
  const profileId = 'default'
  const runId = 'release-source'
  const hostEpoch = 'host-fixture'
  const preview = okPlan()
  const { planId } = preview
  const draftRevision = 2
  const applyRevision = 3
  const version = { profileId, runId, hostEpoch, planId, draftRevision, applyRevision }
  const execute = t.mock.fn()
  const commitApply = t.mock.fn()
  let stored = {
    version: 1, lastReceipt: null,
    active: {
      ...version, state: 'ready', updatedAt: NOW, preview, edits: emptyEdits(), intent: null, lastRejection: null,
      record: { profileId, planId, docRevision: 5, baselineDigest: digestDoc(baseDoc()) },
    },
  }
  const recovery = {
    load: async () => stored,
    write: async (next) => {
      // Lose certainty while persisting B's Apply intent, before document CAS.
      if (next.active.state === 'applying') return 'unknown'
      stored = next
      return 'written'
    },
    dispose: async () => {},
  }
  const host = createOrganizeRunCoordinator({ hostEpoch, recovery, validateBaseline: () => true, now: () => NOW,
    execute, commitApply })
  t.after(() => host.dispose())

  const openWindow = async (stop, readStates) => {
    const h = createHarness({ api: {
      runStatus: async ({ profileId, runId }) => {
        const run = await host.status(profileId, runId)
        readStates?.push(run.state)
        return envelope(run)
      },
      runResult: async ({ profileId, runId }) => ({ ...await host.result(profileId, runId), status: 200 }),
      stop,
    } })
    t.after(() => h.run.dispose())
    await openAndRefresh(h)
    return h
  }
  const aReads = []
  const oldReply = Promise.withResolvers()
  const a = await openWindow(() => oldReply.promise, aReads)
  const ready = await waitForController(a, (snapshot) => snapshot.stopAction === 'release')
  assert.equal(ready.run.state, 'ready')
  assert.equal(a.run.regenerate(), true)
  const stopping = confirmCurrentPrompt(a.run)
  assert.equal(a.run.getSnapshot().stopPending, 'release')
  const releases = (h) => h.api.calls.filter(({ name }) => name === 'stop').map(({ payload }) => payload)
  assert.deepEqual(releases(a), [{ ...version, action: 'release', expectedState: 'ready' }])

  const attemptId = 'other-attempt'
  await assert.rejects(host.apply({ ...version, attemptId, baseRevision: 5 }),
    { status: 409, code: 'organize-apply-unknown' })
  const b = await openWindow(async (input) => envelope(await host.cancel(input)))
  const unknown = await waitForController(b, (snapshot) => snapshot.stopAction === 'release')
  assert.equal(unknown.run.state, 'apply-unknown')
  const rejection = await host.cancel(releases(a)[0]).then(
    () => assert.fail('the coordinator accepted an outdated ready release'),
    ({ status, code }) => ({ ok: false, status, code, stopRejected: true }),
  )
  assert.deepEqual(rejection, { ok: false, status: 409, code: 'organize-run-conflict', stopRejected: true })
  assert.equal(b.run.requestDismiss(), true)
  assert.equal(await confirmCurrentPrompt(b.run), true)
  assert.equal(b.run.getSnapshot().open, false)
  assert.deepEqual(releases(b), [{ ...version, action: 'release', expectedState: 'apply-unknown' }])

  assert.deepEqual(aReads, ['ready'])
  a.run.retryObservation()
  await settleRun()
  assert.deepEqual(aReads, ['ready', 'closed'])
  const closed = a.run.getSnapshot()
  assert.equal(closed.state, 'closed')
  assert.equal(closed.run.state, 'closed')
  assert.equal(closed.run.profileId, profileId)
  assert.equal(closed.run.runId, runId)
  assert.equal(closed.run.hostEpoch, hostEpoch)
  assert.equal(closed.run.draftRevision, draftRevision)
  assert.equal(closed.run.applyRevision, applyRevision)
  assert.equal(closed.run.applyOutcome, 'unknown')
  assert.equal(closed.run.attemptId, attemptId)
  assert.equal(closed.open, true)
  assert.equal(closed.stopPending, null)
  assert.equal(closed.canDismiss, true)

  oldReply.resolve(rejection)
  assert.equal(await stopping, false)
  assert.equal(a.run.getSnapshot(), closed, 'a late rejection cannot republish or return A to setup')
  assert.equal(stored.active.state, 'closed')
  assert.equal(execute.mock.callCount(), 0)
  assert.equal(commitApply.mock.callCount(), 0)
  for (const h of [a, b]) {
    assert.deepEqual(h.api.calls.filter(({ name }) => ['estimate', 'start', 'apply', 'draft', 'stop'].includes(name))
      .map(({ name }) => name), ['stop'])
    assert.equal(h.calls.commit, 0)
  }
})

test('polling a matching release terminal completes the original confirmation', async (t) => {
  for (const [expectedState, applyOutcome] of [
    ['ready', undefined], ['ready', 'rejected'], ['apply-unknown', 'unknown'], ['preview-unsaved', undefined],
  ]) {
    await t.test(applyOutcome ?? expectedState, async (t) => {
      const reply = Promise.withResolvers()
      const runState = expectedState === 'preview-unsaved' ? expectedState : 'ready'
      const h = createHarness({ api: { runState, planId: 'plan-1', stop: () => reply.promise } })
      t.after(() => h.run.dispose())
      assert.equal(await startQuick(h), true)
      if (applyOutcome !== undefined) {
        h.api.setRunState(expectedState)
        h.api.setOutcome({ attemptId: 'observed-attempt', applyOutcome })
        h.run.retryObservation()
        await settleRun()
      }
      const current = h.run.getSnapshot()
      assert.equal(current.run.state, expectedState)
      assert.equal(current.run.applyOutcome, applyOutcome)
      assert.equal(current.run.draftRevision, expectedState === 'preview-unsaved' ? null : 0)
      const regenerate = expectedState === 'ready'
      assert.equal(regenerate ? h.run.regenerate() : h.run.requestDismiss(), true)
      const stopping = confirmCurrentPrompt(h.run)
      assert.equal(h.run.getSnapshot().stopPending, 'release')
      const { profileId, runId, hostEpoch, draftRevision, applyRevision } = current.run
      const terminal = { ...current.run, state: 'closed', seq: current.run.seq + 1 }
      h.api.handlers.runStatus = () => envelope(terminal)
      h.run.retryObservation()
      await settleRun()

      const completed = h.run.getSnapshot()
      assert.equal(completed.open, regenerate)
      if (regenerate) assert.equal(completed.state, 'idle')
      assert.equal(completed.stopPending, null)
      assert.equal(completed.stopError, null)
      reply.resolve(envelope(terminal))
      assert.equal(await stopping, true)
      assert.equal(h.run.getSnapshot(), completed, 'the late ACK cannot republish the completed confirmation')
      assert.deepEqual(h.api.calls.filter(({ name }) => ['estimate', 'start', 'apply', 'draft', 'stop'].includes(name))
        .map(({ name }) => name), ['estimate', 'start', 'stop'])
      assert.deepEqual(h.api.calls.find(({ name }) => name === 'stop').payload,
        { profileId, runId, hostEpoch, draftRevision, applyRevision, action: 'release', planId: current.plan.planId, expectedState })
      assert.equal(h.api.hostWrites.length, 0)
      assert.equal(h.calls.commit, 0)
    })
  }
})

test('R6 release uses the write deadline and requires fresh named proof after each ambiguous or rejected send', async (t) => {
  const timeouts = new Set()
  const first = Promise.withResolvers()
  const second = Promise.withResolvers()
  const h = createHarness({
    timers: {
      setTimeout(callback, ms) {
        const timer = { callback, ms }
        timeouts.add(timer)
        return timer
      },
      clearTimeout: (timer) => timeouts.delete(timer),
    },
    api: { planId: 'plan-1', stop: () => stopPosts(h).length === 1 ? first.promise : second.promise },
  })
  t.after(() => h.run.dispose())
  await startQuick(h)
  const ready = h.run.getSnapshot().run
  const inFlight = Promise.withResolvers()
  const later = Promise.withResolvers()
  h.api.handlers.runStatus = () => inFlight.promise
  h.run.retryObservation()
  assert.equal(h.run.requestDismiss(), true)
  const promptToken = h.run.getSnapshot().cancelPromptToken
  const stopping = h.run.confirmCancel(promptToken)
  assert.equal(h.run.getSnapshot().canRetryRelease, false)
  assert.equal(h.run.getSnapshot().retryReleaseToken, null)
  assert.equal(await h.run.confirmCancel(promptToken), false)
  assert.equal(await h.run.retryRelease(), false)
  const deadlines = [...timeouts].filter(({ ms }) => ms === 15000)
  assert.equal(deadlines.length, 1)
  h.api.handlers.runStatus = () => later.promise
  deadlines[0].callback()
  assert.equal(await stopping, false)
  assert.equal(h.run.getSnapshot().stopPending, 'release')
  inFlight.resolve(envelope(ready))
  await settleRun()
  assert.equal(h.run.getSnapshot().canRetryRelease, false, 'read began before the write failed')
  assert.equal(h.run.getSnapshot().retryReleaseToken, null)
  assert.equal(stopPosts(h).length, 1)
  later.resolve(envelope(ready))
  await settleRun()
  assert.equal(h.run.getSnapshot().canRetryRelease, true, 'same host sequence can have fresh read evidence')
  const firstToken = h.run.getSnapshot().retryReleaseToken
  assert.ok(firstToken)
  assert.equal(h.run.retryRelease(), false, 'the current grant still requires its token')
  assert.equal(h.run.retryRelease({}), false, 'the token must be the published identity')
  assert.equal(stopPosts(h).length, 1)

  const fresh = Promise.withResolvers()
  h.api.handlers.runStatus = () => fresh.promise
  h.run.retryObservation()
  assert.equal(h.run.getSnapshot().retryReleaseToken, firstToken, 'a cached emit preserves the current grant')
  fresh.resolve(envelope(ready))
  await settleRun()
  const token = h.run.getSnapshot().retryReleaseToken
  assert.equal(h.run.getSnapshot().canRetryRelease, true)
  assert.ok(token)
  assert.notEqual(token, firstToken, 'another named read has its own grant for the same plan')
  assert.equal(h.run.retryRelease(firstToken), false)
  assert.equal(stopPosts(h).length, 1)
  const retry = h.run.retryRelease(token)
  assert.equal(h.run.retryRelease(token), false, 'an immediate second click cannot send another write')
  assert.equal(h.run.getSnapshot().canRetryRelease, false)
  assert.equal(h.run.getSnapshot().retryReleaseToken, null)
  assert.deepEqual(stopPosts(h), [stopPosts(h)[0], stopPosts(h)[0]])

  const afterRetry = Promise.withResolvers()
  h.api.handlers.runStatus = () => afterRetry.promise
  second.resolve({ ok: false, status: 409, code: 'organize-run-conflict', stopRejected: true })
  assert.equal(await retry, false)
  assert.equal(h.run.getSnapshot().stopPending, 'release')
  assert.deepEqual(h.run.getSnapshot().stopError, { code: 'organize-run-conflict', key: 'organize.run.releaseFailed' })
  assert.equal(h.run.getSnapshot().canRetryRelease, false)
  assert.equal(h.run.getSnapshot().retryReleaseToken, null)
  assert.equal(h.run.getSnapshot().canApply, false)
  assert.equal(h.run.retryRelease(token), false)
  const terminal = { ...ready, state: 'closed', seq: ready.seq + 1 }
  first.resolve(envelope(terminal))
  await settleRun()
  assert.equal(h.run.getSnapshot().open, true, 'a late write response cannot settle the view')
  afterRetry.resolve(envelope(terminal))
  await settleRun()
  assert.equal(h.run.getSnapshot().open, false, 'polling can still attribute the original successful write')
  assert.equal(stopPosts(h).length, 2)
  assert.deepEqual(applyPosts(h), [])
  assert.equal(h.calls.commit, 0)
})

test('R6 a retry token from A cannot post for a qualified replacement B on the v2 wire', async (t) => {
  const h = createHarness()
  const runA = { ...makeRunStatus({ profileId: 'default', runId: 'reused-run' }, 'ready', 4), planId: 'plan-1' }
  const runB = { ...runA, planId: 'plan-2', seq: 0 }
  let current = runA
  const writes = []
  const finishRetry = Promise.withResolvers()
  t.after(() => {
    h.run.dispose()
    finishRetry.resolve()
  })
  const api = createApi({ fetchImpl: async (url, init) => {
    const { pathname, searchParams } = new URL(url)
    if (pathname === organizePaths.status) {
      assert.equal(searchParams.get('profileId'), current.profileId)
      if (searchParams.has('runId')) assert.equal(searchParams.get('runId'), current.runId)
      return Response.json({ ok: true, protocol: ORGANIZE_PROTOCOL, run: current })
    }
    if (pathname === organizePaths.result) {
      assert.equal(searchParams.get('runId'), current.runId)
      return Response.json({
        ...okPlan({ planId: current.planId }), protocol: ORGANIZE_PROTOCOL, runId: current.runId, run: current,
        draftRevision: current.draftRevision, applyRevision: current.applyRevision, edits: emptyEdits(), editable: true,
      })
    }
    assert.equal(pathname, organizePaths.cancel)
    assert.equal(init.method, 'POST')
    writes.push(JSON.parse(init.body))
    if (writes.length <= 2) {
      return Response.json({ ok: false, code: 'organize-run-io', message: 'organize-run-io' }, { status: 503 })
    }
    await finishRetry.promise
    return Response.json({ ok: true, protocol: ORGANIZE_PROTOCOL, run: { ...runB, state: 'closed', seq: 1 } })
  } })
  Object.assign(h.api, {
    organizeRunStatus: api.organizeRunStatus, organizeRunResult: api.organizeRunResult, organizeStop: api.organizeStop,
  })
  const confirmRelease = async (planId) => {
    await waitForController(h, (snapshot) => snapshot.plan?.planId === planId && snapshot.stopAction === 'release')
    assert.equal(h.run.requestDismiss(), true)
    assert.equal(await confirmCurrentPrompt(h.run), false)
    return waitForController(h, (snapshot) => snapshot.canRetryRelease && snapshot.run?.planId === planId)
  }
  const payload = (planId) => ({
    protocol: ORGANIZE_PROTOCOL, profileId: runA.profileId, runId: runA.runId, hostEpoch: runA.hostEpoch,
    action: 'release', planId, expectedState: 'ready', draftRevision: runA.draftRevision, applyRevision: runA.applyRevision,
  })

  await openAndRefresh(h)
  const a = await confirmRelease(runA.planId)
  const retryFromA = () => h.run.retryRelease(a.retryReleaseToken)
  current = runB
  h.run.retryObservation()
  const b = await confirmRelease(runB.planId)

  const stale = retryFromA()
  assert.deepEqual(writes, [payload(runA.planId), payload(runB.planId)], 'A makes zero POSTs after B qualifies')
  assert.equal(stale, false)
  assert.equal(h.run.retryRelease(), false)
  assert.equal(writes.length, 2)
  assert.ok(a.retryReleaseToken)
  assert.ok(b.retryReleaseToken)
  assert.notEqual(a.retryReleaseToken, b.retryReleaseToken)
  assert.equal(h.run.getSnapshot().retryReleaseToken, b.retryReleaseToken, 'invalid clicks do not consume B')
  h.run.retryObservation()
  const reread = await waitForController(h, (snapshot) =>
    snapshot.canRetryRelease && snapshot.retryReleaseToken !== b.retryReleaseToken)
  assert.deepEqual(reread.run, b.run)
  assert.equal(h.run.retryRelease(b.retryReleaseToken), false, 'B also needs the token for its latest named read')
  assert.equal(writes.length, 2)
  const retry = h.run.retryRelease(reread.retryReleaseToken)
  assert.equal(h.run.retryRelease(reread.retryReleaseToken), false)
  assert.equal(h.run.getSnapshot().retryReleaseToken, null)
  assert.deepEqual(writes, [payload(runA.planId), payload(runB.planId), payload(runB.planId)])
  finishRetry.resolve()
  assert.equal(await retry, true)
  assert.equal(h.run.getSnapshot().open, false)
  assert.equal(h.run.getSnapshot().retryReleaseToken, null)
  assert.deepEqual(applyPosts(h), [])
  assert.equal(h.calls.commit, 0)
})

test('R6 release loses retry authority on hidden, disconnected and invalid reads', async (t) => {
  let visible = true
  let online = true
  const listeners = new Set()
  const notifyConnectivity = () => { for (const listener of listeners) listener() }
  const h = createHarness({
    api: { planId: 'plan-1', stop: () => ({ ok: false, code: 'network' }) },
    connectivity: {
      visible: () => visible,
      online: () => online,
      subscribe: (listener) => { listeners.add(listener); return () => listeners.delete(listener) },
    },
  })
  t.after(() => h.run.dispose())
  await startQuick(h)
  const ready = h.run.getSnapshot().run
  let previousToken = null
  const check = async (reply, expected) => {
    h.api.handlers.runStatus = () => reply
    h.run.retryObservation()
    await settleRun()
    const snapshot = h.run.getSnapshot()
    assert.equal(snapshot.canRetryRelease, expected)
    assert.equal(Boolean(snapshot.retryReleaseToken), expected)
    assert.equal(h.run.retryRelease(previousToken), false)
    if (expected) previousToken = snapshot.retryReleaseToken
    assert.equal(snapshot.stopPending, 'release')
    assert.equal(stopPosts(h).length, 1)
  }
  assert.equal(h.run.requestDismiss(), true)
  assert.equal(await confirmCurrentPrompt(h.run), false)
  await settleRun()
  assert.equal(h.run.getSnapshot().canRetryRelease, true)
  const beforeHidden = h.run.getSnapshot().retryReleaseToken
  assert.ok(beforeHidden)

  const heldVisible = Promise.withResolvers()
  h.api.handlers.runStatus = () => heldVisible.promise
  visible = false
  notifyConnectivity()
  assert.equal(h.run.getSnapshot().canRetryRelease, false)
  assert.equal(h.run.getSnapshot().retryReleaseToken, null)
  assert.equal(h.run.retryRelease(beforeHidden), false)
  visible = true
  notifyConnectivity()
  assert.equal(h.run.retryRelease(beforeHidden), false, 'visibility alone cannot restore a previous read')
  const current = h.run.getSnapshot().run
  heldVisible.resolve(envelope(current))
  await settleRun()
  assert.equal(h.run.getSnapshot().canRetryRelease, true)
  const beforeOffline = h.run.getSnapshot().retryReleaseToken
  assert.ok(beforeOffline)
  assert.notEqual(beforeOffline, beforeHidden)
  assert.equal(h.run.retryRelease(beforeHidden), false, 'new visibility proof cannot restore the old token')

  const heldOnline = Promise.withResolvers()
  h.api.handlers.runStatus = () => heldOnline.promise
  online = false
  notifyConnectivity()
  assert.equal(h.run.getSnapshot().canRetryRelease, false)
  assert.equal(h.run.getSnapshot().retryReleaseToken, null)
  online = true
  notifyConnectivity()
  assert.equal(h.run.retryRelease(beforeOffline), false, 'connected cache is insufficient')
  heldOnline.resolve(envelope(current))
  await settleRun()
  assert.equal(h.run.getSnapshot().canRetryRelease, true)
  previousToken = h.run.getSnapshot().retryReleaseToken
  assert.ok(previousToken)
  assert.notEqual(previousToken, beforeOffline)
  assert.equal(h.run.retryRelease(beforeOffline), false)

  await check(envelope({ ...current, seq: ready.seq }), false)
  await check(envelope(current), true)
  await check(envelope({ ...current, draftRevision: current.draftRevision + 1 }), false)
  await check(envelope(current), true)
  await check(envelope({ ...current, profileId: 'foreign' }), false)
  await check({ ok: false, status: 404, code: 'organize-run-not-found', admissionState: 'unconsumed' }, false)
  await check(envelope(current), true)
  assert.deepEqual(applyPosts(h), [])
  assert.equal(h.calls.commit, 0)
})

for (const boundary of ['draft revision', 'Apply revision', 'host epoch', 'profile', 'close', 'dispose']) {
  test(`R6 a pending release cannot be retried after changing ${boundary}`, async (t) => {
    const h = createHarness({ api: { planId: 'plan-1', stop: () => ({ ok: false, code: 'network' }) } })
    t.after(() => h.run.dispose())
    await startQuick(h)
    assert.equal(h.run.requestDismiss(), true)
    assert.equal(await confirmCurrentPrompt(h.run), false)
    await settleRun()
    assert.equal(h.run.getSnapshot().canRetryRelease, true)
    const token = h.run.getSnapshot().retryReleaseToken
    assert.ok(token)
    if (boundary === 'profile') {
      h.store.dispatch('load-success', { doc: baseDoc(), revision: 5, profileId: 'different' })
    } else if (boundary === 'close') {
      assert.equal(h.run.requestClose(), true)
    } else if (boundary === 'dispose') {
      h.run.dispose()
    } else {
      const next = { ...h.run.getSnapshot().run }
      next.seq += 1
      if (boundary === 'host epoch') {
        next.hostEpoch = 'host-restarted'
        next.seq = 0
      } else if (boundary === 'draft revision') next.draftRevision += 1
      else next.applyRevision += 1
      h.api.handlers.runStatus = () => envelope(next)
      h.run.retryObservation()
      await settleRun()
      assert.deepEqual(h.run.getSnapshot().run, next)
      assert.equal(h.run.getSnapshot().stopAction, 'release', 'new view can confirm its own discard')
    }
    assert.equal(h.run.getSnapshot().canRetryRelease, false)
    assert.equal(h.run.getSnapshot().retryReleaseToken, null)
    if (boundary !== 'dispose') assert.equal(h.run.getSnapshot().stopPending, null)
    assert.equal(h.run.retryRelease(token), false)
    assert.equal(stopPosts(h).length, 1)
    assert.deepEqual(applyPosts(h), [])
    assert.equal(h.calls.commit, 0)
  })
}

for (const observation of ['new plan at lower seq', 'new plan at equal seq', 'new plan at higher seq',
  'cancelled without plan', 'named closed missing', 'legacy closed without plan']) {
  test(`R6 release retires without executing its old intent after ${observation}`, async (t) => {
    const response = Promise.withResolvers()
    const h = createHarness({ api: {
      ...(observation === 'legacy closed without plan' ? {} : { planId: 'plan-1' }),
      stop: () => response.promise,
    } })
    t.after(() => h.run.dispose())
    await startQuick(h)
    const ready = h.run.getSnapshot().run
    assert.equal(h.run.regenerate(), true)
    const stopping = confirmCurrentPrompt(h.run)
    assert.equal(h.run.getSnapshot().stopPending, 'release')
    const anonymous = Promise.withResolvers()
    const terminal = { ...ready, state: 'closed', seq: ready.seq + 1 }
    if (observation.startsWith('new plan')) {
      terminal.planId = 'plan-2'
      terminal.seq = ready.seq + (observation.includes('lower') ? -1 : observation.includes('equal') ? 0 : 1)
    } else if (observation === 'cancelled without plan') {
      terminal.state = 'cancelled'
      terminal.seq = ready.seq - 1
      delete terminal.planId
      delete terminal.draftRevision
      delete terminal.applyRevision
    }
    h.api.handlers.runStatus = ({ runId }) => !runId ? anonymous.promise : observation === 'named closed missing'
      ? { ok: false, status: 404, code: 'organize-run-not-found', admissionState: 'closed' } : envelope(terminal)
    h.run.retryObservation()
    await settleRun()
    const stopped = h.run.getSnapshot()
    assert.equal(stopped.open, true)
    assert.equal(stopped.canDismiss, true)
    assert.equal(stopped.stopPending, null)
    assert.equal(stopped.canRetryRelease, false)
    assert.notEqual(stopped.state, 'idle', 'do not run the old regenerate intent')
    assert.equal(await h.run.retryRelease?.(), false)
    response.resolve(envelope({ ...ready, state: 'closed', seq: ready.seq + 1 }))
    assert.equal(await stopping, false)
    assert.equal(h.run.getSnapshot(), stopped)
    assert.equal(h.run.requestDismiss(), true)
    assert.equal(h.run.getSnapshot().open, false)
    anonymous.resolve(envelope(null))
    assert.equal(stopPosts(h).length, 1)
    assert.deepEqual(applyPosts(h), [])
    assert.equal(h.calls.commit, 0)
  })
}

test('R6 a confirmed Cancel owns its ACK through same-ID observation changes', async (t) => {
  for (const scenario of ['ordinary ACK after newer cancelling Status', 'ordinary terminal ACK with a foreign plan']) {
    await t.test(scenario, async (t) => {
      const reply = Promise.withResolvers()
      const h = createHarness({ api: { runState: 'running', stop: () => reply.promise } })
      t.after(() => h.run.dispose())
      await startQuick(h)
      const running = h.run.getSnapshot().run
      assert.equal(running.planId, undefined)
      const cancelling = { ...running, state: 'cancelling', seq: running.seq + 1, updatedAt: NOW + 1 }
      const newer = { ...cancelling, seq: cancelling.seq + 1, updatedAt: NOW + 2 }
      const cancelled = { ...newer, state: 'cancelled', seq: newer.seq + 1, updatedAt: NOW + 3 }
      const foreign = scenario === 'ordinary terminal ACK with a foreign plan'

      assert.equal(h.run.requestDismiss(), true)
      const stopping = confirmCurrentPrompt(h.run)
      const { profileId, runId, hostEpoch } = running
      assert.deepEqual(stopPosts(h), [{ profileId, runId, hostEpoch, action: 'cancel' }])
      h.api.handlers.runStatus = () => envelope(foreign ? running : newer)
      h.run.retryObservation()
      await settleRun()
      assert.deepEqual(h.run.getSnapshot().run, foreign ? running : newer)

      const named = Promise.withResolvers()
      h.api.handlers.runStatus = () => named.promise
      reply.resolve(envelope(foreign ? { ...cancelled, planId: 'foreign-plan' } : cancelling))
      assert.equal(await stopping, !foreign)
      const checked = h.run.getSnapshot()
      assert.equal(checked.open, true)
      assert.deepEqual(checked.run, foreign ? running : newer)
      assert.equal(checked.stopPending, 'cancel')
      assert.deepEqual(checked.stopError, foreign ? { code: 'organize-run-changed', key: 'organize.run.stopFailed' } : null)
      named.resolve(envelope(cancelled))
      await settleRun()
      assert.equal(h.run.getSnapshot().open, false)
      assert.equal(stopPosts(h).length, 1)
    })
  }

  for (const ordering of ['replayed anonymous close', 'newer cancelling', 'terminal ACK', 'stale admission ACK',
    'ACK predates confirmation', 'crossed admission', 'foreign named cancellation',
    'replayed close while confirmation is open', 'invalid status while confirmation is open']) {
    await t.test(ordering, async (t) => {
      const releaseReply = Promise.withResolvers()
      const cancelReply = Promise.withResolvers()
      const h = createHarness({ api: { planId: 'plan-1', stop: () => releaseReply.promise } })
      t.after(() => h.run.dispose())
      await startQuick(h)
      const a = h.run.getSnapshot().run
      const oldClose = { ...makeRunStatus(a, 'closed', a.seq + 1), acceptedAt: NOW }
      const b = { ...makeRunStatus(a, 'running', 1), acceptedAt: NOW + 2, updatedAt: NOW + 3 }
      const cancelling = { ...b, state: 'cancelling', seq: 2, updatedAt: NOW + 4 }
      const cancelled = { ...cancelling, state: 'cancelled', seq: 4, updatedAt: NOW + 6 }
      const { profileId, runId, hostEpoch } = b
      const poll = async (run) => {
        h.api.handlers.runStatus = () => envelope(structuredClone(run))
        h.run.retryObservation()
        await settleRun()
      }

      assert.equal(h.run.regenerate(), true)
      const oldStop = confirmCurrentPrompt(h.run)
      assert.equal(h.run.getSnapshot().stopPending, 'release')
      const readsBefore = h.api.calls.length
      h.api.handlers.runStatus = ({ runId }) =>
        envelope(structuredClone(!runId || h.api.calls.slice(readsBefore)
          .some(({ name, payload }) => name === 'run-status' && !payload.runId) ? b : oldClose))
      h.run.retryObservation()
      await settleRun()
      assert.deepEqual(h.api.calls.slice(readsBefore).filter(({ name }) => name === 'run-status').map(({ payload }) => payload),
        [{ profileId, runId }, { profileId }, { profileId, runId }])
      assert.deepEqual(h.run.getSnapshot().run, b)
      assert.equal(h.run.getSnapshot().stopAction, 'cancel')
      const writes = []
      const cancelApi = createApi({ fetchImpl: async (url, init) => {
        assert.equal(new URL(url).pathname, organizePaths.cancel)
        assert.equal(init.method, 'POST')
        writes.push(JSON.parse(init.body))
        return Response.json({ ok: true, protocol: ORGANIZE_PROTOCOL, run: await cancelReply.promise })
      } })
      h.api.organizeStop = cancelApi.organizeStop
      assert.equal(h.run.requestDismiss(), true)
      if (ordering === 'replayed close while confirmation is open') {
        const token = h.run.getSnapshot().cancelPromptToken
        await poll(oldClose)
        assert.deepEqual(h.run.getSnapshot().run, b)
        assert.equal(h.run.getSnapshot().cancelPromptToken, token)
        assert.deepEqual(writes, [])
      }
      if (ordering === 'invalid status while confirmation is open') {
        const token = h.run.getSnapshot().cancelPromptToken
        await poll({ ...b, progress: null })
        const unavailable = h.run.getSnapshot()
        assert.equal(unavailable.cancelPrompt, false)
        assert.equal(unavailable.stopAction, null)
        assert.equal(unavailable.connection, 'reconnecting')
        assert.equal(unavailable.stopError?.key, 'organize.run.stopFailed')
        assert.equal(await h.run.confirmCancel(token), false)
        assert.deepEqual(writes, [])
        await poll(b)
        assert.equal(h.run.requestDismiss(), true)
        assert.notEqual(h.run.getSnapshot().cancelPromptToken, token)
      }
      const stopping = confirmCurrentPrompt(h.run)
      assert.equal(h.run.getSnapshot().stopPending, 'cancel')
      assert.deepEqual(writes, [{ protocol: ORGANIZE_PROTOCOL, profileId, runId, hostEpoch, action: 'cancel' }])

      const beforeLateRelease = h.run.getSnapshot()
      releaseReply.resolve(envelope({ ...a, state: 'closed', seq: a.seq + 1 }))
      assert.equal(await oldStop, false)
      assert.equal(h.run.getSnapshot(), beforeLateRelease, 'A cannot settle B’s pending Cancel')

      const foreign = { ...cancelling, acceptedAt: NOW + 5, seq: 3, updatedAt: NOW + 5 }
      if (ordering === 'replayed anonymous close') await poll(oldClose)
      if (ordering === 'newer cancelling') await poll({ ...cancelling, seq: 3, updatedAt: NOW + 5 })
      if (ordering === 'crossed admission') await poll(foreign)
      if (ordering === 'foreign named cancellation') await poll({ ...foreign, state: 'cancelled' })
      const beforeAck = h.run.getSnapshot()
      assert.equal(beforeAck.open, true)
      if (ordering === 'newer cancelling') assert.equal(beforeAck.run.seq, 3)
      if (ordering === 'replayed anonymous close') assert.deepEqual(beforeAck.run, b)

      const nextRead = Promise.withResolvers()
      h.api.handlers.runStatus = () => nextRead.promise
      const crossed = ordering === 'crossed admission' || ordering === 'foreign named cancellation'
      const invalid = ordering === 'stale admission ACK' || ordering === 'ACK predates confirmation'
      cancelReply.resolve(ordering === 'stale admission ACK' ? { ...cancelling, acceptedAt: oldClose.acceptedAt }
        : ordering === 'ACK predates confirmation' ? { ...cancelling, seq: b.seq }
          : ordering === 'terminal ACK' ? cancelled : cancelling)
      assert.equal(await stopping, !crossed && !invalid)
      const afterAck = h.run.getSnapshot()
      assert.equal(afterAck.open, true)
      assert.deepEqual(afterAck.run, beforeAck.run, 'the ACK cannot publish or rewind progress')
      assert.equal(afterAck.stopAction, beforeAck.stopAction)
      assert.equal(afterAck.stopPending, crossed ? null : 'cancel')
      if (crossed) assert.equal(afterAck, beforeAck, 'the retired Cancel callback has no effect')
      else {
        assert.deepEqual(afterAck.stopError, invalid ? { code: 'organize-run-changed', key: 'organize.run.stopFailed' } : null)
        nextRead.resolve(envelope(cancelled))
        await settleRun()
        assert.equal(h.run.getSnapshot().open, false, 'only the current named cancellation completes the intent')
      }
      assert.deepEqual(stopPosts(h).map(({ action }) => action), ['release'])
      assert.equal(writes.length, 1)
      assert.deepEqual(applyPosts(h), [])
      assert.equal(h.calls.commit, 0)
    })
  }
})

test('R6 a direct affirmative legacy v2 ACK can still complete its own release', async () => {
  const h = createHarness()
  await startQuick(h)
  assert.equal(h.run.getSnapshot().run.planId, undefined)
  assert.equal(h.run.requestDismiss(), true)
  assert.equal(await confirmCurrentPrompt(h.run), true)
  assert.equal(h.run.getSnapshot().open, false)
  assert.equal(stopPosts(h).length, 1)
})

test('R6 a new plan can complete its own exact release when the direct ACK omits planId', async (t) => {
  const h = createHarness({ api: { planId: 'plan-1' } })
  t.after(() => h.run.dispose())
  await startQuick(h)
  const next = { ...h.run.getSnapshot().run, planId: 'plan-2', seq: 0 }
  h.api.handlers.runStatus = () => envelope(next)
  h.api.handlers.plan = () => okPlan({ planId: next.planId })
  h.run.retryObservation()
  await settleRun()
  assert.equal(h.run.getSnapshot().plan.planId, 'plan-2')
  h.api.handlers.stop = () => {
    const { planId, ...withoutPlan } = next
    return envelope({ ...withoutPlan, state: 'closed', seq: next.seq + 1 })
  }
  assert.equal(h.run.requestDismiss(), true)
  assert.equal(await confirmCurrentPrompt(h.run), true)
  assert.equal(h.run.getSnapshot().open, false)
  assert.deepEqual(stopPosts(h).map(({ planId }) => planId), ['plan-2'])
  assert.deepEqual(applyPosts(h), [])
  assert.equal(h.calls.commit, 0)
})

for (const pending of ['confirmation', 'draft ACK', 'Apply ACK']) {
  test(`R6 plan change revokes the old ${pending} before making the replacement editable`, async (t) => {
    const late = Promise.withResolvers()
    const entered = Promise.withResolvers()
    const h = createHarness({ api: { planId: 'plan-1' } })
    t.after(() => h.run.dispose())
    await startQuick(h)
    const ready = h.run.getSnapshot().run
    let applying
    if (pending === 'confirmation') assert.equal(h.run.requestDismiss(), true)
    if (pending === 'draft ACK') {
      h.api.handlers.draft = (input) => { entered.resolve(input); return late.promise }
      assert.equal(h.run.renameGroup('n1', 'private edits from A'), true)
      applying = h.run.apply()
      await entered.promise
    }
    if (pending === 'Apply ACK') {
      h.api.handlers.apply = (input) => { entered.resolve(input); return late.promise }
      applying = h.run.apply()
      await entered.promise
    }
    h.undo.capture({ profileId: 'default', beforeDoc: { ...baseDoc(), revision: 4 }, beforeRevision: 4, afterRevision: 5 })
    const priorUndo = h.undo.getSnapshot()
    const replacement = { ...ready, planId: 'plan-2', seq: 0 }
    h.api.handlers.runStatus = () => envelope(replacement)
    h.run.retryObservation()
    await settleRun()
    assert.equal(h.run.getSnapshot().run.planId, 'plan-2')
    assert.equal(h.run.getSnapshot().plan, null, 'A Result paired with B Status is unusable')
    assert.equal(h.run.getSnapshot().canApply, false)
    assert.equal(h.run.getSnapshot().stopAction, null)
    assert.equal(h.run.getSnapshot().cancelPrompt, false)
    assert.equal(await h.run.confirmCancel(), false)
    assert.equal(await h.run.retryRelease(), false)
    assert.equal(await h.run.retryApply(), false)

    h.api.handlers.plan = () => okPlan({ planId: 'plan-2' })
    h.run.retryObservation()
    await settleRun()
    assert.equal(h.run.getSnapshot().plan.planId, 'plan-2')
    assert.equal(h.run.getSnapshot().canClaimEditor, true)
    assert.equal(h.run.getSnapshot().canApply, false)
    if (pending === 'draft ACK') {
      late.resolve({ ok: true, status: 200, draftRevision: 1, edits: (await entered.promise).edits })
    }
    if (pending === 'Apply ACK') {
      const input = await entered.promise
      late.resolve({ ok: true, status: 200, protocol: ORGANIZE_PROTOCOL, runId: input.runId, receipt: {
        ...receiptFor(ready, 'plan-1', input.attemptId),
      } })
    }
    if (applying) assert.equal(await applying, false)
    await settleRun()
    assert.equal(h.run.getSnapshot().state, 'ready')
    assert.equal(h.run.getSnapshot().plan.planId, 'plan-2')
    assert.equal(h.run.getSnapshot().preview.groups[0].name, planGroups()[0].name)
    assert.equal(h.run.getSnapshot().draftStatus.draftRevision, 0)
    assert.deepEqual(h.undo.getSnapshot(), priorUndo)
    assert.equal(h.calls.order.filter((step) => step === 'refresh').length, 0)
    assert.equal(await h.run.claimEditor(), true)
    assert.equal(h.run.getSnapshot().canApply, true)
    assert.equal(stopPosts(h).length, 0)
    assert.equal(applyPosts(h).length, pending === 'Apply ACK' ? 1 : 0)
    assert.equal(h.api.hostWrites.length, 0)
    assert.equal(h.calls.commit, 0)
  })
}

test('R6 a Result held across plan replacement cannot restore the old preview', async (t) => {
  const h = createHarness({ api: { planId: 'plan-1' } })
  t.after(() => h.run.dispose())
  await startQuick(h)
  const ready = h.run.getSnapshot().run
  const oldResult = await h.api.organizeRunResult(ready)
  const held = Promise.withResolvers()
  const entered = Promise.withResolvers()
  h.api.handlers.runResult = () => { entered.resolve(); return held.promise }
  h.run.retryObservation()
  await entered.promise
  const newStatus = { ...ready, planId: 'plan-2', seq: 0 }
  h.api.handlers.runStatus = () => envelope(newStatus)
  h.run.retryObservation()
  await settleRun()
  assert.equal(h.run.getSnapshot().run.planId, 'plan-2')
  assert.equal(h.run.getSnapshot().plan, null)
  assert.equal(h.run.getSnapshot().canEdit, false)
  assert.equal(h.run.getSnapshot().stopAction, null)

  delete h.api.handlers.runResult
  h.api.handlers.plan = () => okPlan({ planId: 'plan-2' })
  const presented = new Set()
  const unsubscribe = h.run.subscribe(() => presented.add(h.run.getSnapshot().plan?.planId))
  t.after(unsubscribe)
  held.resolve(oldResult)
  await settleRun()
  assert.equal(presented.has('plan-1'), false)
  assert.equal(h.run.getSnapshot().plan.planId, 'plan-2')
  assert.equal(h.run.getSnapshot().canClaimEditor, true)
  assert.equal(h.run.getSnapshot().canApply, false)
  assert.deepEqual(stopPosts(h), [])
  assert.deepEqual(applyPosts(h), [])
  assert.equal(h.calls.commit, 0)
})

for (const [currentPlan, foreignPlan] of [['plan-1', 'plan-2'], ['plan-2', 'plan-1']]) {
  test(`R6 refuses receipt for ${foreignPlan} while waiting for the matching ${currentPlan} receipt`, async (t) => {
    const h = createHarness({ api: { planId: currentPlan, plan: () => okPlan({ planId: currentPlan }) } })
    t.after(() => h.run.dispose())
    await startQuick(h)
    h.undo.capture({ profileId: 'default', beforeDoc: { ...baseDoc(), revision: 4 }, beforeRevision: 4, afterRevision: 5 })
    const priorUndo = h.undo.getSnapshot()
    const run = h.run.getSnapshot().run
    const success = { ...run, state: 'closed', seq: run.seq + 1, applyOutcome: 'success', attemptId: 'same-attempt' }
    h.api.handlers.runStatus = () => envelope(success)
    let receipt = receiptFor(success, foreignPlan, success.attemptId)
    h.api.handlers.runResult = () => ({ ok: true, status: 200, protocol: ORGANIZE_PROTOCOL, runId: success.runId, receipt })
    h.run.retryObservation()
    await settleRun()
    assert.equal(h.run.getSnapshot().state, 'applying')
    assert.deepEqual(h.run.getSnapshot().applied, [])
    assert.deepEqual(h.undo.getSnapshot(), priorUndo)
    assert.equal(h.calls.order.filter((step) => step === 'refresh').length, 0)

    receipt = { ...receipt, planId: currentPlan }
    h.run.retryObservation()
    await settleRun()
    assert.equal(h.run.getSnapshot().state, 'done')
    assert.deepEqual(h.run.getSnapshot().applied, receipt.applied)
    assert.equal(h.undo.getSnapshot(), null, 'a foreign Apply cannot supply its previous document for Undo')
    h.run.retryObservation()
    await settleRun()
    assert.equal(h.calls.order.filter((step) => step === 'refresh').length, 1)
    assert.deepEqual(applyPosts(h), [])
    assert.equal(h.calls.commit, 0)
  })
}

test('the same routed controller retires Later, then detaches without changing the Unknown recovery record', async (t) => {
  const host = await createRoutedPreview(t, { initialEdits: renameEdits('Saved on host') })
  let deliveredApply
  const h = host.window()
  const other = host.window({ intercept: (request, send) => {
    if (request.path !== organizePaths.apply) return send()
    deliveredApply = request.body
    throw new TypeError('synthetic Apply response loss')
  } })
  h.undo.capture({ profileId: 'default', beforeDoc: { ...baseDoc(), revision: 0 }, beforeRevision: 0, afterRevision: 1 })
  const priorUndo = h.undo.getSnapshot()
  await openAndRefresh(h)
  await waitForController(h, (snapshot) => snapshot.state === 'ready')
  assert.equal(h.run.getSnapshot().preview.groups[0].name, 'Saved on host')
  assert.equal(await h.run.claimEditor(), true)
  assert.equal(h.run.renameGroup('n1', 'Only in this window'), true)
  assert.equal(h.run.deferPreview(), true)
  assert.equal(h.run.getSnapshot().cancelPrompt, 'later')
  const later = h.run.getSnapshot().cancelPromptToken

  await openAndRefresh(other)
  await waitForController(other, (snapshot) => snapshot.state === 'ready')
  assert.equal(await other.run.claimEditor(), true)
  assert.equal(await other.run.apply(), false)
  assert.ok(deliveredApply)
  await host.remount(deliveredApply)
  h.run.retryObservation()
  const unknown = await waitForController(h, (snapshot) => snapshot.run?.state === 'apply-unknown' && snapshot.stopAction === 'release')
  assert.equal(unknown.canCloseAndKeepRun, true)
  assert.equal(unknown.cancelPrompt, false)
  assert.equal(unknown.previewDirty, true)
  assert.equal(unknown.preview.groups[0].name, 'Only in this window')
  assert.deepEqual(unknown.undo, { available: false, reason: 'pending' })
  const recovery = host.readRecovery()
  const posts = () => host.requests.filter(({ body }) => body)
  assert.deepEqual(posts().map(({ path }) => path), [organizePaths.apply])
  const requestsBeforeClose = host.requests.slice()
  assert.equal(await h.run.confirmCancel(later), false)
  assert.equal(h.run.deferPreview(), false)
  assert.equal(h.run.requestCloseAndKeepRun(), true)
  assert.equal(h.run.getSnapshot().cancelPrompt, 'detach')
  const first = h.run.getSnapshot().cancelPromptToken
  assert.equal(h.run.dismissCancel(first), true)
  assert.equal(h.run.getSnapshot().preview.groups[0].name, 'Only in this window')
  assert.equal(h.run.requestCloseAndKeepRun(), true)
  assert.notEqual(h.run.getSnapshot().cancelPromptToken, first)
  assert.equal(await h.run.confirmCancel(first), false)
  assert.equal(await confirmCurrentPrompt(h.run), true)
  assert.equal(h.run.getSnapshot().open, false)
  assert.equal(h.run.getSnapshot().canCloseAndKeepRun, false)
  assert.equal(h.lock.mine, false)
  assert.deepEqual(host.requests, requestsBeforeClose)
  assert.deepEqual(host.readRecovery(), recovery)
  assert.deepEqual(h.undo.getSnapshot(), priorUndo)
  assert.equal(await h.run.undo(), false)

  assert.equal(h.run.open(), true)
  const reopened = await waitForController(h, (snapshot) => snapshot.run?.state === 'apply-unknown' && snapshot.stopAction === 'release')
  assert.equal(reopened.run.runId, unknown.run.runId)
  assert.equal(reopened.run.hostEpoch, unknown.run.hostEpoch)
  assert.equal(reopened.run.draftRevision, unknown.run.draftRevision)
  assert.equal(reopened.run.applyRevision, unknown.run.applyRevision)
  assert.equal(reopened.preview.groups[0].name, 'Saved on host')
  assert.equal(reopened.previewDirty, false)
  assert.equal(reopened.canEdit, false)
  assert.equal(reopened.canApply, false)
  assert.equal(reopened.undo.reason, 'pending')
  assert.equal(h.run.requestCloseAndKeepRun(), true, 'a clean preview detaches immediately')
  assert.equal(h.run.getSnapshot().open, false)
  assert.equal(h.run.getSnapshot().cancelPrompt, false)
  assert.deepEqual(host.readRecovery(), recovery)
  assert.deepEqual(posts().map(({ path }) => path), [organizePaths.apply])
  assert.deepEqual([h, other].flatMap(({ api }) => api.calls.filter(({ name }) => name !== 'status')), [])
  await host.assertNoWrites(h, other)
})

test('a restarted v2 closed run retires an opaque release and fences its late reply', async (t) => {
  for (const delayedReply of [false, true]) {
    await t.test(delayedReply ? 'late success after an old regenerate' : 'lost response after discard', async (t) => {
      const host = await createRoutedPreview(t)
      const closedOnHost = Promise.withResolvers()
      const finishReply = Promise.withResolvers()
      let blockOldStatus = false
      const h = host.window({
        intercept: async ({ path }, send) => {
          if (blockOldStatus && path === organizePaths.status) throw new TypeError('old host disconnected')
          const response = await send()
          if (path !== organizePaths.cancel) return response
          blockOldStatus = true
          closedOnHost.resolve(response.status)
          if (delayedReply) {
            await finishReply.promise
            return response
          }
          throw new TypeError('synthetic release response loss')
        },
      })
      if (delayedReply) {
        h.storage.setItem('dsh-session-grove.organize.run.v1', JSON.stringify({ profileId: 'default', runId: host.runId }))
      }
      await openAndRefresh(h)
      const ready = await waitForController(h, (snapshot) => snapshot.stopAction === 'release')
      assert.equal(ready.run.draftRevision, 2)
      assert.equal(ready.run.applyRevision, 3)
      assert.equal(delayedReply ? h.run.regenerate() : h.run.requestDismiss(), true)
      const stopping = confirmCurrentPrompt(h.run)
      assert.equal(await closedOnHost.promise, 200)
      assert.equal(h.run.getSnapshot().stopPending, 'release')
      if (!delayedReply) assert.equal(await stopping, false)
      await host.remount()
      blockOldStatus = false
      h.run.retryObservation()
      const closed = await waitForController(h, (snapshot) => !snapshot.checkingRun && snapshot.run?.state === 'closed' &&
        snapshot.run.hostEpoch !== ready.run.hostEpoch)
      assert.equal(closed.run.runId, host.runId)
      assert.equal(closed.run.seq, 0)
      assert.ok(closed.run.seq < ready.run.seq)
      assert.equal(closed.run.draftRevision, undefined)
      assert.equal(closed.run.applyRevision, undefined)
      assert.equal(closed.stopPending, null)
      assert.equal(closed.stopError, null)
      assert.equal(closed.state, 'closed')
      assert.equal(closed.open, true)
      assert.equal(closed.canDismiss, true)
      assert.equal(h.run.requestDismiss(), true)
      assert.equal(h.run.getSnapshot().open, false)

      if (delayedReply) {
        skipFirstUse(h)
        await openAndRefresh(h)
        await waitForController(h, (snapshot) => snapshot.canStart)
        assert.equal(await estimateForConfirmation(h), true)
        const newer = h.run.getSnapshot()
        finishReply.resolve()
        assert.equal(await stopping, false)
        assert.equal(h.run.getSnapshot(), newer)
      }
      assert.deepEqual(host.requests.filter(({ path }) => path === organizePaths.cancel).map(({ body }) => body), [{
        protocol: ORGANIZE_PROTOCOL, profileId: ready.run.profileId, runId: ready.run.runId,
        hostEpoch: ready.run.hostEpoch, action: 'release', planId: ready.plan.planId, expectedState: 'ready',
        draftRevision: ready.run.draftRevision, applyRevision: ready.run.applyRevision,
      }])
      assert.equal(h.api.calls.some(({ name }) => name === 'start'), false)
      await host.assertNoWrites(h)
    })
  }
})
