import assert from 'node:assert/strict'
import test from 'node:test'
import { openOrganizeRunRecovery } from '../../src/host/organize-run-recovery.js'
import { createOrganizeRunCoordinator } from '../../src/host/organize-run-coordinator.js'
import { makeTempStore } from './helpers.js'

const identity = { profileId: 'default', runId: 'test-run', hostEpoch: 'test-epoch', planId: 'test-plan' }
const item = { sessionId: 's1', title: 'session one', updatedAt: 20, current: false, running: false,
  confidence: 'high', selected: true, pending: false, target: { kind: 'new', ref: 'n1' }, warnings: [] }
const base = { groups: null, items: [] }
const edits = { groups: [{ ref: 'n1', name: 'Renamed', parentId: null }], items: [] }
const digest = 'a'.repeat(64)
const record = {
  planId: identity.planId, profileId: identity.profileId, docRevision: 0, baselineDigest: digest, explicitModel: true,
  sameParentOnly: false, mode: 'quick', deduplicate: true, groupIdNonce: 'test-nonce',
  sessions: [{ id: 's1', title: digest, fingerprint: digest }],
}
const preview = {
  ok: true, planId: identity.planId, snapshot: { profileId: identity.profileId, docRevision: 0, capturedAt: 50,
    mode: 'quick', logic: { preset: '', custom: false } },
  items: [item], groups: [{ ref: 'n1', name: 'Suggested', parentId: null }], warnings: [],
  estimate: { calls: 1, inputTokens: 2, outputTokens: 1, totalTokens: 3, timeMs: 2 }, usage: null,
}
const apply = { ...identity, attemptId: 'attempt-one', draftRevision: 0, applyRevision: 0, baseRevision: 0 }
const exactError = (code) => ({ code })

const setup = async (t, options = {}) => {
  const { filePath } = await makeTempStore(t)
  const { dirname } = await import('node:path')
  const storageDir = dirname(filePath)
  let storedFailure
  let now = 100
  let casCalls = 0
  let modelCalls = 0
  const notifications = []
  const jobs = new Set()
  const open = async (hostEpoch) => {
    const disk = await openOrganizeRunRecovery({ storageDir, hostEpoch })
    const coordinator = createOrganizeRunCoordinator({
      hostEpoch, now: () => now,
      recovery: {
        ...disk,
        write: async (next, previous, verify) => {
          const fault = await storedFailure?.(next)
          if (fault === 'before') return 'unchanged'
          if (fault === 'unknown') return 'unknown'
          const disposition = await disk.write(next, previous, verify)
          if (fault === 'ack') throw new Error('synthetic lost acknowledgement')
          return disposition
        },
      },
      schedule: (operation, delay) => {
        const job = { operation, at: now + delay }
        jobs.add(job)
        return () => jobs.delete(job)
      },
      validateBaseline: async () => {},
      execute: async () => { modelCalls += 1; return { ...preview, record } },
      validateDraft: async (_run, value) => value,
      prepareApply: async () => ({ applied: [{ sessionId: 's1', groupId: 'g1' }], skipped: [] }),
      commitApply: async () => { casCalls += 1; return options.commit ? options.commit() : { kind: 'ok', revision: 1 } },
      notify: (...value) => notifications.push(value),
    })
    t.after(() => coordinator.dispose())
    await coordinator.initialize()
    return coordinator
  }
  const coordinator = await open(identity.hostEpoch)
  const advance = async (ms = 0) => {
    now += ms
    const due = [...jobs].filter((job) => job.at <= now)
    for (const job of due) jobs.delete(job)
    await Promise.all(due.map(({ operation }) => operation()))
  }
  const start = async () => {
    const { token } = coordinator.issue({
      ...identity, docRevision: 0, baselineDigest: digest, protocol: 'background-v2',
      request: { mode: 'quick' }, estimate: { totalTokens: 3 },
    })
    await coordinator.start({ ...identity, protocol: 'background-v2', ticket: token, confirmDeep: false, allowOverLimit: false })
    await advance()
  }
  return { coordinator, open, start, notifications, counts: () => ({ casCalls, modelCalls }),
    fault: (failure) => { storedFailure = failure },
    advance, now: () => now, scheduled: () => jobs.size }
}

