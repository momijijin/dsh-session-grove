/** Smart-organize stages rendered inside the shared dialog frame. */
import { createElement, useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import { clientRuntime as rt } from '../adapters/client-runtime.js'
import { MAX_ORGANIZE_CONCURRENCY, ORGANIZE_DEFAULT_CONCURRENCY, QUICK_BATCH_SIZE } from '../core/organize-limits.js'
import { renderGlyph } from './icons.js'
import { OrganizePreview } from './organize-preview.js'
import { StatusSpinner } from './components-primitives.js'

const h = createElement

const PRESET_OPTIONS = Object.freeze([
  ['project-stage', 'organize.logic.preset.projectStage'],
  ['work-item', 'organize.logic.preset.workItem'],
  ['topic', 'organize.logic.preset.topic'],
  ['time', 'organize.logic.preset.time'],
  ['existing-only', 'organize.logic.preset.existingOnly'],
])

const EMPTY_SNAPSHOT = Object.freeze({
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
  preview: { groups: [], existing: [], pending: [], skipped: [], warnings: [], empty: false, logicUsed: '', limitHint: false },
  applied: [],
  skipped: [],
  error: null,
  undo: { available: false, reason: null },
  cancelPrompt: false,
  cancelPromptToken: null,
  canCloseAndKeepRun: false,
  canApply: false,
  selectedCount: 0,
})

const modelLabel = (model) =>
  model && typeof model.provider === 'string' && typeof model.model === 'string'
    ? `${model.provider}/${model.model}`
    : '—'

const estimateText = (t, estimate) => {
  if (!estimate) return null
  return t('organize.run.estimate', {
    tokens: t('organize.estimate.tokens', { count: estimate.totalTokens ?? 0 }),
    time: t('organize.estimate.time', { seconds: Math.max(1, Math.round((estimate.timeMs ?? 0) / 1000)) }),
  })
}

const UsageBlock = ({ t, usage }) => {
  if (!usage) return null
  const { calls, totalTokens: tokens, completeness } = usage
  const key = completeness === 'reported' ? 'organize.run.usageReported'
    : completeness === 'partial' ? (Number.isFinite(tokens) ? 'organize.run.usagePartial' : 'organize.run.usagePartialUnknown')
      : 'organize.run.usageUnreported'
  return h('div', {
    class: 'dsg-organize-estimate', 'data-testid': 'session-groups-organize-usage', 'data-completeness': completeness,
  }, t(key, { calls, tokens }))
}

const countsText = (t, counts) => {
  if (!counts) return null
  return t('organize.candidates.count', { n: counts.candidates ?? 0 })
}

const CountsBlock = ({ t, counts, showTotal = true }) => {
  if (!counts) return null
  const rows = []
  if (showTotal) rows.push(h('div', { key: 'count', class: 'dsg-organize-counts' }, countsText(t, counts)))
  if (counts.unverified > 0) {
    rows.push(
      h(
        'div',
        { key: 'unverified', class: 'dsg-organize-counts-muted', 'data-testid': 'session-groups-organize-unverified' },
        t('organize.candidates.unverified', { count: counts.unverified }),
      ),
    )
  }
  if (Number.isInteger(counts.empty) && Number.isInteger(counts.excluded)) {
    rows.push(h('div', {
      key: 'scan-counts', class: 'dsg-organize-counts-muted', 'data-testid': 'session-groups-organize-scan-counts',
    }, t('organize.run.scanTally', { empty: counts.empty, excluded: counts.excluded })))
  }
  return rows
}

const modeCard = ({ value, labelKey, hintKey, selected, t, onSelect }) =>
  h(
    'button',
    {
      type: 'button',
      class: 'dsg-organize-mode',
      'data-testid': 'session-groups-organize-mode',
      'data-mode': value,
      'data-selected': selected ? 'true' : 'false',
      'aria-pressed': selected ? 'true' : 'false',
      onClick: () => onSelect?.(value),
    },
    h('span', { class: 'dsg-organize-mode-title' }, t(labelKey)),
    h('span', { class: 'dsg-organize-mode-hint' }, t(hintKey)),
  )

const LogicField = ({ t, snapshot, onLogic }) =>
  h(
    'div',
    { class: 'dsg-organize-logic-field', 'data-testid': 'session-groups-organize-logic' },
    h('div', { class: 'dsg-organize-label' }, t('organize.logic.label')),
    h(
      'div',
      { class: 'dsg-organize-logic-row' },
      h(
        'div',
        { class: 'dsg-organize-select-wrap' },
        h(
          'select',
          {
            class: 'dsg-organize-select',
            'data-testid': 'session-groups-organize-logic-preset',
            'aria-label': t('organize.logic.label'),
            value: snapshot.logic?.preset ?? '',
            onChange: (event) => onLogic?.({ preset: event.target.value, text: snapshot.logic?.text ?? '' }),
          },
          h('option', { value: '' }, t('organize.logic.preset.auto')),
          ...PRESET_OPTIONS.map(([value, key]) => h('option', { key: value, value }, t(key))),
        ),
        h(
          'span',
          {
            class: 'dsg-organize-select-chevron',
            'aria-hidden': 'true',
            'data-testid': 'session-groups-organize-logic-chevron',
          },
          renderGlyph(h, 'chevronDown', 14),
        ),
      ),
      h('input', {
        type: 'text',
        class: 'dsg-dialog-input dsg-organize-logic-text',
        'data-testid': 'session-groups-organize-logic-text',
        'aria-label': t('organize.logic.placeholder'),
        placeholder: t('organize.logic.placeholder'),
        maxlength: '500',
        value: snapshot.logic?.text ?? '',
        onChange: (event) => onLogic?.({ preset: snapshot.logic?.preset ?? '', text: event.target.value }),
      }),
    ),
    h('div', { class: 'dsg-organize-hint' }, t('organize.logic.hint')),
  )

const ErrorBlock = ({ t, error }) =>
  error
    ? h(
        'div',
        { class: 'dsg-dialog-error dsg-organize-error', role: 'alert', 'data-testid': 'session-groups-organize-error' },
        t(error.key, error.params ?? undefined),
      )
    : null

const FirstUse = ({ t }) =>
  h(
    'div',
    { class: 'dsg-organize-first', 'data-testid': 'session-groups-organize-first' },
    h('div', { class: 'dsg-organize-title' }, t('organize.first.title')),
    h('div', { class: 'dsg-organize-body' }, t('organize.first.body')),
    h('div', { class: 'dsg-organize-body' }, t('organize.first.scopeQuick')),
    h('div', { class: 'dsg-organize-body' }, t('organize.first.scopeDeep')),
  )

const modelKey = (provider, model) => JSON.stringify([provider, model])
const modelInPicker = (picker, selection) =>
  picker?.groups.find((group) => group.id === selection?.provider)?.models.find((model) => model.id === selection?.model)
const modelEffortId = (selection, reasoning) => selection?.reasoningEffort ?? reasoning?.defaultEffort

const ModelSelect = ({ label, testId, value, onChange, options }) =>
  h('label', { class: 'dsg-organize-logic-field' },
    h('span', { class: 'dsg-organize-label' }, label),
    h('span', { class: 'dsg-organize-select-wrap' },
      h('select', { class: 'dsg-organize-select', 'data-testid': testId, value, onChange }, ...options),
      h('span', { class: 'dsg-organize-select-chevron', 'aria-hidden': 'true' }, renderGlyph(h, 'chevronDown', 14)),
    ),
  )

const ModelField = ({ t, snapshot, handlers }) => {
  const picker = snapshot.modelPicker
  if (!picker) return null
  if (picker.state !== 'ready' || picker.groups.length === 0) {
    const loading = picker.state === 'idle' || picker.state === 'loading'
    return h('div', { class: 'dsg-organize-logic-field', 'aria-live': 'polite' },
      h('div', { class: 'dsg-organize-label' }, t('organize.model.label')),
      h('div', { class: 'dsg-organize-hint' }, t(loading ? 'organize.model.loading' : 'organize.model.unavailable')),
      loading ? null : h('button', { type: 'button', class: 'dsg-dialog-cancel', onClick: handlers.refreshModels }, t('organize.failed.retry')),
    )
  }
  const selection = snapshot.modelSelection
  const reasoning = modelInPicker(picker, selection)?.reasoning
  const options = picker.groups.map((group) => h('optgroup', { key: group.id, label: group.name },
    ...group.models.map((model) => {
      const key = modelKey(group.id, model.id)
      return h('option', { key, value: key }, model.name)
    }),
  ))
  if (selection == null) options.unshift(h('option', { key: 'choose', value: '', disabled: true }, t('organize.model.choose')))
  return h('div', { class: 'dsg-organize-models' },
    h(ModelSelect, {
      label: t('organize.model.label'),
      testId: 'session-groups-organize-model-picker',
      value: selection == null ? '' : modelKey(selection.provider, selection.model),
      options,
      onChange: (event) => {
        for (const group of picker.groups) {
          const model = group.models.find((entry) => modelKey(group.id, entry.id) === event.target.value)
          if (model) return handlers.setModel(group.id, model.id)
        }
      },
    }),
    !reasoning ? null : h(ModelSelect, {
      label: t('organize.model.effort'),
      testId: 'session-groups-organize-effort-picker',
      value: modelEffortId(selection, reasoning) ?? '',
      options: [
        ...(reasoning.defaultEffort === undefined ? [h('option', { key: 'default', value: '' }, t('organize.model.providerDefault'))] : []),
        ...reasoning.efforts.map((effort) => h('option', { key: effort.id, value: effort.id }, effort.name)),
      ],
      onChange: (event) => handlers.setReasoningEffort(event.target.value),
    }),
  )
}

const CandidateFields = ({ t, picker, handlers }) => {
  const { state, items, query, visibleItems, matchCount, selectedCount, selectedIds, missing } = picker
  const selected = new Set(selectedIds)
  const ready = state === 'ready'
  const candidateAction = (label, id, onClick, disabled) => h('button', {
    type: 'button', class: 'dsg-dialog-cancel', 'data-testid': `session-groups-organize-candidates-${id}`, onClick, disabled,
  }, t(label))
  return h('fieldset', { class: 'dsg-organize-editor', 'data-testid': 'session-groups-organize-candidates' },
      h('legend', { class: 'dsg-organize-label' }, t('organize.candidates.select')),
      h('input', {
        type: 'search', class: 'dsg-dialog-input', dir: 'auto',
        'data-testid': 'session-groups-organize-candidates-search',
        'aria-label': t('organize.candidates.search'),
        placeholder: t('organize.candidates.search'),
        value: query,
        onChange: (event) => handlers.setCandidateQuery(event.target.value),
      }),
      h('div', { class: 'dsg-organize-candidate-actions' },
        candidateAction('organize.candidates.selectAll', 'all', () => handlers.selectCandidates(true),
          !ready || visibleItems.every(({ id }) => selected.has(id))),
        candidateAction('organize.candidates.clear', 'clear', () => handlers.selectCandidates(false), selectedCount === 0),
        candidateAction('icon.refresh', 'refresh', handlers.refreshCandidates, state === 'loading'),
      ),
      state === 'error' ? h('div', { class: 'dsg-organize-hint', role: 'alert' }, t('organize.candidates.loadError')) :
        h('div', { class: 'dsg-organize-candidate-counts dsg-organize-hint', role: 'status' },
          h('span', { 'data-testid': 'session-groups-organize-candidates-count' },
            ready ? t('organize.candidates.selected', { selected: selectedCount, total: items.length }) :
              t('organize.candidates.loading')),
          ready ? h('span', { 'data-testid': 'session-groups-organize-candidates-matches' },
            t('organize.candidates.matches', { count: matchCount })) : null,
        ),
      ready && missing ? h('div', { class: 'dsg-organize-hint', role: 'alert' }, t('organize.candidates.adjust')) : null,
      ready && visibleItems.length > 0 ? h('div', { class: 'dsg-organize-candidate-list' },
        visibleItems.map(({ id, title, cwd }) => h('label', { key: id, class: 'dsg-organize-candidate' },
          h('input', {
            type: 'checkbox', value: id, checked: selected.has(id), 'data-testid': 'session-groups-organize-candidate',
            onChange: (event) => handlers.toggleCandidate(id, event.target.checked),
          }),
          h('span', null,
            h('span', { dir: 'auto' }, title?.trim() || t('session.untitled')),
            cwd ? h('span', { class: 'dsg-organize-hint', dir: 'auto' }, cwd) : null,
          ),
        )),
      ) : null,
  )
}

const SetupFields = ({ t, snapshot, handlers }) => [
  snapshot.candidatePicker ? h(CandidateFields, { key: 'candidates', t, picker: snapshot.candidatePicker, handlers }) : null,
  h(
    'div',
    { key: 'modes', class: 'dsg-organize-modes' },
    modeCard({
      value: 'quick',
      labelKey: 'organize.mode.quick',
      hintKey: 'organize.mode.quickHint',
      selected: snapshot.mode !== 'deep',
      t,
      onSelect: handlers?.setMode,
    }),
    modeCard({
      value: 'deep',
      labelKey: 'organize.mode.deep',
      hintKey: 'organize.mode.deepHint',
      selected: snapshot.mode === 'deep',
      t,
      onSelect: handlers?.setMode,
    }),
  ),
  h('div', { key: 'model-settings', class: 'dsg-organize-model-settings' },
    h(ModelField, { t, snapshot, handlers }),
    snapshot.candidatePicker ? h(ModelSelect, {
      label: t('organize.candidates.batchSize'),
      testId: 'session-groups-organize-batch-size',
      value: String(snapshot.candidatePicker.batchSize),
      onChange: (event) => handlers.setBatchSize(Number(event.target.value)),
      options: Array.from({ length: QUICK_BATCH_SIZE }, (_, index) => h('option', { key: index, value: String(index + 1) }, index + 1)),
    }) : null,
    snapshot.candidatePicker ? h(ModelSelect, {
      label: t('organize.candidates.concurrency'),
      testId: 'session-groups-organize-concurrency',
      value: String(snapshot.candidatePicker.concurrency ?? ORGANIZE_DEFAULT_CONCURRENCY),
      onChange: (event) => handlers.setConcurrency(Number(event.target.value)),
      options: Array.from({ length: MAX_ORGANIZE_CONCURRENCY }, (_, index) => h('option', { key: index, value: String(index + 1) }, index + 1)),
    }) : null,
  ),
  h(LogicField, { key: 'logic', t, snapshot, onLogic: handlers.setLogic }),
]

const IdleDetails = ({ t, snapshot }) => [
  snapshot.estimate
    ? h(
        'div',
        { key: 'estimate', class: 'dsg-organize-estimate', 'data-testid': 'session-groups-organize-estimate' },
        estimateText(t, snapshot.estimate),
      )
    : null,
  ...(CountsBlock({ t, counts: snapshot.counts }) ?? []),
  snapshot.overLimit
    ? h(
        'div',
        { key: 'overlimit', class: 'dsg-organize-limit' },
        h('div', { class: 'dsg-organize-title' }, t('organize.estimate.overLimitTitle')),
        h('div', { class: 'dsg-organize-body' }, t('organize.estimate.overLimitBody')),
      )
    : null,
  h(ErrorBlock, { key: 'error', t, error: snapshot.error }),
]

const ConfirmModel = ({ t, model, picker }) => {
  if (model == null) return null
  const entry = modelInPicker(picker, model)
  const reasoning = entry?.reasoning
  const effortId = modelEffortId(model, reasoning)
  const effort = reasoning?.efforts.find((row) => row.id === effortId)?.name ??
    effortId ?? (reasoning ? t('organize.model.providerDefault') : undefined)
  return h('div', { class: 'dsg-organize-body' },
    t(effort === undefined ? 'organize.run.model' : 'organize.run.modelEffort', {
      model: entry?.name ?? modelLabel(model), effort,
    }),
  )
}

const ConfirmingBody = ({ t, snapshot }) => [
  h(
    'div',
    { key: 'title', class: 'dsg-organize-title' },
    t(snapshot.confirm?.overLimit ? 'organize.estimate.overLimitTitle' : snapshot.confirm?.deep ? 'organize.mode.deep' : 'organize.mode.quick'),
  ),
  snapshot.confirm?.overLimit ? h('div', { key: 'mode', class: 'dsg-organize-body' },
    t(snapshot.confirm.deep ? 'organize.mode.deep' : 'organize.mode.quick')) : null,
  Number.isInteger(snapshot.confirm?.selectedCount) && Number.isInteger(snapshot.confirm?.candidateCount)
    ? h('div', { key: 'count', class: 'dsg-organize-counts', 'data-testid': 'session-groups-organize-confirm-count' },
      t('organize.confirm.counts', { selected: snapshot.confirm.selectedCount, total: snapshot.confirm.candidateCount }))
    : null,
  h(ConfirmModel, { key: 'model', t, model: snapshot.model, picker: snapshot.modelPicker }),
  snapshot.confirm?.deep
    ? h('div', { key: 'deep', class: 'dsg-organize-body' }, t('organize.mode.deepConfirmBody'))
    : null,
  snapshot.confirm?.overLimit
    ? h('div', { key: 'over', class: 'dsg-organize-body' }, t('organize.estimate.overLimitBody'))
    : null,
  snapshot.estimate
    ? h('div', { key: 'estimate', class: 'dsg-organize-estimate', 'data-testid': 'session-groups-organize-estimate' }, estimateText(t, snapshot.estimate))
    : null,
  ...(CountsBlock({ t, counts: snapshot.counts, showTotal: false }) ?? []),
]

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

const resultReadFailed = (error) => error?.key === 'organize.run.statusUnavailable'

const snapshotForDisplay = (snapshot) => {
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

const effectivePhase = ({ state, run, error, applyUnknown }) => {
  if (state === 'applying' || state === 'apply-unknown' || (state === 'ready' && applyUnknown)) return 'apply'
  if (state === 'ready') return 'preview'
  if (error) return Object.hasOwn(RUN_PHASES, error.stage) ? error.stage : 'model'
  if (state === 'estimating') return 'scan'
  if (state === 'checking') return null
  return Object.hasOwn(RUN_PHASES, run?.stage) ? run.stage : null
}

const TERMINAL_KEYS = Object.freeze({
  interrupted: 'organize.run.interrupted',
  cancelled: 'organize.run.cancelled',
  closed: 'organize.run.closed',
  expired: 'organize.run.expired',
  empty: 'organize.candidates.empty',
  missing: 'organize.run.missing',
})
const progressTitle = (snapshot, phase) => {
  if (phase === null && (snapshot.state === 'checking' || (snapshot.state === 'running' && !snapshot.run))) {
    return 'organize.run.checking'
  }
  if (snapshot.run?.state === 'cancelling') return 'organize.run.cancelling'
  return RUN_PHASES[phase]?.[1] ?? 'organize.starting'
}

const isAcceptedAt = (value) => Number.isFinite(value) && value >= 0
const secondsFor = (milliseconds) => Math.max(0, Math.floor(milliseconds / 1000))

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

const progressDetails = ({ t, snapshot, phase }) => {
  const progress = snapshot.run?.progress
  const processedKey = phase === 'summary' || phase === 'scan' ? 'organize.run.processedSessions'
    : phase === 'quick' || phase === 'cluster' ? 'organize.run.processedBatches' : 'organize.run.processed'
  const tally = phase === 'summary' || phase === 'quick' || phase === 'cluster'
  return [
    Number.isInteger(progress?.total) ? h('span', { key: 'processed' }, t(processedKey, {
      processed: progress.processed, total: progress.total,
    })) : null,
    progress && tally ? h('span', { key: 'tally' }, t('organize.run.tally', {
      succeeded: progress.succeeded, skipped: progress.skipped, retrying: progress.retrying,
    })) : null,
    progressElapsed(t, snapshot),
  ]
}

const RunningBody = ({ t, snapshot, phase }) => [
  h('div', {
    key: 'progress', class: 'dsg-organize-progress-card', 'data-testid': 'session-groups-organize-progress',
    'data-stage': phase,
  },
    h('div', { class: 'dsg-organize-progress-main' },
      h('div', { class: 'dsg-organize-progress-indicator' }, h(StatusSpinner)),
      h('div', { class: 'dsg-organize-progress-copy' },
        h('div', { class: 'dsg-organize-progress-title', role: 'status' }, t(progressTitle(snapshot, phase))),
        h('div', { class: 'dsg-organize-progress-meta' }, ...progressDetails({ t, snapshot, phase })),
      ),
    ),
    ...(CountsBlock({ t, counts: snapshot.counts }) ?? []),
  ),
  h(ErrorBlock, { key: 'error', t, error: snapshot.error }),
]

const SKIP_REASON_KEYS = Object.freeze({
  removed: 'organize.warning.removed',
  groupedElsewhere: 'organize.warning.groupedElsewhere',
  archived: 'organize.apply.skip.archived',
  titleChanged: 'organize.warning.titleChanged',
  contentChanged: 'organize.warning.contentChanged',
  'invalid-target': 'organize.apply.skip.invalidTarget',
  'archived-target': 'organize.apply.skip.archivedTarget',
})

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
  const error = snapshot.error ?? {}
  const code = typeof error.code === 'string' && error.code !== '' ? error.code : 'organize-failed'
  const reason = typeof error.params?.reason === 'string' && error.params.reason !== '' ? error.params.reason : null
  const truncated = error.params?.truncated === true
  const detail = [code, reason, truncated ? 'truncated' : null].filter(Boolean).join(' / ')
  const { run } = snapshot
  const elapsedMs = run?.state === 'failed' && isAcceptedAt(run.acceptedAt) && Number.isFinite(run.updatedAt)
    ? run.updatedAt - run.acceptedAt : error.elapsedMs
  const elapsedSeconds = Number.isFinite(elapsedMs) ? secondsFor(elapsedMs) : null
  return [
    h('div', { key: 'title', class: 'dsg-organize-title' }, t('organize.failed.title')),
    h(
      'div',
      { key: 'body', class: 'dsg-organize-body', 'data-testid': 'session-groups-organize-failed' },
      t(error.key ?? 'organize.failed.body', error.params ?? undefined),
    ),
    h(
      'div',
      {
        key: 'detail',
        class: 'dsg-organize-error-detail',
        'data-testid': 'session-groups-organize-error-detail',
        'data-error-code': code,
        ...(reason === null ? {} : { 'data-error-reason': reason }),
        ...(truncated ? { 'data-error-truncated': 'true' } : {}),
      },
      detail,
    ),
    elapsedSeconds === null
      ? null
      : h(
          'div',
          {
            key: 'elapsed',
            class: 'dsg-organize-error-elapsed',
            'data-testid': 'session-groups-organize-error-elapsed',
            'data-elapsed-seconds': elapsedSeconds,
          },
          t('organize.elapsed', { seconds: elapsedSeconds }),
        ),
  ]
}

const EditorBlocked = ({ t }) => h('div', {
  class: 'dsg-organize-hint', role: 'alert', 'data-testid': 'session-groups-organize-editor-blocked',
}, t('organize.lock.heldByOther'))

const DRAFT_NOTICE_KEYS = Object.freeze({
  saving: 'organize.draft.saving',
  error: 'organize.draft.error',
  unsaved: 'organize.draft.unsaved',
  conflict: 'organize.draft.conflict',
})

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
  const error = snapshot.statusError ?? snapshot.applyResultError
  const busy = profileBusy(snapshot)
  const reconnecting = snapshot.connection === 'reconnecting'
  const resultUnavailable = resultReadFailed(snapshot.error)
  if (!busy && (snapshot.state === 'done' || !error && !reconnecting && !resultUnavailable)) return null
  const key = busy ? 'organize.run.profileBusy'
    : error?.key ?? (reconnecting ? 'organize.run.reconnecting' : 'organize.run.statusUnavailable')
  return h('div', { class: 'dsg-organize-notice' },
    h('div', {
      class: 'dsg-organize-hint', role: error || resultUnavailable ? 'alert' : 'status',
      'data-testid': key === 'organize.run.reconnecting' ? 'session-groups-organize-reconnecting' : 'session-groups-organize-status-error',
      'data-error-code': error?.code ?? (resultUnavailable ? snapshot.error.code : undefined),
    }, t(key)),
    key === 'organize.run.statusUnavailable' || key === 'organize.run.reconnecting' ? h(InlineAction, {
      t, id: 'check-status', label: 'organize.run.checkStatus', onClick: () => service?.retryObservation?.(),
    }) : null,
  )
}

