import assert from 'node:assert/strict'
import test from 'node:test'
import {
  EMPTY_SNAPSHOT,
  actionDescriptorsFor,
  cancelPromptModel,
  connectionNoticeModel,
  effectivePhase,
  failedBodyModel,
  previewSummaryOf,
  progressDetailsModel,
  progressTitleModel,
  runSubstepModel,
  snapshotForDisplay,
  stageItemsModel,
  tailHintModel,
  usageModel,
  viewBucket,
} from '../../src/core/organize-dialog-state.js'

test('snapshotForDisplay projects authoritative apply-unknown and applying states without overwriting matching receipts', () => {
  const base = { ...EMPTY_SNAPSHOT, state: 'ready', canEdit: true, canRetryApply: true, canDismiss: true }

  const unknownFromReady = snapshotForDisplay({ ...base, run: { state: 'apply-unknown' } })
  assert.equal(unknownFromReady.state, 'ready')
  assert.equal(unknownFromReady.applyUnknown, true)
  assert.equal(unknownFromReady.canEdit, false)
  assert.equal(unknownFromReady.canRetryApply, false)

  const unknownFromChecking = snapshotForDisplay({ ...base, state: 'checking', run: { state: 'apply-unknown' } })
  assert.equal(unknownFromChecking.state, 'apply-unknown')
  assert.equal(unknownFromChecking.applyUnknown, true)

  const applyingLedByStatus = snapshotForDisplay({ ...base, run: { state: 'applying', applyOutcome: 'applying' } })
  assert.equal(applyingLedByStatus.state, 'applying')
  assert.equal(applyingLedByStatus.canDismiss, false)

  const rejectedApplying = snapshotForDisplay({ ...base, run: { state: 'applying', applyOutcome: 'rejected' } })
  assert.equal(rejectedApplying.state, 'ready')

  const matchingReceipt = { ...base, state: 'done', hasMatchingReceipt: true, run: { state: 'apply-unknown' } }
  assert.equal(snapshotForDisplay(matchingReceipt), matchingReceipt)
})

test('effectivePhase resolves every lifecycle state, error fallback, and live run stage', () => {
  assert.equal(effectivePhase({ state: 'done' }), 'done')
  assert.equal(effectivePhase({ state: 'applying' }), 'apply')
  assert.equal(effectivePhase({ state: 'apply-unknown' }), 'apply')
  assert.equal(effectivePhase({ state: 'ready', applyUnknown: true }), 'apply')
  assert.equal(effectivePhase({ state: 'ready', applyUnknown: false }), 'preview')
  assert.equal(effectivePhase({ state: 'idle' }), 'scan')
  assert.equal(effectivePhase({ state: 'estimating' }), 'scan')
  assert.equal(effectivePhase({ state: 'confirming' }), 'scan')
  assert.equal(effectivePhase({ state: 'retry-admission' }), 'scan')
  assert.equal(effectivePhase({ state: 'failed', error: { stage: 'cluster' } }), 'cluster')
  assert.equal(effectivePhase({ state: 'failed', error: { stage: 'unknown' } }), 'model')
  assert.equal(effectivePhase({ state: 'checking', run: { stage: 'quick' } }), null)
  assert.equal(effectivePhase({ state: 'running', run: { stage: 'summary' } }), 'summary')
  assert.equal(effectivePhase({ state: 'running', run: { stage: 'bogus' } }), null)
})

test('progressTitleModel maps checking, cancelling, known phases, and fallback cleanly', () => {
  assert.deepEqual(progressTitleModel({ state: 'checking' }, null), { key: 'organize.run.checking' })
  assert.deepEqual(progressTitleModel({ state: 'running', run: null }, null), { key: 'organize.run.checking' })
  assert.deepEqual(progressTitleModel({ state: 'running', run: { state: 'cancelling' } }, 'quick'), { key: 'organize.run.cancelling' })
  assert.deepEqual(progressTitleModel({ state: 'running', run: { state: 'running' } }, 'cluster'), { key: 'organize.run.cluster' })
  assert.deepEqual(progressTitleModel({ state: 'running', run: { state: 'running' } }, 'unknown'), { key: 'organize.starting' })
})

