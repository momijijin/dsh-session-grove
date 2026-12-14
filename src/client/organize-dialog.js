/** Smart-organize stages rendered inside the shared dialog frame. */
import { createElement, useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import { clientRuntime as rt } from '../adapters/client-runtime.js'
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
} from '../core/organize-dialog-state.js'
import { renderGlyph } from './icons.js'
import { OrganizePreview, previewFilterCounts } from './organize-preview.js'
import { StatusSpinner } from './components-primitives.js'
import {
  ConfirmingBody,
  CountsBlock,
  ErrorBlock,
  FirstUse,
  IdleDetails,
  SetupFields,
  estimateText,
  modelInPicker,
  modelLabel,
} from './organize-dialog-setup.js'

const h = createElement

const TERMINAL_KEYS = Object.freeze({
  interrupted: 'organize.run.interrupted',
  cancelled: 'organize.run.cancelled',
  closed: 'organize.run.closed',
  expired: 'organize.run.expired',
  empty: 'organize.candidates.empty',
  missing: 'organize.run.missing',
})

const SKIP_REASON_KEYS = Object.freeze({
  removed: 'organize.warning.removed',
  groupedElsewhere: 'organize.warning.groupedElsewhere',
  archived: 'organize.apply.skip.archived',
  titleChanged: 'organize.warning.titleChanged',
  contentChanged: 'organize.warning.contentChanged',
  'invalid-target': 'organize.apply.skip.invalidTarget',
  'archived-target': 'organize.apply.skip.archivedTarget',
})

const DRAFT_NOTICE_KEYS = Object.freeze({
  saving: 'organize.draft.saving',
  error: 'organize.draft.error',
  unsaved: 'organize.draft.unsaved',
  conflict: 'organize.draft.conflict',
})

const UsageBlock = ({ t, usage }) => {
  const model = usageModel(usage)
  if (!model) return null
  return h('div', {
    class: 'dsg-organize-estimate', 'data-testid': 'session-groups-organize-usage', 'data-completeness': model.completeness,
  }, t(model.key, model.params))
}

const resultReadFailed = (error) => error?.key === 'organize.run.statusUnavailable'

const isAcceptedAt = (value) => Number.isFinite(value) && value >= 0
const secondsFor = (milliseconds) => Math.max(0, Math.floor(milliseconds / 1000))

const progressTitle = (t, snapshot, phase) => t(progressTitleModel(snapshot, phase).key)

const Elapsed = ({ t, startedAt }) => {
  const [clock, setClock] = useState(() => Date.now())
  useEffect(() => {
    const timer = globalThis.setInterval(() => setClock(Date.now()), 1000)
    return () => globalThis.clearInterval(timer)
  }, [])
  const seconds = secondsFor(clock - startedAt)
  return h('span', { 'data-testid': 'session-groups-organize-elapsed', 'data-elapsed-seconds': seconds },
    t('organize.elapsed', { seconds }))
}

const progressElapsed = (t, snapshot) => {
  if (snapshot.state === 'estimating') {
    const { mode, profileId, startedAt } = snapshot
    return Number.isFinite(startedAt) ? h(Elapsed, { key: JSON.stringify(['estimate', profileId, mode, startedAt]), t, startedAt }) : null
  }
  const { run } = snapshot
  if (!isAcceptedAt(run?.acceptedAt) || !['queued', 'running', 'cancelling'].includes(run.state)) return null
  const { profileId, hostEpoch, runId, acceptedAt } = run
  return h(Elapsed, { key: JSON.stringify(['run', profileId, hostEpoch, runId, acceptedAt]), t, startedAt: acceptedAt })
}

const progressDetails = ({ t, snapshot, details }) => [
  details.processed ? h('span', { key: 'processed' }, t(details.processed.key, {
    processed: details.processed.processed, total: details.processed.total,
  })) : null,
  details.tally ? h('span', { key: 'tally' }, t('organize.run.tally', details.tally)) : null,
  details.inFlight !== null ? h('span', {
    key: 'in-flight',
    class: 'dsg-organize-inflight',
    'data-testid': 'session-groups-organize-inflight',
  }, t('organize.run.inFlight', { count: details.inFlight })) : null,
  progressElapsed(t, snapshot),
]

const runSubsteps = ({ t, snapshot, phase }) => {
  const model = runSubstepModel(snapshot, phase)
  if (!model) return null
  const nodes = []
  model.steps.forEach(({ id, key, state }, index) => {
    if (index > 0) {
      nodes.push(h('span', {
        key: `sep-${id}`,
        class: 'dsg-organize-substep-sep dsg-organize-flow-arrow',
        'aria-hidden': 'true',
      }, '→'))
    }
    nodes.push(h('span', {
      key: id,
      class: 'dsg-organize-substep',
      'data-testid': `session-groups-organize-substep-${id}`,
      'data-substep': id,
      'data-state': state,
    },
      h('span', { class: 'dsg-organize-substep-dot', 'aria-hidden': 'true' }),
      h('span', null, t(key)),
    ))
  })
  return h('div', {
    class: 'dsg-organize-substeps',
    'data-testid': 'session-groups-organize-substeps',
    'data-mode': model.mode,
    'data-phase': model.phase,
  }, ...nodes)
}

