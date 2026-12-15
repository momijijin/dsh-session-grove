/**
 * Smart-organize preview view (spec §3.8/§3.10).
 *
 * Controller-driven React view (domain mutations live in the controller while
 * local UI state covers inline target-picker expansion, pending merge target
 * selection, and virtualized scroll windows; collapse/editing flags are
 * controlled by the parent dialog). Rows carry the pinned `data-*` contract
 * (`data-session-id`, `data-selected`, `data-pending`, `data-current`,
 * `data-running`, `data-single-session`) so the UI runtime tests and the
 * browser e2e can assert selection without parsing localized text.
 */
import { createElement, useCallback, useState } from 'react'
import { effectiveArchived } from '../shared/archive.js'
import { groupPath } from '../core/tree.js'
import { computeVirtualWindow } from '../core/virtual-list.js'
import { renderGlyph } from './icons.js'

const h = createElement

const PREVIEW_VIRTUAL_THRESHOLD = 80
const PREVIEW_ROW_HEIGHT = 56
const PREVIEW_DEFAULT_VIEWPORT = 440

const pathForGroup = (doc, groupId) => {
  if (!doc || !Array.isArray(doc.groups) || typeof groupId !== 'string' || groupId === '') return null
  return groupPath(doc, groupId) || doc.groups.find((group) => group?.id === groupId)?.name || groupId
}

const itemNeedsReview = (item) =>
  item.confidence === 'low' || item.pending === true || item.changed === true || item.blocked === true ||
  (Array.isArray(item.warnings) && item.warnings.length > 0)

const CONFIDENCE_KEYS = Object.freeze({
  high: 'organize.preview.confidence.high',
  medium: 'organize.preview.confidence.medium',
  low: 'organize.preview.confidence.low',
})

const WARNING_KEYS = Object.freeze({
  titleChanged: 'organize.warning.titleChanged',
  contentChanged: 'organize.warning.contentChanged',
  removed: 'organize.warning.removed',
  groupedElsewhere: 'organize.warning.groupedElsewhere',
})

/** Build `<select>` options for "change target": existing groups + new groups. */
const targetOptions = (store, preview, t) => {
  const options = []
  const doc = store?.doc
  if (doc && Array.isArray(doc.groups)) {
    for (const group of doc.groups) {
      if (!group || typeof group.id !== 'string') continue
      if (effectiveArchived(doc, group.id)) continue
      options.push({ value: `existing:${group.id}`, label: groupPath(doc, group.id) || group.name })
    }
  }
  for (const group of preview?.groups ?? []) {
    options.push({
      value: `new:${group.ref}`,
      label: t('organize.preview.newGroupName', { name: group.name }),
    })
  }
  return options
}

const targetValue = (target) => {
  if (!target) return ''
  if (target.kind === 'existing') return `existing:${target.id}`
  if (target.kind === 'new') return `new:${target.ref}`
  return ''
}

const decodeTarget = (value) => {
  if (typeof value !== 'string' || value === '') return null
  if (value.startsWith('existing:')) return { kind: 'existing', id: value.slice('existing:'.length) }
  if (value.startsWith('new:')) return { kind: 'new', ref: value.slice('new:'.length) }
  return null
}

const ItemBadges = ({ item, t }) =>
  h(
    'span',
    { class: 'dsg-organize-badges' },
    item.current
      ? h('span', { class: 'dsg-organize-badge', 'data-badge': 'current' }, t('organize.preview.current'))
      : null,
    item.running
      ? h('span', { class: 'dsg-organize-badge', 'data-badge': 'running' }, t('organize.preview.running'))
      : null,
  )