test('durable ready, lost draft ACK and stale CAS preserve the exact preview across epochs', async (t) => {
  const h = await setup(t)
  await h.start()
  const draft = { ...identity, draftRevision: 0, edits }
  h.fault((next) => next.active?.draftRevision === 1 ? 'ack' : undefined)
  assert.deepEqual(await h.coordinator.draft(draft), { ok: true, draftRevision: 1, edits })
  h.fault()
  assert.deepEqual(await h.coordinator.draft(draft), { ok: true, draftRevision: 1, edits })
  await assert.rejects(h.coordinator.draft({ ...draft, edits: base }), {
    code: 'organize-draft-conflict', draftRevision: 1,
  })
  await h.coordinator.dispose()
  const reopened = await h.open('new-epoch')
  const result = await reopened.result(identity.profileId, identity.runId)
  assert.equal(result.run.hostEpoch, 'new-epoch')
  assert.equal(result.run.expiresAt, null)
  assert.deepEqual(result.edits, edits)
  assert.deepEqual(result.groups, preview.groups)
  await assert.rejects(reopened.draft(draft), exactError('organize-run-conflict'))
  assert.deepEqual(h.counts(), { casCalls: 0, modelCalls: 1 })
})

test('ready write failure retains a read-only result and retryReady spends zero calls', async (t) => {
  const h = await setup(t)
  h.fault((next) => next.active?.state === 'ready' ? 'before' : undefined)
  await h.start()
  const result = await h.coordinator.result(identity.profileId, identity.runId)
  assert.equal(result.run.state, 'preview-unsaved')
  assert.equal(result.editable, false)
  assert.equal(result.draftRevision, null)
  await assert.rejects(h.coordinator.apply(apply), exactError('organize-run-not-ready'))
  h.fault()
  const save = { ...identity, action: 'retryReady' }
  assert.equal((await h.coordinator.draft(save)).run.state, 'ready')
  assert.equal((await h.coordinator.draft(save)).draftRevision, 0)
  assert.deepEqual(h.counts(), { casCalls: 0, modelCalls: 1 })
})

test('confirmed CAS returns one receipt and notification even if terminal settlement fails', async (t) => {
  const h = await setup(t)
  await h.start()
  h.fault((next) => next.lastReceipt?.receipt.attemptId === apply.attemptId ? 'before' : undefined)
  const success = await h.coordinator.apply(apply)
  assert.deepEqual(success.receipt.applied, [{ sessionId: 's1', groupId: 'g1', title: 'session one' }])
  assert.equal(success.receipt.afterRevision, 1)
  assert.deepEqual(await h.coordinator.apply(apply), success)
  assert.equal((await h.coordinator.status(identity.profileId, identity.runId)).settling, true)
  assert.deepEqual(await h.coordinator.result(identity.profileId, identity.runId), success)
  assert.deepEqual(h.notifications, [[1, identity.profileId]])
  assert.deepEqual(h.counts(), { casCalls: 1, modelCalls: 1 })
  await h.coordinator.dispose()
  const reopened = await h.open('after-crash')
  const result = await reopened.result(identity.profileId, identity.runId)
  assert.equal(result.run.state, 'apply-unknown')
  assert.equal(result.editable, false)
  assert.deepEqual(h.counts(), { casCalls: 1, modelCalls: 1 })
})

test('known rejection advances apply identity and old discard confirmation cannot clear the preview', async (t) => {
  const h = await setup(t, { commit: () => ({ kind: 'conflict', revision: 0 }) })
  await h.start()
  const discard = { ...identity, action: 'release', expectedState: 'ready', draftRevision: 0, applyRevision: 0 }
  h.fault((next) => next.active?.lastRejection ? 'before' : undefined)
  await assert.rejects(h.coordinator.apply(apply), { code: 'organize-stale', attemptId: apply.attemptId,
    applyOutcome: 'rejected', applyRevision: 1, settling: true })
  await assert.rejects(h.coordinator.apply(apply), { code: 'organize-stale', attemptId: apply.attemptId })
  assert.deepEqual(h.counts(), { casCalls: 1, modelCalls: 1 })
  h.fault()
  await h.advance(1000)
  assert.equal((await h.coordinator.status(identity.profileId, identity.runId)).state, 'ready')
  await assert.rejects(h.coordinator.cancel(discard), exactError('organize-run-conflict'))
  assert.equal((await h.coordinator.result(identity.profileId, identity.runId)).draftRevision, 0)
  assert.deepEqual(h.counts(), { casCalls: 1, modelCalls: 1 })
})