const CancelPrompt = ({ t, action }) => {
  const [title, body] = action === 'later' ? ['organize.preview.later', 'organize.preview.laterWarning']
    : action === 'release' ? ['organize.run.release', 'organize.run.releaseBody']
      : action === 'detach' ? ['organize.run.detach', 'organize.preview.closeUnsavedWarning']
        : ['organize.cancel.title', 'organize.cancel.body']
  return [
    h('div', { key: 'title', class: 'dsg-organize-title' }, t(title)),
    h('div', { key: 'body', class: 'dsg-organize-body' }, t(body)),
  ]
}

const STAGES = Object.freeze([
  ['scan', 'organize.stage.scan'],
  ['model', 'organize.stage.model'],
  ['preview', 'organize.preview.title'],
  ['apply', 'organize.apply'],
])

const StageBar = ({ t, phase, failed = false }) => {
  const active = RUN_PHASES[phase]?.[0] ?? -1
  return h(
    'div',
    {
      class: 'dsg-organize-stages',
      role: 'list',
      'data-testid': 'session-groups-organize-stages',
      'data-stage': phase,
      'data-failed': failed ? 'true' : 'false',
    },
    ...STAGES.map(([key, labelKey], index) => {
      const stage = index < active ? 'done' : index === active ? (failed ? 'failed' : 'active') : 'pending'
      return h(
        'div',
        {
          key,
          class: 'dsg-organize-stage',
          role: 'listitem',
          'data-testid': `session-groups-organize-stage-${key}`,
          'data-stage': key,
          'data-state': stage,
        },
        h('span', { class: 'dsg-organize-stage-dot', 'aria-hidden': 'true' }),
        h('span', { class: 'dsg-organize-stage-label' }, t(labelKey)),
      )
    }),
  )
}

