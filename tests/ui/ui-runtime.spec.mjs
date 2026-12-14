import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { setImmediate as settle } from 'node:timers/promises'
import { register, registerHooks } from 'node:module'
import { installClientRuntime } from '../../src/adapters/client-runtime.js'

// Map the host React peer to a test-only stub before importing UI modules.
// The loader is scoped to this test file/process and never touches src or lib.
register(new URL('../support/react-loader.mjs', import.meta.url))

const flatten = (node, out = []) => {
  if (Array.isArray(node)) {
    for (const child of node) flatten(child, out)
  } else if (node && typeof node === 'object') {
    if (node.type) out.push(node)
    if (node.props && 'children' in node.props) flatten(node.props.children, out)
  }
  return out
}
const byTestId = (tree, id) => flatten(tree).find((node) => node.props?.['data-testid'] === id)
const childrenOf = (node) => {
  const children = node?.props?.children
  if (children == null) return []
  return Array.isArray(children) ? children : [children]
}
const childByClass = (node, className) => childrenOf(node).find((child) => child?.props?.class === className)
const textOf = (node) => {
  if (typeof node === 'string') return node
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (node && typeof node === 'object') return textOf(node.props?.children)
  return ''
}
const expand = (node) => {
  if (Array.isArray(node)) return node.map(expand)
  if (!node || typeof node !== 'object') return node
  if (typeof node.type === 'function') return expand(node.type(node.props))
  if (!node.type) return node
  return { ...node, props: { ...node.props, children: expand(node.props?.children) } }
}

const uiModules = [
  'components.js',
  'components-header.js',
  'profile-switcher.js',
  'profile-preview.js',
  'profile-switch.js',
  'profile-storage.js',
  'components-profile-dialogs.js',
  'components-rows.js',
  'components-primitives.js',
  'components-ungrouped.js',
  'components-search-box.js',
  'components-resize-handle.js',
  'dialog-host.js',
  'dialog-bodies.js',
  'organize-dialog.js',
  'organize-preview.js',
  'organize-lock.js',
  'organize-undo.js',
  'session-menu.js',
  'docs-card.js',
  'scroll-area.js',
  'group-list-picker.js',
  'groups-view-width.js',
  'groups-view-search.js',
  'groups-view-state.js',
  'plugin-locale.js',
  'plugin-host-commands.js',
  'icons.js',
  'floating-label.js',
  'floating-panel.js',
  'time.js',
  'state.js',
]

test('client UI modules execute under a test React peer', async () => {
  assert.equal(uiModules.length, 32)
  for (const file of uiModules) {
    const module = await import(new URL(`../../src/client/${file}`, import.meta.url))
    assert.ok(module && typeof module === 'object', `${file} did not load`)
    assert.ok(Object.keys(module).length > 0, `${file} exported nothing`)
  }
  const components = await import(new URL('../../src/client/components.js', import.meta.url))
  const dialogs = await import(new URL('../../src/client/dialog-host.js', import.meta.url))
  const menus = await import(new URL('../../src/client/session-menu.js', import.meta.url))
  assert.equal(typeof components.GroupsView, 'function')
  assert.equal(typeof dialogs.DialogHost, 'function')
  assert.equal(typeof menus.MenuPopover, 'function')
})

test('shouldFocusDialogTarget skips a target that already sits inside the dialog', async () => {
  const { shouldFocusDialogTarget } = await import(new URL('../../src/client/dialog-host.js', import.meta.url))
  const child = { tagName: 'INPUT' }
  const dialog = { contains: (element) => element === child }
  // The delayed focus must not steal focus the user (or a test) already placed.
  assert.equal(shouldFocusDialogTarget(child, dialog), false)
  // The dialog chrome itself, an outside element, a body-like object and the
  // initial null activeElement all keep the old auto-focus behavior.
  assert.equal(shouldFocusDialogTarget(dialog, dialog), true)
  assert.equal(shouldFocusDialogTarget({ tagName: 'BUTTON' }, dialog), true)
  assert.equal(shouldFocusDialogTarget({}, dialog), true)
  assert.equal(shouldFocusDialogTarget(null, dialog), true)
})

test('OnboardingCard renders localized copy, docs link and create/dismiss', async () => {
  const { OnboardingCard } = await import(new URL('../../src/client/components-header.js', import.meta.url))
  const calls = []
  const tree = OnboardingCard({
    t: (key) => 'T:' + key,
    onCreate: () => calls.push('create'),
    onDismiss: () => calls.push('dismiss'),
    docsHref: 'https://example.test/README.zh.md',
  })
  assert.equal(tree.props.class, 'dsg-onboarding')
  assert.match(flatten(tree).map((node) => node.props?.children).filter((child) => typeof child === 'string').join(' '), /T:onboarding\.title/)
  const docs = byTestId(tree, 'session-groups-onboarding-docs')
  assert.ok(docs, 'docs link renders')
  assert.equal(docs.props.href, 'https://example.test/README.zh.md')
  assert.equal(docs.props.target, '_blank')
  assert.equal(docs.props.children, 'T:onboarding.docs')
  byTestId(tree, 'session-groups-onboarding-create').props.onClick({ stopPropagation() {} })
  byTestId(tree, 'session-groups-onboarding-dismiss').props.onClick({ stopPropagation() {} })
  assert.deepEqual(calls, ['create', 'dismiss'])
})

test('DocsCard links the settings page to the documentation site', async () => {
  installClientRuntime({ t: (key) => 'T:' + key })
  const { DocsCard } = await import(new URL('../../src/client/docs-card.js', import.meta.url))
  const { DOCS_SITE_URL } = await import(new URL('../../src/shared/constants.js', import.meta.url))
  const tree = DocsCard()
  assert.equal(tree.props.class, 'dsg-settings-docs')
  assert.equal(tree.props['data-testid'], 'session-groups-settings-docs')
  const link = byTestId(tree, 'session-groups-settings-docs-link')
  assert.ok(link, 'docs link renders')
  assert.equal(link.props.href, DOCS_SITE_URL)
  assert.equal(link.props.target, '_blank')
  assert.equal(link.props.rel, 'noreferrer noopener')
  assert.equal(link.props.children, 'T:docs.open')
  assert.match(flatten(tree).map((node) => node.props?.children).filter((child) => typeof child === 'string').join(' '), /T:docs\.title/)
})

test('Banner renders retry/dismiss wiring through the command runtime', async () => {
  const calls = []
  installClientRuntime({
    t: (key) => (key === 'banner.load-failed' ? 'Load failed' : key),
    store: { dispatch: (action, payload) => calls.push([action, payload]) },
  })
  const { Banner } = await import(new URL('../../src/client/components-header.js', import.meta.url))
  const tree = Banner({
    store: { banner: { kind: 'error', code: 'load-failed' } },
    handlers: { retryLoad: () => calls.push('retry') },
  })
  assert.equal(tree.props['data-testid'], 'session-groups-banner')
  byTestId(tree, 'session-groups-banner-retry').props.onClick({ stopPropagation() {} })
  byTestId(tree, 'session-groups-banner-dismiss').props.onClick({ stopPropagation() {} })
  assert.equal(calls[0], 'retry')
  assert.deepEqual(calls[1], ['banner', { banner: null }])
})

test('Rail renders the expand action and Toast renders only an active toast', async () => {
  installClientRuntime({ t: (key) => 'T:' + key })
  const { Rail } = await import(new URL('../../src/client/components-header.js', import.meta.url))
  const { Toast } = await import(new URL('../../src/client/session-menu.js', import.meta.url))
  let expanded = 0
  const rail = Rail({ props: { expandSidebar: () => { expanded += 1 } } })
  byTestId(rail, 'session-groups-rail-expand').props.onClick()
  assert.equal(expanded, 1)
  assert.equal(Toast({ store: { toast: null } }), null)
  const toast = Toast({ store: { toast: { message: 'saved' } } });
  assert.equal(toast.props['data-testid'], 'session-groups-toast')
  assert.equal(toast.props.children, 'saved')
})

test('VirtualSpacer is deterministic and null-state surfaces return null', async () => {
  const { VirtualSpacer } = await import(new URL('../../src/client/components-ungrouped.js', import.meta.url))
  const { DialogHost } = await import(new URL('../../src/client/dialog-host.js', import.meta.url))
  const { MenuPopover } = await import(new URL('../../src/client/session-menu.js', import.meta.url))
  const spacer = VirtualSpacer({ height: 37.6, position: 'top' })
  assert.equal(spacer.props.style.height, '38px')
  assert.equal(spacer.props['data-position'], 'top')
  assert.equal(MenuPopover({ store: { menu: null }, handlers: {} }), null)
  assert.equal(DialogHost({ store: { dialog: null }, props: {} }), null)
})


test('SessionRow renders title/status and wires open/archive/menu handlers', async () => {
  installClientRuntime({
    t: (key) => 'T:' + key,
    capabilities: { archive: true, unarchive: true },
    notify: (payload) => calls.push(['notify', payload]),
  })
  const calls = []
  const handlers = {
    openSession: (id) => calls.push(['open', id]),
    onSessionContextMenu: () => {},
    openSessionMenuAtRow: () => {},
    onDragStart: () => {},
    onDragEnd: () => {},
    onDragOverSession: () => {},
    onDragLeave: () => {},
    onDropSession: () => {},
    archiveSession: (id) => calls.push(['archive', id]),
    unarchiveSession: () => {},
    openSessionMenu: () => calls.push(['menu']),
  }
  const { SessionRow } = await import(new URL('../../src/client/components-rows.js', import.meta.url))
  const sessionNode = {
    session: { id: 's1', updatedAt: Date.now(), blank: false },
    archived: false,
    status: null,
    workspace: null,
    runningSubagentCount: 0,
  }
  const tree = SessionRow({ sessionNode, depth: 1, groupId: 'g1', props: {}, handlers, store: { currentSessionId: null } })
  const row = byTestId(tree, 'session-groups-session')
  assert.equal(row.props['data-session-id'], 's1')
  assert.match(row.props.title, /T:session\.untitled|Session/)
  row.props.onClick()
  byTestId(tree, 'session-groups-session-archive').props.onClick({ stopPropagation() {} })
  byTestId(tree, 'session-groups-session-menu').props.onClick({ stopPropagation() {} })
  assert.deepEqual(calls, [['open', 's1'], ['archive', 's1'], ['menu']])
})

test('SessionRow archived click reports through the command runtime instead of throwing', async () => {
  const notices = []
  installClientRuntime({ t: (key) => key, capabilities: { unarchive: false }, notify: (payload) => notices.push(payload) })
  const { SessionRow } = await import(new URL('../../src/client/components-rows.js', import.meta.url))
  const sessionNode = { session: { id: 's2', updatedAt: Date.now(), blank: false }, archived: true, status: null }
  const tree = SessionRow({ sessionNode, depth: 0, groupId: null, ungrouped: true, props: {}, handlers: {}, store: {} })
  tree.props.onClick()
  assert.equal(notices.length, 1)
  assert.equal(notices[0].kind, 'error')
})

test('GroupNode renders header metadata and wires click/menu handlers', async () => {
  const calls = []
  installClientRuntime({ t: (key) => 'T:' + key })
  const handlers = new Proxy({}, { get: (_target, prop) => (...args) => calls.push([String(prop), ...args]) })
  const { GroupNode } = await import(new URL('../../src/client/components-rows.js', import.meta.url))
  const doc = { groups: [{ id: 'g1', name: 'Group one', icon: 'folder', color: 'blue', parentId: null, sessionIds: [] }], ungrouped: [] }
  const node = { group: doc.groups[0], children: [], visibleCount: 0, emptyVisible: true }
  const tree = GroupNode({
    node,
    depth: 0,
    props: {},
    handlers,
    store: { doc, collapsed: {}, dropTarget: null, draggedGroupId: null },
  })
  const row = byTestId(tree, 'session-groups-group')
  assert.equal(row.props['data-group-id'], 'g1')
  assert.equal(byTestId(tree, 'session-groups-group-count').props.children, 0)
  row.props.onClick()
  byTestId(tree, 'session-groups-group-menu').props.onClick({ stopPropagation() {} })
  assert.deepEqual(calls.map((entry) => entry[0]), ['onGroupClick', 'openGroupMenu'])
})

test('GroupNode marks archived, path-only and ancestor groups structurally locked', async () => {
  installClientRuntime({ t: (key) => 'T:' + key, capabilities: { archive: false, unarchive: false } })
  const { GroupNode, SessionRow } = await import(new URL('../../src/client/components-rows.js', import.meta.url))
  const handlers = new Proxy({}, { get: () => () => {} })
  const doc = {
    groups: [
      { id: 'frozen', name: 'Frozen', icon: 'folder', color: 'blue', parentId: null, sessionIds: ['s1'], archived: true },
      { id: 'ancestor', name: 'Ancestor', icon: 'folder', color: 'blue', parentId: null, sessionIds: [] },
      { id: 'child', name: 'Child', icon: 'folder', color: 'blue', parentId: 'ancestor', sessionIds: [], archived: true },
    ],
    ungrouped: [],
  }
  const store = { doc, collapsed: {}, dropTarget: null, draggedGroupId: null, currentSessionId: null }
  const renderGroup = (node) => GroupNode({ node, depth: 0, props: {}, handlers, store })

  // Effective-archived group: full dim + lock badge, no structural drag.
  const frozenTree = renderGroup({ group: doc.groups[0], children: [], visibleCount: 0, emptyVisible: true, effectiveArchived: true })
  const frozenRow = byTestId(frozenTree, 'session-groups-group')
  assert.equal(frozenRow.props['data-archived'], 'true')
  assert.equal(frozenRow.props['data-path-only'], 'false')
  assert.equal(frozenRow.props['data-contains-archived'], 'false')
  assert.equal(frozenRow.props.draggable, 'false')
  assert.ok(byTestId(frozenTree, 'session-groups-group-archived'))
  assert.equal(byTestId(frozenTree, 'session-groups-group-contains-archived'), undefined)
  assert.equal(byTestId(frozenTree, 'session-groups-group-add').props['aria-disabled'], 'true')

  // pathOnly ancestor: header only, no dim, but a "contains archived" hint and
  // a structural drag lock because moving it would move the frozen subtree.
  const pathTree = renderGroup({ group: doc.groups[1], children: [], visibleCount: 0, emptyVisible: true, pathOnly: true, effectiveArchived: false })
  const pathRow = byTestId(pathTree, 'session-groups-group')
  assert.equal(pathRow.props['data-archived'], 'false')
  assert.equal(pathRow.props['data-path-only'], 'true')
  assert.equal(pathRow.props['data-contains-archived'], 'true')
  assert.equal(pathRow.props.draggable, 'false')
  assert.equal(byTestId(pathTree, 'session-groups-group-archived'), undefined)
  assert.ok(byTestId(pathTree, 'session-groups-group-contains-archived'))

  // A session inside a frozen group reports the container lock, not its own
  // archived flag (§5.4: data-archived means "this session is archived").
  const sessionTree = SessionRow({
    sessionNode: { session: { id: 's1', updatedAt: Date.now(), blank: false }, archived: false, status: null },
    depth: 1,
    groupId: 'frozen',
    structuralLocked: true,
    props: {},
    handlers,
    store: { currentSessionId: null },
  })
  const sessionRow = byTestId(sessionTree, 'session-groups-session')
  assert.equal(sessionRow.props['data-structural-locked'], 'true')
  assert.equal(sessionRow.props['data-archived'], 'false')
  assert.equal(sessionRow.props.draggable, 'false')
  assert.match(sessionRow.props['aria-label'], /T:session\.structuralLocked/)
})


test('MenuPopover renders a group menu and dispatches an item through handlers', async () => {
  const calls = []
  installClientRuntime({ t: (key) => 'T:' + key, capabilities: { fork: () => false } })
  const { MenuPopover } = await import(new URL('../../src/client/session-menu.js', import.meta.url))
  const handlers = new Proxy({}, { get: (_target, prop) => (...args) => calls.push([String(prop), ...args]) })
  const doc = { groups: [{ id: 'g1', name: 'Group one', icon: 'folder', color: 'blue', parentId: null, sessionIds: [] }], ungrouped: [] }
  const tree = MenuPopover({ store: { doc, menu: { kind: 'group', groupId: 'g1', x: 10, y: 20, anchorX: 10, anchorY: 20 } }, handlers })
  assert.equal(tree.props['data-menu-kind'], 'group')
  assert.equal(tree.props['data-source-id'], 'g1')
  const newSession = byTestId(tree, 'session-groups-group-new-session')
  newSession.props.onClick({ stopPropagation() {} })
  assert.deepEqual(calls[0], ['closeMenu'])
  assert.deepEqual(calls[1], ['openNewSession', null, 'g1'])
})

test('DialogHost renders a new-group dialog from non-null store state', async () => {
  installClientRuntime({ t: (key) => 'T:' + key })
  const { DialogHost } = await import(new URL('../../src/client/dialog-host.js', import.meta.url))
  const tree = DialogHost({ store: { dialog: { kind: 'new-group', titleKey: 'dialog.newGroup', parentId: null } }, props: {} })
  assert.ok(byTestId(tree, 'session-groups-dialog'))
  assert.ok(byTestId(tree, 'session-groups-dialog-input'))
  assert.equal(byTestId(tree, 'session-groups-dialog-confirm').props.children, 'T:dialog.confirm')
})

test('FlatFallback renders session rows and retry/return actions', async () => {
  let retried = 0
  let mode = null
  installClientRuntime({ t: (key) => 'T:' + key, retryLoad: () => { retried += 1 }, setMode: (next) => { mode = next }, actions: { openSession: () => {} } })
  const { FlatFallback } = await import(new URL('../../src/client/components-header.js', import.meta.url))
  const tree = FlatFallback({
    store: {},
    reason: 'route-unavailable',
    props: {
      useSessions: () => ({ ids: ['s1'], byId: { s1: { id: 's1', title: 'Session', origin: 'user' } } }),
      useWorkspaces: () => ({ items: [] }),
    },
  })
  assert.equal(tree.props['data-reason'], 'route-unavailable')
  assert.equal(byTestId(tree, 'session-groups-session').props['data-session-id'], 's1')
  byTestId(tree, 'session-groups-flat-retry').props.onClick({ stopPropagation() {} })
  byTestId(tree, 'session-groups-return').props.onClick({ stopPropagation() {} })
  assert.equal(retried, 1)
  assert.equal(mode, 'workspace')
})


test('Header renders title/status counts/options and wires new-group/toggle', async () => {
  const calls = []
  installClientRuntime({
    t: (key) => 'T:' + key,
    toggleMode: () => calls.push('toggle'),
  })
  const { Header } = await import(new URL('../../src/client/components-header.js', import.meta.url))
  const handlers = new Proxy({}, { get: (_target, prop) => (...args) => calls.push([String(prop), ...args]) })
  const tree = expand(Header({
    store: { archiveFilter: 'hidden', groupArchiveFilter: 'hidden', viewMode: 'groups' },
    handlers,
    sessionsById: {},
    workspaces: [],
    archivedSessionIds: [],
    runningSessions: { count: 2, sections: [] },
    blockedSessions: { count: 0, sections: [] },
    unreadSessions: { count: 1, sections: [] },
  }))
  assert.equal(tree.props['data-testid'], 'session-groups-header')
  assert.match(JSON.stringify(tree), /T:view\.title/)
  assert.equal(byTestId(tree, 'session-groups-running-button').props['data-count'], '2')
  assert.equal(byTestId(tree, 'session-groups-blocked-button').props['data-count'], '0')
  assert.equal(byTestId(tree, 'session-groups-view-options').props['data-filter'], 'hidden')
  assert.equal(byTestId(tree, 'session-groups-view-options').props['data-group-filter'], 'hidden')
  byTestId(tree, 'session-groups-new-group').props.onClick({ stopPropagation() {} })
  byTestId(tree, 'session-groups-toggle').props.onClick({ stopPropagation() {} })
  assert.equal(calls[0][0], 'openNewGroup')
  assert.equal(calls[0][2], null)
  assert.equal(calls[1], 'toggle')
})

test('ArchiveFilterPopover renders both tri-state segments with active checks', async () => {
  installClientRuntime({ t: (key) => 'T:' + key })
  const { ArchiveFilterPopover } = await import(new URL('../../src/client/components-header.js', import.meta.url))
  const picks = []
  const tree = expand(ArchiveFilterPopover({
    filter: 'all',
    groupFilter: 'only',
    t: (key) => 'T:' + key,
    onPick: (value) => picks.push(['sessions', value]),
    onPickGroup: (value) => picks.push(['groups', value]),
    onResetLayout: () => picks.push('reset'),
  }))
  const popover = byTestId(tree, 'session-groups-view-options-popover')
  assert.ok(popover)
  assert.equal(popover.props.role, 'menu')
  const radios = flatten(tree).filter((node) => node.props?.role === 'menuitemradio')
  assert.equal(radios.length, 6, 'two segments x three tri-state rows')
  const sessionRows = flatten(tree).filter((node) => node.props?.['data-testid'] === 'session-groups-archive-filter')
  const groupRows = flatten(tree).filter((node) => node.props?.['data-testid'] === 'session-groups-group-archive-filter')
  assert.equal(sessionRows.length, 3)
  assert.equal(groupRows.length, 3)
  assert.deepEqual(sessionRows.map((row) => row.props['data-filter']), ['hidden', 'all', 'only'])
  assert.deepEqual(groupRows.map((row) => row.props['data-group-filter']), ['hidden', 'all', 'only'])
  assert.deepEqual(sessionRows.map((row) => row.props['aria-checked']), ['false', 'true', 'false'])
  assert.deepEqual(groupRows.map((row) => row.props['aria-checked']), ['false', 'false', 'true'])
  assert.deepEqual(sessionRows.map((row) => row.props['data-active']), ['false', 'true', 'false'])
  assert.deepEqual(groupRows.map((row) => row.props['data-active']), ['false', 'false', 'true'])
  const sections = childrenOf(popover).filter((child) => child?.props?.role === 'group')
  assert.equal(sections.length, 2)
  assert.deepEqual(sections.map((section) => section.props['aria-label']), ['T:archive.section.sessions', 'T:archive.section.groups'])
  const filterHint = childrenOf(popover).find((child) => child?.props?.class === 'dsg-view-options-hint')
  assert.ok(filterHint, 'view options carry the archive hint line')
  assert.equal(filterHint.props.children, 'T:archive.hint')
  const checkOf = (row) => childrenOf(row).find((child) => child?.props?.class === 'dsg-view-option-check')
  assert.ok(checkOf(sessionRows[1]).props.children, 'active session row paints a check')
  assert.equal(checkOf(sessionRows[0]).props.children, null, 'inactive session row paints no check')
  assert.ok(checkOf(groupRows[2]).props.children, 'active group row paints a check')
  assert.equal(checkOf(groupRows[1]).props.children, null, 'inactive group row paints no check')
  // Picks are the only side effect; the popover has no local close state, so
  // both segments can be driven in one visit (§10).
  sessionRows[2].props.onClick({ stopPropagation() {} })
  groupRows[1].props.onClick({ stopPropagation() {} })
  byTestId(tree, 'session-groups-reset-layout').props.onClick({ stopPropagation() {} })
  assert.deepEqual(picks, [['sessions', 'only'], ['groups', 'all'], 'reset'])
})

test('SessionRow renders current/running/archived data attributes', async () => {
  installClientRuntime({ t: (key) => 'T:' + key, capabilities: { archive: true, unarchive: true } })
  const { SessionRow } = await import(new URL('../../src/client/components-rows.js', import.meta.url))
  const handlers = new Proxy({}, { get: () => () => {} })
  const sessionNode = {
    session: { id: 's-running', updatedAt: Date.now(), blank: false },
    archived: false,
    status: { running: true },
    workspace: null,
    runningSubagentCount: 1,
  }
  const tree = SessionRow({ sessionNode, depth: 0, groupId: 'g1', props: {}, handlers, store: { currentSessionId: 's-running' } })
  assert.equal(tree.props['data-current'], 'true')
  assert.equal(tree.props['data-archived'], 'false')
  assert.equal(tree.props['data-depth'], '0')
  assert.match(tree.props.class, /dsg-session-row/)
})


test('MenuPopover renders a session menu with fork/archive/copy actions', async () => {
  const calls = []
  installClientRuntime({ t: (key) => 'T:' + key, capabilities: { fork: () => true } })
  const { MenuPopover } = await import(new URL('../../src/client/session-menu.js', import.meta.url))
  const handlers = new Proxy({}, { get: (_target, prop) => (...args) => calls.push([String(prop), ...args]) })
  const doc = { groups: [{ id: 'g1', name: 'G', icon: 'folder', color: 'blue', parentId: null, sessionIds: ['s1'] }], ungrouped: [] }
  const tree = MenuPopover({ store: { doc, menu: { kind: 'session', sessionId: 's1', title: 'Session', archived: false, blank: false, x: 10, y: 20 } }, handlers })
  assert.equal(tree.props['data-menu-kind'], 'session')
  assert.equal(tree.props['data-source-id'], 's1')
  const labels = flatten(tree).map((node) => node.props?.children).filter((child) => typeof child === 'string')
  assert.ok(labels.includes('T:session.fork'))
  assert.ok(labels.includes('T:session.copyId'))
  const rename = flatten(tree).find((node) => node.props?.class === 'dsg-menu-item' && textOf(node) === 'T:session.rename')
  rename.props.onClick({ stopPropagation() {} })
  assert.deepEqual(calls[0], ['closeMenu'])
  assert.deepEqual(calls[1], ['openRenameSession', 's1', 'Session'])
})

test('DialogHost renders a rename-group dialog with a non-null title input', async () => {
  installClientRuntime({ t: (key) => 'T:' + key })
  const { DialogHost } = await import(new URL('../../src/client/dialog-host.js', import.meta.url))
  const doc = { groups: [{ id: 'g1', name: 'Group one', icon: 'folder', color: 'blue', parentId: null, sessionIds: [] }], ungrouped: [] }
  const tree = DialogHost({ store: { doc, dialog: { kind: 'rename-group', groupId: 'g1', titleKey: 'dialog.renameGroup', value: 'Group one' } }, props: {} })
  const dialog = byTestId(tree, 'session-groups-dialog')
  assert.ok(dialog)
  assert.equal(dialog.props['data-kind'], 'rename-group')
  assert.ok(byTestId(tree, 'session-groups-dialog-input'))
  assert.equal(byTestId(tree, 'session-groups-dialog-cancel').props.children, 'T:dialog.cancel')
})

// ---------------------------------------------------------------------------
// Profiles (SPEC §9.1-§9.3, §9.6)
// ---------------------------------------------------------------------------
const profileSnapshot = (overrides = {}) => ({
  doc: { groups: [], ungrouped: [] },
  profileId: 'default',
  profiles: {
    available: true,
    loading: false,
    degraded: false,
    activeId: 'default',
    list: [
      { id: 'default', name: 'Default', groupCount: 2, sessionCount: 5, healthy: true },
      { id: 'work', name: 'Work', groupCount: 1, sessionCount: 0, healthy: true },
    ],
    archivedList: [],
    limits: { max: 20 },
    error: null,
  },
  profilePreview: { open: false, loading: false, targetId: null, targetName: null, previewToken: null, doc: null, diff: null, stale: false, error: null },
  profileSwitching: false,
  ...overrides,
})

test('ProfileMenu renders the chevron trigger only with the profile surface', async () => {
  installClientRuntime({ t: (key) => 'T:' + key })
  const { ProfileMenu } = await import(new URL('../../src/client/profile-switcher.js', import.meta.url))
  assert.equal(ProfileMenu({ store: { profiles: { available: false } }, handlers: {} }), null)
  assert.equal(ProfileMenu({ store: {}, handlers: {} }), null)
  const base = profileSnapshot()
  const trigger = byTestId(ProfileMenu({ store: base, handlers: {}, open: false, onOpenChange: () => {} }), 'session-groups-profile-trigger')
  assert.ok(trigger)
  assert.equal(trigger.props['aria-haspopup'], 'menu')
  assert.equal(trigger.props['aria-expanded'], 'false')
  assert.equal(trigger.props['aria-label'], 'T:profiles.open')
  assert.equal(trigger.props.type, 'button')
  const opened = ProfileMenu({ store: base, handlers: {}, open: true, onOpenChange: () => {} })
  assert.equal(byTestId(opened, 'session-groups-profile-trigger').props['aria-expanded'], 'true')
  assert.ok(byTestId(expand(opened), 'session-groups-profile-popover'))
})

test('Header places the profile chevron after the title label', async () => {
  installClientRuntime({ t: (key) => 'T:' + key, toggleMode: () => {} })
  const { Header } = await import(new URL('../../src/client/components-header.js', import.meta.url))
  const handlers = new Proxy({}, { get: () => () => {} })
  const tree = expand(
    Header({
      store: { ...profileSnapshot(), archiveFilter: 'hidden', viewMode: 'groups' },
      handlers,
      sessionsById: {},
      workspaces: [],
      archivedSessionIds: [],
      runningSessions: { count: 0, sections: [] },
      blockedSessions: { count: 0, sections: [] },
      unreadSessions: { count: 0, sections: [] },
    })
  )
  const trigger = byTestId(tree, 'session-groups-profile-trigger')
  assert.ok(trigger)
  assert.equal(trigger.props['aria-label'], 'T:profiles.open')
  const title = byTestId(tree, 'session-groups-header').props.children[0]
  assert.equal(title.props.class, 'dsg-header-row')
  assert.equal(title.props.children[0].props.class, 'dsg-header-title')
  assert.equal(title.props.children[0].props.children[0].props.class, 'dsg-header-label')
})

