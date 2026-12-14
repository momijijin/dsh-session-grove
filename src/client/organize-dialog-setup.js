/** Setup, candidate-tree, model picker, and estimate-confirmation subviews for the smart-organize modal. */
import { createElement, useState } from 'react'
import { MAX_ORGANIZE_CONCURRENCY, ORGANIZE_DEFAULT_CONCURRENCY, QUICK_BATCH_SIZE } from '../core/organize-limits.js'
import { UNGROUPED_NODE_KEY, buildCandidateTree, filterCandidateTree, groupCheckState } from '../core/organize-tree.js'
import { computeVirtualWindow } from '../core/virtual-list.js'
import { renderGlyph } from './icons.js'

const h = createElement

const CANDIDATE_VIRTUAL_THRESHOLD = 80
const CANDIDATE_ROW_HEIGHT = 36
const CANDIDATE_DEFAULT_VIEWPORT = 320

const PRESET_OPTIONS = Object.freeze([
  ['project-stage', 'organize.logic.preset.projectStage'],
  ['work-item', 'organize.logic.preset.workItem'],
  ['topic', 'organize.logic.preset.topic'],
  ['time', 'organize.logic.preset.time'],
  ['existing-only', 'organize.logic.preset.existingOnly'],
])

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
      h('textarea', {
        class: 'dsg-dialog-input dsg-organize-logic-text',
        'data-testid': 'session-groups-organize-logic-text',
        'aria-label': t('organize.logic.placeholder'),
        placeholder: t('organize.logic.placeholder'),
        rows: 3,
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

const collectTreeKeys = (tree) => {
  const keys = []
  if (tree.ungrouped) keys.push(tree.ungrouped.key)
  const visit = (nodes) => {
    for (const node of nodes) {
      keys.push(node.key)
      visit(node.children)
    }
  }
  visit(tree.groups ?? [])
  return keys
}

const flattenCandidateRows = (filtered, isNodeExpanded) => {
  const rows = []
  const visit = (node, depth) => {
    const expanded = isNodeExpanded(node.key)
    rows.push({ kind: 'group', key: `tree-${node.key}`, node, depth, expanded })
    if (!expanded) return
    for (const child of node.children) visit(child, depth + 1)
    for (const session of node.directSessions) {
      rows.push({ kind: 'session', key: session.id, session, groupKey: node.key, depth })
    }
  }
  if (filtered.ungrouped) visit(filtered.ungrouped, 0)
  for (const group of filtered.groups ?? []) visit(group, 0)
  return rows
}

const VirtualizedCandidateList = ({ rows, renderRow }) => {
  const [scrollState, setScrollState] = useState(() => ({ scrollTop: 0, viewportHeight: CANDIDATE_DEFAULT_VIEWPORT }))
  const win = computeVirtualWindow({
    scrollTop: scrollState.scrollTop,
    viewportHeight: scrollState.viewportHeight,
    rowCount: rows.length,
    rowHeight: CANDIDATE_ROW_HEIGHT,
    gap: 0,
    overscan: 8,
  })
  const onScroll = (event) => {
    const target = event?.currentTarget
    if (!target) return
    const nextTop = target.scrollTop ?? 0
    const nextHeight = target.clientHeight > 0 ? target.clientHeight : scrollState.viewportHeight
    if (nextTop !== scrollState.scrollTop || nextHeight !== scrollState.viewportHeight) {
      setScrollState({ scrollTop: nextTop, viewportHeight: nextHeight })
    }
  }
  return h('div', {
    class: 'dsg-organize-candidate-list',
    'data-testid': 'session-groups-organize-candidate-list',
    'data-virtualized': 'true',
    onScroll,
  },
    win.topPad > 0 ? h('div', {
      key: 'spacer-top',
      class: 'dsg-virtual-spacer',
      'data-testid': 'session-groups-organize-candidates-spacer-top',
      'aria-hidden': 'true',
      style: { height: `${win.topPad}px`, flexShrink: 0 },
    }) : null,
    ...rows.slice(win.start, win.end).map(renderRow),
    win.bottomPad > 0 ? h('div', {
      key: 'spacer-bottom',
      class: 'dsg-virtual-spacer',
      'data-testid': 'session-groups-organize-candidates-spacer-bottom',
      'aria-hidden': 'true',
      style: { height: `${win.bottomPad}px`, flexShrink: 0 },
    }) : null,
  )
}

const CandidateList = ({ rows, query = '', selected, t, handlers, onToggleNode }) => {
  const virtualized = rows.length > CANDIDATE_VIRTUAL_THRESHOLD

  const renderRow = (row) => {
    if (row.kind === 'group') {
      const { node, depth, expanded } = row
      const isUngrouped = node.key === UNGROUPED_NODE_KEY
      const label = isUngrouped ? t('organize.candidates.ungrouped') : node.name
      const check = groupCheckState(node, selected)
      return h('div', {
        key: row.key,
        class: 'dsg-organize-tree-row',
        'data-group-key': node.key,
        'data-depth': depth,
        'data-expanded': expanded ? 'true' : 'false',
        style: depth > 0 ? { '--dsg-tree-depth': depth } : undefined,
      },
        h('button', {
          type: 'button',
          class: 'dsg-organize-tree-toggle',
          'data-testid': 'session-groups-organize-tree-toggle',
          'data-group-key': node.key,
          'aria-expanded': expanded ? 'true' : 'false',
          'aria-label': label,
          onClick: () => onToggleNode?.(node.key, expanded),
        }, renderGlyph(h, expanded ? 'chevronDown' : 'chevronRight', 12)),
        h('label', { class: 'dsg-organize-tree-check' },
          h('input', {
            type: 'checkbox',
            checked: check.state === 'checked',
            'aria-checked': check.state === 'indeterminate' ? 'mixed' : (check.state === 'checked' ? 'true' : 'false'),
            'aria-label': label,
            'data-testid': 'session-groups-organize-tree-group-check',
            'data-group-key': node.key,
            'data-check-state': check.state,
            ref: (input) => { if (input) input.indeterminate = check.state === 'indeterminate' },
            onChange: () => handlers.toggleCandidateGroup?.(node.key),
          }),
          h('span', { class: 'dsg-organize-tree-name', dir: 'auto', title: label }, label),
        ),
        h('span', { class: 'dsg-organize-tree-badge', 'data-testid': 'session-groups-organize-tree-count' },
          `${check.selected}/${check.total}`),
      )
    }
    const { session: { id, title, cwd }, groupKey, depth } = row
    return h('label', {
      key: row.key,
      class: 'dsg-organize-candidate',
      'data-group-key': groupKey,
      'data-depth': depth,
      style: depth > 0 ? { '--dsg-tree-depth': depth } : undefined,
    },
      h('input', {
        type: 'checkbox', value: id, checked: selected.has(id), 'data-testid': 'session-groups-organize-candidate',
        onChange: (event) => handlers.toggleCandidate(id, event.target.checked),
      }),
      h('span', null,
        h('span', { dir: 'auto' }, title?.trim() || t('session.untitled')),
        cwd ? h('span', { class: 'dsg-organize-hint', dir: 'auto' }, cwd) : null,
      ),
    )
  }

  if (!virtualized) {
    return h('div', {
      class: 'dsg-organize-candidate-list',
      'data-testid': 'session-groups-organize-candidate-list',
      'data-virtualized': 'false',
    }, ...rows.map(renderRow))
  }

  return h(VirtualizedCandidateList, { key: `virt:${query}`, rows, renderRow })
}

const CandidateFields = ({ t, picker, handlers, treeExpanded = {}, onToggleNode, onSetTreeExpanded }) => {
  const state = picker.state
  const items = Array.isArray(picker.items) ? picker.items : []
  const groups = Array.isArray(picker.groups) ? picker.groups : []
  const query = typeof picker.query === 'string' ? picker.query : ''
  const visibleItems = Array.isArray(picker.visibleItems) ? picker.visibleItems : []
  const matchCount = Number.isInteger(picker.matchCount) ? picker.matchCount : visibleItems.length
  const selectedIds = Array.isArray(picker.selectedIds) ? picker.selectedIds : []
  const selectedCount = Number.isInteger(picker.selectedCount) ? picker.selectedCount : selectedIds.length
  const missing = picker.missing === true
  const selected = new Set(selectedIds)
  const ready = state === 'ready'
  const filtered = picker.filteredCandidateTree ?? filterCandidateTree(buildCandidateTree(items, groups), query)
  const hasQuery = query.trim() !== ''
  const allGroupKeys = collectTreeKeys(filtered)
  const isNodeExpanded = (key) => Object.hasOwn(treeExpanded, key)
    ? treeExpanded[key] === true
    : (hasQuery ? filtered.autoExpandKeys.has(key) : key === UNGROUPED_NODE_KEY)
  const allExpanded = allGroupKeys.length > 0 && allGroupKeys.every((key) => isNodeExpanded(key))
  const ungroupedCount = Number.isInteger(picker.ungroupedCount)
    ? picker.ungroupedCount
    : items.filter((row) => (row?.groupId ?? null) === null).length
  const ungroupedSelectedCount = Number.isInteger(picker.ungroupedSelectedCount)
    ? picker.ungroupedSelectedCount
    : selectedIds.filter((id) => (items.find((row) => row.id === id)?.groupId ?? null) === null).length
  const groupedSelectedCount = Number.isInteger(picker.groupedSelectedCount)
    ? picker.groupedSelectedCount
    : Math.max(0, selectedCount - ungroupedSelectedCount)
  const hasGroupedCandidates = items.some((row) => (row?.groupId ?? null) !== null)
  const hasMatchedSelection = hasQuery && visibleItems.some(({ id }) => selected.has(id))
  const candidateAction = (label, id, onClick, disabled) => h('button', {
    type: 'button', class: 'dsg-dialog-cancel', 'data-testid': `session-groups-organize-candidates-${id}`, onClick, disabled,
  }, t(label))
  const flatRows = ready ? flattenCandidateRows(filtered, isNodeExpanded) : []

  return h('fieldset', { class: 'dsg-organize-editor', 'data-testid': 'session-groups-organize-candidates' },
    h('legend', { class: 'dsg-organize-label' }, t('organize.candidates.select')),
    h('input', {
      type: 'search', class: 'dsg-dialog-input', dir: 'auto',
      'data-testid': 'session-groups-organize-candidates-search',
      'aria-label': t('organize.candidates.search'),
      placeholder: t('organize.candidates.search'),
      value: query,
      onChange: (event) => {
        onSetTreeExpanded?.({})
        handlers.setCandidateQuery(event.target.value)
      },
    }),
    h('div', { class: 'dsg-organize-candidate-actions' },
      candidateAction('organize.candidates.onlyUngrouped', 'ungrouped', () => handlers.selectUngrouped?.(),
        !ready || ungroupedCount === 0),
      candidateAction('organize.candidates.selectAll', 'all', () => handlers.selectCandidates(true),
        !ready || visibleItems.length === 0 || visibleItems.every(({ id }) => selected.has(id))),
      candidateAction(
        hasQuery ? 'organize.candidates.deselectMatched' : 'organize.candidates.clear',
        'clear',
        () => handlers.selectCandidates(false),
        hasQuery ? (!ready || !hasMatchedSelection) : selectedCount === 0,
      ),
      candidateAction(allExpanded ? 'organize.candidates.collapseAll' : 'organize.candidates.expandAll', 'expand-all',
        () => onSetTreeExpanded?.(Object.fromEntries(allGroupKeys.map((key) => [key, !allExpanded]))),
        !ready || allGroupKeys.length === 0),
      candidateAction('organize.candidates.refresh', 'refresh', handlers.refreshCandidates, state === 'loading'),
    ),
    state === 'error' ? h('div', { class: 'dsg-organize-hint', role: 'alert' }, t('organize.candidates.loadError')) :
      h('div', { class: 'dsg-organize-candidate-counts dsg-organize-hint', role: 'status' },
        h('span', { 'data-testid': 'session-groups-organize-candidates-count' },
          ready
            ? (hasGroupedCandidates
                ? t('organize.candidates.breakdown', {
                    selected: selectedCount,
                    total: items.length,
                    ungrouped: ungroupedSelectedCount,
                    grouped: groupedSelectedCount,
                  })
                : t('organize.candidates.selected', { selected: selectedCount, total: items.length }))
            : t('organize.candidates.loading')),
        ready ? h('span', { 'data-testid': 'session-groups-organize-candidates-matches' },
          t('organize.candidates.matches', { count: matchCount })) : null,
      ),
    ready && (hasGroupedCandidates || groups.length > 0)
      ? h('div', { class: 'dsg-organize-hint', 'data-testid': 'session-groups-organize-archived-hint' },
          t('organize.candidates.archivedExcludedHint'))
      : null,
    ready && missing ? h('div', { class: 'dsg-organize-hint', role: 'alert' }, t('organize.candidates.adjust')) : null,
    ready && visibleItems.length > 0 && flatRows.length > 0
      ? h(CandidateList, { rows: flatRows, query, selected, t, handlers, onToggleNode })
      : ready && hasQuery
        ? h('div', {
            class: 'dsg-organize-candidate-empty',
            role: 'status',
            'data-testid': 'session-groups-organize-candidates-empty-search',
          },
            h('span', { class: 'dsg-organize-hint' }, t('organize.candidates.noMatches')),
            h('button', {
              type: 'button',
              class: 'dsg-dialog-cancel dsg-organize-inline-action',
              'data-testid': 'session-groups-organize-candidates-clear-search',
              onClick: () => {
                onSetTreeExpanded?.({})
                handlers.setCandidateQuery?.('')
              },
            }, t('organize.candidates.clearSearch')),
          )
        : null,
  )
}

const SetupFields = ({ t, snapshot, handlers, treeExpanded, onToggleNode, onSetTreeExpanded, disabled = false }) => {
  const configFields = [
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
    h(LogicField, { key: 'logic', t, snapshot, onLogic: handlers.setLogic }),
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
  ]
  const content = snapshot.candidatePicker
    ? h('div', { class: 'dsg-organize-workbench', 'data-testid': 'session-groups-organize-workbench' },
        h('div', { class: 'dsg-organize-pane dsg-organize-pane-scope' },
          CandidateFields({ t, picker: snapshot.candidatePicker, handlers, treeExpanded, onToggleNode, onSetTreeExpanded }),
        ),
        h('div', { class: 'dsg-organize-pane dsg-organize-pane-config' }, ...configFields),
      )
    : h('div', { class: 'dsg-organize-pane dsg-organize-pane-config' }, ...configFields)
  return [
    h('fieldset', {
      key: 'setup-fieldset',
      class: 'dsg-organize-editor dsg-organize-setup-fieldset',
      'data-testid': 'session-groups-organize-setup',
      disabled,
    }, content),
  ]
}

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
    {
      key: 'confirm-bar',
      class: 'dsg-organize-confirm-bar',
      'data-testid': 'session-groups-organize-confirm-bar',
      'data-over-limit': snapshot.confirm?.overLimit ? 'true' : 'false',
    },
    h(
      'div',
      { class: 'dsg-organize-title' },
      t(snapshot.confirm?.overLimit ? 'organize.estimate.overLimitTitle' : snapshot.confirm?.deep ? 'organize.mode.deep' : 'organize.mode.quick'),
    ),
    snapshot.confirm?.overLimit ? h('div', { class: 'dsg-organize-body' },
      t(snapshot.confirm.deep ? 'organize.mode.deep' : 'organize.mode.quick')) : null,
    Number.isInteger(snapshot.confirm?.selectedCount) && Number.isInteger(snapshot.confirm?.candidateCount)
      ? h('div', { class: 'dsg-organize-counts', 'data-testid': 'session-groups-organize-confirm-count' },
        t('organize.confirm.counts', { selected: snapshot.confirm.selectedCount, total: snapshot.confirm.candidateCount }))
      : null,
    h(ConfirmModel, { t, model: snapshot.model, picker: snapshot.modelPicker }),
    snapshot.confirm?.deep
      ? h('div', { class: 'dsg-organize-body' }, t('organize.mode.deepConfirmBody'))
      : null,
    snapshot.confirm?.overLimit
      ? h('div', { class: 'dsg-organize-body' }, t('organize.estimate.overLimitBody'))
      : null,
    snapshot.estimate
      ? h('div', { class: 'dsg-organize-estimate', 'data-testid': 'session-groups-organize-estimate' }, estimateText(t, snapshot.estimate))
      : null,
    ...(CountsBlock({ t, counts: snapshot.counts, showTotal: false }) ?? []),
    h('div', { class: 'dsg-organize-hint' }, t('organize.confirm.inlineHint')),
  ),
]

export {
  CountsBlock,
  ErrorBlock,
  FirstUse,
  IdleDetails,
  SetupFields,
  ConfirmingBody,
  estimateText,
  modelInPicker,
  modelLabel,
}