const OrganizeTabs = ({ t, activeTab, onSelect }) =>
  h(
    'div',
    { class: 'dsg-organize-tabs', role: 'tablist', 'data-testid': 'session-groups-organize-tabs' },
    h(
      'button',
      {
        type: 'button',
        role: 'tab',
        id: 'dsg-organize-tab-preview',
        class: 'dsg-organize-tab',
        'data-testid': 'session-groups-organize-tab-preview',
        'aria-selected': activeTab === 'preview' ? 'true' : 'false',
        'aria-controls': 'dsg-organize-panel-preview',
        onClick: () => onSelect('preview'),
      },
      t('organize.preview.title'),
    ),
    h(
      'button',
      {
        type: 'button',
        role: 'tab',
        id: 'dsg-organize-tab-output',
        class: 'dsg-organize-tab',
        'data-testid': 'session-groups-organize-tab-output',
        'aria-selected': activeTab === 'output' ? 'true' : 'false',
        'aria-controls': 'dsg-organize-panel-output',
        onClick: () => onSelect('output'),
      },
      t('organize.output.title'),
    ),
  )

const OutputRow = ({ key, label, value }) =>
  h(
    'div',
    { key, class: 'dsg-organize-output-row' },
    h('span', { class: 'dsg-organize-output-label' }, label),
    h('span', { class: 'dsg-organize-output-value' }, value),
  )