test('ProfilePopover marks the active row, shows counts and disables items while switching', async () => {
  installClientRuntime({
    t: (key, params) =>
      key === 'profiles.counts' && params ? `${key}:${params.groups}/${params.sessions}` : 'T:' + key,
  })
  const { ProfilePopover } = await import(new URL('../../src/client/profile-switcher.js', import.meta.url))
  const calls = []
  const store = profileSnapshot()
  const tree = ProfilePopover({
    store,
    handlers: { switchProfile: (id) => calls.push(id) },
    onClose: () => calls.push('close'),
  })
  const items = flatten(tree).filter((node) => node.props?.['data-testid'] === 'session-groups-profile-item')
  assert.equal(items.length, 2)
  assert.equal(items[0].props['aria-checked'], 'true')
  assert.equal(items[1].props['aria-checked'], 'false')
  assert.equal(items[0].props['data-active'], 'true')
  const counts = flatten(tree)
    .map((node) => node.props?.children)
    .filter((child) => typeof child === 'string')
  assert.ok(counts.includes('profiles.counts:2/5'))
  assert.ok(counts.includes('profiles.counts:1/0'))
  items[1].props.onClick({ stopPropagation() {} })
  assert.deepEqual(calls, ['close', 'work'])
  const switchingTree = ProfilePopover({
    store: profileSnapshot({ profileSwitching: true }),
    handlers: { switchProfile: () => calls.push('unexpected') },
    onClose: () => {},
  })
  const switchingItems = flatten(switchingTree).filter(
    (node) => node.props?.['data-testid'] === 'session-groups-profile-item'
  )
  assert.equal(switchingItems[0].props.disabled, true)
  assert.equal(switchingItems[0].props['data-disabled'], 'true')
  switchingItems[0].props.onClick({ stopPropagation() {} })
  assert.deepEqual(calls, ['close', 'work'])
})

test('ProfilePopover surfaces degraded/error/loading states', async () => {
  installClientRuntime({ t: (key) => 'T:' + key })
  const { ProfilePopover } = await import(new URL('../../src/client/profile-switcher.js', import.meta.url))
  const degraded = ProfilePopover({
    store: profileSnapshot({
      profiles: { ...profileSnapshot().profiles, degraded: true, error: { code: 'io' }, loading: true },
    }),
    handlers: {},
    onClose: () => {},
  })
  assert.ok(byTestId(degraded, 'session-groups-profile-degraded'))
  assert.ok(byTestId(degraded, 'session-groups-profile-error'))
  const empty = ProfilePopover({
    store: profileSnapshot({ profiles: { ...profileSnapshot().profiles, list: [], loading: true } }),
    handlers: {},
    onClose: () => {},
  })
  assert.ok(byTestId(empty, 'session-groups-profile-loading'))
  assert.equal(byTestId(empty, 'session-groups-profile-loading').props['data-loading'], 'true')
})

const previewDiff = (overrides = {}) => ({
  summary: {
    groups: { current: 2, target: 3, added: 1, removed: 1, changed: 1, reordered: true },
    grouped: { current: 4, target: 5 },
    ungrouped: { current: 2, target: 1 },
    sessions: { moved: 1, newlyGrouped: 1, ungrouped: 2, stale: 1 },
  },
  groups: { added: ['New group'], removed: ['Old group'], changed: [{ id: 'g', from: 'A', to: 'B' }], reordered: true },
  sessions: {
    moved: [{ sessionId: 's1', from: 'A', to: 'B' }],
    newlyGrouped: [{ sessionId: 's2', to: 'B' }],
    ungrouped: [{ sessionId: 's3', from: 'A' }],
    stale: ['s4'],
  },
  truncated: { groups: false, sessions: false },
  ...overrides,
})

test('ProfilePreviewBody renders summary, ungrouped warning and change sections', async () => {
  const t = (key) => 'T:' + key
  const { ProfilePreviewBody } = await import(new URL('../../src/client/profile-preview.js', import.meta.url))
  const store = profileSnapshot({
    profilePreview: {
      open: true,
      loading: false,
      targetId: 'work',
      targetName: 'Work',
      previewToken: 'token',
      doc: null,
      diff: previewDiff(),
      stale: false,
      error: null,
    },
  })
  const tree = ProfilePreviewBody({ store, t, byId: { s1: { id: 's1', title: 'Session one' } } })
  assert.equal(tree.props['data-testid'], 'session-groups-profile-preview')
  assert.match(JSON.stringify(tree), /T:profiles\.previewSubtitle/)
  assert.ok(byTestId(tree, 'session-groups-profile-preview-summary'))
  assert.ok(byTestId(tree, 'session-groups-profile-preview-warning'))
  const sections = flatten(tree)
    .filter((node) => node.props?.['data-section'])
    .map((node) => node.props['data-section'])
  assert.deepEqual(sections, ['groups', 'sessions', 'stale'])
  const summaryNode = byTestId(tree, 'session-groups-profile-preview-summary')
  assert.ok(summaryNode)
  const summaryText = textOf(summaryNode)
  assert.match(summaryText, /2 → 3/)
  assert.match(summaryText, /4 → 5/)
  assert.equal(
    flatten(summaryNode).filter((node) => node.props?.class === 'dsg-profile-preview-arrow').length,
    3
  )
  const text = JSON.stringify(tree)
  assert.match(text, /Session one/)
  assert.match(text, /T:profiles\.preview\.ungroupedWarning/)
  assert.match(text, /T:profiles\.preview\.noDelete/)
  // Readability structure: the summary stays one wrapping flex line of three
  // inline stats, while every change is a two-level title/detail pair (never a
  // single `title · path` sentence).
  assert.equal(summaryNode.props.class, 'dsg-profile-preview-summary')
  const stats = flatten(summaryNode).filter((node) => node.props?.class === 'dsg-profile-preview-summary-stat')
  assert.deepEqual(
    stats.map((node) => node.props['data-stat']),
    ['groups', 'sessions', 'ungrouped']
  )
  assert.equal(
    flatten(tree).some((node) => node.props?.class === 'dsg-profile-preview-summary-row'),
    false
  )
  const changes = flatten(tree).filter((node) => node.props?.class === 'dsg-profile-preview-change')
  // The hairline divider between adjacent rows is a CSS adjacent-sibling rule,
  // so every row must stay one direct `.dsg-profile-preview-change` child of its
  // list (the first row has no divider).
  const changeLists = flatten(tree).filter((node) => node.props?.class === 'dsg-profile-preview-list')
  assert.ok(changeLists.length >= 3)
  for (const list of changeLists) {
    const items = childrenOf(list)
    assert.ok(items.length > 0)
    assert.ok(items.every((item) => item?.props?.class === 'dsg-profile-preview-change'))
  }
  const changeOf = (kind) => changes.find((node) => node.props?.['data-kind'] === kind)

  // Session moved: title on the first line, `old → new` on the indented detail.
  const moved = changeOf('moved')
  assert.ok(moved)
  const movedTitle = childByClass(moved, 'dsg-profile-preview-change-title')
  const movedDetail = childByClass(moved, 'dsg-profile-preview-change-detail')
  assert.equal(movedTitle.props.children, 'Session one')
  assert.equal(textOf(movedDetail).replace(/\s+/g, ''), 'A→B')
  assert.equal(textOf(movedTitle).includes('→'), false)
  assert.equal(childByClass(movedDetail, 'dsg-profile-preview-path-old').props.children, 'A')
  assert.equal(childByClass(movedDetail, 'dsg-profile-preview-path-new').props.children, 'B')

  // Session newly grouped / ungrouped / stale keep the same two-level shape.
  const newlyGrouped = changeOf('newlyGrouped')
  assert.ok(newlyGrouped)
  assert.equal(textOf(childByClass(newlyGrouped, 'dsg-profile-preview-change-title')), 's2')
  assert.equal(
    textOf(childByClass(newlyGrouped, 'dsg-profile-preview-change-detail')).replace(/\s+/g, ''),
    '→B'
  )
  const ungrouped = changeOf('ungrouped')
  assert.ok(ungrouped)
  assert.equal(textOf(childByClass(ungrouped, 'dsg-profile-preview-change-detail')).replace(/\s+/g, ''), 'A→T:ungrouped.title')
  const stale = changeOf('stale')
  assert.ok(stale)
  assert.equal(textOf(childByClass(stale, 'dsg-profile-preview-change-title')), 's4')
  assert.equal(
    textOf(childByClass(stale, 'dsg-profile-preview-change-detail')),
    'T:profiles.preview.stale'
  )

  // Group added/changed: inline marker + path, changed adds an old-path detail.
  const addedGroup = changeOf('added')
  assert.ok(addedGroup)
  const addedTitle = childByClass(addedGroup, 'dsg-profile-preview-change-title')
  assert.equal(childByClass(addedTitle, 'dsg-profile-preview-change-marker').props.children, '+')
  assert.equal(textOf(addedTitle), '+New group')
  const changedGroup = changeOf('changed')
  assert.ok(changedGroup)
  assert.equal(
    childByClass(childByClass(changedGroup, 'dsg-profile-preview-change-title'), 'dsg-profile-preview-change-marker').props.children,
    '~'
  )
  assert.equal(textOf(childByClass(changedGroup, 'dsg-profile-preview-change-title')), '~B')
  assert.equal(textOf(childByClass(changedGroup, 'dsg-profile-preview-change-detail')), 'A')
  const removedGroup = changeOf('removed')
  assert.ok(removedGroup)
  assert.equal(
    childByClass(childByClass(removedGroup, 'dsg-profile-preview-change-title'), 'dsg-profile-preview-change-marker').props.children,
    '−'
  )
})

test('ProfilePreviewBody keeps change titles and paths in separate wrapping lines', async () => {
  const t = (key) => 'T:' + key
  const { ProfilePreviewBody } = await import(new URL('../../src/client/profile-preview.js', import.meta.url))
  const longTitle = 'Quarterly planning session with a very long descriptive title'
  const store = profileSnapshot({
    profilePreview: {
      open: true,
      loading: false,
      targetId: 'work',
      targetName: 'Work',
      previewToken: 'token',
      doc: null,
      diff: previewDiff(),
      stale: false,
      error: null,
    },
  })
  const tree = ProfilePreviewBody({ store, t, byId: { s1: { id: 's1', title: longTitle } } })
  const changes = flatten(tree).filter((node) => node.props?.class === 'dsg-profile-preview-change')
  assert.ok(changes.length > 0)
  assert.ok(changes.every((node) => typeof node.props['data-kind'] === 'string'))

  // The session title owns the first line; the two paths keep their own text
  // nodes on the indented detail line (no `title · old → new` sentence).
  const moved = changes.find((node) => node.props['data-kind'] === 'moved')
  assert.ok(moved)
  const titleNode = childByClass(moved, 'dsg-profile-preview-change-title')
  const detailNode = childByClass(moved, 'dsg-profile-preview-change-detail')
  assert.equal(titleNode.props.children, longTitle)
  const detailTexts = flatten(detailNode)
    .map((node) => node.props?.children)
    .filter((child) => typeof child === 'string')
  assert.deepEqual(detailTexts, ['A', '→', 'B'])

  // Group changed: new path is the title, the replaced path is the detail.
  const changed = changes.find((node) => node.props['data-kind'] === 'changed')
  assert.ok(changed)
  assert.equal(textOf(childByClass(changed, 'dsg-profile-preview-change-title')), '~B')
  assert.equal(textOf(childByClass(changed, 'dsg-profile-preview-change-detail')), 'A')
  assert.equal(
    flatten(changes)
      .map((node) => node.props?.children)
      .filter((child) => typeof child === 'string')
      .some((child) => child.includes(' · ')),
    false
  )
})

test('ProfilePreviewBody truncates oversized change lists with the remaining count', async () => {
  const t = (key) => 'T:' + key
  const { ProfilePreviewBody } = await import(new URL('../../src/client/profile-preview.js', import.meta.url))
  const added = Array.from({ length: 130 }, (_, index) => `G${index}`)
  const diff = previewDiff({
    summary: {
      groups: { current: 0, target: 130, added: 130, removed: 0, changed: 0, reordered: false },
      grouped: { current: 0, target: 0 },
      ungrouped: { current: 0, target: 0 },
      sessions: { moved: 0, newlyGrouped: 0, ungrouped: 0, stale: 0 },
    },
    groups: { added, removed: [], changed: [], reordered: false },
    sessions: { moved: [], newlyGrouped: [], ungrouped: [], stale: [] },
  })
  const store = profileSnapshot({
    profilePreview: { open: true, loading: false, targetId: 'work', targetName: 'Work', previewToken: 'token', doc: null, diff, stale: false, error: null },
  })
  const tree = ProfilePreviewBody({ store, t, byId: {} })
  const truncated = byTestId(tree, 'session-groups-profile-preview-truncated')
  assert.ok(truncated)
  assert.equal(truncated.props.children, 'T:profiles.preview.truncated')
  const rows = flatten(tree).filter((node) => node.props?.['data-kind'] === 'added')
  assert.equal(rows.length, 100)
})

test('DialogHost renders the profile-preview dialog with its dedicated footer', async () => {
  installClientRuntime({ t: (key) => 'T:' + key, store: { dispatch: () => {} } })
  const { DialogHost } = await import(new URL('../../src/client/dialog-host.js', import.meta.url))
  const store = {
    ...profileSnapshot(),
    profilePreview: {
      open: true,
      loading: false,
      targetId: 'work',
      targetName: 'Work',
      previewToken: 'token',
      doc: null,
      diff: previewDiff(),
      stale: false,
      error: null,
    },
    dialog: { kind: 'profile-preview', targetId: 'work', targetName: 'Work', titleKey: 'profiles.previewTitle' },
  }
  const tree = expand(DialogHost({ store, props: {}, sessionsById: {} }))
  const dialog = byTestId(tree, 'session-groups-dialog')
  assert.equal(dialog.props['data-kind'], 'profile-preview')
  assert.equal(dialog.props['aria-modal'], 'true')
  assert.ok(byTestId(tree, 'session-groups-profile-preview'))
  assert.ok(byTestId(tree, 'session-groups-profile-preview-confirm'))
  assert.ok(byTestId(tree, 'session-groups-profile-preview-cancel'))
  assert.equal(byTestId(tree, 'session-groups-dialog-confirm'), undefined)
  assert.match(JSON.stringify(tree), /T:profiles\.previewTitle/)
})

test('ProfileRecovery offers only healthy profiles when the active one is unhealthy', async () => {
  installClientRuntime({ t: (key) => 'T:' + key, retryLoad: () => {}, refreshProfiles: () => {} })
  const { ProfileRecovery } = await import(new URL('../../src/client/profile-switcher.js', import.meta.url))
  const t = (key) => 'T:' + key
  assert.equal(ProfileRecovery({ store: { profiles: { available: false }, banner: { code: 'profile-unhealthy' } }, t }), null)
  assert.equal(
    ProfileRecovery({ store: { profiles: { available: true, list: [] }, banner: { code: 'load-failed' } }, t }),
    null
  )
  const tree = ProfileRecovery({
    store: {
      profiles: {
        available: true,
        list: [
          { id: 'default', name: 'Default', healthy: true },
          { id: 'broken', name: 'Broken', healthy: false },
          { id: 'old', name: 'Old', healthy: true, archived: true },
        ],
      },
      banner: { code: 'profile-unhealthy' },
    },
    t,
  })
  assert.equal(tree.props['data-code'], 'profile-unhealthy')
  const items = flatten(tree).filter((node) => node.props?.['data-testid'] === 'session-groups-profile-recovery-item')
  assert.equal(items.length, 1)
  assert.equal(items[0].props['data-profile-id'], 'default')
  assert.match(JSON.stringify(tree), /T:error\.title/)
  assert.match(JSON.stringify(tree), /T:profiles\.degraded/)
})

test('ProfilePreviewActions disables confirm while stale and cancels through the store', async () => {
  const dispatched = []
  installClientRuntime({ t: (key) => 'T:' + key, store: { dispatch: (action, payload) => dispatched.push([action, payload]) } })
  const { ProfilePreviewActions } = await import(new URL('../../src/client/profile-preview.js', import.meta.url))
  const actions = ProfilePreviewActions({
    store: profileSnapshot({ profilePreview: { ...profileSnapshot().profilePreview, open: true, stale: true } }),
    t: (key) => 'T:' + key,
  })
  const confirm = actions.find((node) => node.props['data-testid'] === 'session-groups-profile-preview-confirm')
  assert.equal(confirm.props.disabled, true)
  assert.equal(confirm.props['data-stale'], 'true')
  assert.equal(confirm.props.children, 'T:profiles.preview.confirm')
  const cancel = actions.find((node) => node.props['data-testid'] === 'session-groups-profile-preview-cancel')
  cancel.props.onClick()
  assert.deepEqual(dispatched, [
    ['dialog', { dialog: null }],
    ['profile-preview-close', undefined],
  ])
  const toggle = flatten(actions).find(
    (node) => node.props?.['data-testid'] === 'session-groups-profile-preview-disable'
  )
  assert.equal(typeof toggle.props.onChange, 'function')
})

test('profile preview preference round-trips through injected storage', async () => {
  const { readProfilePreviewDisabled, writeProfilePreviewDisabled } = await import(
    new URL('../../src/client/profile-storage.js', import.meta.url)
  )
  const memory = {
    value: null,
    getItem() {
      return this.value
    },
    setItem(key, value) {
      this.value = value
    },
    removeItem() {
      this.value = null
    },
  }
  assert.equal(readProfilePreviewDisabled(memory), false)
  writeProfilePreviewDisabled(true, memory)
  assert.equal(memory.value, '0')
  assert.equal(readProfilePreviewDisabled(memory), true)
  writeProfilePreviewDisabled(false, memory)
  assert.equal(memory.value, null)
  assert.equal(readProfilePreviewDisabled(memory), false)
})

test('an empty or identical preview activates directly without a dialog', async () => {
  const { beginProfileSwitch } = await import(
    new URL('../../src/client/profile-switch.js', import.meta.url)
  )
  const { isPreviewDiffEmpty } = await import(
    new URL('../../src/client/profile-preview.js', import.meta.url)
  )
  assert.equal(isPreviewDiffEmpty(null), true)
  assert.equal(isPreviewDiffEmpty(previewDiff()), false)
  assert.equal(
    isPreviewDiffEmpty({
      summary: {
        groups: { current: 1, target: 1, added: 0, removed: 0, changed: 0, reordered: false },
        grouped: { current: 1, target: 1 },
        ungrouped: { current: 0, target: 0 },
        sessions: { moved: 0, newlyGrouped: 0, ungrouped: 0, stale: 0 },
      },
    }),
    true
  )
  const dispatched = []
  const state = profileSnapshot()
  let activated = null
  installClientRuntime({
    t: (key) => 'T:' + key,
    store: { getSnapshot: () => state, dispatch: (action, payload) => dispatched.push([action, payload]) },
    isPending: () => false,
    notify: () => {},
    previewProfile: async (id) => {
      state.profilePreview = {
        ...state.profilePreview,
        targetId: id,
        targetName: 'Work',
        previewToken: 'token',
        doc: { groups: [], ungrouped: [] },
        diff: {
          summary: {
            groups: { current: 0, target: 0, added: 0, removed: 0, changed: 0, reordered: false },
            grouped: { current: 0, target: 0 },
            ungrouped: { current: 0, target: 0 },
            sessions: { moved: 0, newlyGrouped: 0, ungrouped: 0, stale: 0 },
          },
          groups: { added: [], removed: [], changed: [], reordered: false },
          sessions: { moved: [], newlyGrouped: [], ungrouped: [], stale: [] },
        },
      }
      return { ok: true }
    },
    activateProfile: async (args) => {
      activated = args
      return { ok: true, activeId: args.id, profile: { id: args.id, name: 'Work' }, doc: { revision: 3 } }
    },
  })
  await beginProfileSwitch({ t: (key) => 'T:' + key }, 'work')
  assert.deepEqual(activated, { id: 'work', previewToken: 'token' })
  assert.equal(dispatched.some(([action]) => action === 'profile-preview-open'), false)
  assert.equal(dispatched.some(([action]) => action === 'dialog'), false)
})

test('Toast renders and runs a text action, clearing the toast first', async () => {
  const dispatched = []
  installClientRuntime({
    t: (key) => 'T:' + key,
    store: { dispatch: (action, payload) => dispatched.push([action, payload]) },
  })
  const { Toast } = await import(new URL('../../src/client/session-menu.js', import.meta.url))
  let undone = 0
  const tree = Toast({
    store: {
      toast: {
        kind: 'success',
        message: 'Switched to Work',
        action: { label: 'Undo!', onClick: () => { undone += 1; dispatched.push(['undone']) } },
      },
    },
  })
  assert.equal(byTestId(tree, 'session-groups-toast').props['data-testid'], 'session-groups-toast')
  const action = byTestId(tree, 'session-groups-toast-action')
  assert.equal(action.props.children, 'Undo!')
  action.props.onClick({ stopPropagation() {} })
  assert.equal(undone, 1)
  assert.deepEqual(dispatched[0], ['toast', { toast: null }])
  assert.deepEqual(dispatched[1], ['undone'])
})

// ---------------------------------------------------------------------------
// Save-as + manage (SPEC §9.2/§9.4/§9.5, plan S7)
// ---------------------------------------------------------------------------
test('ProfilePopover footer exposes save-as/manage and disables them while degraded or busy', async () => {
  installClientRuntime({ t: (key) => 'T:' + key })
  const { ProfilePopover } = await import(new URL('../../src/client/profile-switcher.js', import.meta.url))
  const calls = []
  const handlers = { openSaveAs: () => calls.push('saveAs'), openManage: () => calls.push('manage') }
  const onClose = (options) => calls.push(['close', options])
  const tree = ProfilePopover({ store: profileSnapshot(), handlers, onClose })
  assert.ok(byTestId(tree, 'session-groups-profile-footer'))
  const saveAs = byTestId(tree, 'session-groups-profile-save-as')
  const manage = byTestId(tree, 'session-groups-profile-manage')
  assert.equal(saveAs.props.children, 'T:profiles.saveAs')
  assert.equal(manage.props.children, 'T:profiles.manage')
  assert.equal(saveAs.props.disabled, undefined)
  saveAs.props.onClick({ stopPropagation() {} })
  manage.props.onClick({ stopPropagation() {} })
  assert.deepEqual(calls, [
    ['close', { restoreFocus: true }],
    'saveAs',
    ['close', { restoreFocus: true }],
    'manage',
  ])

  const degraded = ProfilePopover({
    store: profileSnapshot({ profiles: { ...profileSnapshot().profiles, degraded: true } }),
    handlers,
    onClose: () => {},
  })
  assert.equal(byTestId(degraded, 'session-groups-profile-save-as').props.disabled, true)
  assert.equal(byTestId(degraded, 'session-groups-profile-manage').props.disabled, true)

  const busy = ProfilePopover({ store: profileSnapshot({ profileSwitching: true }), handlers, onClose: () => {} })
  assert.equal(byTestId(busy, 'session-groups-profile-save-as').props.disabled, true)
  assert.equal(byTestId(busy, 'session-groups-profile-manage').props.disabled, true)
})

test('ProfilePopover caps save-as at the profile limit but keeps manage reachable', async () => {
  installClientRuntime({ t: (key, params) => (params ? `${key}:${params.max}` : 'T:' + key) })
  const { ProfilePopover } = await import(new URL('../../src/client/profile-switcher.js', import.meta.url))
  const list = Array.from({ length: 20 }, (_, index) => ({
    id: `p${index}`,
    name: `P${index}`,
    groupCount: 0,
    sessionCount: 0,
    healthy: true,
  }))
  const tree = ProfilePopover({
    store: profileSnapshot({ profiles: { ...profileSnapshot().profiles, activeId: 'p0', list } }),
    handlers: {},
    onClose: () => {},
  })
  const saveAs = byTestId(tree, 'session-groups-profile-save-as')
  assert.equal(saveAs.props.disabled, true)
  assert.equal(saveAs.props['data-limit'], 'true')
  assert.equal(saveAs.props.title, 'profiles.limit:20')
  assert.equal(byTestId(tree, 'session-groups-profile-manage').props.disabled, undefined)
})

test('profile dialog handlers build the copy name and request archived rows', async () => {
  const dispatched = []
  const refreshCalls = []
  const store = profileSnapshot({ profiles: { ...profileSnapshot().profiles, activeId: 'work' } })
  installClientRuntime({
    t: (key) => 'T:' + key,
    store: {
      getSnapshot: () => store,
      dispatch: (action, payload) => dispatched.push([action, payload]),
    },
    refreshProfiles: (options) => refreshCalls.push(options),
  })
  const { openSaveAs, openManage } = await import(
    new URL('../../src/client/components-profile-dialogs.js', import.meta.url)
  )
  const t = (key) => ({ 'profiles.copySuffix': 'copy', 'profiles.defaultName': 'Default' })[key] ?? 'T:' + key
  assert.equal(openSaveAs({ t }), 'Work copy')
  assert.equal(dispatched[0][0], 'dialog')
  assert.equal(dispatched[0][1].dialog.kind, 'profile-save-as')
  assert.equal(dispatched[0][1].dialog.value, 'Work copy')

  openManage({ t })
  assert.equal(dispatched[1][1].dialog.kind, 'profile-manage')
  assert.deepEqual(refreshCalls, [{ includeArchived: true, background: true }])

  // Default profile has no stored name: the localized default name is the base.
  store.profiles = { ...store.profiles, activeId: 'default', list: [{ id: 'default', name: null, groupCount: 0, sessionCount: 0 }] }
  assert.equal(openSaveAs({ t }), 'Default copy')

  // A taken default name is numbered instead of seeded as a duplicate.
  store.profiles = {
    ...store.profiles,
    activeId: 'work',
    list: [
      { id: 'work', name: 'Work', groupCount: 1, sessionCount: 0 },
      { id: 'copy-1', name: 'Work copy', groupCount: 0, sessionCount: 0 },
      { id: 'copy-2', name: 'Work copy 2', groupCount: 0, sessionCount: 0 },
    ],
  }
  assert.equal(openSaveAs({ t }), 'Work copy 3')

  // An over-long active name is shortened so the whole default stays inside
  // the host's 40-character cap and remains submittable.
  const longName = 'W'.repeat(40)
  store.profiles = {
    ...store.profiles,
    activeId: 'long',
    list: [{ id: 'long', name: longName, groupCount: 0, sessionCount: 0 }],
  }
  const trimmed = openSaveAs({ t })
  assert.equal(trimmed.length, 40)
  assert.match(trimmed, / copy$/)
  assert.equal(trimmed.startsWith('W'.repeat(35)), true, 'the stem is cut, not the suffix')
  assert.equal(store.profiles.list.some((profile) => profile.name === trimmed), false)

  // The same cut name collides too: the next ordinal keeps the same cap.
  store.profiles = {
    ...store.profiles,
    list: [
      { id: 'long', name: longName, groupCount: 0, sessionCount: 0 },
      { id: 'long-copy', name: trimmed, groupCount: 0, sessionCount: 0 },
    ],
  }
  const numbered = openSaveAs({ t })
  assert.equal(numbered.length, 40)
  assert.match(numbered, / copy 2$/)
  assert.equal(numbered, `${'W'.repeat(33)} copy 2`)
})

test('save-as opens on a submittable default even when the copy name is taken', async () => {
  installClientRuntime({ t: (key) => 'T:' + key, store: { dispatch: () => {} } })
  const { DialogHost } = await import(new URL('../../src/client/dialog-host.js', import.meta.url))
  const { cloneName } = await import(new URL('../../src/client/components-profile-dialogs.js', import.meta.url))
  const t = (key) => ({ 'profiles.copySuffix': 'copy', 'profiles.defaultName': 'Default' })[key] ?? 'T:' + key
  const store = profileSnapshot({
    profiles: {
      ...profileSnapshot().profiles,
      activeId: 'work',
      list: [
        { id: 'work', name: 'Work', groupCount: 1, sessionCount: 0, healthy: true },
        { id: 'copy-1', name: 'Work copy', groupCount: 0, sessionCount: 0, healthy: true },
      ],
    },
  })
  const value = cloneName(store, t)
  assert.equal(value, 'Work copy 2')
  const tree = expand(
    DialogHost({
      store: { ...store, dialog: { kind: 'profile-save-as', titleKey: 'profiles.saveAs', value } },
      props: {},
      sessionsById: {},
    })
  )
  assert.equal(byTestId(tree, 'session-groups-profile-save-as-name').props.value, 'Work copy 2')
  // The dialog validates its live value, so a deduped default must not open on
  // an error or with Create disabled before the user typed anything.
  assert.equal(byTestId(tree, 'session-groups-profile-dialog-error'), undefined)
  assert.equal(byTestId(tree, 'session-groups-profile-save-as-confirm').props.disabled, undefined)

  // Submit-time validation remains: typing the taken name still blocks Create.
  const duplicate = expand(
    DialogHost({
      store: { ...store, dialog: { kind: 'profile-save-as', titleKey: 'profiles.saveAs', value: 'Work' } },
      props: {},
      sessionsById: {},
    })
  )
  assert.equal(byTestId(duplicate, 'session-groups-profile-save-as-confirm').props.disabled, true)
  assert.equal(byTestId(duplicate, 'session-groups-profile-dialog-error').props.children, 'T:profiles.nameDuplicate')
})

test('manage list disables the last archive row without the "Up to 1 profiles" copy', async () => {
  installClientRuntime({
    t: (key, params) => (params ? `${key}:${params.max}` : 'T:' + key),
    store: { dispatch: () => {} },
  })
  const { DialogHost } = await import(new URL('../../src/client/dialog-host.js', import.meta.url))
  // The active profile is missing from the list (e.g. it is temporarily
  // unhealthy), so the single row reaches the last-profile branch rather than
  // the active/default branches.
  const store = {
    ...profileSnapshot({
      profiles: {
        ...profileSnapshot().profiles,
        activeId: 'work',
        list: [{ id: 'side', name: 'Side', groupCount: 0, sessionCount: 0, healthy: true }],
        limits: { max: 20 },
      },
    }),
    dialog: { kind: 'profile-manage', titleKey: 'profiles.title' },
  }
  const tree = expand(DialogHost({ store, props: {}, sessionsById: {} }))
  assert.equal(byTestId(tree, 'session-groups-profile-manage-count').props.children, '1/20')
  const row = flatten(tree).find((node) => node.props?.['data-testid'] === 'session-groups-profile-manage-row')
  const archive = byTestId(row, 'session-groups-profile-archive')
  assert.equal(archive.props.disabled, true)
  assert.equal(archive.props['data-disabled'], 'true')
  // The tooltip reports the real registry cap instead of the remaining row
  // count (which would read "Up to 1 profiles" beside a disabled button).
  assert.equal(archive.props.title, 'profiles.limit:20')
  assert.doesNotMatch(archive.props.title, /1 profile/)
})

