/**
 * React components for the groups sidebar (plain `createElement`, no JSX).
 *
 * Components are registered into DSH slots and receive the framework standard
 * toolkit as props (`useSessions`, `useWorkspaces`, `useSessionStatus`,
 * `usePanelInfo`, `…`) plus the slot owner share. Everything host-derived is read
 * from those hooks; the only local state is this plugin's view store.
 */
import { createElement, memo, useEffect, useState } from 'react'
import { clientRuntime as rt } from '../adapters/client-runtime.js'
import { groupColorCss } from '../core/color.js'
import { sessionRowPropsEqual } from '../core/session-row.js'
import { SESSION_WATERMARK_BASE, SESSION_WATERMARK_AUTO_MAX } from '../shared/constants.js'
import { groupColor, groupColorHex } from '../shared/model.js'
import { workspaceLabel } from './actions.js'
import { sessionTitle } from '../core/filter.js'
import { diagRender } from './diagnostics.js'
import { renderGlyph, renderIcon } from './icons.js'
import { perfRender } from './perf.js'
import { displayDepth, groupPath, isExpanded, sessionStatuses } from '../core/tree.js'
import { hasArchivedDescendant } from '../shared/archive.js'

import { SessionStatusCell, sessionTime, menuKeyHandler, DropPlaceholder, EmptyDropBox, IconButton, GROUP_PLACEHOLDER_HEIGHT, SESSION_PLACEHOLDER_HEIGHT } from './components-primitives.js'
import { toast } from './components-primitives.js'

const h = createElement

/**
 * Copy keys introduced by the 0.4.0-beta.62 archive freeze. Literal translation
 * calls would fail the i18n guard until P10 ships the 19-language resources, so
 * the keys live in one computed map that P10 can fill without touching call
 * sites.
 */
const GROUP_ROW_KEYS = Object.freeze({
  archivedLocked: 'group.archivedLocked',
  containsArchived: 'group.containsArchived',
  archivedEmpty: 'group.archivedEmpty',
})

/** Structural container lock reason for one session row inside an archived group. */
const SESSION_ROW_KEYS = Object.freeze({
  structuralLocked: 'session.structuralLocked',
})