const tailHint = ({ t, snapshot, phase }) => {
  const model = tailHintModel(snapshot, phase)
  if (!model) return null
  return h('div', {
    class: 'dsg-organize-tail-hint',
    'data-testid': 'session-groups-organize-tail-hint',
    'data-remaining': model.remaining,
  }, t(model.key, model.params))
}

const runParamPills = ({ t, snapshot }) => {
  if (snapshot.state === 'estimating') return null
  const pills = []
  if (snapshot.mode === 'quick' || snapshot.mode === 'deep') {
    pills.push(h('span', { key: 'mode', class: 'dsg-organize-run-pill' },
      t(snapshot.mode === 'deep' ? 'organize.mode.deep' : 'organize.mode.quick')))
  }
  if (snapshot.model != null) {
    const entry = modelInPicker(snapshot.modelPicker, snapshot.model)
    pills.push(h('span', { key: 'model', class: 'dsg-organize-run-pill' }, entry?.name ?? modelLabel(snapshot.model)))
  }
  if (Number.isInteger(snapshot.runConcurrency) && snapshot.runConcurrency > 0) {
    pills.push(h('span', { key: 'concurrency', class: 'dsg-organize-run-pill' },
      t('organize.run.concurrency', { n: snapshot.runConcurrency })))
  }
  return pills.length > 0
    ? h('div', { class: 'dsg-organize-run-pills', 'data-testid': 'session-groups-organize-run-pills' }, ...pills)
    : null
}

const RunningBody = ({ t, snapshot, phase }) => {
  const details = progressDetailsModel(snapshot, phase)
  const { determinate, clampedProcessed, total, percent } = details
  return [
    h('div', {
      key: 'progress',
      class: snapshot.state === 'estimating' ? 'dsg-organize-progress-card dsg-organize-estimating-bar' : 'dsg-organize-progress-card',
      'data-testid': 'session-groups-organize-progress',
      'data-stage': phase,
    },
      h('div', { class: 'dsg-organize-progress-main' },
        h('div', { class: 'dsg-organize-progress-indicator' }, h(StatusSpinner)),
        h('div', { class: 'dsg-organize-progress-copy' },
          h('div', { class: 'dsg-organize-progress-title', role: 'status' }, progressTitle(t, snapshot, phase)),
          h('div', { class: 'dsg-organize-progress-meta' }, ...progressDetails({ t, snapshot, details })),
        ),
      ),
      runSubsteps({ t, snapshot, phase }),
      snapshot.state !== 'estimating'
        ? h('div', {
            class: 'dsg-organize-progress-track',
            ...(determinate
              ? {
                  role: 'progressbar',
                  'aria-valuemin': 0,
                  'aria-valuemax': total,
                  'aria-valuenow': clampedProcessed,
                  'data-testid': 'session-groups-organize-progressbar',
                  'data-determinate': 'true',
                  'data-percent': percent,
                }
              : { 'data-determinate': 'false' }),
          },
            h('div', {
              class: determinate ? 'dsg-organize-progress-bar dsg-organize-progress-bar-determinate' : 'dsg-organize-progress-bar',
              style: determinate ? { width: `${percent}%` } : undefined,
            }),
          )
        : null,
      tailHint({ t, snapshot, phase }),
      runParamPills({ t, snapshot }),
      ...(CountsBlock({ t, counts: snapshot.counts }) ?? []),
    ),
    h(ErrorBlock, { key: 'error', t, error: snapshot.error }),
  ]
}

const InlineAction = ({ t, id, label, onClick, disabled = false }) => h('button', {
  type: 'button', class: 'dsg-dialog-cancel dsg-organize-inline-action', disabled, onClick,
  'data-testid': 'session-groups-organize-' + id,
}, t(label))

const profileBusy = (snapshot) => snapshot.statusError?.code === 'organize-run-busy'

