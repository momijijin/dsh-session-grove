/**
 * Smart-organize controller (spec §3.6/§3.8/§3.10/§3.11/§3.12/§3.13).
 *
 * React-free state machine for persisted preview editing, host Apply and
 * local Undo. The strict document commit path is used only for Undo.
 *
 * State machine (spec §3.8):
 *
 *   idle -> estimating -> confirming -> running -> ready -> applying
 *        -> done | failed | cancelled
 *
 */
import { canonicalGroupDoc } from '../core/organize-canonical.js'
import { buildTimeBuckets, isOrganizeSessionId } from '../core/organize-candidates.js'
import { CONFIRM_TOKEN_LIMIT, MAX_ORGANIZE_CONCURRENCY, ORGANIZE_DEFAULT_CONCURRENCY, QUICK_BATCH_SIZE } from '../core/organize-limits.js'
import {
  allowChanged as allowChangedItem,
  buildPreview as buildPreviewModel,
  formatLogicUsed,
  isAppliedItem,
  mergeGroup as mergePreviewGroup,
  previewWarnings as collectPreviewWarnings,
  renameGroup as renamePreviewGroup,
  setParent as setPreviewParent,
  setTarget as setPreviewTarget,
  skipItem as skipPreviewItem,
  toggleGroup as togglePreviewGroup,
  toggleItem as togglePreviewItem,
} from '../core/organize-preview-model.js'
import { buildCandidateTree, filterCandidateTree, findNodeInTree, toggleGroupSelection } from '../core/organize-tree.js'
import { API_ERRORS, ORGANIZE_PROTOCOL, isOrganizePreviewState } from './api.js'
import {
  ADMISSION_GUARD_KEY,
  COMMIT_GUARD_KEY,
  WORK_STATES,
  allowsPlan,
  createOrganizeApplyGuard,
  definitiveRejection,
  isLive,
  isSuccess,
  markStorage,
  readErrorDetail,
  readMarker,
  sameRun,
  sameTarget,
  unmarkStorage,
} from './organize-apply-guard.js'
import { createOrganizeDraftSync } from './organize-draft-sync.js'
import { createOrganizeRunObserver, isOrganizeRunSnapshot } from './organize-run-observer.js'
import {
  DEFAULT_PROFILE_ID,
  ORGANIZE_LOGIC_PRESETS,
  readOrganizeLogic,
  readOrganizeOnboarded,
  writeOrganizeLogic,
  writeOrganizeOnboarded,
} from './state/persistence.js'

/** Reasons that disable the entry because the host has no usable model. */
const NO_LLM_REASONS = new Set(['no-llm', 'no-provider', 'no-model'])
/** Reasons that mean a required host service is missing or unusable. */
const SERVICE_REASONS = new Set([
  'no-registry',
  'no-query',
  'no-cache',
  'no-projections',
  'no-agent',
  'profile-unavailable',
])

/** Upstream model failures mapped to the fixed copy set (spec §3.16). */
const LLM_ERROR_KEYS = Object.freeze({
  credential: 'organize.failed.credential',
  'sign-in': 'organize.failed.signIn',
  auth: 'organize.failed.auth',
  quota: 'organize.failed.quota',
  format: 'organize.failed.parse',
  empty: 'organize.failed.parse',
  partial: 'organize.failed.partial',
  timeout: 'organize.failed.body',
  aborted: 'organize.failed.body',
})

const RESTARTABLE = new Set(['idle', 'failed', 'missing', 'interrupted', 'cancelled', 'closed', 'expired', 'empty'])
const MAX_UPDATED_AT_HINT_BYTES = 48 * 1024

const defaultUuid = (prefix) => {
  const crypto = globalThis.crypto
  if (crypto && typeof crypto.randomUUID === 'function') return `${prefix}-${crypto.randomUUID()}`
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
}

/** `logic.timeBuckets` only ever carries the four fixed bucket names. */
const timeBucketsFor = (eligibleUpdatedAt, now) =>
  eligibleUpdatedAt && typeof eligibleUpdatedAt === 'object'
    ? buildTimeBuckets(eligibleUpdatedAt, now)
    : {}

const initialStatus = () => ({ loaded: false, enabled: null, available: null, reason: null, model: null, counts: null })

/**
 * The host only reads updatedAt for candidates it enumerates. Sending the
 * whole catalog's timestamps can exceed the estimate body limit on a
 * long-lived profile. Bound the optional hint; the host covers omissions.
 */
const compactUpdatedAtHint = (source) => {
  const entries = []
  let bytes = 2
  for (const [sessionId, updatedAt] of Object.entries(source ?? {})) {
    if (sessionId === '' || !Number.isFinite(updatedAt) || updatedAt < 0) continue
    const cost = sessionId.length + 28
    if (bytes + cost > MAX_UPDATED_AT_HINT_BYTES) break
    entries.push([sessionId, updatedAt])
    bytes += cost
  }
  return Object.fromEntries(entries)
}

/**
 * Create the smart-organize controller.
 *
 * @param {{
 *   api: object,
 *   store: { getSnapshot: () => object, subscribe?: Function, dispatch?: Function },
 *   commit: (updater: (doc: object) => object) => Promise<object>,
 *   flush: () => Promise<void>,
 *   refreshDocument: () => Promise<void>,
 *   t: (key: string, params?: object) => string,
 *   notify?: (toast: {kind: string, message: string}) => void,
 *   now?: () => number,
 *   getCurrentSessionId?: () => string|null,
 *   getSessions?: () => {byId?: object, archivedSessionIds?: string[]} | object,
 *   lock?: object,
 *   undo?: object,
 *   storage?: Storage | null,
 *   isPending?: () => boolean,
 *   uuid?: (prefix: string) => string,
 *   autoProbe?: boolean,
 *   initialMode?: 'quick'|'deep',
 * }} deps
 */