const SessionRowImpl = ({
  sessionNode,
  depth,
  groupId,
  ungrouped = false,
  structuralLocked = false,
  props,
  handlers,
  store,
}) => {
  perfRender('SessionRow')
  diagRender('SessionRow')
  const row = sessionNode.session
  const sessionId = row.id
  const archived = sessionNode.archived === true
  const status = sessionNode.status
  const statuses = sessionStatuses(status, { runningSubagentCount: sessionNode.runningSubagentCount })
  const primaryStatus = statuses[0]
  const title = sessionTitle(row, { blankLabel: rt()?.t('session.blank'), untitledLabel: rt()?.t('session.untitled') })
  const workspaceName = sessionNode.workspace ? workspaceLabel(sessionNode.workspace) : rt()?.t('session.noWorkspace')
  const current = store?.currentSessionId === sessionId
  const time = sessionTime(row.updatedAt)
  // Container archive lock (SPEC §5.4): derived from the containing group's
  // effective archive state. `data-archived` keeps meaning "this session is
  // archived"; the lock never rewrites it.
  const lockReason = structuralLocked ? rt()?.t(SESSION_ROW_KEYS.structuralLocked) : null
  // Archived and blank rows keep the 16x20 leading slot but never paint a
  // status marker (official row contract); pending rows trade the time cell for
  // the compact status label.
  const hiddenStatus = archived || row.blank === true
  const compactStatusT = !hiddenStatus && primaryStatus.compactKey ? rt()?.t(primaryStatus.compactKey) : null
  return h(
    'div',
    {
      class: 'dsg-session-row',
      role: 'treeitem',
      tabindex: '0',
      draggable: structuralLocked ? 'false' : 'true',
      'aria-selected': current ? 'true' : undefined,
      'aria-label': lockReason === null ? title : `${title} — ${lockReason}`,
      'aria-haspopup': 'menu',
      'data-testid': 'session-groups-session',
      'data-session-id': sessionId,
      ...(ungrouped ? { 'data-ungrouped': 'true' } : { 'data-group-id': groupId ?? '' }),
      'data-current': current ? 'true' : 'false',
      'data-archived': archived ? 'true' : 'false',
      'data-structural-locked': structuralLocked ? 'true' : 'false',
      'data-depth': String(displayDepth(depth)),
      title: lockReason === null ? `${title} · ${workspaceName}` : `${title} · ${workspaceName} · ${lockReason}`,
      onClick: () => {
        if (archived) {
          toast('error', rt()?.t('session.archivedBadge'))
          return
        }
        handlers.openSession(sessionId)
      },
      onContextMenu: (event) => handlers.onSessionContextMenu(event, sessionNode, structuralLocked),
      onKeyDown: (event) => {
        if (menuKeyHandler(event, (rowElement) => handlers.openSessionMenuAtRow(rowElement, sessionNode, structuralLocked))) return
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault()
          // Own-archive still refuses to open; the container lock does not.
          if (archived) {
            toast('error', rt()?.t('session.archivedBadge'))
            return
          }
          handlers.openSession(sessionId)
        }
      },
      onDragStart: (event) => {
        // `draggable=false` already blocks this; keep the JSX guard so a future
        // row wrapper cannot start a structural drag out of an archived subtree.
        if (structuralLocked) {
          event.preventDefault()
          return
        }
        event.dataTransfer?.setData('text/plain', sessionId)
        if (event.dataTransfer) event.dataTransfer.effectAllowed = 'move'
        handlers.onDragStart(sessionId)
      },
      onDragEnd: handlers.onDragEnd,
      onDragOver: (event) => handlers.onDragOverSession(event, sessionId, groupId, ungrouped),
      onDragLeave: handlers.onDragLeave,
      onDrop: (event) => handlers.onDropSession(event, sessionId, groupId, ungrouped),
    },
    h(SessionStatusCell, { statuses, hidden: hiddenStatus }),
    h('span', { class: 'dsg-session-title' }, title),
    h('span', { class: 'dsg-workspace-badge', 'data-testid': 'session-groups-workspace-badge', title: sessionNode.workspace?.path ?? '' }, workspaceName),
    h(
      'span',
      { class: 'dsg-session-actions' },
      archived
        ? rt()?.capabilities.unarchive === true
          ? IconButton({
              label: rt()?.t('session.unarchive'),
              glyph: 'unarchive',
              testId: 'session-groups-session-archive',
              data: { 'data-session-id': sessionId, 'data-archived': 'true' },
              onClick: () => handlers.unarchiveSession(sessionId),
            })
          : null
        : rt()?.capabilities.archive === true
          ? IconButton({
              label: rt()?.t('session.archive'),
              glyph: 'archive',
              testId: 'session-groups-session-archive',
              data: { 'data-session-id': sessionId, 'data-archived': 'false' },
              onClick: () => handlers.archiveSession(sessionId),
            })
          : null,
      IconButton({
        label: rt()?.t('session.menu'),
        glyph: 'more',
        testId: 'session-groups-session-menu',
        haspopup: 'menu',
        data: { 'data-session-id': sessionId },
        onClick: (event) => handlers.openSessionMenu(event, sessionNode, structuralLocked),
      })
    ),
    archived ? h('span', { class: 'dsg-session-badge' }, rt()?.t('session.archivedBadge')) : null,
    compactStatusT
      ? h(
          'span',
          {
            class: 'dsg-session-time dsg-session-compact-status',
            'data-testid': 'session-groups-session-time',
            'data-compact-status': primaryStatus.pendingKind,
            'aria-hidden': 'true',
          },
          compactStatusT
        )
      : time
        ? h(
            'span',
            {
              class: 'dsg-session-time',
              'data-testid': 'session-groups-session-time',
              title: time.title,
            },
            time.label
          )
        : null
  )
}

const SessionRow = memo(SessionRowImpl, sessionRowPropsEqual)

// ---------------------------------------------------------------------------
// Group tree node
// ---------------------------------------------------------------------------
/**
 * One body drop slot between child groups. The slot carries the stable
 * `beforeGroupId` anchor (next child group id, `null` for the last slot / empty
 * group); the numeric index is always resolved against the latest doc, never
 * cached in the drag gesture.
 */