test('DialogHost renders the save-as dialog with its copy preview and inline validation', async () => {
  installClientRuntime({
    t: (key, params) => (params ? `${key}:${params.groups}/${params.sessions}` : 'T:' + key),
    store: { dispatch: () => {} },
  })
  const { DialogHost } = await import(new URL('../../src/client/dialog-host.js', import.meta.url))
  const store = {
    ...profileSnapshot(),
    dialog: { kind: 'profile-save-as', titleKey: 'profiles.saveAs', value: 'Work copy' },
  }
  const tree = expand(DialogHost({ store, props: {}, sessionsById: {} }))
  assert.equal(byTestId(tree, 'session-groups-dialog').props['data-kind'], 'profile-save-as')
  assert.ok(byTestId(tree, 'session-groups-profile-save-as-dialog'))
  const input = byTestId(tree, 'session-groups-profile-save-as-name')
  assert.equal(input.props.value, 'Work copy')
  assert.equal(input.props.maxlength, '40')
  assert.equal(byTestId(tree, 'session-groups-profile-save-as-preview').props.children, 'profiles.createPreview:2/5')
  const confirm = byTestId(tree, 'session-groups-profile-save-as-confirm')
  assert.equal(confirm.props.disabled, undefined)
  assert.equal(confirm.props.children, 'T:profiles.create')
  assert.ok(byTestId(tree, 'session-groups-profile-save-as-cancel'))
  assert.equal(byTestId(tree, 'session-groups-profile-dialog-error'), undefined)

  const duplicate = expand(
    DialogHost({
      store: { ...store, dialog: { ...store.dialog, value: 'Work' } },
      props: {},
      sessionsById: {},
    })
  )
  assert.equal(byTestId(duplicate, 'session-groups-profile-save-as-confirm').props.disabled, true)
  assert.equal(
    byTestId(duplicate, 'session-groups-profile-dialog-error').props.children,
    'T:profiles.nameDuplicate'
  )

  const tooLong = expand(
    DialogHost({
      store: { ...store, dialog: { ...store.dialog, value: 'x'.repeat(41) } },
      props: {},
      sessionsById: {},
    })
  )
  assert.equal(
    byTestId(tooLong, 'session-groups-profile-dialog-error').props.children,
    'T:profiles.nameInvalid'
  )
  assert.equal(byTestId(tooLong, 'session-groups-profile-save-as-confirm').props.disabled, true)

  // Host-side rejection (e.g. a duplicate the stale list did not know about)
  // lands in the same inline error slot through `dialog.error`.
  const serverError = expand(
    DialogHost({
      store: {
        ...store,
        dialog: { ...store.dialog, value: 'Fresh', error: 'profiles.nameDuplicate', errorParams: null },
      },
      props: {},
      sessionsById: {},
    })
  )
  assert.equal(
    byTestId(serverError, 'session-groups-profile-dialog-error').props.children,
    'T:profiles.nameDuplicate'
  )
  assert.equal(byTestId(serverError, 'session-groups-profile-save-as-confirm').props.disabled, undefined)
})

test('save-as confirm calls the bridge createProfile with the trimmed name', async () => {
  const created = []
  const dispatched = []
  const store = {
    ...profileSnapshot(),
    dialog: { kind: 'profile-save-as', titleKey: 'profiles.saveAs', value: '  Work copy  ' },
  }
  installClientRuntime({
    t: (key) => 'T:' + key,
    store: {
      getSnapshot: () => store,
      dispatch: (action, payload) => dispatched.push([action, payload]),
    },
    createProfile: async (payload) => {
      created.push(payload)
      return { ok: true }
    },
  })
  const { DialogHost } = await import(new URL('../../src/client/dialog-host.js', import.meta.url))
  const tree = expand(DialogHost({ store, props: {}, sessionsById: {} }))
  byTestId(tree, 'session-groups-profile-save-as-confirm').props.onClick()
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.deepEqual(created, [{ name: 'Work copy' }])
  assert.deepEqual(dispatched, [])
})

test('DialogHost manage list marks active/archived rows and guards archive', async () => {
  installClientRuntime({ t: (key) => 'T:' + key, store: { dispatch: () => {} } })
  const { DialogHost } = await import(new URL('../../src/client/dialog-host.js', import.meta.url))
  const store = {
    ...profileSnapshot({
      profiles: {
        ...profileSnapshot().profiles,
        activeId: 'work',
        list: [
          { id: 'default', name: 'Default', groupCount: 2, sessionCount: 5, updatedAt: '2026-11-01T00:00:00.000Z' },
          { id: 'work', name: 'Work', groupCount: 1, sessionCount: 0, updatedAt: '2026-11-02T00:00:00.000Z' },
          { id: 'side', name: 'Side', groupCount: 0, sessionCount: 3 },
        ],
        archivedList: [{ id: 'old', name: 'Old', groupCount: 0, sessionCount: 0, archived: true }],
        limits: { max: 3 },
      },
    }),
    dialog: { kind: 'profile-manage', titleKey: 'profiles.title' },
  }
  const tree = expand(DialogHost({ store, props: {}, sessionsById: {} }))
  assert.equal(byTestId(tree, 'session-groups-dialog').props['data-kind'], 'profile-manage')
  assert.ok(byTestId(tree, 'session-groups-profile-manage-dialog'))
  assert.equal(byTestId(tree, 'session-groups-profile-manage-count').props.children, '3/3')
  const rows = flatten(tree).filter((node) => node.props?.['data-testid'] === 'session-groups-profile-manage-row')
  assert.equal(rows.length, 4)
  assert.equal(rows[1].props['data-active'], 'true')
  assert.equal(rows[3].props['data-archived'], 'true')
  assert.ok(byTestId(rows[1], 'session-groups-profile-manage-current'))
  assert.ok(byTestId(rows[3], 'session-groups-profile-manage-archived'))
  assert.equal(byTestId(rows[3], 'session-groups-profile-rename'), undefined)
  const archiveButtons = flatten(rows[1])
    .concat(flatten(rows[0]))
    .filter((node) => node.props?.['data-testid'] === 'session-groups-profile-archive')
  assert.equal(archiveButtons[0].props.disabled, true)
  assert.equal(archiveButtons[0].props.title, 'T:profiles.current')
  assert.equal(archiveButtons[1].props.disabled, true)
  assert.equal(archiveButtons[1].props.title, 'T:profiles.defaultName')
  const sideRow = rows[2]
  assert.equal(byTestId(sideRow, 'session-groups-profile-archive').props.disabled, undefined)
  assert.ok(byTestId(tree, 'session-groups-profile-preview-reset'))
})

test('manage rows open the rename/archive dialogs and reset the switch preview', async () => {
  const dispatched = []
  const store = profileSnapshot({
    profiles: {
      ...profileSnapshot().profiles,
      activeId: 'work',
      list: [
        { id: 'default', name: 'Default', groupCount: 2, sessionCount: 5 },
        { id: 'work', name: 'Work', groupCount: 1, sessionCount: 0 },
        { id: 'side', name: 'Side', groupCount: 0, sessionCount: 0 },
      ],
      archivedList: [{ id: 'old', name: 'Old', groupCount: 0, sessionCount: 0, archived: true }],
    },
  })
  installClientRuntime({
    t: (key) => 'T:' + key,
    store: { getSnapshot: () => store, dispatch: (action, payload) => dispatched.push([action, payload]) },
  })
  const { ProfileManageBody } = await import(
    new URL('../../src/client/components-profile-dialogs.js', import.meta.url)
  )
  const t = (key) => 'T:' + key
  const rows = flatten(ProfileManageBody({ store, t })).filter(
    (node) => node.props?.['data-testid'] === 'session-groups-profile-manage-row'
  )
  byTestId(rows[2], 'session-groups-profile-rename').props.onClick({ stopPropagation() {} })
  assert.equal(dispatched[0][1].dialog.kind, 'profile-rename')
  assert.equal(dispatched[0][1].dialog.profileId, 'side')
  assert.equal(dispatched[0][1].dialog.value, 'Side')
  assert.equal(dispatched[0][1].dialog.returnTo, 'profile-manage')
  byTestId(rows[2], 'session-groups-profile-archive').props.onClick({ stopPropagation() {} })
  assert.equal(dispatched[1][1].dialog.kind, 'profile-archive')
  assert.equal(dispatched[1][1].dialog.profileName, 'Side')
  assert.equal(dispatched[1][1].dialog.returnTo, 'profile-manage')

  const memory = {
    value: '0',
    getItem() {
      return this.value
    },
    setItem(key, value) {
      this.value = value
    },
    removeItem() {
      this.value = null
    },
  }
  const body = ProfileManageBody({ store, t, storage: memory })
  const reset = byTestId(body, 'session-groups-profile-preview-reset')
  assert.equal(reset.props.defaultChecked, true)
  reset.props.onChange({ target: { checked: false } })
  assert.equal(memory.value, null)
})

test('rename and archive confirm dialogs reuse DialogHost chrome and return to manage', async () => {
  const dispatched = []
  installClientRuntime({
    t: (key, params) => (params ? `${key}:${params.max}` : 'T:' + key),
    store: { dispatch: (action, payload) => dispatched.push([action, payload]) },
  })
  const { DialogHost } = await import(new URL('../../src/client/dialog-host.js', import.meta.url))
  const renameStore = {
    ...profileSnapshot(),
    dialog: {
      kind: 'profile-rename',
      titleKey: 'profiles.rename',
      profileId: 'work',
      profileName: 'Work',
      value: 'Work',
      returnTo: 'profile-manage',
    },
  }
  const renameTree = expand(DialogHost({ store: renameStore, props: {}, sessionsById: {} }))
  assert.equal(byTestId(renameTree, 'session-groups-dialog').props['data-kind'], 'profile-rename')
  assert.equal(byTestId(renameTree, 'session-groups-profile-rename-name').props.value, 'Work')
  assert.equal(
    byTestId(renameTree, 'session-groups-profile-rename-confirm').props.children,
    'T:profiles.rename'
  )
  byTestId(renameTree, 'session-groups-profile-rename-cancel').props.onClick()
  assert.deepEqual(dispatched[0], ['dialog', { dialog: { kind: 'profile-manage', titleKey: 'profiles.title' } }])

  const archiveStore = {
    ...profileSnapshot(),
    dialog: {
      kind: 'profile-archive',
      titleKey: 'profiles.archive',
      profileId: 'side',
      profileName: 'Side',
      returnTo: 'profile-manage',
      error: 'profiles.limit',
      errorParams: { max: 20 },
    },
  }
  const archiveTree = expand(DialogHost({ store: archiveStore, props: {}, sessionsById: {} }))
  assert.equal(byTestId(archiveTree, 'session-groups-dialog').props['data-kind'], 'profile-archive')
  assert.equal(byTestId(archiveTree, 'session-groups-profile-archive-confirm').props.children, 'T:profiles.archive')
  const error = flatten(archiveTree).find((node) => node.props?.class === 'dsg-dialog-error')
  assert.equal(error.props.children, 'profiles.limit:20')
  const ordered = flatten(archiveTree).filter((node) =>
    ['session-groups-profile-archive-cancel', 'session-groups-profile-archive-confirm'].includes(
      node.props?.['data-testid']
    )
  )
  assert.deepEqual(
    ordered.map((node) => node.props['data-testid']),
    ['session-groups-profile-archive-cancel', 'session-groups-profile-archive-confirm'],
    'cancel must precede confirm so the confirm button is never the initial focus'
  )
})

test('rename and archive confirm call the bridge with the trimmed name / target id', async () => {
  const calls = []
  const store = profileSnapshot()
  installClientRuntime({
    t: (key) => 'T:' + key,
    store: { getSnapshot: () => store, dispatch: () => {} },
    renameProfile: async (payload) => {
      calls.push(['rename', payload])
      return { ok: true }
    },
    archiveProfile: async (payload) => {
      calls.push(['archive', payload])
      return { ok: true }
    },
  })
  const { DialogHost } = await import(new URL('../../src/client/dialog-host.js', import.meta.url))
  const renameTree = expand(
    DialogHost({
      store: {
        ...store,
        dialog: {
          kind: 'profile-rename',
          titleKey: 'profiles.rename',
          profileId: 'work',
          value: '  Work renamed  ',
          returnTo: 'profile-manage',
        },
      },
      props: {},
      sessionsById: {},
    })
  )
  byTestId(renameTree, 'session-groups-profile-rename-confirm').props.onClick()
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.deepEqual(calls[0], ['rename', { id: 'work', name: 'Work renamed' }])

  const archiveTree = expand(
    DialogHost({
      store: {
        ...store,
        dialog: { kind: 'profile-archive', titleKey: 'profiles.archive', profileId: 'side', profileName: 'Side' },
      },
      props: {},
      sessionsById: {},
    })
  )
  byTestId(archiveTree, 'session-groups-profile-archive-confirm').props.onClick()
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.deepEqual(calls[1], ['archive', { id: 'side' }])
})

// ---------------------------------------------------------------------------
// 0.4.0-beta.64 floating panels (SPEC §6.2-§6.4, §9.4)
// ---------------------------------------------------------------------------
test('floating popover roots expose data-placement and the inline style hook', async () => {
  const t = (key) => 'T:' + key
  installClientRuntime({ t })
  const { ArchiveFilterPopover } = await import(new URL('../../src/client/components-header.js', import.meta.url))
  const { ProfilePopover } = await import(new URL('../../src/client/profile-switcher.js', import.meta.url))
  const viewOptions = expand(
    ArchiveFilterPopover({
      filter: 'hidden',
      groupFilter: 'hidden',
      t,
      onPick: () => {},
      onPickGroup: () => {},
      onResetLayout: () => {},
      triggerRef: { current: null },
    })
  )
  const profile = ProfilePopover({
    store: profileSnapshot(),
    handlers: {},
    onClose: () => {},
    triggerRef: { current: null },
  })
  const panels = [
    ['session-groups-view-options-popover', viewOptions],
    ['session-groups-profile-popover', profile],
  ]
  for (const [testid, root] of panels) {
    assert.equal(root.props['data-testid'], testid)
    assert.ok(
      ['inline-end', 'inline-start', 'flipped', 'clamped'].includes(root.props['data-placement']),
      `${testid} starts on a logical placement token, got ${root.props['data-placement']}`
    )
    assert.ok(root.props.ref, `${testid} attaches the floating-panel ref`)
    const style = root.props.style
    assert.equal(typeof style, 'object')
    for (const key of ['left', 'top', 'maxHeight']) {
      assert.match(style[key], /^\d+px$/, `${testid} style.${key}`)
    }
    // Content-sized panels cap `maxWidth`; the border-box `width` is left to
    // the measured first layout (spec §6.4 convergent write).
    assert.match(style.maxWidth, /^\d+px$/, `${testid} style.maxWidth`)
    assert.equal(style.width, undefined, `${testid} must not pin an outer width`)
  }
})

test('single-line labels and menu rows keep a title and a label span', async () => {
  const t = (key) => 'T:' + key
  installClientRuntime({ t, capabilities: { fork: () => false } })
  const { ArchiveFilterPopover, Header } = await import(
    new URL('../../src/client/components-header.js', import.meta.url)
  )
  const { ProfilePopover } = await import(new URL('../../src/client/profile-switcher.js', import.meta.url))
  const { MenuPopover } = await import(new URL('../../src/client/session-menu.js', import.meta.url))

  // 1) View-options single-line labels: six tri-state rows plus reset layout.
  const viewOptions = expand(
    ArchiveFilterPopover({
      filter: 'hidden',
      groupFilter: 'hidden',
      t,
      onPick: () => {},
      onPickGroup: () => {},
      onResetLayout: () => {},
      triggerRef: { current: null },
    })
  )
  const optionLabels = flatten(viewOptions).filter((node) => node.props?.class === 'dsg-view-option-label')
  assert.equal(optionLabels.length, 7)
  for (const label of optionLabels) assert.equal(label.props.title, label.props.children)

  // 2) Profile rows: the visible label and the full title always agree. The two
  //    smart-organize rows below the list are not profile rows, so they are
  //    filtered out by their own test id before the label check.
  const profile = ProfilePopover({ store: profileSnapshot(), handlers: {}, onClose: () => {} })
  const profileRows = flatten(profile).filter(
    (node) => node.props?.['data-testid'] === 'session-groups-profile-item'
  )
  const profileLabels = profileRows.flatMap((row) =>
    flatten(row).filter((node) => node.props?.class === 'dsg-profile-item-label')
  )
  assert.equal(profileLabels.length, 2)
  for (const label of profileLabels) assert.equal(label.props.title, label.props.children)

  // 3) Menu rows: the text lives in `.dsg-menu-item-label` and the button keeps
  //    the full copy (or the disabled reason) in `title`.
  const doc = {
    groups: [{ id: 'g1', name: 'Group one', icon: 'folder', color: 'blue', parentId: null, sessionIds: [] }],
    ungrouped: [],
  }
  const menu = MenuPopover({
    store: { doc, menu: { kind: 'group', groupId: 'g1', x: 10, y: 20, anchorX: 10, anchorY: 20 } },
    handlers: new Proxy({}, { get: () => () => {} }),
  })
  const menuItems = flatten(menu).filter((node) => node.props?.role === 'menuitem')
  assert.ok(menuItems.length > 0)
  for (const item of menuItems) {
    const label = childByClass(item, 'dsg-menu-item-label')
    assert.ok(label, `menu item ${item.props['data-testid'] ?? 'unnamed'} keeps its label span`)
    assert.equal(typeof item.props.title, 'string')
    assert.ok(item.props.title.length > 0)
    assert.equal(childrenOf(item).some((child) => typeof child === 'string'), false)
  }

  // 4) The three status triggers keep their tooltip label (`title`).
  const header = expand(
    Header({
      store: { archiveFilter: 'hidden', groupFilter: 'hidden', viewMode: 'groups' },
      handlers: new Proxy({}, { get: () => () => {} }),
      sessionsById: {},
      workspaces: [],
      archivedSessionIds: [],
      runningSessions: { count: 0, sections: [] },
      blockedSessions: { count: 0, sections: [] },
      unreadSessions: { count: 0, sections: [] },
    })
  )
  const statusTriggers = flatten(header).filter((node) =>
    ['session-groups-running-button', 'session-groups-blocked-button', 'session-groups-unread-button'].includes(
      node.props?.['data-testid']
    )
  )
  assert.equal(statusTriggers.length, 3)
  for (const trigger of statusTriggers) assert.equal(typeof trigger.props.title, 'string')
})

// ---------------------------------------------------------------------------
// 0.4.0-beta.67 smart organize (spec §3.8/§3.12/§3.14)
// ---------------------------------------------------------------------------
const organizeItem = (sessionId, overrides = {}) => ({
  sessionId,
  title: `Title ${sessionId}`,
  updatedAt: 1000,
  current: false,
  running: false,
  confidence: 'high',
  selected: true,
  pending: false,
  skipped: false,
  allowed: false,
  wasSelected: false,
  blocked: false,
  changed: false,
  selectable: true,
  target: { kind: 'new', ref: 'n1' },
  reason: '',
  warnings: [],
  ...overrides,
})

const organizeSnapshot = (overrides = {}) => ({
  state: 'idle',
  open: true,
  firstUse: false,
  editable: ['idle', 'failed', 'missing'].includes(overrides.state ?? 'idle') && !overrides.viewOnly,
  canStart: true,
  canConfirm: true,
  connection: 'connected',
  canDismiss: !['done', 'applying'].includes(overrides.state),
  canAdjust: overrides.state === 'failed',
  localSetup: true,
  mode: 'quick',
  logic: { preset: '', text: '' },
  entry: { disabled: false, key: null, params: null },
  model: { provider: 'deepseek', model: 'chat' },
  counts: { eligibleTotal: 4, candidates: 3, empty: 1, unverified: 0, groups: 1 },
  estimate: { calls: 1, inputTokens: 120, outputTokens: 20, totalTokens: 140, timeMs: 4000 },
  usage: null,
  overLimit: false,
  confirm: null,
  plan: {
    planId: 'plan-1',
    snapshot: { profileId: 'default', docRevision: 2, capturedAt: 1 },
    estimate: null,
    usage: { source: 'estimated' },
    warnings: [],
  },
  preview: {
    groups: [],
    existing: [],
    pending: [],
    warnings: [],
    empty: false,
    logicUsed: 'T:organize.logic.hint',
    limitHint: false,
  },
  applied: [],
  skipped: [],
  error: null,
  undo: { available: false, reason: 'empty' },
  cancelPrompt: false,
  canApply: false,
  canDeferPreview: overrides.state === 'ready',
  selectedCount: 0,
  ...overrides,
})

const fakeOrganize = (snapshot, calls = []) => ({
  getSnapshot: () => snapshot,
  subscribe: () => () => {},
  open: () => calls.push('open'),
  undo: () => calls.push('undo'),
  requestClose: () => calls.push('requestClose'),
  requestCloseAndKeepRun: (hasUnsubmittedEdit) => calls.push(['requestCloseAndKeepRun', hasUnsubmittedEdit]),
  requestDismiss: () => calls.push('requestDismiss'),
  adjust: () => calls.push('adjust'),
  deferPreview: () => calls.push('deferPreview'),
  confirmCancel: (token) => calls.push(['confirmCancel', token]),
  dismissCancel: (token) => calls.push(['dismissCancel', token]),
  ackFirstUse: () => calls.push('ack'),
  setMode: (mode) => calls.push(`mode:${mode}`),
  setModel: (provider, model) => calls.push(`model:${provider}:${model}`),
  setReasoningEffort: (effort) => calls.push(`effort:${effort}`),
  setLogic: (logic) => calls.push(`logic:${JSON.stringify(logic)}`),
  start: () => calls.push('start'),
  confirm: () => calls.push('confirm'),
  setCandidateQuery: (query) => calls.push(['query', query]),
  selectCandidates: (all) => calls.push(['selectCandidates', all]),
  claimEditor: () => { calls.push('claimEditor'); return true },
  retryDraft: (token) => calls.push(['retryDraft', token]),
  resolveDraftConflict: (choice, authority) => calls.push([choice, authority]),
  retryObservation: () => calls.push('retryObservation'),
  retryRelease: (token) => calls.push(['retryRelease', token]),
  checkDocument: () => calls.push('checkDocument'),
  retryApply: () => calls.push('retryApply'),
  apply: () => calls.push('apply'),
  regenerate: () => calls.push('regenerate'),
  toggleItem: (sessionId) => calls.push(`toggle:${sessionId}`),
  toggleGroup: (key) => calls.push(`group:${key}`),
  setTarget: (sessionId, target) => calls.push(`target:${sessionId}:${JSON.stringify(target)}`),
  renameGroup: (ref, name) => calls.push(`rename:${ref}:${name}`),
  setParent: (ref, parentId) => calls.push(`parent:${ref}:${parentId}`),
  mergeGroup: (ref, target) => calls.push(`merge:${ref}:${JSON.stringify(target)}`),
  skipItem: (sessionId) => calls.push(`skip:${sessionId}`),
  allowChanged: (sessionId) => calls.push(`allow:${sessionId}`),
})

const organizeT = (key, params) => (params ? `T:${key}:${JSON.stringify(params)}` : `T:${key}`)

const renderOrganize = async (snapshot, calls = []) => {
  const { DialogHost } = await import(new URL('../../src/client/dialog-host.js', import.meta.url))
  const controller = fakeOrganize(snapshot, calls)
  const store = {
    doc: {
      groups: [{ id: 'g-1', name: 'Existing', parentId: null, sessionIds: [], icon: 'hash', color: 'blue' }],
      ungrouped: [],
    },
  }
  installClientRuntime({ t: organizeT, organize: controller })
  store.dialog = { kind: 'organize', titleKey: 'organize.title' }
  return { tree: expand(DialogHost({ store })), calls, controller }
}

test('DialogHost sizes from the live viewport before the resize listener runs', async () => {
  const { DIALOG_GEOMETRY_KEY } = await import('../../src/client/dialog-geometry.js')
  const preferred = { x: 299, y: 114, width: 570, height: 600 }
  const other = { x: 650, y: 100, width: 360, height: 200 }
  const original = JSON.stringify({ organize: preferred, 'profile-manage': other })
  const storage = new Map([[DIALOG_GEOMETRY_KEY, original]])
  const cleanups = []
  const globals = {
    innerWidth: 1100,
    innerHeight: 800,
    localStorage: { getItem: (key) => storage.get(key), setItem: (key, value) => storage.set(key, value) },
    __DSG_REACT_TEST_EFFECTS__: cleanups,
  }
  const descriptors = Object.fromEntries(Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]))
  for (const [key, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
  }
  try {
    const { tree } = await renderOrganize(organizeSnapshot())
    const handle = byTestId(tree, 'session-groups-dialog-resizer')
    globalThis.innerHeight = 410
    handle.props.onKeyDown({ key: 'ArrowLeft', preventDefault() {} })
    assert.equal(storage.get(DIALOG_GEOMETRY_KEY), original, 'keydown does not write the preference')
    handle.props.onKeyUp({ key: 'ArrowLeft' })
    assert.deepEqual(JSON.parse(storage.get(DIALOG_GEOMETRY_KEY)), {
      organize: { ...preferred, width: 560 },
      'profile-manage': other,
    })
  } finally {
    for (const cleanup of cleanups.reverse()) cleanup?.()
    for (const [key, descriptor] of Object.entries(descriptors)) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else delete globalThis[key]
    }
  }
})

test('ProfilePopover renders the organize separator, entry and undo rows with tooltips', async () => {
  const calls = []
  installClientRuntime({
    t: (key) => 'T:' + key,
    organize: fakeOrganize(organizeSnapshot({ undo: { available: true, reason: null } }), calls),
  })
  const { ProfilePopover } = await import(new URL('../../src/client/profile-switcher.js', import.meta.url))
  const tree = ProfilePopover({ store: profileSnapshot(), handlers: {}, onClose: () => calls.push('close') })
  assert.ok(byTestId(tree, 'session-groups-profile-separator'))
  const entry = byTestId(tree, 'session-groups-organize-entry')
  assert.equal(entry.props.role, 'menuitem')
  assert.equal(entry.props.title, 'T:organize.entry')
  assert.equal(entry.props['aria-disabled'], 'false')
  assert.equal(flatten(entry).some((node) => node.props?.class === 'dsg-icon'), true, '16px bulb icon, no emoji')
  entry.props.onClick({ stopPropagation() {} })
  const undo = byTestId(tree, 'session-groups-organize-undo-entry')
  assert.equal(undo.props.title, 'T:organize.undoEntry')
  assert.equal(flatten(undo).some((node) => node.props?.class === 'dsg-glyph'), true, 'restore glyph')
  undo.props.onClick({ stopPropagation() {} })
  assert.deepEqual(calls, ['close', 'open', 'close', 'undo'])

  // Capability blocks admission, but the explicit read-only path stays reachable.
  const observed = []
  installClientRuntime({
    t: (key) => 'T:' + key,
    organize: {
      ...fakeOrganize(organizeSnapshot({
        canObserve: true,
        entry: { disabled: true, key: 'organize.disabled.needsEnable', params: null },
        undo: { available: false, reason: 'empty' },
      })),
      open: (options) => observed.push(options),
    },
  })
  const disabledTree = ProfilePopover({ store: profileSnapshot(), handlers: {}, onClose: () => {} })
  const disabledEntry = byTestId(disabledTree, 'session-groups-organize-entry')
  assert.equal(disabledEntry.props.disabled, true)
  assert.equal(disabledEntry.props['data-disabled'], 'true')
  assert.equal(disabledEntry.props['aria-disabled'], 'true')
  assert.equal(disabledEntry.props.title, 'T:organize.disabled.needsEnable')
  assert.equal(textOf(byTestId(disabledTree, 'session-groups-organize-entry-reason')), 'T:organize.disabled.needsEnable')
  const observe = byTestId(disabledTree, 'session-groups-organize-observe')
  assert.equal(observe.props.title, 'T:organize.run.observe')
  observe.props.onClick({ stopPropagation() {} })
  assert.deepEqual(observed, [{ observeOnly: true }])
  const disabledUndo = byTestId(disabledTree, 'session-groups-organize-undo-entry')
  assert.equal(disabledUndo.props.disabled, true)
  assert.equal(disabledUndo.props.title, 'T:organize.undoUnavailable')
})

test('OrganizeDialog keeps all steps pending while looking for the confirmed run', async () => {
  const get = (tree, id) => byTestId(tree, 'session-groups-organize-' + id)
  for (const fields of [
    { state: 'running', run: null },
    { state: 'checking', run: null },
    { state: 'running', run: { state: 'running', stage: 'future-stage' } },
  ]) {
    const { tree } = await renderOrganize(organizeSnapshot(fields))
    const progress = get(tree, 'progress')
    const title = fields.run ? 'organize.starting' : 'organize.run.checking'
    assert.equal(textOf(flatten(progress).find((node) => node.props?.role === 'status')), 'T:' + title)
    for (const step of ['scan', 'model', 'preview', 'apply']) {
      assert.equal(get(tree, 'stage-' + step).props['data-state'], 'pending', `${fields.state}/${step}`)
    }
    assert.equal(get(tree, 'stages').props['data-failed'], 'false')
    assert.equal(get(tree, 'stages').props['data-stage'] ?? null, null)
    assert.equal(progress.props['data-stage'] ?? null, null)
  }
})