const ItemWarnings = ({ item, t, handlers }) => {
  const warnings = Array.isArray(item.warnings) ? item.warnings : []
  if (warnings.length === 0) return null
  const nodes = []
  for (const code of warnings) {
    const key = WARNING_KEYS[code]
    if (!key) continue
    nodes.push(h('span', { key: `w-${code}`, class: 'dsg-organize-item-warning' }, t(key)))
  }
  if (item.changed) {
    nodes.push(
      item.allowed
        ? h('span', { key: 'allowed', class: 'dsg-organize-item-allowed' }, t('organize.warning.allowed'))
        : h(
            'button',
            {
              key: 'allow',
              type: 'button',
              class: 'dsg-organize-link',
              'data-testid': 'session-groups-organize-allow',
              onClick: () => handlers?.allowChanged?.(item.sessionId),
            },
            t('organize.warning.allow'),
          ),
    )
  }
  return nodes.length === 0 ? null : h('span', { class: 'dsg-organize-item-warnings' }, ...nodes)
}

const previewFilterCounts = (preview) => {
  const groups = Array.isArray(preview?.groups) ? preview.groups : []
  const existing = Array.isArray(preview?.existing) ? preview.existing : []
  const pending = Array.isArray(preview?.pending) ? preview.pending : []
  const unchanged = Array.isArray(preview?.unchanged) ? preview.unchanged : []
  const skipped = Array.isArray(preview?.skipped) ? preview.skipped : []
  let all = pending.length + unchanged.length + skipped.length
  let changes = 0
  let needsReview = pending.length
  for (const section of [...groups, ...existing]) {
    const sectionItems = Array.isArray(section?.items) ? section.items : []
    all += sectionItems.length
    for (const item of sectionItems) {
      if (item.selected === true) changes += 1
      if (itemNeedsReview(item)) needsReview += 1
    }
  }
  return { all, changes, needsReview }
}