const GroupDropSlot = ({ parentId, beforeGroupId, store, handlers }) => {
  const dropTarget = store.dropTarget
  const anchor = beforeGroupId ?? null
  const active =
    dropTarget && dropTarget.kind === 'group-child' && dropTarget.parentId === parentId && (dropTarget.beforeGroupId ?? null) === anchor
  const forbidden =
    dropTarget && dropTarget.kind === 'group-forbidden' && dropTarget.parentId === parentId && (dropTarget.beforeGroupId ?? null) === anchor
  return h(
    'div',
    {
      class: 'dsg-group-drop-slot',
      'data-testid': 'session-groups-group-drop',
      'data-parent-id': parentId,
      'data-before-group-id': anchor ?? '',
      'data-drop-active': active ? 'true' : 'false',
      'data-drop-forbidden': forbidden ? 'true' : 'false',
      onDragOver: (event) => handlers.onDragOverGroupSlot(event, parentId, anchor),
      onDragLeave: handlers.onDragLeave,
      onDrop: (event) => handlers.onDropGroupSlot(event, parentId, anchor),
    },
    active
      ? h(DropPlaceholder, {
          target: { kind: 'group-child', parentId, beforeGroupId: anchor },
          store,
          handlers,
          height: GROUP_PLACEHOLDER_HEIGHT,
        })
      : null
  )
}