test('OrganizeDialog shares known phases between the steps and progress card', async () => {
  const get = (tree, id) => byTestId(tree, 'session-groups-organize-' + id)
  for (const [stage, step, title] of [
    ['accepted', 'scan', 'organize.run.accepted'],
    ['preflight', 'scan', 'organize.run.preflight'],
    ['scan', 'scan', 'organize.progress.scan'],
    ['summary', 'model', 'organize.run.summary'],
    ['quick', 'model', 'organize.run.quick'],
    ['cluster', 'model', 'organize.run.cluster'],
    ['validate', 'model', 'organize.run.validate'],
    ['preview', 'preview', 'organize.run.preview'],
  ]) {
    const { tree } = await renderOrganize(organizeSnapshot({ state: 'running', run: { state: 'running', stage } }))
    const progress = get(tree, 'progress')
    assert.equal(progress.props['data-stage'], stage)
    assert.equal(get(tree, 'stages').props['data-stage'], stage)
    assert.equal(get(tree, 'stage-' + step).props['data-state'], 'active', stage)
    assert.equal(textOf(flatten(progress).find((node) => node.props?.role === 'status')), 'T:' + title)
  }
  const estimating = await renderOrganize(organizeSnapshot({ state: 'estimating', run: null }))
  assert.equal(get(estimating.tree, 'progress').props['data-stage'], 'scan')
  assert.equal(get(estimating.tree, 'stages').props['data-stage'], 'scan')
  assert.equal(get(estimating.tree, 'stage-scan').props['data-state'], 'active')
})

test('OrganizeDialog shows host progress and usage separately while reconnecting', async () => {
  const { tree } = await renderOrganize(organizeSnapshot({
    state: 'running', connection: 'reconnecting',
    run: { state: 'running', stage: 'summary', progress: { processed: 23, total: 47, succeeded: 20, skipped: 3, retrying: 1 } },
    usage: { calls: 24, inputTokens: 50, outputTokens: 30, totalTokens: 80, completeness: 'partial' },
  }))
  assert.equal(byTestId(tree, 'session-groups-organize-progress').props['data-stage'], 'summary')
  assert.ok(textOf(tree).includes('T:organize.run.processedSessions:{"processed":23,"total":47}'))
  assert.ok(textOf(tree).includes('T:organize.run.tally:{"succeeded":20,"skipped":3,"retrying":1}'))
  assert.ok(textOf(tree).includes('T:organize.run.reconnecting'))
  assert.ok(textOf(tree).includes('T:organize.run.usagePartial:{"calls":24,"tokens":80}'))
  assert.equal(byTestId(tree, 'session-groups-organize-estimate'), undefined)
  assert.equal(byTestId(tree, 'session-groups-organize-failed'), undefined)
})

// Give only the fixture's dialog import a React peer with persistent state.
const loadOrganizeClockDialog = async () => {
  const dialogUrl = new URL('../../src/client/organize-dialog.js?clock-fixture', import.meta.url).href
  const stubUrl = new URL('../support/react-runtime.mjs', import.meta.url).href
  const peerSource = [
    'export * from ' + JSON.stringify(stubUrl),
    'export let useState',
    'export const setUseState = (hook) => { useState = hook }',
  ].join('\n')
  const peerUrl = 'data:text/javascript,' + encodeURIComponent(peerSource)
  const hook = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === 'react' && context.parentURL === dialogUrl) return { url: peerUrl, shortCircuit: true }
      return nextResolve(specifier, context)
    },
  })
  try {
    const { setUseState } = await import(peerUrl)
    const { OrganizeDialog } = await import(dialogUrl)
    return { OrganizeDialog, setUseState }
  } finally {
    hook.deregister()
  }
}

const organizeClockFixture = async (t) => {
  const { OrganizeDialog, setUseState } = await loadOrganizeClockDialog()
  const timers = new Set()
  const cleanups = []
  let now = 20_500
  t.mock.method(Date, 'now', () => now)
  t.mock.method(globalThis, 'setInterval', (callback, ms) => {
    assert.equal(ms, 1000)
    timers.add(callback)
    return callback
  })
  t.mock.method(globalThis, 'clearInterval', (callback) => assert.equal(timers.delete(callback), true))
  const renderWithState = (state, render, effects) => {
    let nextSlot = 0
    setUseState((initial) => {
      const slot = nextSlot++
      if (!(slot in state)) state[slot] = typeof initial === 'function' ? initial() : initial
      return [state[slot], (value) => { state[slot] = value }]
    })
    if (effects) globalThis.__DSG_REACT_TEST_EFFECTS__ = effects
    try { return render() }
    finally {
      setUseState(undefined)
      delete globalThis.__DSG_REACT_TEST_EFFECTS__
    }
  }
  let snapshot
  let dialogState
  let clock
  const controller = { ...fakeOrganize(null), getSnapshot: () => snapshot }
  const unmountClock = () => {
    if (!clock) return
    for (const cleanup of clock.cleanups.reverse()) cleanup?.()
    clock = undefined
  }
  const unmount = () => {
    unmountClock()
    for (const cleanup of cleanups.splice(0).reverse()) cleanup?.()
    dialogState = undefined
  }
  t.after(unmount)
  const update = (fields) => {
    snapshot = organizeSnapshot(fields)
    const tree = renderWithState(dialogState, () => OrganizeDialog({ controller, t: organizeT }), cleanups)
    const meta = flatten(tree).find((node) => node.props?.class === 'dsg-organize-progress-meta')
    const children = childrenOf(meta)
    const elapsed = children.find((node) => typeof node?.type === 'function')
    // Reconcile the clock in its fixed slot by component type and React key.
    if (clock && (clock.type !== elapsed?.type || clock.key !== elapsed.props.key)) unmountClock()
    if (elapsed) {
      const mounting = !clock
      clock ??= { type: elapsed.type, key: elapsed.props.key, state: [], cleanups: [] }
      const row = renderWithState(clock.state, () => elapsed.type(elapsed.props), mounting ? clock.cleanups : undefined)
      meta.props.children = children.map((child) => child === elapsed ? row : child)
    }
    return expand(tree)
  }
  const mount = (fields) => {
    dialogState = []
    return update(fields)
  }
  return { mount, update, unmount, timers, setNow: (at) => { now = at } }
}

test('R3 shows elapsed from the active run snapshot and only mounts its clock in the visible progress card', async (t) => {
  const { mount, update, unmount, timers, setNow } = await organizeClockFixture(t)
  const elapsed = (tree) => byTestId(tree, 'session-groups-organize-elapsed')
  const run = { profileId: 'default', hostEpoch: 'epoch', runId: 'first', state: 'running', stage: 'summary', acceptedAt: 0 }
  const check = (fields, seconds) => {
    const row = elapsed(mount(fields))
    assert.equal(row?.props['data-elapsed-seconds'], seconds)
    if (seconds !== undefined) assert.equal(textOf(row), `T:organize.elapsed:{"seconds":${seconds}}`)
    assert.equal(timers.size, seconds === undefined ? 0 : 1)
    unmount()
    assert.equal(timers.size, 0)
  }

  check({ state: 'estimating', startedAt: 18_000 }, 2)
  for (const state of ['queued', 'running', 'cancelling']) {
    check({ state: 'running', connection: 'reconnecting', startedAt: 18_000, run: { ...run, state } }, 20)
  }
  const runA = { state: 'running', run }
  assert.equal(elapsed(mount(runA)).props['data-elapsed-seconds'], 20)
  assert.equal(timers.size, 1)
  const [timerA] = timers
  setNow(27_500)
  // Keep the start time and mounted dialog, and switch run IDs before an interval can tick.
  const runB = { state: 'running', run: { ...run, runId: 'second' } }
  const firstFrameB = elapsed(update(runB))
  assert.equal(firstFrameB.props['data-elapsed-seconds'], 27, 'B uses the current time on its first render')
  assert.equal(textOf(firstFrameB), 'T:organize.elapsed:{"seconds":27}')
  assert.equal(timers.has(timerA), false, 'switching runs clears the A interval')
  assert.equal(timers.size, 1, 'B has one new interval')
  unmount()
  assert.equal(timers.size, 0, 'unmount clears the B interval')

  check({ state: 'running', run: { ...run, runId: 'second', acceptedAt: 25_000 } }, 2)
  check({ state: 'running', run: { ...run, runId: 'future', acceptedAt: 28_000 } }, 0)
  for (const acceptedAt of [undefined, null, '20000', -1, NaN, Infinity]) {
    check({ state: 'running', startedAt: 18_000, run: { ...run, acceptedAt } }, undefined)
  }
  check({ state: 'checking', startedAt: 18_000 }, undefined)
  check({ state: 'running', run: { ...run, state: 'ready' } }, undefined)
  check({ state: 'running', run, cancelPrompt: 'cancel' }, undefined)
  for (const state of ['idle', 'confirming', 'ready', 'applying', 'done', 'cancelled', 'interrupted', 'empty']) {
    check({ state, startedAt: 18_000, run: { ...run, state } }, undefined)
  }
})

test('R3 freezes failed host elapsed for the initiator and the attached observer and preserves local failure elapsed', async (t) => {
  const { mount, unmount, timers, setNow } = await organizeClockFixture(t)
  const run = { profileId: 'default', hostEpoch: 'epoch', runId: 'first', state: 'failed', stage: 'summary',
    acceptedAt: 0, updatedAt: 12_700 }
  const error = { code: 'organize-llm-failed', key: 'organize.failed.body', stage: 'summary' }
  const check = (fields, seconds) => {
    const tree = mount({ state: 'failed', ...fields })
    const row = byTestId(tree, 'session-groups-organize-error-elapsed')
    assert.equal(row?.props['data-elapsed-seconds'], seconds)
    assert.equal(timers.size, 0)
    unmount()
  }
  check({ run, startedAt: 1000, error: { ...error, elapsedMs: 19_500 } }, 12)
  setNow(80_000)
  check({ run, viewOnly: true, error }, 12)
  check({ run: { ...run, acceptedAt: 13_000 }, error }, 0)
  for (const acceptedAt of [undefined, '0', -1]) {
    const legacy = { ...run, acceptedAt }
    check({ run: legacy, error: { ...error, elapsedMs: 4300 } }, 4)
    check({ run: legacy, viewOnly: true, error }, undefined)
  }
  check({ startedAt: 76_000, error: { ...error, stage: 'scan', elapsedMs: 2900 } }, 2)
})

test('OrganizeDialog reports batches in both grouping stages', async () => {
  for (const stage of ['quick', 'cluster']) {
    const { tree } = await renderOrganize(organizeSnapshot({
      state: 'running', connection: 'connected',
      run: { state: 'running', stage, progress: { total: 4, processed: 2 } },
    }))
    assert.ok(textOf(tree).includes('T:organize.run.processedBatches:{"processed":2,"total":4}'))
    assert.equal(textOf(byTestId(tree, 'session-groups-organize-cancel')), 'T:organize.run.background')
  }
})

test('OrganizeDialog shows status-read and unresolved-commit notices without host failure', async () => {
  const status = await renderOrganize(organizeSnapshot({ state: 'running', connection: 'unavailable',
    statusError: { code: 'fence-unavailable', key: 'organize.run.statusUnavailable' },
    run: { state: 'running', stage: 'summary', progress: { total: 47, processed: 23 } },
  }))
  const notice = byTestId(status.tree, 'session-groups-organize-status-error')
  assert.equal(notice?.props['data-error-code'], 'fence-unavailable')
  assert.ok(textOf(status.tree).includes('T:organize.run.processedSessions'))
  assert.equal(byTestId(status.tree, 'session-groups-organize-failed'), undefined)
  const unknown = await renderOrganize(organizeSnapshot({ state: 'ready', applyUnknown: true, canEdit: false }))
  assert.ok(textOf(unknown.tree).includes('T:organize.apply.unknown'))
  assert.equal(byTestId(unknown.tree, 'session-groups-organize-edit'), undefined)
})

test('OrganizeDialog wires observation, profile busy and unknown Apply actions independently', async () => {
  const get = (tree, id) => byTestId(tree, 'session-groups-organize-' + id)
  for (const status of [
    { connection: 'reconnecting' },
    { connection: 'unavailable', statusError: { code: 'io', key: 'organize.run.statusUnavailable' } },
  ]) {
    const retry = await renderOrganize(organizeSnapshot({ state: 'running', ...status }))
    assert.equal(get(retry.tree, 'retry-release'), undefined)
    get(retry.tree, 'check-status').props.onClick()
    assert.deepEqual(retry.calls, ['retryObservation'])
  }
  const outdated = await renderOrganize(organizeSnapshot({ state: 'checking', connection: 'unavailable',
    statusError: { code: 'organize-client-refresh-required', key: 'organize.run.refreshRequired' },
  }))
  assert.equal(textOf(get(outdated.tree, 'status-error')), 'T:organize.run.refreshRequired')
  assert.equal(get(outdated.tree, 'check-status'), undefined)

  const busy = await renderOrganize(organizeSnapshot({ state: 'checking', connection: 'unavailable',
    statusError: { code: 'organize-run-busy', key: 'organize.run.busy' },
  }))
  assert.equal(textOf(get(busy.tree, 'status-error')), 'T:organize.run.profileBusy')
  assert.equal(get(busy.tree, 'check-status'), undefined)
  get(busy.tree, 'close').props.onClick()
  assert.deepEqual(busy.calls, ['requestClose'])

  const unknown = await renderOrganize(organizeSnapshot({
    state: 'ready', applyUnknown: true, canEdit: false, canCheckDocument: true, canRetryApply: true,
  }))
  assert.equal(get(unknown.tree, 'apply'), undefined)
  assert.equal(get(unknown.tree, 'edit'), undefined)
  assert.equal(get(unknown.tree, 'retry-release'), undefined)
  get(unknown.tree, 'check-document').props.onClick()
  get(unknown.tree, 'apply-retry').props.onClick()
  assert.deepEqual(unknown.calls, ['checkDocument', 'retryApply'])

  const indeterminate = await renderOrganize(organizeSnapshot({
    state: 'ready', run: { state: 'apply-unknown' }, applyUnknown: true, canEdit: false,
    canCheckDocument: true, canRetryApply: false, stopAction: 'release',
  }))
  assert.ok(textOf(indeterminate.tree).includes('T:organize.apply.checkUnknown'))
  assert.equal(get(indeterminate.tree, 'apply-retry'), undefined)
  assert.equal(get(indeterminate.tree, 'request-close').props['aria-label'], 'T:organize.run.release')

  const busyUnknown = await renderOrganize(organizeSnapshot({
    state: 'ready', run: { state: 'apply-unknown' }, applyUnknown: true, canEdit: false,
    connection: 'unavailable', statusError: { code: 'organize-run-busy', key: 'organize.run.busy' },
  }))
  assert.equal(textOf(get(busyUnknown.tree, 'status-error')), 'T:organize.run.profileBusy')
  for (const id of ['done', 'preview', 'apply', 'apply-retry', 'undo']) {
    assert.equal(get(busyUnknown.tree, id), undefined)
  }
  assert.equal(textOf(get(busyUnknown.tree, 'close')), 'T:organize.dialog.close')
})

test('OrganizeDialog shows Apply as current in model output when the host outcome is unknown', async (t) => {
  const { mount, update } = await organizeClockFixture(t)
  const get = (tree, id) => byTestId(tree, 'session-groups-organize-' + id)
  const ready = { state: 'ready', run: { state: 'ready', stage: 'preview' } }
  const opening = mount(ready)
  get(opening, 'tab-output').props.onClick()
  const preview = update(ready)
  assert.equal(get(preview, 'panel-output').props.hidden, false)
  assert.equal(get(preview, 'stage-preview').props['data-state'], 'active')
  const unknown = update({
    ...ready, run: { ...ready.run, state: 'apply-unknown' }, applyUnknown: true, canEdit: false, canDeferPreview: false,
  })
  const output = get(unknown, 'panel-output')
  assert.equal(output.props.hidden, false)
  assert.equal(get(output, 'stages'), undefined)
  for (const step of ['scan', 'model', 'preview']) {
    assert.equal(get(unknown, 'stage-' + step).props['data-state'], 'done', step)
  }
  assert.equal(get(unknown, 'stage-apply').props['data-state'], 'active')
  assert.equal(get(unknown, 'stages').props['data-stage'], 'apply')
  assert.equal(get(unknown, 'stages').props['data-failed'], 'false')
  assert.ok(textOf(unknown).includes('T:organize.apply.unknown'))
  assert.equal(get(unknown, 'preview-editor').props.disabled, true)
  for (const id of ['apply', 'edit', 'later', 'done', 'undo']) assert.equal(get(unknown, id), undefined)
})

for (const runState of ['applying', 'apply-unknown']) {
  for (const resultUnavailable of [false, true]) {
    test(`OrganizeDialog keeps authoritative ${runState} on Apply ${resultUnavailable ? 'after a Result read error' : 'before Result'}`, async () => {
      const get = (tree, id) => byTestId(tree, 'session-groups-organize-' + id)
      const state = runState === 'applying' ? 'applying' : resultUnavailable ? 'failed' : 'running'
      const error = resultUnavailable ? { code: 'http-403', stage: 'preview', key: 'organize.run.statusUnavailable' } : null
      const { tree } = await renderOrganize(organizeSnapshot({
        state, preview: null, applyUnknown: false, connection: 'connected', error,
        run: { state: runState, stage: 'preview', applyOutcome: runState === 'applying' ? 'applying' : 'unknown' },
      }))
      assert.equal(get(tree, 'stage-preview').props['data-state'], 'done')
      assert.equal(get(tree, 'stage-apply').props['data-state'], 'active')
      assert.equal(get(tree, 'stages').props['data-stage'], 'apply')
      assert.equal(get(tree, 'stages').props['data-failed'], 'false')
      assert.ok(textOf(tree).includes(runState === 'applying' ? 'T:organize.applying' : 'T:organize.apply.unknown'))
      const statusError = get(tree, 'status-error')
      assert.equal(statusError?.props['data-error-code'], error?.code)
      if (resultUnavailable) assert.equal(textOf(statusError), 'T:organize.run.statusUnavailable')
      for (const id of ['failed', 'error-detail', 'preview-editor', 'apply', 'apply-retry', 'edit', 'later', 'done', 'undo']) {
        assert.equal(get(tree, id), undefined, id)
      }
    })
  }
}

test('OrganizeDialog prevents stale ready permissions from reopening an authoritative Apply', async () => {
  const get = (tree, id) => byTestId(tree, 'session-groups-organize-' + id)
  for (const runState of ['applying', 'apply-unknown']) {
    const { tree } = await renderOrganize(organizeSnapshot({
      state: 'ready', applyUnknown: false, canEdit: true, canApply: true, canDeferPreview: true,
      canRetryApply: true, draftStatus: { kind: 'error' }, run: { state: runState, stage: 'preview' },
    }))
    const editor = get(tree, 'preview-editor')
    if (runState === 'apply-unknown') assert.equal(editor?.props.disabled, true)
    else assert.equal(editor, undefined)
    assert.equal(get(tree, 'stage-apply').props['data-state'], 'active')
    for (const id of ['apply', 'apply-retry', 'edit', 'later', 'draft-retry', 'done', 'undo']) {
      assert.equal(get(tree, id), undefined, id)
    }
  }
})

test('OrganizeDialog keeps Apply active when Status resolves a local uncertainty about admission', async () => {
  const get = (tree, id) => byTestId(tree, 'session-groups-organize-' + id)
  const { tree } = await renderOrganize(organizeSnapshot({
    state: 'applying', run: { state: 'applying', stage: 'preview', applyOutcome: 'applying' },
    error: { code: 'organize-apply-failed', stage: 'apply', key: 'organize.apply.unknown' },
  }))
  assert.equal(get(tree, 'stage-preview').props['data-state'], 'done')
  assert.equal(get(tree, 'stage-apply').props['data-state'], 'active')
  assert.ok(textOf(tree).includes('T:organize.applying'))
  assert.equal(get(tree, 'failed'), undefined)
  assert.equal(get(tree, 'done'), undefined)
})

test('OrganizeDialog keeps a confirmed Apply rejection at the failed Apply step', async () => {
  const get = (tree, id) => byTestId(tree, 'session-groups-organize-' + id)
  const { tree } = await renderOrganize(organizeSnapshot({
    state: 'failed', run: { state: 'applying', stage: 'preview', applyOutcome: 'rejected', settling: true },
    error: { code: 'organize-apply-failed', stage: 'apply', key: 'organize.failed.body' },
  }))
  assert.equal(get(tree, 'stage-preview').props['data-state'], 'done')
  assert.equal(get(tree, 'stage-apply').props['data-state'], 'failed')
  assert.equal(textOf(get(tree, 'failed')), 'T:organize.failed.body')
  assert.equal(get(tree, 'status-error'), undefined)
})

test('OrganizeDialog offers Retry discard only for explicit release retry eligibility', async () => {
  const get = (tree, id) => byTestId(tree, 'session-groups-organize-' + id)
  const token = Object.freeze({})
  const pending = organizeSnapshot({
    state: 'ready', run: { state: 'apply-unknown' }, applyUnknown: true,
    stopPending: 'release', stopError: Object.freeze({ code: 'network', key: 'organize.run.releaseFailed' }),
    canEdit: false, canDismiss: false, canCheckDocument: true,
  })
  for (const eligibility of [
    {},
    { canRetryRelease: false, retryReleaseToken: token },
    { canRetryRelease: 'true', retryReleaseToken: token },
    { canRetryRelease: true },
    { canRetryRelease: true, retryReleaseToken: null },
    { canRetryRelease: true, retryReleaseToken: '' },
  ]) {
    const { tree, calls } = await renderOrganize({ ...pending, ...eligibility })
    assert.equal(get(tree, 'retry-release'), undefined)
    assert.equal(textOf(get(tree, 'error')), 'T:organize.run.releaseFailed')
    assert.deepEqual(calls, [])
  }

  const inFlight = await renderOrganize({ ...pending, stopError: null })
  assert.ok(textOf(inFlight.tree).includes('T:organize.run.stopPending'))
  const alerts = flatten(inFlight.tree).filter((node) => node.props?.role === 'alert').map(textOf)
  assert.deepEqual(alerts, ['T:organize.apply.unknown'])
  assert.equal(get(inFlight.tree, 'retry-release'), undefined)

  const { tree, calls } = await renderOrganize({ ...pending, canRetryRelease: true, retryReleaseToken: token })
  const retry = get(tree, 'retry-release')
  assert.equal(retry?.type, 'button')
  assert.equal(retry.props.disabled, false)
  assert.equal(textOf(retry), 'T:organize.run.retryRelease')
  const content = flatten(tree).find((node) => node.props?.class === 'dsg-dialog-content dsg-organize-content')
  const notices = childrenOf(content).filter(Boolean)
  const retryIndex = notices.indexOf(retry)
  assert.ok(retryIndex >= 2)
  assert.equal(notices[retryIndex - 2].props.role, 'alert')
  assert.equal(textOf(notices[retryIndex - 2]), 'T:organize.run.releaseFailed')
  assert.ok(!textOf(tree).includes('T:organize.run.stopFailed'))
  assert.equal(notices[retryIndex - 1].props.role, 'status')
  assert.equal(textOf(notices[retryIndex - 1]), 'T:organize.run.stopPending')
  assert.equal(get(tree, 'preview-editor').props.disabled, true)
  for (const id of ['apply', 'apply-retry', 'edit', 'later', 'request-close', 'cancel-confirm']) {
    assert.equal(get(tree, id), undefined, id)
  }
  assert.deepEqual(calls, [])
  retry.props.onClick()
  assert.deepEqual(calls, [['retryRelease', token]])
  get(tree, 'check-document').props.onClick()
  get(tree, 'close').props.onClick()
  assert.deepEqual(calls, [['retryRelease', token], 'checkDocument', 'requestClose'])
})

test('OrganizeDialog Retry discard callbacks keep the token from their render', async () => {
  const { OrganizeDialog } = await import('../../src/client/organize-dialog.js')
  const tokenA = Object.freeze({})
  const tokenB = Object.freeze({})
  const snapshotA = organizeSnapshot({
    state: 'ready', run: { state: 'ready', planId: 'plan-a' }, stopPending: 'release',
    stopError: { code: 'network', key: 'organize.run.releaseFailed' },
    canEdit: false, canDismiss: false, canRetryRelease: true, retryReleaseToken: tokenA,
  })
  const snapshotB = { ...snapshotA, run: { ...snapshotA.run, planId: 'plan-b' }, retryReleaseToken: tokenB }
  const calls = []
  const controller = fakeOrganize(snapshotA, calls)
  let snapshot = snapshotA
  let snapshotReads = 0
  controller.getSnapshot = () => {
    snapshotReads += 1
    return snapshot
  }
  const renderRetry = () => byTestId(expand(OrganizeDialog({ controller, t: organizeT })), 'session-groups-organize-retry-release')

  const retryA = renderRetry().props.onClick
  snapshot = snapshotB
  const retryB = renderRetry().props.onClick
  const readsAfterRender = snapshotReads

  retryA()
  assert.deepEqual(calls, [['retryRelease', tokenA]])
  assert.equal(calls[0][1], tokenA, 'the retired callback passes A by reference')
  assert.equal(snapshotReads, readsAfterRender, 'the retired callback does not read the current snapshot')
  retryB()
  assert.equal(calls.length, 2)
  assert.equal(calls[1][0], 'retryRelease')
  assert.equal(calls[1][1], tokenB)
})

test('OrganizeDialog uses the stopping-run message while cancellation is pending', async () => {
  for (const state of ['running', 'cancelling']) {
    const { tree, calls } = await renderOrganize(organizeSnapshot({
      state: 'running', run: { state }, stopPending: 'cancel', canDismiss: false,
      stopError: { code: 'network', key: 'organize.run.stopFailed' },
    }))
    const statuses = flatten(tree).filter((node) => node.props?.role === 'status').map(textOf)
    assert.equal(statuses.filter((text) => text === 'T:organize.run.cancelling').length, 1)
    assert.ok(!statuses.includes('T:organize.run.stopPending'))
    assert.equal(textOf(byTestId(tree, 'session-groups-organize-error')), 'T:organize.run.stopFailed')
    assert.equal(byTestId(tree, 'session-groups-organize-retry-release'), undefined)
    assert.equal(byTestId(tree, 'session-groups-organize-request-close'), undefined)
    assert.deepEqual(calls, [])
  }
})

test('OrganizeDialog keeps the discard error and dismissal action after an explicit rejection', async () => {
  const { tree, calls } = await renderOrganize(organizeSnapshot({
    state: 'ready', run: { state: 'ready' }, stopAction: 'release',
    stopError: { code: 'organize-run-changed', key: 'organize.run.releaseFailed' },
  }))
  assert.equal(textOf(byTestId(tree, 'session-groups-organize-error')), 'T:organize.run.releaseFailed')
  assert.ok(!textOf(tree).includes('T:organize.run.stopPending'))
  assert.equal(byTestId(tree, 'session-groups-organize-retry-release'), undefined)
  const dismiss = byTestId(tree, 'session-groups-organize-request-close')
  assert.equal(dismiss.props['aria-label'], 'T:organize.run.release')
  dismiss.props.onClick()
  assert.deepEqual(calls, ['requestDismiss'])
})

test('OrganizeDialog distinguishes saved, saving, unsaved and conflicted drafts', async () => {
  const get = (tree, id) => byTestId(tree, 'session-groups-organize-' + id)
  for (const kind of ['saved', 'saving', 'error', 'unsaved']) {
    const unsaved = kind === 'unsaved'
    const retryToken = Symbol()
    const render = await renderOrganize(organizeSnapshot({
      state: 'ready', run: { state: unsaved ? 'preview-unsaved' : 'ready' }, draftStatus: { kind, retryToken },
      canEdit: !unsaved, canDismiss: true, stopAction: unsaved ? 'release' : null,
    }))
    assert.equal(get(render.tree, 'draft-status').props['data-kind'], kind)
    assert.ok(textOf(get(render.tree, 'draft-status')).includes('T:organize.draft.' + kind))
    if (kind === 'error' || unsaved) {
      assert.equal(get(render.tree, 'retry-release'), undefined)
      assert.equal(get(render.tree, 'draft-retry').props.disabled, false)
      get(render.tree, 'draft-retry').props.onClick()
      assert.deepEqual(render.calls, [['retryDraft', retryToken]])
    } else {
      assert.equal(get(render.tree, 'draft-retry'), undefined)
    }
    if (unsaved) {
      assert.equal(get(render.tree, 'preview-editor').props.disabled, true)
      assert.equal(get(render.tree, 'later'), undefined)
      assert.equal(get(render.tree, 'request-close').props['aria-label'], 'T:organize.run.release')
    }
  }
  const unowned = await renderOrganize(organizeSnapshot({
    state: 'ready', canEdit: false, canClaimEditor: true, draftStatus: { kind: 'error', retryToken: Symbol() },
  }))
  assert.equal(get(unowned.tree, 'draft-retry').props.disabled, true)
  get(unowned.tree, 'edit').props.onClick()
  assert.deepEqual(unowned.calls, ['claimEditor'])

  const pendingUndo = { available: false, reason: 'pending' }
  const failedDuringUndo = await renderOrganize(organizeSnapshot({
    state: 'ready', canEdit: false, draftStatus: { kind: 'error', retryToken: Symbol() }, undo: pendingUndo,
  }))
  assert.equal(get(failedDuringUndo.tree, 'draft-retry').props.disabled, true)
  const withoutGrant = await renderOrganize(organizeSnapshot({
    state: 'ready', canEdit: true, draftStatus: { kind: 'error', retryToken: null },
  }))
  assert.equal(get(withoutGrant.tree, 'draft-retry').props.disabled, true)

  const checkToken = Symbol()
  const conflict = organizeSnapshot({
    state: 'ready', canEdit: false, canClaimEditor: true,
    draftStatus: { kind: 'conflict', authorityReady: false, retryToken: checkToken },
    undo: pendingUndo,
  })
  const waiting = await renderOrganize(conflict)
  assert.equal(get(waiting.tree, 'draft-use-saved'), undefined)
  const checkStatus = get(waiting.tree, 'draft-retry')
  assert.equal(textOf(checkStatus), 'T:organize.run.checkStatus')
  assert.equal(checkStatus.props.disabled, false)
  checkStatus.props.onClick()
  assert.deepEqual(waiting.calls, [['retryDraft', checkToken]])
  const authority = Object.freeze({ hostEpoch: 'seen-epoch', draftRevision: 9 })
  conflict.draftStatus = { kind: 'conflict', authorityReady: true, authority }
  const choices = await renderOrganize(conflict)
  assert.ok(textOf(get(choices.tree, 'draft-status')).includes('T:organize.draft.savedVersion:{"revision":9}'))
  assert.equal(get(choices.tree, 'preview-editor').props.disabled, true)
  assert.equal(get(choices.tree, 'apply'), undefined)
  assert.equal(get(choices.tree, 'later'), undefined)
  assert.equal(get(choices.tree, 'draft-keep-local').props.disabled, false)
  assert.equal(get(choices.tree, 'draft-use-saved').props.disabled, false)
  const editor = Promise.withResolvers()
  choices.controller.claimEditor = () => {
    choices.calls.push('claimEditor')
    return editor.promise
  }
  const keepLocal = get(choices.tree, 'draft-keep-local').props.onClick()
  conflict.draftStatus = { kind: 'conflict', authorityReady: true, authority: { hostEpoch: 'newer', draftRevision: 1 } }
  get(choices.tree, 'draft-use-saved').props.onClick()
  editor.resolve(true)
  await keepLocal
  assert.deepEqual(choices.calls, ['claimEditor', ['authority', authority], ['local', authority]])
  assert.equal(choices.calls[1][1], authority, 'use saved forwards the exact rendered authority')
  assert.equal(choices.calls[2][1], authority, 'keep local retains the rendered authority across editor acquisition')
  const locked = await renderOrganize({ ...conflict, canClaimEditor: false })
  assert.equal(get(locked.tree, 'draft-keep-local').props.disabled, true)
  assert.equal(get(locked.tree, 'draft-use-saved').props.disabled, false)

  const restored = await renderOrganize(organizeSnapshot({
    state: 'ready',
    preview: { groups: [{ ref: 'n1', name: 'Saved edit', items: [] }], existing: [], pending: [], warnings: [] },
  }))
  const rename = get(restored.tree, 'rename')
  const input = { value: 'Local edit' }
  rename.props.ref(input)
  assert.equal(input.value, 'Saved edit', 'restoring the saved version also updates a previously edited input')
})