const VirtualizedPreviewItemList = ({ items, renderItem }) => {
  const [scrollState, setScrollState] = useState(() => ({ scrollTop: 0, viewportHeight: PREVIEW_DEFAULT_VIEWPORT }))
  const win = computeVirtualWindow({
    scrollTop: scrollState.scrollTop,
    viewportHeight: scrollState.viewportHeight,
    rowCount: items.length,
    rowHeight: PREVIEW_ROW_HEIGHT,
    gap: 4,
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
  return h(
    'div',
    {
      class: 'dsg-organize-preview-virtual',
      'data-testid': 'session-groups-organize-preview-virtual',
      'data-virtualized': 'true',
      onScroll,
    },
    win.topPad > 0
      ? h('div', {
          key: 'spacer-top',
          class: 'dsg-virtual-spacer',
          'data-testid': 'session-groups-organize-preview-spacer-top',
          'aria-hidden': 'true',
          style: { height: `${win.topPad}px`, flexShrink: 0 },
        })
      : null,
    ...items.slice(win.start, win.end).map(renderItem),
    win.bottomPad > 0
      ? h('div', {
          key: 'spacer-bottom',
          class: 'dsg-virtual-spacer',
          'data-testid': 'session-groups-organize-preview-spacer-bottom',
          'aria-hidden': 'true',
          style: { height: `${win.bottomPad}px`, flexShrink: 0 },
        })
      : null,
  )
}

const PreviewItemList = ({ items, filter = 'all', renderItem }) => {
  const virtualized = items.length > PREVIEW_VIRTUAL_THRESHOLD
  if (!virtualized) return items.map(renderItem)
  return h(VirtualizedPreviewItemList, { key: `virt:${filter}`, items, renderItem })
}

const PreviewItem = ({
  item,
  singleSession,
  targets,
  targetLabelByValue,
  doc,
  t,
  handlers,
  unchanged = false,
  activeTarget = false,
  onActivateTarget,
}) => {
  const selectOptions = targets ?? []
  const currentValue = targetValue(item.target)
  const selectedLabel = targetLabelByValue?.get(currentValue) ?? ''
  const sourcePath = pathForGroup(doc, item.sourceGroupId)
  return h(
    'div',
    {
      class: unchanged ? 'dsg-organize-item dsg-organize-item-unchanged' : 'dsg-organize-item',
      'data-testid': 'session-groups-organize-item',
      'data-session-id': item.sessionId,
      'data-selected': item.selected ? 'true' : 'false',
      'data-pending': item.pending ? 'true' : 'false',
      'data-current': item.current ? 'true' : 'false',
      'data-running': item.running ? 'true' : 'false',
      'data-single-session': singleSession ? 'true' : 'false',
      'data-skipped': item.skipped ? 'true' : 'false',
      'data-unchanged': unchanged ? 'true' : 'false',
    },
    unchanged
      ? null
      : h(
          'label',
          { class: 'dsg-organize-check' },
          h('input', {
            type: 'checkbox',
            checked: item.selected === true,
            disabled: item.selectable !== true,
            'aria-label': item.title || item.sessionId,
            onChange: () => handlers?.toggleItem?.(item.sessionId),
          }),
        ),
    h(
      'span',
      { class: 'dsg-organize-item-text' },
      h(
        'span',
        { class: 'dsg-organize-item-title', title: item.title || item.sessionId },
        item.title || item.sessionId,
      ),
      h(
        'span',
        { class: 'dsg-organize-item-meta' },
        sourcePath
          ? h(
              'span',
              {
                class: 'dsg-organize-source-group',
                'data-testid': 'session-groups-organize-source-group',
                title: sourcePath,
              },
              t('organize.preview.sourceGroup', { path: sourcePath }),
              ' ',
              h('span', { class: 'dsg-organize-flow-arrow', 'aria-hidden': 'true' }, '→'),
            )
          : null,
        h('span', { class: 'dsg-organize-confidence', 'data-confidence': item.confidence }, t(CONFIDENCE_KEYS[item.confidence] ?? CONFIDENCE_KEYS.low)),
        h(ItemBadges, { item, t }),
        item.reason ? h('span', { class: 'dsg-organize-reason', title: item.reason }, item.reason) : null,
        h(ItemWarnings, { item, t, handlers }),
      ),
    ),
    h(
      'span',
      { class: 'dsg-organize-item-actions' },
      activeTarget
        ? h(
            'select',
            {
              class: 'dsg-organize-target dsg-organize-target-select',
              'aria-label': t('organize.preview.changeTarget'),
              'data-testid': 'session-groups-organize-target-select',
              title: selectedLabel || undefined,
              value: currentValue,
              autoFocus: true,
              onBlur: () => onActivateTarget?.(null),
              onKeyDown: (event) => {
                if (event.key === 'Escape') {
                  event.stopPropagation?.()
                  onActivateTarget?.(null)
                }
              },
              onChange: (event) => {
                handlers?.setTarget?.(item.sessionId, decodeTarget(event.target.value))
                onActivateTarget?.(null)
              },
            },
            h('option', { value: '' }, t('organize.preview.changeTarget')),
            ...selectOptions.map((option) => h('option', { key: option.value, value: option.value }, option.label)),
          )
        : h(
            'button',
            {
              type: 'button',
              class: 'dsg-organize-target dsg-organize-target-trigger',
              'aria-label': t('organize.preview.changeTarget'),
              'aria-expanded': 'false',
              'data-testid': 'session-groups-organize-target',
              'data-target-value': currentValue,
              title: selectedLabel || t('organize.preview.changeTarget'),
              onClick: () => onActivateTarget?.(item.sessionId),
            },
            h('span', { class: 'dsg-organize-target-label' }, selectedLabel || t('organize.preview.changeTarget')),
            h('span', { class: 'dsg-organize-target-chevron', 'aria-hidden': 'true' }, renderGlyph(h, 'chevronDown', 12)),
          ),
      unchanged
        ? null
        : h(
            'button',
            {
              type: 'button',
              class: 'dsg-organize-link',
              'data-testid': 'session-groups-organize-skip',
              'aria-pressed': item.skipped ? 'true' : 'false',
              onClick: () => handlers?.skipItem?.(item.sessionId),
            },
            t('organize.preview.skip'),
          ),
    ),
  )
}

const GroupSection = ({
  group,
  kind,
  targets,
  targetLabelByValue,
  parentOptions,
  mergeOptions,
  doc,
  t,
  handlers,
  collapsed = false,
  onToggleCollapse,
  editing = false,
  onToggleEditGroup,
  activeTargetSessionId = null,
  onActivateTarget,
  pendingMergeTarget,
  onPendingMergeTarget,
  filter = 'all',
}) => {
  // Keep uncommitted typing across other renders. A changed snapshot name
  // can come from a confirmed rename or a restored saved version.
  const syncRenameInput = useCallback((input) => {
    if (input && input.value !== group.name) input.value = group.name
  }, [group.name])
  const [localMergeTarget, setLocalMergeTarget] = useState('')
  const groupMergeOptions = kind === 'new'
    ? (mergeOptions ?? []).filter((option) => option.value !== `new:${group.ref}`)
    : []
  const controlledMerge = typeof onPendingMergeTarget === 'function'
  const rawMergeTarget = controlledMerge ? (pendingMergeTarget ?? '') : localMergeTarget
  const mergeTarget = groupMergeOptions.some((option) => option.value === rawMergeTarget) ? rawMergeTarget : ''
  const setMergeTarget = (value) => {
    if (controlledMerge) onPendingMergeTarget(group.ref, value)
    else setLocalMergeTarget(value)
  }
  const toggleKey = kind === 'new' ? `new:${group.ref}` : `existing:${group.id}`
  const selectableItems = group.items.filter((item) => item.selectable === true)
  const allSelected = selectableItems.length > 0 && selectableItems.every((item) => item.selected === true)
  const partiallySelected = !allSelected && selectableItems.some((item) => item.selected === true)
  const selectedCount = Number.isInteger(group.selectedCount)
    ? group.selectedCount
    : group.items.filter((item) => item.selected === true).length
  const unchecked = selectedCount === 0
  const parentPath = kind === 'new' && group.parentId ? pathForGroup(doc, group.parentId) : null
  return h(
    'section',
    {
      class: 'dsg-organize-group',
      'data-testid': 'session-groups-organize-group',
      'data-kind': kind,
      'data-ref': group.ref ?? group.id ?? '',
      'data-selected': allSelected ? 'true' : 'false',
      'data-partial': partiallySelected ? 'true' : 'false',
      'data-unchecked': unchecked ? 'true' : 'false',
      'data-single-session': group.singleSession ? 'true' : 'false',
      'data-collapsed': collapsed ? 'true' : 'false',
    },
    h(
      'header',
      { class: 'dsg-organize-group-head' },
      h(
        'button',
        {
          type: 'button',
          class: 'dsg-organize-group-collapse',
          'data-testid': 'session-groups-organize-group-collapse',
          'aria-expanded': collapsed ? 'false' : 'true',
          'aria-label': group.name,
          onClick: () => onToggleCollapse?.(toggleKey),
        },
        renderGlyph(h, collapsed ? 'chevronRight' : 'chevronDown', 12),
      ),
      h(
        'label',
        { class: 'dsg-organize-check' },
        h('input', {
          type: 'checkbox',
          checked: allSelected,
          disabled: selectableItems.length === 0,
          'aria-checked': partiallySelected ? 'mixed' : allSelected,
          'aria-label': group.name,
          ref: (input) => { if (input) input.indeterminate = partiallySelected },
          onChange: () => handlers?.toggleGroup?.(toggleKey),
        }),
      ),
      h('span', { class: 'dsg-organize-group-name', title: group.name }, group.name),
      h(
        'span',
        { class: 'dsg-organize-group-kind' },
        t(kind === 'new' ? 'organize.preview.newGroup' : 'organize.preview.existingGroup'),
      ),
      parentPath
        ? h(
            'span',
            {
              class: 'dsg-organize-group-parent-badge',
              'data-testid': 'session-groups-organize-group-parent-badge',
              title: parentPath,
            },
            parentPath,
          )
        : null,
      group.singleSession ? h('span', { class: 'dsg-organize-group-single' }, t('organize.preview.singleSession')) : null,
      kind === 'new'
        ? h(
            'button',
            {
              type: 'button',
              class: 'dsg-organize-link dsg-organize-group-edit',
              'data-testid': 'session-groups-organize-group-edit',
              'aria-expanded': editing ? 'true' : 'false',
              onClick: () => onToggleEditGroup?.(group.ref),
            },
            t(editing ? 'organize.preview.doneEditGroup' : 'organize.preview.editGroup'),
          )
        : null,
    ),
    kind === 'new'
      ? h(
          'div',
          {
            class: 'dsg-organize-group-tools',
            'data-testid': 'session-groups-organize-group-tools',
            hidden: !editing || collapsed,
          },
          h('label', null, t('organize.preview.rename'), h('input', {
            class: 'dsg-organize-rename',
            defaultValue: group.name,
            ref: syncRenameInput,
            'aria-label': t('organize.preview.rename'),
            placeholder: t('organize.preview.rename'),
            'data-testid': 'session-groups-organize-rename',
            onBlur: (event) => handlers?.renameGroup?.(group.ref, event.target.value),
            onKeyDown: (event) => {
              if (event.key !== 'Enter') return
              handlers?.renameGroup?.(group.ref, event.target.value)
            },
          })),
          h('label', null, t('organize.preview.parent'), h(
            'select',
            {
              class: 'dsg-organize-parent',
              'data-testid': 'session-groups-organize-parent',
              value: group.parentId ?? '',
              onChange: (event) => handlers?.setParent?.(group.ref, event.target.value === '' ? null : event.target.value),
            },
            h('option', { value: '' }, t('dialog.rootDestination')),
            ...(parentOptions ?? []).map((option) => h('option', { key: option.value, value: option.value }, option.label)),
          )),
          h('label', null, t('organize.preview.merge'), h(
            'div',
            { class: 'dsg-organize-merge-row' },
            h(
              'select',
              {
                class: 'dsg-organize-merge',
                'data-testid': 'session-groups-organize-merge',
                'aria-label': t('organize.preview.merge'),
                value: mergeTarget,
                onChange: (event) => setMergeTarget(event.target.value),
              },
              h('option', { value: '' }, '—'),
              ...groupMergeOptions.map((option) => h('option', { key: option.value, value: option.value }, option.label)),
            ),
            h(
              'button',
              {
                type: 'button',
                class: 'dsg-dialog-cancel dsg-organize-merge-confirm',
                'data-testid': 'session-groups-organize-merge-confirm',
                disabled: mergeTarget === '',
                onClick: () => {
                  const target = decodeTarget(mergeTarget)
                  if (!target) return
                  setMergeTarget('')
                  handlers?.mergeGroup?.(group.ref, target)
                },
              },
              t('organize.preview.mergeConfirm'),
            ),
          )),
        )
      : null,
    collapsed
      ? null
      : h(PreviewItemList, {
          items: group.items,
          filter,
          renderItem: (item) =>
            h(PreviewItem, {
              key: item.sessionId,
              item,
              singleSession: group.singleSession === true,
              targets,
              targetLabelByValue,
              doc,
              t,
              handlers,
              activeTarget: activeTargetSessionId === item.sessionId,
              onActivateTarget,
            }),
        }),
  )
}

/**
 * Render the preview body. `snapshot` is the controller snapshot; `handlers`
 * carries the editing callbacks (`toggleItem`, `toggleGroup`, `setTarget`,
 * `renameGroup`, `setParent`, `mergeGroup`, `skipItem`, `allowChanged`).
 */
const OrganizePreview = ({
  store,
  t,
  snapshot,
  handlers,
  filter = 'all',
  collapsedGroups = {},
  onToggleCollapse,
  editingGroups = {},
  onToggleEditGroup,
  unchangedOpen = false,
  onToggleUnchanged,
  activeTargetSessionId: controlledActiveTarget,
  onActiveTargetChange,
  pendingMergeTargets,
  onPendingMergeTarget,
}) => {
  const [localActiveTarget, setLocalActiveTarget] = useState(null)
  const activeTargetSessionId = controlledActiveTarget !== undefined ? controlledActiveTarget : localActiveTarget
  const onActivateTarget = typeof onActiveTargetChange === 'function' ? onActiveTargetChange : setLocalActiveTarget
  const preview = snapshot?.preview ?? { groups: [], existing: [], pending: [], unchanged: [], skipped: [], warnings: [], empty: false }
  const doc = store?.doc
  const previewGroups = Array.isArray(preview.groups) ? preview.groups : []
  const previewExisting = Array.isArray(preview.existing) ? preview.existing : []
  const previewPending = Array.isArray(preview.pending) ? preview.pending : []
  const previewUnchanged = Array.isArray(preview.unchanged) ? preview.unchanged : []
  const previewSkipped = Array.isArray(preview.skipped) ? preview.skipped : []
  const previewWarnings = Array.isArray(preview.warnings) ? preview.warnings : []
  const targets = targetOptions(store, preview, t)
  const targetLabelByValue = new Map(targets.map((option) => [option.value, option.label]))
  const existingGroups = (() => {
    if (!doc || !Array.isArray(doc.groups)) return []
    return doc.groups
      .filter((group) => group && typeof group.id === 'string' && !effectiveArchived(doc, group.id))
      .map((group) => ({ value: group.id, label: groupPath(doc, group.id) || group.name }))
  })()
  const mergeOptions = [
    ...previewGroups.map((group) => ({ value: `new:${group.ref}`, label: group.name })),
    ...targets.filter((option) => option.value.startsWith('existing:')),
  ]
  const filterItems = (list) => {
    if (filter === 'changes') return list.filter((item) => item.selected === true)
    if (filter === 'needs-review') return list.filter(itemNeedsReview)
    return list
  }
  const nodes = []
  let renderedSections = 0
  if (preview.empty) {
    nodes.push(
      h(
        'div',
        { class: 'dsg-organize-empty', 'data-testid': 'session-groups-organize-empty' },
        t('organize.candidates.empty'),
      ),
    )
  }
  for (const group of previewGroups) {
    const visibleItems = filter === 'all' ? group.items : filterItems(group.items)
    if (filter !== 'all' && visibleItems.length === 0) continue
    renderedSections += 1
    const sectionKey = `new:${group.ref}`
    nodes.push(
      h(GroupSection, {
        key: `new-${group.ref}`,
        group: visibleItems === group.items ? group : { ...group, items: visibleItems },
        kind: 'new',
        targets,
        targetLabelByValue,
        parentOptions: existingGroups,
        mergeOptions,
        doc,
        t,
        handlers,
        collapsed: collapsedGroups[sectionKey] === true,
        onToggleCollapse,
        editing: editingGroups[group.ref] === true,
        onToggleEditGroup,
        activeTargetSessionId,
        onActivateTarget,
        pendingMergeTarget: pendingMergeTargets?.[group.ref],
        onPendingMergeTarget,
        filter,
      }),
    )
  }
  for (const group of previewExisting) {
    const visibleItems = filter === 'all' ? group.items : filterItems(group.items)
    if (filter !== 'all' && visibleItems.length === 0) continue
    renderedSections += 1
    const sectionKey = `existing:${group.id}`
    nodes.push(
      h(GroupSection, {
        key: `existing-${group.id}`,
        group: visibleItems === group.items ? group : { ...group, items: visibleItems },
        kind: 'existing',
        targets,
        targetLabelByValue,
        doc,
        t,
        handlers,
        collapsed: collapsedGroups[sectionKey] === true,
        onToggleCollapse,
        activeTargetSessionId,
        onActivateTarget,
        filter,
      }),
    )
  }
  if ((filter === 'all' || filter === 'needs-review') && previewPending.length > 0) {
    renderedSections += 1
    nodes.push(
      h(
        'section',
        {
          key: 'pending',
          class: 'dsg-organize-pending',
          'data-testid': 'session-groups-organize-pending',
        },
        h('header', { class: 'dsg-organize-group-head' }, h('span', { class: 'dsg-organize-group-name' }, t('organize.preview.pending'))),
        h(PreviewItemList, {
          items: previewPending,
          filter,
          renderItem: (item) =>
            h(PreviewItem, {
              key: `pending-${item.sessionId}`,
              item,
              singleSession: false,
              targets,
              targetLabelByValue,
              doc,
              t,
              handlers,
              activeTarget: activeTargetSessionId === item.sessionId,
              onActivateTarget,
            }),
        }),
      ),
    )
  }
  if (filter !== 'all' && !preview.empty && renderedSections === 0) {
    nodes.push(
      h(
        'div',
        {
          key: 'empty-filter',
          class: 'dsg-organize-empty dsg-organize-filter-empty',
          role: 'status',
          'data-testid': 'session-groups-organize-filter-empty',
        },
        t('organize.preview.emptyFilter'),
      ),
    )
  }
  if (filter === 'all' && previewUnchanged.length > 0) {
    nodes.push(
      h(
        'section',
        {
          key: 'unchanged',
          class: 'dsg-organize-group dsg-organize-unchanged',
          'data-testid': 'session-groups-organize-unchanged',
          'data-expanded': unchangedOpen ? 'true' : 'false',
        },
        h(
          'header',
          { class: 'dsg-organize-group-head' },
          h(
            'button',
            {
              type: 'button',
              class: 'dsg-organize-unchanged-toggle',
              'data-testid': 'session-groups-organize-unchanged-toggle',
              'aria-expanded': unchangedOpen ? 'true' : 'false',
              onClick: () => onToggleUnchanged?.(),
            },
            renderGlyph(h, unchangedOpen ? 'chevronDown' : 'chevronRight', 12),
            h('span', { class: 'dsg-organize-group-name' }, t('organize.preview.unchanged')),
            h('span', { class: 'dsg-organize-tree-badge' }, String(previewUnchanged.length)),
          ),
        ),
        unchangedOpen
          ? h(PreviewItemList, {
              items: previewUnchanged,
              filter,
              renderItem: (item) =>
                h(PreviewItem, {
                  key: `unchanged-${item.sessionId}`,
                  item,
                  singleSession: false,
                  targets,
                  targetLabelByValue,
                  doc,
                  t,
                  handlers,
                  unchanged: true,
                  activeTarget: activeTargetSessionId === item.sessionId,
                  onActivateTarget,
                }),
            })
          : null,
      ),
    )
  }
  if (filter === 'all' && previewSkipped.length > 0) {
    nodes.push(
      h('section', { key: 'skipped', class: 'dsg-organize-group', 'data-testid': 'session-groups-organize-skipped' },
        h('header', { class: 'dsg-organize-group-head' },
          h('span', { class: 'dsg-organize-group-name' }, t('organize.preview.skipped'))),
        ...previewSkipped.map((item) => h('div', {
          key: item.sessionId, class: 'dsg-organize-item', 'data-session-id': item.sessionId,
        },
          h('span', { class: 'dsg-organize-item-text', dir: 'auto' }, item.title || item.sessionId),
          h('button', {
            type: 'button', class: 'dsg-organize-link', 'data-testid': 'session-groups-organize-restore',
            onClick: () => handlers?.skipItem?.(item.sessionId),
          }, t('organize.preview.restore')),
        )),
      ),
    )
  }
  const warnings = previewWarnings.filter(({ key }) => key !== 'organize.warning.revision')
  if (warnings.length > 0) {
    nodes.push(
      h('div', { key: 'warnings', class: 'dsg-organize-warnings', role: 'note', 'data-testid': 'session-groups-organize-warnings' },
        ...warnings.map((warning, index) =>
          h('div', { key: `${warning.key}-${warning.sessionId ?? index}`, class: 'dsg-organize-warning' },
            t(warning.key, warning.params ?? undefined)),
        ),
      ),
    )
  }
  if (preview.limitHint) {
    nodes.push(
      h(
        'div',
        { class: 'dsg-organize-limit', 'data-testid': 'session-groups-organize-limit' },
        t('organize.preview.limitHint'),
      ),
    )
  }
  return h('div', { class: 'dsg-organize-preview', 'data-testid': 'session-groups-organize-preview' }, ...nodes)
}

// Re-export form keeps the dead-export guard scoped to declaration lines.
export { OrganizePreview, previewFilterCounts }