const ModelOutput = ({ t, snapshot, phase }) => {
  const preview = snapshot.preview ?? {}
  const groups = [...(preview.groups ?? []), ...(preview.existing ?? [])]
  const pending = Array.isArray(preview.pending) ? preview.pending : []
  const warnings = Array.isArray(preview.warnings) ? preview.warnings : []
  return h(
    'div',
    { class: 'dsg-organize-output', 'data-testid': 'session-groups-organize-output' },
    h(StageBar, { t, phase }),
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
  const button = (id, label, onClick, { primary = false, disabled = false } = {}) => h('button', {
    key: id,
    type: 'button',
    class: primary ? 'dsg-dialog-confirm' : 'dsg-dialog-cancel',
    'data-testid': 'session-groups-organize-' + id,
    disabled,
    onClick,
  }, t(label))
  const primary = { primary: true }
  const startStyle = { ...primary, disabled: snapshot.canStart !== true }
  const confirmStyle = { ...primary, disabled: snapshot.canConfirm !== true || snapshot.editorBlocked === true }
  const close = () => service?.requestClose?.()
  const adjust = () => service?.adjust?.()
  const start = () => service?.start?.()
  const detach = () => button('cancel', 'organize.run.detach', close, primary)
  const regenerate = () => button('regenerate', 'organize.regenerate', () => service?.regenerate?.(), primary)
  if (snapshot.cancelPrompt) {
    const { cancelPrompt: action, cancelPromptToken } = snapshot
    return [
      button('cancel-dismiss', action === 'cancel' || action === true ? 'organize.cancel.keep' : 'dialog.cancel',
        () => service?.dismissCancel?.(cancelPromptToken)),
      button('cancel-confirm', action === 'later' ? 'organize.preview.later'
        : action === 'release' ? 'organize.run.release'
          : action === 'detach' ? 'organize.run.detach' : 'organize.cancel.confirm',
      () => service?.confirmCancel?.(cancelPromptToken), primary),
    ]
  }
  if (stopping) {
    return [button('close', 'organize.dialog.close', close)]
  }
  if (snapshot.state === 'applying') {
    return snapshot.applyRejected ? [] : [button('applying', 'organize.applying', null, { ...primary, disabled: true })]
  }
  if (profileBusy(snapshot) && snapshot.state !== 'done') return [button('close', 'organize.dialog.close', close, primary)]
  if (snapshot.canCloseAndKeepRun === true) return [button('cancel', 'organize.run.detach', closeAndKeepRun, primary)]
  if (snapshot.applyUnknown || snapshot.state === 'apply-unknown') return []
  switch (snapshot.state) {
    case 'idle':
      if (snapshot.editable && snapshot.firstUse) {
        return [button('first-ack', 'organize.first.ack', () => service?.ackFirstUse?.(), primary)]
      }
      return snapshot.editable ? [button('start', 'organize.estimate.action', start, startStyle)]
        : [button('close', 'organize.dialog.close', close)]
    case 'estimating':
      return []
    case 'confirming':
      return [
        button('adjust', 'organize.confirm.back', adjust),
        button('confirm', 'organize.confirm.start', () => service?.confirm?.(), confirmStyle),
      ]
    case 'retry-admission':
      return [button('cancel', 'organize.run.detach', close),
        button('confirm', 'organize.run.retryAdmission', () => service?.confirm?.(), confirmStyle)]
    case 'checking':
    case 'running':
      return ['queued', 'running'].includes(snapshot.run?.state) && snapshot.connection === 'connected'
        ? [button('cancel', 'organize.run.background', close, primary)] : [detach()]
    case 'ready': {
      if (snapshot.run?.state === 'preview-unsaved' || snapshot.draftStatus?.kind === 'conflict') return []
      const secondary = button('later', 'organize.preview.later', () => service?.deferPreview?.(), {
        disabled: snapshot.canDeferPreview !== true,
      })
      if (snapshot.canRegenerate) return [secondary, regenerate()]
      if (snapshot.canEdit === false) return [secondary, button('edit', 'organize.run.edit', () => service?.claimEditor?.(), {
        ...primary, disabled: snapshot.canClaimEditor === false,
      })]
      return [secondary, button('apply', 'organize.apply', () => service?.apply?.(), {
        ...primary, disabled: snapshot.canApply !== true,
      })]
    }
    case 'done':
      return [
        button('undo', 'organize.done.undo', () => service?.undo?.(), { disabled: snapshot.undo?.available !== true }),
        button('close', 'organize.done.finish', close, {
          ...primary, disabled: snapshot.undoOutcome === 'pending' || snapshot.undo?.reason === 'pending',
        }),
      ]
    default:
      if (snapshot.run?.state === 'ready') {
        return [button('cancel', 'organize.run.detach', close, { primary: !snapshot.canRegenerate }),
          ...(snapshot.canRegenerate ? [regenerate()] : [])]
      }
      if (snapshot.canAdjust && !snapshot.localSetup) {
        return [button('close', 'organize.dialog.close', close), button('adjust', 'organize.failed.adjust', adjust, primary)]
      }
      if (snapshot.canAdjust) {
        return [button('adjust', 'organize.failed.adjust', adjust),
          snapshot.canRegenerate ? regenerate() : button('retry', 'organize.failed.retry', start, startStyle)]
      }
      return [button('close', 'organize.dialog.close', close, primary)]
  }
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
  const [activeTab, setActiveTab] = useState('preview')
  const focusedOnce = useRef(false)
  const contentRef = useRef(null)
  const previewPanelRef = useRef(null)
  const detachPrompt = snapshot.cancelPrompt === 'detach'
  const firstUse = snapshot.state === 'idle' && snapshot.editable && snapshot.firstUse
  const cancelling = snapshot.state === 'running' && snapshot.run?.state === 'cancelling'
  const stopping = Boolean(snapshot.stopPending || cancelling)
  const updatedAt = snapshot.run?.updatedAt
  const updated = Number.isFinite(updatedAt) ? runtime?.formatAbsoluteTime?.(updatedAt) : null
  useLayoutEffect(() => {
    if (contentRef.current) contentRef.current.scrollTop = 0
    const layout = contentRef.current?.parentElement
    if (layout) layout.scrollTop = 0
  }, [snapshot.state, firstUse, snapshot.cancelPrompt, activeTab])
  useLayoutEffect(() => {
    if (snapshot.state !== 'ready') setActiveTab('preview')
  }, [snapshot.state])
  useLayoutEffect(() => {
    const element = frameProps?.ref.current
    if (!element || !focusedOnce.current) {
      focusedOnce.current = true
      return
    }
    const active = element.ownerDocument.activeElement
    if (!element.contains(active) || active.matches?.(':disabled') || !active.getClientRects().length) {
      element.querySelector('.dsg-dialog-titlebar')?.focus({ preventScroll: true })
    }
  })
  const handlers = {
    setMode: (value) => service?.setMode?.(value),
    setModel: (provider, model) => service?.setModel?.(provider, model),
    setReasoningEffort: (effort) => service?.setReasoningEffort?.(effort),
    refreshModels: () => service?.refreshModels?.({ restorePreferred: !snapshot.localSetup }),
    refreshCandidates: () => service?.refreshCandidates?.(),
    selectCandidates: (all) => service?.selectCandidates?.(all),
    setCandidateQuery: (query) => service?.setCandidateQuery?.(query),
    toggleCandidate: (id, checked) => service?.toggleCandidate?.(id, checked),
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
    : snapshot.error != null && snapshot.state !== 'ready' && snapshot.state !== 'apply-unknown'
  const stageProps = { t, phase, failed }
  let previewPanel
  let body = []
  if (hideRun && snapshot.state !== 'applying') {
    body = []
  } else if (firstUse) {
    body = [h(FirstUse, { key: 'first', t })]
  } else if (snapshot.state === 'idle' && snapshot.viewOnly) {
    body = [h('div', { key: 'missing', class: 'dsg-organize-body' }, t('organize.run.missing'))]
  } else if (snapshot.state === 'idle') {
    body = [...(snapshot.editable ? SetupFields({ t, snapshot, handlers }) : []), ...IdleDetails({ t, snapshot })]
  } else if (snapshot.state === 'estimating') {
    body = [StageBar(stageProps), ...RunningBody({ t, snapshot, phase })]
  } else if (snapshot.state === 'confirming') {
    body = ConfirmingBody({ t, snapshot })
  } else if (snapshot.state === 'retry-admission') {
    body = [h('div', { key: 'retry', class: 'dsg-organize-body', role: 'status' }, t('organize.run.retryBody'))]
  } else if (snapshot.state === 'running' || snapshot.state === 'checking') {
    if (!snapshot.statusError || snapshot.run) body = [StageBar(stageProps), ...RunningBody({ t, snapshot, phase })]
  } else if (snapshot.state === 'apply-unknown') {
    body = [StageBar(stageProps), h(ApplyUnknownNotice, { key: 'unknown', t, snapshot, service })]
  } else if (snapshot.state === 'ready') {
    const stale = snapshot.preview?.warnings.some(({ key }) => key === 'organize.warning.revision')
    previewPanel = h(
      'div',
      {
        key: 'preview-panel',
        ref: previewPanelRef,
        class: 'dsg-organize-tabpanel',
        role: 'tabpanel',
        id: 'dsg-organize-panel-preview',
        'aria-labelledby': 'dsg-organize-tab-preview',
        hidden: detachPrompt || activeTab !== 'preview',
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
      }, h(OrganizePreview, { key: 'preview', store, t, snapshot, handlers })),
    )
    body = [
      snapshot.applyUnknown ? h(ApplyUnknownNotice, { key: 'unknown', t, snapshot, service })
        : h(ErrorBlock, { key: 'error', t, error: resultReadFailed(snapshot.error) ? null : snapshot.error }),
      stale && !snapshot.applyUnknown && snapshot.error?.key !== 'organize.apply.stale' ? h(ErrorBlock, {
        key: 'stale', t, error: { key: 'organize.warning.revision' },
      }) : null,
      h(DraftNotice, { key: 'draft', t, snapshot, service }),
      h(OrganizeTabs, { key: 'tabs', t, activeTab, onSelect: setActiveTab }),
      previewPanel,
      h(
        'div',
        {
          key: 'output-panel',
          class: 'dsg-organize-tabpanel',
          role: 'tabpanel',
          id: 'dsg-organize-panel-output',
          'aria-labelledby': 'dsg-organize-tab-output',
          hidden: activeTab !== 'output',
          'data-testid': 'session-groups-organize-panel-output',
        },
        h(ModelOutput, { t, snapshot, phase }),
      ),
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
    body = DoneBody({ t, snapshot, service })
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