test('runSubstepModel covers Quick and Deep substeps, active transitions, and non-model suppression', () => {
  assert.equal(runSubstepModel({ state: 'estimating', mode: 'quick' }, 'quick'), null)
  assert.equal(runSubstepModel({ state: 'running', mode: 'quick' }, 'scan'), null)
  assert.equal(runSubstepModel({ state: 'ready', mode: 'deep' }, 'preview'), null)

  assert.deepEqual(runSubstepModel({ state: 'running', mode: 'quick' }, 'quick'), {
    mode: 'quick',
    phase: 'quick',
    steps: [
      { id: 'quick', key: 'organize.run.substepQuick', state: 'active' },
      { id: 'validate', key: 'organize.run.substepValidate', state: 'pending' },
    ],
  })

  assert.deepEqual(runSubstepModel({ state: 'running', mode: 'quick' }, 'validate'), {
    mode: 'quick',
    phase: 'validate',
    steps: [
      { id: 'quick', key: 'organize.run.substepQuick', state: 'done' },
      { id: 'validate', key: 'organize.run.substepValidate', state: 'active' },
    ],
  })

  assert.deepEqual(runSubstepModel({ state: 'running', mode: 'deep' }, 'cluster'), {
    mode: 'deep',
    phase: 'cluster',
    steps: [
      { id: 'summary', key: 'organize.run.substepSummary', state: 'done' },
      { id: 'cluster', key: 'organize.run.substepCluster', state: 'active' },
      { id: 'validate', key: 'organize.run.substepValidate', state: 'pending' },
    ],
  })

  assert.deepEqual(runSubstepModel({ state: 'running', mode: 'deep' }, 'validate'), {
    mode: 'deep',
    phase: 'validate',
    steps: [
      { id: 'summary', key: 'organize.run.substepSummary', state: 'done' },
      { id: 'cluster', key: 'organize.run.substepCluster', state: 'done' },
      { id: 'validate', key: 'organize.run.substepValidate', state: 'active' },
    ],
  })
})

test('tailHintModel triggers only during the tail batch and distinguishes summary vs batch copy', () => {
  const mk = (progress, state = 'running', runState = 'running') => ({
    state,
    run: { state: runState, progress },
  })

  // Triggered in summary -> tailWaitingSessions
  assert.deepEqual(tailHintModel(mk({ total: 5, processed: 3, inFlight: 2 }), 'summary'), {
    key: 'organize.run.tailWaitingSessions',
    params: { remaining: 2 },
    remaining: 2,
  })
  // Triggered in quick & cluster -> tailWaiting
  assert.deepEqual(tailHintModel(mk({ total: 4, processed: 3, inFlight: 1 }), 'quick'), {
    key: 'organize.run.tailWaiting',
    params: { remaining: 1 },
    remaining: 1,
  })
  assert.deepEqual(tailHintModel(mk({ total: 4, processed: 2, inFlight: 3 }), 'cluster'), {
    key: 'organize.run.tailWaiting',
    params: { remaining: 2 },
    remaining: 2,
  })

  // Non-triggering boundaries
  assert.equal(tailHintModel(mk({ total: 5, processed: 2, inFlight: 2 }), 'quick'), null, 'still queued batches left')
  assert.equal(tailHintModel(mk({ total: 1, processed: 0, inFlight: 1 }), 'quick'), null, 'single-batch run')
  assert.equal(tailHintModel(mk({ total: 4, processed: 0, inFlight: 4 }), 'quick'), null, 'nothing finished yet')
  assert.equal(tailHintModel(mk({ total: 4, processed: 4, inFlight: 1 }), 'quick'), null, 'already completed')
  assert.equal(tailHintModel(mk({ total: 4, processed: 3, inFlight: 0 }), 'quick'), null, 'nothing in flight')
  assert.equal(tailHintModel(mk({ total: 4, processed: 3, inFlight: 1 }, 'estimating'), 'quick'), null, 'estimating')
  assert.equal(tailHintModel(mk({ total: 4, processed: 3, inFlight: 1 }, 'running', 'cancelling'), 'quick'), null, 'cancelling')
  assert.equal(tailHintModel(mk({ total: 4, processed: 3, inFlight: 1 }), 'validate'), null, 'non-batch phase')
})

test('viewBucket and previewSummaryOf derive stable UI buckets and summary counts', () => {
  assert.equal(viewBucket('ready', false, 'detach'), 'cancel:detach')
  assert.equal(viewBucket('idle', true, false), 'first-use')
  assert.equal(viewBucket('idle', false, false), 'setup')
  assert.equal(viewBucket('estimating', false, false), 'setup')
  assert.equal(viewBucket('confirming', false, false), 'setup')
  assert.equal(viewBucket('running', false, false), 'running')
  assert.equal(viewBucket('checking', false, false), 'running')
  assert.equal(viewBucket('retry-admission', false, false), 'running')
  assert.equal(viewBucket('ready', false, false), 'ready')
  assert.equal(viewBucket('done', false, false), 'done')
  assert.equal(viewBucket('failed', false, false), 'terminal')
  assert.equal(viewBucket('expired', false, false), 'terminal')

  const precomputed = { newGroups: 2, moveCount: 5, fromUngrouped: 3, fromGrouped: 2, unchangedCount: 1, pendingCount: 0, skippedCount: 1 }
  assert.equal(previewSummaryOf({ summary: precomputed }), precomputed)

  assert.deepEqual(
    previewSummaryOf({
      groups: [{ items: [{ selected: true }, { selected: false }] }],
      existing: [{ items: [{ selected: true }] }],
      pending: [{ sessionId: 'p1' }],
      unchanged: [{ sessionId: 'u1' }, { sessionId: 'u2' }],
      skipped: [{ sessionId: 'k1' }],
    }),
    {
      newGroups: 1,
      moveCount: 2,
      fromUngrouped: 2,
      fromGrouped: 0,
      unchangedCount: 2,
      pendingCount: 1,
      skippedCount: 1,
    },
  )
})

