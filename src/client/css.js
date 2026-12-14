/**
 * Plugin stylesheet. Injected once into the host document when the groups view
 * mounts; removed by the plugin lifecycle (`ctx.effect` returns the disposer).
 * Uses DSH theme variables with light/dark-safe fallbacks.
 *
 * Typography + spacing contract (V1.1 patch 0.2.2): this plugin has **no
 * font-size setting and no typography config**. The host sidebar base is
 * authoritative: the official DSH 2.0.18 sidebar root sets `font-size: 14px`
 * and the official workspace rows inherit that font-family. `.dsg-root`
 * therefore inherits family/size and only pins the official metrics with the
 * theme tokens (verified in `dsh-client-ui-theme` 2.0.18:
 * `--dsw-font-s-14-font-size`, `--dsw-font-xs-13-font-size`,
 * `--dsw-font-xxs-12-font-size`, `--dsw-font-xxxs-11-font-size`) plus px
 * fallbacks for older hosts.
 *
 * Spacing follows the official `dsh-client-ui-workspace` 2.0.18 chrome: rows
 * are `height 34/32` with `padding: 0 8px` and `gap: 6px`; the section header
 * is a single 36px row (28px controls + official 36px rhythm) with an optional
 * 30px search row below it; tree rows breathe at a 2px vertical gap; group
 * guides sit at the parent caret tip (x=16) as a 2px line with 4px content
 * padding (still 20px of indent per level); menus/dialogs use 30px items /
 * 16px padding. 0.2.6 adds the six-color group palette and selection-dialog
 * footer styling.
 *
 * Surfaces are theme-aware (0.2.2): menus/dropdowns use the official menu
 * surface token (`--dsw-specific-menu`), dialogs use `--dsw-alias-bg-layer-2`,
 * inputs use `--dsw-alias-bg-layer-1`, and borders use the `--dsw-alias-border-l2/
 * l3/l4` hairlines. No surface hard-codes `#fff`, so `body[data-ds-dark-theme]`
 * keeps high-contrast text on dark surfaces.
 */

/** Style-element id used to keep exactly one copy per page. */
export const STYLE_ID = 'dsh-session-grove/css'

