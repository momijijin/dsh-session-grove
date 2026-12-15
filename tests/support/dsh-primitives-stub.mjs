/**
 * Minimal test-only stub for `@deepseek-ai/dsh-client-ui-primitives`.
 *
 * Mapped by tests/support/react-loader.mjs so components like SkillRepairCard
 * can render and be tested under Node without installing the unpublished host
 * peer package. It never affects production/build output.
 */
import { createElement } from 'react'

export const Button = ({ children, ...props } = {}) =>
  createElement('button', { type: 'button', ...props }, children)

export const Switch = ({ checked, disabled, onChange, label, ...props } = {}) =>
  createElement('button', {
    type: 'button',
    role: 'switch',
    'aria-checked': checked ? 'true' : 'false',
    'aria-label': label,
    disabled,
    onClick: () => {
      if (!disabled) onChange?.(!checked)
    },
    ...props,
  })

export const Tooltip = ({ label, children, ...props } = {}) =>
  createElement('span', { 'data-tooltip': label, ...props }, children)

export const IconInfoOutlineRegular = ({ size = 16, ...props } = {}) =>
  createElement('svg', { width: size, height: size, 'aria-hidden': 'true', ...props })

export const writeClipboard = async () => true
