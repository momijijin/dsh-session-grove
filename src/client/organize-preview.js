/**
 * Smart-organize preview view (spec §3.8/§3.10).
 *
 * Pure presentational React (no state, no effects): the controller owns every
 * mutation and the dialog passes its snapshot plus handler closures. Rows carry
 * the pinned `data-*` contract (`data-session-id`, `data-selected`,
 * `data-pending`, `data-current`, `data-running`, `data-single-session`) so the
 * UI runtime tests and the browser e2e can assert selection without parsing
 * localized text.
 */
import { createElement, useCallback } from 'react'
import { effectiveArchived } from '../shared/archive.js'
import { groupPath } from '../core/tree.js'

const h = createElement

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

const PreviewItem = ({ item, singleSession, targets, t, handlers }) => {
  const selectOptions = targets ?? []
  const currentValue = targetValue(item.target)
  return h(
    'div',
    {
      class: 'dsg-organize-item',
      'data-testid': 'session-groups-organize-item',
      'data-session-id': item.sessionId,
      'data-selected': item.selected ? 'true' : 'false',
      'data-pending': item.pending ? 'true' : 'false',
      'data-current': item.current ? 'true' : 'false',
      'data-running': item.running ? 'true' : 'false',
      'data-single-session': singleSession ? 'true' : 'false',
      'data-skipped': item.skipped ? 'true' : 'false',
    },
    h(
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
        h('span', { class: 'dsg-organize-confidence', 'data-confidence': item.confidence }, t(CONFIDENCE_KEYS[item.confidence] ?? CONFIDENCE_KEYS.low)),
        h(ItemBadges, { item, t }),
        item.reason ? h('span', { class: 'dsg-organize-reason', title: item.reason }, item.reason) : null,
        h(ItemWarnings, { item, t, handlers }),
      ),
    ),
    h(
      'span',
      { class: 'dsg-organize-item-actions' },
      h(
        'select',
        {
          class: 'dsg-organize-target',
          'aria-label': t('organize.preview.changeTarget'),
          'data-testid': 'session-groups-organize-target',
          value: currentValue,
          onChange: (event) => handlers?.setTarget?.(item.sessionId, decodeTarget(event.target.value)),
        },
        h('option', { value: '' }, t('organize.preview.changeTarget')),
        ...selectOptions.map((option) => h('option', { key: option.value, value: option.value }, option.label)),
      ),
      h(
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

const GroupSection = ({ group, kind, targets, parentOptions, mergeOptions, t, handlers }) => {
  // Keep uncommitted typing across other renders. A changed snapshot name
  // can come from a confirmed rename or a restored saved version.
  const syncRenameInput = useCallback((input) => {
    if (input && input.value !== group.name) input.value = group.name
  }, [group.name])
  const toggleKey = kind === 'new' ? `new:${group.ref}` : `existing:${group.id}`
  const selectableItems = group.items.filter((item) => item.selectable === true)
  const allSelected = selectableItems.length > 0 && selectableItems.every((item) => item.selected === true)
  const partiallySelected = !allSelected && selectableItems.some((item) => item.selected === true)
  return h(
    'section',
    {
      class: 'dsg-organize-group',
      'data-testid': 'session-groups-organize-group',
      'data-kind': kind,
      'data-ref': group.ref ?? group.id ?? '',
      'data-selected': allSelected ? 'true' : 'false',
      'data-partial': partiallySelected ? 'true' : 'false',
      'data-single-session': group.singleSession ? 'true' : 'false',
    },
    h(
      'header',
      { class: 'dsg-organize-group-head' },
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
      group.singleSession ? h('span', { class: 'dsg-organize-group-single' }, t('organize.preview.singleSession')) : null,
    ),
    kind === 'new'
        ? h(
            'div',
            { class: 'dsg-organize-group-tools' },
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
              'select',
              {
                class: 'dsg-organize-merge',
                'data-testid': 'session-groups-organize-merge',
                value: '',
                onChange: (event) => {
                  const target = decodeTarget(event.target.value)
                  if (target) handlers?.mergeGroup?.(group.ref, target)
                },
              },
              h('option', { value: '' }, '—'),
              ...(mergeOptions ?? []).map((option) => h('option', { key: option.value, value: option.value }, option.label)),
            )),
          )
        : null,
    ...group.items.map((item) =>
      h(PreviewItem, {
        key: item.sessionId,
        item,
        singleSession: group.singleSession === true,
        targets,
        t,
        handlers,
      }),
    ),
  )
}

/**
 * Render the preview body. `snapshot` is the controller snapshot; `handlers`
 * carries the editing callbacks (`toggleItem`, `toggleGroup`, `setTarget`,
 * `renameGroup`, `setParent`, `mergeGroup`, `skipItem`, `allowChanged`).
 */
const OrganizePreview = ({ store, t, snapshot, handlers }) => {
  const preview = snapshot?.preview ?? { groups: [], existing: [], pending: [], warnings: [], empty: false }
  const targets = targetOptions(store, preview, t)
  const existingGroups = (() => {
    const doc = store?.doc
    if (!doc || !Array.isArray(doc.groups)) return []
    return doc.groups
      .filter((group) => group && typeof group.id === 'string' && !effectiveArchived(doc, group.id))
      .map((group) => ({ value: group.id, label: groupPath(doc, group.id) || group.name }))
  })()
  const mergeOptions = [
    ...preview.groups.map((group) => ({ value: `new:${group.ref}`, label: group.name })),
    ...targets.filter((option) => option.value.startsWith('existing:')),
  ]
  const nodes = []
  if (preview.empty) {
    nodes.push(
      h(
        'div',
        { class: 'dsg-organize-empty', 'data-testid': 'session-groups-organize-empty' },
        t('organize.candidates.empty'),
      ),
    )
  }
  for (const group of preview.groups) {
    nodes.push(
      h(GroupSection, {
        key: `new-${group.ref}`,
        group,
        kind: 'new',
        targets,
        parentOptions: existingGroups,
        mergeOptions,
        t,
        handlers,
      }),
    )
  }
  for (const group of preview.existing) {
    nodes.push(
      h(GroupSection, {
        key: `existing-${group.id}`,
        group,
        kind: 'existing',
        targets,
        t,
        handlers,
      }),
    )
  }
  if (preview.pending.length > 0) {
    nodes.push(
      h(
        'section',
        {
          class: 'dsg-organize-pending',
          'data-testid': 'session-groups-organize-pending',
        },
        h('header', { class: 'dsg-organize-group-head' }, h('span', { class: 'dsg-organize-group-name' }, t('organize.preview.pending'))),
        ...preview.pending.map((item) =>
          h(PreviewItem, { key: `pending-${item.sessionId}`, item, singleSession: false, targets, t, handlers }),
        ),
      ),
    )
  }
  if (preview.skipped?.length > 0) {
    nodes.push(
      h('section', { key: 'skipped', class: 'dsg-organize-group', 'data-testid': 'session-groups-organize-skipped' },
        h('header', { class: 'dsg-organize-group-head' },
          h('span', { class: 'dsg-organize-group-name' }, t('organize.preview.skipped'))),
        ...preview.skipped.map((item) => h('div', {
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
  const warnings = preview.warnings.filter(({ key }) => key !== 'organize.warning.revision')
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
export { OrganizePreview }