test('intent write rejected before rename retires the original identity without CAS', async (t) => {
  const h = await setup(t)
  await h.start()
  h.fault((next) => next.active?.state === 'applying' ? 'before' : undefined)
  await assert.rejects(h.coordinator.apply(apply), {
    status: 503, code: 'organize-run-io', applyOutcome: 'rejected', attemptId: apply.attemptId, applyRevision: 1,
  })
  h.fault()
  await assert.rejects(h.coordinator.apply(apply), {
    code: 'organize-run-io', applyOutcome: 'rejected', applyRevision: 1,
  })
  assert.deepEqual(h.counts(), { casCalls: 0, modelCalls: 1 })
  const { receipt } = await h.coordinator.apply({ ...apply, attemptId: 'attempt-two', applyRevision: 1 })
  assert.equal(receipt.attemptId, 'attempt-two')
  assert.deepEqual(h.counts(), { casCalls: 1, modelCalls: 1 })
})

test('ambiguous intent confirmation never calls CAS and never discards the preview automatically', async (t) => {
  const h = await setup(t)
  await h.start()
  h.fault((next) => next.active?.state === 'applying' ? 'unknown' : undefined)
  await assert.rejects(h.coordinator.apply(apply), {
    code: 'organize-apply-unknown', applyOutcome: 'unknown', attemptId: apply.attemptId,
  })
  await assert.rejects(h.coordinator.apply(apply), exactError('organize-apply-unknown'))
  const result = await h.coordinator.result(identity.profileId, identity.runId)
  assert.equal(result.editable, false)
  assert.equal(result.run.state, 'apply-unknown')
  assert.deepEqual(result.groups, preview.groups)
  assert.deepEqual(h.counts(), { casCalls: 0, modelCalls: 1 })
})

test('Apply receipt settlement owns the timer while queued and writing, without repeating CAS or notification', async (t) => {
  const h = await setup(t)
  await h.start()
  const entered = Promise.withResolvers()
  const write = Promise.withResolvers()
  const attempts = []
  h.fault(async (next) => {
    if (!next.lastReceipt) return
    attempts.push({ at: h.now(), next })
    if (attempts.length === 2) { entered.resolve(); await write.promise }
    if (attempts.length < 3) return 'before'
  })
  const result = await h.coordinator.apply(apply)
  const status = () => h.coordinator.status(identity.profileId, identity.runId)
  const checking = Promise.withResolvers()
  const verify = Promise.withResolvers()
  const replay = h.coordinator.apply(apply, { recheckRegistry: () => { checking.resolve(); return verify.promise } })
  await checking.promise
  const scheduled = h.advance(1000)
  let whileQueued
  let queuedOverlap
  try {
    whileQueued = await status()
    queuedOverlap = h.advance()
  } finally {
    verify.resolve()
  }
  await entered.promise
  let duringWrite
  let writeOverlap
  try {
    duringWrite = await h.coordinator.result(identity.profileId, identity.runId)
    writeOverlap = h.advance()
  } finally {
    write.resolve()
  }
  const [replayed] = await Promise.all([replay, scheduled, queuedOverlap, writeOverlap])
  assert.equal(whileQueued.settling, true)
  assert.deepEqual(replayed, result)
  assert.deepEqual(duringWrite, result)
  assert.deepEqual(attempts.map(({ at }) => at), [100, 1100])
  assert.equal((await status()).settling, true)
  assert.equal(h.scheduled(), 1)
  await h.advance(999)
  assert.equal(attempts.length, 2)
  await h.advance(1)
  assert.deepEqual(attempts.map(({ at }) => at), [100, 1100, 2100])
  assert.deepEqual(attempts.map(({ next }) => next), Array(3).fill(attempts[0].next))
  assert.equal((await h.coordinator.status(identity.profileId, identity.runId)).settling, false)
  assert.equal(h.scheduled(), 0)
  await h.advance(1000)
  assert.equal(attempts.length, 3)
  await h.coordinator.dispose()
  const restarted = await h.open('new-epoch')
  assert.deepEqual(await restarted.result(identity.profileId, identity.runId), result)
  assert.deepEqual(h.counts(), { casCalls: 1, modelCalls: 1 })
  assert.deepEqual(h.notifications, [[1, identity.profileId]])
})
