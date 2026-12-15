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
  normalizePlanGroups,
  previewWarnings as collectPreviewWarnings,
  renameGroup as renamePreviewGroup,
  setParent as setPreviewParent,
  setTarget as setPreviewTarget,
  skipItem as skipPreviewItem,
  toEditableItem,
  toggleGroup as togglePreviewGroup,
  toggleItem as togglePreviewItem,
} from '../core/organize-preview-model.js'
import { buildCandidateTree, filterCandidateTree, findNodeInTree, toggleGroupSelection } from '../core/organize-tree.js'
import { API_ERRORS, ORGANIZE_PROTOCOL, isOrganizePreviewState, isOrganizeReceiptResult } from './api.js'
import {
  WORK_STATES,
  allowsPlan,
  applyPredecessor,
  awaitWrite,
  baselineDigest,
  canAcceptDirectReceipt,
  canAcceptDirectRejection,
  createOrganizeStorageGuards,
  definitiveRejection,
  isLive,
  isSuccess,
  matchesAttempt,
  matchesReleasePreview,
  matchesReleaseTerminal,
  readErrorDetail,
  rejectedAfter,
  rejectedPreview,
  sameApplyPreview,
  samePreviewVersion,
  sameRejectedAttempt,
  sameRun,
  sameTarget,
} from './organize-apply-guard.js'
import { copyDraftEdits, restoreDraft, sameDraftEdits } from './organize-draft.js'
import {
  confirmDraftWrite,
  coversInitialSave,
  createOrganizeDraftSync,
  markDraftConflict,
  matchesNewDraft,
} from './organize-draft-sync.js'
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
const MAX_SUBSCRIBER_ERROR_WARNINGS = 3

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
  // --- cohesive controller state cluster ------------------------------------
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
  let cachedBaseCandidates = null
  let cachedBaseGroups = null
  let cachedAllCandidates = []
  let cachedBaseTree = null
  let cachedFilteredBase = null
  let cachedFilteredQuery = null
  let cachedFilteredTree = null
  let cachedFilteredVisibleItems = []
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

  // Apply, stop/release, and draft-authority tracking (cohesive with state above).
  const pendingApplies = new Map()
  let preparingApply = false
  let applyFailure = null
  let applyRejection = null
  let applyResultIssue = null
  let observedUnknownApply = null
  let committedRun = null
  let stopPending = null
  let stopError = null
  let releaseProof = null
  let releaseRetry = null
  let releaseMayClose = false
  let draftRetryGrant = null
  let draftDocumentRevision = null
  let draftDocumentEpoch = null
  let subscriberErrorWarnings = 0

  const draftTimers = timers ?? globalThis
  const hasLifecycle = typeof api?.organizeRunStatus === 'function' && typeof api?.organizeRunResult === 'function'
  const guards = createOrganizeStorageGuards({ storage, now })
  const listeners = new Set()
  let observer = null
  let snapshot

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

  // --- apply guard & storage fence helpers ----------------------------------
  const currentApply = () => pendingApplies.get(profileIdOf())

  const hasReceiptFor = (run) => sameRun(committedRun, run) && allowsPlan(run, committedRun.planId) &&
    committedRun.attemptId === run.attemptId && committedRun.draftRevision === run.draftRevision

  const hasMatchingReceipt = () => state === 'done' && hasReceiptFor(observed)

  const guarded = (run) => sameRun(currentApply()?.input, run) || guards.isCommitGuarded(run)

  const restoreApplyMarker = (marker) => {
    const input = guards.parseCommitInput(marker)
    if (input === null) return
    pendingApplies.set(input.profileId, { input, posting: false, uncertain: true })
  }

  const applyingLocally = () => {
    const attempt = currentApply()
    return preparingApply || sameTarget(attempt?.input, observed) && !attempt.hostUnknown &&
      (attempt.posting || attempt.accepted)
  }

  const rejectedApplySettling = () => applyRejection !== null && !applyRejection.settled &&
    (applyRejection.awaitingStatus || sameRejectedAttempt(applyRejection, observed))

  const applyErrorDetail = (key, params = null) => ({
    code: 'organize-apply-failed',
    key,
    params,
    stage: 'apply',
    elapsedMs: startedAt === null ? null : Math.max(0, now() - startedAt),
  })

  const applyError = (key) => {
    const detail = applyErrorDetail(key)
    error = detail
    reportOrganizeError(detail)
    state = plan ? 'ready' : 'failed'
    publish()
    return false
  }

  const blocksDraftAuthority = (run, revision) => sameTarget(applyFailure, run) && revision < applyFailure.nextRevision
  const hasCommitBarrier = (profileId) => Boolean(currentApply()) || guards.hasCommitMarker(profileId)

  const retireApply = (run, exact = false) => {
    const pending = pendingApplies.get(run.profileId)
    if (sameRun(pending?.input, run) && allowsPlan(run, pending.input.planId) &&
        (!exact || pending.input.attemptId === run.attemptId)) {
      pendingApplies.delete(run.profileId)
    }
    guards.clearCommit(run, exact)
  }

  const refreshGroups = async () => {
    if (typeof refreshDocument !== 'function') return false
    try { await refreshDocument(); return true } catch { return false }
  }

  // --- draft debounce + CAS scheduler (narrow 8-field dependency surface) ---
  const draftSync = createOrganizeDraftSync({
    api,
    timers: draftTimers,
    now,
    getDraftInput: () => ({
      active: opened && !disposed && viewStamp === profileStamp(),
      observed,
      planId: plan?.planId ?? null,
      items,
      groups,
      doc: storeSnapshot().doc,
      canSchedule: state === 'ready' && canEdit(),
      canFlush: hasDraftAuthority() && ownsEditor() && !guarded(observed) &&
        connection === 'connected' && !statusError && !stopPending,
      preparingApply,
      blockedCode: !ownsEditor() ? 'organize-lock' : statusError?.code ?? API_ERRORS.ORGANIZE_RUN_NOT_READY,
      isCurrentOwner: (owner) => stillCurrent(owner.token, owner.stamp) &&
        sameTarget(owner.identity, observed) && allowsPlan(observed, owner.identity.planId) &&
        plan?.planId === owner.identity.planId,
      isCurrentRun: (owner) => stillCurrent(owner.token, owner.stamp),
    }),
    onSaved: ({ resultRefresh }) => {
      observer?.refresh({ result: resultRefresh === true })
    },
    onConflict: () => {
      observer?.refresh({ result: true })
    },
    onError: () => {
      observer?.refresh({ result: true })
    },
    onChange: () => {
      publish()
    },
  })

  const localDraftEdits = () => draftSync.localEdits(items, groups)
  const draftDirty = () => draftSync.isDirty(items, groups)

  const observeDraftDocument = () => {
    // Keep the view's confirmed revisions even before the first preview Result.
    if (!opened || viewStamp !== profileStamp()) return
    const { revision, lastConfirmed } = storeSnapshot()
    if (Number.isSafeInteger(revision) && lastConfirmed?.revision === revision) {
      draftDocumentRevision = Math.max(draftDocumentRevision ?? revision, revision)
    }
  }

  const observeHostEpoch = (run) => {
    if (run && run.hostEpoch !== draftDocumentEpoch) {
      if (draftDocumentEpoch !== null) draftDocumentRevision = null
      draftDocumentEpoch = run.hostEpoch
    }
  }

  const clearInitialSaveAckIfStale = (run) => {
    const draft = draftSync.current
    if (draft?.initialSaveAck && run && (!sameTarget(draft.initialSaveAck, run) ||
        run.state !== 'preview-unsaved' && run.state !== 'ready' || run.error)) {
      draft.initialSaveAck = null
    }
  }

  const clearDraftState = () => {
    draftSync.clear()
    draftRetryGrant = null
  }

  const hasDraftAuthority = () => {
    const draft = draftSync.current
    return Boolean(draft?.editable === true && !draft.initialSaveAck && observed?.state === 'ready' &&
      sameTarget(draft.target, observed) && allowsPlan(observed, plan?.planId) &&
      draft.revision >= observed.draftRevision &&
      draft.applyRevision === observed.applyRevision &&
      storeSnapshot().revision === plan?.snapshot?.docRevision &&
      !blocksDraftAuthority(observed, draft.applyRevision))
  }

  const previewBaselineStale = () => {
    if (!plan) return false
    const draft = draftSync.current
    const { revision } = storeSnapshot()
    const baseline = plan.snapshot?.docRevision
    const initialBaseline = draft?.initialBaseline &&
      (observed?.state === 'preview-unsaved' || observed?.state === 'ready') &&
      sameTarget(draft.target, observed) && allowsPlan(observed, plan.planId) ? draft.initialBaseline : null
    return draft?.code === API_ERRORS.ORGANIZE_STALE || initialBaseline === 'stale' || Number.isInteger(baseline) &&
      (revision !== baseline || initialBaseline !== null && draftDocumentRevision > baseline)
  }

  const draftIdentity = () => {
    const { profileId, runId, hostEpoch } = draftSync.current.target
    return { profileId, runId, hostEpoch, planId: plan.planId }
  }

  const draftConflictAuthority = () => {
    const draft = draftSync.current
    if (!opened || disposed || viewStamp !== profileStamp() || state !== 'ready' || !plan ||
        draft?.error?.kind !== 'conflict' || !draft.error.read || draftSync.retry || draft.flight ||
        draftSync.hasPendingTimer() ||
        !sameTarget(draft.target, observed) || !allowsPlan(observed, plan.planId) ||
        draft.target.state !== observed.state || observed.state === 'apply-unknown' || guarded(observed) ||
        draft.revision !== observed.draftRevision || draft.applyRevision !== observed.applyRevision ||
        statusError || connection !== 'connected') return null

    // The conflict belongs to one profile, run, plan and host epoch. Keep its
    // confirmation reference through equivalent reads and editor acquisition.
    const grant = draft.error.authority
    if (grant && grant.confirmation.draftRevision === draft.revision &&
        grant.applyRevision === draft.applyRevision && grant.state === observed.state &&
        (grant.edits === draft.edits || sameDraftEdits(grant.edits, draft.edits))) {
      grant.edits = draft.edits
      return grant.confirmation
    }
    const confirmation = Object.freeze({ hostEpoch: draft.target.hostEpoch, draftRevision: draft.revision })
    draft.error.authority = { confirmation, applyRevision: draft.applyRevision, state: observed.state, edits: draft.edits }
    return confirmation
  }

  const canReplayGuardedDraft = () => {
    const draft = draftSync.current
    const retry = draft.retry
    if (!retry || draft.editable !== false || draft.code !== API_ERRORS.ORGANIZE_RUN_IO ||
        draft.target.state !== 'ready' || observed.state !== 'ready' || checkingRun || !ownsEditor() ||
        !sameTarget(retry.input, observed) || retry.input.planId !== plan.planId ||
        retry.input.draftRevision !== draft.revision || draft.revision !== observed.draftRevision ||
        retry.applyRevision !== draft.applyRevision || draft.applyRevision !== observed.applyRevision) return false
    const doc = storeSnapshot()
    const baseline = plan.snapshot?.docRevision
    return doc.docState === 'ready' && !doc.optimistic && !isPending() &&
      doc.revision === baseline && doc.doc?.revision === baseline && retry.document?.revision === baseline &&
      (doc.doc === retry.document || canonicalGroupDoc(doc.doc) === canonicalGroupDoc(retry.document))
  }

  const draftRetryAction = (kind, authority) => {
    const draft = draftSync.current
    if (!opened || disposed || viewStamp !== profileStamp() || state !== 'ready' || !plan?.planId ||
        !sameTarget(draft.target, observed) || !allowsPlan(observed, plan.planId) ||
        (observed.state !== 'ready' && observed.state !== 'preview-unsaved') ||
        cancelPrompt || draftSync.deferring || stopPending || statusError ||
        connection !== 'connected' || guarded(observed)) return null
    if (kind === 'conflict') return authority === null ? 'check' : null
    if ((kind !== 'unsaved' && kind !== 'error') || undoState().reason === 'pending') return null
    if (draft.revision === null) {
      if (previewBaselineStale()) return null
      if (observed.state === 'preview-unsaved') return 'initial'
    }
    if (!hasDraftAuthority()) return kind === 'error' && canReplayGuardedDraft() ? 'replay' : 'check'
    return kind === 'error' && ownsEditor() ? 'ordinary' : null
  }

  const draftRetryTokenFor = (kind, authority) => {
    const action = draftRetryAction(kind, authority)
    if (action === null) {
      draftRetryGrant = null
      return null
    }
    const draft = draftSync.current
    const { revision, applyRevision, error: draftError, retry } = draft
    const planId = plan.planId
    const edits = action === 'ordinary' ? localDraftEdits() : null
    const grant = draftRetryGrant
    // Equivalent Result reads and renders retain the grant. A different draft,
    // failed attempt, or set of edits needs a newly rendered action.
    if (grant?.action === action && grant.draft === draft && grant.planId === planId &&
        grant.runToken === runToken && grant.stamp === viewStamp &&
        grant.error === draftError && grant.retry === retry && grant.revision === revision &&
        grant.applyRevision === applyRevision &&
        grant.run.state === observed.state && grant.run.draftRevision === observed.draftRevision &&
        grant.run.applyRevision === observed.applyRevision && (!edits || sameDraftEdits(grant.edits, edits))) return grant.token

    const token = Symbol()
    draftRetryGrant = {
      token, action, draft, planId, runToken, stamp: viewStamp, run: observed,
      error: draftError, retry, revision, applyRevision, edits,
    }
    return token
  }

  const draftStatus = () => {
    const draft = draftSync.current
    if (!draft) return null
    const authority = draftConflictAuthority()
    const kind = draftSync.retry || draft.flight || draft.initialSaveAck || draftSync.hasPendingTimer() ? 'saving'
      : draft.error?.kind ?? (draft.revision === null ? 'unsaved' : draftDirty() ? 'saving' : 'saved')
    return {
      kind, code: draft.error?.code ?? draft.code, draftRevision: draft.revision,
      authorityReady: authority !== null, authority, retryToken: draftRetryTokenFor(kind, authority),
    }
  }

  const retryDraft = (token) => {
    const grant = draftRetryGrant
    if (!grant || grant.token !== token || draftStatus()?.retryToken !== token) return false
    // Consume before refreshing or posting. Either can synchronously publish.
    draftRetryGrant = null
    if (grant.action === 'check') {
      observer.refresh({ result: true })
      return false
    }
    if (undoState().reason === 'pending') return false
    const owner = { identity: draftIdentity(), token: runToken, stamp: viewStamp }
    return draftSync.runRetry(grant.action, owner)
  }

  const resolveDraftConflict = (choice, shown) => {
    const authority = draftConflictAuthority()
    const draft = draftSync.current
    if (!authority || shown !== authority || draftSync.deferring || cancelPrompt || stopPending) return false
    if (choice === 'authority') {
      const restored = restoreDraft(draft.original, draft.edits)
      items = restored.items
      groups = restored.groups
      draft.error = null
      publish()
      return true
    }
    if (choice !== 'local' || !canClaim() || !ownsEditor()) return false
    draft.error = null
    const saving = draftSync.flush({ confirmedRevision: authority.draftRevision })
    if (!draftSync.current?.flight) publish()
    return saving
  }

  const settleRejectedPreview = (result) => {
    // The observer matched this Result to Status. A later draft cannot reopen this settlement.
    if (result.run.state === 'ready' && sameRejectedAttempt(applyRejection, result.run) &&
        applyRejection.draftRevision === result.draftRevision && allowsPlan(applyRejection, result.planId)) {
      applyRejection.planId ??= result.planId
      applyRejection.settled = true
    }
  }

  const presentPreview = (result) => {
    const existingDraft = draftSync.current
    const retained = existingDraft && sameRun(existingDraft.target, result.run) && plan?.planId === result.planId ? existingDraft : null
    const changedEpoch = retained && !sameTarget(retained.target, result.run)
    if (retained?.initialSaveAck && !changedEpoch && !coversInitialSave(result.run, retained.initialSaveAck)) {
      publish()
      return
    }
    // Equal local and authoritative edits can be temporary during a conflict.
    const needsAck = retained?.flight?.needsAck || retained?.error?.needsAck
    const keepLocal = retained && (retained.error?.kind === 'conflict' || needsAck || draftDirty() ||
      retained.flight && !retained.initialSaveAck || retained.retry)
    if (retained?.revision != null && !changedEpoch &&
        (result.draftRevision === null || result.draftRevision < retained.revision)) return
    plan = {
      planId: typeof result.planId === 'string' && result.planId !== '' ? result.planId : null,
      snapshot: result.snapshot && typeof result.snapshot === 'object' ? result.snapshot : null,
      estimate: result.estimate ?? estimateValue,
      usage: result.usage ?? null,
      warnings: Array.isArray(result.warnings) ? result.warnings : [],
    }
    if (result.estimate) estimateValue = result.estimate
    mode = result.snapshot.mode
    if (error?.stage === 'preview') error = null
    const original = {
      items: result.items.map(toEditableItem),
      groups: normalizePlanGroups(result.groups),
    }
    const flight = changedEpoch ? null : retained?.flight
    const authorityChanged = retained && (result.draftRevision !== retained.revision || !sameDraftEdits(result.edits, retained.edits))
    // The previous durable edits can also be the user's newer local intent.
    // Their equality gives no outcome for an earlier dispatched request.
    const fromLocalWrite = retained && !changedEpoch && [flight?.request, retained.retry].some((request) =>
      matchesNewDraft(request, result.run.state, result.draftRevision, result.applyRevision, result.edits))
    const localMatches = keepLocal && sameDraftEdits(localDraftEdits(), result.edits)
    if (!keepLocal) {
      const restored = restoreDraft(original, result.edits)
      items = restored.items
      groups = restored.groups
    }
    const draft = !retained || changedEpoch ? draftSync.beginReplacement() : retained
    // Only an editable Ready Result verifies the baseline after an unsaved preview.
    const previousBaseline = changedEpoch ? null : retained?.initialBaseline
    const awaitingBaseline = !result.editable && (previousBaseline || result.run.state === 'preview-unsaved')
    const initialBaseline = !awaitingBaseline ? null
      : previousBaseline === 'stale' || result.code === API_ERRORS.ORGANIZE_STALE ? 'stale' : 'unchecked'
    Object.assign(draft, {
      target: result.run, original, revision: result.draftRevision, applyRevision: result.applyRevision,
      edits: result.edits, editable: result.editable, code: result.code ?? null, initialBaseline, initialSaveAck: null,
    })
    if (keepLocal && (changedEpoch || !fromLocalWrite && !localMatches && authorityChanged)) {
      if (!draft.error || draft.error.kind !== 'conflict') markDraftConflict(draft, result.draftRevision, true)
    }
    if (draft.error?.kind === 'conflict') {
      if (result.draftRevision >= draft.error.revision) draft.error.read = true
    } else if (draft.error?.kind === 'unsaved' && result.draftRevision !== null) {
      draft.error = null
    } else if (!draftSync.retry && !needsAck && (fromLocalWrite || (localMatches && !flight && !draft.retry))) {
      draft.error = null
      draft.retry = null
    }
    // Every POST in an explicit Retry settles through its transport or timeout.
    if (flight && !draftSync.retry) {
      if (!flight.needsAck && fromLocalWrite || flight.input.action === 'retryReady' && result.run.state === 'ready') {
        confirmDraftWrite(flight, result.draftRevision, result.edits)
        flight.resolve(true)
      } else if (draft.error?.kind === 'conflict') flight.resolve(false)
    }
    pendingConfirm = null
    settleRejectedPreview(result)
    const nextState = applyingLocally() || result.run.state === 'applying' || rejectedApplySettling()
      ? 'applying' : 'ready'
    state = nextState
    if (ownsEditor() && nextState === 'ready') setLockPhase('preview')
    if (!draft.error && !cancelPrompt) draftSync.schedule()
    publish()
    return true
  }

  // --- undo, entry & state predicates ---------------------------------------
  const undoState = () => {
    if (!undo || typeof undo.available !== 'function') return { available: false, reason: 'empty' }
    const profileId = profileIdOf()
    const hasUndoPendingBarrier = Boolean(
      preparingApply || currentApply() || observedUnknownApply ||
      (isSuccess(observed) && !hasReceiptFor(observed)) ||
      guards.hasCommitMarker(profileId) ||
      (observed?.state === 'applying' && observed.applyOutcome !== 'rejected' && !hasMatchingReceipt()),
    )
    if (draftSync.retry || draftSync.current?.flight?.replay || hasUndoPendingBarrier) {
      return { available: false, reason: 'pending' }
    }
    const current = storeSnapshot()
    if (applyFailure?.profileId === profileId && current.revision < applyFailure.docRevision) {
      return { available: false, reason: 'revision' }
    }
    const result = undo.available({
      profileId,
      optimistic: current.optimistic === true,
      revision: current.revision,
      docState: current.docState,
    })
    return { available: result?.available === true, reason: result?.reason ?? null }
  }

  /** Entry disabled matrix (plan §3.3). */
  const entryState = () => {
    if (!status.loaded) return { disabled: true, key: 'organize.entry.checking', params: null }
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
      return { disabled: true, key: 'organize.entry.busy', params: null }
    }
    return { disabled: false, key: null, params: null }
  }

  const currentPreviewWarnings = () =>
    collectPreviewWarnings({ items, planWarnings: plan?.warnings, baselineStale: previewBaselineStale() })

  const hasEditorAccess = () => state === 'ready' && hasDraftAuthority() && !guarded(observed) &&
    !stopPending && !cancelPrompt && !draftSync.deferring && !statusError && connection === 'connected' &&
    !lockAttempt && lockSnapshot()?.other !== true
  const canClaim = () => !draftSync.retry && hasEditorAccess() && !draftSync.current.flight?.replay
  const canEdit = () => canClaim() && draftSync.current.error?.kind !== 'conflict' && ownsEditor() &&
    !(draftSync.current.error?.kind === 'error' && undoState().reason === 'pending')
  const canPrepare = () => opened && !disposed && !viewOnly && !draftSync.retry && pendingAdmission === null &&
    !guards.hasAnyAdmissionMarker() && !hasCommitBarrier(profileIdOf()) && lockSnapshot()?.other !== true
  const editable = () => !checkingRun && !statusError && !stopPending && !cancelPrompt &&
    admission === null && RESTARTABLE.has(state) && canPrepare() && !(observed && isLive(observed))
  const editableForSetup = () => editable() || (
    state === 'confirming' && admission !== null && canPrepare() &&
    !checkingRun && !statusError && !stopPending && !cancelPrompt && !(observed && isLive(observed))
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

  const canDiscardGuardedPreview = () => {
    if (observed.state === 'apply-unknown') return true
    const pending = currentApply()?.input
    const input = sameRun(pending, observed) ? pending : guards.readCommit()?.input
    // A new epoch fences the old request. Ready still provides no outcome for it.
    return observed.state === 'ready' && sameRun(input, observed) &&
      typeof input.hostEpoch === 'string' && input.hostEpoch !== observed.hostEpoch &&
      input.planId === plan?.planId && input.baseRevision === plan?.snapshot?.docRevision
  }

  const unknownCloseProof = () => {
    const draft = draftSync.current
    if (!opened || disposed || viewStamp !== profileStamp() || checkingRun ||
        state === 'applying' || state === 'done' || applyingLocally() ||
        draftSync.deferring || draftSync.retry || stopPending) return null
    const exactResult = plan?.planId && sameApplyPreview(draft?.target, observed) && allowsPlan(observed, plan.planId) &&
      draft.revision === observed.draftRevision && draft.applyRevision === observed.applyRevision
    if (observed?.state === 'apply-unknown' && observed.applyOutcome === 'unknown') {
      // Status can prove Unknown before Result supplies the preview, or when Result is denied.
      const planId = observed.planId ?? (exactResult ? plan.planId : null)
      return planId ? { planId, attempt: null } : null
    }
    if (state !== 'ready' || !exactResult || observed.state !== 'ready') return null
    const attempt = currentApply()
    const input = attempt?.input
    // The exact Result is bound to the current epoch. The Apply intent can
    // still protect that same durable preview after a host restart.
    return sameRun(input, observed) && observed.attemptId !== input.attemptId &&
      !attempt.posting && (attempt.uncertain || attempt.hostUnknown) &&
      input.planId === plan.planId && input.baseRevision === plan.snapshot?.docRevision &&
      input.draftRevision === observed.draftRevision && input.applyRevision === observed.applyRevision
      ? { planId: plan.planId, attempt } : null
  }

  const eligibleDetach = (request) => {
    if (!stillCurrent(request.token, request.stamp) || !sameApplyPreview(request.target, observed)) return false
    const proof = unknownCloseProof()
    return proof !== null && request.planId === proof.planId && request.attempt === proof.attempt
  }

  const releaseVisible = () => connectivity?.visible() ?? globalThis.document?.visibilityState !== 'hidden'

  const stopAction = () => {
    const draft = draftSync.current
    if (stopPending || checkingRun || statusError || connection !== 'connected' ||
        draftSync.deferring || draftSync.retry || draft?.flight || draft?.initialSaveAck ||
        state === 'applying' || state === 'done' || !observed || observed.settling ||
        (guarded(observed) && !canDiscardGuardedPreview())) return null
    if (isOrganizePreviewState(observed.state) && observed.state !== 'applying') {
      return draft && sameTarget(draft.target, observed) && allowsPlan(observed, plan?.planId) &&
        draft.target.state === observed.state &&
        draft.revision === observed.draftRevision &&
        draft.applyRevision === observed.applyRevision &&
        !blocksDraftAuthority(observed, observed.applyRevision) ? 'release' : null
    }
    return observer.canCancel() ? 'cancel' : null
  }

  const canRetryRelease = () => {
    const request = stopPending
    return Boolean(request?.action === 'release' && !request.posting && request.floor !== null &&
      stillCurrent(request.token, request.stamp) && releaseVisible() && connection === 'connected' &&
      !checkingRun && !statusError && !observed?.settling && !observed?.error &&
      releaseProof?.serial > request.floor && !releaseProof.run?.settling && !releaseProof.run?.error &&
      matchesReleasePreview(request, releaseProof.run) && matchesReleasePreview(request, observed))
  }

  const releaseTokenForSnapshot = () => {
    if (!canRetryRelease()) {
      releaseRetry = null
      return null
    }
    // Cached publications reuse the grant. A new named read authorizes a new click.
    if (!releaseRetry || releaseRetry.request !== stopPending || releaseRetry.proof !== releaseProof) {
      releaseRetry = { token: Object.freeze({}), request: stopPending, proof: releaseProof }
    }
    return releaseRetry.token
  }

  const eligibleStop = (request) =>
    stillCurrent(request.token, request.stamp) &&
      sameTarget(request.target, observed) && stopAction() === request.action &&
      (request.action !== 'cancel' || request.cancel.isCurrent() && request.cancel.matches(observed)) &&
      (request.action !== 'release' || request.planId === plan?.planId && samePreviewVersion(request.target, observed)) &&
      (request.intent !== 'regenerate' || canPrepare())

  const stopFailed = (action, code) => {
    stopError = { code, key: action === 'release' ? 'organize.run.releaseFailed' : 'organize.run.stopFailed' }
  }

  const finishStop = (request) => {
    request.succeeded = true
    return request.intent === 'regenerate' ? returnToSetup() : closeNow()
  }

  const unknownResultError = () => {
    // Keep the snapshot error used by the existing read-only close flow.
    const issue = applyResultIssue?.error
    return observed?.state === 'apply-unknown' && issue?.key === 'organize.run.statusUnavailable'
      ? { ...issue, stage: 'preview' } : null
  }

  const canRetryApply = () => {
    const attempt = currentApply()
    return Boolean(attempt?.uncertain && !attempt.posting && !attempt.accepted && !attempt.hostUnknown &&
      sameTarget(attempt.input, observed) && allowsPlan(observed, attempt.input.planId) &&
      (plan === null || plan.planId === attempt.input.planId) &&
      observed.state === 'ready' && observed.applyRevision === attempt.input.applyRevision &&
      !statusError && connection === 'connected' && !stopPending && !cancelPrompt &&
      !lockAttempt && lockSnapshot()?.other !== true)
  }

  const canKeepDraftOnLater = () => state === 'ready' && observed?.state !== 'apply-unknown' && !guarded(observed)
  const canDeferPreview = () => opened && !disposed && !cancelPrompt && !draftSync.deferring && !draftSync.retry &&
    !stopPending && canKeepDraftOnLater()
  const canCloseAndKeepRun = () => !cancelPrompt && unknownCloseProof() !== null

  const canDismiss = () => !draftSync.retry && Boolean(cancelPrompt || stopAction() ||
    (draftSync.current?.initialSaveAck && canDeferPreview()) ||
    (!stopPending && !draftSync.deferring && (!checkingRun || releaseMayClose) && !guarded(observed) &&
      pendingAdmission?.input.profileId !== profileIdOf() && !guards.hasAdmissionBarrier(profileIdOf()) &&
      !hasCommitBarrier(profileIdOf()) &&
      (releaseMayClose && state === 'checking' ||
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
    (stopAction() === 'release' && canPrepare() || canStart())

  const canApplyState = () => {
    const draft = draftSync.current
    if (!canEdit() || plan === null || typeof plan.planId !== 'string' || plan.planId === '') return false
    if (draft.error || draft.flight?.needsAck || undoState().reason === 'pending') return false
    if (currentPreviewWarnings().some((warning) => warning.key === 'organize.warning.revision')) return false
    return items.some(isAppliedItem)
  }

  const getAllCandidates = () => {
    if (cachedBaseCandidates !== candidates) {
      cachedBaseCandidates = candidates
      cachedAllCandidates = [...candidates.values()]
      cachedBaseTree = null
      cachedFilteredTree = null
    }
    return cachedAllCandidates
  }

  const getBaseCandidateTree = () => {
    const all = getAllCandidates()
    if (cachedBaseTree === null || cachedBaseGroups !== candidateGroups) {
      cachedBaseGroups = candidateGroups
      cachedBaseTree = buildCandidateTree(all, candidateGroups)
      cachedFilteredTree = null
    }
    return cachedBaseTree
  }

  const getFilteredCandidateState = () => {
    const base = getBaseCandidateTree()
    if (cachedFilteredTree === null || cachedFilteredBase !== base || cachedFilteredQuery !== candidateQuery) {
      cachedFilteredBase = base
      cachedFilteredQuery = candidateQuery
      cachedFilteredTree = filterCandidateTree(base, candidateQuery)
      if (cachedFilteredTree.visibleIds.length === 0) {
        cachedFilteredVisibleItems = []
      } else {
        const visibleSet = new Set(cachedFilteredTree.visibleIds)
        cachedFilteredVisibleItems = getAllCandidates().filter((row) => visibleSet.has(row.id))
      }
    }
    return { tree: cachedFilteredTree, visibleItems: cachedFilteredVisibleItems }
  }

  const filteredCandidateTree = () => getFilteredCandidateState().tree
  const filteredCandidates = () => getFilteredCandidateState().visibleItems

  const buildSnapshot = () => {
    const settlingRejection = rejectedApplySettling()
    const rejection = applyRejection?.failure ?? (settlingRejection ? applyErrorDetail('organize.failed.body') : null)
    const displayError = settlingRejection ? rejection : error ?? rejection
    const current = storeSnapshot()
    const preview = buildPreviewModel({
      items,
      groups,
      doc: current.doc,
      plan,
      baselineStale: previewBaselineStale(),
      logicUsed: formatLogicUsed({ planLogic: plan?.snapshot?.logic ?? null, logic, translate: t }),
    })
    const allCandidates = getAllCandidates()
    const filteredState = usesCandidatePicker ? getFilteredCandidateState() : null
    const filteredTree = filteredState?.tree ?? null
    const visibleItems = filteredState?.visibleItems ?? []
    const validSelectedIds = [...selectedIds].filter((id) => candidates.has(id))
    const ungroupedCount = allCandidates.filter((row) => (row.groupId ?? null) === null).length
    const ungroupedSelectedCount = validSelectedIds.filter((id) => (candidates.get(id)?.groupId ?? null) === null).length
    const groupedSelectedCount = validSelectedIds.length - ungroupedSelectedCount
    const retryReleaseToken = releaseTokenForSnapshot()
    const action = stopAction()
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
      applyResultError: applyResultIssue?.error ?? null,
      applyRejected: rejection !== null,
      run: observed,
      hasMatchingReceipt: hasMatchingReceipt(),
      capability: { ...status },
      viewOnly,
      editable: editable(),
      canEdit: canEdit(),
      applyUnknown: state !== 'applying' && state !== 'done' &&
        Boolean(observed?.state === 'apply-unknown' || guarded(observed)),
      canClaimEditor: canClaim(),
      canConfirm: canConfirm(),
      editorBlocked: lockSnapshot()?.other === true,
      canRetryApply: canRetryApply(),
      canRetryRelease: retryReleaseToken !== null,
      retryReleaseToken,
      canCheckDocument: state === 'ready' && typeof refreshDocument === 'function' &&
        Boolean(observed?.state === 'apply-unknown' || guarded(observed)),
      draftStatus: draftStatus(),
      canStart: canStart(),
      canAdjust: canAdjust(),
      localSetup,
      canRegenerate: canRegenerate(),
      canReconfigure: state === 'ready' && action === 'release' && canPrepare(),
      canDismiss: canDismiss(),
      canDeferPreview: canDeferPreview(),
      canCloseAndKeepRun: canCloseAndKeepRun(),
      stopPending: stopPending?.action ?? null,
      stopError,
      previewDirty: draftDirty(),
      undoOutcome,
      stopAction: action,
      runConcurrency,
      model: usesModelPicker ? (runModelSelection ?? modelSelection) : status.model,
      modelSelection: modelSelection === null ? null : { ...modelSelection },
      modelPicker: usesModelPicker ? { state: modelLoad, groups: modelCatalog?.groups ?? [] } : null,
      candidatePicker: usesCandidatePicker ? {
        state: candidateLoad, items: allCandidates, groups: candidateGroups.map((group) => ({ ...group })),
        query: candidateQuery, visibleItems, filteredCandidateTree: filteredTree,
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
      error: displayError ? { ...displayError } : unknownResultError(),
      undo: undoState(),
      cancelPrompt: cancelPrompt?.action ?? false,
      cancelPromptToken: cancelPrompt?.promptToken ?? null,
      canApply: canApplyState(),
      selectedCount: items.filter(isAppliedItem).length,
      revision: current.revision,
      profileId: current.profileId ?? null,
    }
  }

  const publish = () => {
    if (cancelPrompt?.action === 'detach' && !eligibleDetach(cancelPrompt) ||
        cancelPrompt?.action === 'later' && !canKeepDraftOnLater()) cancelPrompt = false
    snapshot = buildSnapshot()
    for (const listener of [...listeners]) {
      try {
        listener(snapshot)
      } catch (subscriberError) {
        /* a broken subscriber must not break the run */
        if (subscriberErrorWarnings < MAX_SUBSCRIBER_ERROR_WARNINGS) {
          subscriberErrorWarnings += 1
          try {
            globalThis.console?.warn?.('[dsh-session-grove] organize subscriber error', subscriberError)
          } catch {
            /* console unavailable */
          }
        }
      }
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
    draftSync.schedule()
    publish()
  }

  const detach = () => {
    observer.watch(null)
    observed = null
    shownResult = null
    applyRejection = null
    applyResultIssue = null
    stopPending = null
    releaseProof = null
    releaseRetry = null
    releaseMayClose = false
    checkingRun = false
    statusError = null
    connection = 'connected'
    admission = null
    draftDocumentRevision = null
    draftDocumentEpoch = null
    clearDraftState()
  }

  const closeNow = () => {
    runToken += 1
    modelToken += 1
    resetCandidates()
    detach()
    stopError = null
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

  // --- apply & settlement lifecycle -----------------------------------------
  const consumeReceipt = (receipt) => {
    const attempt = currentApply()
    const own = attempt && matchesAttempt(attempt.input, receipt)
    if (sameRun(observedUnknownApply, receipt)) observedUnknownApply = null
    if (hasReceiptFor(receipt)) {
      if (state !== 'done') {
        applied = committedRun.applied
        skipped = committedRun.skipped
        undoOutcome = committedRun.undoOutcome
        state = 'done'
        publish()
      }
      return committedRun.refreshed
    }
    const stamp = profileStamp()
    retireApply(receipt)
    undo?.clear?.()
    const current = storeSnapshot()
    if (own && attempt.stamp === stamp && attempt.before && attempt.digest === receipt.baselineDigest &&
        current.revision <= receipt.afterRevision) {
      undo?.capture?.({
        profileId: receipt.profileId, beforeDoc: attempt.before, beforeRevision: receipt.baseRevision,
        afterRevision: receipt.afterRevision, runId: receipt.runId,
      })
    }
    applyFailure = null
    applyRejection = null
    applyResultIssue = null
    applied = receipt.applied
    skipped = receipt.skipped
    undoOutcome = null
    state = 'done'
    clearPreviewData()
    clearDraftState()
    overLimit = false
    pendingConfirm = null
    cancelPrompt = false
    error = null
    const completed = { ...receipt, stamp, applied: receipt.applied, skipped: receipt.skipped, undoOutcome: null, refreshed: null }
    committedRun = completed
    releaseLock()
    completed.refreshed = refreshGroups()
    if (own) attempt.completed = completed.refreshed
    publish()
    return completed.refreshed
  }

  const inApplyView = (attempt) => Boolean(
    attempt && stillCurrent(attempt.token, viewStamp) &&
    attempt.input.profileId === profileIdOf() && sameTarget(attempt.input, observed) &&
    allowsPlan(observed, attempt.input.planId) && (plan === null || plan.planId === attempt.input.planId),
  )

  const updateApplyRejection = (previous, pending) => {
    const run = observed
    const draft = draftSync.current
    const retained = applyRejection
    const fromRequest = inApplyView(pending) && rejectedAfter(pending.input, run)
    if (sameRejectedAttempt(retained, run)) {
      retained.planId ??= run.planId
      if (retained.draftRevision !== run.draftRevision) {
        if (retained.settled) {
          applyRejection = null
          return
        }
        // Keep waiting for Result, but withdraw details from the old draft.
        retained.failure = run.state === 'applying' ? applyErrorDetail('organize.failed.body') : null
        retained.attempt = null
        retained.draftRevision = run.draftRevision
      }
      if (retained.awaitingStatus) retained.attempt = null
      retained.awaitingStatus = false
      return
    }
    if (retained?.awaitingStatus && inApplyView(retained.attempt) && applyPredecessor(retained.attempt, run)) return
    applyRejection = null
    if (!rejectedPreview(run) || run.state !== 'applying' && !fromRequest &&
        !(previous && ['applying', 'apply-unknown'].includes(previous.state) && rejectedAfter(previous, run))) return
    const planId = run.planId ?? (fromRequest ? pending.input.planId : sameTarget(draft?.target, run) ? plan?.planId : undefined)
    applyRejection = {
      ...run, planId, attempt: fromRequest ? pending : null, awaitingStatus: false,
      settled: false,
      failure: applyErrorDetail('organize.failed.body'),
    }
    error = null
  }

  const updateApplyResultIssue = (update) => {
    const run = observed
    const draft = draftSync.current
    const pending = currentApply()?.input
    const guardedReady = run?.state === 'ready' && guarded(run)
    const local = guardedReady && sameRun(pending, run) && allowsPlan(run, pending.planId) &&
      pending.applyRevision === run.applyRevision ? pending : null
    const rejection = applyRejection
    const applies = Boolean(run && (guardedReady || rejection || run.state === 'applying' ||
      run.state === 'apply-unknown' || isSuccess(run)))
    if (!applies || update.result) {
      applyResultIssue = null
      return applies
    }
    const planId = run.planId ?? rejection?.planId ?? local?.planId ??
      (sameTarget(draft?.target, run) ? plan?.planId : undefined)
    const attemptId = rejection?.attemptId ?? local?.attemptId ?? run.attemptId
    const applyRevision = rejection ? rejection.applyRevision - 1 : local?.applyRevision ?? run.applyRevision
    if (applyResultIssue && (!sameTarget(applyResultIssue.run, run) || applyResultIssue.attemptId !== attemptId ||
        applyResultIssue.run.draftRevision !== run.draftRevision ||
        applyResultIssue.applyRevision !== applyRevision ||
        applyResultIssue.planId !== undefined && planId !== undefined && applyResultIssue.planId !== planId)) {
      applyResultIssue = null
    }
    if (update.resultError) {
      applyResultIssue = { run, planId, attemptId, applyRevision, error: readErrorDetail(update.resultError) }
      if (error?.stage === 'preview' && error.key === 'organize.run.statusUnavailable') error = null
    }
    return true
  }

  const acceptApplyRejection = (attempt, reply, predecessor) => {
    const { input } = attempt
    const draft = draftSync.current
    const draftRevision = reply.draftRevision ?? input.draftRevision
    if (predecessor) {
      // The ACK proves no write. Only matching Status and Result authorize the preview.
      applyRejection = {
        ...input, applyRevision: reply.applyRevision, draftRevision, attempt, awaitingStatus: true, settled: false,
      }
      state = 'applying'
      error = null
    } else {
      if (applyRejection?.attempt !== attempt || !sameRejectedAttempt(applyRejection, observed) ||
          applyRejection.draftRevision !== draftRevision || draft?.revision > draftRevision) return false
      applyRejection.attempt = null
    }

    applyFailure = { ...input, nextRevision: reply.applyRevision, docRevision: reply.docRevision }
    const stale = reply.code === API_ERRORS.ORGANIZE_STALE
    if (predecessor && stale && draft) {
      draft.editable = false
      draft.code = API_ERRORS.ORGANIZE_STALE
    }
    const failure = applyErrorDetail(stale ? 'organize.apply.stale' : 'organize.failed.body',
      reply.reason ? { reason: reply.reason } : null)
    applyRejection.failure = failure
    reportOrganizeError(failure)
    publish()
    if (stale) void refreshGroups()
    if (predecessor) observer.refresh({ result: true })
    return false
  }

  const sendApply = async (attempt) => {
    const reply = await awaitWrite(draftTimers, () => api.organizeApply(attempt.input))
    attempt.posting = false
    if (attempt.completed) {
      await attempt.completed
      return true
    }
    if (disposed) return false
    const { input } = attempt
    const pending = pendingApplies.get(input.profileId) === attempt
    const rejected = reply?.ok === false && reply.applyOutcome === 'rejected' &&
      reply.attemptId === input.attemptId && reply.applyRevision === input.applyRevision + 1
    if (rejected) {
      const inView = inApplyView(attempt)
      const predecessor = pending && inView && canAcceptDirectRejection({ attempt, reply, observed, draft: draftSync.current })
      if (pending) retireApply(input, true)
      return inView ? acceptApplyRejection(attempt, reply, predecessor) : false
    }
    if (!pending) return false
    const inView = opened && profileStamp() === viewStamp && input.profileId === profileIdOf() &&
      sameTarget(input, observed) && allowsPlan(observed, input.planId) && (plan === null || plan.planId === input.planId)
    if (reply?.status === 200 && isOrganizeReceiptResult(reply, input) && matchesAttempt(input, reply.receipt)) {
      if (canAcceptDirectReceipt({ attempt, observed, inView: inApplyView(attempt) })) {
        await consumeReceipt(reply.receipt)
        observer.refresh()
      }
      return true
    }

    const accepted = reply?.ok === true && reply.status === 202 && isOrganizeRunSnapshot(reply.run) &&
      sameTarget(input, reply.run) && allowsPlan(reply.run, input.planId) && reply.run.attemptId === input.attemptId &&
      reply.run.draftRevision === input.draftRevision && reply.run.applyRevision === input.applyRevision &&
      reply.run.state === 'applying' && reply.run.applyOutcome === 'applying'
    attempt.accepted ||= accepted
    attempt.hostUnknown ||= reply?.applyOutcome === 'unknown' && reply.attemptId === input.attemptId &&
      reply.applyRevision === input.applyRevision
    attempt.uncertain = !attempt.accepted
    if (!inView) return false
    if (!applyingLocally() && observed?.state !== 'applying') {
      applyError('organize.apply.unknown')
      if (ownsEditor()) setLockPhase('preview')
    }
    observer.refresh()
    return false
  }

  const retryApply = async () => {
    if (!canRetryApply()) return false
    const attempt = currentApply()
    if (!ownsEditor() && !await acquireLock(runToken, profileStamp(), profileIdOf())) return false
    if (attempt !== currentApply() || !canRetryApply() || !ownsEditor()) return false
    attempt.readyAttemptId = observed.attemptId
    setLockPhase('applying')
    attempt.token = runToken
    attempt.posting = true
    state = 'applying'
    publish()
    return sendApply(attempt)
  }

  const apply = async () => {
    if (!canApplyState() || typeof flush !== 'function' || typeof api?.organizeApply !== 'function') return false
    const token = ++runToken
    const stamp = profileStamp()
    const targetDraft = draftSync.current
    const identity = draftIdentity()
    const baseRevision = plan.snapshot.docRevision
    const { applyRevision, flight } = targetDraft
    const shown = copyDraftEdits({ items, groups })
    const edits = localDraftEdits()
    const canonical = canonicalGroupDoc(storeSnapshot().doc)
    let draftRevision = targetDraft.revision
    let savedEdits = copyDraftEdits(targetDraft.edits)
    const current = () => stillCurrent(token, stamp)
    const samePreview = () =>
      current() && draftSync.current === targetDraft && sameTarget(identity, observed) &&
        observed.state === 'ready' && (observed.planId === undefined || observed.planId === identity.planId) &&
        plan?.planId === identity.planId && plan.snapshot.docRevision === baseRevision
    const matchesDraft = () => {
      const draft = draftSync.current
      return samePreview() && hasDraftAuthority() && !draft.error &&
        !statusError && connection === 'connected' && ownsEditor() && !guarded(observed) &&
        draft.applyRevision === applyRevision && draft.revision === draftRevision &&
        sameDraftEdits(draft.edits, savedEdits) && sameDraftEdits({ items, groups }, shown)
    }
    const acceptSave = (save) => {
      if (!save.confirmed || save.input.draftRevision !== draftRevision) return false
      draftRevision += 1
      savedEdits = save.input.edits
      return true
    }
    const saveFailed = () => samePreview() && draftSync.current.error ? applyError('organize.failed.body') : false
    const baselineReady = (snap) => snap.docState === 'ready' && !snap.optimistic &&
      snap.revision === baseRevision && snap.doc?.revision === baseRevision &&
      canonicalGroupDoc(snap.doc) === canonical
    preparingApply = true
    applyRejection = null
    applyResultIssue = null
    state = 'applying'
    error = null
    draftSync.clearTimer()
    setLockPhase('applying')
    publish()
    try {
      await flush()
      if (!samePreview()) return false
      if (!baselineReady(storeSnapshot())) return applyError('organize.apply.stale')
      if (flight) {
        if (!await flight.promise) return saveFailed()
        if (!samePreview()) return false
        if (!baselineReady(storeSnapshot())) return applyError('organize.apply.stale')
        acceptSave(flight)
      }
      if (!matchesDraft()) return saveFailed()
      if (!sameDraftEdits(edits, savedEdits)) {
        const save = draftSync.send(targetDraft, { ...identity, draftRevision, edits })
        if (!await save.promise) return saveFailed()
        if (!samePreview()) return false
        if (!baselineReady(storeSnapshot())) return applyError('organize.apply.stale')
        if (!acceptSave(save) || !matchesDraft()) return saveFailed()
      }
      const digest = await baselineDigest(canonical)
      if (!samePreview()) return false
      if (!baselineReady(storeSnapshot())) return applyError('organize.apply.stale')
      if (!matchesDraft()) return saveFailed()
      const input = Object.freeze({ ...identity, draftRevision, baseRevision, attemptId: uuid('orgApply'), applyRevision })
      // Subscribers run synchronously. Recheck before creating a sent-attempt guard.
      publish()
      if (!samePreview()) return false
      const latest = storeSnapshot()
      if (!baselineReady(latest)) return applyError('organize.apply.stale')
      if (!matchesDraft()) return saveFailed()
      const attempt = {
        input, before: latest.doc, digest, stamp, token, readyAttemptId: observed.attemptId, posting: true, uncertain: false,
      }
      pendingApplies.set(input.profileId, attempt)
      guards.markCommit(input)
      return sendApply(attempt)
    } catch {
      return samePreview() && applyError('organize.failed.body')
    } finally {
      if (current()) {
        preparingApply = false
        if (state === 'applying' && !applyingLocally() && !rejectedApplySettling() &&
            isOrganizePreviewState(observed?.state) && observed.state !== 'applying') {
          state = plan ? 'ready' : 'running'
        }
        if (state === 'ready') {
          if (ownsEditor()) setLockPhase('preview')
          draftSync.schedule()
        }
        publish()
      }
    }
  }

  // --- stop / release lifecycle ---------------------------------------------
  const resolveReleaseObservation = (run, proof) => {
    const request = stopPending
    if (!stillCurrent(request.token, request.stamp)) return false
    const namedRun = proof?.run
    const namedTerminal = sameRun(request.target, namedRun) && !isLive(namedRun)
    const missing = proof?.missing
    const closedMissing = missing?.admissionState === 'closed' && sameRun(request.target, missing)
    const directAck = request.ackRun !== undefined && request.ackRun === run
    const terminal = directAck ? run : namedTerminal ? namedRun : null
    if (terminal || closedMissing) {
      stopPending = null
      stopError = null
      if (terminal?.state === 'closed' && terminal.error === null &&
          sameTarget(request.target, terminal) && terminal.planId === request.planId &&
          matchesReleaseTerminal(request.target, terminal)) {
        retireApply(terminal)
        return finishStop(request)
      }
      if (sameTarget(request.target, terminal) && terminal.state !== 'closed' &&
          (terminal.planId === request.planId || request.target.planId === undefined && terminal.planId === undefined)) {
        stopFailed(request.action, terminal.error?.code ?? terminal.state)
      }
      releaseMayClose = closedMissing || !isSuccess(terminal)
      if (releaseMayClose) localSetup = false
    } else if (run && (!sameTarget(request.target, run) || !allowsPlan(run, request.planId) ||
        isOrganizePreviewState(run.state) && !samePreviewVersion(request.target, run))) {
      stopPending = null
      stopFailed(request.action, 'organize-run-changed')
    }
    return false
  }

  const resolveStopObservation = (run, proof) => {
    const request = stopPending
    if (!request) return false
    if (request.action === 'release') return resolveReleaseObservation(run, proof)
    if (!stillCurrent(request.token, request.stamp) || !request.cancel.isCurrent()) {
      stopPending = null
      stopError = null
      return false
    }
    const authoritative = run && request.ackRun === run ? run : proof?.run
    if (!authoritative) return false
    // A ready run has permanently left the cancellable states. Discarding
    // its preview requires a new release confirmation.
    if (!request.cancel.matches(authoritative) || isOrganizePreviewState(authoritative.state)) {
      stopPending = null
      stopFailed(request.action, 'organize-run-changed')
      return false
    }
    if (isLive(authoritative)) return false
    stopPending = null
    if (authoritative.state === 'cancelled' && authoritative.error === null) return finishStop(request)
    stopFailed(request.action, authoritative.error?.code ?? authoritative.state)
    return false
  }

  const refreshReleaseProof = (request) => {
    releaseProof = null
    // A read already in flight may predate this write's failure.
    request.floor = observer.refresh()
  }

  const sendRelease = async (request, replay) => {
    request.posting = true
    request.floor = null
    releaseProof = null
    stopError = null
    publish()
    if (stopPending !== request || !stillCurrent(request.token, request.stamp)) return false
    const reply = await awaitWrite(draftTimers, () => api.organizeStop(request.input))
    if (stopPending !== request || !stillCurrent(request.token, request.stamp)) return request.succeeded === true
    request.posting = false
    const run = reply?.run
    if (reply?.ok === true && reply.status === 200 && isOrganizeRunSnapshot(run) &&
        sameTarget(request.target, run) && allowsPlan(run, request.planId) && run.state === 'closed' &&
        run.error === null && matchesReleaseTerminal(request.target, run)) {
      // A legacy ACK belongs to this exact request. The observer publishes it
      // as an acknowledgement without issuing named Status proof.
      request.ackRun = run.planId === undefined ? { ...run, planId: request.planId } : run
      const accepted = observer.acceptStop({ ...reply, run: request.ackRun })
      delete request.ackRun
      if (accepted) return request.succeeded === true
    }
    stopFailed(request.action, reply?.code ?? 'organize-run-changed')
    if (!replay && reply?.stopRejected === true) {
      stopPending = null
      observer.refresh()
    } else refreshReleaseProof(request)
    publish()
    return false
  }

  const retryRelease = (token) => {
    if (!releaseRetry || token !== releaseRetry.token || releaseRetry.request !== stopPending ||
        releaseRetry.proof !== releaseProof || !canRetryRelease()) return false
    return sendRelease(releaseRetry.request, true)
  }

  const executeStop = async (request) => {
    const { action, target: { profileId, runId, hostEpoch, state: expectedState, draftRevision, applyRevision } } = request
    if (action === 'cancel') request.cancel = observer.captureCancel()
    const input = {
      profileId, runId, hostEpoch, action,
      ...(action === 'release' ? { planId: request.planId, draftRevision, applyRevision, expectedState } : {}),
    }
    stopPending = request
    stopError = null
    if (action === 'release') {
      request.input = Object.freeze(input)
      return sendRelease(request, false)
    }
    publish()
    if (stopPending !== request || !stillCurrent(request.token, request.stamp)) return false
    if (!request.cancel.isCurrent() || !request.cancel.matches(observed) || !observer.canCancel()) {
      stopPending = null
      stopFailed(request.action, 'organize-run-changed')
      publish()
      return false
    }
    let reply
    try { reply = await api.organizeStop(input) } catch { reply = { ok: false, code: API_ERRORS.NETWORK } }
    if (stopPending !== request || !stillCurrent(request.token, request.stamp) || !request.cancel.isCurrent()) {
      return request.succeeded === true
    }
    request.ackRun = reply?.run
    const accepted = request.cancel.accept(reply)
    delete request.ackRun
    if (accepted) {
      observer.refresh()
      return request.succeeded === true || stopPending === request
    }
    stopFailed(request.action, reply?.code ?? 'organize-run-changed')
    // Polling can still prove the outcome after an unusable acknowledgement.
    if (reply?.stopRejected === true) stopPending = null
    observer.refresh()
    publish()
    return false
  }

  const onReleaseVisibility = () => {
    if (!releaseVisible() && stopPending?.action === 'release' && stopPending.floor !== null) {
      refreshReleaseProof(stopPending)
      publish()
    }
  }

  // --- observation ----------------------------------------------------------
  const updateObservation = (update) => {
    if (!opened || disposed || viewStamp !== profileStamp() || update.profileId !== profileIdOf()) return
    const previous = observed
    observed = update.run
    clearInitialSaveAckIfStale(observed)
    observeHostEpoch(observed)
    const proof = update.namedStatusProof
    const visible = releaseVisible()
    releaseProof = visible ? proof : null
    if (!visible && stopPending?.floor != null && proof?.serial > stopPending.floor) {
      stopPending.floor = proof.serial
    }
    if (observed && (isLive(observed) || isSuccess(observed))) releaseMayClose = false
    checkingRun = update.checking
    statusError = update.statusError && {
      code: update.statusError.code,
      key: update.statusError.code === API_ERRORS.ORGANIZE_RUN_BUSY ? 'organize.run.busy'
        : readErrorDetail(update.statusError).key,
    }
    connection = update.connection
    const missing = update.missing && { profileId: update.profileId, runId: update.missing.runId }
    const admissionState = update.missing?.admissionState
    // A different window can originate or discard this attempt. Keep its
    // Undo fence through detachment and require authority for that same run.
    if (observed?.state === 'apply-unknown' && !hasReceiptFor(observed)) observedUnknownApply = observed
    else if (sameRun(observedUnknownApply, observed) && (
      !isLive(observed) && !isSuccess(observed) ||
      observed.applyOutcome === 'rejected' && observed.attemptId === observedUnknownApply.attemptId &&
        observed.applyRevision === observedUnknownApply.applyRevision + 1
    ) || admissionState === 'closed' && sameRun(observedUnknownApply, missing)) {
      observedUnknownApply = null
    }
    if (stopPending && resolveStopObservation(observed, proof)) return
    const previousPlan = previous?.planId ?? plan?.planId
    const lostPlan = previous?.planId !== undefined && proof?.run?.planId === undefined &&
      sameTarget(previous, proof?.run) && !isLive(proof.run) && !isSuccess(proof.run)
    const changedPlan = sameRun(previous, observed) && previousPlan != null &&
      (lostPlan || !allowsPlan(observed, previousPlan))
    const oldApply = currentApply()?.input
    if (sameRun(oldApply, observed) && !allowsPlan(observed, oldApply.planId)) retireApply(oldApply, true)
    if (changedPlan) {
      runToken += 1
      localSetup = false
      runConcurrency = null
      cancelPrompt = false
      preparingApply = false
      retireApply({ ...previous, planId: previousPlan })
      if (sameRun(observedUnknownApply, previous) && observedUnknownApply !== observed) observedUnknownApply = null
      applyFailure = null
      applyRejection = null
      applyResultIssue = null
      shownResult = null
      clearDraftState()
      clearPreviewData()
      clearResultData()
      undoOutcome = null
      error = null
      releaseLock()
    }
    const pending = currentApply()
    updateApplyRejection(changedPlan ? null : previous, pending)
    const isApplyResult = updateApplyResultIssue(update)
    if (update.result?.receipt && isSuccess(observed) && isOrganizeReceiptResult(update.result, observed) &&
        update.result.receipt.attemptId === observed.attemptId && update.result.receipt.draftRevision === observed.draftRevision) {
      void consumeReceipt(update.result.receipt)
      return
    }
    if (observed && sameRun(pending?.input, observed) && allowsPlan(observed, pending.input.planId)) {
      const { input } = pending
      if (observed.attemptId === input.attemptId && observed.applyOutcome === 'rejected' &&
          observed.applyRevision === input.applyRevision + 1) {
        retireApply(input, true)
        if (applyRejection?.attempt === pending) {
          applyFailure = { ...input, nextRevision: observed.applyRevision }
        }
      } else if (observed.state === 'apply-unknown') {
        pending.hostUnknown = true
      } else if (!isLive(observed) && !isSuccess(observed)) {
        retireApply(observed)
      } else if (sameTarget(input, observed) && observed.state === 'applying' &&
          observed.attemptId === input.attemptId && observed.applyRevision === input.applyRevision) {
        pending.accepted = true
      }
    }
    if (observed && !isLive(observed) && !isSuccess(observed)) guards.clearCommit(observed)
    if (admissionState === 'closed') retireApply(missing)
    if (['cancel', 'release'].includes(cancelPrompt?.action) && !eligibleStop(cancelPrompt)) {
      if (cancelPrompt.action === 'cancel' && sameTarget(cancelPrompt.target, observed) &&
          ['queued', 'running'].includes(observed.state)) stopFailed('cancel', 'organize-run-changed')
      cancelPrompt = false
    }
    if (state === 'done' && (!observed || sameRun(committedRun, observed) &&
        allowsPlan(observed, committedRun.planId) && !changedPlan)) {
      publish()
      return
    }
    if (update.run) {
      const run = update.run
      if (previous && !sameTarget(previous, run)) {
        shownResult = null
        cancelPrompt = false
        if (!sameRun(previous, run)) {
          clearDraftState()
          clearPreviewData()
          clearResultData()
          undoOutcome = null
          runConcurrency = null
          error = null
        }
      }
      if (sameRun(pendingAdmission?.input, run)) pendingAdmission = null
      guards.unmarkAdmission(run)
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
          presentPreview(update.result)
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
        if (applyingLocally() || run.state === 'applying' || isSuccess(run) || rejectedApplySettling()) state = 'applying'
        else state = plan ? 'ready' : update.resultError ? 'failed' : 'running'
      } else if (WORK_STATES.has(run.state)) {
        state = 'running'
      } else {
        clearPreviewData()
        clearDraftState()
        cancelPrompt = false
        state = run.state
        releaseLock()
      }
    } else if (missing) {
      if (admissionState === 'closed') {
        guards.unmarkAdmission(missing)
        if (sameRun(pendingAdmission?.input, missing)) pendingAdmission = null
        clearPreviewData()
        clearDraftState()
        releaseLock()
        state = checkingRun ? 'checking' : 'missing'
      } else if (sameRun(pendingAdmission?.input, missing)) {
        const pendingItem = pendingAdmission
        pendingItem.retryEligible = admissionState === 'unconsumed' && pendingItem.settled && pendingItem.uncertain &&
          !pendingItem.acknowledged && now() < pendingItem.expiresAt
        state = pendingItem.retryEligible && !viewOnly ? 'retry-admission' : 'checking'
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
      const posted = guards.readAdmission()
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
    guards.markAdmission(input)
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
      guards.unmarkAdmission(input)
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
    stopError = null
    releaseMayClose = false
    undoOutcome = null
    const id = uuid('orgRun')
    runModelSelection = { ...selectedModel }
    observer.watch(null)
    observed = null
    shownResult = null
    clearDraftState()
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
    observeDraftDocument()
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
      const posted = pending?.profileId === profileId ? pending : guards.readAdmission()
      const committing = currentApply()?.input ?? guards.readCommit()
      if (committing?.profileId === profileId && !currentApply()) restoreApplyMarker(committing)
      const recovering = committing?.profileId === profileId ? committing : observedUnknownApply
      const target = posted?.profileId === profileId ? posted : recovering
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
    stopError = null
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
    return state === 'ready' && (draftDirty() || draft?.flight || draft?.retry || draft?.error?.kind === 'conflict')
      ? deferPreview() : closeNow()
  }

  const requestCloseAndKeepRun = (hasUnsubmittedEdit = false) => {
    const proof = unknownCloseProof()
    if (cancelPrompt || proof === null) return false
    if (!draftDirty() && hasUnsubmittedEdit !== true) return closeNow()
    draftSync.clearTimer()
    cancelPrompt = {
      action: 'detach', target: observed, ...proof,
      promptToken: Symbol(), token: runToken, stamp: profileStamp(),
    }
    publish()
    return true
  }

  const requestStop = (intent = 'close') => {
    const action = stopAction()
    if (!opened || disposed || !action || cancelPrompt ||
        (intent === 'regenerate' && (action !== 'release' || !canPrepare()))) return false
    draftSync.clearTimer()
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
    draftSync.schedule()
    publish()
    return true
  }

  const requestDismiss = () => {
    if (!opened || disposed) return false
    if (cancelPrompt) return dismissCancel(cancelPrompt.promptToken)
    if (stopAction()) return requestStop()
    return canDismiss() ? requestClose() : false
  }

  const deferPreview = () => {
    if (!canDeferPreview()) return false
    const draft = draftSync.current
    if (!draftDirty() && !draft?.flight && !draft?.retry &&
        draft?.error?.kind !== 'conflict' && !draft?.error?.needsAck) return closeNow()
    draftSync.clearTimer()
    cancelPrompt = { action: 'later', promptToken: Symbol(), token: runToken, stamp: profileStamp() }
    publish()
    return true
  }

  const confirmCancel = async (promptToken) => {
    const request = cancelPrompt
    if (!request || promptToken !== request.promptToken || !stillCurrent(request.token, request.stamp)) return false
    if (request.action === 'detach') {
      if (eligibleDetach(request)) return closeNow()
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
      const saved = await draftSync.flush()
      if (!stillCurrent(request.token, request.stamp)) return false
      draftSync.deferring = false
      const draft = draftSync.current
      if (saved && state === 'ready' && draft && !draftDirty() && !draft.error && sameTarget(draft.target, observed)) {
        return closeNow()
      }
      publish()
      return false
    }
    if (!eligibleStop(request)) {
      if (request.action === 'cancel') stopFailed(request.action, 'organize-run-changed')
      dismissCancel(promptToken)
      return false
    }
    cancelPrompt = false
    return executeStop(request)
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
    } else if (candidateQuery.trim() !== '') {
      if (candidateLoad !== 'ready') return false
      const visible = filteredCandidates()
      if (visible.length === 0) return false
      const matchedSelected = visible.filter(({ id }) => selectedIds.has(id))
      if (matchedSelected.length === 0) return true
      invalidateConfirm()
      for (const { id } of matchedSelected) selectedIds.delete(id)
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
  const toggleGroup = (key) => canEdit() ? applyPreviewEdit(togglePreviewGroup(items, groups, key, storeSnapshot().doc)) : false
  const setTarget = (sessionId, target) => canEdit() ? applyPreviewEdit(setPreviewTarget(items, groups, storeSnapshot().doc, sessionId, target)) : false
  const renameGroup = (ref, name) => canEdit() ? applyPreviewEdit(renamePreviewGroup(groups, ref, name)) : false
  const setParent = (ref, parentId) => canEdit() ? applyPreviewEdit(setPreviewParent(groups, storeSnapshot().doc, ref, parentId)) : false
  const mergeGroup = (ref, target) => canEdit() ? applyPreviewEdit(mergePreviewGroup(items, groups, storeSnapshot().doc, ref, target)) : false
  const skipItem = (sessionId) => canEdit() ? applyPreviewEdit(skipPreviewItem(items, sessionId)) : false
  const allowChanged = (sessionId) => canEdit() ? applyPreviewEdit(allowChangedItem(items, sessionId)) : false

  // --- apply & undo ---------------------------------------------------------
  const checkDocument = () => snapshot.canCheckDocument ? refreshGroups() : false

  const undoLast = async () => {
    if (disposed || typeof undo?.undo !== 'function' || typeof commit !== 'function' ||
        (opened && (cancelPrompt || stopPending || undoOutcome === 'pending'))) return false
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
    const target = committedRun
    const fromResult = opened && state === 'done'
    const operation = undo.undo({ commit, profileId: profileIdOf(), profileStamp, snapshot: storeSnapshot() })
    if (fromResult) undoOutcome = 'pending'
    publish()
    const result = await operation
    const ok = result?.ok === true
    // Closing the observer changes its token while the committed result is retained.
    if (disposed || stamp !== profileStamp() || target !== committedRun) return ok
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

  const regenerate = () => stopAction() === 'release' ? requestStop('regenerate') : start()
  const reconfigure = () => stopAction() === 'release' && canPrepare() ? requestStop('regenerate') : false

  // --- lifecycle ------------------------------------------------------------
  const applyEpoch = () => {
    runToken += 1
    modelToken += 1
    resetCandidates()
    statusToken += 1
    status = initialStatus()
    detach()
    preparingApply = false
    applyFailure = null
    observedUnknownApply = null
    committedRun = null
    stopError = null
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
    observeDraftDocument()
    if (!opened && state === 'idle' && !observed) return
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
    if (!disposed && guards.isGuardStorageEvent(event)) publish()
  }
  globalThis.addEventListener?.('storage', onMarkerChange)
  const unsubscribeReleaseVisibility = connectivity?.subscribe(onReleaseVisibility)
  const onVisibilityChange = () => {
    if (!connectivity) onReleaseVisibility()
    if (globalThis.document?.visibilityState === 'hidden' && opened && state === 'ready' &&
        !cancelPrompt && draftDirty() && !draftSync.current.error) void draftSync.flush()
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
    retryRelease,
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
    apply,
    retryApply,
    retryDraft,
    resolveDraftConflict,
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