test('OrganizeDialog disables initial Retry Save while a previous Undo is pending', async () => {
  const retryToken = Symbol()
  const snapshot = organizeSnapshot({
    state: 'ready', run: { state: 'preview-unsaved' }, draftStatus: { kind: 'unsaved', retryToken }, canEdit: false,
  })
  for (const [phase, undo, disabled] of [
    ['before Undo', { available: true, reason: null }, false],
    ['during Undo', { available: false, reason: 'pending' }, true],
    ['after Undo', { available: false, reason: 'empty' }, false],
  ]) {
    const { tree, calls } = await renderOrganize({ ...snapshot, undo })
    const retry = byTestId(tree, 'session-groups-organize-draft-retry')
    assert.equal(textOf(retry), 'T:organize.draft.retry', phase)
    assert.equal(retry.props.disabled, disabled, phase)
    if (!disabled) {
      retry.props.onClick()
      assert.deepEqual(calls, [['retryDraft', retryToken]], phase)
    }
  }
})

test('OrganizeDialog shows a stale baseline before the read-only preview and retains the regeneration route', async () => {
  const get = (tree, id) => byTestId(tree, 'session-groups-organize-' + id)
  const render = await renderOrganize(organizeSnapshot({
    state: 'ready', canEdit: false, canClaimEditor: false, canRegenerate: true, stopAction: 'release',
    preview: { groups: [], existing: [], pending: [], warnings: [{ key: 'organize.warning.revision' }] },
  }))
  const { tree } = render
  const nodes = flatten(tree)
  assert.equal(textOf(get(tree, 'error')), 'T:organize.warning.revision')
  assert.ok(nodes.indexOf(get(tree, 'error')) < nodes.indexOf(get(tree, 'preview-editor')))
  assert.equal(get(tree, 'preview-editor').props.disabled, true)
  assert.equal(get(tree, 'read-only'), undefined)
  assert.equal(get(tree, 'apply'), undefined)
  get(tree, 'regenerate').props.onClick()
  get(tree, 'request-close').props.onClick()
  assert.deepEqual(render.calls, ['regenerate', 'requestDismiss'])
})

test('OrganizeDialog does not turn partial usage with no total into zero or unreported', async () => {
  const { tree } = await renderOrganize(organizeSnapshot({ state: 'running', usage: {
    calls: 2, inputTokens: 50, outputTokens: null, totalTokens: null, completeness: 'partial',
  } }))
  const usage = byTestId(tree, 'session-groups-organize-usage')
  assert.equal(usage.props['data-completeness'], 'partial')
  assert.ok(textOf(usage).includes('T:organize.run.usagePartialUnknown'))
})

test('OrganizeDialog has distinct detach, stop and read-only preview controls', async () => {
  const running = await renderOrganize(organizeSnapshot({ state: 'running', stopAction: 'cancel' }))
  assert.equal(textOf(byTestId(running.tree, 'session-groups-organize-cancel')), 'T:organize.run.detach')
  assert.equal(byTestId(running.tree, 'session-groups-organize-request-close').props['aria-label'], 'T:organize.run.stop')
  const preview = await renderOrganize(organizeSnapshot({ state: 'ready', canEdit: false, stopAction: 'release' }))
  assert.equal(byTestId(preview.tree, 'session-groups-organize-preview-editor').props.disabled, true)
  assert.ok(byTestId(preview.tree, 'session-groups-organize-edit'))
  assert.equal(textOf(byTestId(preview.tree, 'session-groups-organize-read-only')), 'T:organize.preview.readOnly')
  assert.equal(byTestId(preview.tree, 'session-groups-organize-apply'), undefined)
  assert.ok(byTestId(preview.tree, 'session-groups-organize-later'))
  const locked = await renderOrganize(organizeSnapshot({ state: 'ready', canEdit: false, canClaimEditor: false }))
  assert.equal(byTestId(locked.tree, 'session-groups-organize-edit').props.disabled, true)
  assert.equal(textOf(byTestId(locked.tree, 'session-groups-organize-read-only')), 'T:organize.preview.readOnlyLocked')
})

test('OrganizeDialog uses the controller permission for the Later button disabled state', async () => {
  const fields = { state: 'ready', run: { state: 'ready', stage: 'preview' }, canEdit: false }
  const blocked = await renderOrganize(organizeSnapshot({ ...fields, canDeferPreview: false }))
  const available = await renderOrganize(organizeSnapshot({ ...fields, canDeferPreview: true }))
  const later = (tree) => byTestId(tree, 'session-groups-organize-later')
  assert.equal(later(blocked.tree).props.disabled, true)
  assert.equal(later(available.tree).props.disabled, false)
  later(available.tree).props.onClick()
  assert.deepEqual(available.calls, ['deferPreview'])
})

test('OrganizeDialog gates unknown Apply close and reads the current mounted rename values', async () => {
  const get = (tree, id) => byTestId(tree, 'session-groups-organize-' + id)
  const snapshot = organizeSnapshot({
    state: 'ready', run: { state: 'apply-unknown' }, stopAction: 'release',
    preview: { groups: [{ ref: 'n1', name: 'Saved edit', items: [] }], existing: [], pending: [], warnings: [] },
  })
  const blocked = await renderOrganize({ ...snapshot, canCloseAndKeepRun: false })
  assert.equal(get(blocked.tree, 'cancel'), undefined)
  assert.equal(get(blocked.tree, 'request-close').props['aria-label'], 'T:organize.run.release')
  get(blocked.tree, 'request-close').props.onClick()
  assert.deepEqual(blocked.calls, ['requestDismiss'])

  const available = await renderOrganize({ ...snapshot, canCloseAndKeepRun: true })
  const close = get(available.tree, 'cancel')
  assert.equal(textOf(close), 'T:organize.run.detach')
  assert.equal(close.props.disabled, false)
  const initialName = get(available.tree, 'rename').props.defaultValue
  const input = { value: initialName, defaultValue: initialName }
  get(available.tree, 'panel-preview').props.ref.current = {
    querySelectorAll: () => [{ value: 'Another saved name', defaultValue: 'Another saved name' }, input],
  }
  close.props.onClick()
  input.value = `${initialName} `
  close.props.onClick()
  input.defaultValue = input.value
  close.props.onClick()
  assert.deepEqual(available.calls, [
    ['requestCloseAndKeepRun', false], ['requestCloseAndKeepRun', true], ['requestCloseAndKeepRun', false],
  ])

  const localUnknown = await renderOrganize({
    ...snapshot, run: { state: 'ready' }, applyUnknown: true, canCloseAndKeepRun: true,
  })
  get(localUnknown.tree, 'cancel').props.onClick()
  assert.deepEqual(localUnknown.calls, [['requestCloseAndKeepRun', false]])

  const withoutResult = await renderOrganize(organizeSnapshot({
    state: 'running', run: { state: 'apply-unknown' }, preview: null, canCloseAndKeepRun: false,
  }))
  assert.equal(get(withoutResult.tree, 'cancel'), undefined)
})

test('OrganizeDialog hides the preview during detach confirmation and forwards the exact rendered token', async () => {
  const get = (tree, id) => byTestId(tree, 'session-groups-organize-' + id)
  const firstToken = Object.freeze({})
  const nextToken = Object.freeze({})
  const snapshot = organizeSnapshot({
    state: 'ready', run: { state: 'apply-unknown' }, cancelPrompt: 'detach', cancelPromptToken: firstToken,
    preview: { groups: [{ ref: 'n1', name: 'Saved edit', items: [] }], existing: [], pending: [], warnings: [] },
  })
  const { tree, calls } = await renderOrganize(snapshot)
  assert.ok(textOf(tree).includes('T:organize.preview.closeUnsavedWarning'))
  assert.equal(get(tree, 'panel-preview').props.hidden, true)
  assert.ok(get(get(tree, 'panel-preview'), 'rename'))
  assert.equal(get(tree, 'tabs'), undefined)
  assert.equal(get(tree, 'panel-output'), undefined)
  assert.equal(textOf(get(tree, 'cancel-dismiss')), 'T:dialog.cancel')
  assert.equal(textOf(get(tree, 'cancel-confirm')), 'T:organize.run.detach')
  get(tree, 'cancel-dismiss').props.onClick()
  const next = await renderOrganize({ ...snapshot, cancelPromptToken: nextToken }, calls)
  get(tree, 'cancel-confirm').props.onClick()
  get(next.tree, 'cancel-confirm').props.onClick()
  assert.deepEqual(calls.map(([method]) => method), ['dismissCancel', 'confirmCancel', 'confirmCancel'])
  assert.equal(calls[0][1], firstToken)
  assert.equal(calls[1][1], firstToken)
  assert.equal(calls[2][1], nextToken)
})

test('OrganizeDialog keeps the first-use disclosure and Continue separate from setup', async () => {
  const { tree, calls } = await renderOrganize(organizeSnapshot({ firstUse: true }))
  const first = byTestId(tree, 'session-groups-organize-first')
  assert.ok(textOf(first).includes('T:organize.first.scopeQuick'))
  assert.ok(textOf(first).includes('T:organize.first.scopeDeep'))
  assert.equal(byTestId(tree, 'session-groups-organize-mode'), undefined)
  assert.equal(byTestId(tree, 'session-groups-organize-start'), undefined)
  byTestId(tree, 'session-groups-organize-first-ack').props.onClick()
  assert.deepEqual(calls, ['ack'])
})

test('OrganizeDialog renders the idle mode cards, logic input and estimate summary', async () => {
  const { tree, calls } = await renderOrganize(organizeSnapshot())
  assert.equal(byTestId(tree, 'session-groups-organize').props['data-state'], 'idle')
  const modes = flatten(tree).filter((node) => node.props?.['data-testid'] === 'session-groups-organize-mode')
  assert.equal(modes.length, 2)
  assert.equal(modes[0].props['data-mode'], 'quick')
  assert.equal(modes[0].props['data-selected'], 'true')
  assert.equal(modes[1].props['data-selected'], 'false')
  modes[1].props.onClick()
  assert.deepEqual(calls, ['mode:deep'])
  const preset = byTestId(tree, 'session-groups-organize-logic-preset')
  assert.ok(byTestId(tree, 'session-groups-organize-logic-chevron'))
  const options = flatten(tree).filter((node) => node.type === 'option')
  assert.equal(options[0].props.value, '')
  assert.equal(options[0].props.children, 'T:organize.logic.preset.auto')
  preset.props.onChange({ target: { value: 'topic' } })
  const text = byTestId(tree, 'session-groups-organize-logic-text')
  text.props.onChange({ target: { value: 'my topic' } })
  assert.deepEqual(calls, ['mode:deep', 'logic:{"preset":"topic","text":""}', 'logic:{"preset":"","text":"my topic"}'])
  assert.ok(byTestId(tree, 'session-groups-organize-estimate'))
  assert.ok(byTestId(tree, 'session-groups-organize-start'))
  assert.equal(textOf(byTestId(tree, 'session-groups-organize-start')), 'T:organize.estimate.action')
  byTestId(tree, 'session-groups-organize-start').props.onClick()
  assert.equal(calls.at(-1), 'start')
})

test('OrganizeDialog shows candidate selection ahead of settings and keeps the batch chevron inside its control', async () => {
  const items = [{ id: 'a', title: 'One', cwd: '/test' }]
  const { tree } = await renderOrganize(organizeSnapshot({
    candidatePicker: {
      state: 'ready', items, query: '', visibleItems: items, matchCount: 1, selectedCount: 0, selectedIds: [], batchSize: 8,
    },
    canStart: false,
  }))
  const nodes = flatten(tree)
  const candidates = byTestId(tree, 'session-groups-organize-candidates')
  assert.ok(nodes.indexOf(candidates) < nodes.findIndex((node) => node.props?.['data-testid'] === 'session-groups-organize-mode'))
  const batch = byTestId(tree, 'session-groups-organize-batch-size')
  assert.equal(batch.props.value, '8')
  const wrap = nodes.find((node) => node.props?.class === 'dsg-organize-select-wrap' && flatten(node).includes(batch))
  assert.ok(flatten(wrap).some((node) => node.props?.class === 'dsg-organize-select-chevron'))
  assert.equal(byTestId(tree, 'session-groups-organize-start').props.disabled, true)
})

test('OrganizeDialog filters duplicate titles by workspace and keeps the global selection count', async () => {
  const items = [
    { id: 'a', title: 'Other', cwd: '/previous' },
    { id: 'b', title: 'Same title', cwd: '/target' },
    { id: 'c', title: 'Same title', cwd: '/second' },
  ]
  const picker = {
    state: 'ready', items, batchSize: 8, query: 'Same title', visibleItems: items.slice(1),
    matchCount: 2, selectedCount: 2, selectedIds: ['a', 'b'],
  }
  const match = await renderOrganize(organizeSnapshot({ candidatePicker: picker }))
  const get = (tree, id) => byTestId(tree, 'session-groups-organize-candidates-' + id)
  const search = get(match.tree, 'search')
  assert.equal(search.props.type, 'search')
  assert.equal(search.props.value, picker.query)
  assert.equal(search.props['aria-label'], 'T:organize.candidates.search')
  search.props.onChange({ target: { value: '/target' } })
  assert.equal(get(match.tree, 'all').props.disabled, false)
  assert.equal(textOf(get(match.tree, 'clear')), 'T:organize.candidates.deselectMatched')
  assert.equal(get(match.tree, 'clear').props.disabled, false)
  assert.equal(textOf(get(match.tree, 'refresh')), 'T:organize.candidates.refresh')
  get(match.tree, 'all').props.onClick()
  get(match.tree, 'clear').props.onClick()
  assert.deepEqual(match.calls, [['query', '/target'], ['selectCandidates', true], ['selectCandidates', false]])
  const candidates = flatten(match.tree).filter((node) => node.props?.['data-testid'] === 'session-groups-organize-candidate')
  assert.deepEqual(candidates.map(({ props }) => [props.value, props.checked]), [['b', true], ['c', false]])
  assert.ok(textOf(get(match.tree, 'matches')).includes('{"count":2}'))
  assert.ok(textOf(get(match.tree, 'count')).includes('{"selected":2,"total":3}'))
  assert.ok(textOf(match.tree).includes('Same title/target'))
  assert.ok(textOf(match.tree).includes('Same title/second'))

  const none = await renderOrganize(organizeSnapshot({
    candidatePicker: { ...picker, query: 'none', visibleItems: [], matchCount: 0 },
  }))
  assert.equal(get(none.tree, 'all').props.disabled, true)
  assert.equal(get(none.tree, 'clear').props.disabled, true)
  assert.ok(textOf(get(none.tree, 'matches')).includes('{"count":0}'))
  assert.ok(textOf(get(none.tree, 'count')).includes('{"selected":2,"total":3}'))
  assert.equal(byTestId(none.tree, 'session-groups-organize-candidate'), undefined)
  assert.ok(byTestId(none.tree, 'session-groups-organize-candidates-empty-search'))
  byTestId(none.tree, 'session-groups-organize-candidates-clear-search').props.onClick()
  assert.deepEqual(none.calls, [['query', '']])
})

test('OrganizeDialog disables admission when its authority or editor lock is unavailable', async () => {
  const get = (tree, id) => byTestId(tree, 'session-groups-organize-' + id)
  const locked = await renderOrganize(organizeSnapshot({ state: 'confirming', canConfirm: false, editorBlocked: true }))
  assert.equal(get(locked.tree, 'confirm').props.disabled, true)
  assert.equal(get(locked.tree, 'adjust').props.disabled, false)
  assert.equal(textOf(get(locked.tree, 'editor-blocked')), 'T:organize.lock.heldByOther')
  get(locked.tree, 'adjust').props.onClick()
  assert.deepEqual(locked.calls, ['adjust'])

  const retry = await renderOrganize(organizeSnapshot({ state: 'retry-admission', canConfirm: false }))
  assert.equal(get(retry.tree, 'confirm').props.disabled, true)
  const allowed = await renderOrganize(organizeSnapshot({ state: 'retry-admission', canConfirm: true }))
  assert.equal(get(allowed.tree, 'confirm').props.disabled, false)
  assert.equal(get(allowed.tree, 'retry-release'), undefined)
})

test('OrganizeDialog uses confirmation counts directly, including zero processable sessions', async () => {
  const { tree } = await renderOrganize(organizeSnapshot({
    state: 'confirming', confirm: { deep: false, overLimit: false, selectedCount: 12, candidateCount: 0 },
    counts: { candidates: 7 },
  }))
  assert.equal(textOf(byTestId(tree, 'session-groups-organize-confirm-count')), 'T:organize.confirm.counts:{"selected":12,"total":0}')
  assert.ok(textOf(tree).includes('T:organize.mode.quick'))
  assert.equal(byTestId(tree, 'session-groups-organize-start'), undefined)
})

test('OrganizeDialog confirmation uses the provider default label only for a model with reasoning', async () => {
  const modelPicker = { state: 'ready', groups: [{ id: 'vendor', name: 'Vendor', models: [
    { id: 'planner', name: 'Session Planner', reasoning: { efforts: [{ id: 'high', name: 'High' }] } },
    { id: 'basic', name: 'Basic Model' },
  ] }] }
  const model = { provider: 'vendor', model: 'planner' }
  const prepared = await renderOrganize(organizeSnapshot({ modelPicker, modelSelection: model }))
  const effort = byTestId(prepared.tree, 'session-groups-organize-effort-picker')
  assert.equal(effort.props.value, '')
  assert.equal(textOf(flatten(effort).find((node) => node.type === 'option' && node.props.value === '')), 'T:organize.model.providerDefault')

  const confirmed = await renderOrganize(organizeSnapshot({ state: 'confirming', modelPicker, model }))
  assert.ok(textOf(confirmed.tree).includes('T:organize.run.modelEffort:{"model":"Session Planner","effort":"T:organize.model.providerDefault"}'))

  const basic = await renderOrganize(organizeSnapshot({
    state: 'confirming', modelPicker, model: { provider: 'vendor', model: 'basic' },
  }))
  assert.ok(textOf(basic.tree).includes('T:organize.run.model:{"model":"Basic Model"}'))
  assert.ok(!textOf(basic.tree).includes('T:organize.run.modelEffort'))
})

test('OrganizeDialog confirmation uses display names for the run model and its explicit effort', async () => {
  const modelPicker = { state: 'ready', groups: [
    { id: 'other', name: 'Other', models: [{ id: 'planner', name: 'Other Planner' }] },
    { id: 'vendor', name: 'Vendor', models: [{ id: 'planner', name: 'Session Planner', reasoning: {
      defaultEffort: 'low', efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'Extra Focus' }],
    } }] },
  ] }
  const model = { provider: 'vendor', model: 'planner', reasoningEffort: 'high' }
  const prepared = await renderOrganize(organizeSnapshot({ modelPicker, modelSelection: model }))
  const effort = byTestId(prepared.tree, 'session-groups-organize-effort-picker')
  assert.equal(effort.props.value, 'high')
  assert.equal(textOf(flatten(effort).find((node) => node.type === 'option' && node.props.value === 'high')), 'Extra Focus')

  const confirmed = await renderOrganize(organizeSnapshot({
    state: 'confirming', modelPicker, model, modelSelection: { provider: 'other', model: 'planner' },
  }))
  assert.ok(textOf(confirmed.tree).includes('T:organize.run.modelEffort:{"model":"Session Planner","effort":"Extra Focus"}'))
})

test('OrganizeDialog renders only the selected model’s reasoning options and switches providers', async () => {
  const groups = [
    { id: 'first', name: 'First', models: [{ id: 'basic', name: 'Basic' }] },
    { id: 'other', name: 'Other', models: [{ id: 'planner', name: 'Planner', reasoning: {
      defaultEffort: 'min', efforts: [{ id: 'min', name: 'Minimal' }, { id: 'max', name: 'Maximum' }],
    } }] },
  ]
  const picker = { state: 'ready', groups }
  const { tree, calls } = await renderOrganize(organizeSnapshot({
    modelPicker: picker, modelSelection: { provider: 'other', model: 'planner', reasoningEffort: 'min' },
  }))
  const model = byTestId(tree, 'session-groups-organize-model-picker')
  assert.ok(model)
  assert.equal(flatten(model).filter((node) => node.type === 'optgroup').length, 2)
  model.props.onChange({ target: { value: '["first","basic"]' } })
  const effort = byTestId(tree, 'session-groups-organize-effort-picker')
  assert.deepEqual(flatten(effort).filter((node) => node.type === 'option').map((node) => node.props.value), ['min', 'max'])
  effort.props.onChange({ target: { value: 'max' } })
  assert.deepEqual(calls, ['model:first:basic', 'effort:max'])
  const basic = await renderOrganize(organizeSnapshot({ modelPicker: picker, modelSelection: { provider: 'first', model: 'basic' } }))
  assert.equal(byTestId(basic.tree, 'session-groups-organize-effort-picker'), undefined)
  const noSelection = await renderOrganize(organizeSnapshot({ modelPicker: picker, modelSelection: null, canStart: false }))
  assert.equal(byTestId(noSelection.tree, 'session-groups-organize-start').props.disabled, true)
})

test('OrganizeDialog keeps a single top stage bar, collapsible run details drawer and on-demand group edit tools', async (t) => {
  const ready = {
    state: 'ready',
    canApply: true,
    preview: {
      groups: [{ ref: 'n1', name: 'New One', parentId: null, items: [{ sessionId: 's1', title: 'One' }], selectedCount: 1, singleSession: true }],
      existing: [],
      pending: [{ sessionId: 's2', title: 'Two' }],
      warnings: [],
      empty: false,
      logicUsed: 'T:organize.logic.hint',
      limitHint: false,
    },
  }
  const { mount, update } = await organizeClockFixture(t)
  const tree = mount(ready)
  const stages = flatten(tree).filter((node) => node.props?.['data-testid'] === 'session-groups-organize-stages')
  assert.equal(stages.length, 1)
  assert.equal(stages[0].props['data-stage'], 'preview')
  assert.equal(byTestId(tree, 'session-groups-organize-stage-scan').props['data-state'], 'done')
  assert.equal(byTestId(tree, 'session-groups-organize-stage-preview').props['data-state'], 'active')
  assert.equal(byTestId(tree, 'session-groups-organize-tab-preview'), undefined)
  assert.equal(byTestId(tree, 'session-groups-organize-panel-preview').props.hidden, false)
  assert.equal(byTestId(tree, 'session-groups-organize-tab-output').props['aria-expanded'], 'false')
  assert.equal(byTestId(tree, 'session-groups-organize-panel-output').props.hidden, true)
  assert.equal(byTestId(tree, 'session-groups-organize-group-tools').props.hidden, true)
  const output = byTestId(tree, 'session-groups-organize-output')
  assert.ok(flatten(output).some((node) => node.props?.children === 'New One'))
  assert.ok(flatten(output).some((node) => node.props?.children === '1'))

  // Expanding run details keeps preview panel visible and shows details drawer.
  byTestId(tree, 'session-groups-organize-tab-output').props.onClick()
  const withDetails = update(ready)
  assert.equal(byTestId(withDetails, 'session-groups-organize-tab-output').props['aria-expanded'], 'true')
  assert.equal(byTestId(withDetails, 'session-groups-organize-panel-output').props.hidden, false)
  assert.equal(byTestId(withDetails, 'session-groups-organize-panel-preview').props.hidden, false)

  // Clicking group edit expands the mounted group tools without unmounting.
  byTestId(withDetails, 'session-groups-organize-group-edit').props.onClick()
  const editing = update(ready)
  assert.equal(byTestId(editing, 'session-groups-organize-group-edit').props['aria-expanded'], 'true')
  assert.equal(byTestId(editing, 'session-groups-organize-group-tools').props.hidden, false)
})

test('OrganizeDialog shows the deep/over-limit confirmation and dispatches confirm/cancel', async () => {
  const snapshot = organizeSnapshot({
    state: 'confirming',
    mode: 'deep',
    overLimit: true,
    confirm: { deep: true, overLimit: true },
    estimate: { calls: 3, inputTokens: 80_000, outputTokens: 30_000, totalTokens: 110_000, timeMs: 30_000 },
  })
  const { tree, calls } = await renderOrganize(snapshot)
  const strings = flatten(tree)
    .map((node) => node.props?.children)
    .filter((child) => typeof child === 'string')
  assert.ok(strings.includes('T:organize.estimate.overLimitTitle'), 'an over-limit run keeps the large-run heading')
  assert.ok(strings.includes('T:organize.mode.deepConfirmBody'))
  assert.ok(strings.includes('T:organize.estimate.overLimitBody'))
  assert.ok(strings.some((value) => value.startsWith('T:organize.run.estimate')))
  byTestId(tree, 'session-groups-organize-confirm').props.onClick()
  byTestId(tree, 'session-groups-organize-adjust').props.onClick()
  assert.deepEqual(calls, ['confirm', 'adjust'])

  // A deep run below the token gate gets the deep-mode title, never "Large run".
  const deepOnly = await renderOrganize(
    organizeSnapshot({ state: 'confirming', mode: 'deep', overLimit: false, confirm: { deep: true, overLimit: false } }),
  )
  const deepStrings = flatten(deepOnly.tree)
    .map((node) => node.props?.children)
    .filter((child) => typeof child === 'string')
  assert.ok(deepStrings.includes('T:organize.mode.deep'))
  assert.equal(deepStrings.includes('T:organize.estimate.overLimitTitle'), false)
})

test('OrganizePreview renders groups, pending rows and current/running badges', async () => {
  const snapshot = organizeSnapshot({
    state: 'ready',
    canApply: true,
    selectedCount: 2,
    preview: {
      groups: [
        {
          ref: 'n1',
          name: 'New One',
          parentId: null,
          singleSession: true,
          selectedCount: 1,
          items: [organizeItem('s-high', { current: true, running: true })],
        },
      ],
      existing: [
        {
          id: 'g-1',
          name: 'Existing',
          selectedCount: 1,
          items: [organizeItem('s-med', { target: { kind: 'existing', id: 'g-1' }, confidence: 'medium' })],
        },
      ],
      pending: [
        organizeItem('s-low', { selected: false, pending: true, confidence: 'low', running: true, target: { kind: 'new', ref: 'n2' } }),
        organizeItem('s-none', { selected: false, pending: true, confidence: 'low', target: null, selectable: false }),
      ],
      warnings: [{ key: 'organize.warning.titleChanged', sessionId: 's-med', params: null }],
      empty: false,
      logicUsed: 'T:organize.logic.hint',
      limitHint: false,
    },
  })
  const { tree, calls } = await renderOrganize(snapshot)
  assert.ok(byTestId(tree, 'session-groups-organize-preview'))
  assert.equal(byTestId(byTestId(tree, 'session-groups-organize-panel-preview'), 'session-groups-organize-estimate'), undefined)
  assert.ok(byTestId(byTestId(tree, 'session-groups-organize-panel-output'), 'session-groups-organize-estimate'))
  const group = byTestId(tree, 'session-groups-organize-group')
  assert.equal(group.props['data-ref'], 'n1')
  assert.equal(group.props['data-single-session'], 'true')
  assert.ok(byTestId(tree, 'session-groups-organize-pending'))
  assert.ok(byTestId(tree, 'session-groups-organize-warnings'))
  const items = flatten(tree).filter((node) => node.props?.['data-testid'] === 'session-groups-organize-item')
  const high = items.find((item) => item.props['data-session-id'] === 's-high')
  assert.equal(high.props['data-current'], 'true')
  assert.equal(high.props['data-running'], 'true')
  assert.equal(high.props['data-selected'], 'true')
  assert.equal(high.props['data-single-session'], 'true')
  const low = items.find((item) => item.props['data-session-id'] === 's-low')
  assert.equal(low.props['data-pending'], 'true')
  assert.equal(low.props['data-running'], 'true')
  assert.equal(low.props['data-selected'], 'false')
  assert.equal(high.props['data-pending'], 'false')
  const apply = byTestId(tree, 'session-groups-organize-apply')
  assert.equal(apply.props.disabled, false)
  apply.props.onClick()
  assert.deepEqual(calls, ['apply'])
})

