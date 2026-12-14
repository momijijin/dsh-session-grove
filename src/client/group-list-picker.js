/**
 * Move-to-group option list (0.2.6). A click only highlights the row
 * (`aria-selected`); the shared dialog footer owns the actual move, so a stray
 * click can never move a session or group by itself.
 */
import { createElement } from 'react'
import { clientRuntime as rt } from '../adapters/client-runtime.js'
import { renderGlyph } from './icons.js'
import { ScrollArea } from './scroll-area.js'

const h = createElement

export const GroupListPicker = ({
  options,
  selection,
  onSelect,
  onDoubleClickConfirm = null,
  rootLabel,
  ariaLabel,
  allowRoot = true,
  rootDisabled = false,
  rootReason = null,
  testId = 'session-groups-dialog-options',
}) => {
  const t = rt()?.t
  const entries = []
  if (allowRoot) {
    entries.push({
      key: 'ungrouped',
      value: null,
      label: rootLabel ?? t('ungrouped.title'),
      depth: 0,
      disabled: rootDisabled === true,
      reasonKey: rootReason,
      separator: false,
    })
  }
  options.forEach((group, index) => {
    entries.push({
      key: group.id,
      value: group.id,
      label: group.name,
      depth: group.depth + 1,
      disabled: group.disabled === true,
      reasonKey: group.disabledReason ?? null,
      separator: group.depth === 0 && index > 0,
    })
  })
  const onKeyDown = (event) => {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp' && event.key !== 'Home' && event.key !== 'End') return
    const enabled = entries.filter((entry) => !entry.disabled)
    if (enabled.length === 0) return
    event.preventDefault()
    event.stopPropagation()
    const currentIndex = enabled.findIndex((entry) => entry.value === selection)
    let nextIndex = 0
    if (event.key === 'ArrowDown') nextIndex = currentIndex < 0 ? 0 : (currentIndex + 1) % enabled.length
    else if (event.key === 'ArrowUp') nextIndex = currentIndex < 0 ? enabled.length - 1 : (currentIndex - 1 + enabled.length) % enabled.length
    else if (event.key === 'Home') nextIndex = 0
    else if (event.key === 'End') nextIndex = enabled.length - 1
    const target = enabled[nextIndex]
    onSelect(target.value)
    const optionEls = Array.from(event.currentTarget?.querySelectorAll?.('[role="option"]') ?? [])
    const targetId = target.value ?? ''
    const optionEl = optionEls.find((el) => el.getAttribute?.('data-group-id') === targetId)
    optionEl?.focus?.({ preventScroll: true })
  }
  const option = (key, value, label, depth, disabled = false, reasonKey = null) => {
    const reason = disabled && typeof reasonKey === 'string' && reasonKey !== '' ? t(reasonKey) : null
    return h(
      'button',
      {
        key,
        type: 'button',
        role: 'option',
        'aria-selected': selection === value ? 'true' : 'false',
        'aria-disabled': disabled ? 'true' : undefined,
        'data-disabled': disabled ? 'true' : 'false',
        class: 'dsg-menu-item dsg-dialog-option',
        'data-testid': 'session-groups-dialog-group',
        'data-group-id': value ?? '',
        'data-selected': selection === value ? 'true' : 'false',
        ...(reason === null ? {} : { title: reason, 'aria-label': `${label} — ${reason}` }),
        style: { paddingInlineStart: `${12 + depth * 16}px` },
        onClick: (event) => {
          event.stopPropagation()
          // Archived/illegal destinations stay focusable (aria-disabled) so the
          // reason is readable, but a click never changes the highlight.
          if (disabled) return
          onSelect(value)
        },
        ...(typeof onDoubleClickConfirm === 'function'
          ? {
              onDoubleClick: (event) => {
                event.stopPropagation()
                if (disabled) return
                onSelect(value)
                onDoubleClickConfirm(value)
              },
            }
          : {}),
      },
      h('span', { class: 'dsg-dialog-option-label' }, label),
      selection === value
        ? h('span', { class: 'dsg-dialog-option-check', 'aria-hidden': 'true' }, renderGlyph(h, 'check', 16))
        : null
    )
  }
  return h(
    ScrollArea,
    {
      className: 'dsg-menu dsg-dialog-list',
      role: 'listbox',
      'data-testid': testId,
      'aria-label': ariaLabel ?? t('dialog.destinationGroup'),
      onKeyDown,
    },
    ...entries.flatMap((entry) => {
      const nodes = []
      if (entry.separator) {
        nodes.push(
          h('div', {
            key: `separator:${entry.key}`,
            class: 'dsg-dialog-group-separator',
            role: 'presentation',
            'aria-hidden': 'true',
          })
        )
      }
      nodes.push(option(entry.key, entry.value, entry.label, entry.depth, entry.disabled, entry.reasonKey))
      return nodes
    })
  )
}