const DoneBody = ({ t, snapshot, service }) => [
  h('div', { key: 'title', class: 'dsg-organize-title' }, t(snapshot.undoOutcome === 'organize.undo.done' ? 'organize.undo.done' : 'organize.done.title')),
  h(
    'div',
    { key: 'summary', class: 'dsg-organize-body', 'data-testid': 'session-groups-organize-done' },
    snapshot.undoOutcome === 'organize.undo.done' ? null : t('organize.done.summary', { n: snapshot.applied.length }),
  ),
  snapshot.undoOutcome === 'pending' || snapshot.undo?.reason === 'pending'
    ? h('div', { key: 'undo', role: 'status' }, t('organize.undo.pending'))
    : h(ErrorBlock, { key: 'undo', t, error: snapshot.undoOutcome && snapshot.undoOutcome !== 'organize.undo.done'
      ? { key: snapshot.undoOutcome } : null }),
  snapshot.skipped.length > 0 ? h('section', {
    key: 'skipped', class: 'dsg-organize-skipped', 'aria-label': t('organize.preview.skipped'),
  },
    h('div', { class: 'dsg-organize-label' }, t('organize.preview.skipped')),
    ...snapshot.skipped.map(({ sessionId, title, reason }) => h('div', {
      key: sessionId, class: 'dsg-organize-skipped-row', 'data-session-id': sessionId,
    },
      h('bdi', null, title?.trim() ? title : sessionId),
      h('span', null, t('organize.apply.skipped', {
        reason: t(Object.hasOwn(SKIP_REASON_KEYS, reason) ? SKIP_REASON_KEYS[reason] : 'organize.apply.skip.other'),
      })),
    )),
  ) : null,
  snapshot.run?.settling ? h('div', { key: 'settling', class: 'dsg-organize-hint', role: 'status' },
    t('organize.done.settling')) : null,
  snapshot.canAdjust && !profileBusy(snapshot) && !snapshot.run?.settling ? h(InlineAction, {
    key: 'adjust', t, id: 'adjust', label: 'organize.confirm.back', onClick: () => service?.adjust?.(),
  }) : null,
]

const FailedBody = ({ t, snapshot }) => {
  const model = failedBodyModel(snapshot)
  return [
    h('div', { key: 'title', class: 'dsg-organize-title' }, t('organize.failed.title')),
    h(
      'div',
      { key: 'body', class: 'dsg-organize-body', 'data-testid': 'session-groups-organize-failed' },
      t(model.bodyKey, model.bodyParams),
    ),
    h(
      'div',
      {
        key: 'detail',
        class: 'dsg-organize-error-detail',
        'data-testid': 'session-groups-organize-error-detail',
        'data-error-code': model.code,
        ...(model.reason === null ? {} : { 'data-error-reason': model.reason }),
        ...(model.truncated ? { 'data-error-truncated': 'true' } : {}),
      },
      model.detail,
    ),
    model.elapsedSeconds === null
      ? null
      : h(
          'div',
          {
            key: 'elapsed',
            class: 'dsg-organize-error-elapsed',
            'data-testid': 'session-groups-organize-error-elapsed',
            'data-elapsed-seconds': model.elapsedSeconds,
          },
          t('organize.elapsed', { seconds: model.elapsedSeconds }),
        ),
  ]
}

const EditorBlocked = ({ t }) => h('div', {
  class: 'dsg-organize-hint', role: 'alert', 'data-testid': 'session-groups-organize-editor-blocked',
}, t('organize.lock.heldByOther'))

const DraftNotice = ({ t, snapshot, service }) => {
  const draft = snapshot.draftStatus
  if (!draft || draft.kind === 'saved' || snapshot.applyUnknown) return null
  const { retryToken } = draft
  const unavailable = snapshot.connection !== 'connected' || !!snapshot.statusError || !!snapshot.stopPending
  const retryDraft = (label, disabled = false) => h(InlineAction, {
    t, id: 'draft-retry', label, disabled: unavailable || disabled || !retryToken,
    onClick: () => service?.retryDraft?.(retryToken),
  })
  let actions = null
  if (draft.kind === 'error' || draft.kind === 'unsaved') {
    const needsEditor = draft.kind === 'error' && snapshot.canEdit === false &&
      (snapshot.editorBlocked || snapshot.canClaimEditor)
    actions = retryDraft('organize.draft.retry', needsEditor || snapshot.undo?.reason === 'pending')
  } else if (draft.kind === 'conflict') {
    const { authorityReady, authority } = draft
    actions = authorityReady && authority ? h('div', { class: 'dsg-organize-inline-actions' },
      h(InlineAction, {
        t, id: 'draft-use-saved', label: 'organize.draft.useSaved', disabled: unavailable,
        onClick: () => service?.resolveDraftConflict?.('authority', authority),
      }),
      h(InlineAction, {
        t, id: 'draft-keep-local', label: 'organize.draft.keepLocal', disabled: unavailable || !snapshot.canClaimEditor,
        onClick: async () => {
          if (await service?.claimEditor?.()) return service?.resolveDraftConflict?.('local', authority)
          return false
        },
      }),
    ) : retryDraft('organize.run.checkStatus')
  }
  return h('div', {
    class: 'dsg-organize-notice', 'data-testid': 'session-groups-organize-draft-status', 'data-kind': draft.kind,
  },
    h('div', { class: 'dsg-organize-hint', role: draft.kind === 'saving' ? 'status' : 'alert' },
      t(DRAFT_NOTICE_KEYS[draft.kind]),
      draft.authorityReady && draft.authority ? h('div', null,
        t('organize.draft.savedVersion', { revision: draft.authority.draftRevision })) : null,
    ),
    actions,
  )
}