test('OrganizePreview wires selection, on-demand targets, rename, parent, safe merge, skip and allow', async () => {
  const { OrganizePreview } = await import(new URL('../../src/client/organize-preview.js', import.meta.url))
  const changed = organizeItem('s-high', {
    selected: false,
    changed: true,
    selectable: false,
    warnings: ['titleChanged'],
    target: { kind: 'new', ref: 'n1' },
  })
  const snapshot = organizeSnapshot({
    state: 'ready',
    preview: {
      groups: [
        { ref: 'n1', name: 'New One', parentId: null, singleSession: false, selectedCount: 1, items: [changed] },
        { ref: 'n2', name: 'New Two', parentId: null, singleSession: false, selectedCount: 0, items: [organizeItem('s-other', { selected: false, target: { kind: 'new', ref: 'n2' } })] },
      ],
      existing: [],
      pending: [organizeItem('s-low', { selected: false, pending: true, confidence: 'low', target: null, selectable: false })],
      unchanged: [organizeItem('s-keep', { selected: false, pending: false, selectable: false, sourceGroupId: 'g-1', target: { kind: 'existing', id: 'g-1' } })],
      warnings: [],
      empty: false,
      logicUsed: 'T:organize.logic.hint',
      limitHint: true,
    },
  })
  const { tree, calls } = await renderOrganize(snapshot)
  // Filter pills show bucket counts.
  assert.equal(byTestId(tree, 'session-groups-organize-filter-all').props['data-count'], '4')
  assert.equal(byTestId(tree, 'session-groups-organize-filter-changes').props['data-count'], '0')
  assert.equal(byTestId(tree, 'session-groups-organize-filter-needs-review').props['data-count'], '2')
  // Unchecked group n2 renders dimmed with data-unchecked="true".
  const allGroups = flatten(tree).filter((node) => node.props?.['data-testid'] === 'session-groups-organize-group')
  const group = allGroups.find((g) => g.props['data-ref'] === 'n1')
  const uncheckedGroup = allGroups.find((g) => g.props['data-ref'] === 'n2')
  assert.equal(group.props['data-unchecked'], 'false')
  assert.equal(uncheckedGroup.props['data-unchecked'], 'true')
  flatten(group)
    .filter((node) => node.type === 'input' && node.props?.type === 'checkbox')
    .at(0)
    .props.onChange()
  const item = flatten(group).find((node) => node.props?.['data-testid'] === 'session-groups-organize-item')
  const itemCheckbox = flatten(item).find((node) => node.type === 'input' && node.props?.type === 'checkbox')
  assert.equal(itemCheckbox.props.disabled, true, 'a changed row stays locked until allowChanged')
  itemCheckbox.props.onChange()
  // At rest, target renders a lightweight button with 0 <option> elements.
  const targetBtn = byTestId(item, 'session-groups-organize-target')
  assert.equal(targetBtn.type, 'button')
  assert.equal(flatten(item).filter((node) => node.type === 'option').length, 0)
  // Safe merge: mergeOptions exclude self (new:n1); onChange does NOT immediately call mergeGroup; confirm button starts disabled.
  const mergeSelect = byTestId(group, 'session-groups-organize-merge')
  const mergeOptValues = flatten(mergeSelect).filter((n) => n.type === 'option').map((n) => n.props.value)
  assert.equal(mergeOptValues.includes('new:n1'), false, 'mergeOptions must exclude self')
  assert.equal(mergeOptValues.includes('new:n2'), true)
  assert.equal(mergeOptValues.includes('existing:g-1'), true)
  mergeSelect.props.onChange({ target: { value: 'existing:g-1' } })
  const mergeConfirmDisabled = byTestId(group, 'session-groups-organize-merge-confirm')
  assert.equal(mergeConfirmDisabled.props.disabled, true)
  byTestId(group, 'session-groups-organize-rename').props.onBlur({ target: { value: 'Renamed' } })
  byTestId(group, 'session-groups-organize-rename').props.onKeyDown({ key: 'Enter', target: { value: 'Renamed 2' } })
  byTestId(group, 'session-groups-organize-parent').props.onChange({ target: { value: 'g-1' } })
  byTestId(group, 'session-groups-organize-parent').props.onChange({ target: { value: '' } })
  byTestId(item, 'session-groups-organize-skip').props.onClick()
  byTestId(item, 'session-groups-organize-allow').props.onClick()
  assert.ok(byTestId(tree, 'session-groups-organize-limit'))
  assert.deepEqual(calls, [
    'group:new:n1',
    'toggle:s-high',
    'rename:n1:Renamed',
    'rename:n1:Renamed 2',
    'parent:n1:g-1',
    'parent:n1:null',
    'skip:s-high',
    'allow:s-high',
  ])

  // Active target picker & confirmed merge via controlled OrganizePreview props.
  const previewCalls = []
  const previewHandlers = {
    setTarget: (id, target) => previewCalls.push(`target:${id}:${JSON.stringify(target)}`),
    mergeGroup: (ref, target) => previewCalls.push(`merge:${ref}:${JSON.stringify(target)}`),
  }
  const store = { doc: { groups: [{ id: 'g-1', name: 'Existing', parentId: null, sessionIds: [] }] } }
  const activeTree = expand(OrganizePreview({
    store,
    t: organizeT,
    snapshot,
    handlers: previewHandlers,
    activeTargetSessionId: 's-high',
    onActiveTargetChange: (id) => previewCalls.push(`activate:${id}`),
    pendingMergeTargets: { n1: 'existing:g-1' },
    onPendingMergeTarget: (ref, val) => previewCalls.push(`pendingMerge:${ref}:${val}`),
    unchangedOpen: true,
  }))
  const targetSelect = byTestId(activeTree, 'session-groups-organize-target-select')
  assert.equal(targetSelect.type, 'select')
  targetSelect.props.onChange({ target: { value: 'existing:g-1' } })
  targetSelect.props.onChange({ target: { value: '' } })
  const activeGroup = flatten(activeTree).find((n) => n.props?.['data-testid'] === 'session-groups-organize-group' && n.props['data-ref'] === 'n1')
  const mergeConfirm = byTestId(activeGroup, 'session-groups-organize-merge-confirm')
  assert.equal(mergeConfirm.props.disabled, false)
  mergeConfirm.props.onClick()
  assert.deepEqual(previewCalls, [
    'target:s-high:{"kind":"existing","id":"g-1"}',
    'activate:null',
    'target:s-high:null',
    'activate:null',
    'pendingMerge:n1:',
    'merge:n1:{"kind":"existing","id":"g-1"}',
  ])

  // Unchanged rows render cleanly without disabled checkbox or Skip button.
  const unchangedSection = byTestId(activeTree, 'session-groups-organize-unchanged')
  const unchangedRow = byTestId(unchangedSection, 'session-groups-organize-item')
  assert.equal(unchangedRow.props['data-unchanged'], 'true')
  assert.equal(flatten(unchangedRow).some((n) => n.type === 'input' && n.props?.type === 'checkbox'), false)
  assert.equal(byTestId(unchangedRow, 'session-groups-organize-skip'), undefined)
  assert.ok(byTestId(unchangedRow, 'session-groups-organize-target'))

  // Empty filter shows explicit empty-filter notice.
  const emptyFiltered = expand(OrganizePreview({
    store,
    t: organizeT,
    snapshot,
    handlers: {},
    filter: 'changes',
  }))
  assert.ok(byTestId(emptyFiltered, 'session-groups-organize-filter-empty'))
  assert.equal(textOf(byTestId(emptyFiltered, 'session-groups-organize-filter-empty')), 'T:organize.preview.emptyFilter')
})

test('ProfileMenu shows active organize status dot when running, applying or preview is ready', async () => {
  const { ProfileMenu } = await import(new URL('../../src/client/profile-switcher.js', import.meta.url))
  const store = profileSnapshot()
  for (const [state, expectedPhase] of [['running', 'running'], ['applying', 'running'], ['ready', 'preview'], ['idle', null]]) {
    installClientRuntime({
      t: (key) => 'T:' + key,
      organize: fakeOrganize(organizeSnapshot({ state })),
    })
    const tree = expand(ProfileMenu({ store, handlers: {}, open: false, onOpenChange: () => {} }))
    const trigger = byTestId(tree, 'session-groups-profile-trigger')
    const dot = byTestId(tree, 'session-groups-organize-active-dot')
    if (expectedPhase) {
      assert.equal(trigger.props['data-organize-active'], 'true', state)
      assert.equal(trigger.props['data-organize-phase'], expectedPhase, state)
      assert.ok(dot, state)
      assert.equal(dot.props['data-phase'], expectedPhase, state)
    } else {
      assert.equal(trigger.props['data-organize-active'], undefined, state)
      assert.equal(dot, undefined, state)
    }
  }
})

test('OrganizeDialog identifies partial selection and restores a skipped session by its ID', async () => {
  const { tree, calls } = await renderOrganize(organizeSnapshot({
    state: 'ready', canEdit: true,
    preview: {
      groups: [{ ref: 'n1', name: 'Group', items: [organizeItem('selected'), organizeItem('unselected', { selected: false })] }],
      existing: [], pending: [], warnings: [],
      skipped: [organizeItem('skipped-id', { title: 'Skipped title', skipped: true, selected: false, wasSelected: true })],
    },
  }))
  const group = byTestId(tree, 'session-groups-organize-group')
  assert.equal(group.props['data-selected'], 'false')
  assert.equal(group.props['data-partial'], 'true')
  const selectGroup = flatten(group).find((node) => node.props?.['aria-checked'] === 'mixed')
  assert.ok(selectGroup)
  const checkbox = {}
  selectGroup.props.ref(checkbox)
  assert.equal(checkbox.indeterminate, true)
  const skipped = byTestId(tree, 'session-groups-organize-skipped')
  assert.ok(textOf(skipped).includes('Skipped title'))
  assert.equal(flatten(skipped).some((node) => node.props?.['data-session-id'] === 'skipped-id'), true)
  byTestId(skipped, 'session-groups-organize-restore').props.onClick()
  assert.deepEqual(calls, ['skip:skipped-id'])
})

test('OrganizeDialog localizes receipt skip reasons, isolates titles and adjusts when settled', async () => {
  const rows = [
    ['removed', 'organize.warning.removed'],
    ['groupedElsewhere', 'organize.warning.groupedElsewhere'],
    ['archived', 'organize.apply.skip.archived'],
    ['titleChanged', 'organize.warning.titleChanged'],
    ['contentChanged', 'organize.warning.contentChanged'],
    ['invalid-target', 'organize.apply.skip.invalidTarget'],
    ['archived-target', 'organize.apply.skip.archivedTarget'],
    ['__proto__', 'organize.apply.skip.other'],
  ]
  const title = '<b>Same title</b>'
  const done = organizeSnapshot({
    state: 'done', canAdjust: true, undo: { available: true }, run: { settling: false },
    skipped: rows.map(([reason], index) => ({ sessionId: 's' + index, reason, title: index === 0 ? title : ' ' })),
  })
  const rendered = await renderOrganize(done)
  const shown = flatten(rendered.tree).filter((node) => node.props?.class === 'dsg-organize-skipped-row')
  assert.equal(shown.length, rows.length)
  shown.forEach((node, index) => {
    const titleNode = childrenOf(node)[0]
    assert.equal(titleNode.type, 'bdi')
    assert.equal(textOf(titleNode), index === 0 ? title : 's' + index)
    assert.ok(textOf(node).includes('T:' + rows[index][1]))
  })
  const adjustId = 'session-groups-organize-adjust'
  byTestId(rendered.tree, adjustId).props.onClick()
  assert.deepEqual(rendered.calls, ['adjust'])
  assert.equal(byTestId(rendered.tree, 'session-groups-organize-undo').props.disabled, false)
  const settling = await renderOrganize({ ...done, run: { settling: true } })
  assert.equal(byTestId(settling.tree, adjustId), undefined)
  assert.ok(textOf(settling.tree).includes('T:organize.done.settling'))
})

test('OrganizeDialog retains the completed receipt and Undo controls during profile busy', async () => {
  const snapshot = organizeSnapshot({
    state: 'done', canAdjust: true, connection: 'unavailable',
    statusError: { code: 'organize-run-busy', key: 'organize.run.busy' },
    applied: [{ sessionId: 's1', groupId: 'g-1' }],
    skipped: [{ sessionId: 's2', title: 'Current profile title', reason: 'titleChanged' }],
    undo: { available: true },
  })
  const { tree, calls } = await renderOrganize(snapshot)
  const get = (id) => byTestId(tree, 'session-groups-organize-' + id)
  assert.ok(textOf(tree).includes('T:organize.done.title'))
  assert.equal(textOf(get('done')), 'T:organize.done.summary:{"n":1}')
  assert.ok(textOf(tree).includes('Current profile title'))
  assert.equal(textOf(get('status-error')), 'T:organize.run.profileBusy')
  assert.equal(get('adjust'), undefined)
  assert.equal(get('undo').props.disabled, false)
  assert.equal(textOf(get('close')), 'T:organize.done.finish')
  get('undo').props.onClick()
  get('close').props.onClick()
  assert.deepEqual(calls, ['undo', 'requestClose'])

  const pending = await renderOrganize({ ...snapshot, undo: { available: false, reason: 'pending' } })
  for (const action of ['undo', 'close']) {
    assert.equal(byTestId(pending.tree, 'session-groups-organize-' + action).props.disabled, true)
  }
  assert.ok(textOf(pending.tree).includes('T:organize.undo.pending'))
})

test('OrganizeDialog retains the first-release prompt even when the same run shows a new plan', async (t) => {
  const { createOrganizeRun } = await import('../../src/client/organize-run.js')
  const { createStore } = await import('../../src/client/state.js')
  const { ORGANIZE_PROTOCOL } = await import('../../src/client/api.js')
  const { DialogHost } = await import('../../src/client/dialog-host.js')
  const store = createStore({ storage: null })
  const doc = { version: 1, revision: 5, ungrouped: [], groups: [] }
  const target = { profileId: 'default', runId: 'reused-run', hostEpoch: 'same-host' }
  store.dispatch('load-success', { doc, revision: doc.revision, profileId: target.profileId })
  const ok = { ok: true, status: 200, protocol: ORGANIZE_PROTOCOL }
  let run = {
    ...target, planId: 'plan-a', seq: 1, state: 'ready', stage: 'preview', updatedAt: 1,
    draftRevision: 0, applyRevision: 0, usage: null, error: null, expiresAt: null,
    progress: { total: 0, processed: 0, succeeded: 0, skipped: 0, retrying: 0, counts: {} },
  }
  const stopPosts = []
  const controller = createOrganizeRun({
    store, autoProbe: false, timers: { setTimeout() {}, clearTimeout() {} },
    api: {
      organizeStatus: () => ({ ok: true, available: true, model: { provider: 'test', model: 'test' } }),
      organizeRunStatus: () => ({ ...ok, run }),
      organizeRunResult: () => ({
        ...ok, runId: run.runId, run, planId: run.planId, draftRevision: run.draftRevision,
        applyRevision: run.applyRevision, editable: true, edits: { groups: null, items: [] },
        snapshot: { profileId: target.profileId, docRevision: doc.revision, capturedAt: 1,
          mode: 'quick', logic: { preset: '', custom: false } },
        items: [], groups: [], usage: null, warnings: [],
        estimate: { calls: 1, inputTokens: 10, outputTokens: 5, totalTokens: 15, timeMs: 1000 },
      }),
      organizeStop(input) {
        stopPosts.push(input)
        run = { ...run, state: 'closed', seq: run.seq + 1 }
        return { ...ok, run }
      },
    },
  })
  t.after(() => controller.dispose())
  installClientRuntime({ t: organizeT, organize: controller })
  const render = () => expand(DialogHost({ store: store.getSnapshot() }))
  const get = (tree, id) => byTestId(tree, 'session-groups-organize-' + id)

  await controller.refreshStatus()
  assert.equal(controller.open(), true)
  await settle()
  assert.equal(controller.getSnapshot().plan.planId, 'plan-a')
  get(render(), 'request-close').props.onClick()
  const footerA = render()
  const confirmA = get(footerA, 'cancel-confirm').props.onClick
  const dismissA = get(footerA, 'cancel-dismiss').props.onClick

  run = { ...run, planId: 'plan-b' }
  controller.retryObservation()
  await settle()
  assert.equal(controller.getSnapshot().plan.planId, 'plan-b')
  get(render(), 'request-close').props.onClick()
  const publishedB = controller.getSnapshot()
  const confirmB = get(render(), 'cancel-confirm').props.onClick
  await controller.refreshStatus()
  assert.notEqual(controller.getSnapshot(), publishedB)
  assert.ok(get(render(), 'cancel-confirm'))

  const stale = await confirmA()
  assert.deepEqual(stopPosts, [], 'the retired footer must not POST a release for plan B')
  assert.equal(stale, false)
  assert.equal(await controller.confirmCancel(), false, 'a caller without the rendered identity has no authority')
  assert.equal(dismissA(), false)
  assert.equal(controller.getSnapshot().cancelPrompt, 'release')
  assert.equal(controller.getSnapshot().open, true)
  assert.equal(await confirmB(), true, 'the same prompt remains valid through a new publication and render')
  assert.deepEqual(stopPosts, [{
    ...target, action: 'release', planId: 'plan-b', draftRevision: 0, applyRevision: 0, expectedState: 'ready',
  }])
  assert.equal(controller.getSnapshot().open, false)
})

test('OrganizeDialog keeps a controller-verified named Apply receipt when discovery returns busy', async (t) => {
  const { createOrganizeRun } = await import('../../src/client/organize-run.js')
  const { createUndoStore } = await import('../../src/client/organize-undo.js')
  const { createStore } = await import('../../src/client/state.js')
  const { canonicalGroupDoc } = await import('../../src/core/organize-canonical.js')
  const { ORGANIZE_PROTOCOL } = await import('../../src/client/api.js')
  const { DialogHost } = await import('../../src/client/dialog-host.js')
  const store = createStore({ storage: null })
  const before = {
    version: 1, revision: 5, ungrouped: [],
    groups: [{ id: 'g-1', name: 'Existing', parentId: null, icon: 'hash', color: 'blue', sessionIds: [] }],
  }
  const after = { ...before, revision: 6, groups: [{ ...before.groups[0], sessionIds: ['s1'] }] }
  store.dispatch('load-success', { doc: before, revision: before.revision, profileId: 'default' })
  const target = { profileId: 'default', runId: 'current-run' }
  const saved = new Map([['dsh-session-grove.organize.run.v1', JSON.stringify(target)]])
  const storage = {
    getItem: (key) => saved.get(key) ?? null,
    setItem: (key, value) => saved.set(key, value),
    removeItem: (key) => saved.delete(key),
  }
  const events = []
  const discovery = Promise.withResolvers()
  const ok = { ok: true, status: 200, protocol: ORGANIZE_PROTOCOL }
  const status = {
    ...target, hostEpoch: 'host-a', seq: 1, state: 'ready', stage: 'preview', updatedAt: 1,
    draftRevision: 0, applyRevision: 0, usage: null, error: null, expiresAt: null,
    progress: { total: 2, processed: 2, succeeded: 2, skipped: 0, retrying: 0, counts: {} },
  }
  const preview = {
    ...ok, runId: target.runId, run: status, planId: 'plan-1', draftRevision: 0, applyRevision: 0,
    snapshot: { profileId: target.profileId, docRevision: 5, capturedAt: 1, mode: 'quick', logic: { preset: '', custom: false } },
    items: [{
      sessionId: 's1', title: 'Applied title', updatedAt: 1, current: false, running: false, confidence: 'high',
      selected: true, pending: false, target: { kind: 'existing', id: 'g-1' }, warnings: [],
    }],
    groups: [], edits: { groups: null, items: [] }, editable: true, usage: null, warnings: [],
    estimate: { calls: 1, inputTokens: 10, outputTokens: 5, totalTokens: 15, timeMs: 1000 },
  }
  let receipt
  let owns = false
  const controller = createOrganizeRun({
    store, storage, undo: createUndoStore(), autoProbe: false,
    lock: { ownsEditor: () => owns, acquire: () => (owns = true), release: () => { owns = false } },
    flush: async () => {},
    refreshDocument: async () => store.dispatch('doc', { doc: after, revision: after.revision }),
    commit: async (update) => {
      const doc = { ...update(store.getSnapshot().doc), revision: 7 }
      store.dispatch('doc', { doc, revision: doc.revision })
      return doc
    },
    api: {
      organizeStatus: async () => ({ ok: true, available: true, model: { provider: 'test', model: 'test' } }),
      organizeRunStatus(input) {
        events.push(['Status', input])
        if (!input.runId) return discovery.promise
        return { ...ok, run: receipt ? { ...status, seq: 2, state: 'closed', stage: 'apply',
          attemptId: receipt.attemptId, applyOutcome: 'success',
        } : status }
      },
      organizeRunResult(input) {
        events.push(['Result', input])
        return receipt ? { ...ok, runId: target.runId, receipt } : preview
      },
      organizeApply(input) {
        events.push(['Apply', { profileId: input.profileId, runId: input.runId }])
        receipt = {
          ...target, planId: input.planId, attemptId: input.attemptId, draftRevision: input.draftRevision,
          baseRevision: 5, afterRevision: 6, baselineDigest: createHash('sha256').update(canonicalGroupDoc(before)).digest('hex'),
          applied: [{ sessionId: 's1', groupId: 'g-1', title: 'Applied title' }],
          skipped: [{ sessionId: 's2', reason: 'titleChanged', title: '<b>Current profile skipped title</b>' }],
        }
        return { ok: false, code: 'network' }
      },
    },
  })
  t.after(() => controller.dispose())
  installClientRuntime({ t: organizeT, organize: controller })
  const render = () => expand(DialogHost({ store: store.getSnapshot() }))
  const get = (tree, id) => byTestId(tree, 'session-groups-organize-' + id)
  await controller.refreshStatus()
  assert.equal(controller.open(), true)
  await settle()
  assert.equal(await controller.claimEditor(), true)
  assert.equal(controller.getSnapshot().canApply, true)
  await controller.apply()
  await settle()

  assert.deepEqual(events, [
    ['Status', target], ['Result', target], ['Apply', target],
    ['Status', target], ['Result', target], ['Status', { profileId: target.profileId }],
  ])
  assert.equal(controller.getSnapshot().statusError, null)
  const completed = render()
  assert.equal(get(completed, 'undo').props.disabled, false)
  assert.ok(get(completed, 'adjust'))

  discovery.resolve({ ok: false, status: 409, code: 'organize-run-busy' })
  await settle()
  const snapshot = controller.getSnapshot()
  assert.equal(snapshot.state, 'done')
  assert.equal(snapshot.statusError.code, 'organize-run-busy')
  assert.equal(snapshot.run.profileId, target.profileId)
  assert.equal(snapshot.run.runId, target.runId)
  assert.equal(snapshot.canStart, false)
  assert.equal(controller.adjust(), false)
  assert.equal(await controller.start(), false)
  const busy = render()
  assert.ok(textOf(busy).includes('T:organize.done.title'))
  assert.equal(textOf(get(busy, 'done')), textOf(get(completed, 'done')))
  assert.equal(textOf(get(busy, 'done')), 'T:organize.done.summary:{"n":1}')
  const skipped = flatten(busy).find((node) => node.props?.class === 'dsg-organize-skipped-row')
  assert.equal(textOf(skipped), receipt.skipped[0].title +
    'T:organize.apply.skipped:{"reason":"T:organize.warning.titleChanged"}')
  assert.equal(childrenOf(skipped)[0].type, 'bdi')
  assert.equal(textOf(get(busy, 'status-error')), 'T:organize.run.profileBusy')
  for (const action of ['adjust', 'start', 'apply', 'check-status']) assert.equal(get(busy, action), undefined)
  assert.equal(get(busy, 'undo').props.disabled, false)
  assert.equal(await get(busy, 'undo').props.onClick(), true)
  assert.deepEqual(store.getSnapshot().doc, { ...before, revision: 7 })
  assert.ok(textOf(render()).includes('T:organize.undo.done'))
  get(render(), 'close').props.onClick()
  assert.equal(store.getSnapshot().dialog, null)
  assert.equal(controller.getSnapshot().open, false)
})

test('OrganizeDialog renders the done/failed pages and wires undo, retry and close', async () => {
  const done = organizeSnapshot({
    state: 'done',
    applied: [
      { sessionId: 's1', groupId: 'g-1' },
      { sessionId: 's2', groupId: 'g-1' },
    ],
    skipped: [{ sessionId: 's3', reason: 'titleChanged' }],
    usage: { calls: 1, inputTokens: 120, outputTokens: 20, totalTokens: 140, completeness: 'reported' },
    undo: { available: true, reason: null },
  })
  const doneRender = await renderOrganize(done)
  const doneBody = byTestId(doneRender.tree, 'session-groups-organize-done')
  assert.ok(textOf(doneBody).includes('T:organize.done.summary'))
  assert.equal(byTestId(doneRender.tree, 'session-groups-organize-estimate'), undefined)
  const usage = byTestId(doneRender.tree, 'session-groups-organize-usage')
  assert.ok(textOf(usage).includes('T:organize.run.usageReported'), 'actual usage is shown separately on the done page')
  const undo = byTestId(doneRender.tree, 'session-groups-organize-undo')
  assert.equal(undo.props.disabled, false)
  undo.props.onClick()
  assert.deepEqual(doneRender.calls, ['undo'])

  const stale = organizeSnapshot({
    state: 'failed',
    canRegenerate: true,
    error: { code: 'organize-stale', key: 'organize.apply.stale', params: null },
  })
  const staleRender = await renderOrganize(stale)
  assert.equal(
    textOf(byTestId(staleRender.tree, 'session-groups-organize-failed')),
    'T:organize.apply.stale',
  )
  byTestId(staleRender.tree, 'session-groups-organize-regenerate').props.onClick()
  byTestId(staleRender.tree, 'session-groups-organize-request-close').props.onClick()
  assert.deepEqual(staleRender.calls, ['regenerate', 'requestDismiss'])

  const failure = await renderOrganize(
    organizeSnapshot({
      state: 'failed',
      error: { code: 'io', key: 'organize.failed.body', params: null, stage: 'model', elapsedMs: 45000 },
    }),
  )
  const failureStage = byTestId(failure.tree, 'session-groups-organize-stage-model')
  assert.equal(failureStage.props['data-state'], 'failed')
  const failedDetail = byTestId(failure.tree, 'session-groups-organize-error-detail')
  assert.equal(failedDetail.props['data-error-code'], 'io')
  assert.equal(textOf(failedDetail), 'io')
  assert.equal(byTestId(failure.tree, 'session-groups-organize-retry-release'), undefined)

  const truncated = await renderOrganize(
    organizeSnapshot({
      state: 'failed',
      error: {
        code: 'organize-llm-failed',
        key: 'organize.failed.truncated',
        params: { reason: 'format', truncated: true },
        stage: 'model',
        elapsedMs: 33000,
      },
    }),
  )
  assert.ok(textOf(byTestId(truncated.tree, 'session-groups-organize-failed')).startsWith('T:organize.failed.truncated'))
  const truncatedDetail = byTestId(truncated.tree, 'session-groups-organize-error-detail')
  assert.equal(truncatedDetail.props['data-error-truncated'], 'true')
  assert.equal(textOf(truncatedDetail), 'organize-llm-failed / format / truncated')
  assert.equal(byTestId(failure.tree, 'session-groups-organize-error-elapsed').props['data-elapsed-seconds'], 45)
  byTestId(failure.tree, 'session-groups-organize-retry').props.onClick()
  assert.deepEqual(failure.calls, ['start'])
})