const createOrganizeRun = ({
  api = null,
  store = null,
  commit = null,
  flush = null,
  refreshDocument = null,
  t = (key) => key,
  notify = () => {},
  now = () => Date.now(),
  getCurrentSessionId = () => null,
  getSessions = () => ({}),
  lock = null,
  undo = null,
  storage = null,
  isPending = () => false,
  uuid = defaultUuid,
  autoProbe = true,
  initialMode = 'quick',
  trace = () => {},
  timers,
  connectivity,
} = {}) => {
  let state = 'idle'
  let opened = false
  let disposed = false
  let mode = initialMode === 'deep' ? 'deep' : 'quick'
  let logic = { preset: '', text: '' }
  let firstUse = false
  let startedAt = null
  let status = initialStatus()
  let statusToken = 0
  const usesModelPicker = typeof api?.organizeModels === 'function'
  const usesCandidatePicker = typeof api?.organizeCandidates === 'function'
  let candidates = new Map()
  let candidateGroups = []
  let selectedIds = new Set()
  let candidateQuery = ''
  let candidateLoad = 'idle'
  let candidateToken = 0
  let batchSize = QUICK_BATCH_SIZE
  let concurrency = ORGANIZE_DEFAULT_CONCURRENCY
  let runConcurrency = null
  let modelCatalog = null
  let modelSelection = null
  let runModelSelection = null
  let modelLoad = 'idle'
  let modelToken = 0
  let plan = null
  let items = []
  let groups = []
  let estimateValue = null
  let usage = null
  let counts = null
  let overLimit = false
  let pendingConfirm = null
  let cancelPrompt = false
  let error = null
  let applied = []
  let skipped = []
  let runToken = 0
  let lastStoreKey = null
  let observed = null
  let shownResult = null
  let checkingRun = false
  let statusError = null
  let connection = 'connected'
  let admission = null
  let pendingAdmission = null
  let viewOnly = false
  let localSetup = false
  let undoOutcome = null
  let lockAttempt = null
  const draftTimers = timers ?? globalThis
  const hasLifecycle = typeof api?.organizeRunStatus === 'function' && typeof api?.organizeRunResult === 'function'
  const listeners = new Set()

  const clearPreviewData = () => {
    plan = null
    items = []
    groups = []
  }
  const clearResultData = () => {
    applied = []
    skipped = []
  }
  const clearEstimateData = ({ keepCounts = false } = {}) => {
    estimateValue = null
    usage = null
    if (!keepCounts) counts = null
    overLimit = false
    pendingConfirm = null
    cancelPrompt = false
  }

  const catalogModel = (selection) => modelCatalog?.groups
    .find((group) => group.id === selection?.provider)?.models.find((model) => model.id === selection?.model)
  const validModelSelection = (selection) => {
    const entry = catalogModel(selection)
    return Boolean(entry && (selection.reasoningEffort === undefined ||
      entry.reasoning?.efforts.some((effort) => effort.id === selection.reasoningEffort)))
  }

  const reportOrganizeError = (detailError) => {
    const detail = {
      code: typeof detailError?.code === 'string' ? detailError.code : 'organize-failed',
      key: typeof detailError?.key === 'string' ? detailError.key : null,
      reason: typeof detailError?.params?.reason === 'string' ? detailError.params.reason : null,
      truncated: detailError?.params?.truncated === true,
      stage: typeof detailError?.stage === 'string' ? detailError.stage : null,
      elapsedMs: Number.isFinite(detailError?.elapsedMs) ? detailError.elapsedMs : null,
    }
    try { globalThis.console?.warn?.('[dsh-session-grove] organize failed', detail) } catch { /* console unavailable */ }
    try { trace?.('organize.error', detail) } catch { /* diagnostics unavailable */ }
  }

  const reportOrganizeStatus = () => {
    try {
      trace?.('organize.status', { enabled: status.enabled, available: status.available, reason: status.reason })
    } catch { /* diagnostics unavailable */ }
  }

  const storeSnapshot = () => {
    try { return store?.getSnapshot?.() ?? {} } catch { return {} }
  }

  const profileIdOf = () => {
    const current = storeSnapshot()
    return typeof current.profileId === 'string' && current.profileId !== '' ? current.profileId : DEFAULT_PROFILE_ID
  }

  const profileStamp = () => [profileIdOf(), storeSnapshot().profileEpoch].join('|')
  const stillCurrent = (token, stamp) => !disposed && opened && token === runToken && stamp === profileStamp()
  let viewStamp = null
  let lastProfileStamp = profileStamp()

  const lockSnapshot = () => {
    try { return lock?.getSnapshot?.() ?? null } catch { return null }
  }
  const ownsEditor = () => {
    try { return (typeof lock?.ownsEditor === 'function' ? lock.ownsEditor() : lockSnapshot()?.mine) === true } catch { return false }
  }

  const dispatchDialog = (dialog) => {
    try { store?.dispatch?.('dialog', { dialog }) } catch { /* a broken store must not break the controller */ }
  }
  const releaseLock = () => {
    try { lock?.release?.() } catch { /* ignore */ }
  }
  const setLockPhase = (phase) => {
    try { lock?.setPhase?.(phase) } catch { /* ignore */ }
  }

  const recordStoreKey = () => {
    const current = storeSnapshot()
    return [
      current.profileId ?? '',
      current.revision ?? '',
      current.optimistic === true ? '1' : '0',
      current.docState ?? '',
      current.profileEpoch ?? '',
    ].join('|')
  }

  let observer = null
  let draftSync = null
  let applyGuard = null

  const undoState = () => {
    if (!undo || typeof undo.available !== 'function') return { available: false, reason: 'empty' }
    if (draftSync.retry || draftSync.current?.flight?.replay || applyGuard.hasUndoPendingBarrier(observed, profileIdOf())) {
      return { available: false, reason: 'pending' }
    }
    const current = storeSnapshot()
    if (applyGuard.hasUndoRevisionBarrier(profileIdOf(), current.revision)) {
      return { available: false, reason: 'revision' }
    }
    const result = undo.available({
      profileId: profileIdOf(),
      optimistic: current.optimistic === true,
      revision: current.revision,
      docState: current.docState,
    })
    return { available: result?.available === true, reason: result?.reason ?? null }
  }

  /** Entry disabled matrix (plan §3.3); every branch reuses the 84-key copy. */
  const entryState = () => {
    if (!status.loaded) return { disabled: true, key: 'organize.disabled.noService', params: { reason: 'status' } }
    if (status.enabled === false) return { disabled: true, key: 'organize.disabled.needsEnable', params: null }
    if (status.available === false) {
      const reason = typeof status.reason === 'string' && status.reason !== '' ? status.reason : 'no-llm'
      if (NO_LLM_REASONS.has(reason)) return { disabled: true, key: 'organize.disabled.noLlm', params: null }
      if (SERVICE_REASONS.has(reason)) return { disabled: true, key: 'organize.disabled.noService', params: { reason } }
      return { disabled: true, key: 'organize.disabled.noService', params: { reason } }
    }
    const editor = lockSnapshot()
    if (editor?.held === true && editor.mine !== true) return { disabled: true, key: 'organize.lock.heldByOther', params: null }
    const current = storeSnapshot()
    if (isPending() === true || current.optimistic === true || current.docState !== 'ready') {
      return { disabled: true, key: 'organize.disabled.noService', params: { reason: 'busy' } }
    }
    return { disabled: false, key: null, params: null }
  }

  const currentPreviewWarnings = () =>
    collectPreviewWarnings({ items, planWarnings: plan?.warnings, baselineStale: draftSync.previewBaselineStale() })

  const hasEditorAccess = () => state === 'ready' && draftSync.hasDraftAuthority() && !applyGuard.guarded(observed) &&
    !applyGuard.stopPending && !cancelPrompt && !draftSync.deferring && !statusError && connection === 'connected' &&
    !lockAttempt && lockSnapshot()?.other !== true
  const canClaim = () => !draftSync.retry && hasEditorAccess() && !draftSync.current.flight?.replay
  const canEdit = () => canClaim() && draftSync.current.error?.kind !== 'conflict' && ownsEditor() &&
    !(draftSync.current.error?.kind === 'error' && undoState().reason === 'pending')
  const canPrepare = () => opened && !disposed && !viewOnly && !draftSync.retry && pendingAdmission === null &&
    !applyGuard.hasAnyAdmissionMarker() && !applyGuard.hasCommitBarrier(profileIdOf()) && lockSnapshot()?.other !== true
  const editable = () => !checkingRun && !statusError && !applyGuard.stopPending && !cancelPrompt &&
    admission === null && RESTARTABLE.has(state) && canPrepare() && !(observed && isLive(observed))
  const editableForSetup = () => editable() || (
    state === 'confirming' && admission !== null && canPrepare() &&
    !checkingRun && !statusError && !applyGuard.stopPending && !cancelPrompt && !(observed && isLive(observed))
  )

  const invalidateConfirm = () => {
    if (state !== 'confirming') return false
    runToken += 1
    admission = null
    pendingConfirm = null
    estimateValue = null
    counts = null
    overLimit = false
    runModelSelection = null
    runConcurrency = null
    error = null
    state = 'idle'
    releaseLock()
    return true
  }

  const canKeepDraftOnLater = () => state === 'ready' && observed?.state !== 'apply-unknown' && !applyGuard.guarded(observed)
  const canDeferPreview = () => opened && !disposed && !cancelPrompt && !draftSync.deferring && !draftSync.retry &&
    !applyGuard.stopPending && canKeepDraftOnLater()
  const canCloseAndKeepRun = () => !cancelPrompt && applyGuard.unknownCloseProof() !== null

  const canDismiss = () => !draftSync.retry && Boolean(cancelPrompt || applyGuard.stopAction() ||
    (draftSync.current?.initialSaveAck && canDeferPreview()) ||
    (!applyGuard.stopPending && !draftSync.deferring && (!checkingRun || applyGuard.releaseMayClose) && !applyGuard.guarded(observed) &&
      pendingAdmission?.input.profileId !== profileIdOf() && !applyGuard.hasAdmissionBarrier(profileIdOf()) &&
      !applyGuard.hasCommitBarrier(profileIdOf()) &&
      (applyGuard.releaseMayClose && state === 'checking' ||
        !['applying', 'done', 'running', 'checking', 'retry-admission', 'ready'].includes(state))))

  const missingCandidates = () => [...selectedIds].some((id) => !candidates.has(id))
  const canStart = () => editable() && !entryState().disabled && !firstUse &&
    (!usesModelPicker || modelLoad === 'ready' && validModelSelection(modelSelection)) &&
    (!usesCandidatePicker || candidateLoad === 'ready' && selectedIds.size > 0 && !missingCandidates())
  const canAdjust = () => editable() && state !== 'idle' ||
    state === 'done' && canPrepare() && !checkingRun && !statusError && isSuccess(observed) &&
    observed.settling !== true && undoState().reason !== 'pending'
  const canRegenerate = () => (state === 'expired' || error?.key === 'organize.apply.stale' ||
    observed?.state === 'ready' && (draftSync.current?.code === API_ERRORS.ORGANIZE_STALE ||
      currentPreviewWarnings().some(({ key }) => key === 'organize.warning.revision'))) &&
    (applyGuard.stopAction() === 'release' && canPrepare() || canStart())

  const canApplyState = () => {
    const draft = draftSync.current
    if (!canEdit() || plan === null || typeof plan.planId !== 'string' || plan.planId === '') return false
    if (draft.error || draft.flight?.needsAck || undoState().reason === 'pending') return false
    if (currentPreviewWarnings().some((warning) => warning.key === 'organize.warning.revision')) return false
    return items.some(isAppliedItem)
  }

  const filteredCandidateTree = () =>
    filterCandidateTree(buildCandidateTree([...candidates.values()], candidateGroups), candidateQuery)

  const filteredCandidates = () => {
    const { visibleIds } = filteredCandidateTree()
    if (visibleIds.length === 0) return []
    const visibleSet = new Set(visibleIds)
    return [...candidates.values()].filter((row) => visibleSet.has(row.id))
  }

  const buildSnapshot = () => {
    const settlingRejection = applyGuard.rejectedApplySettling()
    const rejection = applyGuard.rejection?.failure ?? (settlingRejection ? applyGuard.applyErrorDetail('organize.failed.body') : null)
    const displayError = settlingRejection ? rejection : error ?? rejection
    const current = storeSnapshot()
    const preview = buildPreviewModel({
      items,
      groups,
      doc: current.doc,
      plan,
      baselineStale: draftSync.previewBaselineStale(),
      logicUsed: formatLogicUsed({ planLogic: plan?.snapshot?.logic ?? null, logic, translate: t }),
    })
    const allCandidates = [...candidates.values()]
    const filteredTree = usesCandidatePicker ? filteredCandidateTree() : null
    const visibleSet = filteredTree ? new Set(filteredTree.visibleIds) : null
    const visibleItems = visibleSet ? allCandidates.filter((row) => visibleSet.has(row.id)) : []
    const validSelectedIds = [...selectedIds].filter((id) => candidates.has(id))
    const ungroupedCount = allCandidates.filter((row) => (row.groupId ?? null) === null).length
    const ungroupedSelectedCount = validSelectedIds.filter((id) => (candidates.get(id)?.groupId ?? null) === null).length
    const groupedSelectedCount = validSelectedIds.length - ungroupedSelectedCount
    const retryReleaseToken = applyGuard.releaseTokenForSnapshot()
    const action = applyGuard.stopAction()
    return {
      state,
      open: opened,
      firstUse,
      startedAt,
      elapsedMs: startedAt === null ? null : Math.max(0, now() - startedAt),
      mode,
      logic: { ...logic },
      entry: entryState(),
      canObserve: hasLifecycle,
      connection,
      checkingRun,
      statusError,
      applyResultError: applyGuard.resultIssue?.error ?? null,
      applyRejected: rejection !== null,
      run: observed,
      hasMatchingReceipt: applyGuard.hasMatchingReceipt(),
      capability: { ...status },
      viewOnly,
      editable: editable(),
      canEdit: canEdit(),
      applyUnknown: state !== 'applying' && state !== 'done' &&
        Boolean(observed?.state === 'apply-unknown' || applyGuard.guarded(observed)),
      canClaimEditor: canClaim(),
      canConfirm: canConfirm(),
      editorBlocked: lockSnapshot()?.other === true,
      canRetryApply: applyGuard.canRetryApply(),
      canRetryRelease: retryReleaseToken !== null,
      retryReleaseToken,
      canCheckDocument: state === 'ready' && typeof refreshDocument === 'function' &&
        Boolean(observed?.state === 'apply-unknown' || applyGuard.guarded(observed)),
      draftStatus: draftSync.draftStatus(),
      canStart: canStart(),
      canAdjust: canAdjust(),
      localSetup,
      canRegenerate: canRegenerate(),
      canReconfigure: state === 'ready' && action === 'release' && canPrepare(),
      canDismiss: canDismiss(),
      canDeferPreview: canDeferPreview(),
      canCloseAndKeepRun: canCloseAndKeepRun(),
      stopPending: applyGuard.stopPending?.action ?? null,
      stopError: applyGuard.stopError,
      previewDirty: draftSync.draftDirty(),
      undoOutcome,
      stopAction: action,
      runConcurrency,
      model: usesModelPicker ? (runModelSelection ?? modelSelection) : status.model,
      modelSelection: modelSelection === null ? null : { ...modelSelection },
      modelPicker: usesModelPicker ? { state: modelLoad, groups: modelCatalog?.groups ?? [] } : null,
      candidatePicker: usesCandidatePicker ? {
        state: candidateLoad, items: allCandidates, groups: candidateGroups.map((group) => ({ ...group })),
        query: candidateQuery, visibleItems,
        matchCount: filteredTree.matchCount, selectedCount: selectedIds.size,
        selectedIds: validSelectedIds, missing: missingCandidates(), batchSize, concurrency,
        ungroupedCount, ungroupedSelectedCount, groupedSelectedCount,
      } : null,
      counts,
      estimate: estimateValue,
      usage: usage === null ? null : { ...usage },
      overLimit,
      plan: plan === null ? null : {
        planId: plan.planId,
        snapshot: plan.snapshot === null ? null : { ...plan.snapshot },
        estimate: plan.estimate,
        usage: plan.usage,
        warnings: [...(plan.warnings ?? [])],
      },
      preview,
      confirm: pendingConfirm === null ? null : { ...pendingConfirm },
      applied: [...applied],
      skipped: [...skipped],
      error: displayError ? { ...displayError } : applyGuard.unknownResultError(),
      undo: undoState(),
      cancelPrompt: cancelPrompt?.action ?? false,
      cancelPromptToken: cancelPrompt?.promptToken ?? null,
      canApply: canApplyState(),
      selectedCount: items.filter(isAppliedItem).length,
      revision: current.revision,
      profileId: current.profileId ?? null,
    }
  }

  let snapshot

  const publish = () => {
    if (cancelPrompt?.action === 'detach' && !applyGuard.eligibleDetach(cancelPrompt) ||
        cancelPrompt?.action === 'later' && !canKeepDraftOnLater()) cancelPrompt = false
    snapshot = buildSnapshot()
    for (const listener of [...listeners]) {
      try { listener(snapshot) } catch { /* a broken subscriber must not break the run */ }
    }
    if (usesCandidatePicker && candidateLoad === 'idle' && snapshot.editable) void refreshCandidates()
    return snapshot
  }

  const subscribe = (listener) => {
    if (typeof listener !== 'function') return () => {}
    listeners.add(listener)
    return () => { listeners.delete(listener) }
  }

  const getSnapshot = () => snapshot

  const resetCandidates = () => {
    candidateToken += 1
    candidates = new Map()
    candidateGroups = []
    selectedIds = new Set()
    candidateQuery = ''
    candidateLoad = 'idle'
    batchSize = QUICK_BATCH_SIZE
    concurrency = ORGANIZE_DEFAULT_CONCURRENCY
    runConcurrency = null
  }

  const refreshCandidates = async () => {
    if (!usesCandidatePicker || !editableForSetup()) return false
    invalidateConfirm()
    const stamp = profileStamp()
    const profileId = profileIdOf()
    const token = ++candidateToken
    candidateLoad = 'loading'
    publish()
    let result
    try { result = await api.organizeCandidates(profileId, { includeGrouped: true }) } catch { /* reported below */ }
    if (!opened || disposed || stamp !== profileStamp() || token !== candidateToken) return false
    if (result?.ok !== true || result.profileId !== profileId || !Array.isArray(result.candidates) ||
        !result.candidates.every((row) => isOrganizeSessionId(row?.id) &&
          (row.title === null || typeof row.title === 'string') &&
          (row.cwd === null || typeof row.cwd === 'string') &&
          (row.groupId === undefined || row.groupId === null || typeof row.groupId === 'string')) ||
        (result.groups !== undefined && !Array.isArray(result.groups))) {
      candidateLoad = 'error'
      publish()
      return false
    }
    candidates = new Map()
    for (const row of result.candidates) {
      if (candidates.has(row.id)) continue
      const entry = { id: row.id, title: row.title, cwd: row.cwd }
      if (Object.hasOwn(row, 'groupId')) entry.groupId = row.groupId ?? null
      candidates.set(row.id, entry)
    }
    candidateGroups = Array.isArray(result.groups)
      ? result.groups
          .filter((group) => group && typeof group.id === 'string' && group.id !== '' && typeof group.name === 'string')
          .map((group) => ({
            id: group.id,
            name: group.name,
            parentId: typeof group.parentId === 'string' && group.parentId !== '' ? group.parentId : null,
          }))
      : []
    candidateLoad = 'ready'
    publish()
    return true
  }

  // --- status & models ------------------------------------------------------
  const applyStatus = (result) => {
    if (result && result.ok === true) {
      status = {
        loaded: true,
        enabled: result.enabled !== false,
        available: result.available === true,
        reason: result.reason ?? null,
        model: result.model ?? null,
        counts: result.counts ?? null,
      }
      return
    }
    if (result && result.code === API_ERRORS.ORGANIZE_DISABLED) {
      status = { loaded: true, enabled: false, available: false, reason: null, model: null, counts: null }
      return
    }
    if (result && result.code === API_ERRORS.NOT_JSON) {
      // Old host: no organize routes at all. Treat it as "service missing" so
      // the entry explains itself instead of looking like a switched-off flag.
      status = { loaded: true, enabled: null, available: false, reason: 'no-service', model: null, counts: null }
      return
    }
    status = { loaded: true, enabled: null, available: false, reason: result?.code ?? 'io', model: null, counts: null }
  }

  const refreshStatus = async () => {
    if (disposed || !api || typeof api.organizeStatus !== 'function') {
      status = { loaded: true, enabled: null, available: false, reason: 'no-service', model: null, counts: null }
      reportOrganizeStatus()
      publish()
      return status
    }
    const token = ++statusToken
    let result
    try { result = await api.organizeStatus() } catch { result = { ok: false, code: 'io' } }
    if (token !== statusToken || disposed) return status
    applyStatus(result)
    reportOrganizeStatus()
    publish()
    return status
  }

  const refreshModels = async ({ restorePreferred = false } = {}) => {
    if (!usesModelPicker || !opened || disposed) return false
    const stamp = profileStamp()
    const token = ++modelToken
    modelLoad = 'loading'
    publish()
    let result
    try { result = await api.organizeModels(getCurrentSessionId()) } catch { result = null }
    if (disposed || !opened || token !== modelToken || stamp !== profileStamp()) return false
    modelCatalog = result?.ok === true && Array.isArray(result.catalog?.groups) ? result.catalog : null
    modelLoad = modelCatalog === null ? 'error' : 'ready'
    const preferred = restorePreferred ? result?.selection : modelSelection
    if (modelLoad === 'ready') modelSelection = validModelSelection(preferred) ? { ...preferred } : null
    publish()
    return modelCatalog !== null
  }

  // --- helpers --------------------------------------------------------------
  const buildHint = (selection) => {
    const source = typeof getSessions === 'function' ? getSessions() : {}
    const byId = source?.byId && typeof source.byId === 'object' ? source.byId : source && typeof source === 'object' ? source : {}
    const archived = new Set(Array.isArray(source?.archivedSessionIds) ? source.archivedSessionIds : [])
    const doc = storeSnapshot().doc
    const assigned = new Set(
      (Array.isArray(doc?.groups) ? doc.groups : []).flatMap((group) =>
        Array.isArray(group?.sessionIds) ? group.sessionIds : [],
      ),
    )
    const eligibleUpdatedAt = Object.create(null)
    for (const [sessionId, row] of Object.entries(byId)) {
      if (sessionId === '' || !row || typeof row !== 'object' || Array.isArray(row)) continue
      const updatedAt = row.updatedAt
      if (!Number.isFinite(updatedAt) || updatedAt < 0) continue
      if (selection ? !selection.has(sessionId) :
        row.origin === 'subagent' || archived.has(sessionId) || assigned.has(sessionId) || row.blank === true) continue
      eligibleUpdatedAt[sessionId] = updatedAt
    }
    let currentSessionId = null
    try {
      const value = getCurrentSessionId()
      currentSessionId = typeof value === 'string' && value !== '' && (!selection || selection.has(value)) ? value : null
    } catch { currentSessionId = null }
    return { eligibleUpdatedAt, currentSessionId }
  }

  const requestLogic = (selectedLogic, hint) => {
    const payload = { ...selectedLogic }
    if (selectedLogic.preset === 'time') payload.timeBuckets = timeBucketsFor(hint.eligibleUpdatedAt, now())
    return payload
  }

  /** One retry without `timeBuckets` when the host cannot line them up. */
  const callWithBuckets = async (send, current) => {
    let result = await send(true)
    if (result && result.ok !== true && result.code === API_ERRORS.ORGANIZE_INVALID && result.reason === 'timeBuckets' && current()) {
      result = await send(false)
    }
    return result
  }

  const editorErrorKey = () => lockSnapshot()?.other === true ? 'organize.lock.heldByOther' : 'organize.run.editorUnavailable'

  const previewEdited = () => {
    draftSync.scheduleDraft()
    publish()
  }

  const detach = () => {
    observer.watch(null)
    observed = null
    shownResult = null
    applyGuard.resetForDetach()
    checkingRun = false
    statusError = null
    connection = 'connected'
    admission = null
    draftSync.resetDocumentObservation()
    draftSync.clearDraft()
  }

  const closeNow = () => {
    runToken += 1
    modelToken += 1
    resetCandidates()
    detach()
    applyGuard.clearStopError()
    clearPreviewData()
    clearResultData()
    clearEstimateData()
    error = null
    firstUse = false
    opened = false
    releaseLock()
    if (state !== 'done' && state !== 'failed') state = 'idle'
    dispatchDialog(null)
    publish()
    return true
  }

  const failWith = (key, token, { code = 'organize-failed', params = null, stage, retainEditor = false, terminal = 'failed' } = {}) => {
    if (token !== undefined && token !== runToken) return false
    clearPreviewData()
    overLimit = false
    pendingConfirm = null
    cancelPrompt = false
    const failedStage = stage ?? (state === 'applying' ? 'apply' : state === 'estimating' ? 'scan' : 'model')
    const elapsedMs = startedAt === null ? null : Math.max(0, now() - startedAt)
    error = { code, key, params, stage: failedStage, elapsedMs }
    reportOrganizeError(error)
    state = terminal
    if (!retainEditor) releaseLock()
    publish()
    return false
  }

  const failFromResult = (result, token, terminal = 'failed') => {
    const context = { stage: result?.stage, terminal }
    const code = result?.code ?? 'io'
    if (result?.reason === 'model-budget-unavailable' || result?.reason === 'model-budget-exceeded') {
      const key = result.reason === 'model-budget-unavailable' ? 'organize.failed.budgetUnavailable' : 'organize.failed.budgetExceeded'
      return failWith(key, token, { ...context, code, params: { reason: result.reason } })
    }
    if (code === API_ERRORS.ORGANIZE_ADMISSION_EXPIRED) return failWith('organize.run.admissionExpired', token, { ...context, code })
    if (code === API_ERRORS.ORGANIZE_RUN_BUSY) return failWith('organize.run.busy', token, { ...context, code })
    if (code === 'organize-client-refresh-required' || (code === API_ERRORS.NOT_JSON && result.status === 404)) {
      return failWith('organize.run.refreshRequired', token, { ...context, code })
    }
    if (usesModelPicker && (result?.reason === 'model-unavailable' || result?.reason === 'invalid-effort')) {
      modelSelection = null
      runModelSelection = null
      const failed = failWith('organize.model.unavailable', token, { ...context, code, params: { reason: result.reason } })
      void refreshModels()
      return failed
    }
    if (code === API_ERRORS.ORGANIZE_STALE || code === API_ERRORS.ORGANIZE_PLAN_EXPIRED) {
      const refreshSelection = usesCandidatePicker && ['estimating', 'running'].includes(state)
      const failed = failWith('organize.apply.stale', token, { ...context, code, stage: context.stage ?? 'preview' })
      if (refreshSelection) void refreshCandidates()
      return failed
    }
    if (code === API_ERRORS.ORGANIZE_DISABLED) return failWith('organize.disabled.needsEnable', token, { ...context, code })
    if (code === API_ERRORS.ORGANIZE_UNAVAILABLE) {
      return failWith('organize.disabled.noService', token, { ...context, code, params: { reason: result?.reason ?? 'no-llm' } })
    }
    if (code === API_ERRORS.ORGANIZE_TOO_LARGE) {
      return failWith(mode === 'quick' ? 'organize.candidates.tooLarge' : 'organize.failed.body', token, { ...context, code })
    }
    if (code === API_ERRORS.ORGANIZE_LLM_FAILED) {
      const truncated = result?.truncated === true || result?.reason === 'truncated'
      const key = truncated ? 'organize.failed.truncated' : LLM_ERROR_KEYS[result?.reason] ?? 'organize.failed.body'
      const params = {
        ...(key === 'organize.failed.partial' ? { n: counts?.candidates ?? 0 } : {}),
        ...(typeof result?.reason === 'string' && result.reason !== '' ? { reason: result.reason } : {}),
        ...(truncated ? { truncated: true } : {}),
      }
      return failWith(key, token, { ...context, code, params })
    }
    return failWith('organize.failed.body', token, { ...context, code })
  }

  const acquireLock = async (token, stamp, profileId) => {
    if (!lock || typeof lock.acquire !== 'function' || lockAttempt !== null) return false
    if (ownsEditor()) return true
    const attempt = {}
    lockAttempt = attempt
    let acquired = false
    try { acquired = (await lock.acquire(profileId)) === true } catch { /* unavailable editor */ }
    finally { lockAttempt = null }
    if (!stillCurrent(token, stamp)) {
      if (acquired) releaseLock()
      return false
    }
    if (!acquired || !ownsEditor()) {
      if (acquired) releaseLock()
      return false
    }
    if (lock.takeStealNotice?.() === true) notify({ kind: 'info', message: t('organize.lock.crashed') })
    return true
  }

  // --- draft sync & apply guard coordinators --------------------------------
  const sharedCtx = {
    api,
    storage,
    undo,
    flush,
    refreshDocument,
    now,
    uuid,
    timers: draftTimers,
    connectivity,
    canonicalGroupDoc,
    isPending,
    storeSnapshot,
    profileIdOf,
    profileStamp,
    stillCurrent,
    lockSnapshot,
    ownsEditor,
    releaseLock,
    setLockPhase,
    acquireLock,
    reportOrganizeError,
    undoState,
    canClaim,
    canEdit,
    canPrepare,
    canApplyState,
    publish,
    returnToSetup: () => returnToSetup(),
    closeNow: () => closeNow(),
    clearLocalSetup: () => { localSetup = false },
    getObserver: () => observer,
    get draftSync() { return draftSync },
    get applyGuard() { return applyGuard },
    getDraft: () => draftSync.current,
    getDraftRetry: () => draftSync.retry,
    isDeferring: () => draftSync.deferring,
    isOpened: () => opened,
    isDisposed: () => disposed,
    getState: () => state,
    setState: (next) => { state = next },
    setModeDirect: (next) => { mode = next },
    getPlan: () => plan,
    setPlan: (next) => { plan = next },
    getItems: () => items,
    getGroups: () => groups,
    setItemsAndGroups: (nextItems, nextGroups) => { items = nextItems; groups = nextGroups },
    getEstimateValue: () => estimateValue,
    setEstimateValue: (next) => { estimateValue = next },
    setPendingConfirm: (next) => { pendingConfirm = next },
    getObserved: () => observed,
    getError: () => error,
    setError: (next) => { error = next },
    getStatusError: () => statusError,
    getConnection: () => connection,
    isCheckingRun: () => checkingRun,
    getStopPending: () => applyGuard.stopPending,
    getCancelPrompt: () => cancelPrompt,
    getLockAttempt: () => lockAttempt,
    getStartedAt: () => startedAt,
    getViewStamp: () => viewStamp,
    getRunToken: () => runToken,
    nextRunToken: () => ++runToken,
    restoreCommittedReceipt: (committed) => {
      applied = committed.applied
      skipped = committed.skipped
      undoOutcome = committed.undoOutcome
      state = 'done'
    },
    commitDoneState: (receipt) => {
      applied = receipt.applied
      skipped = receipt.skipped
      undoOutcome = null
      state = 'done'
      clearPreviewData()
      draftSync.clearDraft()
      overLimit = false
      pendingConfirm = null
      cancelPrompt = false
      error = null
    },
  }

  applyGuard = createOrganizeApplyGuard(sharedCtx)
  draftSync = createOrganizeDraftSync(sharedCtx)

  // --- observation ----------------------------------------------------------
  const updateObservation = (update) => {
    if (!opened || disposed || viewStamp !== profileStamp() || update.profileId !== profileIdOf()) return
    const previous = observed
    observed = update.run
    draftSync.clearInitialSaveAckIfStale(observed)
    draftSync.observeHostEpoch(observed)
    const proof = update.namedStatusProof
    applyGuard.observeReleaseProof(proof, observed)
    checkingRun = update.checking
    statusError = update.statusError && {
      code: update.statusError.code,
      key: update.statusError.code === API_ERRORS.ORGANIZE_RUN_BUSY ? 'organize.run.busy'
        : readErrorDetail(update.statusError).key,
    }
    connection = update.connection
    const missing = update.missing && { profileId: update.profileId, runId: update.missing.runId }
    const admissionState = update.missing?.admissionState
    applyGuard.trackUnknownApply(observed, missing, admissionState)
    if (applyGuard.stopPending && applyGuard.resolveStopObservation(observed, proof)) return
    const previousPlan = previous?.planId ?? plan?.planId
    const lostPlan = previous?.planId !== undefined && proof?.run?.planId === undefined &&
      sameTarget(previous, proof?.run) && !isLive(proof.run) && !isSuccess(proof.run)
    const changedPlan = sameRun(previous, observed) && previousPlan != null &&
      (lostPlan || !allowsPlan(observed, previousPlan))
    const oldApply = applyGuard.currentApply()?.input
    if (sameRun(oldApply, observed) && !allowsPlan(observed, oldApply.planId)) applyGuard.retireApply(oldApply, true)
    if (changedPlan) {
      runToken += 1
      localSetup = false
      runConcurrency = null
      cancelPrompt = false
      applyGuard.resetForPlanChange(previous, previousPlan, observed)
      shownResult = null
      draftSync.clearDraft()
      clearPreviewData()
      clearResultData()
      undoOutcome = null
      error = null
      releaseLock()
    }
    const { consumedReceipt, isApplyResult } = applyGuard.reconcileObservedApply(update, previous, changedPlan, missing, admissionState)
    if (consumedReceipt) return
    if (['cancel', 'release'].includes(cancelPrompt?.action) && !applyGuard.eligibleStop(cancelPrompt)) {
      if (cancelPrompt.action === 'cancel' && sameTarget(cancelPrompt.target, observed) &&
          ['queued', 'running'].includes(observed.state)) applyGuard.stopFailed('cancel', 'organize-run-changed')
      cancelPrompt = false
    }
    const committed = applyGuard.committedRun
    if (state === 'done' && (!observed || sameRun(committed, observed) &&
        allowsPlan(observed, committed.planId) && !changedPlan)) {
      publish()
      return
    }
    if (update.run) {
      const run = update.run
      if (previous && !sameTarget(previous, run)) {
        shownResult = null
        cancelPrompt = false
        if (!sameRun(previous, run)) {
          draftSync.clearDraft()
          clearPreviewData()
          clearResultData()
          undoOutcome = null
          runConcurrency = null
          error = null
        }
      }
      if (sameRun(pendingAdmission?.input, run)) pendingAdmission = null
      unmarkStorage(storage, ADMISSION_GUARD_KEY, run)
      usage = run.usage ?? null
      if (run.progress?.counts && Object.hasOwn(run.progress.counts, 'candidates')) counts = run.progress.counts
      if (run.error && (previous !== run || error === null)) {
        failFromResult(run.error, runToken, run.state === 'ready' ? 'failed' :
          ['queued', 'running', 'cancelling'].includes(run.state) ? 'running' : run.state)
        return
      }
      if (isOrganizePreviewState(run.state) || isSuccess(run)) {
        if (update.result?.run && allowsPlan(run, update.result.planId) && shownResult !== update.result) {
          shownResult = update.result
          draftSync.presentPreview(update.result)
          return
        }
        if (update.resultError && !isApplyResult) {
          const code = update.resultError.code
          if (!plan && !isSuccess(run) && [API_ERRORS.ORGANIZE_TOO_LARGE, API_ERRORS.ORGANIZE_STALE,
            API_ERRORS.ORGANIZE_CLIENT_REFRESH_REQUIRED].includes(code)) {
            failFromResult({ ...update.resultError, stage: 'preview' }, runToken)
            return
          }
          error = { code, stage: 'preview', key: 'organize.run.statusUnavailable' }
        }
        if (applyGuard.applyingLocally() || run.state === 'applying' || isSuccess(run) || applyGuard.rejectedApplySettling()) state = 'applying'
        else state = plan ? 'ready' : update.resultError ? 'failed' : 'running'
      } else if (WORK_STATES.has(run.state)) {
        state = 'running'
      } else {
        clearPreviewData()
        draftSync.clearDraft()
        cancelPrompt = false
        state = run.state
        releaseLock()
      }
    } else if (missing) {
      if (admissionState === 'closed') {
        unmarkStorage(storage, ADMISSION_GUARD_KEY, missing)
        if (sameRun(pendingAdmission?.input, missing)) pendingAdmission = null
        clearPreviewData()
        draftSync.clearDraft()
        releaseLock()
        state = checkingRun ? 'checking' : 'missing'
      } else if (sameRun(pendingAdmission?.input, missing)) {
        const pending = pendingAdmission
        pending.retryEligible = admissionState === 'unconsumed' && pending.settled && pending.uncertain &&
          !pending.acknowledged && now() < pending.expiresAt
        state = pending.retryEligible && !viewOnly ? 'retry-admission' : 'checking'
      }
    } else if (pendingAdmission?.input.profileId === update.profileId) {
      // A newer opaque, transport or mismatched read cannot preserve an older
      // replay offer. Keep waiting for current evidence for the named ID.
      pendingAdmission.retryEligible = false
      if (state === 'retry-admission') state = 'checking'
    } else if (state === 'checking' && !checkingRun) {
      state = statusError ? 'failed' : 'idle'
    }
    publish()
  }

  observer = createOrganizeRunObserver({ api, now, timers, connectivity, storage, onUpdate: updateObservation })

  // --- admission & start ----------------------------------------------------
  const watchesAdmission = ({ input }) => opened && !disposed && viewStamp === profileStamp() && input.profileId === profileIdOf()

  const sendAdmission = async () => {
    const replay = state === 'retry-admission'
    const selected = replay ? pendingAdmission : admission
    if (!selected || !opened || viewOnly || state === 'running' || (replay && !selected.retryEligible)) return false
    const { input } = selected
    const stamp = replay ? profileStamp() : selected.stamp
    if (now() >= selected.expiresAt) {
      if (!replay) admission = null
      return failFromResult({ code: API_ERRORS.ORGANIZE_ADMISSION_EXPIRED }, runToken)
    }
    const competingPost = () => {
      const posted = readMarker(storage, ADMISSION_GUARD_KEY)
      return posted !== null && !sameRun(posted, input)
    }
    if (entryState().disabled || statusError || competingPost() || input.profileId !== profileIdOf() || stamp !== profileStamp()) return false
    const activeToken = runToken
    if (replay && !ownsEditor()) {
      if (!await acquireLock(activeToken, stamp, input.profileId)) return false
      if (!stillCurrent(activeToken, stamp) || entryState().disabled || statusError || competingPost() || !selected.retryEligible ||
        pendingAdmission !== selected || now() >= selected.expiresAt) return false
    }
    if (!ownsEditor()) {
      if (!replay) admission = null
      return failWith(editorErrorKey(), runToken, { code: 'organize-lock' })
    }
    const token = ++runToken
    admission = null
    pendingAdmission = selected
    markStorage(storage, ADMISSION_GUARD_KEY, input)
    selected.settled = false
    selected.retryEligible = false
    pendingConfirm = null
    state = 'running'
    error = null
    setLockPhase('running')
    observer.watch(input, { paused: true, keepMissing: true })
    publish()
    let reply
    try {
      const acknowledgment = api.organizeStart(input)
      observer.refresh()
      reply = await acknowledgment
    } catch { reply = { ok: false, code: API_ERRORS.NETWORK } }
    // Completion belongs to the admission, not to the modal that sent it.
    // An exact status read may have already proved receipt and discharged it.
    if (disposed) return false
    if (pendingAdmission !== selected) {
      return stillCurrent(token, stamp) && observed?.profileId === input.profileId && observed.runId === input.runId
    }
    selected.settled = true
    const refused = definitiveRejection(reply)
    // A rejection applies to this HTTP attempt only. An earlier transport-
    // ambiguous copy of this ticket could still be on its way to the host.
    if (refused && !selected.uncertain) {
      pendingAdmission = null
      unmarkStorage(storage, ADMISSION_GUARD_KEY, input)
      if (watchesAdmission(selected)) {
        observer.watch(null)
        checkingRun = false
        failFromResult(reply, runToken)
        if (reply.code === API_ERRORS.ORGANIZE_RUN_BUSY) observer.discover({ profileId: input.profileId })
      } else publish()
      return false
    }
    const ack = reply?.run
    const accepted = reply?.ok === true && reply.status === 202 && isOrganizeRunSnapshot(ack) && sameTarget(ack, input)
    if (accepted) selected.acknowledged = true
    else selected.uncertain = true
    if (watchesAdmission(selected)) {
      if (!accepted && !statusError) {
        connection = 'reconnecting'
        publish()
      }
      observer.settleAdmission()
    }
    return !refused
  }

  const start = async () => {
    if (!canStart() || disposed) return false
    if (!hasLifecycle || typeof api?.organizeEstimate !== 'function' || typeof api?.organizeStart !== 'function') {
      return failWith('organize.run.refreshRequired')
    }
    const token = ++runToken
    const stamp = profileStamp()
    const profileId = profileIdOf()
    const selectedMode = mode
    const selectedLogic = { ...logic }
    const selection = usesCandidatePicker ? new Set(selectedIds) : null
    const hasGroupedSelection = selection !== null && [...selection].some((id) => (candidates.get(id)?.groupId ?? null) !== null)
    const inputSelection = selection === null ? {} : {
      selectedIds: [...selection],
      batchSize,
      concurrency,
      ...(hasGroupedSelection ? { includeGrouped: true } : {}),
    }
    const selectedModel = usesModelPicker ? modelSelection : status.model
    if (!selectedModel || typeof selectedModel.provider !== 'string' || typeof selectedModel.model !== 'string') return false
    localSetup = true
    runConcurrency = usesCandidatePicker ? concurrency : null
    applyGuard.clearStopError()
    applyGuard.clearReleaseMayClose()
    undoOutcome = null
    const id = uuid('orgRun')
    runModelSelection = { ...selectedModel }
    observer.watch(null)
    observed = null
    shownResult = null
    draftSync.clearDraft()
    connection = 'connected'
    admission = null
    state = 'estimating'
    startedAt = now()
    error = null
    clearPreviewData()
    clearResultData()
    clearEstimateData({ keepCounts: true })
    publish()
    const acquired = await acquireLock(token, stamp, profileId)
    if (!stillCurrent(token, stamp)) return false
    if (!acquired) return failWith(editorErrorKey(), token, { code: 'organize-lock' })
    setLockPhase('estimating')
    if (typeof flush === 'function') {
      try { await flush() } catch { return failWith('organize.failed.body', token, { code: 'io' }) }
    }
    const current = () => stillCurrent(token, stamp)
    if (!current()) return false
    const hint = buildHint(selection)
    const estimatedLogic = requestLogic(selectedLogic, hint)
    const payload = {
      profileId, runId: id, protocol: ORGANIZE_PROTOCOL, mode: selectedMode, logic: estimatedLogic,
      updatedAtById: compactUpdatedAtHint(hint.eligibleUpdatedAt), currentSessionId: hint.currentSessionId,
      modelSelection: runModelSelection,
      ...inputSelection,
    }
    let estimate
    try {
      estimate = await callWithBuckets((includeBuckets) => api.organizeEstimate(includeBuckets ? payload : {
        ...payload, logic: selectedLogic,
      }), current)
    } catch { return failWith('organize.failed.body', token, { code: 'io' }) }
    if (!current()) return false
    if (estimate?.ok !== true) return failFromResult(estimate, token)
    const ticket = estimate.admission
    if (typeof ticket?.token !== 'string' || !ticket.token || typeof ticket.hostEpoch !== 'string' || !ticket.hostEpoch ||
      !Number.isFinite(ticket.expiresAt)) return failWith('organize.run.refreshRequired', token)
    estimateValue = estimate.estimate ?? null
    counts = estimate.counts ?? null
    overLimit = Number(estimateValue?.totalTokens) > CONFIRM_TOKEN_LIMIT
    const deep = selectedMode === 'deep'
    admission = {
      input: Object.freeze({
        profileId, runId: id, hostEpoch: ticket.hostEpoch, ticket: ticket.token,
        confirmDeep: deep, allowOverLimit: overLimit,
      }),
      expiresAt: ticket.expiresAt, stamp, uncertain: false,
    }
    const candidateCount = counts?.candidates ?? 0
    pendingConfirm = { deep, overLimit, selectedCount: payload.selectedIds?.length ?? candidateCount, candidateCount }
    state = 'confirming'
    publish()
    return true
  }

  const confirm = () => state === 'confirming' || state === 'retry-admission' ? sendAdmission() : false
  const canConfirm = () => !entryState().disabled && !statusError && !lockAttempt && !viewOnly &&
    (state === 'confirming' && admission !== null || state === 'retry-admission' && pendingAdmission?.retryEligible === true)

  // --- open, close, stop & release ------------------------------------------
  const open = ({ observeOnly = false } = {}) => {
    if (disposed || opened || (observeOnly ? !hasLifecycle : entryState().disabled)) return false
    opened = true
    viewStamp = profileStamp()
    draftSync.observeDraftDocument()
    viewOnly = observeOnly
    localSetup = false
    runConcurrency = null
    undoOutcome = null
    state = hasLifecycle ? 'checking' : 'idle'
    modelCatalog = null
    modelSelection = null
    runModelSelection = null
    modelLoad = usesModelPicker ? 'loading' : 'idle'
    clearPreviewData()
    clearResultData()
    clearEstimateData()
    startedAt = null
    error = null
    firstUse = !observeOnly && !readOrganizeOnboarded(storage, profileIdOf())
    logic = readOrganizeLogic(storage, profileIdOf())
    dispatchDialog({ kind: 'organize', titleKey: 'organize.title' })
    publish()
    if (hasLifecycle) {
      const profileId = profileIdOf()
      const pending = pendingAdmission?.input
      const { target, recovering } = applyGuard.recoveryTarget(profileId, pending)
      if (target?.profileId === profileId) {
        observer.watch(target, {
          admissionPending: sameRun(pending, target) && pendingAdmission.settled === false,
          keepMissing: true,
          discoverOnTerminal: sameRun(recovering, target),
        })
      } else observer.discover({ profileId })
    }
    void refreshStatus()
    if (!observeOnly) void refreshModels({ restorePreferred: true })
    return true
  }

  const returnToSetup = () => {
    runToken += 1
    detach()
    clearPreviewData()
    clearResultData()
    clearEstimateData()
    undoOutcome = null
    runModelSelection = null
    runConcurrency = null
    applyGuard.clearStopError()
    error = null
    state = 'idle'
    releaseLock()
    publish()
    return true
  }

  const adjust = () => (state === 'confirming' && admission !== null && pendingAdmission === null || canAdjust())
    ? returnToSetup() : false

  const requestClose = () => {
    const draft = draftSync.current
    if (disposed || !opened || cancelPrompt || draftSync.deferring || draftSync.retry || state === 'applying' ||
        state === 'done' && (undoOutcome === 'pending' || undoState().reason === 'pending')) return false
    return state === 'ready' && (draftSync.draftDirty() || draft?.flight || draft?.retry || draft?.error?.kind === 'conflict')
      ? deferPreview() : closeNow()
  }

  const requestCloseAndKeepRun = (hasUnsubmittedEdit = false) => {
    const proof = applyGuard.unknownCloseProof()
    if (cancelPrompt || proof === null) return false
    if (!draftSync.draftDirty() && hasUnsubmittedEdit !== true) return closeNow()
    draftSync.clearDraftTimer()
    cancelPrompt = {
      action: 'detach', target: observed, ...proof,
      promptToken: Symbol(), token: runToken, stamp: profileStamp(),
    }
    publish()
    return true
  }

  const requestStop = (intent = 'close') => {
    const action = applyGuard.stopAction()
    if (!opened || disposed || !action || cancelPrompt ||
        (intent === 'regenerate' && (action !== 'release' || !canPrepare()))) return false
    draftSync.clearDraftTimer()
    cancelPrompt = {
      action, intent, target: observed, planId: plan?.planId,
      cancel: action === 'cancel' ? observer.captureCancel() : null,
      promptToken: Symbol(), token: runToken, stamp: profileStamp(),
    }
    publish()
    return true
  }

  const dismissCancel = (promptToken) => {
    if (!cancelPrompt || promptToken !== cancelPrompt.promptToken ||
        !stillCurrent(cancelPrompt.token, cancelPrompt.stamp)) return false
    cancelPrompt = false
    draftSync.scheduleDraft()
    publish()
    return true
  }

  const requestDismiss = () => {
    if (!opened || disposed) return false
    if (cancelPrompt) return dismissCancel(cancelPrompt.promptToken)
    if (applyGuard.stopAction()) return requestStop()
    return canDismiss() ? requestClose() : false
  }

  const deferPreview = () => {
    if (!canDeferPreview()) return false
    const draft = draftSync.current
    if (!draftSync.draftDirty() && !draft?.flight && !draft?.retry &&
        draft?.error?.kind !== 'conflict' && !draft?.error?.needsAck) return closeNow()
    draftSync.clearDraftTimer()
    cancelPrompt = { action: 'later', promptToken: Symbol(), token: runToken, stamp: profileStamp() }
    publish()
    return true
  }

  const confirmCancel = async (promptToken) => {
    const request = cancelPrompt
    if (!request || promptToken !== request.promptToken || !stillCurrent(request.token, request.stamp)) return false
    if (request.action === 'detach') {
      if (applyGuard.eligibleDetach(request)) return closeNow()
      dismissCancel(promptToken)
      return false
    }
    if (request.action === 'later') {
      if (!canKeepDraftOnLater()) {
        dismissCancel(promptToken)
        return false
      }
      cancelPrompt = false
      draftSync.deferring = true
      publish()
      const saved = await draftSync.flushDraft()
      if (!stillCurrent(request.token, request.stamp)) return false
      draftSync.deferring = false
      const draft = draftSync.current
      if (saved && state === 'ready' && draft && !draftSync.draftDirty() && !draft.error && sameTarget(draft.target, observed)) {
        return closeNow()
      }
      publish()
      return false
    }
    if (!applyGuard.eligibleStop(request)) {
      if (request.action === 'cancel') applyGuard.stopFailed(request.action, 'organize-run-changed')
      dismissCancel(promptToken)
      return false
    }
    cancelPrompt = false
    return applyGuard.executeStop(request)
  }

  // --- setup controls -------------------------------------------------------
  const claimEditor = async () => {
    if (!opened || !canClaim()) return false
    const token = runToken
    const stamp = profileStamp()
    const acquired = await acquireLock(token, stamp, profileIdOf())
    if (!stillCurrent(token, stamp)) return false
    if (acquired && hasEditorAccess()) {
      if (error?.code === 'organize-lock') error = null
      setLockPhase('preview')
    } else if (acquired) releaseLock()
    else if (state === 'ready') error = { code: 'organize-lock', key: editorErrorKey(), stage: 'preview' }
    publish()
    return acquired && canClaim()
  }

  const ackFirstUse = () => {
    if (!editable() || !firstUse) return false
    writeOrganizeOnboarded(storage, profileIdOf())
    firstUse = false
    publish()
    return true
  }

  const replaceModelSelection = (next) => {
    if (modelSelection?.provider === next.provider && modelSelection?.model === next.model &&
      modelSelection?.reasoningEffort === next.reasoningEffort) return true
    invalidateConfirm()
    modelSelection = next
    runModelSelection = null
    publish()
    return true
  }

  const setModel = (provider, model) => {
    if (!opened || !editableForSetup() || modelLoad !== 'ready') return false
    const entry = catalogModel({ provider, model })
    if (!entry) return false
    const effort = entry.reasoning?.defaultEffort
    return replaceModelSelection({ provider, model, ...(effort === undefined ? {} : { reasoningEffort: effort }) })
  }

  const setReasoningEffort = (effort) => {
    if (!opened || !editableForSetup() || modelLoad !== 'ready' || modelSelection === null) return false
    const reasoning = catalogModel(modelSelection)?.reasoning
    if (!reasoning || (effort === '' ? reasoning.defaultEffort !== undefined : !reasoning.efforts.some((row) => row.id === effort))) return false
    const { provider, model } = modelSelection
    return replaceModelSelection({ provider, model, ...(effort === '' ? {} : { reasoningEffort: effort }) })
  }

  const setMode = (next) => {
    if (!editableForSetup()) return false
    const modeNext = next === 'deep' ? 'deep' : 'quick'
    if (modeNext === mode) return true
    invalidateConfirm()
    mode = modeNext
    publish()
    return true
  }

  const setLogic = (next) => {
    if (!editableForSetup()) return false
    const preset = ORGANIZE_LOGIC_PRESETS.includes(next?.preset) ? next.preset : ''
    const text = typeof next?.text === 'string' ? next.text.slice(0, 500) : ''
    if (logic.preset === preset && logic.text === text) return true
    invalidateConfirm()
    logic = { preset, text }
    writeOrganizeLogic(logic, storage, profileIdOf())
    publish()
    return true
  }

  const setConcurrency = (value) => {
    if (!usesCandidatePicker || !editableForSetup() || !Number.isSafeInteger(value) || value < 1 || value > MAX_ORGANIZE_CONCURRENCY) return false
    if (concurrency === value) return true
    invalidateConfirm()
    concurrency = value
    publish()
    return true
  }

  const setBatchSize = (value) => {
    if (!usesCandidatePicker || !editableForSetup() || !Number.isSafeInteger(value) || value < 1 || value > QUICK_BATCH_SIZE) return false
    if (batchSize === value) return true
    invalidateConfirm()
    batchSize = value
    publish()
    return true
  }

  const selectCandidates = (all) => {
    if (!editableForSetup() || !usesCandidatePicker) return false
    if (all === true) {
      if (candidateLoad !== 'ready') return false
      const visible = filteredCandidates()
      if (visible.length === 0) return false
      if (visible.every(({ id }) => selectedIds.has(id))) return true
      invalidateConfirm()
      for (const { id } of visible) selectedIds.add(id)
    } else {
      if (selectedIds.size === 0) return true
      invalidateConfirm()
      selectedIds = new Set()
    }
    publish()
    return true
  }

  const selectUngrouped = () => {
    if (!editableForSetup() || !usesCandidatePicker || candidateLoad !== 'ready') return false
    const ungroupedIds = [...candidates.values()].filter((row) => (row.groupId ?? null) === null).map((row) => row.id)
    if (ungroupedIds.length === 0) return false
    const next = new Set(ungroupedIds)
    if (selectedIds.size === next.size && ungroupedIds.every((id) => selectedIds.has(id))) return true
    invalidateConfirm()
    selectedIds = next
    publish()
    return true
  }

  const toggleCandidateGroup = (groupKey) => {
    if (!editableForSetup() || !usesCandidatePicker || candidateLoad !== 'ready' || typeof groupKey !== 'string' || groupKey === '') return false
    const node = findNodeInTree(filteredCandidateTree(), groupKey)
    if (!node || node.descendantIds.length === 0) return false
    invalidateConfirm()
    const currentValid = new Set([...selectedIds].filter((selected) => candidates.has(selected)))
    selectedIds = toggleGroupSelection(node, currentValid)
    publish()
    return true
  }

  const setCandidateQuery = (query) => {
    if (!usesCandidatePicker || !editableForSetup() || typeof query !== 'string') return false
    candidateQuery = query
    publish()
    return true
  }

  const toggleCandidate = (id, checked) => {
    if (!editableForSetup() || candidateLoad !== 'ready' || !candidates.has(id)) return false
    const cleaned = new Set([...selectedIds].filter((selected) => candidates.has(selected)))
    const nextChecked = Boolean(checked)
    if (cleaned.has(id) === nextChecked && cleaned.size === selectedIds.size) return true
    invalidateConfirm()
    selectedIds = cleaned
    if (nextChecked) selectedIds.add(id)
    else selectedIds.delete(id)
    publish()
    return true
  }

  // --- preview editing (delegated to pure core transforms) ------------------
  const applyPreviewEdit = (result) => {
    if (!result.changed) return false
    if (result.items !== undefined) items = result.items
    if (result.groups !== undefined) groups = result.groups
    previewEdited()
    return true
  }

  const toggleItem = (sessionId) => canEdit() ? applyPreviewEdit(togglePreviewItem(items, sessionId)) : false
  const toggleGroup = (key) => canEdit() ? applyPreviewEdit(togglePreviewGroup(items, groups, key)) : false
  const setTarget = (sessionId, target) => canEdit() ? applyPreviewEdit(setPreviewTarget(items, groups, storeSnapshot().doc, sessionId, target)) : false
  const renameGroup = (ref, name) => canEdit() ? applyPreviewEdit(renamePreviewGroup(groups, ref, name)) : false
  const setParent = (ref, parentId) => canEdit() ? applyPreviewEdit(setPreviewParent(groups, storeSnapshot().doc, ref, parentId)) : false
  const mergeGroup = (ref, target) => canEdit() ? applyPreviewEdit(mergePreviewGroup(items, groups, storeSnapshot().doc, ref, target)) : false
  const skipItem = (sessionId) => canEdit() ? applyPreviewEdit(skipPreviewItem(items, sessionId)) : false
  const allowChanged = (sessionId) => canEdit() ? applyPreviewEdit(allowChangedItem(items, sessionId)) : false

  // --- apply & undo ---------------------------------------------------------
  const checkDocument = () => snapshot.canCheckDocument ? applyGuard.refreshGroups() : false

  const undoLast = async () => {
    if (disposed || typeof undo?.undo !== 'function' || typeof commit !== 'function' ||
        (opened && (cancelPrompt || applyGuard.stopPending || undoOutcome === 'pending'))) return false
    const availability = undoState()
    if (!availability.available) {
      if (availability.reason !== 'pending') notify({
        kind: 'error',
        message: t(availability.reason === 'unknown' ? 'organize.undo.unknown' : 'organize.undoUnavailable'),
      })
      return false
    }
    const stamp = profileStamp()
    const token = runToken
    const target = applyGuard.committedRun
    const fromResult = opened && state === 'done'
    const operation = undo.undo({ commit, profileId: profileIdOf(), profileStamp, snapshot: storeSnapshot() })
    if (fromResult) undoOutcome = 'pending'
    publish()
    const result = await operation
    const ok = result?.ok === true
    // Closing the observer changes its token while the committed result is retained.
    if (disposed || stamp !== profileStamp() || target !== applyGuard.committedRun) return ok
    const key = ok ? 'organize.undo.done'
      : result?.code === 'organize-undo-unknown' ? 'organize.undo.unknown'
        : result?.code === 'organize-undo-unavailable' ? 'organize.undoUnavailable' : 'organize.undo.failed'
    if (target?.stamp === stamp) {
      target.undoOutcome = key
      if (ok) {
        target.applied = []
        target.skipped = []
      }
      if (opened && viewStamp === stamp && state === 'done') {
        applied = target.applied
        skipped = target.skipped
        undoOutcome = target.undoOutcome
      }
    }
    if (token === runToken) notify({ kind: ok ? 'success' : 'error', message: t(key) })
    publish()
    return ok
  }

  const regenerate = () => applyGuard.stopAction() === 'release' ? requestStop('regenerate') : start()
  const reconfigure = () => applyGuard.stopAction() === 'release' && canPrepare() ? requestStop('regenerate') : false

  // --- lifecycle ------------------------------------------------------------
  const applyEpoch = () => {
    runToken += 1
    modelToken += 1
    resetCandidates()
    statusToken += 1
    status = initialStatus()
    detach()
    applyGuard.resetForEpoch()
    undoOutcome = null
    clearPreviewData()
    if (undo && typeof undo.clear === 'function') undo.clear()
    clearResultData()
    clearEstimateData()
    error = null
    firstUse = false
    if (opened) {
      opened = false
      dispatchDialog(null)
    }
    releaseLock()
    state = 'idle'
    lastStoreKey = null
    publish()
    void refreshStatus()
  }

  const onStoreChange = () => {
    const key = recordStoreKey()
    if (key === lastStoreKey) return
    lastStoreKey = key
    const stamp = profileStamp()
    if (lastProfileStamp !== stamp) {
      lastProfileStamp = stamp
      applyEpoch()
      return
    }
    draftSync.observeDraftDocument()
    publish()
  }

  let unsubscribeStore = null
  snapshot = buildSnapshot()
  if (store && typeof store.subscribe === 'function') unsubscribeStore = store.subscribe(onStoreChange)
  let unsubscribeLock = null
  if (lock && typeof lock.subscribe === 'function') {
    unsubscribeLock = lock.subscribe(() => { publish() })
  }

  const onMarkerChange = (event) => {
    if (!disposed && (event.key === ADMISSION_GUARD_KEY || event.key === COMMIT_GUARD_KEY || event.key === null)) publish()
  }
  globalThis.addEventListener?.('storage', onMarkerChange)
  const unsubscribeReleaseVisibility = connectivity?.subscribe(applyGuard.onReleaseVisibility)
  const onVisibilityChange = () => {
    if (!connectivity) applyGuard.onReleaseVisibility()
    if (globalThis.document?.visibilityState === 'hidden' && opened && state === 'ready' &&
        !cancelPrompt && draftSync.draftDirty() && !draftSync.current.error) void draftSync.flushDraft()
  }
  globalThis.document?.addEventListener?.('visibilitychange', onVisibilityChange)

  const entry = () => ({ ...entryState() })

  const dispose = () => {
    if (disposed) return
    disposed = true
    runToken += 1
    globalThis.removeEventListener?.('storage', onMarkerChange)
    globalThis.document?.removeEventListener?.('visibilitychange', onVisibilityChange)
    unsubscribeReleaseVisibility?.()
    observer.dispose()
    detach()
    plan = null
    releaseLock()
    if (typeof unsubscribeStore === 'function') unsubscribeStore()
    unsubscribeStore = null
    if (typeof unsubscribeLock === 'function') unsubscribeLock()
    unsubscribeLock = null
    lock?.dispose?.()
    listeners.clear()
    opened = false
    state = 'idle'
    if (snapshot.canRetryRelease || snapshot.canDeferPreview || snapshot.canCloseAndKeepRun) {
      snapshot = { ...snapshot, canRetryRelease: false, retryReleaseToken: null, canDeferPreview: false, canCloseAndKeepRun: false }
    }
  }

  if (autoProbe) void refreshStatus()

  return {
    getSnapshot,
    subscribe,
    entry,
    open,
    requestClose,
    requestCloseAndKeepRun,
    requestDismiss,
    deferPreview,
    adjust,
    close: requestClose,
    requestStop,
    claimEditor,
    confirmCancel,
    retryRelease: (token) => applyGuard.retryRelease(token),
    dismissCancel,
    ackFirstUse,
    setMode,
    setModel,
    setReasoningEffort,
    refreshModels,
    refreshCandidates,
    setCandidateQuery,
    selectCandidates,
    selectUngrouped,
    toggleCandidate,
    toggleCandidateGroup,
    setBatchSize,
    setConcurrency,
    setLogic,
    start,
    confirm,
    apply: () => applyGuard.apply(),
    retryApply: () => applyGuard.retryApply(),
    retryDraft: (token) => draftSync.retryDraft(token),
    resolveDraftConflict: (choice, shown) => draftSync.resolveDraftConflict(choice, shown),
    retryObservation: () => observer.refresh({ result: true }),
    checkDocument,
    undo: undoLast,
    regenerate,
    reconfigure,
    refreshStatus,
    toggleItem,
    toggleGroup,
    setTarget,
    renameGroup,
    setParent,
    mergeGroup,
    skipItem,
    allowChanged,
    applyEpoch,
    dispose,
    get state() {
      return state
    },
  }
}

// Re-export form keeps the dead-export guard scoped to declaration lines.
export { createOrganizeRun }