const ApplyUnknownNotice = ({ t, snapshot, service }) => h('div', { class: 'dsg-organize-notice' },
  h(ErrorBlock, { t, error: { key: snapshot.stopAction === 'release' ? 'organize.apply.checkUnknown' : 'organize.apply.unknown' } }),
  h('div', { class: 'dsg-organize-inline-actions' },
    snapshot.canCheckDocument ? h(InlineAction, {
      t, id: 'check-document', label: 'organize.apply.checkGroups', onClick: () => service?.checkDocument?.(),
    }) : null,
    snapshot.canRetryApply ? h(InlineAction, {
      t, id: 'apply-retry', label: 'organize.apply.retry', onClick: () => service?.retryApply?.(),
    }) : null,
  ),
)

const ConnectionNotice = ({ t, snapshot, service }) => {
  const model = connectionNoticeModel(snapshot)
  if (!model) return null
  return h('div', { class: 'dsg-organize-notice' },
    h('div', {
      class: 'dsg-organize-hint', role: model.role,
      'data-testid': model.testId,
      'data-error-code': model.errorCode,
    }, t(model.key)),
    model.canCheckStatus ? h(InlineAction, {
      t, id: 'check-status', label: 'organize.run.checkStatus', onClick: () => service?.retryObservation?.(),
    }) : null,
  )
}

const CancelPrompt = ({ t, action }) => {
  const { titleKey, bodyKey } = cancelPromptModel(action)
  return [
    h('div', { key: 'title', class: 'dsg-organize-title' }, t(titleKey)),
    h('div', { key: 'body', class: 'dsg-organize-body' }, t(bodyKey)),
  ]
}

const StageBar = ({ t, phase, failed = false, done = false }) => {
  const stages = stageItemsModel({ phase, failed, done })
  return h(
    'div',
    {
      key: 'stages',
      class: 'dsg-organize-stages',
      role: 'list',
      'data-testid': 'session-groups-organize-stages',
      'data-stage': done ? 'done' : phase,
      'data-failed': failed ? 'true' : 'false',
    },
    ...stages.map(({ key, labelKey, state }) =>
      h(
        'div',
        {
          key,
          class: 'dsg-organize-stage',
          role: 'listitem',
          'data-testid': `session-groups-organize-stage-${key}`,
          'data-stage': key,
          'data-state': state,
        },
        h('span', { class: 'dsg-organize-stage-dot', 'aria-hidden': 'true' }),
        h('span', { class: 'dsg-organize-stage-label' }, t(labelKey)),
      ),
    ),
  )
}

const PreviewToolbar = ({ t, preview, filter, onFilter, allCollapsed, hasSections, onToggleCollapseAll, showDetails, onToggleDetails }) => {
  const summary = previewSummaryOf(preview)
  const counts = previewFilterCounts(preview)
  const filterButton = (id, value, labelKey, count) => h('button', {
    key: id,
    type: 'button',
    class: 'dsg-organize-filter-pill',
    'data-testid': `session-groups-organize-filter-${id}`,
    'data-count': String(count),
    'aria-pressed': filter === value ? 'true' : 'false',
    onClick: () => onFilter(value),
  }, `${t(labelKey)} (${count})`)
  return h('div', {
    key: 'preview-toolbar',
    class: 'dsg-organize-preview-toolbar',
    'data-testid': 'session-groups-organize-preview-toolbar',
  },
    h('div', { class: 'dsg-organize-preview-summary', 'data-testid': 'session-groups-organize-preview-summary' },
      t('organize.preview.summary', {
        groups: summary.newGroups,
        moves: summary.moveCount,
        unchanged: summary.unchangedCount,
        pending: summary.pendingCount,
      }),
    ),
    h('div', { class: 'dsg-organize-preview-filters' },
      filterButton('all', 'all', 'organize.preview.filterAll', counts.all),
      filterButton('changes', 'changes', 'organize.preview.filterChanges', counts.changes),
      filterButton('needs-review', 'needs-review', 'organize.preview.filterNeedsReview', counts.needsReview),
      hasSections ? h('button', {
        key: 'collapse-all',
        type: 'button',
        class: 'dsg-organize-filter-pill',
        'data-testid': 'session-groups-organize-preview-collapse-all',
        onClick: onToggleCollapseAll,
      }, t(allCollapsed ? 'organize.candidates.expandAll' : 'organize.candidates.collapseAll')) : null,
      h('button', {
        key: 'details',
        type: 'button',
        id: 'dsg-organize-tab-output',
        class: 'dsg-organize-details-toggle',
        'data-testid': 'session-groups-organize-tab-output',
        'aria-expanded': showDetails ? 'true' : 'false',
        'aria-controls': 'dsg-organize-panel-output',
        onClick: onToggleDetails,
      }, t('organize.preview.details')),
    ),
  )
}

const OutputRow = ({ key, label, value }) =>
  h(
    'div',
    { key, class: 'dsg-organize-output-row' },
    h('span', { class: 'dsg-organize-output-label' }, label),
    h('span', { class: 'dsg-organize-output-value' }, value),
  )