test('OrganizeDialog cancel confirmation is two-step and close stays blocked while applying', async () => {
  const cancelPromptToken = Symbol()
  const running = await renderOrganize(organizeSnapshot({ state: 'running', cancelPrompt: 'cancel', cancelPromptToken }))
  assert.equal(textOf(byTestId(running.tree, 'session-groups-organize-cancel-dismiss')), 'T:organize.cancel.keep')
  assert.equal(textOf(byTestId(running.tree, 'session-groups-organize-cancel-confirm')), 'T:organize.cancel.confirm')
  assert.ok(textOf(running.tree).includes('T:organize.cancel.title'))
  byTestId(running.tree, 'session-groups-organize-cancel-dismiss').props.onClick()
  byTestId(running.tree, 'session-groups-organize-cancel-confirm').props.onClick()
  assert.deepEqual(running.calls, [['dismissCancel', cancelPromptToken], ['confirmCancel', cancelPromptToken]])
  const applying = await renderOrganize(organizeSnapshot({ state: 'applying', run: { state: 'applying', stage: 'preview' } }))
  assert.equal(byTestId(applying.tree, 'session-groups-organize-request-close'), undefined)
  assert.ok(byTestId(applying.tree, 'session-groups-organize-applying'))
  assert.equal(byTestId(applying.tree, 'session-groups-organize-stages').props['data-stage'], 'apply')
  assert.equal(byTestId(applying.tree, 'session-groups-organize-stage-apply').props['data-state'], 'active')

  // Organize uses the shared titlebar and resize handles.
  // B1 regression: the shell closes any open dialog from its own
  // document-capture Escape listener (plugin-host.js), and same-node listeners
  // ignore stopPropagation. Organize Escape must therefore be captured one
  // level earlier on window and stop the immediate propagation, so the modal
  // survives and the controller can raise its cancel prompt.
  const { DialogHost } = await import(new URL('../../src/client/dialog-host.js', import.meta.url))
  const hostSnapshot = organizeSnapshot()
  const hostCalls = []
  const hostController = fakeOrganize(hostSnapshot, hostCalls)
  hostController.requestDismiss = () => {
    hostCalls.push('requestDismiss')
    hostSnapshot.cancelPrompt = true
    return true
  }
  const hostStore = {
    dialog: { kind: 'organize', titleKey: 'organize.title' },
    dispatchCalls: [],
    dispatch(action, payload) {
      this.dispatchCalls.push([action, payload])
      if (action === 'dialog') this.dialog = payload.dialog
    },
    getSnapshot() {
      return this
    },
  }
  const windowTarget = new EventTarget()
  const documentTarget = new EventTarget()
  const previousDocument = globalThis.document
  const previousAddEventListener = globalThis.addEventListener
  const previousRemoveEventListener = globalThis.removeEventListener
  globalThis.document = documentTarget
  // Node's EventTarget does not match a boolean capture flag on removal, so
  // normalize to the object form for registration and removal alike.
  const captureOf = (options) => (typeof options === 'boolean' ? { capture: options } : options)
  globalThis.addEventListener = (type, listener, options) =>
    windowTarget.addEventListener(type, listener, captureOf(options))
  globalThis.removeEventListener = (type, listener, options) =>
    windowTarget.removeEventListener(type, listener, captureOf(options))
  let shellCloses = 0
  const shellClose = (event) => {
    if (event.key !== 'Escape') return
    shellCloses += 1
    hostStore.dispatch('dialog', { dialog: null })
  }
  documentTarget.addEventListener('keydown', shellClose, true)
  const effectCleanups = []
  globalThis.__DSG_REACT_TEST_EFFECTS__ = effectCleanups
  class KeydownEvent extends Event {
    constructor(init) {
      super('keydown', init)
      this.key = init.key
    }
  }
  const dispatchEscape = () => {
    const event = new KeydownEvent({ key: 'Escape', cancelable: true })
    // Real capture order: window runs first, then document unless propagation
    // was stopped on the way down.
    windowTarget.dispatchEvent(event)
    if (!event.cancelBubble) documentTarget.dispatchEvent(event)
    return event
  }
  installClientRuntime({ t: organizeT, organize: hostController })
  let hostTree
  try {
    hostTree = expand(DialogHost({ store: hostStore, t: organizeT, sessionsById: {} }))
    assert.ok(byTestId(hostTree, 'session-groups-organize-backdrop'))
    assert.ok(byTestId(hostTree, 'session-groups-organize'))
    assert.equal(byTestId(hostTree, 'session-groups-organize').props['data-state'], 'idle')
    assert.ok(byTestId(hostTree, 'session-groups-dialog-titlebar'))
    assert.ok(byTestId(hostTree, 'session-groups-dialog-resizer'))

    let laterWindowListeners = 0
    windowTarget.addEventListener(
      'keydown',
      () => {
        laterWindowListeners += 1
      },
      true
    )
    const escapeEvent = dispatchEscape()
    assert.equal(escapeEvent.defaultPrevented, true)
    assert.equal(laterWindowListeners, 0, 'stopImmediatePropagation blocks later window-capture listeners')
    assert.equal(shellCloses, 0, 'the shell document listener must not see organize Escape')
    assert.deepEqual(hostStore.dispatchCalls, [], 'the shell must not dispatch a null dialog')
    assert.ok(hostStore.dialog, 'the organize dialog stays mounted')
    assert.deepEqual(hostCalls, ['requestDismiss'], 'Escape reaches the controller exactly once')
    assert.equal(hostSnapshot.cancelPrompt, true, 'the controller raised the cancel prompt')

    // Applying still refuses the close (requestDismiss returns false); the modal
    // survives because the shell listener never ran.
    hostSnapshot.state = 'applying'
    hostSnapshot.cancelPrompt = false
    hostController.requestDismiss = () => {
      hostCalls.push('requestDismiss:applying')
      return false
    }
    dispatchEscape()
    assert.equal(shellCloses, 0)
    assert.ok(hostStore.dialog)
    assert.deepEqual(hostStore.dispatchCalls, [])
    assert.deepEqual(hostCalls, ['requestDismiss', 'requestDismiss:applying'])
  } finally {
    for (const cleanup of effectCleanups.reverse()) {
      if (typeof cleanup === 'function') cleanup()
    }
    delete globalThis.__DSG_REACT_TEST_EFFECTS__
    if (previousDocument === undefined) delete globalThis.document
    else globalThis.document = previousDocument
    globalThis.addEventListener = previousAddEventListener
    globalThis.removeEventListener = previousRemoveEventListener
  }

  // The cancel confirmation is the only close path while the controller owns
  // the lock: dismiss keeps the run, confirm releases it.
  const hostPromptToken = Symbol()
  hostSnapshot.state = 'running'
  hostSnapshot.cancelPrompt = 'cancel'
  hostSnapshot.cancelPromptToken = hostPromptToken
  const cancelTree = expand(DialogHost({ store: hostStore, t: organizeT, sessionsById: {} }))
  assert.ok(byTestId(cancelTree, 'session-groups-organize-cancel-confirm'))
  byTestId(cancelTree, 'session-groups-organize-cancel-dismiss').props.onClick()
  byTestId(cancelTree, 'session-groups-organize-cancel-confirm').props.onClick()
  assert.deepEqual(hostCalls, [
    'requestDismiss', 'requestDismiss:applying', ['dismissCancel', hostPromptToken], ['confirmCancel', hostPromptToken],
  ])

  // The effect cleanup above removed both capture listeners: once the modal is
  // gone, a shell Escape reaches document again instead of being intercepted.
  const unmountedEscape = new KeydownEvent({ key: 'Escape', cancelable: true })
  windowTarget.dispatchEvent(unmountedEscape)
  if (!unmountedEscape.cancelBubble) documentTarget.dispatchEvent(unmountedEscape)
  assert.equal(shellCloses, 1, 'the organize window listener was removed with the dialog')
  assert.equal(hostStore.dialog, null)
})

test('OrganizeDialog shows an Apply settlement rejection alongside an independent Result error', async () => {
  const get = (tree, id) => byTestId(tree, 'session-groups-organize-' + id)
  const { tree } = await renderOrganize(organizeSnapshot({
    state: 'applying', run: { state: 'applying', stage: 'preview', applyOutcome: 'rejected', settling: true },
    applyRejected: true,
    error: { code: 'organize-apply-failed', stage: 'apply', key: 'organize.apply.stale' },
    applyResultError: { code: 'forbidden', key: 'organize.run.statusUnavailable' },
  }))
  assert.equal(get(tree, 'stage-preview').props['data-state'], 'done')
  assert.equal(get(tree, 'stage-apply').props['data-state'], 'failed')
  assert.equal(textOf(get(tree, 'failed')), 'T:organize.apply.stale')
  assert.equal(textOf(get(tree, 'status-error')), 'T:organize.run.statusUnavailable')
  assert.equal(get(tree, 'status-error').props['data-error-code'], 'forbidden')
  assert.ok(get(tree, 'check-status'))
  for (const id of ['applying', 'close', 'request-close', 'apply', 'edit', 'later', 'draft-retry', 'apply-retry', 'undo']) {
    assert.equal(get(tree, id), undefined, id)
  }

  const { tree: active } = await renderOrganize(organizeSnapshot({
    state: 'applying', run: { state: 'applying', stage: 'preview', applyOutcome: 'applying' },
    applyResultError: { code: 'organize-client-refresh-required', key: 'organize.run.refreshRequired' },
  }))
  assert.equal(get(active, 'stage-apply').props['data-state'], 'active')
  assert.equal(get(active, 'stage-preview').props['data-state'], 'done')
  assert.ok(textOf(active).includes('T:organize.applying'))
  assert.equal(textOf(get(active, 'status-error')), 'T:organize.run.refreshRequired')
  assert.equal(get(active, 'check-status'), undefined)
  assert.equal(get(active, 'failed'), undefined)
})

test('SkillRepairCard, DocsCard and FlatFallback subscribe to store localeRevision and re-render on locale-changed', async () => {
  const { createStore } = await import(new URL('../../src/client/state.js', import.meta.url))
  const { createTranslator, directionForLocale, en, ar, ru, ja } = await import(new URL('../../src/client/locale.js', import.meta.url))
  const { DocsCard } = await import(new URL('../../src/client/docs-card.js', import.meta.url))
  const { SkillRepairCard } = await import(new URL('../../src/client/skill-repair.js', import.meta.url))
  const { FlatFallback } = await import(new URL('../../src/client/components-header.js', import.meta.url))

  let currentLocale = 'en-US'
  const store = createStore({ storage: null })
  const t = createTranslator(() => ({ active: currentLocale }))
  installClientRuntime({
    store,
    t,
    get direction() {
      return directionForLocale(currentLocale)
    },
    actions: { openSession: () => {} },
    retryLoad: () => {},
    setMode: () => {},
  })

  const observeSyncStores = (renderFn) => {
    const syncStores = []
    globalThis.__DSG_REACT_TEST_SYNC_STORES__ = syncStores
    try {
      const tree = expand(renderFn())
      return { tree, syncStores }
    } finally {
      delete globalThis.__DSG_REACT_TEST_SYNC_STORES__
    }
  }

  const cleanupSyncStores = (records) => {
    for (const record of records) record.unsubscribe()
  }

  // 1. DocsCard: subscribes to store, sees localeRevision bump on locale-changed, flips copy and dir.
  const docsMount = observeSyncStores(() => DocsCard())
  try {
    assert.equal(docsMount.syncStores.length, 1)
    assert.equal(docsMount.syncStores[0].getSnapshot(), 0)
    assert.equal(docsMount.tree.props.dir, 'ltr')
    assert.ok(textOf(docsMount.tree).includes(en['docs.title']))

    currentLocale = 'ar-EG'
    store.dispatch('locale-changed')
    assert.equal(docsMount.syncStores[0].notifications, 1, 'DocsCard listener must fire on locale-changed')
    assert.equal(docsMount.syncStores[0].getSnapshot(), 1, 'DocsCard snapshot must reflect new localeRevision')

    const docsArabic = expand(DocsCard())
    assert.equal(docsArabic.props.dir, 'rtl')
    assert.ok(textOf(docsArabic).includes(ar['docs.title']))
    assert.equal(textOf(byTestId(docsArabic, 'session-groups-settings-docs-link')), ar['docs.open'])
  } finally {
    cleanupSyncStores(docsMount.syncStores)
  }

  // 2. SkillRepairCard: mounts under dsh-primitives-stub, subscribes to store, updates copy and dir.
  currentLocale = 'en-US'
  const mockForm = {
    getSnapshot: () => ({ value: { diagnostics: true, controlApi: false } }),
    subscribe: () => () => {},
  }
  const settingsMount = observeSyncStores(() => SkillRepairCard({ form: mockForm }))
  try {
    // SkillRepairCard + nested DocsCard both subscribe via useSyncExternalStore.
    assert.ok(settingsMount.syncStores.length >= 2)
    const revBefore = settingsMount.syncStores[0].getSnapshot()
    assert.equal(settingsMount.tree.props.dir, 'ltr')
    assert.ok(textOf(settingsMount.tree).includes(en['config.title']))
    assert.equal(textOf(byTestId(settingsMount.tree, 'session-groups-skill-repair-button')), en['skill.repairButton'])

    currentLocale = 'ru-RU'
    store.dispatch('locale-changed')
    assert.ok(settingsMount.syncStores.every((entry) => entry.notifications === 1), 'SkillRepairCard and DocsCard listeners must fire on locale-changed')
    assert.equal(settingsMount.syncStores[0].getSnapshot(), revBefore + 1)

    const settingsRu = expand(SkillRepairCard({ form: mockForm }))
    assert.equal(settingsRu.props.dir, 'ltr')
    assert.ok(textOf(settingsRu).includes(ru['config.title']))
    assert.equal(textOf(byTestId(settingsRu, 'session-groups-skill-repair-button')), ru['skill.repairButton'])

    currentLocale = 'ar'
    store.dispatch('locale-changed')
    const settingsAr = expand(SkillRepairCard({ form: mockForm }))
    assert.equal(settingsAr.props.dir, 'rtl')
    assert.ok(textOf(settingsAr).includes(ar['config.title']))
  } finally {
    cleanupSyncStores(settingsMount.syncStores)
  }

  // 3. FlatFallback: subscribes to store, updates copy and dir, and has safe `t` fallback.
  currentLocale = 'en-US'
  const fallbackProps = {
    store: {},
    reason: 'error',
    props: {
      useSessions: () => ({ ids: [], byId: {} }),
      useWorkspaces: () => ({ items: [] }),
    },
  }
  const fallbackMount = observeSyncStores(() => FlatFallback(fallbackProps))
  try {
    assert.equal(fallbackMount.syncStores.length, 1)
    const revBefore = fallbackMount.syncStores[0].getSnapshot()
    assert.equal(fallbackMount.tree.props.dir, 'ltr')
    assert.equal(textOf(byTestId(fallbackMount.tree, 'session-groups-error')), en['error.title'])

    currentLocale = 'ja-JP'
    store.dispatch('locale-changed')
    assert.equal(fallbackMount.syncStores[0].notifications, 1, 'FlatFallback listener must fire on locale-changed')
    assert.equal(fallbackMount.syncStores[0].getSnapshot(), revBefore + 1)

    const fallbackJa = expand(FlatFallback(fallbackProps))
    assert.equal(fallbackJa.props.dir, 'ltr')
    assert.equal(textOf(byTestId(fallbackJa, 'session-groups-error')), ja['error.title'])

    currentLocale = 'ar-SA'
    store.dispatch('locale-changed')
    const fallbackAr = expand(FlatFallback(fallbackProps))
    assert.equal(fallbackAr.props.dir, 'rtl')
    assert.equal(textOf(byTestId(fallbackAr, 'session-groups-error')), ar['error.title'])
  } finally {
    cleanupSyncStores(fallbackMount.syncStores)
  }

  // Safe `t` fallback when clientRuntime has no translator installed.
  installClientRuntime(null)
  const fallbackBare = expand(FlatFallback(fallbackProps))
  assert.equal(fallbackBare.props.dir, 'ltr')
  assert.equal(textOf(byTestId(fallbackBare, 'session-groups-error')), 'error.title')
})

const allByTestId = (tree, id) => flatten(tree).filter((node) => node.props?.['data-testid'] === id)
const createStatefulHarness = async (relativePath, tag) => {
  const targetUrl = new URL(`${relativePath}?${tag}`, import.meta.url).href
  const stubUrl = new URL('../support/react-runtime.mjs', import.meta.url).href
  const peerSource = [
    'export * from ' + JSON.stringify(stubUrl),
    'export let useState',
    'export let useRef',
    'export const setHooks = (stateHook, refHook) => { useState = stateHook; useRef = refHook }',
  ].join('\n')
  const peerUrl = 'data:text/javascript,' + encodeURIComponent(peerSource)
  const hook = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === 'react' && context.parentURL === targetUrl) {
        return { url: peerUrl, shortCircuit: true }
      }
      return nextResolve(specifier, context)
    },
  })
  let mod
  let setHooks
  try {
    ;({ setHooks } = await import(peerUrl))
    mod = await import(targetUrl)
  } finally {
    hook.deregister()
  }
  let instances = new Map()
  let effectCleanups = []
  const cleanup = () => {
    for (const fn of effectCleanups) {
      if (typeof fn === 'function') fn()
    }
    effectCleanups = []
  }
  const render = (rootElement, { runEffects = false } = {}) => {
    if (runEffects) cleanup()
    const nextInstances = new Map()
    const prevEffects = globalThis.__DSG_REACT_TEST_EFFECTS__
    if (runEffects) globalThis.__DSG_REACT_TEST_EFFECTS__ = effectCleanups
    const reconcile = (node, path) => {
      if (Array.isArray(node)) {
        return node.map((child, index) => {
          const childKey = child && typeof child === 'object' && child.props?.key !== undefined
            ? `k:${String(child.props.key)}`
            : `i:${index}`
          return reconcile(child, `${path}/${childKey}`)
        })
      }
      if (!node || typeof node !== 'object') return node
      if (typeof node.type === 'function') {
        const key = node.props?.key ?? null
        const prev = instances.get(path)
        const state = prev && prev.type === node.type && prev.key === key ? prev.state : []
        const refs = prev && prev.type === node.type && prev.key === key ? prev.refs : []
        nextInstances.set(path, { type: node.type, key, state, refs })
        let slot = 0
        let refSlot = 0
        setHooks(
          (initial) => {
            const idx = slot++
            if (!(idx in state)) state[idx] = typeof initial === 'function' ? initial() : initial
            return [state[idx], (updater) => {
              state[idx] = typeof updater === 'function' ? updater(state[idx]) : updater
            }]
          },
          (initial) => {
            const idx = refSlot++
            if (!(idx in refs)) refs[idx] = { current: initial }
            return refs[idx]
          }
        )
        let output
        try {
          output = node.type(node.props)
        } finally {
          setHooks(undefined, undefined)
        }
        return reconcile(output, `${path}>fn`)
      }
      if (!node.type) return node
      const nextChildren = 'children' in (node.props ?? {})
        ? reconcile(node.props.children, `${path}>ch`)
        : undefined
      return { ...node, props: { ...node.props, ...(nextChildren !== undefined ? { children: nextChildren } : {}) } }
    }
    try {
      const rendered = reconcile(rootElement, 'root')
      instances = nextInstances
      return rendered
    } finally {
      if (runEffects) {
        if (prevEffects === undefined) delete globalThis.__DSG_REACT_TEST_EFFECTS__
        else globalThis.__DSG_REACT_TEST_EFFECTS__ = prevEffects
      }
    }
  }
  return { mod, render, cleanup }
}

test('CandidateList and PreviewItemList advance spacer-top onScroll and reset virtual scroll across threshold and query/filter changes', async () => {

  // 1. CandidateList: scroll -> >80 -> <=80 -> >80 reset & >80 -> >80 query change reset.
  const candHarness = await createStatefulHarness('../../src/client/organize-dialog-setup.js', 'ui-cand-virt')
  const makeCandidates = (count, prefix) => Array.from({ length: count }, (_, i) => ({
    id: `${prefix}-${i}`, title: `${prefix} ${i}`, cwd: `/w/${i}`, groupId: null,
  }))
  const renderCand = (items, query) => candHarness.render({
    type: candHarness.mod.SetupFields,
    props: {
      t: (key) => `T:${key}`,
      snapshot: {
        mode: 'quick',
        logic: { preset: '', text: '' },
        modelPicker: null,
        candidatePicker: {
          state: 'ready',
          items,
          groups: [],
          query,
          visibleItems: items,
          matchCount: items.length,
          selectedCount: 0,
          selectedIds: [],
          ungroupedCount: items.length,
          ungroupedSelectedCount: 0,
          groupedSelectedCount: 0,
          missing: false,
          batchSize: 16,
          concurrency: 3,
        },
      },
      handlers: {
        setMode: () => {},
        setLogic: () => {},
        setBatchSize: () => {},
        setConcurrency: () => {},
        setCandidateQuery: () => {},
        selectCandidates: () => {},
        selectUngrouped: () => {},
        refreshCandidates: () => {},
        toggleCandidate: () => {},
        toggleCandidateGroup: () => {},
      },
      treeExpanded: {},
      onToggleNode: () => {},
      onSetTreeExpanded: () => {},
    },
  })

  const candAll = makeCandidates(110, 'c')
  let candTree = renderCand(candAll, '')
  let candList = byTestId(candTree, 'session-groups-organize-candidate-list')
  assert.equal(candList.props['data-virtualized'], 'true')
  assert.equal(byTestId(candTree, 'session-groups-organize-candidates-spacer-top'), undefined)
  assert.equal(allByTestId(candTree, 'session-groups-organize-candidate')[0].props.value, 'c-0')

  candList.props.onScroll({ currentTarget: { scrollTop: 1440, clientHeight: 320 } })
  candTree = renderCand(candAll, '')
  assert.equal(byTestId(candTree, 'session-groups-organize-candidates-spacer-top')?.props.style.height, '1152px')
  assert.equal(allByTestId(candTree, 'session-groups-organize-candidate').some((n) => n.props.value === 'c-0'), false)

  candTree = renderCand(candAll.slice(0, 10), '')
  assert.equal(byTestId(candTree, 'session-groups-organize-candidate-list').props['data-virtualized'], 'false')

  candTree = renderCand(candAll, '')
  candList = byTestId(candTree, 'session-groups-organize-candidate-list')
  assert.equal(byTestId(candTree, 'session-groups-organize-candidates-spacer-top'), undefined)
  assert.equal(allByTestId(candTree, 'session-groups-organize-candidate')[0].props.value, 'c-0')

  candList.props.onScroll({ currentTarget: { scrollTop: 1440, clientHeight: 320 } })
  candTree = renderCand(candAll, '')
  assert.equal(byTestId(candTree, 'session-groups-organize-candidates-spacer-top')?.props.style.height, '1152px')

  candTree = renderCand(makeCandidates(90, 'q'), 'q')
  assert.equal(byTestId(candTree, 'session-groups-organize-candidates-spacer-top'), undefined)
  assert.equal(allByTestId(candTree, 'session-groups-organize-candidate')[0].props.value, 'q-0')

  // 2. PreviewItemList: scroll -> >80 -> <=80 -> >80 reset & >80 -> >80 filter pill switch reset (group + pending).
  const prevHarness = await createStatefulHarness('../../src/client/organize-preview.js', 'ui-prev-virt')
  const makePrevItems = (count, selectedCount) => Array.from({ length: count }, (_, i) => ({
    sessionId: `g-${i}`,
    title: `Group Item ${i}`,
    confidence: 'high',
    selected: i < selectedCount,
    pending: false,
    selectable: true,
    target: { kind: 'new', ref: 'n1' },
    sourceGroupId: null,
    warnings: [],
  }))
  const makePendingItems = (count) => Array.from({ length: count }, (_, i) => ({
    sessionId: `pend-${i}`,
    title: `Pending ${i}`,
    confidence: 'low',
    selected: false,
    pending: true,
    selectable: true,
    target: null,
    sourceGroupId: null,
    warnings: [],
  }))
  const renderPrev = ({ items, pending = [], filter = 'all' }) => prevHarness.render({
    type: prevHarness.mod.OrganizePreview,
    props: {
      store: { doc: { groups: [] } },
      t: (key) => `T:${key}`,
      filter,
      snapshot: {
        preview: {
          groups: items.length > 0
            ? [{ ref: 'n1', name: 'Big', parentId: null, singleSession: false, selectedCount: items.filter((i) => i.selected).length, items }]
            : [],
          existing: [],
          pending,
          unchanged: [],
          skipped: [],
          warnings: [],
          empty: false,
        },
      },
      handlers: {},
    },
  })

  const prev140 = makePrevItems(140, 100)
  let prevTree = renderPrev({ items: prev140, filter: 'all' })
  let prevVirt = byTestId(prevTree, 'session-groups-organize-preview-virtual')
  assert.equal(byTestId(prevTree, 'session-groups-organize-preview-spacer-top'), undefined)
  assert.equal(allByTestId(prevTree, 'session-groups-organize-item')[0].props['data-session-id'], 'g-0')

  prevVirt.props.onScroll({ currentTarget: { scrollTop: 2400, clientHeight: 440 } })
  prevTree = renderPrev({ items: prev140, filter: 'all' })
  assert.equal(byTestId(prevTree, 'session-groups-organize-preview-spacer-top')?.props.style.height, '1920px')
  assert.equal(allByTestId(prevTree, 'session-groups-organize-item').some((n) => n.props['data-session-id'] === 'g-0'), false)

  prevTree = renderPrev({ items: prev140.slice(0, 15), filter: 'all' })
  assert.equal(byTestId(prevTree, 'session-groups-organize-preview-virtual'), undefined)

  prevTree = renderPrev({ items: prev140, filter: 'all' })
  prevVirt = byTestId(prevTree, 'session-groups-organize-preview-virtual')
  assert.equal(byTestId(prevTree, 'session-groups-organize-preview-spacer-top'), undefined)
  assert.equal(allByTestId(prevTree, 'session-groups-organize-item')[0].props['data-session-id'], 'g-0')

  prevVirt.props.onScroll({ currentTarget: { scrollTop: 2400, clientHeight: 440 } })
  prevTree = renderPrev({ items: prev140, filter: 'all' })
  assert.equal(byTestId(prevTree, 'session-groups-organize-preview-spacer-top')?.props.style.height, '1920px')

  prevTree = renderPrev({ items: prev140, filter: 'changes' })
  assert.equal(byTestId(prevTree, 'session-groups-organize-preview-spacer-top'), undefined)
  assert.equal(allByTestId(prevTree, 'session-groups-organize-item')[0].props['data-session-id'], 'g-0')

  // Pending section >80 items also resets scroll across 'all' -> 'needs-review'.
  const pend100 = makePendingItems(100)
  prevTree = renderPrev({ items: [], pending: pend100, filter: 'all' })
  prevVirt = byTestId(prevTree, 'session-groups-organize-preview-virtual')
  prevVirt.props.onScroll({ currentTarget: { scrollTop: 2400, clientHeight: 440 } })
  prevTree = renderPrev({ items: [], pending: pend100, filter: 'all' })
  assert.equal(byTestId(prevTree, 'session-groups-organize-preview-spacer-top')?.props.style.height, '1920px')

  prevTree = renderPrev({ items: [], pending: pend100, filter: 'needs-review' })
  assert.equal(byTestId(prevTree, 'session-groups-organize-preview-spacer-top'), undefined)
  assert.equal(allByTestId(prevTree, 'session-groups-organize-item')[0].props['data-session-id'], 'pend-0')
})

test('H5: move-group offers root destination, GroupListPicker uses paddingInlineStart + keyboard nav + double-click confirm, and hex input supports Enter without wiping selection', async () => {
  const { groupDialogBody } = await import(new URL('../../src/client/dialog-bodies.js', import.meta.url))
  const { GroupListPicker } = await import(new URL('../../src/client/group-list-picker.js', import.meta.url))
  const t = (key) => `T:${key}`
  installClientRuntime({ t })
  const doc = {
    groups: [
      { id: 'g-parent', name: 'Parent', parentId: null, sessionIds: [] },
      { id: 'g-child', name: 'Child', parentId: 'g-parent', sessionIds: [] },
      { id: 'g-arch', name: 'Archived', parentId: null, sessionIds: [], archived: true },
      { id: 'g-other', name: 'Other', parentId: null, sessionIds: [] },
    ],
    ungrouped: [],
  }
  const selected = []
  const submitted = []
  const body = groupDialogBody({
    store: { doc },
    t,
    dialog: { kind: 'move-group', groupId: 'g-child', currentId: 'g-parent' },
    selection: 'g-parent',
    onSelect: (value) => selected.push(value),
    dontAskAgain: false,
    onDontAskAgain: () => {},
    hexInput: '',
    onHexInput: () => {},
    onClose: () => {},
    onSubmit: (value) => submitted.push(value),
  })
  const pickerEl = body[0]
  assert.equal(pickerEl.type, GroupListPicker)
  assert.equal(pickerEl.props.allowRoot, true)
  assert.equal(pickerEl.props.rootLabel, 'T:dialog.rootDestination')
  assert.equal(typeof pickerEl.props.onDoubleClickConfirm, 'function')

  const renderedPicker = expand(pickerEl)
  const optionButtons = allByTestId(renderedPicker, 'session-groups-dialog-group')
  assert.equal(optionButtons[0].props['data-group-id'], '')
  assert.equal(textOf(optionButtons[0]), 'T:dialog.rootDestination')
  assert.equal(optionButtons[0].props.style.paddingInlineStart, '12px')
  assert.equal(optionButtons[0].props.style.paddingLeft, undefined)
  assert.equal(optionButtons[1].props.style.paddingInlineStart, '28px')

  // Keyboard navigation skips disabled archived option and focuses target option.
  const focused = []
  const fakeOptions = optionButtons.map((btn) => ({
    getAttribute: (name) => btn.props[name] ?? null,
    focus: () => focused.push(btn.props['data-group-id']),
  }))
  const listbox = flatten(renderedPicker).find((node) => node.props?.role === 'listbox')
  const keyEvent = (key) => ({
    key,
    preventDefault() {},
    stopPropagation() {},
    currentTarget: { querySelectorAll: () => fakeOptions },
  })
  // Currently selected is g-parent (enabled list: [null, g-parent, g-other]); ArrowDown skips g-arch -> g-other.
  listbox.props.onKeyDown(keyEvent('ArrowDown'))
  assert.equal(selected.at(-1), 'g-other')
  assert.equal(focused.at(-1), 'g-other')
  // Home jumps to root (null); End jumps to g-other.
  listbox.props.onKeyDown(keyEvent('Home'))
  assert.equal(selected.at(-1), null)
  assert.equal(focused.at(-1), '')
  listbox.props.onKeyDown(keyEvent('End'))
  assert.equal(selected.at(-1), 'g-other')
  // ArrowUp from g-parent moves to root (null).
  listbox.props.onKeyDown(keyEvent('ArrowUp'))
  assert.equal(selected.at(-1), null)

  // Double-click confirms enabled option; disabled option is ignored.
  const rootBtn = optionButtons[0]
  rootBtn.props.onDoubleClick({ stopPropagation() {} })
  assert.deepEqual(submitted, [null])
  const archivedBtn = optionButtons.find((btn) => btn.props['data-group-id'] === 'g-arch')
  archivedBtn.props.onDoubleClick({ stopPropagation() {} })
  assert.deepEqual(submitted, [null])

  // delete-group does NOT enable double-click confirm.
  const deleteBody = groupDialogBody({
    store: { doc },
    t,
    dialog: { kind: 'delete-group', groupId: 'g-parent', sessionCount: 0, childCount: 1 },
    selection: null,
    onSelect: () => {},
    dontAskAgain: false,
    onDontAskAgain: () => {},
    hexInput: '',
    onHexInput: () => {},
    onClose: () => {},
    onSubmit: () => { throw new Error('delete-group must not confirm on double click') },
  })
  const deletePicker = deleteBody.find((node) => node.type === GroupListPicker)
  assert.equal(deletePicker.props.onDoubleClickConfirm, undefined)

  // Hex color input: incomplete input preserves last valid selection; Enter confirms valid hex.
  const colorSelections = []
  const hexInputs = []
  const colorSubmits = []
  const colorBody = groupDialogBody({
    store: { doc },
    t,
    dialog: { kind: 'group-color', groupId: 'g-parent' },
    selection: 'blue',
    onSelect: (value) => colorSelections.push(value),
    dontAskAgain: false,
    onDontAskAgain: () => {},
    hexInput: '#1234',
    onHexInput: (value) => hexInputs.push(value),
    onClose: () => {},
    onSubmit: (value) => colorSubmits.push(value),
  })
  const hexEl = colorBody.flatMap((n) => flatten(n)).find((n) => n.props?.['data-testid'] === 'session-groups-dialog-color-hex')
  hexEl.props.onChange({ target: { value: '#1234' } })
  assert.deepEqual(hexInputs, ['#1234'])
  assert.deepEqual(colorSelections, [], 'incomplete hex must not wipe valid selection to undefined')
  hexEl.props.onKeyDown({ key: 'Enter', target: { value: '#1234' }, preventDefault() {} })
  assert.deepEqual(colorSubmits, [], 'Enter on invalid hex must not submit')
  hexEl.props.onKeyDown({ key: 'Enter', target: { value: '#11aa22' }, preventDefault() {} })
  assert.deepEqual(colorSelections, ['#11aa22'])
  assert.deepEqual(colorSubmits, ['#11aa22'])
})