test('stageItemsModel, progressDetailsModel, connectionNoticeModel, usageModel, cancelPromptModel, failedBodyModel, and actionDescriptorsFor cover core dialog states', () => {
  assert.deepEqual(
    stageItemsModel({ phase: 'cluster', failed: false, done: false }).map(({ key, state }) => [key, state]),
    [['scan', 'done'], ['model', 'active'], ['preview', 'pending'], ['apply', 'pending']],
  )
  assert.deepEqual(
    stageItemsModel({ phase: 'apply', failed: true, done: false }).map(({ key, state }) => [key, state]),
    [['scan', 'done'], ['model', 'done'], ['preview', 'done'], ['apply', 'failed']],
  )
  assert.deepEqual(
    stageItemsModel({ phase: 'done', failed: false, done: true }).map(({ key, state }) => [key, state]),
    [['scan', 'done'], ['model', 'done'], ['preview', 'done'], ['apply', 'done']],
  )

  const details = progressDetailsModel({
    state: 'running',
    run: { progress: { total: 4, processed: 3, succeeded: 2, skipped: 1, retrying: 0, inFlight: 1 } },
  }, 'quick')
  assert.equal(details.determinate, true)
  assert.equal(details.percent, 75)
  assert.equal(details.processed.key, 'organize.run.processedBatches')
  assert.equal(details.inFlight, 1)

  assert.equal(connectionNoticeModel({ state: 'ready', connection: 'connected' }), null)
  assert.equal(connectionNoticeModel({ state: 'running', connection: 'reconnecting' }).key, 'organize.run.reconnecting')
  assert.equal(connectionNoticeModel({ state: 'running', statusError: { code: 'organize-run-busy' } }).key, 'organize.run.profileBusy')

  assert.equal(usageModel(null), null)
  assert.equal(usageModel({ calls: 2, totalTokens: 500, completeness: 'reported' }).key, 'organize.run.usageReported')
  assert.equal(usageModel({ calls: 2, totalTokens: null, completeness: 'partial' }).key, 'organize.run.usagePartialUnknown')
  assert.equal(usageModel({ calls: 1, totalTokens: null, completeness: 'unreported' }).key, 'organize.run.usageUnreported')

  assert.equal(cancelPromptModel('later').titleKey, 'organize.preview.later')
  assert.equal(cancelPromptModel('release').titleKey, 'organize.run.release')
  assert.equal(cancelPromptModel('detach').titleKey, 'organize.run.detach')
  assert.equal(cancelPromptModel('cancel').titleKey, 'organize.cancel.title')

  const failed = failedBodyModel({
    error: { code: 'organize-llm-failed', key: 'organize.failed.truncated', params: { reason: 'truncated', truncated: true }, elapsedMs: 1200 },
    run: { state: 'failed', acceptedAt: 1000, updatedAt: 4900 },
  })
  assert.equal(failed.detail, 'organize-llm-failed / truncated / truncated')
  assert.equal(failed.elapsedSeconds, 3)

  const readyApply = actionDescriptorsFor({
    ...EMPTY_SNAPSHOT,
    state: 'ready',
    canReconfigure: true,
    canDeferPreview: true,
    canEdit: true,
    canApply: true,
  }, false)
  assert.deepEqual(readyApply.map((a) => a.id), ['reconfigure', 'later', 'apply'])

  const cancelConfirm = actionDescriptorsFor({
    ...EMPTY_SNAPSHOT,
    cancelPrompt: 'release',
    cancelPromptToken: 'tok-1',
  }, false)
  assert.deepEqual(cancelConfirm.map((a) => [a.id, a.labelKey, a.arg]), [
    ['cancel-dismiss', 'dialog.cancel', 'tok-1'],
    ['cancel-confirm', 'organize.run.release', 'tok-1'],
  ])
})
