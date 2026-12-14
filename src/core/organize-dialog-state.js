/**
 * Pure smart-organize dialog state derivation and plain view-data descriptors.
 *
 * Strictly pure: zero React, DOM, DSH, `node:*`, `Intl`, or translator calls.
 * Every helper returns plain data descriptors that `src/client/organize-dialog.js`
 * renders with thin `h(...)` + `t(...)` wrappers.
 */

export const EMPTY_SNAPSHOT = Object.freeze({
  state: 'idle',
  open: false,
  firstUse: false,
  editable: false,
  mode: 'quick',
  logic: { preset: '', text: '' },
  entry: { disabled: true, key: null, params: null },
  model: null,
  counts: null,
  estimate: null,
  usage: null,
  overLimit: false,
  confirm: null,
  plan: null,
  preview: {
    groups: [], existing: [], pending: [], unchanged: [], skipped: [], summary: null,
    warnings: [], empty: false, logicUsed: '', limitHint: false,
  },
  applied: [],
  skipped: [],
  error: null,
  undo: { available: false, reason: null },
  cancelPrompt: false,
  cancelPromptToken: null,
  canCloseAndKeepRun: false,
  canReconfigure: false,
  runConcurrency: null,
  canApply: false,
  selectedCount: 0,
})

const RUN_PHASES = Object.freeze({
  accepted: [0, 'organize.run.accepted'],
  preflight: [0, 'organize.run.preflight'],
  scan: [0, 'organize.progress.scan'],
  model: [1, 'organize.starting'],
  summary: [1, 'organize.run.summary'],
  quick: [1, 'organize.run.quick'],
  cluster: [1, 'organize.run.cluster'],
  validate: [1, 'organize.run.validate'],
  preview: [2, 'organize.run.preview'],
  apply: [3, 'organize.applying'],
})

const STAGES = Object.freeze([
  ['scan', 'organize.stage.scan'],
  ['model', 'organize.stage.model'],
  ['preview', 'organize.preview.title'],
  ['apply', 'organize.apply'],
])

const isAcceptedAt = (value) => Number.isFinite(value) && value >= 0

const secondsFor = (milliseconds) => Math.max(0, Math.floor(milliseconds / 1000))

const isProfileBusy = (snapshot) => snapshot?.statusError?.code === 'organize-run-busy'

/** Project a controller snapshot for display when host status leads Result. */
export const snapshotForDisplay = (snapshot) => {
  const { state, run } = snapshot
  if (snapshot.hasMatchingReceipt) return snapshot
  // Status can report Apply before Result supplies a preview to render.
  if (run?.state === 'apply-unknown') {
    return {
      ...snapshot, state: state === 'ready' ? state : 'apply-unknown', applyUnknown: true, canEdit: false, canRetryApply: false,
    }
  }
  if (run?.state === 'applying' && state !== 'applying' && run.applyOutcome !== 'rejected') {
    return { ...snapshot, state: 'applying', canDismiss: false }
  }
  return snapshot
}

/** Resolve the effective progress phase identifier from a display snapshot. */
export const effectivePhase = ({ state, run, error, applyUnknown } = {}) => {
  if (state === 'done') return 'done'
  if (state === 'applying' || state === 'apply-unknown' || (state === 'ready' && applyUnknown)) return 'apply'
  if (state === 'ready') return 'preview'
  if (state === 'idle' || state === 'estimating' || state === 'confirming' || state === 'retry-admission') return 'scan'
  if (error) return Object.hasOwn(RUN_PHASES, error.stage) ? error.stage : 'model'
  if (state === 'checking') return null
  return Object.hasOwn(RUN_PHASES, run?.stage) ? run.stage : null
}

/** Pure descriptor for the running-card progress title. */
export const progressTitleModel = (snapshot, phase) => {
  if (phase === null && (snapshot?.state === 'checking' || (snapshot?.state === 'running' && !snapshot?.run))) {
    return { key: 'organize.run.checking' }
  }
  if (snapshot?.run?.state === 'cancelling') return { key: 'organize.run.cancelling' }
  return { key: RUN_PHASES[phase]?.[1] ?? 'organize.starting' }
}