const ModelOutput = ({ t, snapshot }) => {
  const preview = snapshot.preview ?? {}
  const groups = [...(preview.groups ?? []), ...(preview.existing ?? [])]
  const pending = Array.isArray(preview.pending) ? preview.pending : []
  const warnings = Array.isArray(preview.warnings) ? preview.warnings : []
  return h(
    'div',
    { class: 'dsg-organize-output', 'data-testid': 'session-groups-organize-output' },
    h(
      'div',
      { class: 'dsg-organize-output-note' },
      t('organize.preview.logicUsed', { logic: preview.logicUsed ?? '—' }),
    ),
    ...(CountsBlock({ t, counts: snapshot.counts }) ?? []),
    h(
      'div',
      { class: 'dsg-organize-output-section' },
      h('div', { class: 'dsg-organize-output-heading' }, t('organize.preview.title')),
      groups.length === 0
        ? h('div', { class: 'dsg-organize-output-empty' }, t('organize.candidates.empty'))
        : groups.map((group, index) =>
            OutputRow({
              key: `group-${group.ref ?? group.id ?? index}`,
              label: group.name,
              value: String(group.items?.length ?? group.selectedCount ?? 0),
            }),
          ),
      pending.length === 0
        ? null
        : OutputRow({ key: 'pending', label: t('organize.preview.pending'), value: String(pending.length) }),
    ),
    warnings.length === 0
      ? null
      : h(
          'div',
          { class: 'dsg-organize-output-section' },
          ...warnings.map((warning, index) =>
            h(
              'div',
              { key: `warning-${index}`, class: 'dsg-organize-output-warning' },
              t(warning.key, warning.params ?? undefined),
            ),
          ),
        ),
    snapshot.estimate
      ? h(
          'div',
          { class: 'dsg-organize-output-note', 'data-testid': 'session-groups-organize-estimate' },
          estimateText(t, snapshot.estimate),
        )
      : null,
  )
}

const actionsFor = ({ t, snapshot, service, stopping, closeAndKeepRun }) => {
  const dispatchers = {
    close: () => service?.requestClose?.(),
    adjust: () => service?.adjust?.(),
    start: () => service?.start?.(),
    confirm: () => service?.confirm?.(),
    ackFirstUse: () => service?.ackFirstUse?.(),
    requestDismiss: () => service?.requestDismiss?.(),
    reconfigure: () => service?.reconfigure?.(),
    deferPreview: () => service?.deferPreview?.(),
    regenerate: () => service?.regenerate?.(),
    claimEditor: () => service?.claimEditor?.(),
    apply: () => service?.apply?.(),
    undo: () => service?.undo?.(),
    closeAndKeepRun,
    dismissCancel: (token) => service?.dismissCancel?.(token),
    confirmCancel: (token) => service?.confirmCancel?.(token),
  }
  return actionDescriptorsFor(snapshot, stopping).map(({ id, labelKey, action, primary, disabled, arg }) => h('button', {
    key: id,
    type: 'button',
    class: primary ? 'dsg-dialog-confirm' : 'dsg-dialog-cancel',
    'data-testid': 'session-groups-organize-' + id,
    disabled,
    onClick: action === null ? null : arg !== undefined ? () => dispatchers[action](arg) : dispatchers[action],
  }, t(labelKey)))
}

/**
 * Render the smart-organize modal.
 *
 * @param {{ store?: object, t?: Function, controller?: object }} props
 */
