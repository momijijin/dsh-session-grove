/**
 * Smart-organize modal (spec §3.6/§3.8/§3.10-§3.14).
 *
 * Self-contained full-screen dialog: the backdrop blocks the whole groups view
 * while a run is open (the "全界面锁" of spec §3.12) and the dialog has no
 * drag/resize affordances. It reads the controller snapshot through
 * `useSyncExternalStore` so a controller publish re-renders only this modal.
 *
 * Every state of the machine gets one body block; all mutations go through the
 * controller handlers, never through local component state, so the UI runtime
 * tests can call the pure views directly.
 */
import { createElement, useCallback, useEffect, useState, useSyncExternalStore } from 'react'
import { clientRuntime as rt } from '../adapters/client-runtime.js'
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
  preview: { groups: [], existing: [], pending: [], warnings: [], empty: false, logicUsed: '', limitHint: false },
  applied: [],
  skipped: [],
  error: null,
  undo: { available: false, reason: null },
  cancelPrompt: false,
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

const CountsBlock = ({ t, counts }) => {
  if (!counts) return null
  const rows = [h('div', { key: 'count', class: 'dsg-organize-counts' }, countsText(t, counts))]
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

const LogicField = ({ t, snapshot, editable, onLogic }) =>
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
            disabled: !editable,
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
        disabled: !editable,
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

const FirstUse = ({ t, snapshot, onAck }) =>
  h(
    'div',
    { class: 'dsg-organize-first', 'data-testid': 'session-groups-organize-first' },
    h('div', { class: 'dsg-organize-title' }, t('organize.first.title')),
    snapshot.model == null && snapshot.modelPicker ? null : h(
      'div',
      { class: 'dsg-organize-body' },
      t('organize.first.body', { model: modelLabel(snapshot.model) }),
    ),
    h('div', { class: 'dsg-organize-body' }, t('organize.first.scopeQuick')),
    h('div', { class: 'dsg-organize-body' }, t('organize.first.scopeDeep')),
    h(
      'button',
      {
        type: 'button',
        class: 'dsg-dialog-confirm',
        'data-testid': 'session-groups-organize-first-ack',
        onClick: () => onAck?.(),
      },
      t('organize.first.ack'),
    ),
  )

const modelKey = (provider, model) => JSON.stringify([provider, model])

const modelRequired = (snapshot) => snapshot.modelPicker != null &&
  (snapshot.modelPicker.state !== 'ready' || snapshot.modelSelection == null)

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
  const selected = picker.groups.find((group) => group.id === selection?.provider)?.models.find((model) => model.id === selection?.model)
  const reasoning = selected?.reasoning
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
      value: selection?.reasoningEffort ?? reasoning.defaultEffort ?? '',
      options: [
        ...(reasoning.defaultEffort === undefined ? [h('option', { key: 'default', value: '' }, t('organize.model.providerDefault'))] : []),
        ...reasoning.efforts.map((effort) => h('option', { key: effort.id, value: effort.id }, effort.name)),
      ],
      onChange: (event) => handlers.setReasoningEffort(event.target.value),
    }),
  )
}