/** Pure descriptor for Quick/Deep substeps during active model execution. */
export const runSubstepModel = (snapshot, phase) => {
  if (snapshot?.state === 'estimating') return null
  const isDeep = phase === 'summary' || phase === 'cluster' || (phase === 'validate' && snapshot?.mode === 'deep')
  const isQuick = phase === 'quick' || (phase === 'validate' && snapshot?.mode !== 'deep')
  if (!isDeep && !isQuick) return null
  const definitions = isDeep
    ? [
        ['summary', 'organize.run.substepSummary'],
        ['cluster', 'organize.run.substepCluster'],
        ['validate', 'organize.run.substepValidate'],
      ]
    : [
        ['quick', 'organize.run.substepQuick'],
        ['validate', 'organize.run.substepValidate'],
      ]
  const activeIndex = definitions.findIndex(([id]) => id === phase)
  const steps = definitions.map(([id, key], index) => ({
    id,
    key,
    state: index < activeIndex ? 'done' : index === activeIndex ? 'active' : 'pending',
  }))
  return { mode: isDeep ? 'deep' : 'quick', phase, steps }
}

/** Pure descriptor for the tail-batch waiting hint, or `null` when inactive. */
export const tailHintModel = (snapshot, phase) => {
  if (snapshot?.state === 'estimating' || snapshot?.run?.state === 'cancelling') return null
  if (phase !== 'summary' && phase !== 'quick' && phase !== 'cluster') return null
  const progress = snapshot?.run?.progress
  if (!Number.isInteger(progress?.total) || progress.total <= 1) return null
  if (!Number.isInteger(progress?.processed) || progress.processed <= 0 || progress.processed >= progress.total) return null
  if (!Number.isInteger(progress?.inFlight) || progress.inFlight <= 0) return null
  if (progress.processed + progress.inFlight < progress.total) return null
  const remaining = progress.total - progress.processed
  const key = phase === 'summary' ? 'organize.run.tailWaitingSessions' : 'organize.run.tailWaiting'
  return { key, params: { remaining }, remaining }
}

/** Map current dialog state into a coarse scroll-reset view bucket. */
export const viewBucket = (state, firstUse, cancelPrompt) => {
  if (cancelPrompt) return `cancel:${cancelPrompt}`
  if (firstUse) return 'first-use'
  if (state === 'idle' || state === 'estimating' || state === 'confirming') return 'setup'
  if (state === 'running' || state === 'checking' || state === 'retry-admission') return 'running'
  if (state === 'ready') return 'ready'
  if (state === 'done') return 'done'
  return 'terminal'
}

/** Return the summary counters for a preview object, computing a fallback when omitted. */
export const previewSummaryOf = (preview) => {
  if (preview?.summary && typeof preview.summary === 'object') return preview.summary
  const groups = Array.isArray(preview?.groups) ? preview.groups : []
  const existing = Array.isArray(preview?.existing) ? preview.existing : []
  const pending = Array.isArray(preview?.pending) ? preview.pending : []
  const unchanged = Array.isArray(preview?.unchanged) ? preview.unchanged : []
  const skipped = Array.isArray(preview?.skipped) ? preview.skipped : []
  const allActive = [...groups, ...existing].flatMap((section) => Array.isArray(section?.items) ? section.items : [])
  const moveCount = allActive.filter((item) => item?.selected === true).length
  return {
    newGroups: groups.length,
    moveCount,
    fromUngrouped: moveCount,
    fromGrouped: 0,
    unchangedCount: unchanged.length,
    pendingCount: pending.length,
    skippedCount: skipped.length,
  }
}

/** Pure descriptor list for the four top-level organize stage pills. */
export const stageItemsModel = ({ phase, failed = false, done = false } = {}) => {
  const active = done ? STAGES.length : (RUN_PHASES[phase]?.[0] ?? -1)
  return STAGES.map(([key, labelKey], index) => ({
    key,
    labelKey,
    state: index < active ? 'done' : index === active ? (failed ? 'failed' : 'active') : 'pending',
  }))
}

/** Pure descriptor for the running progress bar & detail counters. */
export const progressDetailsModel = (snapshot, phase) => {
  const progress = snapshot?.run?.progress
  const estimating = snapshot?.state === 'estimating'
  const processedKey = phase === 'summary' || phase === 'scan' ? 'organize.run.processedSessions'
    : phase === 'quick' || phase === 'cluster' ? 'organize.run.processedBatches' : 'organize.run.processed'
  const tally = Boolean(progress && (phase === 'summary' || phase === 'quick' || phase === 'cluster'))
  const inFlight = !estimating && Number.isInteger(progress?.inFlight) && progress.inFlight > 0
  const determinate = !estimating && Number.isInteger(progress?.total) && progress.total > 0
  const clampedProcessed = determinate ? Math.min(progress.processed, progress.total) : 0
  const percent = determinate ? Math.min(100, Math.max(0, Math.round((clampedProcessed * 100) / progress.total))) : null
  return {
    processed: Number.isInteger(progress?.total) ? { key: processedKey, processed: progress.processed, total: progress.total } : null,
    tally: tally ? { succeeded: progress.succeeded, skipped: progress.skipped, retrying: progress.retrying } : null,
    inFlight: inFlight ? progress.inFlight : null,
    determinate,
    clampedProcessed,
    total: determinate ? progress.total : null,
    percent,
  }
}