const OrganizeDialog = ({ store, t: tProp, controller, frameProps, renderTitlebar, handles = [] } = {}) => {
  const runtime = rt()
  const service = controller ?? runtime?.organize ?? null
  const t = tProp ?? runtime?.t ?? ((key) => key)
  const subscribe = useCallback((listener) => service?.subscribe?.(listener) ?? (() => {}), [service])
  const getSnapshot = useCallback(() => service?.getSnapshot?.() ?? EMPTY_SNAPSHOT, [service])
  const currentSnapshot = useSyncExternalStore(subscribe, getSnapshot) ?? EMPTY_SNAPSHOT
  const snapshot = snapshotForDisplay(currentSnapshot)
  const [showDetails, setShowDetails] = useState(false)
  const [treeExpanded, setTreeExpanded] = useState(() => ({}))
  const [previewFilter, setPreviewFilter] = useState('all')
  const [collapsedGroups, setCollapsedGroups] = useState(() => ({}))
  const [editingGroups, setEditingGroups] = useState(() => ({}))
  const [unchangedOpen, setUnchangedOpen] = useState(false)
  const [activeTargetSessionId, setActiveTargetSessionId] = useState(null)
  const [pendingMergeTargets, setPendingMergeTargets] = useState(() => ({}))
  const focusedOnce = useRef(false)
  const contentRef = useRef(null)
  const previewPanelRef = useRef(null)
  const detachPrompt = snapshot.cancelPrompt === 'detach'
  const firstUse = snapshot.state === 'idle' && snapshot.editable && snapshot.firstUse
  const cancelling = snapshot.state === 'running' && snapshot.run?.state === 'cancelling'
  const stopping = Boolean(snapshot.stopPending || cancelling)
  const updatedAt = snapshot.run?.updatedAt
  const updated = Number.isFinite(updatedAt) ? runtime?.formatAbsoluteTime?.(updatedAt) : null
  const bucket = viewBucket(snapshot.state, firstUse, snapshot.cancelPrompt)
  useLayoutEffect(() => {
    if (contentRef.current) contentRef.current.scrollTop = 0
    const layout = contentRef.current?.parentElement
    if (layout) layout.scrollTop = 0
  }, [bucket])
  useLayoutEffect(() => {
    if (snapshot.state !== 'ready') {
      setShowDetails(false)
      setPreviewFilter('all')
      setCollapsedGroups({})
      setEditingGroups({})
      setUnchangedOpen(false)
      setActiveTargetSessionId(null)
      setPendingMergeTargets({})
    }
  }, [snapshot.state])
  useLayoutEffect(() => {
    const element = frameProps?.ref.current
    if (!element || !focusedOnce.current) {
      focusedOnce.current = true
      return
    }
    const active = element.ownerDocument.activeElement
    if (!element.contains(active) || active.matches?.(':disabled') || !active.getClientRects().length) {
      element.focus?.({ preventScroll: true })
    }
  }, [bucket, snapshot.state, snapshot.canEdit])
  const onToggleTreeNode = (groupKey, currentlyExpanded) => {
    setTreeExpanded({ ...treeExpanded, [groupKey]: !currentlyExpanded })
  }
  const onTogglePreviewCollapse = (sectionKey) => {
    setCollapsedGroups({ ...collapsedGroups, [sectionKey]: collapsedGroups[sectionKey] !== true })
  }
  const onToggleEditGroup = (ref) => {
    setEditingGroups({ ...editingGroups, [ref]: editingGroups[ref] !== true })
  }
  const onPendingMergeTarget = (ref, value) => {
    setPendingMergeTargets((prev) => ({ ...prev, [ref]: value }))
  }
  const handlers = {
    setMode: (value) => service?.setMode?.(value),
    setModel: (provider, model) => service?.setModel?.(provider, model),
    setReasoningEffort: (effort) => service?.setReasoningEffort?.(effort),
    refreshModels: () => service?.refreshModels?.({ restorePreferred: !snapshot.localSetup }),
    refreshCandidates: () => service?.refreshCandidates?.(),
    selectCandidates: (all) => service?.selectCandidates?.(all),
    selectUngrouped: () => service?.selectUngrouped?.(),
    setCandidateQuery: (query) => service?.setCandidateQuery?.(query),
    toggleCandidate: (id, checked) => service?.toggleCandidate?.(id, checked),
    toggleCandidateGroup: (groupKey) => service?.toggleCandidateGroup?.(groupKey),
    setBatchSize: (value) => service?.setBatchSize?.(value),
    setConcurrency: (value) => service?.setConcurrency?.(value),
    setLogic: (value) => service?.setLogic?.(value),
    toggleItem: (sessionId) => service?.toggleItem?.(sessionId),
    toggleGroup: (key) => service?.toggleGroup?.(key),
    setTarget: (sessionId, target) => service?.setTarget?.(sessionId, target),
    renameGroup: (ref, name) => service?.renameGroup?.(ref, name),
    setParent: (ref, parentId) => service?.setParent?.(ref, parentId),
    mergeGroup: (ref, target) => service?.mergeGroup?.(ref, target),
    skipItem: (sessionId) => service?.skipItem?.(sessionId),
    allowChanged: (sessionId) => service?.allowChanged?.(sessionId),
  }
  const hideRun = profileBusy(snapshot) && snapshot.state !== 'done'
  const phase = effectivePhase(snapshot)
  const failed = snapshot.state === 'applying' ? Boolean(snapshot.applyRejected)
    : snapshot.error != null && snapshot.state !== 'ready' && snapshot.state !== 'apply-unknown' &&
      !['idle', 'estimating', 'confirming'].includes(snapshot.state)
  const stageProps = { t, phase, failed, done: snapshot.state === 'done' }
  const setupCommon = { t, snapshot, handlers, treeExpanded, onToggleNode: onToggleTreeNode, onSetTreeExpanded: setTreeExpanded }
  let previewPanel
  let body = []
  let dock = []
  if (hideRun && snapshot.state !== 'applying') {
    body = []
  } else if (firstUse) {
    body = [h(FirstUse, { key: 'first', t })]
  } else if (snapshot.state === 'idle' && snapshot.viewOnly) {
    body = [h('div', { key: 'missing', class: 'dsg-organize-body' }, t('organize.run.missing'))]
  } else if (snapshot.state === 'idle') {
    body = [
      StageBar(stageProps),
      ...(snapshot.editable ? SetupFields({ ...setupCommon, disabled: false }) : []),
      ...IdleDetails({ t, snapshot }),
    ]
  } else if (snapshot.state === 'estimating') {
    body = [
      StageBar(stageProps),
      ...SetupFields({ ...setupCommon, disabled: true }),
    ]
    dock = RunningBody({ t, snapshot, phase })
  } else if (snapshot.state === 'confirming') {
    body = [
      StageBar(stageProps),
      ...SetupFields({ ...setupCommon, disabled: snapshot.editorBlocked === true }),
    ]
    dock = ConfirmingBody({ t, snapshot })
  } else if (snapshot.state === 'retry-admission') {
    body = [StageBar(stageProps), h('div', { key: 'retry', class: 'dsg-organize-body', role: 'status' }, t('organize.run.retryBody'))]
  } else if (snapshot.state === 'running' || snapshot.state === 'checking') {
    if (!snapshot.statusError || snapshot.run) body = [StageBar(stageProps), ...RunningBody({ t, snapshot, phase })]
  } else if (snapshot.state === 'apply-unknown') {
    body = [StageBar(stageProps), h(ApplyUnknownNotice, { key: 'unknown', t, snapshot, service })]
  } else if (snapshot.state === 'ready') {
    const stale = (snapshot.preview?.warnings ?? []).some(({ key }) => key === 'organize.warning.revision')
    const sectionKeys = [
      ...(snapshot.preview?.groups ?? []).map((group) => `new:${group.ref}`),
      ...(snapshot.preview?.existing ?? []).map((group) => `existing:${group.id}`),
    ]
    const allCollapsed = sectionKeys.length > 0 && sectionKeys.every((key) => collapsedGroups[key] === true)
    previewPanel = h(
      'div',
      {
        key: 'preview-panel',
        ref: previewPanelRef,
        class: 'dsg-organize-tabpanel',
        id: 'dsg-organize-panel-preview',
        hidden: detachPrompt,
        'data-testid': 'session-groups-organize-panel-preview',
      },
      snapshot.canEdit === false && !stale && !snapshot.applyUnknown && !snapshot.canRegenerate && !snapshot.statusError &&
        snapshot.connection !== 'reconnecting' && snapshot.run?.state !== 'preview-unsaved' &&
        snapshot.draftStatus?.kind !== 'conflict' && snapshot.draftStatus?.kind !== 'saving' && snapshot.error?.code !== 'organize-lock'
        ? h('div', { class: 'dsg-organize-hint', 'data-testid': 'session-groups-organize-read-only' },
          t(snapshot.canClaimEditor === false ? 'organize.preview.readOnlyLocked' : 'organize.preview.readOnly'))
        : null,
      h('fieldset', {
        class: 'dsg-organize-editor', 'data-testid': 'session-groups-organize-preview-editor', disabled: snapshot.canEdit === false,
      }, h(OrganizePreview, {
        key: 'preview',
        store,
        t,
        snapshot,
        handlers,
        filter: previewFilter,
        collapsedGroups,
        onToggleCollapse: onTogglePreviewCollapse,
        editingGroups,
        onToggleEditGroup,
        unchangedOpen,
        onToggleUnchanged: () => setUnchangedOpen(!unchangedOpen),
        activeTargetSessionId,
        onActiveTargetChange: setActiveTargetSessionId,
        pendingMergeTargets,
        onPendingMergeTarget,
      })),
    )
    body = [
      StageBar(stageProps),
      snapshot.applyUnknown ? h(ApplyUnknownNotice, { key: 'unknown', t, snapshot, service })
        : h(ErrorBlock, { key: 'error', t, error: resultReadFailed(snapshot.error) ? null : snapshot.error }),
      stale && !snapshot.applyUnknown && snapshot.error?.key !== 'organize.apply.stale' ? h(ErrorBlock, {
        key: 'stale', t, error: { key: 'organize.warning.revision' },
      }) : null,
      h(DraftNotice, { key: 'draft', t, snapshot, service }),
      PreviewToolbar({
        t,
        preview: snapshot.preview,
        filter: previewFilter,
        onFilter: setPreviewFilter,
        allCollapsed,
        hasSections: sectionKeys.length > 0,
        onToggleCollapseAll: () => setCollapsedGroups(
          Object.fromEntries(sectionKeys.map((key) => [key, !allCollapsed])),
        ),
        showDetails,
        onToggleDetails: () => setShowDetails(!showDetails),
      }),
      h(
        'div',
        {
          key: 'output-panel',
          class: 'dsg-organize-details-panel',
          id: 'dsg-organize-panel-output',
          'aria-labelledby': 'dsg-organize-tab-output',
          hidden: !showDetails,
          'data-testid': 'session-groups-organize-panel-output',
        },
        h(ModelOutput, { t, snapshot }),
      ),
      previewPanel,
    ]
  } else if (snapshot.state === 'applying' && snapshot.applyRejected) {
    body = [StageBar(stageProps), ...FailedBody({ t, snapshot })]
  } else if (snapshot.state === 'applying') {
    body = [
      StageBar(stageProps),
      h(
        'div',
        { key: 'applying', class: 'dsg-organize-progress', 'data-testid': 'session-groups-organize-applying' },
        h(StatusSpinner),
        h('span', null, t('organize.applying')),
      ),
      ...(CountsBlock({ t, counts: snapshot.counts }) ?? []),
    ]
  } else if (snapshot.state === 'done') {
    body = [StageBar(stageProps), ...DoneBody({ t, snapshot, service })]
  } else if (snapshot.state === 'failed') {
    body = [StageBar(stageProps), ...FailedBody({ t, snapshot })]
  } else {
    body = [
      snapshot.run && phase !== null ? StageBar(stageProps) : null,
      h('div', { key: 'terminal', class: 'dsg-organize-body', role: 'status' }, t(TERMINAL_KEYS[snapshot.state] ?? 'organize.cancel')),
    ]
    if (snapshot.error) body.push(...FailedBody({ t, snapshot }))
  }
  if (snapshot.cancelPrompt) {
    dock = []
    body = CancelPrompt({ t, action: snapshot.cancelPrompt })
    if (detachPrompt && previewPanel) body.push(previewPanel)
  } else {
    const releasing = snapshot.stopPending === 'release'
    const { retryReleaseToken } = snapshot
    if (snapshot.canRetryRelease === true && retryReleaseToken) body.unshift(h(InlineAction, {
      key: 'retry-release', t, id: 'retry-release', label: 'organize.run.retryRelease',
      onClick: () => service?.retryRelease?.(retryReleaseToken),
    }))
    if (releasing || (snapshot.stopPending === 'cancel' && !cancelling)) {
      body.unshift(h('div', { key: 'stop-pending', role: 'status' },
        t(releasing ? 'organize.run.stopPending' : 'organize.run.cancelling')))
    }
    if (snapshot.stopError) body.unshift(h(ErrorBlock, {
      key: 'stop-error', t, error: snapshot.stopError,
    }))
    if (snapshot.editorBlocked && ['confirming', 'retry-admission'].includes(snapshot.state)) {
      body.unshift(h(EditorBlocked, { key: 'editor-blocked', t }))
    }
    body.unshift(h(ConnectionNotice, { key: 'connection', t, snapshot, service }))
  }
  const showStatus = !snapshot.cancelPrompt && snapshot.state !== 'confirming' && !hideRun
  const savedDraft = showStatus && snapshot.state === 'ready' && !snapshot.applyUnknown && snapshot.draftStatus?.kind === 'saved'
  const footerUpdated = showStatus ? updated : null
  const usage = showStatus ? snapshot.usage : null
  const closeAndKeepRun = () => {
    const inputs = previewPanelRef.current?.querySelectorAll('.dsg-organize-rename') ?? []
    const hasUnsubmittedEdit = Array.from(inputs).some((input) => input.value !== input.defaultValue)
    return service?.requestCloseAndKeepRun?.(hasUnsubmittedEdit)
  }
  const actions = actionsFor({ t, snapshot, service, stopping, closeAndKeepRun })
  const close = snapshot.canDismiss ? h('button', {
    type: 'button',
    class: 'dsg-organize-close',
    'data-testid': 'session-groups-organize-request-close',
    'aria-label': t(snapshot.cancelPrompt ? 'dialog.cancel' : snapshot.stopAction === 'cancel' ? 'organize.run.stop'
      : snapshot.stopAction === 'release' ? 'organize.run.release' : 'organize.dialog.close'),
    onClick: () => service?.requestDismiss?.(),
  }, renderGlyph(h, 'close', 14)) : null
  return h(
    'div',
    { class: 'dsg-dialog-backdrop dsg-organize-backdrop', 'data-testid': 'session-groups-organize-backdrop' },
    h(
      'div',
      {
        ...frameProps,
        class: 'dsg-dialog dsg-organize-dialog',
        'data-testid': 'session-groups-organize',
        'data-state': currentSnapshot.state,
        'data-run-state': snapshot.run?.state,
        'data-connection': snapshot.connection,
      },
      h('div', { class: 'dsg-organize-layout' },
        renderTitlebar?.(t('organize.title'), close),
        h('div', { ref: contentRef, class: 'dsg-dialog-content dsg-organize-content' }, ...body),
        dock.length > 0 ? h('div', { class: 'dsg-organize-dock', 'data-testid': 'session-groups-organize-dock' }, ...dock) : null,
        footerUpdated || usage || savedDraft || actions.length > 0 ? h('div', { class: 'dsg-organize-footer' },
          footerUpdated || usage || savedDraft ? h('div', { class: 'dsg-organize-status' },
            savedDraft ? h('div', { class: 'dsg-organize-hint', role: 'status',
              'data-testid': 'session-groups-organize-draft-status', 'data-kind': 'saved',
            }, t('organize.draft.saved')) : null,
            footerUpdated ? h('div', {
              class: 'dsg-organize-hint', 'data-testid': 'session-groups-organize-updated',
            }, t('organize.run.updated', { time: footerUpdated })) : null,
            usage ? h(UsageBlock, { t, usage }) : null,
          ) : null,
          actions.length > 0 ? h('div', {
            class: 'dsg-dialog-actions dsg-organize-actions',
            'data-stopping': stopping ? 'true' : undefined,
          }, ...actions) : null,
        ) : null,
      ),
      ...handles,
    ),
  )
}

// Re-export form keeps the dead-export guard scoped to declaration lines.
export { OrganizeDialog }