export const CSS = `
.dsg-root {
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  min-height: 0;
  height: 100%;
  /* 0.2.6 preset group palette: theme token first, readable hex fallback last. */
  --dsg-color-blue: var(--dsw-alias-state-business-primary, #4d6bfe);
  --dsg-color-green: var(--dsw-alias-state-success, #2da44e);
  --dsg-color-orange: var(--dsw-alias-state-warning, #d29922);
  --dsg-color-red: var(--dsw-alias-state-danger, #f85149);
  --dsg-color-purple: var(--dsw-alias-state-purple, #8250df);
  --dsg-color-gray: var(--dsw-alias-label-tertiary, #6e7781);
  --dsg-color-teal: #14b8a6;
  --dsg-color-pink: #ec4899;
  --dsg-color-brown: #8b5e34;
  --dsg-color-cyan: #0891b2;
  --dsg-color-navy: #1e40af;
  --dsg-color-magenta: #d946ef;
}
.dsg-root, .dsg-organize-backdrop {
  /* No plugin font setting exists: consume the host's inherited font/size. */
  font-size: inherit;
  font-family: inherit;
  line-height: 1.4;
  color: var(--dsw-alias-label-primary, CanvasText);
  /* Fixed sizes below come from the official theme tokens (px fallback). */
  --dsg-font-14: var(--dsw-font-s-14-font-size, 14px);
  --dsg-font-13: var(--dsw-font-xs-13-font-size, 13px);
  --dsg-font-12: var(--dsw-font-xxs-12-font-size, 12px);
  --dsg-font-11: var(--dsw-font-xxxs-11-font-size, 11px);
  --dsg-font-10: 10px;
}
/* Form controls do not inherit the host font family by default. */
.dsg-root button, .dsg-root input { font-family: inherit; }
.dsg-organize-backdrop :is(button, input, select, textarea) { font-family: inherit; }
/* Watchdog for plugin-level (non-chrome) widgets. */
.dsg-root .dsg-header-search-row { min-width: 0; }
.dsg-header {
  display: flex;
  flex-direction: column;
  gap: 8px;
  /* Official section-header rhythm: 28px controls inside a 36px row band
   * (4px top + 4px bottom); the optional search row adds 8px + 30px. */
  padding: 4px 8px;
  flex: none;
  min-width: 0;
}
.dsg-header-row {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  height: 28px;
}
.dsg-header-title {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex: 1;
  min-width: 0;
  /* The profile popover is anchored inside this row: no clipping of the
   * absolutely positioned menu; the label itself ellipsizes. */
  overflow: visible;
  font-size: var(--dsg-font-14, 14px);
  line-height: 20px;
  /* Match the shipped workspace section label: neutral, no plugin accent. */
  font-weight: 400;
  color: var(--dsw-alias-label-secondary, CanvasText);
  white-space: nowrap;
}
.dsg-header-label { flex: 0 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
/* 0.4.0-beta.64 (spec §6.3/§6.6): in the tiny-sidebar compact state hide only
 * the label text. The .dsg-header-title box stays in layout (it is the
 * measurement source), and the profile chevron plus the title tooltip stay
 * reachable. */
[data-title-collapsed="true"] .dsg-header-label { display: none; }
.dsg-header-actions { display: inline-flex; align-items: center; gap: 4px; flex: none; }
/* Status counters sit left of the view controls, with one empty 28px button of
 * separation to prevent accidental view switches. */
.dsg-status-actions { display: inline-flex; align-items: center; gap: 2px; margin-right: 28px; flex: none; }
.dsg-status-action-wrap { position: relative; display: inline-flex; flex: none; }
.dsg-status-action {
  appearance: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 3px;
  box-sizing: border-box;
  min-width: 28px;
  height: 28px;
  padding: 0 5px;
  border: 0;
  border-radius: var(--dsw-radius-sm, 6px);
  background: transparent;
  color: var(--dsw-alias-label-secondary, CanvasText);
  cursor: pointer;
  font: inherit;
}
.dsg-status-action:hover { background: var(--dsw-alias-interactive-bg-hover, color-mix(in srgb, CanvasText 10%, transparent)); color: var(--dsw-alias-label-primary, CanvasText); }
.dsg-status-action:focus-visible { outline: 2px solid var(--dsw-alias-state-business-primary, CanvasText); outline-offset: -2px; }
.dsg-status-action[data-count="0"] { color: var(--dsw-alias-label-secondary, color-mix(in srgb, CanvasText 75%, transparent)); }
.dsg-status-action[data-count="0"] .dsg-status-action-count { color: var(--dsw-alias-label-caption, color-mix(in srgb, CanvasText 55%, transparent)); }
.dsg-status-action-icon { width: 16px; height: 16px; display: inline-flex; align-items: center; justify-content: center; flex: none; }
.dsg-status-action-count { min-width: 8px; font-size: var(--dsg-font-11, 11px); line-height: 16px; text-align: center; font-variant-numeric: tabular-nums; }
/* 220–264px narrow sidebar: remove the intentional blank separator, tighten
 * controls and allow graceful wrap so "New Group" never overflows or clips. */
.dsg-root[data-narrow="true"] .dsg-header-row { height: auto; min-height: 28px; flex-wrap: wrap; gap: 4px; }
.dsg-root[data-narrow="true"] .dsg-header-actions { gap: 2px; flex: 0 1 auto; flex-wrap: wrap; justify-content: flex-end; min-width: 0; max-width: 100%; }
.dsg-root[data-narrow="true"] .dsg-header-title { gap: 2px; }
.dsg-root[data-narrow="true"] .dsg-status-actions { margin-right: 0; gap: 1px; }
.dsg-root[data-narrow="true"] .dsg-status-action { min-width: 22px; height: 24px; padding: 0 2px; gap: 1px; }
.dsg-root[data-narrow="true"] .dsg-status-action[data-count="0"] .dsg-status-action-count { display: none; }
/* Optional second row: the existing SearchBox (30px) under the title row. */
.dsg-header-search-row { align-items: center; gap: 4px; height: 30px; }
.dsg-root[data-narrow="true"] .dsg-header-search-row { flex-wrap: nowrap; height: 30px; }
.dsg-search { position: relative; display: flex; flex: 1 1 auto; min-width: 0; }
.dsg-search-input {
  width: 100%;
  min-width: 0;
  height: 30px;
  box-sizing: border-box;
  padding: 0 8px;
  font-size: var(--dsg-font-13, 13px);
  line-height: 18px;
  color: var(--dsw-alias-label-primary, CanvasText);
  background: var(--dsw-alias-bg-layer-1, Canvas);
  border: 0.5px solid var(--dsw-alias-border-l3, color-mix(in srgb, CanvasText 22%, transparent));
  border-radius: var(--dsw-radius-sm, 6px);
  outline: none;
}
.dsg-search-input::placeholder { color: var(--dsw-alias-label-secondary, CanvasText); }
.dsg-search-input:focus { border-color: var(--dsw-alias-state-business-primary, #4d6bfe); }
.dsg-search-results {
  position: absolute;
  z-index: 65;
  top: calc(100% + 4px);
  left: 0;
  right: 0;
  max-height: 320px;
  overflow-y: auto;
  padding: 6px 10px;
  display: flex;
  flex-direction: column;
  gap: 2px;
  border-radius: var(--dsw-radius-md, 8px);
  /* Official menu/popover material: theme-aware in light and dark. */
  background: var(--dsw-specific-menu, var(--dsw-alias-bg-layer-2, Canvas));
  color: var(--dsw-alias-label-primary, CanvasText);
  border: 0.5px solid var(--dsw-alias-border-l2, color-mix(in srgb, CanvasText 18%, transparent));
  box-shadow: var(--dsw-elevation-prominent, 0 8px 24px rgba(0,0,0,.18));
  backdrop-filter: var(--dsw-menu-backdrop-filter, none);
}
.dsg-search-result { display: flex; align-items: center; gap: 8px; min-width: 0; padding: 6px 10px; border-radius: 5px; cursor: pointer; color: var(--dsw-alias-label-primary, CanvasText); }
.dsg-search-result[data-active="true"] { background: var(--dsw-alias-interactive-bg-hover, color-mix(in srgb, CanvasText 12%, transparent)); }
.dsg-search-result[data-archived="true"] { opacity: .55; cursor: not-allowed; }
.dsg-search-result-title { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: var(--dsg-font-14, 14px); line-height: 20px; color: var(--dsw-alias-label-primary, CanvasText); }
.dsg-search-result-meta { flex: none; max-width: 45%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: var(--dsg-font-12, 12px); line-height: 20px; color: var(--dsw-alias-label-secondary, CanvasText); }
.dsg-search-result-badge { flex: none; font-size: var(--dsg-font-10, 10px); line-height: 16px; padding: 0 5px; border-radius: 999px; background: var(--dsw-alias-interactive-bg-hover, color-mix(in srgb, CanvasText 12%, transparent)); color: var(--dsw-alias-label-secondary, CanvasText); }
.dsg-search-empty { padding: 8px; font-size: var(--dsg-font-13, 13px); color: var(--dsw-alias-label-secondary, CanvasText); text-align: center; }
.dsg-search-hidden {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 4px 8px;
  margin-top: 4px;
  padding: 6px 8px;
  border-top: 0.5px solid var(--dsw-alias-border-l2, color-mix(in srgb, CanvasText 15%, transparent));
  font-size: var(--dsg-font-12, 12px);
  line-height: 16px;
  color: var(--dsw-alias-label-secondary, CanvasText);
}
.dsg-search-hidden-label { flex: 1 1 auto; min-width: 0; overflow-wrap: anywhere; }
.dsg-search-hidden-action {
  appearance: none;
  flex: none;
  border: 0;
  background: transparent;
  padding: 2px 4px;
  border-radius: 4px;
  font: inherit;
  font-weight: 500;
  color: var(--dsw-alias-state-business-primary, #4d6bfe);
  cursor: pointer;
}
.dsg-search-hidden-action:hover { text-decoration: underline; background: var(--dsw-alias-interactive-bg-hover, color-mix(in srgb, CanvasText 8%, transparent)); }
.dsg-search-hidden-action:focus-visible { outline: 2px solid var(--dsw-alias-state-business-primary, #4d6bfe); outline-offset: -1px; }
.dsg-resize-handle {
  position: fixed;
  top: 0;
  bottom: 0;
  width: 6px;
  z-index: 30;
  cursor: col-resize;
  touch-action: none;
  background: transparent;
  border: none;
  padding: 0;
  outline: none;
}
.dsg-resize-handle::after {
  content: '';
  position: absolute;
  top: 0;
  bottom: 0;
  left: 2px;
  width: 2px;
  border-radius: 2px;
  background: transparent;
  transition: background .12s ease, opacity .12s ease;
}
.dsg-resize-handle:hover::after,
.dsg-resize-handle[data-dragging="true"]::after { background: var(--dsw-alias-state-business-primary, #4d6bfe); opacity: .6; }
.dsg-resize-handle:focus-visible { outline: 2px solid var(--dsw-alias-state-business-primary, #4d6bfe); outline-offset: -2px; }
.dsg-icon-button {
  appearance: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  padding: 0;
  border: none;
  border-radius: var(--dsw-radius-sm, 6px);
  background: transparent;
  color: var(--dsw-alias-label-secondary, CanvasText);
  cursor: pointer;
  flex: none;
}
.dsg-icon-button:hover { background: var(--dsw-alias-interactive-bg-hover, color-mix(in srgb, CanvasText 10%, transparent)); color: var(--dsw-alias-label-primary, CanvasText); }
.dsg-icon-button:focus-visible { outline: 2px solid var(--dsw-alias-state-business-primary, CanvasText); outline-offset: -2px; }
.dsg-icon-button[aria-expanded="true"] { color: var(--dsw-alias-state-business-primary, CanvasText); background: color-mix(in srgb, var(--dsw-alias-state-business-primary, CanvasText) 14%, transparent); }
/* 0.4.0-beta.62 §5.3/§5.6: archive-locked buttons keep their focus ring and
 * click handler (the handler toasts the reason); only the surface is muted and
 * the cursor neutral. Never pointer-events: none and never the native disabled
 * attribute — keyboard users must still reach and read the reason. */
.dsg-icon-button[aria-disabled="true"],
.dsg-icon-button[data-disabled="true"] { opacity: .45; cursor: default; }
.dsg-icon-button[aria-disabled="true"]:hover,
.dsg-icon-button[data-disabled="true"]:hover { background: transparent; color: var(--dsw-alias-label-secondary, CanvasText); }
.dsg-root[data-narrow="true"] .dsg-header-actions .dsg-icon-button { width: 24px; height: 24px; }
.dsg-text-button {
  appearance: none;
  border: 0.5px solid var(--dsw-alias-border-l3, rgba(128,128,128,.35));
  background: transparent;
  color: var(--dsw-alias-label-secondary, CanvasText);
  border-radius: var(--dsw-radius-sm, 6px);
  min-height: 28px;
  height: auto;
  padding: 4px 8px;
  font-size: var(--dsg-font-13, 13px);
  line-height: 20px;
  white-space: normal;
  cursor: pointer;
  flex: none;
}
.dsg-text-button:hover { background: var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,.12)); }
/* 0.2.13: match the official workspace top rhythm: a 36px section header,
 * 4px header bottom, and 6px before the first group row instead of 2px. */
/* 0.2.17: symmetric top-level inset so group/session rows never touch the
 * right frame (left and right both 8px; header matches). */
.dsg-tree { display: flex; flex-direction: column; gap: 2px; flex: 1; min-height: 0; overflow-y: auto; padding: 6px 8px 8px; /* Inserting the placeholder must push the following rows down instead of scroll-anchoring them back into place. */ overflow-anchor: none; }
.dsg-group-row, .dsg-session-row {
  position: relative;
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  border-radius: var(--dsw-radius-sm, 6px);
  cursor: pointer;
  user-select: none;
}
.dsg-group-row { height: 34px; padding: 0 8px; font-weight: 500; }
/* 0.2.6 palette: the chosen color lives on the row and colors the icon plus the
 * child guide line (accent marker); unknown/missing color falls back to blue. */
.dsg-group[data-color="blue"] { --dsg-group-color: var(--dsg-color-blue); }
.dsg-group[data-color="green"] { --dsg-group-color: var(--dsg-color-green); }
.dsg-group[data-color="orange"] { --dsg-group-color: var(--dsg-color-orange); }
.dsg-group[data-color="red"] { --dsg-group-color: var(--dsg-color-red); }
.dsg-group[data-color="purple"] { --dsg-group-color: var(--dsg-color-purple); }
.dsg-group[data-color="gray"] { --dsg-group-color: var(--dsg-color-gray); }
.dsg-group[data-color="teal"] { --dsg-group-color: var(--dsg-color-teal); }
.dsg-group[data-color="pink"] { --dsg-group-color: var(--dsg-color-pink); }
.dsg-group[data-color="brown"] { --dsg-group-color: var(--dsg-color-brown); }
.dsg-group[data-color="cyan"] { --dsg-group-color: var(--dsg-color-cyan); }
.dsg-group[data-color="navy"] { --dsg-group-color: var(--dsg-color-navy); }
.dsg-group[data-color="magenta"] { --dsg-group-color: var(--dsg-color-magenta); }
.dsg-group-row:hover, .dsg-session-row:hover { background: var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,.1)); }
.dsg-group-row[data-drop-active="true"] { background: var(--dsw-alias-state-business-primary-fade, rgba(77,107,254,.14)); }
.dsg-group-row[draggable="true"] { cursor: grab; }
.dsg-group-row[data-dragging="true"] { opacity: .55; }
.dsg-group-row[data-drop-forbidden="true"] { background: var(--dsw-alias-state-danger-fade, rgba(248,81,73,.14)); cursor: no-drop; }
/* Child-group body slots: always n+1 per expanded group, never between sessions. */
.dsg-group-drop-slot {
  position: relative;
  flex: none;
  height: 6px;
  margin: 0 2px;
  border-radius: 3px;
  transition: background .1s ease, height .1s ease;
}
.dsg-group-drop-slot:hover { background: var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,.12)); }
/* Active child slot expands from the 6px hit area to a full 34px group-row
 * placeholder so the surrounding child groups physically separate. */
.dsg-group-drop-slot[data-drop-active="true"] {
  height: 34px;
  background: transparent;
  padding: 0;
}
.dsg-group-drop-slot[data-drop-forbidden="true"] { background: var(--dsw-alias-state-danger-fade, rgba(248,81,73,.2)); cursor: no-drop; }
.dsg-group-line[data-empty="true"] .dsg-group-drop-slot { height: 12px; }
.dsg-group-line[data-empty="true"] .dsg-group-drop-slot[data-drop-active="true"] { height: 34px; }
.dsg-group-caret { width: 16px; height: 16px; display: inline-flex; align-items: center; justify-content: center; color: var(--dsw-alias-label-tertiary, CanvasText); flex: none; }
/* 0.2.7 color hierarchy: group icon 100%, caret 85%, child guide 60%. The
 * custom property is set inline by GroupNode (colorHex wins over palette). */
.dsg-group > .dsg-group-row .dsg-group-caret { color: var(--dsg-group-color, var(--dsw-alias-label-tertiary, CanvasText)); opacity: .85; }
.dsg-group-icon { color: var(--dsg-group-color, var(--dsw-alias-label-secondary, CanvasText)); display: inline-flex; flex: none; }
.dsg-group-name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: var(--dsg-font-14, 14px); line-height: 20px; }
/* Count is always visible at the far right: row padding-right (8px) is the
 * right edge. Tabular 12/16 keeps two- and three-digit counts stable. */
.dsg-group-count { flex: none; min-width: 16px; text-align: right; font-size: var(--dsg-font-12, 12px); line-height: 16px; color: var(--dsw-alias-label-tertiary, CanvasText); font-variant-numeric: tabular-nums; }
/* 0.4.0-beta.62 §5.6: lock (archived) / archive (contains archived) badge after
 * the name. Icons only; the row gap handles spacing and the flex order mirrors
 * the placement under RTL, so no physical margin or alignment is pinned here. */
.dsg-group-badge { flex: none; width: 16px; height: 16px; display: inline-flex; align-items: center; justify-content: center; color: var(--dsw-alias-label-tertiary, CanvasText); }
.dsg-group-badge-contains { opacity: .7; }
.dsg-group-actions, .dsg-session-actions {
  position: absolute;
  inset-inline-end: 6px;
  top: 50%;
  transform: translateY(-50%);
  z-index: 2;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex: none;
  padding-inline-start: 14px;
  border-radius: var(--dsw-radius-sm, 6px);
  background: linear-gradient(
    to right,
    transparent,
    var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-layer-1, Canvas)) 14px,
    var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-layer-1, Canvas))
  );
  opacity: 0;
  pointer-events: none;
  transition: opacity .12s ease;
}
.dsg-group-row:hover .dsg-group-actions, .dsg-group-row:focus-within .dsg-group-actions,
.dsg-session-row:hover .dsg-session-actions, .dsg-session-row:focus-within .dsg-session-actions { opacity: 1; pointer-events: auto; }
/* Keyboard focus ring on both row types (the row itself is tabbable). */
.dsg-group-row:focus-visible, .dsg-session-row:focus-visible { outline: 2px solid var(--dsw-alias-state-business-primary, CanvasText); outline-offset: -2px; }
/* 0.2.6: row actions match the 28x28 header buttons (16px glyph, 4px gap) so the
 * hover hit area is finger/mouse safe; row heights stay 34/32. */
.dsg-group-actions .dsg-icon-button, .dsg-session-actions .dsg-icon-button { width: 28px; height: 28px; }
.dsg-group-body { display: flex; flex-direction: column; gap: 2px; }
/* 0.2.7 unified indent guide (groups + ungrouped): content starts at 20px
 * (16px rail + 4px content padding), the 2px line is centered at x=16 and
 * inset 2px from the body's top/bottom. The group variant is color-mixed at
 * 60%; the ungrouped inbox uses label-tertiary at 45%. Pseudo-element means the
 * guide spans sessions, child groups, placeholders and virtual spacers without
 * consuming layout width; collapsed groups render no body and therefore no line. */
.dsg-group-line {
  position: relative;
  margin-left: 16px;
  padding-left: 4px;
  border-left: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-height: 24px;
}
.dsg-group-line::before {
  content: '';
  position: absolute;
  left: -1px;
  top: 2px;
  bottom: 2px;
  width: 2px;
  border-radius: 1px;
  background: var(--dsw-alias-border-l2, rgba(128,128,128,.28));
  background: color-mix(in srgb, var(--dsw-alias-label-tertiary, #6e7781) 45%, transparent);
}
.dsg-group > .dsg-group-body > .dsg-group-line::before {
  background: var(--dsg-group-color, var(--dsw-alias-border-l2, rgba(128,128,128,.28)));
  background: color-mix(in srgb, var(--dsg-group-color, var(--dsw-alias-label-tertiary, #6e7781)) 60%, transparent);
}
/* Cap visual indentation at depth >= 4 (levels 4-8) so deep trees stay readable in narrow sidebars. */
.dsg-group[data-depth="4"] > .dsg-group-body > .dsg-group-line,
.dsg-group[data-depth="5"] > .dsg-group-body > .dsg-group-line,
.dsg-group[data-depth="6"] > .dsg-group-body > .dsg-group-line,
.dsg-group[data-depth="7"] > .dsg-group-body > .dsg-group-line,
.dsg-group[data-depth="8"] > .dsg-group-body > .dsg-group-line {
  margin-left: 0;
  padding-left: 0;
}
.dsg-group[data-depth="4"] > .dsg-group-body > .dsg-group-line::before,
.dsg-group[data-depth="5"] > .dsg-group-body > .dsg-group-line::before,
.dsg-group[data-depth="6"] > .dsg-group-body > .dsg-group-line::before,
.dsg-group[data-depth="7"] > .dsg-group-body > .dsg-group-line::before,
.dsg-group[data-depth="8"] > .dsg-group-body > .dsg-group-line::before {
  display: none;
}
/* Windowed ungrouped rows: only the visible slice + overscan is in the DOM;
 * the 2px gaps stay identical to a full list (top/bottom spacers preserve the
 * exact scroll height, see virtual-list.js). */
.dsg-virtual-list { gap: 2px; }
.dsg-virtual-spacer { flex: none; width: 100%; pointer-events: none; }
.dsg-group-line[data-empty="true"] { min-height: 24px; }
/* 0.2.8 empty-group / empty-ungrouped drop box: the same 32px dashed surface
 * as DropPlaceholder, centered with a 14px plus glyph and a 12px label. The
 * surrounding body owns drop handlers; the box only reflects the drop state. */
.dsg-empty-dropbox {
  box-sizing: border-box;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  width: 100%;
  min-width: 0;
  min-height: 32px;
  padding: 0 8px;
  border: 1px dashed var(--dsw-alias-border-l2, color-mix(in srgb, CanvasText 28%, transparent));
  border-radius: 6px;
  background: color-mix(in srgb, var(--dsw-alias-label-tertiary, CanvasText) 6%, transparent);
  color: var(--dsw-alias-label-tertiary, CanvasText);
  font-size: var(--dsg-font-12, 12px);
  line-height: 16px;
  overflow: hidden;
}
.dsg-empty-dropbox[data-drop-active="true"] {
  border-color: var(--dsw-alias-state-business-primary, #4d6bfe);
  background: var(--dsw-alias-state-business-primary-fade, rgba(77,107,254,.16));
  color: var(--dsw-alias-state-business-primary, #4d6bfe);
}
.dsg-empty-dropbox-plus { display: inline-flex; align-items: center; justify-content: center; width: 14px; height: 14px; flex: none; }
.dsg-empty-dropbox-label { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
/* 0.4.0-beta.62 §5.3/§5.6: an archived empty group is a read-only surface. The
 * component swaps the plus glyph for a lock; the box stays neutral and keeps no
 * accent even if a stale drop flag is set (the group body still owns the
 * reject handler, so dropping there reports the archive reason). */
.dsg-empty-dropbox[data-locked="true"],
.dsg-empty-dropbox.dsg-empty-dropbox-locked {
  border-color: var(--dsw-alias-border-l2, color-mix(in srgb, CanvasText 22%, transparent));
  background: color-mix(in srgb, var(--dsw-alias-label-tertiary, CanvasText) 4%, transparent);
  color: var(--dsw-alias-label-tertiary, CanvasText);
  cursor: default;
}
.dsg-empty-dropbox[data-locked="true"] .dsg-empty-dropbox-plus,
.dsg-empty-dropbox.dsg-empty-dropbox-locked .dsg-empty-dropbox-plus { opacity: .75; }
.dsg-empty-dropbox[data-locked="true"][data-drop-active="true"],
.dsg-empty-dropbox.dsg-empty-dropbox-locked[data-drop-active="true"] {
  border-color: var(--dsw-alias-border-l2, color-mix(in srgb, CanvasText 22%, transparent));
  background: color-mix(in srgb, var(--dsw-alias-label-tertiary, CanvasText) 4%, transparent);
  color: var(--dsw-alias-label-tertiary, CanvasText);
}
.dsg-session-row { height: 32px; padding: 0 8px; }
.dsg-session-row[data-current="true"] { background: var(--dsw-alias-state-business-primary-fade, rgba(77,107,254,.16)); box-shadow: inset 2px 0 0 var(--dsw-alias-state-business-primary, #4d6bfe); }
.dsg-session-row[data-current="true"] .dsg-session-title { color: var(--dsw-alias-state-business-primary, #4d6bfe); font-weight: 500; }
.dsg-session-row[data-archived="true"] { opacity: .62; }
/* 0.4.0-beta.62 §5.6: dim the outermost archived group exactly once. A nested
 * archived group or an archived session row inside it resets to opacity 1 so the
 * .62 opacity is never composited twice (.62 × .62); pathOnly route ancestors
 * are not frozen and never dim, they only carry the "contains archived" hint. */
.dsg-group[data-archived="true"] { opacity: .62; }
.dsg-group[data-archived="true"] .dsg-group[data-archived="true"] { opacity: 1; }
.dsg-group[data-archived="true"] .dsg-session-row[data-archived="true"] { opacity: 1; }
.dsg-group[data-path-only="true"] { opacity: 1; }
.dsg-group[data-path-only="true"] > .dsg-group-row .dsg-group-name { color: var(--dsw-alias-label-secondary, CanvasText); }
/* Container archive lock is structural only: the row stays clickable and
 * focusable (open/rename/archive toggle/copy id remain legal), so the cursor is
 * neutral instead of the draggable grab. */
.dsg-session-row[data-structural-locked="true"] { cursor: default; }
/* Search reveal highlight (1.5 s, class removed by the component timer). */
.dsg-session-row.dsg-search-hit { background: var(--dsw-alias-state-business-primary-fade, rgba(77,107,254,.3)); animation: dsg-search-hit 1.5s ease-out; }
@keyframes dsg-search-hit {
  0% { background: var(--dsw-alias-state-business-primary-fade, rgba(77,107,254,.5)); }
  100% { background: transparent; }
}
/* 0.2.8 official session status cell: an always-present 16x20 leading slot.
 * Idle paints nothing (no transparent dot); ongoing is the official 14px
 * spinner; warning/done are 10px dots with a 6px currentColor core. */
.dsg-session-status {
  box-sizing: border-box;
  width: 16px;
  height: 20px;
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  position: relative;
  color: var(--dsw-alias-label-tertiary, CanvasText);
}
.dsg-status-dot { position: relative; width: 10px; height: 10px; flex: none; }
.dsg-status-dot::after {
  content: '';
  position: absolute;
  inset: 20%;
  border-radius: 50%;
  background: currentColor;
}
.dsg-status-dot[data-state="warning"] { color: var(--dsw-alias-state-warn-primary, #d29922); }
.dsg-status-dot[data-state="done"] { color: var(--dsw-alias-state-success-primary, #2da44e); }
.dsg-status-spinner { flex: none; color: var(--dsw-alias-label-tertiary, CanvasText); }
.dsg-status-spinner-motion { transform-origin: center; animation: dsg-state-dot-spin 1.5s linear infinite; }
.dsg-status-spinner-track, .dsg-status-spinner-arc { fill: none; stroke: currentColor; stroke-width: 2; stroke-linecap: round; }
.dsg-status-spinner-track { opacity: .25; }
.dsg-status-spinner-arc { stroke-dasharray: 18 150; stroke-dashoffset: -3; }
@keyframes dsg-state-dot-spin { to { transform: rotate(360deg); } }
@media (prefers-reduced-motion: reduce) {
  .dsg-status-spinner-motion { animation: none; }
}
.dsg-visually-hidden { clip: rect(0 0 0 0); white-space: nowrap; width: 1px; height: 1px; position: absolute; overflow: hidden; }
.dsg-session-title { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: var(--dsg-font-14, 14px); line-height: 20px; }
.dsg-session-badge { flex: none; font-size: var(--dsg-font-10, 10px); line-height: 16px; padding: 0 5px; border-radius: 999px; background: var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,.14)); color: var(--dsw-alias-label-secondary, CanvasText); }
.dsg-workspace-badge { display: none; flex: none; max-width: 40%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: var(--dsg-font-12, 12px); color: var(--dsw-alias-label-tertiary, CanvasText); }
.dsg-root:not([data-narrow="true"]) .dsg-session-row:hover .dsg-workspace-badge,
.dsg-root:not([data-narrow="true"]) .dsg-session-row:focus-within .dsg-workspace-badge { display: inline-block; }
.dsg-flat .dsg-workspace-badge { display: inline-block; }
/* 0.2.8 far-right trailing cell: official 10/16 tabular time (40px minimum so
 * relative strings align); a pending primary status swaps the time for the
 * official compact label (待审批 / 计划待审 / 待回答). Omitted when the host
 * timestamp is missing/invalid and no compact label applies. */
.dsg-session-time { flex: none; min-width: 40px; text-align: right; font-size: var(--dsg-font-10, 10px); line-height: 16px; color: var(--dsw-alias-label-tertiary, CanvasText); font-variant-numeric: tabular-nums; white-space: nowrap; }
/* At the 264px minimum the workspace badge yields its space to title/actions/
 * time. Gating on the applied sidebar width (not the viewport) avoids a
 * container-query containing block, which would trap fixed dialogs/backdrops
 * inside the sidebar. */
.dsg-root[data-narrow="true"] .dsg-workspace-badge { display: none; }
.dsg-ungrouped { display: flex; flex-direction: column; gap: 2px; margin-bottom: 4px; border-radius: var(--dsw-radius-sm, 6px); }
.dsg-ungrouped-header { display: flex; align-items: center; gap: 6px; height: 34px; padding: 0 8px; color: var(--dsw-alias-label-secondary, CanvasText); font-size: var(--dsg-font-14, 14px); line-height: 20px; font-weight: 400; }
.dsg-ungrouped-header[data-drop-active="true"] { background: var(--dsw-alias-state-business-primary-fade, rgba(77,107,254,.14)); }
.dsg-ungrouped-count { font-size: var(--dsg-font-12, 12px); font-weight: 400; color: var(--dsw-alias-label-tertiary, CanvasText); }
/* Drag insertion placeholder (0.2.4): a real row-height gap, not a 2px line.
 * The height follows the target row (32 session / 34 group) via the inline
 * --dsg-drop-height custom property; accent surface/border is theme-aware. */
.dsg-drop-placeholder {
  box-sizing: border-box;
  flex: none;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 100%;
  min-width: 0;
  height: var(--dsg-drop-height, 32px);
  margin: 1px 0;
  border: 1px dashed var(--dsw-alias-state-business-primary, #4d6bfe);
  border-radius: var(--dsw-radius-sm, 6px);
  background: var(--dsw-alias-state-business-primary-fade, rgba(77,107,254,.16));
  color: var(--dsw-alias-state-business-primary, #4d6bfe);
  font-size: var(--dsg-font-12, 12px);
  line-height: 16px;
  font-weight: 500;
  overflow: hidden;
  pointer-events: auto;
  animation: dsg-drop-placeholder-in .12s ease-out;
}
.dsg-drop-placeholder-label {
  max-width: 100%;
  padding: 0 8px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.dsg-group-drop-slot .dsg-drop-placeholder { margin: 0; height: 34px; }
@keyframes dsg-drop-placeholder-in {
  from { opacity: 0; transform: scaleY(.65); }
  to { opacity: 1; transform: none; }
}
.dsg-floating-label { position: fixed; z-index: 60; box-sizing: border-box; max-width: min(280px, calc(100vw - 44px)); pointer-events: none; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; transform: translate(12px, 10px); padding: 2px 8px; border-radius: 999px; font-size: var(--dsg-font-12, 12px); color: var(--dsw-alias-label-inverse, Canvas); background: var(--dsw-alias-state-business-primary, #4d6bfe); box-shadow: 0 2px 8px rgba(0,0,0,.18); }
.dsg-drag-ghost { opacity: .65; }
.dsg-empty { padding: 8px; font-size: var(--dsg-font-13, 13px); color: var(--dsw-alias-label-tertiary, CanvasText); text-align: center; }
.dsg-banner { margin: 6px 2px 8px; padding: 8px 10px; border-radius: 6px; font-size: var(--dsg-font-12, 12px); display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }
.dsg-banner[data-kind="warning"] { background: var(--dsw-alias-state-warning-fade, rgba(210,153,34,.14)); color: var(--dsw-alias-label-primary, CanvasText); }
.dsg-banner[data-kind="error"] { background: var(--dsw-alias-state-danger-fade, rgba(248,81,73,.14)); color: var(--dsw-alias-label-primary, CanvasText); }
.dsg-banner-text { flex: 1 1 140px; min-width: 0; overflow-wrap: anywhere; }
/* Menus/dropdowns share the official translucent menu surface token. */
.dsg-menu { position: fixed; z-index: 70; box-sizing: border-box; min-width: 160px; max-width: min(360px, calc(100vw - 16px)); padding: 6px; border-radius: var(--dsw-radius-md, 8px); background: var(--dsw-specific-menu, var(--dsw-alias-bg-layer-2, Canvas)); color: var(--dsw-alias-label-primary, CanvasText); border: 0.5px solid var(--dsw-alias-border-l3, color-mix(in srgb, CanvasText 18%, transparent)); box-shadow: var(--dsw-elevation-prominent, 0 8px 24px rgba(0,0,0,.18)); backdrop-filter: var(--dsw-menu-backdrop-filter, none); display: flex; flex-direction: column; gap: 2px; max-height: 60vh; overflow-y: auto; }
.dsg-menu-item { appearance: none; border: none; background: transparent; text-align: left; font-size: var(--dsg-font-13, 13px); line-height: 20px; color: var(--dsw-alias-label-primary, CanvasText); height: 30px; min-width: 0; padding: 0 10px; border-radius: 5px; cursor: pointer; display: flex; align-items: center; gap: 8px; }
.dsg-menu-item-label { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dsg-menu-item:hover { background: var(--dsw-alias-interactive-bg-hover, color-mix(in srgb, CanvasText 12%, transparent)); }
.dsg-menu-item:disabled { opacity: .45; cursor: default; }
/* Archive-locked entries use aria-disabled (focusable; clicking toasts the
 * reason) while native-disabled boundary rows keep the :disabled rule above.
 * Neither variant may use pointer-events: none or the native attribute. */
.dsg-menu-item[aria-disabled="true"],
.dsg-menu-item[data-disabled="true"] { color: var(--dsw-alias-label-tertiary, CanvasText); cursor: default; }
.dsg-menu-item[aria-disabled="true"]:hover,
.dsg-menu-item[data-disabled="true"]:hover { background: transparent; }
.dsg-menu-separator { height: 1px; margin: 3px 2px; background: var(--dsw-alias-border-l2, color-mix(in srgb, CanvasText 15%, transparent)); }
.dsg-menu-section { padding: 6px 10px 2px; font-size: var(--dsg-font-11, 11px); color: var(--dsw-alias-label-secondary, CanvasText); }
/* View-options popover: positioned by useFloatingPanel against the 28px header
 * icon button; the CSS box only carries the first-frame fallback size. */
.dsg-view-options { position: relative; display: inline-flex; flex: none; }
.dsg-view-options-popover {
  /* 0.4.0-beta.64 §6.4: the physical side anchors are gone (JS writes
   * left/top) and the border box is the design unit, so a measured width never
   * grows by its own padding. The 200-360px window keeps long locale labels
   * readable; the vh cap is only the static fallback, the real cap follows the
   * space left around the trigger (I7). */
  position: fixed;
  left: 0;
  top: 0;
  z-index: 72;
  box-sizing: border-box;
  min-width: min(200px, calc(100vw - 16px));
  max-width: min(360px, calc(100vw - 16px));
  max-height: calc(100vh - 24px);
  overflow-y: auto;
  overscroll-behavior: contain;
  padding: 6px;
  display: flex;
  flex-direction: column;
  gap: 2px;
  border-radius: var(--dsw-radius-md, 8px);
  background: var(--dsw-specific-menu, var(--dsw-alias-bg-layer-2, Canvas));
  color: var(--dsw-alias-label-primary, CanvasText);
  border: 0.5px solid var(--dsw-alias-border-l2, color-mix(in srgb, CanvasText 18%, transparent));
  box-shadow: var(--dsw-elevation-prominent, 0 8px 24px rgba(0,0,0,.18));
  backdrop-filter: var(--dsw-menu-backdrop-filter, none);
}
.dsg-view-option { width: 100%; height: 30px; }
.dsg-view-option[data-active="true"] { color: var(--dsw-alias-label-primary, CanvasText); background: var(--dsw-alias-interactive-bg-hover, color-mix(in srgb, CanvasText 12%, transparent)); }
.dsg-view-option-label { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dsg-view-option-check { display: inline-flex; flex: none; width: 16px; height: 16px; align-items: center; justify-content: center; color: var(--dsw-alias-state-business-primary, CanvasText); }
.dsg-view-options-divider { height: 0; margin: 4px 6px; border-top: 0.5px solid var(--dsw-alias-border-l2, color-mix(in srgb, CanvasText 16%, transparent)); }
/* 0.4.0-beta.62 §10: one labelled group per archive tri-state (sessions then
 * groups) so the two "hidden/all/only" rows cannot be confused. */
.dsg-view-options-section { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.dsg-view-options-section + .dsg-view-options-section { margin-top: 4px; padding-top: 4px; border-top: 0.5px solid var(--dsw-alias-border-l2, color-mix(in srgb, CanvasText 16%, transparent)); }
.dsg-view-options-section-title { padding: 2px 10px 3px; font-size: var(--dsg-font-11, 11px); line-height: 16px; font-weight: 500; color: var(--dsw-alias-label-secondary, CanvasText); text-align: start; }
.dsg-view-options-about { display: flex; flex-direction: column; gap: 1px; padding: 5px 8px 2px; font-size: var(--dsg-font-11, 11px); line-height: 16px; color: var(--dsw-alias-label-tertiary, CanvasText); }
.dsg-view-options-version { color: var(--dsw-alias-label-secondary, CanvasText); font-variant-numeric: tabular-nums; }
.dsg-view-options-scope { overflow-wrap: anywhere; }
/* 0.4.0-beta.63: one-line explanation under the two archive tri-states. */
.dsg-view-options-hint { padding: 2px 10px 4px; font-size: var(--dsg-font-11, 11px); line-height: 15px; color: var(--dsw-alias-label-tertiary, CanvasText); overflow-wrap: anywhere; }

/* ---------------------------------------------------------------------------
 * Profile switcher (SPEC §9.1/§9.2): 24px chevron hit area after the title and
 * a left-aligned popover that reuses the view-options surface.
 * ------------------------------------------------------------------------- */
.dsg-profile-menu { position: relative; display: inline-flex; flex: none; }
.dsg-profile-trigger {
  position: relative;
  appearance: none;
  flex: none;
  width: 24px;
  height: 24px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 0;
  border: 0;
  border-radius: var(--dsw-radius-sm, 6px);
  background: transparent;
  color: var(--dsw-alias-label-secondary, CanvasText);
  cursor: pointer;
}
.dsg-profile-trigger:hover { background: var(--dsw-alias-interactive-bg-hover, color-mix(in srgb, CanvasText 10%, transparent)); color: var(--dsw-alias-label-primary, CanvasText); }
.dsg-profile-trigger:focus-visible { outline: 2px solid var(--dsw-alias-state-business-primary, CanvasText); outline-offset: -2px; }
.dsg-profile-organize-dot {
  position: absolute;
  top: 3px;
  inset-inline-end: 3px;
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--dsw-alias-state-business-primary, #4d6bfe);
  box-shadow: 0 0 0 1.5px var(--dsw-alias-bg-layer-1, Canvas);
  pointer-events: none;
}
.dsg-profile-organize-dot[data-phase="preview"] {
  background: var(--dsw-alias-state-success, #22c55e);
}
/* 0.4.0-beta.64: left/right moved to JS (logical inline-start, so RTL mirrors
 * without a physical override); the box caps at the viewport. */
.dsg-profile-popover {
  box-sizing: border-box;
  min-width: 220px;
  max-width: min(400px, calc(100vw - 16px));
  max-height: 60vh;
  overflow-y: auto;
  /* The header title is nowrap; the inherited value must not stop the degraded
   * warning from wrapping inside the popover (S6 review carry #2). */
  white-space: normal;
}
.dsg-profile-item {
  appearance: none;
  display: flex;
  align-items: center;
  gap: 6px;
  width: 100%;
  min-width: 0;
  padding: 5px 8px;
  border: 0;
  border-radius: 5px;
  background: transparent;
  color: var(--dsw-alias-label-primary, CanvasText);
  text-align: left;
  cursor: pointer;
  font: inherit;
}
.dsg-profile-item:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover, color-mix(in srgb, CanvasText 12%, transparent)); }
.dsg-profile-item:focus-visible { outline: 2px solid var(--dsw-alias-state-business-primary, CanvasText); outline-offset: -2px; }
.dsg-profile-item[data-active="true"] { font-weight: 600; }
.dsg-profile-item:disabled { opacity: .45; cursor: default; }
.dsg-profile-item-text { display: flex; flex-direction: column; flex: 1; min-width: 0; gap: 1px; }
.dsg-profile-item-label { display: block; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: var(--dsg-font-13, 13px); line-height: 18px; }
.dsg-profile-item-counts { display: block; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: var(--dsg-font-11, 11px); line-height: 16px; font-weight: 400; color: var(--dsw-alias-label-secondary, CanvasText); }
.dsg-profile-item-check { display: inline-flex; flex: none; width: 16px; height: 16px; align-items: center; justify-content: center; color: var(--dsw-alias-state-business-primary, CanvasText); }
.dsg-profile-item-icon { display: inline-flex; flex: none; width: 16px; height: 16px; align-items: center; justify-content: center; color: var(--dsw-alias-label-secondary, CanvasText); }
.dsg-profile-warning { padding: 5px 8px; font-size: var(--dsg-font-11, 11px); line-height: 16px; color: var(--dsw-alias-state-warning, CanvasText); overflow-wrap: anywhere; }
.dsg-profile-error { padding: 5px 8px; font-size: var(--dsg-font-11, 11px); line-height: 16px; color: var(--dsw-alias-state-danger, CanvasText); }
.dsg-profile-empty { display: flex; align-items: center; gap: 6px; padding: 8px; font-size: var(--dsg-font-12, 12px); color: var(--dsw-alias-label-secondary, CanvasText); }
.dsg-profile-retry { padding: 2px 2px 0; }
/* SPEC §9.2 footer (S7): divider + save-as/manage rows. */
.dsg-profile-footer { display: flex; flex-direction: column; gap: 2px; margin-top: 4px; padding-top: 4px; border-top: 0.5px solid var(--dsw-alias-border-l2, color-mix(in srgb, CanvasText 16%, transparent)); }
.dsg-profile-footer-button {
  appearance: none;
  display: flex;
  align-items: center;
  width: 100%;
  min-width: 0;
  padding: 5px 8px;
  border: 0;
  border-radius: 5px;
  background: transparent;
  color: var(--dsw-alias-label-primary, CanvasText);
  text-align: left;
  cursor: pointer;
  font: inherit;
  font-size: var(--dsg-font-13, 13px);
  line-height: 18px;
}
.dsg-profile-footer-button:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover, color-mix(in srgb, CanvasText 12%, transparent)); }
.dsg-profile-footer-button:focus-visible { outline: 2px solid var(--dsw-alias-state-business-primary, CanvasText); outline-offset: -2px; }
.dsg-profile-footer-button:disabled { opacity: .45; cursor: default; }

/* ---------------------------------------------------------------------------
 * Save-as / manage dialogs (SPEC §9.4/§9.5)
 * ------------------------------------------------------------------------- */
.dsg-profile-dialog { display: flex; flex-direction: column; gap: 8px; min-width: 0; }
.dsg-profile-dialog-label { font-size: var(--dsg-font-12, 12px); line-height: 17px; font-weight: 600; color: var(--dsw-alias-label-primary, CanvasText); }
.dsg-profile-dialog-target { font-size: var(--dsg-font-12, 12px); line-height: 17px; color: var(--dsw-alias-label-secondary, CanvasText); overflow-wrap: anywhere; }
.dsg-profile-dialog-preview { font-size: var(--dsg-font-12, 12px); line-height: 17px; color: var(--dsw-alias-label-secondary, CanvasText); overflow-wrap: anywhere; }
.dsg-profile-manage { display: flex; flex-direction: column; gap: 8px; min-width: 0; }
.dsg-profile-manage-header { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; }
.dsg-profile-manage-count { font-size: var(--dsg-font-12, 12px); line-height: 17px; color: var(--dsw-alias-label-secondary, CanvasText); font-variant-numeric: tabular-nums; }
.dsg-profile-manage-list { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
.dsg-profile-manage-row {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  padding: 6px 8px;
  border-radius: 6px;
  border: 0.5px solid var(--dsw-alias-border-l3, color-mix(in srgb, CanvasText 20%, transparent));
  background: var(--dsw-alias-bg-layer-1, Canvas);
}
.dsg-profile-manage-row[data-active="true"] { border-color: var(--dsw-alias-state-business-primary, CanvasText); }
.dsg-profile-manage-row[data-archived="true"] { opacity: .7; }
.dsg-profile-manage-main { display: flex; flex-direction: column; gap: 1px; flex: 1; min-width: 0; }
.dsg-profile-manage-name { font-size: var(--dsg-font-13, 13px); line-height: 18px; font-weight: 600; color: var(--dsw-alias-label-primary, CanvasText); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dsg-profile-manage-badge { align-self: flex-start; padding: 0 5px; border-radius: 999px; font-size: var(--dsg-font-10, 10px); line-height: 14px; color: var(--dsw-alias-label-secondary, CanvasText); background: color-mix(in srgb, CanvasText 10%, transparent); }
.dsg-profile-manage-counts { font-size: var(--dsg-font-11, 11px); line-height: 16px; color: var(--dsw-alias-label-secondary, CanvasText); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dsg-profile-manage-updated { font-size: var(--dsg-font-10, 10px); line-height: 14px; color: var(--dsw-alias-label-tertiary, CanvasText); }
.dsg-profile-manage-actions { display: flex; flex: none; align-items: center; gap: 4px; }
.dsg-profile-manage-actions .dsg-text-button { height: 26px; padding: 0 7px; font-size: var(--dsg-font-12, 12px); }
.dsg-profile-manage-actions .dsg-text-button:disabled { opacity: .45; cursor: default; }
.dsg-profile-manage-reset { display: inline-flex; align-items: center; gap: 6px; font-size: var(--dsg-font-12, 12px); line-height: 18px; color: var(--dsw-alias-label-secondary, CanvasText); cursor: pointer; }
.dsg-profile-manage-reset input { flex: none; margin: 0; }

/* ---------------------------------------------------------------------------
 * Switch preview dialog (SPEC §9.3)
 * ------------------------------------------------------------------------- */
.dsg-profile-preview { display: flex; flex-direction: column; gap: 8px; min-width: 0; }
.dsg-profile-preview-subtitle { font-size: var(--dsg-font-12, 12px); line-height: 17px; color: var(--dsw-alias-label-secondary, CanvasText); overflow-wrap: anywhere; }
.dsg-profile-preview-loading { display: flex; align-items: center; gap: 6px; font-size: var(--dsg-font-12, 12px); color: var(--dsw-alias-label-secondary, CanvasText); }
/* Inline stats: one wrapping line instead of three stacked rows (preview only). */
.dsg-profile-preview-summary { display: flex; flex-wrap: wrap; align-items: baseline; gap: 2px 10px; padding: 6px 8px; border-radius: 6px; background: var(--dsw-alias-bg-layer-1, Canvas); border: 0.5px solid var(--dsw-alias-border-l3, color-mix(in srgb, CanvasText 20%, transparent)); }
.dsg-profile-preview-summary-stat { display: inline-flex; align-items: baseline; gap: 4px; min-width: 0; font-size: var(--dsg-font-12, 12px); line-height: 18px; }
.dsg-profile-preview-summary-stat + .dsg-profile-preview-summary-stat::before { content: '·'; color: var(--dsw-alias-label-tertiary, CanvasText); }
.dsg-profile-preview-summary-label { color: var(--dsw-alias-label-secondary, CanvasText); }
.dsg-profile-preview-summary-value { flex: none; color: var(--dsw-alias-label-primary, CanvasText); font-variant-numeric: tabular-nums; }
.dsg-profile-preview-warning { display: flex; flex-wrap: wrap; align-items: baseline; gap: 2px 8px; padding: 6px 8px; border-radius: 6px; background: var(--dsw-alias-state-warning-fade, rgba(210,153,34,.14)); color: var(--dsw-alias-label-primary, CanvasText); font-size: var(--dsg-font-11, 11px); line-height: 15px; }
.dsg-profile-preview-warning-note { color: var(--dsw-alias-label-secondary, CanvasText); }
.dsg-profile-preview-section { display: flex; flex-direction: column; gap: 6px; min-width: 0; }
.dsg-profile-preview-section + .dsg-profile-preview-section { border-top: 1px solid var(--dsw-alias-border-l2, color-mix(in srgb, CanvasText 15%, transparent)); padding-top: 8px; }
.dsg-profile-preview-section-title { font-size: var(--dsg-font-12, 12px); line-height: 17px; font-weight: 600; color: var(--dsw-alias-label-primary, CanvasText); }
/* Two-level tree: block label, then an indented rule-guided list below it. */
.dsg-profile-preview-block { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
.dsg-profile-preview-block + .dsg-profile-preview-block { border-top: 1px solid var(--dsw-alias-border-l2, color-mix(in srgb, CanvasText 9%, transparent)); padding-top: 5px; }
.dsg-profile-preview-block-label { font-size: var(--dsg-font-11, 11px); line-height: 16px; font-weight: 500; color: var(--dsw-alias-label-secondary, CanvasText); }
.dsg-profile-preview-list { display: flex; flex-direction: column; gap: 0; min-width: 0; margin-inline-start: 10px; padding-inline-start: 8px; border-inline-start: 1px solid var(--dsw-alias-border-l2, color-mix(in srgb, CanvasText 15%, transparent)); }
/* Each change is a title line plus an indented path/marker detail line. Vertical
   padding plus a hairline between adjacent rows keeps long lists readable; the
   first row has no divider. */
.dsg-profile-preview-change { display: flex; flex-direction: column; gap: 1px; min-width: 0; padding: 8px 0; }
.dsg-profile-preview-change + .dsg-profile-preview-change { border-top: 1px solid var(--dsw-alias-border-l2, color-mix(in srgb, CanvasText 15%, transparent)); }
.dsg-profile-preview-change-title { min-width: 0; white-space: normal; overflow-wrap: anywhere; font-size: var(--dsg-font-13, 13px); line-height: 19px; color: var(--dsw-alias-label-primary, CanvasText); }
.dsg-profile-preview-change-detail { display: flex; flex-wrap: wrap; align-items: baseline; gap: 2px 4px; min-width: 0; margin-inline-start: 12px; white-space: normal; overflow-wrap: anywhere; font-size: var(--dsg-font-12, 12px); line-height: 17px; color: var(--dsw-alias-label-secondary, CanvasText); }
.dsg-profile-preview-change-marker { display: inline-block; min-width: 10px; margin-inline-end: 4px; font-weight: 600; color: var(--dsw-alias-label-tertiary, CanvasText); }
.dsg-profile-preview-change[data-kind="added"] .dsg-profile-preview-change-marker,
.dsg-profile-preview-change[data-kind="added"] .dsg-profile-preview-path-new { color: var(--dsw-alias-state-success, CanvasText); }
.dsg-profile-preview-change[data-kind="removed"] .dsg-profile-preview-change-marker,
.dsg-profile-preview-change[data-kind="removed"] .dsg-profile-preview-path-old { color: var(--dsw-alias-state-danger, CanvasText); }
.dsg-profile-preview-path-old { color: var(--dsw-alias-label-secondary, CanvasText); text-decoration: line-through; text-decoration-thickness: 1px; overflow-wrap: anywhere; }
.dsg-profile-preview-path-new { color: var(--dsw-alias-label-primary, CanvasText); font-weight: 500; overflow-wrap: anywhere; }
.dsg-profile-preview-path-muted { color: var(--dsw-alias-label-secondary, CanvasText); }
.dsg-profile-preview-arrow { flex: none; display: inline-block; color: var(--dsw-alias-label-tertiary, CanvasText); }
.dsg-profile-preview-change-tag { color: var(--dsw-alias-state-danger, CanvasText); }
/* 0.4.0-beta.62 §5.6: an archive-state flip is informational, not the danger
 * "stale session" marker; the shared tag stays red only for stale rows. */
.dsg-profile-preview-change-tag[data-kind="archive"] { color: var(--dsw-alias-label-secondary, CanvasText); }
/* Order-only note under the group blocks. */
.dsg-profile-preview-row { min-width: 0; white-space: normal; overflow-wrap: anywhere; font-size: var(--dsg-font-12, 12px); line-height: 17px; color: var(--dsw-alias-label-secondary, CanvasText); }
.dsg-profile-preview-truncated { font-size: var(--dsg-font-11, 11px); line-height: 16px; color: var(--dsw-alias-label-tertiary, CanvasText); }
.dsg-profile-preview-stale { padding: 6px 8px; border-radius: 6px; font-size: var(--dsg-font-12, 12px); line-height: 17px; color: var(--dsw-alias-state-danger, CanvasText); background: var(--dsw-alias-state-danger-fade, rgba(248,81,73,.14)); }
.dsg-profile-preview-error { font-size: var(--dsg-font-12, 12px); line-height: 17px; color: var(--dsw-alias-state-danger, CanvasText); }
.dsg-profile-preview-actions { align-items: center; }
.dsg-profile-preview-auto { display: inline-flex; align-items: center; gap: 6px; margin-right: auto; font-size: var(--dsg-font-12, 12px); line-height: 18px; color: var(--dsw-alias-label-secondary, CanvasText); cursor: pointer; }
.dsg-profile-preview-auto input { flex: none; margin: 0; }
/* Recovery strip shown when the active profile cannot be read (SPEC §7.3). */
.dsg-profile-recovery { margin: 0 2px 8px; padding: 8px 10px; border-radius: 6px; border: 0.5px solid var(--dsw-alias-border-l3, color-mix(in srgb, CanvasText 20%, transparent)); background: var(--dsw-alias-bg-layer-1, Canvas); }
.dsg-profile-recovery-title { font-size: var(--dsg-font-12, 12px); line-height: 17px; font-weight: 600; color: var(--dsw-alias-label-primary, CanvasText); }
.dsg-profile-recovery-body { margin-top: 2px; font-size: var(--dsg-font-12, 12px); line-height: 17px; color: var(--dsw-alias-label-secondary, CanvasText); overflow-wrap: anywhere; }
.dsg-profile-recovery-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 4px; margin-top: 6px; }
.dsg-onboarding {
  flex: none;
  margin: 4px 8px 8px;
  padding: 11px 12px;
  border: 0.5px solid var(--dsw-alias-border-l3, color-mix(in srgb, CanvasText 20%, transparent));
  border-radius: var(--dsw-radius-md, 8px);
  background: var(--dsw-alias-bg-layer-1, Canvas);
  color: var(--dsw-alias-label-primary, CanvasText);
}
.dsg-onboarding-title { font-size: var(--dsg-font-13, 13px); line-height: 18px; font-weight: 600; }
.dsg-onboarding-body { margin-top: 3px; font-size: var(--dsg-font-12, 12px); line-height: 17px; color: var(--dsw-alias-label-secondary, CanvasText); }
.dsg-onboarding-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 4px; margin-top: 8px; }
/* 0.4.0-beta.63: the "full guide" action is a plain external link styled like
 * the text buttons, so the card keeps one visual row. */
.dsg-onboarding-docs { display: inline-flex; align-items: center; height: 28px; padding: 0 8px; border: 0.5px solid var(--dsw-alias-border-l3, rgba(128,128,128,.35)); border-radius: var(--dsw-radius-sm, 6px); color: var(--dsw-alias-label-secondary, CanvasText); font-size: var(--dsg-font-13, 13px); line-height: 20px; text-decoration: none; flex: none; }
.dsg-onboarding-docs:hover { background: var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,.12)); color: var(--dsw-alias-label-primary, CanvasText); }
.dsg-onboarding-docs:focus-visible { outline: 2px solid var(--dsw-alias-state-business-primary, CanvasText); outline-offset: -2px; }
.dsg-empty-state { flex: none; margin: 12px 8px; padding: 12px; border: 0.5px dashed var(--dsw-alias-border-l3, color-mix(in srgb, CanvasText 20%, transparent)); border-radius: var(--dsw-radius-md, 8px); color: var(--dsw-alias-label-tertiary, CanvasText); }
.dsg-empty-state-title { font-size: var(--dsg-font-13, 13px); line-height: 18px; color: var(--dsw-alias-label-secondary, CanvasText); }
.dsg-empty-state-body { margin: 3px 0 8px; font-size: var(--dsg-font-12, 12px); line-height: 17px; }

/* Running-sessions action: spinner + count as one 28px-high button. */
.dsg-running { position: relative; display: inline-flex; flex: none; }
.dsg-running-button {
  appearance: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  box-sizing: border-box;
  min-width: 28px;
  height: 28px;
  padding: 0 6px;
  border: 0;
  border-radius: var(--dsw-radius-sm, 6px);
  background: transparent;
  color: var(--dsw-alias-label-secondary, CanvasText);
  cursor: pointer;
  font: inherit;
}
.dsg-running-button:hover { background: var(--dsw-alias-interactive-bg-hover, color-mix(in srgb, CanvasText 10%, transparent)); color: var(--dsw-alias-label-primary, CanvasText); }
.dsg-running-button:focus-visible { outline: 2px solid var(--dsw-alias-state-business-primary, CanvasText); outline-offset: -2px; }
.dsg-running-button[data-count="0"] { color: var(--dsw-alias-label-caption, color-mix(in srgb, CanvasText 55%, transparent)); }
.dsg-running-spinner { width: 14px; height: 14px; display: inline-flex; align-items: center; justify-content: center; flex: none; }
.dsg-running-count { min-width: 8px; font-size: var(--dsg-font-12, 12px); line-height: 16px; text-align: center; font-variant-numeric: tabular-nums; }
.dsg-running-popover {
  /* 0.4.0-beta.64 §6.4: JS places the panel (fixed escapes the host clip) and
   * the border box is the design unit; width/max-height below are the
   * first-frame fallback until the controller measures the real box. */
  position: fixed;
  left: 0;
  top: 0;
  z-index: 72;
  box-sizing: border-box;
  max-width: calc(100vw - 16px);
  max-height: calc(100vh - 24px);
  overflow-y: auto;
  padding: 4px;
  border-radius: var(--dsw-radius-md, 8px);
  background: var(--dsw-alias-bg-layer-1, Canvas);
  color: var(--dsw-alias-label-primary, CanvasText);
  border: 0.5px solid var(--dsw-alias-border-l2, color-mix(in srgb, CanvasText 18%, transparent));
  box-shadow: var(--dsw-elevation-prominent, 0 8px 24px rgba(0,0,0,.18));
}
.dsg-running-section + .dsg-running-section { margin-top: 4px; border-top: 1px solid var(--dsw-alias-border-l2, color-mix(in srgb, CanvasText 15%, transparent)); padding-top: 4px; }
.dsg-running-group-label { padding: 6px 8px 3px; font-size: var(--dsg-font-11, 11px); line-height: 16px; color: var(--dsw-alias-label-tertiary, CanvasText); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dsg-running-item { display: flex; align-items: center; gap: 6px; width: 100%; min-height: 28px; padding: 3px 8px; border: 0; border-radius: var(--dsw-radius-sm, 6px); background: transparent; color: var(--dsw-alias-label-primary, CanvasText); text-align: left; cursor: pointer; font: inherit; }
.dsg-running-item:hover { background: var(--dsw-alias-interactive-bg-hover, color-mix(in srgb, CanvasText 12%, transparent)); }
.dsg-running-item-title { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: var(--dsg-font-13, 13px); line-height: 18px; }
.dsg-running-item-archived { flex: none; font-size: var(--dsg-font-11, 11px); color: var(--dsw-alias-label-tertiary, CanvasText); }
.dsg-running-empty { padding: 10px 8px; font-size: var(--dsg-font-13, 13px); color: var(--dsw-alias-label-tertiary, CanvasText); }
/* 0.4.0-beta.63: one-line scope note at the top of each status popover. */
.dsg-status-hint { padding: 5px 8px 6px; font-size: var(--dsg-font-11, 11px); line-height: 15px; color: var(--dsw-alias-label-tertiary, CanvasText); border-bottom: 0.5px solid var(--dsw-alias-border-l2, color-mix(in srgb, CanvasText 15%, transparent)); margin-bottom: 4px; }
.dsg-dialog-backdrop { position: fixed; inset: 0; z-index: 80; background: var(--dsw-alias-bg-mask-1, color-mix(in srgb, CanvasText 32%, transparent)); display: flex; align-items: center; justify-content: center; overflow: hidden; }
.dsg-dialog {
  position: fixed;
  left: 50%;
  top: 50%;
  transform: translate(-50%, -50%);
  box-sizing: border-box;
  width: min(360px, calc(100vw - 32px));
  max-height: 85vh;
  border-radius: var(--dsw-radius-md, 10px);
  background: var(--dsw-alias-bg-layer-2, Canvas);
  color: var(--dsw-alias-label-primary, CanvasText);
  border: 0.5px solid var(--dsw-alias-border-l2, color-mix(in srgb, CanvasText 18%, transparent));
  padding: 16px;
  box-shadow: var(--dsw-elevation-prominent, 0 16px 48px rgba(0,0,0,.28));
  display: flex;
  flex-direction: column;
  gap: 12px;
  overflow: hidden;
}
.dsg-dialog[data-kind="icon"] { width: min(420px, calc(100vw - 32px)); }
/* The switch preview is the widest dialog: diff rows need room to be read. */
.dsg-dialog[data-kind="profile-preview"] { width: min(560px, calc(100vw - 24px)); padding: 12px; gap: 8px; }
.dsg-dialog[data-kind="profile-manage"] { width: min(420px, calc(100vw - 32px)); }
.dsg-dialog[data-kind="profile-save-as"],
.dsg-dialog[data-kind="profile-rename"],
.dsg-dialog[data-kind="profile-archive"] { width: min(360px, calc(100vw - 32px)); }
.dsg-dialog[data-positioned="true"] { transform: none; max-width: none; max-height: none; }
.dsg-dialog-titlebar { flex: none; display: flex; align-items: center; min-height: 20px; cursor: move; user-select: none; touch-action: none; }
.dsg-dialog-title { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: var(--dsg-font-14, 14px); line-height: 20px; font-weight: 600; color: var(--dsw-alias-label-primary, CanvasText); pointer-events: none; }
.dsg-dialog-content { flex: 0 0 auto; min-height: 0; overflow-y: auto; display: flex; flex-direction: column; gap: 12px; padding: 0; }
.dsg-dialog[data-positioned="true"] .dsg-dialog-content { flex: 1 1 auto; }
.dsg-dialog > .dsg-scroll-area { flex: 0 0 auto; }
.dsg-dialog[data-positioned="true"] > .dsg-scroll-area { flex: 1 1 auto; min-height: 0; }
.dsg-scroll-area { position: relative; display: flex; flex-direction: column; min-height: 0; isolation: isolate; }
.dsg-scroll-rail { position: absolute; top: 6px; right: 2px; bottom: 6px; width: 5px; z-index: 20; pointer-events: none; }
.dsg-scroll-thumb { position: absolute; left: 0; width: 5px; border-radius: 999px; background: var(--dsw-alias-scrollbar-bg-l2, color-mix(in srgb, CanvasText 22%, transparent)); opacity: .9; pointer-events: auto; cursor: default; touch-action: none; }
.dsg-scroll-thumb:hover { background: var(--dsw-alias-scrollbar-hover-l2, color-mix(in srgb, CanvasText 32%, transparent)); opacity: 1; }
.dsg-dialog-content, .dsg-dialog-list, .dsg-icon-sections { scrollbar-width: none; -ms-overflow-style: none; }
.dsg-dialog-content::-webkit-scrollbar, .dsg-dialog-list::-webkit-scrollbar, .dsg-icon-sections::-webkit-scrollbar { width: 0; height: 0; display: none; }
.dsg-dialog-body { font-size: var(--dsg-font-13, 13px); line-height: 20px; color: var(--dsw-alias-label-secondary, CanvasText); white-space: pre-wrap; }
/* 0.4.0-beta.62 UI patch: archive confirm "don't ask again" opt-out row. */
.dsg-dialog-check { display: flex; align-items: center; gap: 8px; font-size: var(--dsg-font-13, 13px); line-height: 20px; color: var(--dsw-alias-label-secondary, CanvasText); cursor: pointer; user-select: none; }
.dsg-dialog-check input { flex: none; width: 14px; height: 14px; margin: 0; accent-color: var(--dsw-alias-state-business-primary, #4d6bfe); cursor: pointer; }
.dsg-dialog-check input:focus-visible { outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary, #4d6bfe)); outline-offset: 2px; }
.dsg-dialog-delete-counts { display: flex; flex-wrap: wrap; gap: 4px 12px; }
.dsg-dialog-input { flex: none; width: 100%; box-sizing: border-box; height: 32px; min-height: 32px; padding: 0 10px; font-size: var(--dsg-font-13, 13px); line-height: 18px; border-radius: 6px; border: 0.5px solid var(--dsw-alias-border-l3, color-mix(in srgb, CanvasText 22%, transparent)); background: var(--dsw-alias-bg-layer-1, Canvas); color: var(--dsw-alias-label-primary, CanvasText); }
.dsg-dialog-input::placeholder { color: var(--dsw-alias-label-secondary, CanvasText); }
.dsg-dialog-input:focus { outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary, #4d6bfe)); outline-offset: -1px; }
.dsg-dialog-error { font-size: var(--dsg-font-11, 11px); color: var(--dsw-alias-state-error-primary, #f85149); }
.dsg-dialog-actions { flex: none; display: flex; flex-wrap: wrap; justify-content: flex-end; align-items: center; gap: 10px; padding: 0; }
.dsg-dialog-resizer { position: absolute; z-index: 3; touch-action: none; }
.dsg-dialog-resizer[data-dir="n"] { top: -3px; left: 12px; right: 12px; height: 8px; cursor: ns-resize; }
.dsg-dialog-resizer[data-dir="s"] { bottom: -3px; left: 12px; right: 12px; height: 8px; cursor: ns-resize; }
.dsg-dialog-resizer[data-dir="e"] { right: -3px; top: 12px; bottom: 12px; width: 8px; cursor: ew-resize; }
.dsg-dialog-resizer[data-dir="w"] { left: -3px; top: 12px; bottom: 12px; width: 8px; cursor: ew-resize; }
.dsg-dialog-resizer[data-dir="ne"] { right: -3px; top: -3px; width: 14px; height: 14px; cursor: nesw-resize; }
.dsg-dialog-resizer[data-dir="nw"] { left: -3px; top: -3px; width: 14px; height: 14px; cursor: nwse-resize; }
.dsg-dialog-resizer[data-dir="se"] { right: 0; bottom: 0; width: 20px; height: 20px; cursor: nwse-resize; }
.dsg-dialog-resizer[data-dir="se"]::after { content: ''; position: absolute; right: 7px; bottom: 7px; width: 7px; height: 7px; border-right: 1.5px solid var(--dsw-alias-label-tertiary, CanvasText); border-bottom: 1.5px solid var(--dsw-alias-label-tertiary, CanvasText); border-radius: 0 0 2px 0; opacity: .55; pointer-events: none; }
.dsg-dialog-resizer[data-dir="se"]:hover::after { opacity: .95; }
.dsg-dialog-resizer[data-dir="sw"] { left: -3px; bottom: -3px; width: 14px; height: 14px; cursor: nesw-resize; }
.dsg-dialog-confirm { appearance: none; border: none; min-height: 32px; height: auto; padding: 5px 16px; border-radius: 6px; font-size: var(--dsg-font-13, 13px); line-height: 20px; white-space: normal; cursor: pointer; background: var(--dsw-alias-button-primary-fill, var(--dsw-alias-state-business-primary, #4d6bfe)); color: var(--dsw-alias-label-primary-foreground, Canvas); }
.dsg-dialog-confirm[data-variant="danger"] { background: var(--dsw-alias-state-error-primary, #f85149); }
.dsg-dialog-confirm:disabled { opacity: .4; cursor: not-allowed; }
.dsg-dialog-confirm:hover:not(:disabled) { background: var(--dsw-alias-button-primary-hover, var(--dsw-alias-button-primary-fill, var(--dsw-alias-state-business-primary, #4d6bfe))); }
.dsg-dialog-confirm[data-variant="danger"]:hover:not(:disabled) { background: var(--dsw-alias-state-error-primary, #f85149); }
.dsg-dialog-cancel { appearance: none; min-height: 32px; height: auto; padding: 5px 16px; border-radius: 6px; border: 0.5px solid var(--dsw-alias-border-l3, rgba(128,128,128,.35)); background: transparent; color: var(--dsw-alias-label-primary, CanvasText); font-size: var(--dsg-font-13, 13px); line-height: 20px; white-space: normal; cursor: pointer; }
.dsg-dialog-cancel:hover { background: var(--dsw-alias-interactive-bg-hover, color-mix(in srgb, CanvasText 12%, transparent)); }
.dsg-dialog-confirm:focus-visible, .dsg-dialog-cancel:focus-visible { outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary, #4d6bfe)); outline-offset: 2px; }
/* 0.2.6 selection dialogs (icon / move-to / new-session / group-color): options
 * only highlight; the shared footer owns Confirm/Cancel. */
.dsg-dialog-list {
  position: static;
  /* .dsg-menu normally carries z-index:70 for fixed menus. As a flex item in
   * ScrollArea it would otherwise paint over the thin rail/thumb. */
  z-index: auto;
  max-height: 300px;
  padding: 8px;
  gap: 4px;
  box-shadow: none;
  background: var(--dsw-alias-bg-layer-1, Canvas);
}
.dsg-dialog-option { width: 100%; min-height: 36px; height: auto; padding: 6px 12px; gap: 8px; transition: background .12s ease, color .12s ease; }
.dsg-dialog-group-separator { flex: none; height: 0; margin: 6px 4px; border-top: 0.5px solid var(--dsw-alias-border-l2, color-mix(in srgb, CanvasText 18%, transparent)); }
.dsg-dialog-option:hover { background: var(--dsw-alias-interactive-bg-hover, color-mix(in srgb, CanvasText 12%, transparent)); }
.dsg-dialog-option[data-selected="true"],
.dsg-dialog-option[aria-selected="true"],
.dsg-dialog-option[aria-checked="true"] {
  background: var(--dsw-alias-interactive-bg-active, var(--dsw-alias-interactive-bg-hover, color-mix(in srgb, CanvasText 12%, transparent)));
  color: var(--dsw-alias-label-primary, CanvasText);
}
.dsg-dialog-option[data-selected="true"]:hover,
.dsg-dialog-option[aria-selected="true"]:hover,
.dsg-dialog-option[aria-checked="true"]:hover {
  background: var(--dsw-alias-interactive-bg-hover, color-mix(in srgb, CanvasText 12%, transparent));
}
.dsg-dialog-option:focus-visible { outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary, #4d6bfe)); outline-offset: -1px; }
.dsg-dialog-option-label { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dsg-dialog-option-check { display: inline-flex; flex: none; width: 16px; height: 16px; align-items: center; justify-content: center; color: var(--dsw-alias-label-primary, CanvasText); }
.dsg-dialog-icon-grid {
  position: static;
  flex-direction: row;
  flex-wrap: wrap;
  box-shadow: none;
}
/* 0.2.12: more common glyphs; a slightly wider 4-column icon picker. */
.dsg-icon-option { width: auto; flex: 1 1 88px; min-height: 36px; }
.dsg-icon-sections { box-sizing: border-box; display: flex; flex-direction: column; gap: 0; max-height: min(56vh, 430px); overflow-y: auto; padding: 8px; border: 0.5px solid var(--dsw-alias-border-l3, color-mix(in srgb, CanvasText 18%, transparent)); border-radius: var(--dsw-radius-md, 8px); background: var(--dsw-alias-bg-layer-1, Canvas); }
.dsg-icon-section { padding: 0; }
.dsg-icon-section + .dsg-icon-section { border-top: 0.5px solid var(--dsw-alias-border-l2, color-mix(in srgb, CanvasText 18%, transparent)); margin-top: 8px; padding-top: 8px; }
.dsg-icon-section-title { padding: 2px 4px 4px; font-size: var(--dsg-font-11, 11px); line-height: 16px; font-weight: 500; color: var(--dsw-alias-label-tertiary, CanvasText); }
.dsg-icon-section .dsg-dialog-icon-grid { max-height: none; overflow: visible; padding: 0; border: 0; box-shadow: none; background: transparent; }
/* 0.4.0-beta.66 §9: once a dialog has a dragged/saved geometry the nested
 * scroll bodies must absorb the extra height, otherwise they stop at their base
 * cap and leave a gap above the footer. The base caps themselves stay (see
 * .dsg-icon-sections / .dsg-dialog-list): they are what the first-frame
 * natural-height measurement reads while data-positioned="false". */
.dsg-dialog[data-positioned="true"] .dsg-dialog-content > .dsg-scroll-area { flex: 1 1 auto; min-height: 0; }
.dsg-dialog[data-positioned="true"] .dsg-icon-sections, .dsg-dialog[data-positioned="true"] .dsg-dialog-list { flex: 1 1 auto; min-height: 0; max-height: none; }
/* 0.4.0-beta.66 §10: the same nested bodies also inherit the .dsg-menu
 * max-width cap (360px), so a widened dialog left them narrow with blank space
 * to the right. A positioned dialog lets them follow the content width; the
 * menu cap itself stays for the real body-level dropdowns and for the
 * first-frame natural-width measurement. */
.dsg-dialog[data-positioned="true"] .dsg-dialog-list { width: 100%; max-width: none; }
.dsg-dialog[data-positioned="true"] .dsg-dialog-icon-grid { width: 100%; max-width: none; }
/* Official workspace-style overflow row: quiet left-aligned 12px text, no
 * background until hover, 28px row height. */
.dsg-session-overflow { box-sizing: border-box; width: 100%; height: 28px; padding: 0 12px 0 28px; border: 0; border-radius: var(--dsw-radius-sm, 6px); background: transparent; color: var(--dsw-alias-label-tertiary, CanvasText); font-family: inherit; font-size: var(--dsg-font-12, 12px); line-height: 16px; text-align: left; cursor: pointer; }
.dsg-session-overflow:hover { color: var(--dsw-alias-label-secondary, CanvasText); background: transparent; }
.dsg-session-overflow:focus-visible { outline: 2px solid var(--dsw-alias-state-business-primary, #4d6bfe); outline-offset: -2px; }
/* 0.2.7 color dialog: six presets in a fixed 3x2 grid with 32px cells, plus a
 * custom native-swatch/hex row. Every cell reserves a 16px check slot (hidden,
 * not removed) so labels do not shift between selected/unselected states. */
.dsg-color-grid { box-sizing: border-box; display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px 10px; padding: 8px; border: 0.5px solid var(--dsw-alias-border-l3, color-mix(in srgb, CanvasText 18%, transparent)); border-radius: var(--dsw-radius-md, 8px); background: var(--dsw-alias-bg-layer-1, Canvas); }
.dsg-color-option {
  appearance: none;
  box-sizing: border-box;
  display: inline-flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  height: 36px;
  padding: 0 10px;
  border-radius: var(--dsw-radius-sm, 6px);
  border: 0.5px solid var(--dsw-alias-border-l3, rgba(128,128,128,.35));
  background: transparent;
  color: var(--dsw-alias-label-primary, CanvasText);
  font-size: var(--dsg-font-13, 13px);
  line-height: 20px;
  cursor: pointer;
}
.dsg-color-option:hover { background: var(--dsw-alias-interactive-bg-hover, color-mix(in srgb, CanvasText 12%, transparent)); }
.dsg-color-option[data-selected="true"] {
  border-color: var(--dsw-alias-label-primary, CanvasText);
  background: var(--dsw-alias-interactive-bg-active, var(--dsw-alias-interactive-bg-hover, color-mix(in srgb, CanvasText 12%, transparent)));
}
.dsg-color-option[data-selected="true"]:hover {
  background: var(--dsw-alias-interactive-bg-hover, color-mix(in srgb, CanvasText 12%, transparent));
}
.dsg-color-swatch {
  width: 16px;
  height: 16px;
  border-radius: 50%;
  flex: none;
  box-shadow: inset 0 0 0 1px color-mix(in srgb, CanvasText 22%, transparent);
}
.dsg-color-custom-row {
  display: flex;
  align-items: center;
  gap: 8px;
  height: 32px;
  padding: 0 8px;
  border-radius: var(--dsw-radius-sm, 6px);
  border: 0.5px solid var(--dsw-alias-border-l3, rgba(128,128,128,.35));
}
.dsg-color-custom-row[data-selected="true"] {
  border-color: var(--dsw-alias-label-primary, CanvasText);
  background: var(--dsw-alias-interactive-bg-active, var(--dsw-alias-interactive-bg-hover, color-mix(in srgb, CanvasText 12%, transparent)));
}
.dsg-color-custom-label { flex: none; font-size: var(--dsg-font-12, 12px); color: var(--dsw-alias-label-secondary, CanvasText); }
.dsg-color-native {
  appearance: none;
  width: 24px;
  height: 24px;
  padding: 0;
  border: 0.5px solid var(--dsw-alias-border-l3, rgba(128,128,128,.35));
  border-radius: 6px;
  background: transparent;
  cursor: pointer;
  flex: none;
}
.dsg-color-native::-webkit-color-swatch-wrapper { padding: 2px; }
.dsg-color-native::-webkit-color-swatch { border: none; border-radius: 4px; }
.dsg-color-hex { flex: 1; min-width: 0; height: 28px; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; letter-spacing: .02em; }
.dsg-color-hint { font-size: var(--dsg-font-11, 11px); line-height: 16px; color: var(--dsw-alias-label-tertiary, CanvasText); }
.dsg-color-hint[data-tone="error"] { color: var(--dsw-alias-state-danger, #f85149); }
.dsg-toast { position: fixed; left: 50%; bottom: 20px; transform: translateX(-50%); z-index: 90; display: inline-flex; align-items: center; gap: 10px; max-width: min(420px, calc(100vw - 24px)); padding: 6px 14px; border-radius: 999px; border: 1px solid transparent; font-size: var(--dsg-font-13, 13px); color: var(--dsw-alias-toast-label, var(--dsw-alias-label-inverse, Canvas)); background: var(--dsw-alias-toast-bg, var(--dsw-alias-label-primary, CanvasText)); opacity: .96; box-shadow: 0 4px 16px rgba(0,0,0,.24); }
.dsg-toast::before { content: ''; flex: none; width: 7px; height: 7px; border-radius: 50%; background: currentColor; opacity: .75; }
.dsg-toast[data-kind="error"] { border-color: var(--dsw-alias-state-danger, #f85149); box-shadow: 0 4px 16px rgba(0,0,0,.24), inset 0 0 0 1px color-mix(in srgb, var(--dsw-alias-state-danger, #f85149) 35%, transparent); }
.dsg-toast[data-kind="error"]::before { background: var(--dsw-alias-state-danger, #f85149); opacity: 1; }
.dsg-toast[data-kind="success"] { border-color: var(--dsw-alias-state-success, #2da44e); box-shadow: 0 4px 16px rgba(0,0,0,.24), inset 0 0 0 1px color-mix(in srgb, var(--dsw-alias-state-success, #2da44e) 35%, transparent); }
.dsg-toast[data-kind="success"]::before { background: var(--dsw-alias-state-success, #2da44e); opacity: 1; }
.dsg-toast[data-kind="info"] { border-color: var(--dsw-alias-state-business-primary, #4d6bfe); box-shadow: 0 4px 16px rgba(0,0,0,.24), inset 0 0 0 1px color-mix(in srgb, var(--dsw-alias-state-business-primary, #4d6bfe) 35%, transparent); }
.dsg-toast[data-kind="info"]::before { background: var(--dsw-alias-state-business-primary, #4d6bfe); opacity: 1; }
.dsg-toast-action { appearance: none; flex: none; margin: 0; padding: 0; border: 0; background: transparent; color: inherit; font: inherit; font-weight: 600; text-decoration: underline; cursor: pointer; }
.dsg-toast-action:focus-visible { outline: 2px solid currentColor; outline-offset: 2px; border-radius: 4px; }
.dsg-rail { display: flex; flex-direction: column; align-items: center; gap: 6px; padding: 6px 0; }
.dsg-rail-button { width: 36px; height: 36px; border: 0.5px solid var(--dsw-alias-border-l3, rgba(128,128,128,.35)); background: var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,.08)); color: var(--dsw-alias-label-secondary, CanvasText); border-radius: var(--dsw-radius-md, 8px); cursor: pointer; display: inline-flex; align-items: center; justify-content: center; }
.dsg-rail-label { font-size: var(--dsg-font-11, 11px); color: var(--dsw-alias-label-tertiary, CanvasText); }
.dsg-skill-repair { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-top: 8px; padding: 12px 0 2px; border-top: 0.5px solid var(--dsw-alias-border-l2, rgba(128,128,128,.2)); }
.dsg-config-list { display: flex; flex-direction: column; gap: 2px; padding: 4px 0 14px; }
.dsg-config-title { font-size: var(--dsg-font-14, 14px); line-height: 20px; color: var(--dsw-alias-label-primary, CanvasText); }
.dsg-config-hint { margin: 2px 0 8px; font-size: var(--dsg-font-12, 12px); line-height: 18px; color: var(--dsw-alias-label-tertiary, CanvasText); }
.dsg-config-row { display: flex; align-items: center; gap: 12px; padding: 8px 0; }
.dsg-config-item { display: flex; flex-direction: column; gap: 0; }
.dsg-config-dependent { margin-left: 18px; padding-left: 12px; border-left: 2px solid var(--dsw-alias-border-l2, color-mix(in srgb, CanvasText 16%, transparent)); }
.dsg-config-confirm { margin: 0 0 6px; padding: 8px 10px; border: 0.5px solid var(--dsw-alias-state-danger, #f85149); border-radius: var(--dsw-radius-md, 8px); background: var(--dsw-alias-bg-module-platform, transparent); }
.dsg-config-confirm-body { margin-bottom: 6px; font-size: var(--dsg-font-12, 12px); line-height: 18px; color: var(--dsw-alias-state-danger, #f85149); }
.dsg-config-confirm-actions { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 8px; }
.dsg-config-confirm-actions .dsg-config-danger,
.dsg-config-danger { background: var(--dsw-alias-state-error-primary, #f85149); border-color: var(--dsw-alias-state-error-primary, #f85149); color: var(--dsw-alias-label-primary-foreground, #ffffff); }
.dsg-config-save-error { margin: 0 0 6px; padding: 6px 10px; border-radius: var(--dsw-radius-sm, 6px); background: var(--dsw-alias-state-danger-fade, rgba(248,81,73,.14)); color: var(--dsw-alias-state-danger, #f85149); font-size: var(--dsg-font-12, 12px); line-height: 18px; }
.dsg-config-copy { display: flex; flex-direction: column; gap: 1px; min-width: 0; flex: 1; }
.dsg-config-control { display: inline-flex; align-items: center; gap: 4px; flex: none; }
.dsg-config-info { width: 24px; height: 24px; padding: 0; color: var(--dsw-alias-label-tertiary, CanvasText); background: transparent; border-color: transparent; box-shadow: none; }
.dsg-config-label { font-size: var(--dsg-font-13, 13px); line-height: 20px; color: var(--dsw-alias-label-primary, CanvasText); }
.dsg-config-proof { font-size: var(--dsg-font-12, 12px); line-height: 18px; color: var(--dsw-alias-label-tertiary, CanvasText); }
.dsg-skill-repair-copy { flex: 1; min-width: 180px; }
.dsg-skill-repair-title { font-size: var(--dsg-font-14, 14px); line-height: 20px; color: var(--dsw-alias-label-primary, CanvasText); }
.dsg-skill-repair-body { margin-top: 2px; font-size: var(--dsg-font-12, 12px); line-height: 18px; color: var(--dsw-alias-label-tertiary, CanvasText); }
.dsg-skill-repair-result { flex-basis: 100%; font-size: var(--dsg-font-12, 12px); line-height: 18px; color: var(--dsw-alias-state-success, #3fb950); }
.dsg-skill-repair-result[data-ok="false"] { color: var(--dsw-alias-state-danger, #f85149); }
/* 0.4.0-beta.63: docs entry at the top of the bundle-level settings page. */
.dsg-settings-docs { display: flex; flex-wrap: wrap; align-items: center; gap: 10px 14px; margin: 0 0 12px; padding: 12px 14px; border: 0.5px solid var(--dsw-alias-border-l3, color-mix(in srgb, CanvasText 20%, transparent)); border-radius: var(--dsw-radius-md, 8px); background: var(--dsw-alias-bg-layer-1, Canvas); }
.dsg-settings-docs-copy { flex: 1; min-width: 200px; }
.dsg-settings-docs-title { font-size: var(--dsg-font-14, 14px); line-height: 20px; font-weight: 600; color: var(--dsw-alias-label-primary, CanvasText); }
.dsg-settings-docs-body { margin-top: 2px; font-size: var(--dsg-font-12, 12px); line-height: 18px; color: var(--dsw-alias-label-tertiary, CanvasText); }
.dsg-settings-docs-link { display: inline-flex; align-items: center; height: 28px; padding: 0 10px; border: 0.5px solid var(--dsw-alias-border-l3, rgba(128,128,128,.35)); border-radius: var(--dsw-radius-sm, 6px); color: var(--dsw-alias-label-secondary, CanvasText); font-size: var(--dsg-font-13, 13px); line-height: 20px; text-decoration: none; flex: none; }
.dsg-settings-docs-link:hover { background: var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,.12)); color: var(--dsw-alias-label-primary, CanvasText); }
.dsg-settings-docs-link:focus-visible { outline: 2px solid var(--dsw-alias-state-business-primary, CanvasText); outline-offset: -2px; }
.dsg-flat { display: flex; flex-direction: column; gap: 2px; overflow-y: auto; min-height: 0; flex: 1; padding: 2px 4px 8px 2px; }
.dsg-flat-workspace { padding: 6px 6px 2px; font-size: var(--dsg-font-13, 13px); font-weight: 600; color: var(--dsw-alias-label-tertiary, CanvasText); }
.dsg-nowrap { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
/* Drag diagnostics HUD (0.2.5): fixed, pointer-events:none, plain DOM text
 * updated at <=4 Hz. It never participates in layout or drag hit testing. */
.dsg-diag-hud {
  position: fixed;
  right: 10px;
  bottom: 10px;
  z-index: 2147483000;
  pointer-events: none;
  user-select: none;
  box-sizing: border-box;
  max-width: 380px;
  padding: 5px 7px;
  border-radius: 6px;
  background: rgba(12, 14, 18, 0.74);
  color: #f4f6fa;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 10px;
  line-height: 1.4;
  font-variant-numeric: tabular-nums;
  white-space: pre;
  overflow: hidden;
  text-overflow: ellipsis;
  box-shadow: 0 2px 8px rgba(0, 0, 0, 0.28);
}

/* RTL: direction flips flex/text flow; these overrides cover the physical
 * margins, guides and scroll rail that cannot be expressed by direction alone. */
.dsg-root[dir="rtl"] { direction: rtl; }
.dsg-root[dir="rtl"] .dsg-status-actions { margin-right: 0; margin-left: 28px; }
.dsg-root[dir="rtl"][data-narrow="true"] .dsg-status-actions { margin-left: 0; }
.dsg-root[dir="rtl"] .dsg-group-line {
  margin-left: 0;
  margin-right: 16px;
  padding-left: 0;
  padding-right: 4px;
}
.dsg-root[dir="rtl"] .dsg-group[data-depth="4"] > .dsg-group-body > .dsg-group-line,
.dsg-root[dir="rtl"] .dsg-group[data-depth="5"] > .dsg-group-body > .dsg-group-line,
.dsg-root[dir="rtl"] .dsg-group[data-depth="6"] > .dsg-group-body > .dsg-group-line,
.dsg-root[dir="rtl"] .dsg-group[data-depth="7"] > .dsg-group-body > .dsg-group-line,
.dsg-root[dir="rtl"] .dsg-group[data-depth="8"] > .dsg-group-body > .dsg-group-line {
  margin-right: 0;
  padding-right: 0;
}
.dsg-root[dir="rtl"] .dsg-group-actions,
.dsg-root[dir="rtl"] .dsg-session-actions {
  background: linear-gradient(
    to left,
    transparent,
    var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-layer-1, Canvas)) 14px,
    var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-layer-1, Canvas))
  );
}
.dsg-root[dir="rtl"] .dsg-group-line::before { left: auto; right: -1px; }
.dsg-root[dir="rtl"] .dsg-group-count,
.dsg-root[dir="rtl"] .dsg-session-time { text-align: left; }
.dsg-root[dir="rtl"] .dsg-menu-item,
.dsg-root[dir="rtl"] .dsg-running-item,
.dsg-root[dir="rtl"] .dsg-session-overflow { text-align: right; }
.dsg-root[dir="rtl"] .dsg-session-overflow { padding: 0 28px 0 12px; }
.dsg-root[dir="rtl"] .dsg-scroll-rail { right: auto; left: 2px; }
.dsg-root[dir="rtl"] .dsg-scroll-thumb { left: auto; right: 0; }
.dsg-root[dir="rtl"] .dsg-config-dependent {
  margin-left: 0;
  margin-right: 18px;
  padding-left: 0;
  padding-right: 12px;
  border-left: 0;
  border-right: 2px solid var(--dsw-alias-border-l2, color-mix(in srgb, CanvasText 16%, transparent));
}
.dsg-root[dir="rtl"] .dsg-session-row[data-current="true"] {
  box-shadow: inset -2px 0 0 var(--dsw-alias-state-business-primary, #4d6bfe);
}
.dsg-settings-panel[dir="rtl"] .dsg-config-dependent {
  margin-left: 0;
  margin-right: 18px;
  padding-left: 0;
  padding-right: 12px;
  border-left: 0;
  border-right: 2px solid var(--dsw-alias-border-l2, color-mix(in srgb, CanvasText 16%, transparent));
}
.dsg-root[dir="rtl"] .dsg-group-caret svg { transform: scaleX(-1); }
/* Profile switcher keeps the chevron direction (down-arrow is not mirrored);
 * the popover edge is logical in JS now (0.4.0-beta.64 §6.5), so only row text
 * alignment is mirrored here (SPEC §9.8). */
.dsg-root[dir="rtl"] .dsg-profile-item { text-align: right; }
.dsg-root[dir="rtl"] .dsg-profile-footer-button { text-align: right; }
.dsg-root[dir="rtl"] .dsg-profile-preview-auto { margin-right: 0; margin-left: auto; }
/* The flow arrow points along the inline direction, so mirror it for RTL. */
.dsg-root[dir="rtl"] .dsg-profile-preview-arrow { transform: scaleX(-1); }
.dsg-root[dir="rtl"] .dsg-profile-trigger svg { transform: none; }
/* 0.4.0-beta.62 §5.6: popover section headings align with the RTL row text; the
 * group badges need no mirroring (the row flex order already swaps). */
.dsg-root[dir="rtl"] .dsg-view-options-section-title { text-align: right; }

/* ---------------------------------------------------------------------------
 * 0.4.0-beta.67 smart organize (spec §3.8/§3.10/§3.12/§3.14). Additive rules
 * only: the dialog reuses the shared .dsg-dialog* chrome and gets its own
 * preview/group/pending/warning surface below.
 * ------------------------------------------------------------------------- */
.dsg-organize-dialog {
  width: min(920px, calc(100vw - 32px));
  height: min(700px, 85vh, calc(100vh - 16px));
  padding: 0;
  container-type: inline-size;
}
/* Keep resize handles anchored to the frame while its contents scroll. */
.dsg-organize-layout {
  display: flex;
  flex-direction: column;
  flex: 1;
  min-block-size: 0;
  gap: inherit;
  padding: 16px;
  overflow-y: auto;
}
.dsg-organize-titlebar { display: flex; align-items: center; gap: 8px; }
.dsg-organize-close {
  appearance: none;
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  padding: 0;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--dsw-alias-label-secondary, CanvasText);
  cursor: pointer;
}
.dsg-organize-close:hover { background: var(--dsw-alias-bg-layer-1, Canvas); color: var(--dsw-alias-label-primary, CanvasText); }
/* Leave room for a full body line even when the title and wrapped footer
 * need the dialog's own scrollport. */
.dsg-organize-content { flex: 1 1 auto; min-block-size: 24px; text-align: start; overflow-wrap: anywhere; }
.dsg-organize-content > * { flex: none; }
.dsg-organize-content > .dsg-organize-setup-fieldset { flex: 1 1 auto; min-block-size: 0; }
.dsg-organize-dialog .dsg-organize-content,
.dsg-organize-pane-config,
.dsg-organize-candidate-list {
  scrollbar-width: thin;
  scrollbar-color: var(--dsw-alias-scrollbar-bg-l2, color-mix(in srgb, CanvasText 24%, transparent)) transparent;
}
.dsg-organize-dialog .dsg-organize-content::-webkit-scrollbar,
.dsg-organize-pane-config::-webkit-scrollbar,
.dsg-organize-candidate-list::-webkit-scrollbar {
  width: 6px;
  height: 6px;
  display: block;
}
.dsg-organize-dialog .dsg-organize-content::-webkit-scrollbar-thumb,
.dsg-organize-pane-config::-webkit-scrollbar-thumb,
.dsg-organize-candidate-list::-webkit-scrollbar-thumb {
  border-radius: 999px;
  background: var(--dsw-alias-scrollbar-bg-l2, color-mix(in srgb, CanvasText 24%, transparent));
}
.dsg-organize-dialog .dsg-organize-content::-webkit-scrollbar-thumb:hover,
.dsg-organize-pane-config::-webkit-scrollbar-thumb:hover,
.dsg-organize-candidate-list::-webkit-scrollbar-thumb:hover {
  background: var(--dsw-alias-scrollbar-hover-l2, color-mix(in srgb, CanvasText 36%, transparent));
}
.dsg-organize-dock {
  flex: none;
  display: flex;
  flex-direction: column;
  gap: 6px;
  max-block-size: 40%;
  overflow-y: auto;
  overscroll-behavior: contain;
}
.dsg-organize-footer { flex: none; display: flex; align-items: center; flex-wrap: wrap; gap: 6px 12px; }
.dsg-organize-status { min-inline-size: 0; overflow-wrap: anywhere; text-align: start; }
.dsg-organize-actions { flex: 0 1 auto; flex-wrap: wrap; min-inline-size: 0; margin-inline-start: auto; }
.dsg-organize-actions[data-stopping="true"] { margin-inline-start: 0; justify-content: flex-start; }
.dsg-organize-actions > button { box-sizing: border-box; max-inline-size: 100%; height: auto; min-height: 32px; padding-block: 5px; white-space: normal; overflow-wrap: anywhere; }
.dsg-organize-editor { min-inline-size: 0; margin: 0; padding: 0; border: 0; }
.dsg-organize-title { font-size: var(--dsg-font-14, 14px); line-height: 20px; font-weight: 600; color: var(--dsw-alias-label-primary, CanvasText); }
.dsg-organize-body { font-size: var(--dsg-font-13, 13px); line-height: 20px; color: var(--dsw-alias-label-secondary, CanvasText); white-space: pre-wrap; }
.dsg-organize-hint { font-size: var(--dsg-font-11, 11px); line-height: 16px; color: var(--dsw-alias-label-secondary, CanvasText); }
.dsg-organize-first { display: flex; flex-direction: column; gap: 10px; align-items: stretch; }
.dsg-organize-modes { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; }
.dsg-organize-mode {
  appearance: none;
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 4px;
  padding: 10px;
  border-radius: 8px;
  border: 0.5px solid var(--dsw-alias-border-l3, color-mix(in srgb, CanvasText 22%, transparent));
  background: var(--dsw-alias-bg-layer-1, Canvas);
  color: inherit;
  text-align: start;
  cursor: pointer;
}
.dsg-organize-mode[data-selected="true"] {
  border-color: var(--dsw-alias-state-business-primary, #4d6bfe);
  box-shadow: inset 0 0 0 1px var(--dsw-alias-state-business-primary, #4d6bfe);
}
.dsg-organize-mode-title { font-size: var(--dsg-font-13, 13px); line-height: 18px; font-weight: 600; }
.dsg-organize-mode-hint { font-size: var(--dsg-font-11, 11px); line-height: 16px; color: var(--dsw-alias-label-secondary, CanvasText); }
.dsg-organize-logic-field { display: flex; flex-direction: column; gap: 6px; }
.dsg-organize-label { font-size: var(--dsg-font-12, 12px); line-height: 16px; font-weight: 600; }
.dsg-organize-logic-row { display: flex; flex-direction: column; align-items: stretch; gap: 8px; }
.dsg-organize-logic-row > .dsg-organize-select-wrap { flex: none; align-self: flex-start; max-width: 100%; }
.dsg-organize-models { display: flex; flex-wrap: wrap; gap: 8px; }
.dsg-organize-model-settings { display: flex; flex-wrap: wrap; align-items: flex-end; gap: 8px; }
.dsg-organize-model-settings > :first-child:not(:only-child) { flex: 1 1 220px; min-inline-size: 0; }
.dsg-organize-models > label { flex: 1 1 0; min-inline-size: 0; }
.dsg-organize-model-settings .dsg-organize-select { min-inline-size: 0; max-inline-size: 100%; text-overflow: ellipsis; }
.dsg-organize-candidate-actions { display: flex; flex-wrap: wrap; gap: 6px; margin-block: 4px; }
.dsg-organize-candidate-actions > button { padding: 3px 8px; white-space: normal; }
.dsg-organize-candidate-counts { display: flex; flex-wrap: wrap; column-gap: 12px; }
.dsg-organize-candidate-list {
  max-block-size: 220px;
  overflow: auto;
  overscroll-behavior: contain;
  border: 0.5px solid var(--dsw-alias-border-l3, color-mix(in srgb, CanvasText 22%, transparent));
  border-radius: 6px;
  background: var(--dsw-alias-bg-layer-1, Canvas);
}
.dsg-organize-setup-fieldset { display: flex; flex-direction: column; min-block-size: 0; }
.dsg-organize-setup-fieldset:disabled { opacity: .72; }
.dsg-organize-workbench { display: flex; flex-direction: column; gap: 12px; min-block-size: 0; }
.dsg-organize-pane { display: flex; flex-direction: column; gap: 10px; min-inline-size: 0; min-block-size: 0; }
.dsg-organize-pane-scope > .dsg-organize-editor { display: flex; flex-direction: column; flex: 1 1 auto; min-block-size: 0; gap: 6px; }
.dsg-organize-tree-group { display: flex; flex-direction: column; }
.dsg-organize-tree-row {
  display: flex;
  align-items: center;
  gap: 6px;
  min-height: 28px;
  padding-block: 3px;
  padding-inline: calc(6px + var(--dsg-tree-depth, 0) * 16px) 8px;
  border-bottom: 0.5px solid var(--dsw-alias-border-l2, color-mix(in srgb, CanvasText 8%, transparent));
}
.dsg-organize-tree-row:hover { background: var(--dsw-alias-interactive-bg-hover, color-mix(in srgb, CanvasText 6%, transparent)); }
.dsg-organize-tree-toggle {
  appearance: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  width: 20px;
  height: 20px;
  padding: 0;
  border: 0;
  border-radius: 4px;
  background: transparent;
  color: var(--dsw-alias-label-secondary, CanvasText);
  cursor: pointer;
}
.dsg-organize-tree-toggle:hover { background: var(--dsw-alias-interactive-bg-hover, color-mix(in srgb, CanvasText 10%, transparent)); color: var(--dsw-alias-label-primary, CanvasText); }
.dsg-organize-tree-check { display: inline-flex; align-items: center; gap: 6px; flex: 1 1 auto; min-inline-size: 0; cursor: pointer; }
.dsg-organize-tree-check input { flex: none; width: 14px; height: 14px; margin: 0; accent-color: var(--dsw-alias-state-business-primary, #4d6bfe); cursor: pointer; }
.dsg-organize-tree-name {
  min-inline-size: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: var(--dsg-font-12, 12px);
  line-height: 18px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary, CanvasText);
}
.dsg-organize-tree-badge {
  flex: none;
  padding: 0 6px;
  border-radius: 999px;
  background: var(--dsw-alias-interactive-bg-hover, color-mix(in srgb, CanvasText 8%, transparent));
  font-size: var(--dsg-font-11, 11px);
  line-height: 16px;
  color: var(--dsw-alias-label-secondary, CanvasText);
  font-variant-numeric: tabular-nums;
}
.dsg-organize-tree-children > .dsg-organize-candidate,
.dsg-organize-candidate-list > .dsg-organize-candidate { padding-inline-start: calc(28px + var(--dsg-tree-depth, 0) * 16px); }
.dsg-organize-candidate-empty {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 10px 12px;
  border-radius: 6px;
  border: 0.5px dashed var(--dsw-alias-border-l3, color-mix(in srgb, CanvasText 22%, transparent));
  background: var(--dsw-alias-bg-layer-1, Canvas);
}
.dsg-organize-candidate input { flex: none; width: 14px; height: 14px; margin: 2px 0 0; accent-color: var(--dsw-alias-state-business-primary, #4d6bfe); cursor: pointer; }
@media (max-height: 220px) {
  .dsg-organize-layout > .dsg-dialog-content.dsg-organize-content { flex: none; overflow: visible; }
}
.dsg-organize-candidate { display: flex; align-items: flex-start; gap: 6px; padding: 4px 8px; cursor: pointer; }
.dsg-organize-candidate:focus-within { outline: 1px solid currentColor; outline-offset: -1px; }
.dsg-organize-candidate > span { display: grid; min-inline-size: 0; }
.dsg-organize-select,
.dsg-organize-target,
.dsg-organize-rename,
.dsg-organize-parent,
.dsg-organize-merge {
  height: 30px;
  padding: 0 8px;
  border-radius: 6px;
  border: 0.5px solid var(--dsw-alias-border-l3, color-mix(in srgb, CanvasText 22%, transparent));
  background: var(--dsw-alias-bg-layer-1, Canvas);
  color: var(--dsw-alias-label-primary, CanvasText);
  font-size: var(--dsg-font-12, 12px);
}
.dsg-organize-logic-text { flex: 0 0 auto; width: 100%; min-width: 0; }
textarea.dsg-organize-logic-text {
  height: auto;
  min-height: 68px;
  padding: 6px 10px;
  resize: vertical;
  line-height: 18px;
  font-size: var(--dsg-font-13, 13px);
}
.dsg-organize-confirm-bar {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 10px 12px;
  border-radius: 8px;
  border: 1px solid var(--dsw-alias-state-business-primary, #4d6bfe);
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary, #4d6bfe) 7%, var(--dsw-alias-bg-layer-1, Canvas));
}
.dsg-organize-confirm-bar[data-over-limit="true"] {
  border-color: var(--dsw-alias-state-warning, #d97706);
  background: color-mix(in srgb, var(--dsw-alias-state-warning, #d97706) 8%, var(--dsw-alias-bg-layer-1, Canvas));
}
.dsg-organize-select-wrap { position: relative; display: inline-flex; align-items: center; block-size: 30px; flex: 0 1 auto; min-width: 0; max-width: 100%; }
label.dsg-organize-logic-field > .dsg-organize-select-wrap { width: 100%; }
.dsg-organize-select {
  appearance: none !important;
  -webkit-appearance: none !important;
  width: 100%;
  min-width: 190px;
  padding-inline: 10px 30px;
  cursor: pointer;
  background-image: none !important;
}
.dsg-organize-select-chevron {
  position: absolute;
  inset-inline-end: 9px;
  top: 50%;
  display: inline-flex;
  color: var(--dsw-alias-label-secondary, CanvasText);
  pointer-events: none;
  transform: translateY(-50%);
}
.dsg-organize-select-chevron svg { display: block; }
.dsg-organize-estimate,
.dsg-organize-counts { font-size: var(--dsg-font-12, 12px); line-height: 18px; color: var(--dsw-alias-label-primary, CanvasText); }
.dsg-organize-counts-muted { font-size: var(--dsg-font-11, 11px); line-height: 16px; color: var(--dsw-alias-label-secondary, CanvasText); }
.dsg-organize-limit { font-size: var(--dsg-font-11, 11px); line-height: 16px; color: var(--dsw-alias-state-warning, CanvasText); }
.dsg-organize-progress { display: flex; align-items: center; gap: 8px; font-size: var(--dsg-font-13, 13px); color: var(--dsw-alias-label-primary, CanvasText); }
.dsg-organize-progress-card { display: flex; flex-direction: column; gap: 10px; box-sizing: border-box; width: 100%; padding: 14px; border: 0.5px solid var(--dsw-alias-border-l2, color-mix(in srgb, CanvasText 18%, transparent)); border-radius: 10px; background: var(--dsw-alias-bg-layer-1, Canvas); }
.dsg-organize-progress-main { display: flex; align-items: center; gap: 10px; min-width: 0; }
.dsg-organize-progress-indicator { display: inline-flex; flex: none; align-items: center; justify-content: center; color: var(--dsw-alias-state-business-primary, #4d6bfe); }
.dsg-organize-progress-copy { display: flex; flex: 1 1 auto; flex-direction: column; gap: 2px; min-width: 0; }
.dsg-organize-progress-title { overflow-wrap: anywhere; font-size: var(--dsg-font-13, 13px); line-height: 18px; font-weight: 600; color: var(--dsw-alias-label-primary, CanvasText); }
.dsg-organize-progress-sub { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: var(--dsg-font-11, 11px); line-height: 16px; color: var(--dsw-alias-label-secondary, CanvasText); }
.dsg-organize-progress-track { position: relative; overflow: hidden; width: 100%; height: 4px; border-radius: 999px; background: var(--dsw-alias-interactive-bg-hover, color-mix(in srgb, CanvasText 10%, transparent)); }
.dsg-organize-progress-bar { width: 38%; height: 100%; border-radius: inherit; background: var(--dsw-alias-state-business-primary, #4d6bfe); animation: dsg-organize-progress 1.5s ease-in-out infinite; }
.dsg-organize-progress-bar-determinate { width: 0%; animation: none; transition: width .2s ease; }
.dsg-organize-run-pills { display: flex; flex-wrap: wrap; gap: 6px; }
.dsg-organize-run-pill {
  display: inline-flex;
  align-items: center;
  padding: 1px 8px;
  border-radius: 999px;
  background: var(--dsw-alias-interactive-bg-hover, color-mix(in srgb, CanvasText 8%, transparent));
  font-size: var(--dsg-font-11, 11px);
  line-height: 16px;
  color: var(--dsw-alias-label-secondary, CanvasText);
}
.dsg-organize-progress-meta { display: flex; flex-wrap: wrap; gap: 3px 10px; align-items: baseline; font-size: var(--dsg-font-11, 11px); line-height: 16px; color: var(--dsw-alias-label-secondary, CanvasText); }
.dsg-organize-inflight { color: var(--dsw-alias-state-business-primary, #4d6bfe); font-weight: 500; font-variant-numeric: tabular-nums; }
.dsg-organize-substeps { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 6px; }
.dsg-organize-substep { display: inline-flex; align-items: center; gap: 5px; font-size: var(--dsg-font-11, 11px); line-height: 16px; color: var(--dsw-alias-label-tertiary, CanvasText); white-space: nowrap; }
.dsg-organize-substep-dot { width: 6px; height: 6px; border-radius: 50%; border: 1px solid var(--dsw-alias-border-l3, currentColor); box-sizing: border-box; flex: none; }
.dsg-organize-substep[data-state="done"] { color: var(--dsw-alias-label-secondary, CanvasText); }
.dsg-organize-substep[data-state="done"] .dsg-organize-substep-dot { background: var(--dsw-alias-label-secondary, CanvasText); border-color: var(--dsw-alias-label-secondary, CanvasText); }
.dsg-organize-substep[data-state="active"] { color: var(--dsw-alias-label-primary, CanvasText); font-weight: 600; }
.dsg-organize-substep[data-state="active"] .dsg-organize-substep-dot { background: var(--dsw-alias-state-business-primary, #4d6bfe); border-color: var(--dsw-alias-state-business-primary, #4d6bfe); box-shadow: 0 0 0 2px var(--dsw-alias-state-business-primary-fade, rgba(77,107,254,.16)); }
.dsg-organize-substep-sep { font-size: var(--dsg-font-11, 11px); line-height: 16px; color: var(--dsw-alias-label-tertiary, CanvasText); }
.dsg-organize-tail-hint {
  padding: 6px 8px;
  border-radius: 6px;
  border: 0.5px solid var(--dsw-alias-border-l2, color-mix(in srgb, CanvasText 14%, transparent));
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary, #4d6bfe) 6%, transparent);
  font-size: var(--dsg-font-11, 11px);
  line-height: 16px;
  color: var(--dsw-alias-label-secondary, CanvasText);
}
.dsg-organize-progress-mode { flex: none; padding: 0 6px; border-radius: 4px; background: var(--dsw-alias-interactive-bg-hover, color-mix(in srgb, CanvasText 8%, transparent)); color: var(--dsw-alias-label-secondary, CanvasText); }
.dsg-organize-progress-elapsed { color: var(--dsw-alias-label-primary, CanvasText); font-variant-numeric: tabular-nums; }
.dsg-organize-progress-card .dsg-organize-counts { font-size: var(--dsg-font-12, 12px); line-height: 18px; font-weight: 400; color: var(--dsw-alias-label-secondary, CanvasText); }
.dsg-organize-progress-card .dsg-organize-counts-muted { font-size: var(--dsg-font-11, 11px); line-height: 16px; }
@keyframes dsg-organize-progress {
  0% { transform: translateX(-110%); }
  100% { transform: translateX(290%); }
}
@media (prefers-reduced-motion: reduce) {
  .dsg-organize-progress-bar { width: 100%; animation: none; opacity: .55; }
}
.dsg-organize-preview { display: flex; flex-direction: column; gap: 10px; }
.dsg-organize-group {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 8px;
  border-radius: 8px;
  border: 0.5px solid var(--dsw-alias-border-l2, color-mix(in srgb, CanvasText 18%, transparent));
  background: var(--dsw-alias-bg-layer-1, Canvas);
}
.dsg-organize-group[data-unchecked="true"] {
  opacity: 0.62;
  border-style: dashed;
}
.dsg-organize-group[data-unchecked="true"]:hover,
.dsg-organize-group[data-unchecked="true"]:focus-within {
  opacity: 0.88;
}
.dsg-organize-preview-virtual {
  display: flex;
  flex-direction: column;
  gap: 4px;
  max-block-size: 440px;
  overflow-y: auto;
  overscroll-behavior: contain;
  scrollbar-width: thin;
  scrollbar-color: var(--dsw-alias-scrollbar-bg-l2, color-mix(in srgb, CanvasText 24%, transparent)) transparent;
}
.dsg-organize-group-head { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; }
.dsg-organize-group-name {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: var(--dsg-font-13, 13px);
  line-height: 18px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary, CanvasText);
}
.dsg-organize-group-kind,
.dsg-organize-group-single { font-size: var(--dsg-font-11, 11px); line-height: 16px; color: var(--dsw-alias-label-secondary, CanvasText); }
.dsg-organize-group-tools { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 6px; }
.dsg-organize-group-tools[hidden] { display: none; }
.dsg-organize-group-collapse {
  appearance: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  width: 20px;
  height: 20px;
  padding: 0;
  border: 0;
  border-radius: 4px;
  background: transparent;
  color: var(--dsw-alias-label-secondary, CanvasText);
  cursor: pointer;
}
.dsg-organize-group-collapse:hover { background: var(--dsw-alias-interactive-bg-hover, color-mix(in srgb, CanvasText 10%, transparent)); color: var(--dsw-alias-label-primary, CanvasText); }
.dsg-organize-group-parent-badge {
  padding: 0 6px;
  border-radius: 4px;
  background: var(--dsw-alias-interactive-bg-hover, color-mix(in srgb, CanvasText 8%, transparent));
  font-size: var(--dsg-font-11, 11px);
  line-height: 16px;
  color: var(--dsw-alias-label-secondary, CanvasText);
  max-inline-size: 200px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.dsg-organize-group-edit { margin-inline-start: auto; }
.dsg-organize-source-group {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  padding: 0 6px;
  border-radius: 4px;
  background: var(--dsw-alias-interactive-bg-hover, color-mix(in srgb, CanvasText 8%, transparent));
  color: var(--dsw-alias-label-secondary, CanvasText);
  max-inline-size: 260px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.dsg-organize-unchanged { border-style: dashed; }
.dsg-organize-unchanged-toggle {
  appearance: none;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  width: 100%;
  padding: 2px 0;
  border: 0;
  background: transparent;
  color: inherit;
  cursor: pointer;
  text-align: start;
  font: inherit;
}
.dsg-organize-preview-toolbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px 8px;
  padding: 8px 10px;
  border-radius: 8px;
  border: 0.5px solid var(--dsw-alias-border-l2, color-mix(in srgb, CanvasText 16%, transparent));
  background: var(--dsw-alias-bg-layer-1, Canvas);
}
.dsg-organize-preview-summary {
  flex: 1 1 200px;
  min-inline-size: 0;
  font-size: var(--dsg-font-12, 12px);
  line-height: 18px;
  font-weight: 500;
  color: var(--dsw-alias-label-primary, CanvasText);
}
.dsg-organize-preview-filters { display: flex; flex-wrap: wrap; align-items: center; gap: 4px; }
.dsg-organize-filter-pill,
.dsg-organize-details-toggle {
  appearance: none;
  min-height: 26px;
  height: auto;
  padding: 4px 9px;
  max-inline-size: 100%;
  border-radius: 999px;
  border: 0.5px solid var(--dsw-alias-border-l3, color-mix(in srgb, CanvasText 22%, transparent));
  background: transparent;
  color: var(--dsw-alias-label-secondary, CanvasText);
  font-size: var(--dsg-font-11, 11px);
  line-height: 16px;
  white-space: normal;
  overflow-wrap: anywhere;
  cursor: pointer;
}
.dsg-organize-filter-pill:hover,
.dsg-organize-details-toggle:hover {
  background: var(--dsw-alias-interactive-bg-hover, color-mix(in srgb, CanvasText 10%, transparent));
  color: var(--dsw-alias-label-primary, CanvasText);
}
.dsg-organize-filter-pill[aria-pressed="true"],
.dsg-organize-details-toggle[aria-expanded="true"] {
  border-color: var(--dsw-alias-state-business-primary, #4d6bfe);
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary, #4d6bfe) 12%, transparent);
  color: var(--dsw-alias-label-primary, CanvasText);
  font-weight: 600;
}
.dsg-organize-details-panel {
  padding: 10px 12px;
  border-radius: 8px;
  border: 0.5px solid var(--dsw-alias-border-l2, color-mix(in srgb, CanvasText 16%, transparent));
  background: var(--dsw-alias-bg-layer-1, Canvas);
}
.dsg-organize-details-panel[hidden] { display: none; }
.dsg-organize-group-tools > label { display: grid; align-content: end; gap: 2px; font-size: var(--dsg-font-11, 11px); }
.dsg-organize-group-tools :is(input, select) { box-sizing: border-box; inline-size: 100%; min-inline-size: 0; text-overflow: ellipsis; }
.dsg-organize-merge-row { display: flex; align-items: center; gap: 4px; min-inline-size: 0; }
.dsg-organize-merge-row > .dsg-organize-merge { flex: 1 1 auto; min-inline-size: 0; }
.dsg-organize-merge-confirm { flex: none; height: 30px; padding: 0 8px; white-space: nowrap; }
.dsg-organize-merge-confirm:disabled { opacity: .45; cursor: not-allowed; }
.dsg-profile-organize-reason { white-space: normal; overflow-wrap: anywhere; font-size: var(--dsg-font-11, 11px); }
.dsg-organize-item { display: flex; align-items: flex-start; gap: 8px; padding: 6px 4px 0; border-top: 0.5px solid var(--dsw-alias-border-l2, color-mix(in srgb, CanvasText 12%, transparent)); }
.dsg-organize-item-unchanged { padding-inline-start: 8px; }
.dsg-organize-check { display: inline-flex; align-items: center; justify-content: center; flex: none; padding-top: 2px; cursor: pointer; }
.dsg-organize-check input { width: 14px; height: 14px; margin: 0; accent-color: var(--dsw-alias-state-business-primary, #4d6bfe); cursor: pointer; }
.dsg-organize-item-text { display: flex; flex-direction: column; gap: 2px; flex: 1; min-width: 0; }
.dsg-organize-item-title {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: var(--dsg-font-13, 13px);
  line-height: 18px;
  color: var(--dsw-alias-label-primary, CanvasText);
}
.dsg-organize-item-meta { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; font-size: var(--dsg-font-11, 11px); line-height: 16px; color: var(--dsw-alias-label-secondary, CanvasText); }
.dsg-organize-reason {
  flex: 1 1 auto;
  min-inline-size: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--dsw-alias-label-tertiary, CanvasText);
}
.dsg-organize-confidence[data-confidence="high"] { color: var(--dsw-alias-state-success, CanvasText); }
.dsg-organize-confidence[data-confidence="medium"] { color: var(--dsw-alias-state-warning, CanvasText); }
.dsg-organize-confidence[data-confidence="low"] { color: var(--dsw-alias-label-secondary, CanvasText); }
.dsg-organize-badges { display: inline-flex; align-items: center; gap: 4px; }
.dsg-organize-badge {
  padding: 0 6px;
  border-radius: 999px;
  border: 0.5px solid var(--dsw-alias-border-l3, color-mix(in srgb, CanvasText 22%, transparent));
  font-size: var(--dsg-font-11, 11px);
  line-height: 16px;
}
.dsg-organize-item-warnings { display: inline-flex; align-items: center; flex-wrap: wrap; gap: 6px; }
.dsg-organize-item-warning { color: var(--dsw-alias-state-warning, CanvasText); }
.dsg-organize-item-allowed { color: var(--dsw-alias-state-success, CanvasText); }
.dsg-organize-item-actions { display: flex; align-items: center; flex: none; gap: 6px; }
.dsg-organize-item-actions .dsg-organize-link { flex: none; white-space: nowrap; }
.dsg-organize-item-actions .dsg-organize-target { min-inline-size: 0; }
.dsg-organize-target { max-width: 180px; }
.dsg-organize-target-trigger {
  display: inline-flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  max-inline-size: 180px;
  min-inline-size: 0;
  cursor: pointer;
  text-align: start;
}
.dsg-organize-target-trigger:hover { background: var(--dsw-alias-interactive-bg-hover, color-mix(in srgb, CanvasText 8%, transparent)); }
.dsg-organize-target-label {
  min-inline-size: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.dsg-organize-target-chevron {
  display: inline-flex;
  flex: none;
  color: var(--dsw-alias-label-secondary, CanvasText);
}
.dsg-organize-link {
  appearance: none;
  border: 0;
  background: transparent;
  padding: 0 2px;
  font-size: var(--dsg-font-11, 11px);
  line-height: 16px;
  color: var(--dsw-alias-state-business-primary, #4d6bfe);
  cursor: pointer;
}
.dsg-organize-link:hover { text-decoration: underline; }
.dsg-organize-pending {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 8px;
  border-radius: 8px;
  border: 0.5px dashed var(--dsw-alias-state-warning, color-mix(in srgb, CanvasText 32%, transparent));
  background: color-mix(in srgb, var(--dsw-alias-state-warning, #d97706) 8%, transparent);
}
.dsg-organize-warnings {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 8px;
  border-radius: 6px;
  background: color-mix(in srgb, var(--dsw-alias-state-warning, #d97706) 12%, transparent);
  font-size: var(--dsg-font-11, 11px);
  line-height: 16px;
  color: var(--dsw-alias-state-warning, CanvasText);
}
.dsg-organize-empty { padding: 10px; font-size: var(--dsg-font-13, 13px); line-height: 20px; color: var(--dsw-alias-label-secondary, CanvasText); }
.dsg-organize-filter-empty { text-align: center; }
.dsg-organize-skipped { display: flex; flex-direction: column; gap: 2px; font-size: var(--dsg-font-11, 11px); line-height: 16px; color: var(--dsw-alias-label-secondary, CanvasText); }
.dsg-organize-skipped-row { display: flex; flex-wrap: wrap; column-gap: 6px; }
.dsg-organize-skipped-row > bdi { min-inline-size: 0; color: var(--dsw-alias-label-primary, CanvasText); }
.dsg-organize-notice { display: grid; justify-items: start; gap: 4px; }
.dsg-organize-inline-actions { display: flex; flex-wrap: wrap; gap: 4px 6px; max-inline-size: 100%; }
.dsg-organize-inline-actions:empty { display: none; }
.dsg-organize-inline-action {
  align-self: flex-start;
  box-sizing: border-box;
  max-inline-size: 100%;
  min-block-size: 28px;
  height: auto;
  padding: 3px 8px;
  overflow-wrap: anywhere;
}
.dsg-organize-inline-action:disabled { opacity: .4; cursor: not-allowed; }
.dsg-organize-error { font-size: var(--dsg-font-12, 12px); line-height: 18px; }
.dsg-organize-error-detail { font-family: var(--ds-font-family-code, monospace); font-size: var(--dsg-font-11, 11px); line-height: 16px; color: var(--dsw-alias-label-tertiary, CanvasText); overflow-wrap: anywhere; }
.dsg-organize-error-elapsed { font-size: var(--dsg-font-11, 11px); line-height: 16px; color: var(--dsw-alias-label-tertiary, CanvasText); }
.dsg-organize-stages { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; margin-bottom: 10px; flex: none; }
.dsg-organize-stage { display: inline-flex; align-items: center; gap: 6px; color: var(--dsw-alias-label-tertiary, CanvasText); font-size: var(--dsg-font-11, 11px); line-height: 16px; white-space: nowrap; }
.dsg-organize-stage-dot { width: 7px; height: 7px; border-radius: 50%; border: 1px solid var(--dsw-alias-border-l3, currentColor); box-sizing: border-box; }
.dsg-organize-stage[data-state="done"] { color: var(--dsw-alias-label-secondary, CanvasText); }
.dsg-organize-stage[data-state="done"] .dsg-organize-stage-dot { background: var(--dsw-alias-label-secondary, CanvasText); border-color: var(--dsw-alias-label-secondary, CanvasText); }
.dsg-organize-stage[data-state="active"] { color: var(--dsw-alias-label-primary, CanvasText); font-weight: 600; }
.dsg-organize-stage[data-state="active"] .dsg-organize-stage-dot { background: var(--dsw-alias-state-business-primary, #4d6bfe); border-color: var(--dsw-alias-state-business-primary, #4d6bfe); box-shadow: 0 0 0 3px var(--dsw-alias-state-business-primary-fade, rgba(77,107,254,.16)); }
.dsg-organize-stage[data-state="failed"] { color: var(--dsw-alias-state-error-primary, #f85149); font-weight: 600; }
.dsg-organize-stage[data-state="failed"] .dsg-organize-stage-dot { background: var(--dsw-alias-state-error-primary, #f85149); border-color: var(--dsw-alias-state-error-primary, #f85149); box-shadow: 0 0 0 3px color-mix(in srgb, var(--dsw-alias-state-error-primary, #f85149) 16%, transparent); }
.dsg-organize-tabs { display: flex; gap: 2px; flex: none; border-bottom: 0.5px solid var(--dsw-alias-border-l2, color-mix(in srgb, CanvasText 12%, transparent)); margin-bottom: 8px; }
.dsg-organize-tab { appearance: none; color: var(--dsw-alias-label-secondary, CanvasText); cursor: pointer; background: transparent; border: 0; border-bottom: 2px solid transparent; padding: 6px 10px; font: inherit; font-size: var(--dsg-font-12, 12px); line-height: 18px; }
.dsg-organize-tab:hover { color: var(--dsw-alias-label-primary, CanvasText); }
.dsg-organize-tab[aria-selected="true"] { color: var(--dsw-alias-label-primary, CanvasText); border-bottom-color: var(--dsw-alias-state-business-primary, #4d6bfe); }
.dsg-organize-output { display: flex; flex-direction: column; gap: 10px; }
.dsg-organize-output-section { display: flex; flex-direction: column; gap: 4px; }
.dsg-organize-output-heading { color: var(--dsw-alias-label-primary, CanvasText); font-size: var(--dsg-font-12, 12px); line-height: 18px; font-weight: 600; }
.dsg-organize-output-row { display: flex; align-items: baseline; justify-content: space-between; gap: 12px; min-width: 0; padding: 2px 0; }
.dsg-organize-output-label { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--dsw-alias-label-secondary, CanvasText); font-size: var(--dsg-font-12, 12px); }
.dsg-organize-output-value { flex: none; color: var(--dsw-alias-label-tertiary, CanvasText); font-variant-numeric: tabular-nums; font-size: var(--dsg-font-11, 11px); }
.dsg-organize-output-note { color: var(--dsw-alias-label-tertiary, CanvasText); font-size: var(--dsg-font-11, 11px); line-height: 16px; overflow-wrap: anywhere; }
.dsg-organize-output-warning { color: var(--dsw-alias-state-warning-primary, var(--dsw-alias-label-secondary, CanvasText)); font-size: var(--dsg-font-11, 11px); line-height: 16px; }
.dsg-organize-output-empty { color: var(--dsw-alias-label-tertiary, CanvasText); font-size: var(--dsg-font-12, 12px); }
@container (min-width: 680px) {
  .dsg-organize-workbench {
    display: grid;
    grid-template-columns: minmax(0, 1.08fr) minmax(0, 0.92fr);
    gap: 16px;
    flex: 1 1 auto;
    min-block-size: 0;
    align-items: stretch;
  }
  .dsg-organize-pane-config { overflow-y: auto; padding-inline-end: 2px; }
  .dsg-organize-candidate-list { flex: 1 1 auto; min-block-size: 140px; max-block-size: none; }
  .dsg-organize-model-settings > :first-child:not(:only-child):not(label) { flex: 1 0 100%; }
  .dsg-organize-model-settings > label { flex: 1 1 calc(50% - 4px); min-inline-size: 0; }
  .dsg-organize-target { min-width: 190px; max-width: 280px; }
}
@container (max-width: 520px) {
  .dsg-organize-group-tools { grid-template-columns: minmax(0, 1fr); }
  .dsg-organize-item { flex-wrap: wrap; }
  .dsg-organize-item-actions { flex-wrap: wrap; max-inline-size: 100%; }
}
@container (max-width: 420px) {
  .dsg-organize-layout { gap: 8px; padding: 10px; }
  .dsg-organize-content { gap: 8px; }
  .dsg-organize-candidate-list { max-block-size: 140px; }
  .dsg-organize-modes { grid-template-columns: minmax(0, 1fr); }
  .dsg-organize-mode { gap: 2px; padding: 7px; }
  .dsg-organize-logic-row { gap: 6px; }
  .dsg-organize-logic-row > .dsg-organize-select-wrap { flex: none; align-self: stretch; width: 100%; }
  .dsg-organize-logic-row .dsg-organize-select { min-inline-size: 0; }
  .dsg-organize-progress-card { padding: 12px; }
  .dsg-organize-actions { gap: 8px; }
  .dsg-organize-item-actions .dsg-organize-target { min-inline-size: 0; }
}
.dsg-organize-backdrop[dir="rtl"] .dsg-organize-mode,
.dsg-organize-backdrop[dir="rtl"] .dsg-organize-item-title,
.dsg-organize-backdrop[dir="rtl"] .dsg-organize-group-name { text-align: right; }
.dsg-organize-backdrop[dir="rtl"] .dsg-organize-flow-arrow { display: inline-block; transform: scaleX(-1); }
.dsg-organize-backdrop[dir="rtl"] .dsg-organize-tree-toggle[aria-expanded="false"] svg,
.dsg-organize-backdrop[dir="rtl"] .dsg-organize-group-collapse[aria-expanded="false"] svg,
.dsg-organize-backdrop[dir="rtl"] .dsg-organize-unchanged-toggle[aria-expanded="false"] svg { transform: scaleX(-1); }
`

/**
 * Ensure the stylesheet exists; returns a disposer that removes it when this
 * plugin lifecycle owns the tag.
 * @param {Document} documentRef
 */
export const installStyles = (documentRef = globalThis.document) => {
  if (!documentRef || typeof documentRef.createElement !== 'function') return () => {}
  const existing = documentRef.getElementById(STYLE_ID)
  if (existing) {
    existing.textContent = CSS
    return () => {}
  }
  const tag = documentRef.createElement('style')
  tag.id = STYLE_ID
  tag.textContent = CSS
  documentRef.head?.appendChild(tag)
  return () => {
    tag.remove()
  }
}