/** Pure descriptor for the top connection/status notice banner, or `null` when hidden. */
export const connectionNoticeModel = (snapshot) => {
  const error = snapshot?.statusError ?? snapshot?.applyResultError
  const busy = isProfileBusy(snapshot)
  const reconnecting = snapshot?.connection === 'reconnecting'
  const resultUnavailable = snapshot?.error?.key === 'organize.run.statusUnavailable'
  if (!busy && (snapshot?.state === 'done' || (!error && !reconnecting && !resultUnavailable))) return null
  const key = busy ? 'organize.run.profileBusy'
    : error?.key ?? (reconnecting ? 'organize.run.reconnecting' : 'organize.run.statusUnavailable')
  return {
    key,
    role: error || resultUnavailable ? 'alert' : 'status',
    testId: key === 'organize.run.reconnecting' ? 'session-groups-organize-reconnecting' : 'session-groups-organize-status-error',
    errorCode: error?.code ?? (resultUnavailable ? snapshot.error.code : undefined),
    canCheckStatus: key === 'organize.run.statusUnavailable' || key === 'organize.run.reconnecting',
  }
}

/** Pure descriptor for the token-usage summary row, or `null` when absent. */
export const usageModel = (usage) => {
  if (!usage) return null
  const { calls, totalTokens: tokens, completeness } = usage
  const key = completeness === 'reported' ? 'organize.run.usageReported'
    : completeness === 'partial' ? (Number.isFinite(tokens) ? 'organize.run.usagePartial' : 'organize.run.usagePartialUnknown')
      : 'organize.run.usageUnreported'
  return { key, params: { calls, tokens }, completeness }
}

/** Pure descriptor for cancel/defer/release/detach confirmation copy. */
export const cancelPromptModel = (action) => {
  if (action === 'later') return { titleKey: 'organize.preview.later', bodyKey: 'organize.preview.laterWarning' }
  if (action === 'release') return { titleKey: 'organize.run.release', bodyKey: 'organize.run.releaseBody' }
  if (action === 'detach') return { titleKey: 'organize.run.detach', bodyKey: 'organize.preview.closeUnsavedWarning' }
  return { titleKey: 'organize.cancel.title', bodyKey: 'organize.cancel.body' }
}

/** Pure descriptor for the failure detail block. */
export const failedBodyModel = (snapshot) => {
  const error = snapshot?.error ?? {}
  const code = typeof error.code === 'string' && error.code !== '' ? error.code : 'organize-failed'
  const reason = typeof error.params?.reason === 'string' && error.params.reason !== '' ? error.params.reason : null
  const truncated = error.params?.truncated === true
  const detail = [code, reason, truncated ? 'truncated' : null].filter(Boolean).join(' / ')
  const run = snapshot?.run
  const elapsedMs = run?.state === 'failed' && isAcceptedAt(run.acceptedAt) && Number.isFinite(run.updatedAt)
    ? run.updatedAt - run.acceptedAt : error.elapsedMs
  const elapsedSeconds = Number.isFinite(elapsedMs) ? secondsFor(elapsedMs) : null
  return {
    bodyKey: error.key ?? 'organize.failed.body',
    bodyParams: error.params ?? undefined,
    code,
    reason,
    truncated,
    detail,
    elapsedSeconds,
  }
}