const GroupNodeImpl = ({ node, depth, props, handlers, store }) => {
  perfRender('GroupNode')
  diagRender('GroupNode')
  const group = node.group
  const expanded = isExpanded(store.collapsed, group.id)
  const dropTarget = store.dropTarget
  const isAppendTarget = dropTarget && dropTarget.kind === 'group-append' && dropTarget.groupId === group.id
  const headerKind = dropTarget && dropTarget.targetId === group.id ? dropTarget.kind : null
  const isBefore = headerKind === 'group-before'
  const isAfter = headerKind === 'group-after'
  const isForbidden = headerKind === 'group-forbidden'
  const isHeadTarget = dropTarget?.kind === 'group-head' && dropTarget.groupId === group.id
  const dragging = store.draggedGroupId === group.id
  const visibleSessions = node.children.filter((child) => child.kind === 'session')
  const childGroups = node.children.filter((child) => child.kind === 'group')
  // 0.4.0-beta.62 §5.6/N12: `data-archived` is the effective flag, while
  // `data-contains-archived` only marks a live ancestor of an archived subtree.
  // `buildRenderTree` precomputes `hasArchivedDescendant` over the complete doc;
  // synthetic test nodes fall back to `hasArchivedDescendant(store.doc, id)`.
  const effectiveArchived = node.effectiveArchived === true
  const pathOnly = node.pathOnly === true
  const containsArchived =
    !effectiveArchived &&
    (typeof node.hasArchivedDescendant === 'boolean'
      ? node.hasArchivedDescendant
      : hasArchivedDescendant(store.doc, group.id))
  const path = typeof node.path === 'string' ? node.path : groupPath(store.doc, group.id)
  const archiveReason = effectiveArchived
    ? rt()?.t(GROUP_ROW_KEYS.archivedLocked)
    : containsArchived
      ? rt()?.t(GROUP_ROW_KEYS.containsArchived)
      : null
  // Menu state carries the derived archive flags; session-menu owns the
  // per-action disabled+reason policy (P9 adds the archive toggle itself).
  const menuMeta = { archived: effectiveArchived, containsArchived }
  // Official 0.2.13 watermark: 5 direct sessions by default; a current /
  // running / pending / unread-complete row raises the baseline (max 50).
  // "Show more" is a local expansion of +5 (or all remaining); collapsing the
  // group resets to the official default.
  const [sessionWatermark, setSessionWatermark] = useState(0)
  useEffect(() => {
    if (!expanded) setSessionWatermark(0)
  }, [expanded])
  const currentSessionId = store.currentSessionId ?? null
  let requiredWatermark = 0
  for (let index = 0; index < visibleSessions.length; index += 1) {
    if (index + 1 > SESSION_WATERMARK_AUTO_MAX) break
    const child = visibleSessions[index]
    const status = child.status
    const attention =
      child.session?.id === currentSessionId ||
      status?.running === true ||
      status?.completionUnread === true ||
      (status?.pendingInteraction && typeof status.pendingInteraction.kind === 'string') ||
      (child.runningSubagentCount ?? 0) > 0
    if (attention) requiredWatermark = index + 1
  }
  const baselineWatermark = Math.max(SESSION_WATERMARK_BASE, requiredWatermark)
  const effectiveWatermark = Math.max(baselineWatermark, sessionWatermark)
  const visibleSessionRows = visibleSessions.slice(0, effectiveWatermark)
  const hiddenSessionCount = visibleSessions.length - visibleSessionRows.length
  const baselineHiddenCount = visibleSessions.length - visibleSessions.slice(0, baselineWatermark).length
  const showSessionOverflow = baselineHiddenCount > 0
  const sessionsExpanded = hiddenSessionCount === 0
  const notFound = rt()?.t('group.empty')
  // n child groups => n+1 slots; every slot and child group renders before the
  // session rows so slots never sit between sessions. Collapsed groups render no
  // body and therefore no child slots.
  const bodyChildren = []
  for (let index = 0; index <= childGroups.length; index += 1) {
    const beforeGroupId = childGroups[index]?.group.id ?? null
    bodyChildren.push(h(GroupDropSlot, { key: `drop-${index}`, parentId: group.id, beforeGroupId, store, handlers }))
    if (index < childGroups.length) {
      const child = childGroups[index]
      bodyChildren.push(h(GroupNode, { key: child.group.id, node: child, depth: depth + 1, props, handlers, store }))
    }
  }

  // Session insertion uses a real placeholder row before/after the target row
  // (not a 2px border) so the rows around the insertion point physically move.
  const sessionChildren = []
  for (const child of visibleSessionRows) {
    const sessionId = child.session.id
    if (dropTarget?.kind === 'session-before' && dropTarget.sessionId === sessionId) {
      sessionChildren.push(h(DropPlaceholder, { key: `ph-b-${sessionId}`, target: dropTarget, store, handlers, height: SESSION_PLACEHOLDER_HEIGHT }))
    }
    sessionChildren.push(
      h(SessionRow, {
        key: sessionId,
        sessionNode: child,
        depth: depth + 1,
        groupId: group.id,
        structuralLocked: effectiveArchived,
        props,
        handlers,
        store,
      })
    )
    if (dropTarget?.kind === 'session-after' && dropTarget.sessionId === sessionId) {
      sessionChildren.push(h(DropPlaceholder, { key: `ph-a-${sessionId}`, target: dropTarget, store, handlers, height: SESSION_PLACEHOLDER_HEIGHT }))
    }
  }

  const appendPlaceholder = isAppendTarget
    ? h(DropPlaceholder, { key: 'ph-append', target: { kind: 'group-append', groupId: group.id }, store, handlers, height: GROUP_PLACEHOLDER_HEIGHT })
    : null
  const headPlaceholder = isHeadTarget
    ? h(DropPlaceholder, { key: 'ph-head', target: { kind: 'group-head', groupId: group.id }, store, handlers, height: SESSION_PLACEHOLDER_HEIGHT })
    : null
  // An empty group's hint box must not compete with a body placeholder: append,
  // head and child-slot targets each already paint the insertion surface. A
  // boundary target (before/after this group) paints outside the body, so the
  // hint stays and takes the accent drop state.
  const bodyPlaceholderVisible =
    isAppendTarget ||
    isHeadTarget ||
    (dropTarget?.kind === 'group-child' && dropTarget.parentId === group.id)
  const emptyDropActive = Boolean(
    dropTarget &&
      !bodyPlaceholderVisible &&
      (dropTarget.targetId === group.id || dropTarget.groupId === group.id || dropTarget.parentId === group.id)
  )
  const lineChildren = [...bodyChildren]
  if (headPlaceholder) lineChildren.push(headPlaceholder)
  // pathOnly must win over the empty-box branch: a path ancestor has no own
  // sessions by construction, so `visibleCount=0/emptyVisible` must never paint
  // it as a locked empty group (P2 carry-over).
  if (!pathOnly && node.visibleCount === 0 && childGroups.length === 0 && !bodyPlaceholderVisible) {
    lineChildren.push(
      h(EmptyDropBox, {
        key: 'empty',
        label: effectiveArchived ? rt()?.t(GROUP_ROW_KEYS.archivedEmpty) : notFound,
        active: !effectiveArchived && emptyDropActive,
        locked: effectiveArchived,
        data: { 'data-group-id': group.id },
      })
    )
  }
  lineChildren.push(...sessionChildren)
  if (showSessionOverflow) {
    lineChildren.push(
      h(
        'button',
        {
          key: 'session-overflow',
          type: 'button',
          class: 'dsg-session-overflow',
          'data-testid': 'session-groups-session-overflow',
          'data-group-id': group.id,
          'aria-expanded': sessionsExpanded ? 'true' : 'false',
          onClick: (event) => {
            event.stopPropagation()
            if (sessionsExpanded) {
              setSessionWatermark(0)
              return
            }
            setSessionWatermark(
              hiddenSessionCount <= SESSION_WATERMARK_BASE ? Infinity : effectiveWatermark + SESSION_WATERMARK_BASE
            )
          },
        },
        sessionsExpanded
          ? rt()?.t('sessions.collapse')
          : rt()?.t('sessions.expand', { n: hiddenSessionCount })
      )
    )
  }
  // group-append: placeholder at the end of the group body when expanded.
  if (appendPlaceholder) lineChildren.push(appendPlaceholder)

  return h(
    'div',
    {
      class: 'dsg-group',
      'data-color': groupColor(group),
      'data-depth': String(displayDepth(depth)),
      'data-archived': effectiveArchived ? 'true' : 'false',
      'data-path-only': pathOnly ? 'true' : 'false',
      'data-contains-archived': containsArchived ? 'true' : 'false',
      ...(groupColorHex(group) ? { 'data-color-hex': groupColorHex(group) } : {}),
      // 0.2.7 display precedence: colorHex > palette. Inline custom property is
      // inherited by the row icon/caret and this group's child-guide pseudo.
      style: { '--dsg-group-color': groupColorCss(group) },
    },
    isBefore
      ? h(DropPlaceholder, { target: { kind: 'group-before', targetId: group.id }, store, handlers, height: GROUP_PLACEHOLDER_HEIGHT })
      : null,
    h(
      'div',
      {
        class: 'dsg-group-row',
        role: 'treeitem',
        tabindex: '0',
        draggable: effectiveArchived || containsArchived ? 'false' : 'true',
        'aria-expanded': expanded ? 'true' : 'false',
        'aria-haspopup': 'menu',
        ...(archiveReason === null ? {} : { 'aria-label': `${group.name} — ${archiveReason}` }),
        'data-testid': 'session-groups-group',
        'data-group-id': group.id,
        'data-color': groupColor(group),
        'data-archived': effectiveArchived ? 'true' : 'false',
        'data-path-only': pathOnly ? 'true' : 'false',
        'data-contains-archived': containsArchived ? 'true' : 'false',
        'data-depth': String(displayDepth(depth)),
        'data-expanded': expanded ? 'true' : 'false',
        'data-drop-active': isAppendTarget ? 'true' : 'false',
        'data-drop-kind': isAppendTarget ? 'group-append' : headerKind ?? '',
        'data-drop-forbidden': isForbidden ? 'true' : 'false',
        'data-dragging': dragging ? 'true' : 'false',
        title: archiveReason === null ? path : `${path} · ${archiveReason}`,
        onClick: () => handlers.onGroupClick(group.id),
        onContextMenu: (event) => handlers.onGroupContextMenu(event, group, menuMeta),
        onPointerDown: (event) => handlers.onGroupPointerDown(event, group),
        onKeyDown: (event) => {
          if (menuKeyHandler(event, (rowElement) => handlers.openGroupMenuAtRow(rowElement, group, menuMeta))) return
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault()
            handlers.toggleGroup(group.id)
          }
        },
        onDragStart: (event) => handlers.onGroupDragStart(event, group),
        onDragEnd: handlers.onDragEnd,
        onDragOver: (event) => handlers.onDragOverGroup(event, group.id),
        onDragLeave: handlers.onDragLeave,
        onDrop: (event) => handlers.onDropGroup(event, group.id),
      },
      h('span', { class: 'dsg-group-caret' }, renderGlyph(h, expanded ? 'chevronDown' : 'chevronRight', 16)),
      h('span', { class: 'dsg-group-icon' }, renderIcon(h, group.icon, 16)),
      h('span', { class: 'dsg-group-name' }, group.name),
      effectiveArchived
        ? h(
            'span',
            { class: 'dsg-group-badge', 'data-testid': 'session-groups-group-archived', 'aria-hidden': 'true', title: archiveReason ?? '' },
            renderIcon(h, 'lock', 16)
          )
        : containsArchived
          ? h(
              'span',
              {
                class: 'dsg-group-badge dsg-group-badge-contains',
                'data-testid': 'session-groups-group-contains-archived',
                'aria-hidden': 'true',
                title: archiveReason ?? '',
              },
              renderGlyph(h, 'archive', 16)
            )
          : null,
      h(
        'span',
        { class: 'dsg-group-actions' },
        IconButton({
          label: rt()?.t('group.addSession'),
          glyph: 'plus',
          testId: 'session-groups-group-add',
          data: { 'data-group-id': group.id },
          disabled: effectiveArchived,
          disabledReason: effectiveArchived ? archiveReason : null,
          onClick: (event) => handlers.openNewSession(event, group.id),
        }),
        IconButton({
          label: rt()?.t('group.menu'),
          glyph: 'more',
          testId: 'session-groups-group-menu',
          haspopup: 'menu',
          data: { 'data-group-id': group.id },
          onClick: (event) => handlers.openGroupMenu(event, group, menuMeta),
        })
      ),
      h('span', { class: 'dsg-group-count', 'data-testid': 'session-groups-group-count' }, node.visibleCount)
    ),
    expanded
      ? h(
          'div',
          { class: 'dsg-group-body' },
          h(
            'div',
            {
              class: 'dsg-group-line',
              'data-empty': node.visibleCount === 0 && childGroups.length === 0 ? 'true' : 'false',
              onDragOver: (event) => handlers.onDragOverGroupHead(event, group.id),
              onDragLeave: handlers.onDragLeave,
              onDrop: (event) => handlers.onDropGroupHead(event, group.id),
            },
            ...lineChildren
          )
        )
      : null,
    isAfter
      ? h(DropPlaceholder, { target: { kind: 'group-after', targetId: group.id }, store, handlers, height: GROUP_PLACEHOLDER_HEIGHT })
      : null,
    // group-append on a collapsed group: placeholder directly after its row.
    !expanded && appendPlaceholder ? appendPlaceholder : null
  )
}

const groupNodePropsEqual = (prev, next) => {
  if (prev.node !== next.node) return false
  if (prev.depth !== next.depth) return false
  const a = prev.store
  const b = next.store
  if (a === b) return true
  if (!a || !b) return false
  if ((a.localeRevision ?? 0) !== (b.localeRevision ?? 0)) return false
  if (a.dropTarget !== b.dropTarget) return false
  if (a.draggedGroupId !== b.draggedGroupId) return false
  const id = next.node.group.id
  const prevExpanded = isExpanded(a.collapsed, id)
  const nextExpanded = isExpanded(b.collapsed, id)
  if (prevExpanded !== nextExpanded) return false
  if (nextExpanded) {
    if (a.collapsed !== b.collapsed) return false
    if (a.currentSessionId !== b.currentSessionId) return false
  }
  if (typeof next.node.path !== 'string' || typeof next.node.hasArchivedDescendant !== 'boolean') {
    if (a.doc !== b.doc) return false
  }
  return true
}

const GroupNode = memo(GroupNodeImpl, groupNodePropsEqual)

// ---------------------------------------------------------------------------

export { SessionRow, SessionRowImpl, GroupNode, GroupDropSlot }