test('H5: DialogHost uses rename-session placeholder, maps name-required to dialog.nameRequired, and calls input.select() on open', async () => {
  const { DialogHost } = await import(new URL('../../src/client/dialog-host.js', import.meta.url))
  const t = (key) => `T:${key}`
  const prevSetTimeout = globalThis.setTimeout
  const prevClearTimeout = globalThis.clearTimeout
  const timers = []
  globalThis.setTimeout = (fn, ms) => {
    const id = timers.length + 1
    timers.push({ id, fn, ms, cleared: false })
    return id
  }
  globalThis.clearTimeout = (id) => {
    const entry = timers.find((item) => item.id === id)
    if (entry) entry.cleared = true
  }
  installClientRuntime({ t, store: { dispatch() {} }, confirmDialog() {} })
  try {
    const harness = await createStatefulHarness('../../src/client/dialog-host.js', 'ui-h5-dialog-host')
    const tree = harness.render({
      type: harness.mod.DialogHost,
      props: {
        store: {
          doc: { groups: [], ungrouped: [] },
          dialog: { kind: 'rename-session', sessionId: 's1', titleKey: 'dialog.renameSession', value: 'Old title', error: 'name-required' },
        },
        props: {},
        sessionsById: {},
        direction: 'ltr',
      },
    }, { runEffects: true })
    const input = byTestId(tree, 'session-groups-dialog-input')
    assert.equal(input.props.placeholder, 'T:dialog.sessionNamePlaceholder')
    const errNode = flatten(tree).find((n) => n.props?.class === 'dsg-dialog-error')
    assert.equal(textOf(errNode), 'T:dialog.nameRequired')
    // Simulate input ref mounted and auto-focus timer firing -> focus() + select().
    let focused = false
    let selected = false
    input.props.ref.current = {
      focus() { focused = true },
      select() { selected = true },
    }
    for (const timer of timers) {
      if (!timer.cleared && timer.ms === 10) timer.fn()
    }
    assert.equal(focused, true)
    assert.equal(selected, true)
    harness.cleanup()
    assert.equal(typeof DialogHost, 'function')
  } finally {
    globalThis.setTimeout = prevSetTimeout
    globalThis.clearTimeout = prevClearTimeout
  }
})

test('H5: Toast emits data-kind for error/success/info', async () => {
  const { Toast } = await import(new URL('../../src/client/session-menu.js', import.meta.url))
  for (const kind of ['error', 'success', 'info']) {
    const tree = Toast({ store: { toast: { kind, message: `msg-${kind}` } } })
    assert.equal(tree.props['data-kind'], kind)
    const withAction = Toast({ store: { toast: { kind, message: `msg-${kind}`, action: { label: 'Undo', onClick() {} } } } })
    assert.equal(withAction.props['data-kind'], kind)
  }
  const fallback = Toast({ store: { toast: { message: 'plain' } } })
  assert.equal(fallback.props['data-kind'], 'info')
})

test('H5: SearchBox ignores document Escape while dialog/menu is open and Enter activates match 0 when activeIndex is -1', async () => {
  const prevDoc = globalThis.document
  const listeners = new Map()
  let openOverlay = false
  globalThis.document = {
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set())
      listeners.get(type).add(fn)
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn)
    },
    querySelector(selector) {
      if (openOverlay && selector.includes('.dsg-dialog')) return { className: 'dsg-dialog' }
      return null
    },
  }
  installClientRuntime({ t: (key) => key })
  try {
    const harness = await createStatefulHarness('../../src/client/components-search-box.js', 'ui-h5-search')
    let dismissed = 0
    const selectedEntries = []
    const baseProps = {
      store: { doc: { groups: [], ungrouped: ['s1', 's2'] }, groupArchiveFilter: 'hidden' },
      handlers: { searchSelect: (entry) => selectedEntries.push(entry) },
      sessionsById: {
        s1: { id: 's1', title: 'Alpha session' },
        s2: { id: 's2', title: 'Alpha second' },
      },
      workspaces: [],
      archivedSessionIds: [],
      onDismiss: () => { dismissed += 1 },
    }
    let tree = harness.render({ type: harness.mod.SearchBox, props: baseProps }, { runEffects: true })
    // With a dialog open, global Escape must NOT dismiss search.
    openOverlay = true
    for (const fn of listeners.get('keydown') ?? []) fn({ key: 'Escape' })
    assert.equal(dismissed, 0)
    // Without any dialog/menu, global Escape dismisses search.
    openOverlay = false
    for (const fn of listeners.get('keydown') ?? []) fn({ key: 'Escape' })
    assert.equal(dismissed, 1)

    // Typing a query keeps activeIndex at -1; pressing Enter selects match 0.
    const input = byTestId(tree, 'session-groups-search')
    input.props.onChange({ target: { value: 'Alpha' } })
    tree = harness.render({ type: harness.mod.SearchBox, props: baseProps }, { runEffects: true })
    const openInput = byTestId(tree, 'session-groups-search')
    assert.equal(openInput.props['aria-expanded'], 'true')
    assert.equal(openInput.props['aria-activedescendant'], undefined)
    const firstMatchId = allByTestId(tree, 'session-groups-search-result')[0].props['data-session-id']
    openInput.props.onKeyDown({ key: 'Enter', preventDefault() {} })
    assert.equal(selectedEntries.length, 1)
    assert.equal(selectedEntries[0].sessionId, firstMatchId)
    harness.cleanup()
  } finally {
    globalThis.document = prevDoc
  }
})

test('H5: SkillRepairCard places Cancel before danger Confirm, flips Tooltip side in RTL, surfaces saveFailed and clears pending in finally', async () => {
  let currentDirection = 'ltr'
  installClientRuntime({
    t: (key) => `T:${key}`,
    get direction() { return currentDirection },
    store: {
      subscribe: () => () => {},
      getSnapshot: () => ({ localeRevision: 0 }),
    },
  })
  const harness = await createStatefulHarness('../../src/client/skill-repair.js', 'ui-h5-skill-repair')
  let formState = { diagnostics: false, controlApi: false, controlDestructive: false }
  const shouldFail = true
  const formListeners = new Set()
  const form = {
    getSnapshot: () => ({ value: { ...formState } }),
    subscribe: (fn) => {
      formListeners.add(fn)
      return () => formListeners.delete(fn)
    },
    set: async (field, value) => {
      if (shouldFail) return false
      formState = { ...formState, [field]: value }
      for (const fn of formListeners) fn()
      return true
    },
  }

  // 1. LTR: Tooltip side is 'left'.
  let tree = harness.render({ type: harness.mod.SkillRepairCard, props: { form } }, { runEffects: true })
  const tooltipsLtr = flatten(tree).filter((n) => n.props?.side !== undefined)
  assert.ok(tooltipsLtr.length > 0)
  assert.ok(tooltipsLtr.every((n) => n.props.side === 'left'))

  // 2. RTL: Tooltip side switches to 'right'.
  currentDirection = 'rtl'
  tree = harness.render({ type: harness.mod.SkillRepairCard, props: { form } })
  const tooltipsRtl = flatten(tree).filter((n) => n.props?.side !== undefined)
  assert.ok(tooltipsRtl.every((n) => n.props.side === 'right'))

  // 3. Dangerous action confirm places Cancel on the left and danger Confirm on the right.
  const destructiveItem = byTestId(tree, 'session-groups-config-controlDestructive')
  const destructiveSwitch = flatten(destructiveItem).find((n) => n.props?.role === 'switch')
  destructiveSwitch.props.onClick()
  tree = harness.render({ type: harness.mod.SkillRepairCard, props: { form } })
  const confirmBox = byTestId(tree, 'session-groups-config-destructive-confirm')
  const actionsRow = flatten(confirmBox).find((n) => n.props?.class === 'dsg-config-confirm-actions')
  const buttons = childrenOf(actionsRow)
  assert.equal(buttons.length, 2)
  assert.equal(buttons[0].props['data-testid'], 'session-groups-config-destructive-cancel')
  assert.equal(buttons[1].props['data-testid'], 'session-groups-config-destructive-enable')
  assert.equal(buttons[1].props.class, 'dsg-config-danger')

  // 4. Failed setField shows skillRepair.saveFailed AND clears pending[field] so subsequent host updates are never shadowed.
  const diagItem = byTestId(tree, 'session-groups-config-diagnostics')
  const diagSwitch = flatten(diagItem).find((n) => n.props?.role === 'switch')
  diagSwitch.props.onClick()
  await Promise.resolve()
  await Promise.resolve()
  tree = harness.render({ type: harness.mod.SkillRepairCard, props: { form } })
  assert.equal(textOf(byTestId(tree, 'session-groups-config-save-error')), 'T:skillRepair.saveFailed')
  const diagAfterFail = flatten(byTestId(tree, 'session-groups-config-diagnostics')).find((n) => n.props?.role === 'switch')
  assert.equal(diagAfterFail.props['aria-checked'], 'false')

  // Now host updates diagnostics=true externally; because pending.diagnostics was cleared in finally, UI reflects true!
  formState = { ...formState, diagnostics: true }
  for (const fn of formListeners) fn()
  tree = harness.render({ type: harness.mod.SkillRepairCard, props: { form } })
  const diagAfterHost = flatten(byTestId(tree, 'session-groups-config-diagnostics')).find((n) => n.props?.role === 'switch')
  assert.equal(diagAfterHost.props['aria-checked'], 'true')
  harness.cleanup()
})

// ---------------------------------------------------------------------------
// H7: Migrated rendered DOM/style behavior tests (from ui-layout.test.js)
// ---------------------------------------------------------------------------

test('H7: hover action overlays render expected classes/order and CSS pins them at 0px flex width', async () => {
  const { GroupNode, SessionRow } = await import(new URL('../../src/client/components-rows.js', import.meta.url))
  const { CSS } = await import(new URL('../../src/client/css.js', import.meta.url))
  installClientRuntime({ t: (key) => `T:${key}`, capabilities: { archive: true, unarchive: true } })

  const group = { id: 'g1', name: 'Alpha', icon: 'folder', color: 'blue', parentId: null, sessionIds: ['s1'] }
  const session = { id: 's1', title: 'Session 1', workspaceName: 'Repo', updatedAt: Date.now() }
  const groupTree = expand(GroupNode({
    node: { group, visibleCount: 1, sessions: [{ sessionId: 's1', archived: false, session }], children: [], path: 'Alpha', hasArchivedDescendant: false },
    store: { doc: { groups: [group], ungrouped: [] }, collapsed: {}, highlightCurrent: false, currentSessionId: null, dropTarget: null, draggedGroupId: null },
    handlers: new Proxy({}, { get: () => () => {} }),
    props: {},
    sessionsById: { s1: session },
    depth: 0,
  }))
  const groupRow = byTestId(groupTree, 'session-groups-group')
  const groupClasses = flatten(groupRow).map((n) => n?.props?.class).filter(Boolean)
  const gNameIdx = groupClasses.findIndex((c) => c.includes('dsg-group-name'))
  const gActionsIdx = groupClasses.findIndex((c) => c.includes('dsg-group-actions'))
  const gCountIdx = groupClasses.findIndex((c) => c.includes('dsg-group-count'))
  assert.ok(gNameIdx !== -1 && gActionsIdx > gNameIdx && gCountIdx > gActionsIdx, 'group row order: name -> actions -> count')

  const sessionTree = expand(SessionRow({
    sessionNode: { sessionId: 's1', archived: false, session },
    store: { currentSessionId: null, highlightCurrent: false },
    handlers: new Proxy({}, { get: () => () => {} }),
    props: {},
    sessionsById: { s1: session },
    status: null,
    subagentCount: 0,
    structuralLocked: false,
  }))
  const rowClasses = flatten(sessionTree).map((n) => n?.props?.class).filter(Boolean)
  const sTitleIdx = rowClasses.findIndex((c) => c.includes('dsg-session-title'))
  const sWsIdx = rowClasses.findIndex((c) => c.includes('dsg-workspace-badge'))
  const sActIdx = rowClasses.findIndex((c) => c.includes('dsg-session-actions'))
  const sTimeIdx = rowClasses.findIndex((c) => c.includes('dsg-session-time'))
  assert.ok(sTitleIdx !== -1 && sWsIdx > sTitleIdx && sActIdx > sWsIdx && sTimeIdx > sActIdx, 'session row order: title -> workspace -> actions -> time')

  assert.match(CSS, /\.dsg-group-actions,\s*\.dsg-session-actions\s*\{[^}]*position:\s*absolute[^}]*inset-inline-end:\s*6px[^}]*opacity:\s*0[^}]*pointer-events:\s*none/s)
  assert.match(CSS, /\.dsg-session-row:hover \.dsg-session-actions[^}]*opacity:\s*1[^}]*pointer-events:\s*auto/s)
  assert.match(CSS, /\.dsg-workspace-badge\s*\{[^}]*display:\s*none/s)
})

test('H7: narrow sidebar header preserves action order and compact/collapsed CSS hooks', async () => {
  const { Header } = await import(new URL('../../src/client/components-header.js', import.meta.url))
  const { CSS } = await import(new URL('../../src/client/css.js', import.meta.url))
  installClientRuntime({ t: (key) => `T:${key}`, profiles: { list: [], activeId: 'default' } })

  const tree = expand(Header({
    store: { archiveFilter: 'hidden', groupArchiveFilter: 'hidden', viewMode: 'groups', profiles: [{ id: 'default', name: 'Default' }], activeProfileId: 'default' },
    handlers: {
      openNewGroup: () => {},
      setArchiveFilter: () => {},
      setGroupArchiveFilter: () => {},
      resetLayout: () => {},
    },
    runningCount: 1,
    runningSections: [],
    blockedCount: 2,
    blockedSections: [],
    unreadCount: 3,
    unreadSections: [],
    searchOpen: false,
    onToggleSearch: () => {},
    direction: 'ltr',
  }))
  const testIds = flatten(tree).map((n) => n?.props?.['data-testid']).filter(Boolean)
  const expectedOrder = [
    'session-groups-running-button',
    'session-groups-blocked-button',
    'session-groups-unread-button',
    'session-groups-toggle',
    'session-groups-search-toggle',
    'session-groups-view-options',
    'session-groups-new-group',
  ]
  const indices = expectedOrder.map((id) => testIds.indexOf(id))
  for (let i = 0; i < indices.length; i += 1) {
    assert.ok(indices[i] !== -1, `header must render ${expectedOrder[i]}`)
    if (i > 0) assert.ok(indices[i] > indices[i - 1], `${expectedOrder[i]} must follow ${expectedOrder[i - 1]}`)
  }
  assert.ok(flatten(tree).some((n) => n?.props?.class === 'dsg-header-title'))
  assert.ok(flatten(tree).some((n) => n?.props?.class === 'dsg-header-label'))
  assert.match(CSS, /\.dsg-root\[data-narrow="true"\] \.dsg-header-row\s*\{[^}]*flex-wrap:\s*wrap/s)
  assert.match(CSS, /\[data-title-collapsed="true"\] \.dsg-header-label\s*\{\s*display:\s*none;\s*\}/)
})

test('H7: SearchBox renders hidden-matches bar for archived groups and reveals all on click', async () => {
  const dispatched = []
  installClientRuntime({
    t: (key, params) => (params ? `T:${key}:${JSON.stringify(params)}` : `T:${key}`),
    store: { dispatch: (type, payload) => dispatched.push({ type, payload }) },
  })
  const harness = await createStatefulHarness('../../src/client/components-search-box.js', 'ui-h7-search-hidden')
  const baseProps = {
    store: {
      doc: {
        groups: [{ id: 'g-arch', name: 'Archived Bucket', parentId: null, archived: true, sessionIds: ['s-hidden'] }],
        ungrouped: [],
      },
      groupArchiveFilter: 'hidden',
    },
    handlers: { searchSelect: () => {} },
    sessionsById: { 's-hidden': { id: 's-hidden', title: 'Secret Hidden Alpha' } },
    workspaces: [],
    archivedSessionIds: [],
    onDismiss: () => {},
  }
  let tree = harness.render({ type: harness.mod.SearchBox, props: baseProps }, { runEffects: true })
  byTestId(tree, 'session-groups-search').props.onChange({ target: { value: 'Secret' } })
  tree = harness.render({ type: harness.mod.SearchBox, props: baseProps }, { runEffects: true })

  const hiddenBar = byTestId(tree, 'session-groups-search-hidden')
  assert.ok(hiddenBar, 'hidden-matches bar must render when archived groups hide matches')
  assert.equal(hiddenBar.props.class, 'dsg-search-hidden')
  assert.equal(hiddenBar.props['data-hidden-count'], '1')
  const label = flatten(hiddenBar).find((n) => n?.props?.class === 'dsg-search-hidden-label')
  assert.equal(textOf(label), 'T:search.hiddenInArchived:{"n":1}')
  const showBtn = byTestId(hiddenBar, 'session-groups-search-show-archived')
  assert.equal(showBtn.props.class, 'dsg-search-hidden-action')
  assert.equal(textOf(showBtn), 'T:search.showArchivedGroups')
  showBtn.props.onClick({ stopPropagation() {} })
  assert.deepEqual(dispatched, [{ type: 'group-archive-filter', payload: { filter: 'all' } }])

  // When groupArchiveFilter === 'only', hidden live matches show hiddenInOtherGroups/showAll copy.
  const onlyProps = {
    ...baseProps,
    store: {
      doc: { groups: [{ id: 'g-live', name: 'Live', parentId: null, sessionIds: ['s-live'] }], ungrouped: [] },
      groupArchiveFilter: 'only',
    },
    sessionsById: { 's-live': { id: 's-live', title: 'Secret Live Alpha' } },
  }
  tree = harness.render({ type: harness.mod.SearchBox, props: onlyProps }, { runEffects: true })
  const onlyBar = byTestId(tree, 'session-groups-search-hidden')
  assert.equal(onlyBar.props['data-hidden-count'], '1')
  assert.ok(textOf(flatten(onlyBar).find((n) => n?.props?.class === 'dsg-search-hidden-label')).includes('{"n":1}'))
  assert.ok(textOf(byTestId(onlyBar, 'session-groups-search-show-archived')).startsWith('T:search.'))
  harness.cleanup()
})

test('H7: OrganizeDialog pins estimating and confirming docks outside scrollable content directly above footer', async () => {
  for (const state of ['estimating', 'confirming']) {
    const snapshot = organizeSnapshot({
      state,
      mode: 'deep',
      overLimit: state === 'confirming',
      confirm: state === 'confirming' ? { deep: true, overLimit: true } : null,
      estimate: { calls: 2, inputTokens: 12000, outputTokens: 4000, totalTokens: 16000, timeMs: 8000 },
    })
    const { tree } = await renderOrganize(snapshot)
    const layout = flatten(tree).find((n) => n?.props?.class === 'dsg-organize-layout')
    assert.ok(layout, `${state}: layout container must render`)
    const layoutKids = childrenOf(layout).filter(Boolean)
    const contentIdx = layoutKids.findIndex((n) => String(n?.props?.class ?? '').includes('dsg-organize-content'))
    const dockIdx = layoutKids.findIndex((n) => n?.props?.['data-testid'] === 'session-groups-organize-dock')
    const footerIdx = layoutKids.findIndex((n) => String(n?.props?.class ?? '').includes('dsg-organize-footer'))
    assert.ok(contentIdx !== -1 && dockIdx > contentIdx, `${state}: dock must sit outside and after scrollable content`)
    if (state === 'confirming' || footerIdx !== -1) {
      assert.ok(footerIdx > dockIdx, `${state}: dock must sit directly above footer`)
    }
    assert.equal(byTestId(layoutKids[contentIdx], 'session-groups-organize-dock'), undefined, `${state}: dock must not live inside scrollable content`)
    assert.equal(layoutKids[dockIdx].props.class, 'dsg-organize-dock')
  }
  // Cancel prompt clears the pinned dock so confirmation cannot overlap the cancel prompt.
  const { tree: promptTree } = await renderOrganize(organizeSnapshot({ state: 'confirming', cancelPrompt: 'cancel' }))
  assert.equal(byTestId(promptTree, 'session-groups-organize-dock'), undefined)
})

test('H7: MenuPopover orders group/session items and disables frozen actions with visible reason toasts', async () => {
  const { MenuPopover } = await import(new URL('../../src/client/session-menu.js', import.meta.url))
  const toasts = []
  installClientRuntime({
    t: (key) => `T:${key}`,
    capabilities: { fork: () => true },
    notify: (payload) => toasts.push(payload),
  })
  const doc = {
    groups: [{ id: 'g-arch', name: 'Frozen', parentId: null, archived: true, sessionIds: ['s1', 's2'] }],
    ungrouped: [],
  }
  const groupMenu = expand(MenuPopover({
    store: {
      doc,
      menu: { kind: 'group', groupId: 'g-arch', x: 10, y: 10, archived: true, containsArchived: false },
    },
    handlers: { closeMenu: () => {}, openNewSession: () => {}, openNewGroup: () => {} },
    sessionsById: {},
  }))
  const menuItems = flatten(groupMenu).filter((n) => n?.props?.role === 'menuitem')
  assert.equal(menuItems[0].props['data-testid'], 'session-groups-group-new-session', 'group menu starts with new-session')
  const frozenLabels = [
    'T:group.newSession',
    'T:group.newSubgroup',
    'T:group.rename',
    'T:group.icon',
    'T:group.color',
    'T:group.moveTo',
    'T:group.delete',
  ]
  for (const label of frozenLabels) {
    const item = menuItems.find((n) => textOf(n).includes(label))
    assert.ok(item, `${label} must be rendered`)
    assert.equal(item.props['aria-disabled'], 'true', `${label} must be disabled on archived group`)
    assert.ok(item.props.title, `${label} must carry a visible lock reason`)
  }
  const renameGroupItem = menuItems.find((n) => textOf(n).includes('T:group.rename'))
  renameGroupItem.props.onClick({ stopPropagation() {} })
  assert.equal(toasts.at(-1)?.kind, 'info')
  assert.ok(toasts.at(-1)?.message)

  // Session menu inside a structurally locked group disables fork & move while keeping rename/archive/copy-id active, and orders moveUp before moveDown.
  const sessionMenuTree = expand(MenuPopover({
    store: {
      doc,
      menu: { kind: 'session', sessionId: 's1', x: 10, y: 10, archived: false, blank: false, structuralLocked: true },
    },
    handlers: { closeMenu: () => {}, moveSessionStep: () => {} },
    sessionsById: { s1: { id: 's1', title: 'S1' }, s2: { id: 's2', title: 'S2' } },
  }))
  const sessionItems = flatten(sessionMenuTree).filter((n) => n?.props?.role === 'menuitem')
  const upIdx = sessionItems.findIndex((n) => textOf(n).includes('T:session.moveUp'))
  const downIdx = sessionItems.findIndex((n) => textOf(n).includes('T:session.moveDown'))
  assert.ok(upIdx !== -1 && downIdx > upIdx, 'session menu places Move up before Move down')
  const forkItem = sessionItems.find((n) => textOf(n).includes('T:session.fork'))
  const moveItem = sessionItems.find((n) => textOf(n).includes('T:session.moveTo'))
  const renameItem = sessionItems.find((n) => textOf(n).includes('T:session.rename'))
  const copyIdItem = sessionItems.find((n) => textOf(n).includes('T:session.copyId'))
  assert.equal(forkItem.props['aria-disabled'], 'true')
  assert.equal(moveItem.props['aria-disabled'], 'true')
  assert.equal(renameItem.props['aria-disabled'], undefined)
  assert.equal(copyIdItem.props['aria-disabled'], undefined)
})

test('H7: DialogHost renders archive-group dont-ask, delete-group root/danger footer with separators, and color dialog presets', async () => {
  const confirmed = []
  installClientRuntime({
    t: (key) => `T:${key}`,
    store: { dispatch() {} },
    confirmDialog: (dialog, payload) => confirmed.push({ dialog, payload }),
  })
  const doc = {
    groups: [
      { id: 'g1', name: 'G1', parentId: null, sessionIds: ['s1'] },
      { id: 'g2', name: 'G2', parentId: null, sessionIds: [] },
      { id: 'g3', name: 'G3', parentId: null, sessionIds: [] },
    ],
    ungrouped: [],
  }
  const harness = await createStatefulHarness('../../src/client/dialog-host.js', 'ui-h7-dialog-bodies')

  // 1. archive-group: dontAskAgain starts false, toggling and confirming sends { dontAskAgain: true }.
  const archiveProps = {
    store: { doc, dialog: { kind: 'archive-group', groupId: 'g1', titleKey: 'dialog.archiveGroup', sessionCount: 1, childCount: 0 } },
    props: {},
    sessionsById: {},
    direction: 'ltr',
  }
  let tree = harness.render({ type: harness.mod.DialogHost, props: archiveProps }, { runEffects: true })
  const dontAsk = byTestId(tree, 'session-groups-dialog-archive-dont-ask')
  assert.equal(dontAsk.props.checked, false)
  dontAsk.props.onChange({ target: { checked: true } })
  tree = harness.render({ type: harness.mod.DialogHost, props: archiveProps })
  assert.equal(byTestId(tree, 'session-groups-dialog-archive-dont-ask').props.checked, true)
  byTestId(tree, 'session-groups-dialog-confirm').props.onClick()
  assert.deepEqual(confirmed.at(-1)?.payload, { dontAskAgain: true })

  // 2. delete-group: shows move-and-delete danger footer, root destination and top-level separators.
  const deleteProps = {
    store: { doc, dialog: { kind: 'delete-group', groupId: 'g1', titleKey: 'dialog.deleteGroup', sessionCount: 1, childCount: 0 } },
    props: {},
    sessionsById: {},
    direction: 'ltr',
  }
  tree = harness.render({ type: harness.mod.DialogHost, props: deleteProps }, { runEffects: true })
  assert.ok(byTestId(tree, 'session-groups-dialog-delete-body'))
  const confirmBtn = byTestId(tree, 'session-groups-dialog-confirm')
  assert.equal(confirmBtn.props['data-variant'], 'danger')
  assert.equal(textOf(confirmBtn), 'T:dialog.moveAndDelete')
  const pickerBox = byTestId(tree, 'session-groups-dialog-delete-options')
  assert.ok(pickerBox, 'delete destination listbox must render')
  const pickerOptions = allByTestId(pickerBox, 'session-groups-dialog-group')
  assert.ok(pickerOptions.length >= 3, 'delete picker must offer root + sibling groups')
  assert.ok(flatten(pickerBox).some((node) => String(node?.props?.class ?? '').includes('dsg-dialog-group-separator')), 'top-level destinations keep separator node')

  // 3. group-color: 12 presets with always-mounted check slots, native color input and hex input.
  const colorProps = {
    store: { doc, dialog: { kind: 'group-color', groupId: 'g1', titleKey: 'dialog.groupColor', currentColor: 'blue' } },
    props: {},
    sessionsById: {},
    direction: 'ltr',
  }
  tree = harness.render({ type: harness.mod.DialogHost, props: colorProps }, { runEffects: true })
  assert.equal(allByTestId(tree, 'session-groups-dialog-color').length, 12)
  assert.equal(allByTestId(tree, 'session-groups-dialog-color-check').length, 12)
  assert.ok(byTestId(tree, 'session-groups-dialog-color-native'))
  assert.ok(byTestId(tree, 'session-groups-dialog-color-hex'))
  harness.cleanup()
})

test('H7: Header view-options popover stays open on archive picks and closes on reset-layout', async () => {
  installClientRuntime({ t: (key) => `T:${key}` })
  const calls = []
  const harness = await createStatefulHarness('../../src/client/components-header.js', 'ui-h7-header-popover')
  const props = {
    store: { archiveFilter: 'hidden', groupArchiveFilter: 'hidden', viewMode: 'groups' },
    handlers: {
      setArchiveFilter: (value) => calls.push(`session:${value}`),
      setGroupArchiveFilter: (value) => calls.push(`group:${value}`),
      resetLayout: () => calls.push('reset'),
      openNewGroup: () => {},
    },
    runningCount: 0,
    runningSections: [],
    blockedCount: 0,
    blockedSections: [],
    unreadCount: 0,
    unreadSections: [],
    searchOpen: false,
    onToggleSearch: () => {},
    direction: 'ltr',
  }
  const clickEvent = { stopPropagation() {} }
  let tree = harness.render({ type: harness.mod.Header, props }, { runEffects: true })
  assert.equal(byTestId(tree, 'session-groups-view-options-popover'), undefined)
  byTestId(tree, 'session-groups-view-options').props.onClick(clickEvent)
  tree = harness.render({ type: harness.mod.Header, props })
  assert.ok(byTestId(tree, 'session-groups-view-options-popover'))

  // Picking session & group archive filters keeps the popover open.
  allByTestId(tree, 'session-groups-archive-filter')[1].props.onClick(clickEvent)
  tree = harness.render({ type: harness.mod.Header, props })
  assert.ok(byTestId(tree, 'session-groups-view-options-popover'), 'session archive pick must keep popover open')

  allByTestId(tree, 'session-groups-group-archive-filter')[1].props.onClick(clickEvent)
  tree = harness.render({ type: harness.mod.Header, props })
  assert.ok(byTestId(tree, 'session-groups-view-options-popover'), 'group archive pick must keep popover open')

  // Reset layout closes the popover.
  byTestId(tree, 'session-groups-reset-layout').props.onClick(clickEvent)
  tree = harness.render({ type: harness.mod.Header, props })
  assert.equal(byTestId(tree, 'session-groups-view-options-popover'), undefined, 'reset-layout must close popover')
  assert.deepEqual(calls, ['session:all', 'group:all', 'reset'])
  harness.cleanup()
})