/** Pure action button descriptors for the dialog footer. */
export const actionDescriptorsFor = (snapshot, stopping) => {
  const item = (id, labelKey, action, { primary = false, disabled = false, arg } = {}) =>
    ({ id, labelKey, action, primary, disabled, arg })
  const primary = { primary: true }
  const startStyle = { ...primary, disabled: snapshot.canStart !== true }
  const confirmStyle = { ...primary, disabled: snapshot.canConfirm !== true || snapshot.editorBlocked === true }
  const detach = () => item('cancel', 'organize.run.detach', 'close', primary)
  const regenerate = () => item('regenerate', 'organize.regenerate', 'regenerate', primary)
  if (snapshot.cancelPrompt) {
    const { cancelPrompt: action, cancelPromptToken } = snapshot
    return [
      item('cancel-dismiss', action === 'cancel' || action === true ? 'organize.cancel.keep' : 'dialog.cancel',
        'dismissCancel', { arg: cancelPromptToken }),
      item('cancel-confirm', action === 'later' ? 'organize.preview.later'
        : action === 'release' ? 'organize.run.release'
          : action === 'detach' ? 'organize.run.detach' : 'organize.cancel.confirm',
      'confirmCancel', { ...primary, arg: cancelPromptToken }),
    ]
  }
  if (stopping) {
    return [item('close', 'organize.dialog.close', 'close')]
  }
  if (snapshot.state === 'applying') {
    return snapshot.applyRejected ? [] : [item('applying', 'organize.applying', null, { ...primary, disabled: true })]
  }
  if (isProfileBusy(snapshot) && snapshot.state !== 'done') return [item('close', 'organize.dialog.close', 'close', primary)]
  if (snapshot.canCloseAndKeepRun === true) return [item('cancel', 'organize.run.detach', 'closeAndKeepRun', primary)]
  if (snapshot.applyUnknown || snapshot.state === 'apply-unknown') return []
  switch (snapshot.state) {
    case 'idle':
      if (snapshot.editable && snapshot.firstUse) {
        return [item('first-ack', 'organize.first.ack', 'ackFirstUse', primary)]
      }
      return snapshot.editable ? [item('start', 'organize.estimate.action', 'start', startStyle)]
        : [item('close', 'organize.dialog.close', 'close')]
    case 'estimating':
      return []
    case 'confirming':
      return [
        item('adjust', 'organize.confirm.back', 'adjust'),
        item('confirm', 'organize.confirm.start', 'confirm', confirmStyle),
      ]
    case 'retry-admission':
      return [
        item('cancel', 'organize.run.detach', 'close'),
        item('confirm', 'organize.run.retryAdmission', 'confirm', confirmStyle),
      ]
    case 'checking':
    case 'running': {
      const stopButton = snapshot.stopAction === 'cancel'
        ? [item('stop', 'organize.run.stopAction', 'requestDismiss')]
        : []
      const primaryButton = ['queued', 'running'].includes(snapshot.run?.state) && snapshot.connection === 'connected'
        ? item('cancel', 'organize.run.background', 'close', primary)
        : detach()
      return [...stopButton, primaryButton]
    }
    case 'ready': {
      if (snapshot.run?.state === 'preview-unsaved' || snapshot.draftStatus?.kind === 'conflict') return []
      const reconfigure = snapshot.canReconfigure === true && snapshot.canRegenerate !== true
        ? [item('reconfigure', 'organize.preview.reconfigure', 'reconfigure')]
        : []
      const secondary = item('later', 'organize.preview.later', 'deferPreview', {
        disabled: snapshot.canDeferPreview !== true,
      })
      if (snapshot.canRegenerate) return [secondary, regenerate()]
      if (snapshot.canEdit === false) {
        return [...reconfigure, secondary, item('edit', 'organize.run.edit', 'claimEditor', {
          ...primary, disabled: snapshot.canClaimEditor === false,
        })]
      }
      return [...reconfigure, secondary, item('apply', 'organize.apply', 'apply', {
        ...primary, disabled: snapshot.canApply !== true,
      })]
    }
    case 'done':
      return [
        item('undo', 'organize.done.undo', 'undo', { disabled: snapshot.undo?.available !== true }),
        item('close', 'organize.done.finish', 'close', {
          ...primary, disabled: snapshot.undoOutcome === 'pending' || snapshot.undo?.reason === 'pending',
        }),
      ]
    default:
      if (snapshot.run?.state === 'ready') {
        return [
          item('cancel', 'organize.run.detach', 'close', { primary: !snapshot.canRegenerate }),
          ...(snapshot.canRegenerate ? [regenerate()] : []),
        ]
      }
      if (snapshot.canAdjust && !snapshot.localSetup) {
        return [
          item('close', 'organize.dialog.close', 'close'),
          item('adjust', 'organize.failed.adjust', 'adjust', primary),
        ]
      }
      if (snapshot.canAdjust) {
        return [
          item('adjust', 'organize.failed.adjust', 'adjust'),
          snapshot.canRegenerate ? regenerate() : item('retry', 'organize.failed.retry', 'start', startStyle),
        ]
      }
      return [item('close', 'organize.dialog.close', 'close', primary)]
  }
}
