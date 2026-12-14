// tests/client/ui-layout.test.js
//
// Refactor-safe CSS stylesheet, cascade-order, theme-token, palette/icon and
// public copy contract tests. Interactive DOM/component behavior assertions
// live in tests/ui/ui-runtime.spec.mjs (rendered React trees) rather than
// source-text regexes over JS implementation files.

import test from 'node:test'
import assert from 'node:assert/strict'

import { CSS } from '../../src/client/css.js'
import { ICON_GROUPS, ICON_PATHS, UI_GLYPHS } from '../../src/client/icons.js'
import { en, zh } from '../../src/client/locale.js'
import {
  GROUP_COLORS,
  GROUP_ICONS,
  SESSION_WATERMARK_AUTO_MAX,
  SESSION_WATERMARK_BASE,
} from '../../src/shared/constants.js'

/** Source block for one CSS selector (compiled stylesheet is flat). */
const block = (selector) => {
  const start = CSS.indexOf(selector)
  assert.notEqual(start, -1, `stylesheet is missing ${selector}`)
  const end = CSS.indexOf('}', start)
  assert.notEqual(end, -1, `stylesheet selector ${selector} has no closing brace`)
  return CSS.slice(start, end + 1)
}

test('surfaces use official theme tokens and never hard-code white', () => {
  assert.equal(CSS.includes('--dsw-elevation-surface'), false, 'nonexistent elevation surface token must be gone')
  assert.equal(/background:\s*#fff\b/i.test(CSS), false, 'no white surface backgrounds')
  assert.equal(CSS.includes('#f8f9fa'), false, 'no hard-coded light card color')

  assert.match(block('.dsg-menu {'), /background:\s*var\(--dsw-specific-menu/)
  assert.match(block('.dsg-search-results {'), /background:\s*var\(--dsw-specific-menu/)
  assert.match(block('.dsg-dialog {'), /background:\s*var\(--dsw-alias-bg-layer-2/)
  assert.match(block('.dsg-dialog-input {'), /background:\s*var\(--dsw-alias-bg-layer-1/)
  assert.match(block('.dsg-search-input {'), /background:\s*var\(--dsw-alias-bg-layer-1/)

  assert.match(block('.dsg-menu {'), /color:\s*var\(--dsw-alias-label-primary,\s*CanvasText\)/)
  assert.match(block('.dsg-dialog {'), /border:[^;]*var\(--dsw-alias-border-l2/)
  assert.match(block('.dsg-search-input {'), /border:[^;]*var\(--dsw-alias-border-l3/)
})

test('header keeps 36px official section rhythm, compact narrow wrap and collapsed title hook', () => {
  assert.match(block('.dsg-header {'), /padding:\s*4px 8px/)
  assert.match(block('.dsg-header-row {'), /height:\s*28px/)

  const title = block('.dsg-header-title {')
  assert.match(title, /font-size:\s*var\(--dsg-font-14,\s*14px\)/)
  assert.match(title, /line-height:\s*20px/)
  assert.match(title, /font-weight:\s*400/)
  assert.match(title, /color:\s*var\(--dsw-alias-label-secondary/)
  assert.equal(CSS.includes('.dsg-header-accent'), false)
  assert.equal(/\.dsg-header-title \{[^}]*overflow:\s*hidden/s.test(CSS), false)

  assert.match(block('.dsg-header-actions {'), /gap:\s*4px/)
  assert.match(block('.dsg-icon-button {'), /width:\s*28px/)
  assert.match(block('.dsg-icon-button {'), /height:\s*28px/)
  assert.match(block('.dsg-status-actions {'), /margin-right:\s*28px/)
  assert.match(block('.dsg-status-action {'), /min-width:\s*28px/)

  assert.match(CSS, /\[data-title-collapsed="true"\] \.dsg-header-label \{ display: none; \}/)
  assert.match(CSS, /\.dsg-root\[data-narrow="true"\] \.dsg-header-row \{[^}]*flex-wrap:\s*wrap/s)
  assert.match(CSS, /\.dsg-root\[data-narrow="true"\] \.dsg-header-actions \{[^}]*flex-wrap:\s*wrap/s)
  assert.match(CSS, /\.dsg-root\[data-narrow="true"\] \.dsg-header-title \{ gap:\s*2px; \}/)
  assert.match(CSS, /\.dsg-root\[data-narrow="true"\] \.dsg-status-action\[data-count="0"\] \.dsg-status-action-count \{ display: none; \}/)
  assert.equal(CSS.includes('.dsg-footer-toggle'), false)
  assert.equal(UI_GLYPHS.grid.length > 0, true)
})

test('dialog chrome, scroll areas, hover/focus affordances and nested scroll overrides', () => {
  const dialog = block('.dsg-dialog {')
  assert.match(dialog, /background:\s*var\(--dsw-alias-bg-layer-2/)
  assert.match(dialog, /border:[^;]*var\(--dsw-alias-border-l2/)
  assert.match(dialog, /border-radius:\s*var\(--dsw-radius-md/)
  assert.match(dialog, /padding:\s*16px/)
  assert.match(dialog, /gap:\s*12px/)

  const confirm = block('.dsg-dialog-confirm {')
  assert.match(confirm, /background:\s*var\(--dsw-alias-button-primary-fill/)
  assert.match(confirm, /color:\s*var\(--dsw-alias-label-primary-foreground/)
  assert.match(confirm, /min-height:\s*32px/)
  assert.match(confirm, /padding:\s*5px 16px/)
  assert.match(CSS, /\.dsg-dialog-confirm:hover:not\(:disabled\) \{ background:\s*var\(--dsw-alias-button-primary-hover/s)
  assert.match(CSS, /\.dsg-dialog-confirm\[data-variant="danger"\]:hover:not\(:disabled\)/)

  const cancel = block('.dsg-dialog-cancel {')
  assert.match(cancel, /border:[^;]*var\(--dsw-alias-border-l3/)
  assert.match(cancel, /min-height:\s*32px/)
  assert.match(CSS, /\.dsg-dialog-title \{[^}]*font-size:\s*var\(--dsg-font-14/s)
  const dialogActions = block('.dsg-dialog-actions {')
  assert.match(dialogActions, /gap:\s*10px/)
  assert.match(dialogActions, /flex-wrap:\s*wrap/)
  assert.equal(CSS.includes('.dsg-dialog-close'), false)
  assert.equal(block('.dsg-dialog-backdrop {').includes('backdrop-filter'), false)
  assert.match(CSS, /\.dsg-dialog\[data-positioned="true"\]/)
  assert.match(CSS, /\.dsg-dialog-titlebar \{[^}]*cursor:\s*move/s)
  assert.match(CSS, /\.dsg-dialog-resizer\[data-dir="se"\]::after/)
  assert.match(CSS, /\.dsg-dialog-check \{ display:\s*flex; align-items:\s*center;/)
  assert.match(CSS, /\.dsg-dialog-check input \{ flex:\s*none; width:\s*14px; height:\s*14px;/)

  // Scroll area thin thumb and positioned flex overrides.
  assert.match(CSS, /\.dsg-dialog-content \{[^}]*flex:\s*0 0 auto[^}]*overflow-y:\s*auto/s)
  assert.match(block('.dsg-dialog[data-positioned="true"] > .dsg-scroll-area {'), /flex:\s*1 1 auto/)
  assert.match(block('.dsg-dialog[data-positioned="true"] > .dsg-scroll-area {'), /min-height:\s*0/)
  assert.match(block('.dsg-dialog[data-positioned="true"] .dsg-dialog-content {'), /flex:\s*1 1 auto/)
  assert.match(block('.dsg-dialog[data-positioned="true"] .dsg-dialog-content > .dsg-scroll-area {'), /flex:\s*1 1 auto/)
  assert.match(block('.dsg-dialog[data-positioned="true"] .dsg-icon-sections,'), /max-height:\s*none/)
  assert.match(CSS, /\.dsg-icon-sections \{[^}]*max-height:\s*min\(56vh, 430px\)/)
  assert.match(CSS, /\.dsg-dialog-list \{[^}]*max-height:\s*300px/)
  assert.match(CSS, /\.dsg-dialog-list \{[^}]*padding:\s*8px/s)
  assert.match(CSS, /\.dsg-dialog-list \{[^}]*z-index:\s*auto/s)
  assert.match(CSS, /\.dsg-dialog\[data-positioned="true"\] \.dsg-dialog-list \{[^}]*width:\s*100%[^}]*max-width:\s*none/)
  assert.match(CSS, /\.dsg-dialog\[data-positioned="true"\] \.dsg-dialog-icon-grid \{[^}]*width:\s*100%[^}]*max-width:\s*none/)
  assert.match(CSS, /\.dsg-menu \{[^}]*max-width:\s*min\(360px/)
  assert.match(CSS, /\.dsg-scroll-rail \{[^}]*width:\s*5px[^}]*z-index:\s*20/s)
  assert.match(CSS, /\.dsg-scroll-thumb \{[^}]*width:\s*5px[^}]*--dsw-alias-scrollbar-bg-l2/s)
  assert.match(CSS, /\.dsg-scroll-thumb:hover \{[^}]*--dsw-alias-scrollbar-hover-l2/s)
  assert.match(CSS, /\.dsg-dialog-content, \.dsg-dialog-list, \.dsg-icon-sections \{ scrollbar-width:\s*none/s)
  assert.equal(CSS.includes('dsg-scroll-fade'), false)
  const dialogInput = block('.dsg-dialog-input {')
  assert.match(dialogInput, /height:\s*32px/)
  assert.match(dialogInput, /flex:\s*none/)
  assert.match(CSS, /\.dsg-dialog-group-separator \{[^}]*border-top/s)

  // Option and dialog hover/focus affordances.
  const option = block('.dsg-dialog-option {')
  assert.match(option, /min-height:\s*36px/)
  assert.match(option, /padding:\s*6px 12px/)
  assert.match(CSS, /\.dsg-dialog-option:hover\s*\{/)
  assert.match(CSS, /\.dsg-dialog-option\[aria-selected="true"\]:hover/)
  assert.match(CSS, /\.dsg-dialog-cancel:hover\s*\{/)
  assert.match(CSS, /\.dsg-color-option:hover\s*\{/)
  assert.match(CSS, /\.dsg-color-option\[data-selected="true"\]:hover/)
  assert.match(CSS, /\.dsg-dialog-option:focus-visible/)
})

test('row hover actions are absolute overlays, workspace badge hides at rest, and depth>=4 caps indent', () => {
  const actions = block('.dsg-group-actions, .dsg-session-actions {')
  assert.match(actions, /position:\s*absolute/)
  assert.match(actions, /inset-inline-end:\s*6px/)
  assert.match(actions, /gap:\s*4px/)
  assert.match(actions, /opacity:\s*0/)
  assert.match(actions, /pointer-events:\s*none/)

  const reveal = block('.dsg-group-row:hover .dsg-group-actions, .dsg-group-row:focus-within .dsg-group-actions,')
  assert.match(reveal, /opacity:\s*1/)
  assert.match(CSS, /\.dsg-session-row:hover \.dsg-session-actions[^}]*pointer-events:\s*auto/s)

  const actionButton = block('.dsg-group-actions .dsg-icon-button, .dsg-session-actions .dsg-icon-button {')
  assert.match(actionButton, /width:\s*28px/)
  assert.match(actionButton, /height:\s*28px/)

  assert.match(block('.dsg-group-row {'), /height:\s*34px/)
  assert.match(block('.dsg-group-row {'), /padding:\s*0 8px/)
  assert.match(CSS, /\.dsg-session-row \{\s*height:\s*32px/)
  assert.match(block('.dsg-group-name {'), /flex:\s*1/)
  assert.match(block('.dsg-group-name {'), /text-overflow:\s*ellipsis/)
  assert.match(block('.dsg-group-count {'), /flex:\s*none/)
  assert.match(block('.dsg-group-count {'), /text-align:\s*right/)
  assert.match(block('.dsg-group-count {'), /font-variant-numeric:\s*tabular-nums/)

  const timeCss = block('.dsg-session-time {')
  assert.match(timeCss, /min-width:\s*40px/)
  assert.match(timeCss, /text-align:\s*right/)
  assert.match(timeCss, /font-size:\s*var\(--dsg-font-10,\s*10px\)/)
  assert.match(timeCss, /tabular-nums/)

  assert.match(CSS, /\.dsg-group-row:focus-visible, \.dsg-session-row:focus-visible \{[^}]*outline:\s*2px/s)
  assert.match(block('.dsg-workspace-badge {'), /display:\s*none/)
  assert.match(CSS, /\.dsg-root:not\(\[data-narrow="true"\]\) \.dsg-session-row:hover \.dsg-workspace-badge/)
  assert.match(CSS, /\.dsg-root\[data-narrow="true"\] \.dsg-workspace-badge \{ display: none; \}/)

  // Unified guide rail geometry & depth >= 4 indent cap.
  const base = block('.dsg-group-line {')
  assert.match(base, /position:\s*relative/)
  assert.match(base, /margin-left:\s*16px/)
  assert.match(base, /padding-left:\s*4px/)
  assert.match(base, /border-left:\s*0/)
  const neutral = block('.dsg-group-line::before {')
  assert.match(neutral, /left:\s*-1px/)
  assert.match(neutral, /width:\s*2px/)
  assert.match(neutral, /label-tertiary[^)]*\) 45%/)
  assert.match(block('.dsg-group > .dsg-group-body > .dsg-group-line::before {'), /var\(--dsg-group-color[^;]*60%, transparent\)/)
  assert.match(block('.dsg-group-caret {'), /width:\s*16px/)
  assert.match(block('.dsg-group > .dsg-group-row .dsg-group-caret {'), /opacity:\s*\.85/)
  assert.match(block('.dsg-group-icon {'), /color:\s*var\(--dsg-group-color/)
  assert.match(CSS, /\.dsg-group\[data-depth="4"\] > \.dsg-group-body > \.dsg-group-line/)
  assert.match(CSS, /\.dsg-root\[dir="rtl"\] \.dsg-group\[data-depth="4"\] > \.dsg-group-body > \.dsg-group-line/)
})

test('archive freeze visual states dim once, keep pathOnly crisp and keep disabled items readable', () => {
  assert.match(block('.dsg-group[data-archived="true"] {'), /opacity:\s*\.62/)
  assert.match(CSS, /\.dsg-group\[data-archived="true"\] \.dsg-group\[data-archived="true"\] \{ opacity:\s*1; \}/)
  assert.match(CSS, /\.dsg-group\[data-archived="true"\] \.dsg-session-row\[data-archived="true"\] \{ opacity:\s*1; \}/)
  assert.match(CSS, /\.dsg-group\[data-path-only="true"\] \{ opacity:\s*1; \}/)
  assert.match(CSS, /\.dsg-group\[data-path-only="true"\] > \.dsg-group-row \.dsg-group-name \{ color:\s*var\(--dsw-alias-label-secondary/)
  assert.match(CSS, /\.dsg-session-row\[data-archived="true"\] \{ opacity:\s*\.62; \}/)

  const badge = block('.dsg-group-badge {')
  assert.match(badge, /display:\s*inline-flex/)
  assert.match(badge, /color:\s*var\(--dsw-alias-label-tertiary/)
  assert.doesNotMatch(badge, /margin-(left|right)|text-align/)
  assert.match(CSS, /\.dsg-group-badge-contains \{ opacity:\s*\.7; \}/)

  assert.match(CSS, /\.dsg-empty-dropbox\[data-locked="true"\][^}]*cursor:\s*default/s)
  assert.match(CSS, /\.dsg-empty-dropbox\[data-locked="true"\]\[data-drop-active="true"\]/)
  assert.match(CSS, /\.dsg-session-row\[data-structural-locked="true"\] \{ cursor:\s*default; \}/)
  assert.doesNotMatch(CSS, /structural-locked[^{]*\{[^}]*pointer-events/s)
  assert.match(CSS, /\.dsg-icon-button\[aria-disabled="true"\][^}]*opacity:\s*\.45/s)
  assert.match(CSS, /\.dsg-menu-item\[aria-disabled="true"\][^}]*cursor:\s*default/s)
  assert.doesNotMatch(CSS, /(icon-button|menu-item)\[(aria-|data-)disabled[^{]*\{[^}]*pointer-events/s)
  assert.match(block('.dsg-menu-item-label {'), /text-overflow:\s*ellipsis/)
})

test('session status slot, spinner animation, drag placeholder, empty dropbox and virtual list CSS', () => {
  const slot = block('.dsg-session-status {')
  assert.match(slot, /width:\s*16px/)
  assert.match(slot, /height:\s*20px/)
  assert.match(slot, /flex:\s*none/)
  assert.equal(CSS.includes('.dsg-session-dot'), false)
  assert.equal(CSS.includes('dsg-state-dot-dash'), false)
  assert.match(block('.dsg-status-spinner-motion {'), /animation:\s*dsg-state-dot-spin 1\.5s linear infinite/)
  assert.match(CSS, /\.dsg-status-spinner-arc \{ stroke-dasharray:\s*18 150;/)
  assert.doesNotMatch(block('.dsg-status-spinner-arc {'), /animation:/)
  assert.match(block('.dsg-status-spinner-track {'), /opacity:\s*\.25/)
  assert.match(CSS, /@media \(prefers-reduced-motion: reduce\) \{\s*\.dsg-status-spinner-motion \{ animation: none; \}/)
  assert.match(block('.dsg-status-dot {'), /width:\s*10px/)
  assert.match(block('.dsg-status-dot {'), /height:\s*10px/)
  assert.match(block('.dsg-status-dot::after {'), /inset:\s*20%/)
  assert.match(CSS, /--dsw-alias-state-warn-primary/)
  assert.match(CSS, /--dsw-alias-state-success-primary/)
  assert.match(block('.dsg-visually-hidden {'), /clip:\s*rect\(0 0 0 0\)/)
  assert.match(CSS, /\.dsg-session-row\[data-current="true"\][^}]*inset 2px 0 0/)
  assert.match(CSS, /\.dsg-session-overflow\s*\{/)
  assert.match(CSS, /\.dsg-session-overflow:hover/)

  // Drag placeholder and empty dropbox.
  const placeholder = block('.dsg-drop-placeholder {')
  assert.match(placeholder, /height:\s*var\(--dsg-drop-height,\s*32px\)/)
  assert.match(placeholder, /border:\s*1px dashed var\(--dsw-alias-state-business-primary/)
  assert.match(placeholder, /pointer-events:\s*auto/)
  assert.match(block('.dsg-tree {'), /overflow-anchor:\s*none/)
  assert.match(block('.dsg-tree {'), /padding:\s*6px 8px 8px/)
  assert.equal(CSS.includes('.dsg-drop-indicator'), false)
  assert.equal(CSS.includes('.dsg-insert-before'), false)
  assert.equal(CSS.includes('.dsg-insert-after'), false)
  assert.equal(CSS.includes('.dsg-group-empty'), false)
  assert.match(block('.dsg-group-drop-slot {'), /height:\s*6px/)
  assert.match(block('.dsg-group-drop-slot[data-drop-active="true"] {'), /height:\s*34px/)

  const box = block('.dsg-empty-dropbox {')
  assert.match(box, /min-height:\s*32px/)
  assert.match(box, /border:\s*1px dashed/)
  assert.match(block('.dsg-empty-dropbox[data-drop-active="true"] {'), /--dsw-alias-state-business-primary/)

  assert.match(block('.dsg-virtual-list {'), /gap:\s*2px/)
  assert.match(block('.dsg-virtual-spacer {'), /flex:\s*none/)
})

test('group palette, color dialog CSS, icon catalog and watermark constants', () => {
  assert.equal(SESSION_WATERMARK_BASE, 5)
  assert.equal(SESSION_WATERMARK_AUTO_MAX, 50)
  assert.deepEqual(
    [...GROUP_COLORS],
    ['blue', 'green', 'orange', 'red', 'purple', 'gray', 'teal', 'pink', 'brown', 'cyan', 'navy', 'magenta']
  )
  for (const color of GROUP_COLORS) {
    assert.match(CSS, new RegExp(`\\.dsg-group\\[data-color="${color}"\\]`))
    assert.equal(typeof zh[`color.${color}`], 'string', `zh color.${color}`)
    assert.equal(typeof en[`color.${color}`], 'string', `en color.${color}`)
  }

  assert.match(block('.dsg-color-grid {'), /grid-template-columns:\s*repeat\(2, minmax\(0, 1fr\)\)/)
  assert.match(block('.dsg-color-option {'), /height:\s*36px/)
  assert.match(block('.dsg-color-swatch {'), /width:\s*16px/)
  assert.match(block('.dsg-color-option[data-selected="true"] {'), /border-color:\s*var\(--dsw-alias-label-primary/)
  assert.match(block('.dsg-dialog-option-check {'), /width:\s*16px/)
  assert.match(block('.dsg-color-custom-row {'), /height:\s*32px/)
  assert.match(block('.dsg-color-hex {'), /flex:\s*1/)
  assert.match(block('.dsg-color-hint {'), /font-size:\s*var\(--dsg-font-11,\s*11px\)/)

  assert.equal(GROUP_ICONS.includes('hash'), true)
  assert.equal(typeof ICON_PATHS.hash, 'object')
  assert.ok(ICON_GROUPS.length >= 6)
  assert.ok(GROUP_ICONS.length >= 70)
  const icons = ICON_GROUPS.flatMap((group) => group.icons)
  for (const icon of ['check-circle', 'check', 'x-circle', 'x', 'pause-circle', 'pause', 'play-circle', 'play', 'stop-circle', 'stop', 'ban']) {
    assert.ok(icons.includes(icon), `missing semantic icon ${icon}`)
  }
  for (const icon of ['computer', 'phone', 'mail', 'log', 'cpu', 'memory', 'hard-drive', 'server', 'network', 'camera', 'music', 'video', 'wifi', 'map', 'gift']) {
    assert.ok(GROUP_ICONS.includes(icon), `missing icon ${icon}`)
  }
  assert.equal(typeof UI_GLYPHS.restore, 'string')
  assert.notEqual(UI_GLYPHS.restore, UI_GLYPHS.close)
  assert.equal(typeof UI_GLYPHS.archive, 'string')
  assert.equal(typeof UI_GLYPHS.unarchive, 'string')
  assert.match(CSS, /\.dsg-icon-section-title/)
  assert.match(CSS, /\.dsg-icon-section \+ \.dsg-icon-section/)
})

test('popovers, profile preview hierarchy, toast kinds, search-hidden and settings CSS', () => {
  const viewOptions = block('.dsg-view-options-popover {')
  assert.match(viewOptions, /position:\s*fixed/)
  assert.match(viewOptions, /box-sizing:\s*border-box/)
  assert.match(viewOptions, /overflow-y:\s*auto/)
  assert.match(block('.dsg-view-option {'), /height:\s*30px/)
  assert.match(CSS, /\.dsg-root\[dir="rtl"\] \.dsg-view-options-section-title \{ text-align:\s*right; \}/)

  const running = block('.dsg-running-popover {')
  assert.match(running, /position:\s*fixed/)
  assert.match(running, /box-sizing:\s*border-box/)
  assert.match(running, /background:\s*var\(--dsw-alias-bg-layer-1/)
  assert.equal(running.includes('right: 0'), false)
  assert.equal(running.includes('top: calc(100% + 6px)'), false)
  assert.match(CSS, /\.dsg-running-section \+ \.dsg-running-section[^}]*border-top/s)

  const profileTrigger = block('.dsg-profile-trigger {')
  assert.match(profileTrigger, /width:\s*24px/)
  assert.match(profileTrigger, /height:\s*24px/)
  const profilePopover = block('.dsg-profile-popover {')
  assert.equal(/left:\s*0/.test(profilePopover), false)
  assert.equal(/right:\s*auto/.test(profilePopover), false)
  assert.match(profilePopover, /white-space:\s*normal/)
  assert.match(profilePopover, /overflow-y:\s*auto/)
  assert.match(block('.dsg-profile-item-icon {'), /display:\s*inline-flex/)
  assert.match(block('.dsg-profile-item[data-active="true"] {'), /font-weight:\s*600/)
  assert.match(block('.dsg-profile-item:disabled {'), /opacity:\s*\.45/)
  assert.match(block('.dsg-profile-footer-button:disabled {'), /opacity:\s*\.45/)
  assert.equal(CSS.includes('.dsg-root[dir="rtl"] .dsg-profile-popover'), false)
  assert.match(CSS, /\.dsg-root\[dir="rtl"\] \.dsg-profile-item \{ text-align:\s*right; \}/)
  assert.match(CSS, /\.dsg-root\[dir="rtl"\] \.dsg-profile-footer-button \{ text-align:\s*right; \}/)

  // Profile preview hierarchy & RTL arrow mirroring.
  assert.match(block('.dsg-dialog[data-kind="profile-preview"] {'), /width:\s*min\(560px, calc\(100vw - 24px\)\)/)
  assert.match(block('.dsg-profile-preview-list {'), /margin-inline-start:\s*10px/)
  assert.match(block('.dsg-profile-preview-change-title {'), /overflow-wrap:\s*anywhere/)
  assert.match(block('.dsg-profile-preview-change-detail {'), /margin-inline-start:\s*12px/)
  assert.match(CSS, /\.dsg-profile-preview-change-tag\[data-kind="archive"\] \{ color:\s*var\(--dsw-alias-label-secondary/)
  assert.match(CSS, /\.dsg-root\[dir="rtl"\] \.dsg-profile-preview-arrow \{ transform:\s*scaleX\(-1\); \}/)
  assert.match(CSS, /\.dsg-dialog\[data-kind="profile-manage"\] \{ width:\s*min\(420px/)

  // Toast data-kind visual differentiation & action link.
  for (const kind of ['error', 'success', 'info']) {
    assert.match(CSS, new RegExp(`\\.dsg-toast\\[data-kind="${kind}"\\]`))
  }
  assert.match(block('.dsg-toast-action {'), /text-decoration:\s*underline/)

  // Search hidden-matches bar & settings card styles.
  assert.match(CSS, /\.dsg-search-hidden \{/)
  assert.match(CSS, /\.dsg-search-hidden-label \{/)
  assert.match(CSS, /\.dsg-search-hidden-action \{/)
  assert.match(CSS, /\.dsg-onboarding \{/)
  assert.match(CSS, /\.dsg-empty-state \{/)
  assert.match(CSS, /\.dsg-settings-docs \{/)
  assert.match(CSS, /\.dsg-settings-docs-link \{/)
  assert.match(CSS, /\.dsg-config-confirm/)
  assert.match(CSS, /\.dsg-config-dependent \{[^}]*margin-left:\s*18px/)
  assert.doesNotMatch(CSS, /dsg-config-checkbox/)
  assert.doesNotMatch(CSS, /dsg-skill-repair-button/)
})

test('smart organize CSS: pinned dock, preview layout, container-query cascade order, RTL and typography', () => {
  for (const selector of [
    '.dsg-organize-dialog',
    '.dsg-organize-dock',
    '.dsg-organize-preview',
    '.dsg-organize-group',
    '.dsg-organize-item',
    '.dsg-organize-pending',
    '.dsg-organize-warnings',
    '.dsg-organize-reason',
    '.dsg-organize-close',
  ]) {
    assert.ok(CSS.includes(selector + ' {'), `${selector} must exist`)
  }
  // Scope pane must not clip left candidate pane.
  assert.equal(/\.dsg-organize-pane-scope\s*\{[^}]*overflow:\s*hidden/s.test(CSS), false)
  assert.match(CSS, /\.dsg-organize-preview \{ display: flex; flex-direction: column; gap: 10px; \}/)
  assert.match(CSS, /\.dsg-organize-item-title \{[^}]*text-overflow: ellipsis/s)
  assert.match(CSS, /\.dsg-organize-item-actions \.dsg-organize-link \{[^}]*flex: none;[^}]*white-space: nowrap;/s)
  assert.match(CSS, /\.dsg-organize-item-actions \.dsg-organize-target \{[^}]*min-inline-size: 0;/s)
  assert.match(CSS, /\.dsg-organize-pending \{[^}]*border: 0\.5px dashed/s)
  assert.match(CSS, /\.dsg-organize-warnings \{[^}]*var\(--dsw-alias-state-warning/s)
  assert.match(CSS, /\.dsg-organize-item \{[^}]*border-top:/s)
  assert.match(CSS, /\.dsg-organize-backdrop\[dir="rtl"\] \.dsg-organize-mode,\s*\.dsg-organize-backdrop\[dir="rtl"\] \.dsg-organize-item-title,\s*\.dsg-organize-backdrop\[dir="rtl"\] \.dsg-organize-group-name \{ text-align: right; \}/)

  // Additive cascade order: organize rules sit after profile rules, and narrow
  // @container preview rules sit after base .dsg-organize-group-tools grid rules.
  assert.ok(CSS.indexOf('.dsg-organize-dialog {') > CSS.indexOf('.dsg-profile-item-check'))
  const baseToolsIdx = CSS.indexOf('.dsg-organize-group-tools {')
  const narrowContainerIdx = CSS.lastIndexOf('@container (max-width: 520px)')
  assert.ok(baseToolsIdx !== -1 && narrowContainerIdx > baseToolsIdx, 'narrow @container override must follow base .dsg-organize-group-tools')

  // Shared typography & theme tokens outside sidebar layout.
  const typography = CSS.match(/\.dsg-root,\s*\.dsg-organize-backdrop\s*\{([^}]+)\}/)?.[1] ?? ''
  assert.match(typography, /font-size: inherit;/)
  assert.match(typography, /font-family: inherit;/)
  assert.match(typography, /line-height: 1\.4;/)
  assert.match(typography, /color: var\(--dsw-alias-label-primary, CanvasText\);/)
  for (const size of [10, 11, 12, 13, 14]) assert.match(typography, new RegExp(`--dsg-font-${size}:`))
  assert.doesNotMatch(typography, /^\s*(?:display|flex-direction|height|min-height):/m)
  assert.match(CSS, /\.dsg-organize-backdrop :is\(button, input, select, textarea\) \{ font-family: inherit; \}/)
})

test('public en/zh copy contracts remain intact', () => {
  assert.equal(zh['view.title'], '自由分组')
  assert.equal(zh['onboarding.title'], '自由分组')
  assert.equal(en['onboarding.title'], 'Free Groups')
  assert.equal(zh['archive.hidden'], '隐藏已归档')
  assert.equal(zh['archive.all'], '全部对话（显示已归档）')
  assert.equal(zh['archive.only'], '仅显示已归档')
  assert.equal(en['archive.hidden'], 'Hide archived')
  assert.equal(en['archive.all'], 'All conversations (archived shown)')
  assert.equal(en['archive.only'], 'Archived only')
  assert.equal(zh['footer.toGroups'], '切换到自由分组视图')
  assert.equal(zh['footer.toWorkspace'], '返回默认工作区视图')
  assert.equal(en['footer.toGroups'], 'Switch to free grouping view')
  assert.equal(en['footer.toWorkspace'], 'Back to default workspace view')
  assert.equal(Object.hasOwn(zh, 'footer.switchLabel'), false)
  assert.equal(Object.hasOwn(en, 'footer.switchLabel'), false)
  assert.equal(zh['group.newSession'], '新建会话')
  assert.equal(en['group.newSession'], 'New session')
  assert.equal(zh['group.addSession'], '在分组内新建会话')
  assert.equal(en['group.addSession'], 'New session in this group')
  assert.equal(zh['group.color'], '修改颜色')
  assert.equal(en['group.color'], 'Change color')
  assert.equal(zh['dialog.moveGroup'], '移动分组')
  assert.equal(zh['dialog.moveSession'], '归入分组')
  assert.equal(en['dialog.moveGroup'], 'Move group')
  assert.equal(en['dialog.moveSession'], 'Assign session to group')
  assert.equal(Object.hasOwn(zh, 'dialog.moveTo'), false)
  assert.equal(Object.hasOwn(en, 'dialog.moveTo'), false)
  assert.equal(zh['dialog.moveAndDelete'], '转移后删除')
  assert.equal(en['dialog.moveAndDelete'], 'Reassign and delete')
  assert.equal(zh['session.fork'], '分叉会话')
  assert.equal(zh['session.copyId'], '复制 Session ID')
  assert.equal(en['session.fork'], 'Fork session')
  assert.equal(en['session.copyId'], 'Copy Session ID')
  assert.equal(zh['session.moveUp'], '上移')
  assert.equal(zh['session.moveDown'], '下移')
  assert.equal(en['session.moveUp'], 'Move up')
  assert.equal(en['session.moveDown'], 'Move down')
  assert.equal(zh['drag.sessionIntoGroup'], '放入『{name}』')
  assert.equal(en['drag.sessionIntoGroup'], 'Drop into “{name}”')
  assert.equal(zh['drag.sessionOut'], '移出分组')
  assert.equal(en['drag.sessionOut'], 'Remove from group')
  assert.equal(en['profiles.preview.archiveChanged'], 'Archive state changed')
  assert.equal(zh['blocked.empty'], '没有等待用户介入的会话')
  assert.equal(zh['unread.empty'], '没有未读会话')
  assert.equal(zh['about.resetLayout'], '恢复默认显示')
  assert.match(zh['about.scope'], /不会删除或调整分组/)
  assert.match(en['about.scope'], /does not delete or change groups/i)
  assert.equal(zh['config.requiresControlApi'], '需要先开启 AI 控制接口')
  assert.equal(en['config.requiresControlApi'], 'Requires AI control API')
  assert.equal(zh['sessions.expand'].other, '展开其余 {n} 个会话')
  assert.equal(zh['sessions.collapse'], '收起')
})