const IdleBody = ({ t, snapshot, editable, handlers }) => [
  h(ModelField, { key: 'model', t, snapshot, handlers }),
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
  h(LogicField, { key: 'logic', t, snapshot, editable, onLogic: handlers?.setLogic }),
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

const ConfirmingBody = ({ t, snapshot }) => [
  // Only an over-limit run gets the "Large run" heading; a plain deep run keeps
  // the deep-mode title already used by its card (no new key).
  h(
    'div',
    { key: 'title', class: 'dsg-organize-title' },
    t(snapshot.confirm?.overLimit ? 'organize.estimate.overLimitTitle' : snapshot.confirm?.deep ? 'organize.mode.deep' : 'organize.start'),
  ),
  snapshot.model == null ? null : h('div', { key: 'model', class: 'dsg-organize-body' },
    t(snapshot.model.reasoningEffort === undefined ? 'organize.run.model' : 'organize.run.modelEffort', {
      model: modelLabel(snapshot.model), effort: snapshot.model.reasoningEffort,
    }),
  ),
  snapshot.confirm?.deep
    ? h('div', { key: 'deep', class: 'dsg-organize-body' }, t('organize.mode.deepConfirmBody'))
    : null,
  snapshot.confirm?.overLimit
    ? h('div', { key: 'over', class: 'dsg-organize-body' }, t('organize.estimate.overLimitBody'))
    : null,
  snapshot.estimate
    ? h('div', { key: 'estimate', class: 'dsg-organize-estimate' }, estimateText(t, snapshot.estimate))
    : null,
  ...(CountsBlock({ t, counts: snapshot.counts }) ?? []),
]

const RUN_STAGE_KEYS = Object.freeze({
  accepted: 'organize.run.accepted',
  preflight: 'organize.run.preflight',
  scan: 'organize.progress.scan',
  summary: 'organize.run.summary',
  quick: 'organize.run.quick',
  cluster: 'organize.run.cluster',
  validate: 'organize.run.validate',
  preview: 'organize.run.preview',
})

const TERMINAL_KEYS = Object.freeze({
  interrupted: 'organize.run.interrupted',
  cancelled: 'organize.run.cancelled',
  closed: 'organize.run.closed',
  expired: 'organize.run.expired',
  empty: 'organize.candidates.empty',
  missing: 'organize.run.missing',
})
const progressStage = (snapshot) => snapshot.run?.stage ?? (snapshot.state === 'estimating' ? 'scan' : 'accepted')
const progressTitle = (snapshot) => {
  if (snapshot.state === 'checking' || (snapshot.state === 'running' && !snapshot.run)) return 'organize.run.checking'
  if (snapshot.run?.state === 'cancelling') return 'organize.run.cancelling'
  return RUN_STAGE_KEYS[progressStage(snapshot)] ?? 'organize.starting'
}

const progressDetails = ({ t, snapshot, elapsedSeconds }) => {
  const progress = snapshot.run?.progress
  const tally = ['summary', 'quick', 'cluster'].includes(snapshot.run?.stage)
  return [
    Number.isInteger(progress?.total) ? h('span', { key: 'processed' }, t('organize.run.processed', {
      processed: progress.processed, total: progress.total,
    })) : null,
    progress && tally ? h('span', { key: 'tally' }, t('organize.run.tally', {
      succeeded: progress.succeeded, skipped: progress.skipped, retrying: progress.retrying,
    })) : null,
    elapsedSeconds == null ? null : h('span', { key: 'elapsed' }, t('organize.elapsed', { seconds: elapsedSeconds })),
  ]
}

const RunningBody = ({ t, snapshot, elapsedSeconds = null }) => [
  h('div', {
    key: 'progress', class: 'dsg-organize-progress-card', 'data-testid': 'session-groups-organize-progress',
    'data-stage': progressStage(snapshot),
  },
    h('div', { class: 'dsg-organize-progress-main' },
      h('div', { class: 'dsg-organize-progress-indicator' }, h(StatusSpinner)),
      h('div', { class: 'dsg-organize-progress-copy' },
        h('div', { class: 'dsg-organize-progress-title', role: 'status' }, t(progressTitle(snapshot))),
        h('div', { class: 'dsg-organize-progress-meta' }, ...progressDetails({ t, snapshot, elapsedSeconds })),
      ),
    ),
    snapshot.estimate ? h('div', { class: 'dsg-organize-progress-meta' }, estimateText(t, snapshot.estimate)) : null,
    ...(CountsBlock({ t, counts: snapshot.counts }) ?? []),
  ),
  h(ErrorBlock, { key: 'error', t, error: snapshot.error }),
]

const DoneBody = ({ t, snapshot }) => [
  h('div', { key: 'title', class: 'dsg-organize-title' }, t('organize.done.title')),
  h(
    'div',
    { key: 'summary', class: 'dsg-organize-body', 'data-testid': 'session-groups-organize-done' },
    t('organize.done.summary', { n: snapshot.applied.length }),
  ),
  snapshot.estimate
    ? h(
        'div',
        { key: 'estimate', class: 'dsg-organize-estimate', 'data-testid': 'session-groups-organize-estimate' },
        estimateText(t, snapshot.estimate),
      )
    : null,
  ...(Array.isArray(snapshot.skipped) && snapshot.skipped.length > 0
    ? [
        h(
          'div',
          { key: 'skipped', class: 'dsg-organize-skipped' },
          ...snapshot.skipped.map((entry) =>
            h(
              'div',
              { key: entry.sessionId, class: 'dsg-organize-skipped-row' },
              t('organize.apply.skipped', { reason: entry.reason ?? '' }),
            ),
          ),
        ),
      ]
    : []),
]

const FailedBody = ({ t, snapshot }) => {
  const error = snapshot.error ?? {}
  const code = typeof error.code === 'string' && error.code !== '' ? error.code : 'organize-failed'
  const reason = typeof error.params?.reason === 'string' && error.params.reason !== '' ? error.params.reason : null
  const truncated = error.params?.truncated === true
  const detail = [code, reason, truncated ? 'truncated' : null].filter(Boolean).join(' / ')
  const elapsedSeconds = Number.isFinite(error.elapsedMs) ? Math.max(0, Math.floor(error.elapsedMs / 1000)) : null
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

const CancelPrompt = ({ t, action }) => [
  h('div', { key: 'title', class: 'dsg-organize-title' }, t(action === 'release' ? 'organize.run.release' : 'organize.cancel.title')),
  h('div', { key: 'body', class: 'dsg-organize-body' }, t(action === 'release' ? 'organize.run.releaseBody' : 'organize.cancel.body')),
]

const STAGES = Object.freeze([
  ['scan', 'organize.stage.scan'],
  ['model', 'organize.stage.model'],
  ['preview', 'organize.preview.title'],
  ['apply', 'organize.apply'],
])

const STAGE_BY_STATE = Object.freeze({
  estimating: 0,
  running: 1,
  ready: 2,
  applying: 3,
})

const STAGE_INDEX = Object.freeze({
  scan: 0,
  model: 1,
  preview: 2,
  apply: 3,
})

const StageBar = ({ t, snapshot }) => {
  const failed = snapshot.error != null && snapshot.state !== 'ready'
  const stage = failed ? snapshot.error?.stage : snapshot.run?.stage
  const active = (snapshot.state === 'applying' ? 3 : undefined) ?? STAGE_INDEX[stage] ??
    (stage && stage in RUN_STAGE_KEYS ? (stage === 'accepted' || stage === 'preflight' ? 0 : 1)
      : failed ? 1 : STAGE_BY_STATE[snapshot.state])
  if (active === undefined) return null
  return h(
    'div',
    {
      class: 'dsg-organize-stages',
      role: 'list',
      'data-testid': 'session-groups-organize-stages',
      'data-stage': stage ?? STAGES[active][0],
      'data-failed': failed ? 'true' : 'false',
    },
    ...STAGES.map(([key, labelKey], index) => {
      const stage = failed
        ? index < active
          ? 'done'
          : index === active
            ? 'failed'
            : 'pending'
        : index < active
          ? 'done'
          : index === active
            ? 'active'
            : 'pending'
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
          { class: 'dsg-organize-output-section' },
          h('div', { class: 'dsg-organize-output-heading' }, t('organize.estimate.tokens', { count: snapshot.estimate.totalTokens ?? 0 })),
          h('div', { class: 'dsg-organize-output-note' }, estimateText(t, snapshot.estimate)),
        )
      : null,
  )
}

const actionsFor = ({ t, snapshot, service }) => {
  const buttons = []
  const button = (key, label, testId, onClick, options = {}) =>
    h(
      'button',
      {
        key,
        type: 'button',
        class: options.className ?? 'dsg-dialog-cancel',
        'data-testid': testId,
        disabled: options.disabled === true,
        onClick,
      },
      label,
    )
  const confirmStyle = { className: 'dsg-dialog-confirm' }
  const close = () => service?.requestClose?.()
  if (snapshot.cancelPrompt) {
    return [
      button('dismiss', t('organize.cancel.keep'), 'session-groups-organize-cancel-dismiss', () => service?.dismissCancel?.()),
      button('confirm-cancel', t(snapshot.cancelPrompt === 'release' ? 'organize.run.release' : 'organize.cancel.confirm'),
        'session-groups-organize-cancel-confirm', () => service?.confirmCancel?.(), confirmStyle),
    ]
  }
  if (snapshot.state === 'applying') {
    return [button('applying', t('organize.applying'), 'session-groups-organize-applying', null, { ...confirmStyle, disabled: true })]
  }
  const showingRun = ['running', 'ready', 'checking'].includes(snapshot.state)
  buttons.push(button('close', t(showingRun ? 'organize.run.detach' : 'dialog.cancel'),
    showingRun || ['idle', 'estimating', 'confirming'].includes(snapshot.state) ? 'session-groups-organize-cancel' : 'session-groups-organize-close', close))
  if (snapshot.stopAction) {
    buttons.push(button('stop', t(snapshot.stopAction === 'release' ? 'organize.run.release' : 'organize.run.stop'),
      'session-groups-organize-stop', () => service?.requestStop?.()))
  }
  switch (snapshot.state) {
    case 'idle':
      if (!snapshot.viewOnly) {
        buttons.push(button('start', t('organize.start'), 'session-groups-organize-start', () => service?.start?.(), {
          ...confirmStyle, disabled: snapshot.canStart === false || snapshot.firstUse === true || snapshot.entry?.disabled === true || modelRequired(snapshot),
        }))
      }
      break
    case 'confirming':
    case 'retry-admission':
      buttons.push(button('confirm', t(snapshot.state === 'confirming' ? 'organize.start' : 'organize.run.retryAdmission'),
        'session-groups-organize-confirm', () => service?.confirm?.(), confirmStyle))
      break
    case 'ready':
      if (snapshot.canEdit === false && !snapshot.applyUnknown) {
        buttons.push(button('edit', t('organize.run.edit'), 'session-groups-organize-edit', () => service?.claimEditor?.(), {
          disabled: snapshot.canClaimEditor === false,
        }))
      }
      buttons.push(button('apply', t('organize.apply'), 'session-groups-organize-apply', () => service?.apply?.(), {
        ...confirmStyle, disabled: snapshot.canApply !== true,
      }))
      break
    case 'done':
      buttons.push(button('undo', t('organize.done.undo'), 'session-groups-organize-undo', () => service?.undo?.(), {
        ...confirmStyle, disabled: snapshot.undo?.available !== true,
      }))
      break
    case 'failed': {
      if (snapshot.viewOnly || snapshot.canStart === false) break
      const stale = snapshot.error?.code === 'organize-stale' || snapshot.error?.code === 'organize-plan-expired'
      buttons.push(button('retry', t(stale ? 'organize.regenerate' : 'organize.failed.retry'),
        stale ? 'session-groups-organize-regenerate' : 'session-groups-organize-retry',
        () => stale ? service?.regenerate?.() : service?.start?.(), { ...confirmStyle, disabled: modelRequired(snapshot) }))
      break
    }
    default:
      if (snapshot.canStart) {
        buttons.push(button('restart', t('organize.start'), 'session-groups-organize-start', () => service?.start?.(), confirmStyle))
      }
  }
  return buttons
}

/**
 * Render the smart-organize modal.
 *
 * @param {{ store?: object, t?: Function, controller?: object }} props
 */
const OrganizeDialog = ({ store, t: tProp, controller } = {}) => {
  const runtime = rt()
  const service = controller ?? runtime?.organize ?? null
  const t = tProp ?? runtime?.t ?? ((key) => key)
  const subscribe = useCallback((listener) => service?.subscribe?.(listener) ?? (() => {}), [service])
  const getSnapshot = useCallback(() => service?.getSnapshot?.() ?? EMPTY_SNAPSHOT, [service])
  const snapshot = useSyncExternalStore(subscribe, getSnapshot) ?? EMPTY_SNAPSHOT
  const [activeTab, setActiveTab] = useState('preview')
  const [clock, setClock] = useState(() => Date.now())
  // The local estimate stopwatch is not host task or cluster elapsed time.
  const ticking = snapshot.state === 'estimating'
  useEffect(() => {
    if (!ticking || !Number.isFinite(snapshot.startedAt)) return undefined
    const timer = globalThis.setInterval(() => setClock(Date.now()), 1000)
    return () => globalThis.clearInterval(timer)
  }, [ticking, snapshot.startedAt])
  const elapsedSeconds = Number.isFinite(snapshot.startedAt)
    ? Math.max(0, Math.floor((clock - snapshot.startedAt) / 1000))
    : null
  const editable = ['idle', 'failed', 'missing'].includes(snapshot.state)
  const handlers = {
    setMode: (value) => service?.setMode?.(value),
    setModel: (provider, model) => service?.setModel?.(provider, model),
    setReasoningEffort: (effort) => service?.setReasoningEffort?.(effort),
    refreshModels: () => service?.refreshModels?.({ restorePreferred: snapshot.state === 'idle' }),
    setLogic: (value) => service?.setLogic?.(value),
    ackFirstUse: () => service?.ackFirstUse?.(),
    toggleItem: (sessionId) => service?.toggleItem?.(sessionId),
    toggleGroup: (key) => service?.toggleGroup?.(key),
    setTarget: (sessionId, target) => service?.setTarget?.(sessionId, target),
    renameGroup: (ref, name) => service?.renameGroup?.(ref, name),
    setParent: (ref, parentId) => service?.setParent?.(ref, parentId),
    mergeGroup: (ref, target) => service?.mergeGroup?.(ref, target),
    skipItem: (sessionId) => service?.skipItem?.(sessionId),
    allowChanged: (sessionId) => service?.allowChanged?.(sessionId),
  }
  let body = []
  if (snapshot.firstUse && snapshot.state === 'idle') {
    body = [FirstUse({ t, snapshot, onAck: () => service?.ackFirstUse?.() })]
  } else if (snapshot.state === 'idle' && snapshot.viewOnly) {
    body = [h('div', { key: 'missing', class: 'dsg-organize-body' }, t('organize.run.missing'))]
  } else if (snapshot.state === 'idle') {
    body = IdleBody({ t, snapshot, editable, handlers })
  } else if (snapshot.state === 'estimating') {
    body = [StageBar({ t, snapshot }), ...RunningBody({ t, snapshot, elapsedSeconds })]
  } else if (snapshot.state === 'confirming') {
    body = ConfirmingBody({ t, snapshot })
  } else if (snapshot.state === 'retry-admission') {
    body = [h('div', { key: 'retry', class: 'dsg-organize-body', role: 'status' }, t('organize.run.retryBody'))]
  } else if (snapshot.state === 'running' || snapshot.state === 'checking') {
    if (!snapshot.statusError || snapshot.run) body = [StageBar({ t, snapshot }), ...RunningBody({ t, snapshot })]
  } else if (snapshot.state === 'ready') {
    body = [
      StageBar({ t, snapshot }),
      h(ErrorBlock, { key: 'error', t, error: snapshot.applyUnknown ? { key: 'organize.apply.unknown' } : snapshot.error }),
      h(OrganizeTabs, { key: 'tabs', t, activeTab, onSelect: setActiveTab }),
      h(
        'div',
        {
          key: 'preview-panel',
          class: 'dsg-organize-tabpanel',
          role: 'tabpanel',
          id: 'dsg-organize-panel-preview',
          'aria-labelledby': 'dsg-organize-tab-preview',
          hidden: activeTab !== 'preview',
          'data-testid': 'session-groups-organize-panel-preview',
        },
        snapshot.estimate
          ? h(
              'div',
              { key: 'estimate', class: 'dsg-organize-estimate', 'data-testid': 'session-groups-organize-estimate' },
              estimateText(t, snapshot.estimate),
            )
          : null,
        h('fieldset', {
          class: 'dsg-organize-editor', 'data-testid': 'session-groups-organize-preview-editor', disabled: snapshot.canEdit === false,
        }, h(OrganizePreview, { key: 'preview', store, t, snapshot, handlers })),
      ),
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
        h(ModelOutput, { t, snapshot }),
      ),
    ]
  } else if (snapshot.state === 'applying') {
    body = [
      StageBar({ t, snapshot }),
      h(
        'div',
        { key: 'applying', class: 'dsg-organize-progress', 'data-testid': 'session-groups-organize-applying' },
        h(StatusSpinner),
        h('span', null, t('organize.applying')),
      ),
      ...(CountsBlock({ t, counts: snapshot.counts }) ?? []),
    ]
  } else if (snapshot.state === 'done') {
    body = DoneBody({ t, snapshot })
  } else if (snapshot.state === 'failed') {
    body = [StageBar({ t, snapshot }), ...FailedBody({ t, snapshot }),
      snapshot.viewOnly ? null : h(ModelField, { key: 'model', t, snapshot, handlers })]
  } else {
    body = [
      snapshot.run ? StageBar({ t, snapshot }) : null,
      h('div', { key: 'terminal', class: 'dsg-organize-body', role: 'status' }, t(TERMINAL_KEYS[snapshot.state] ?? 'organize.cancel')),
    ]
    if (snapshot.error) body.push(...FailedBody({ t, snapshot }))
    if (snapshot.firstUse && !snapshot.viewOnly) body.push(FirstUse({ t, snapshot, onAck: handlers.ackFirstUse }))
    else if (snapshot.state === 'missing' && !snapshot.viewOnly) body.push(...IdleBody({ t, snapshot, editable, handlers }))
  }
  if (snapshot.cancelPrompt) body = CancelPrompt({ t, action: snapshot.cancelPrompt })
  else {
    if (snapshot.statusError && snapshot.state !== 'done') {
      body.unshift(h('div', { key: 'status-error', class: 'dsg-organize-hint', role: 'alert',
        'data-testid': 'session-groups-organize-status-error', 'data-error-code': snapshot.statusError.code,
      }, t(snapshot.statusError.key)))
    } else if (snapshot.connection === 'reconnecting' && snapshot.state !== 'done') {
      body.unshift(h('div', { key: 'reconnect', class: 'dsg-organize-hint', role: 'status',
        'data-testid': 'session-groups-organize-reconnecting',
      }, t('organize.run.reconnecting')))
    }
    const updatedAt = snapshot.run?.updatedAt
    const updated = Number.isFinite(updatedAt) ? runtime?.formatAbsoluteTime?.(updatedAt) : null
    if (updated) body.push(h('div', {
      key: 'updated', class: 'dsg-organize-hint', 'data-testid': 'session-groups-organize-updated',
    }, t('organize.run.updated', { time: updated })))
    if (snapshot.usage) body.push(h(UsageBlock, { key: 'usage', t, usage: snapshot.usage }))
  }
  return h(
    'div',
    { class: 'dsg-dialog-backdrop dsg-organize-backdrop', 'data-testid': 'session-groups-organize-backdrop' },
    h(
      'div',
      {
        class: 'dsg-dialog dsg-organize-dialog',
        role: 'dialog',
        'aria-modal': 'true',
        'aria-labelledby': 'dsg-organize-title',
        tabindex: '-1',
        'data-testid': 'session-groups-organize',
        'data-state': snapshot.state,
        'data-run-state': snapshot.run?.state,
        'data-connection': snapshot.connection,
      },
      h(
        'div',
        { class: 'dsg-dialog-titlebar dsg-organize-titlebar' },
        h('div', { id: 'dsg-organize-title', class: 'dsg-dialog-title' }, t('organize.title')),
        h(
          'button',
          {
            type: 'button',
            class: 'dsg-organize-close',
            'data-testid': 'session-groups-organize-request-close',
            'aria-label': t('organize.run.detach'),
            disabled: snapshot.state === 'applying',
            onClick: () => service?.requestClose?.(),
          },
          renderGlyph(h, 'close', 14),
        ),
      ),
      h('div', { class: 'dsg-dialog-content dsg-organize-content' }, ...body),
      h('div', { class: 'dsg-dialog-actions dsg-organize-actions' }, ...actionsFor({ t, snapshot, service })),
    ),
  )
}

// Re-export form keeps the dead-export guard scoped to declaration lines.
export { OrganizeDialog }
