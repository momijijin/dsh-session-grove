// Minimal host slot for real React views; model, timing and transport controls live outside the client.
import { createElement as h, useRef, useState, useSyncExternalStore } from 'react'
import { createRoot } from 'react-dom/client'
import ar from '../../locale/ar.json'
import de from '../../locale/de.json'
import zh from '../../locale/zh.json'
import { installClientRuntime } from '../../src/adapters/client-runtime.js'
import { createApi } from '../../src/client/api.js'
import { installStyles } from '../../src/client/css.js'
import { createTranslator, directionForLocale, formatDateTime, registerRuntimeDictionary } from '../../src/client/locale.js'
import { createOptimisticQueue } from '../../src/client/optimistic.js'
import { DialogHost } from '../../src/client/dialog-host.js'
import { createOrganizeLock } from '../../src/client/organize-lock.js'
import { createOrganizeRun } from '../../src/client/organize-run.js'
import { createUndoStore } from '../../src/client/organize-undo.js'
import { createDocumentSync } from '../../src/client/plugin-document.js'
import { ProfileMenu } from '../../src/client/profile-switcher.js'
import { createStore } from '../../src/client/state.js'

const { locale = 'en', drawer } = Object.fromEntries(new URLSearchParams(location.search))
if (locale === 'ar') registerRuntimeDictionary('ar', ar)
if (locale === 'de') registerRuntimeDictionary('de', de)
if (locale === 'zh') registerRuntimeDictionary('zh', zh)
const t = createTranslator(() => ({ active: locale }))
const dir = directionForLocale(locale)
document.documentElement.lang = locale
document.documentElement.dir = drawer ? (dir === 'rtl' ? 'ltr' : 'rtl') : dir
installStyles()

const slot = document.querySelector('#root')
if (drawer) {
  document.body.style.font = '11px Arial'
  const outside = document.createElement('button')
  outside.id = 'outside-drawer'
  outside.textContent = 'Outside drawer'
  const openDrawer = document.createElement('button')
  openDrawer.id = 'open-drawer'
  openDrawer.textContent = 'Open drawer'
  document.body.prepend(outside, openDrawer)
  slot.style.width = '272px'
  slot.style.overflow = 'hidden'
  slot.style.font = '19px Georgia'
  slot.style.setProperty('--dsw-font-s-14-font-size', '17px')
  slot.style.setProperty('--dsw-alias-bg-layer-2', 'rgb(232, 231, 230)')
  const collapsed = matchMedia('(max-width: 320px)')
  const setCollapsed = (hidden) => {
    slot.inert = hidden
    slot.style.transform = hidden ? 'translateX(-272px)' : ''
  }
  const projectDrawer = () => setCollapsed(collapsed.matches)
  collapsed.addEventListener('change', projectDrawer)
  openDrawer.addEventListener('click', () => setCollapsed(false))
  projectDrawer()
}

const api = createApi()
const store = createStore()
const queue = createOptimisticQueue({ store, commit: api.commit, t })
const diag = { enabled: () => false, trace() {}, context() {} }
const sync = createDocumentSync({ store, api, queue, diag })
const lock = createOrganizeLock()
const organize = createOrganizeRun({
  api, store, t, lock, undo: createUndoStore(), storage: localStorage, initialMode: 'deep',
  commit: sync.commitDoc, flush: sync.flushOptimistic, isPending: sync.isPending,
  refreshDocument: () => sync.refresh({ force: true }),
})
installClientRuntime({ t, store, organize, isPending: sync.isPending, formatAbsoluteTime: (value) => formatDateTime(value, locale) })

const Shell = () => {
  const doc = useSyncExternalStore(store.subscribe, store.getSnapshot)
  const [open, setOpen] = useState(false)
  const rootRef = useRef(null)
  return h('main', { ref: rootRef, className: 'dsg-root', dir, 'data-document-state': doc.docState, 'data-document-revision': doc.revision },
    h(ProfileMenu, { store: doc, open, onOpenChange: setOpen }), h(DialogHost, { store: doc, rootRef, direction: dir }))
}

await sync.load()
createRoot(slot).render(h(Shell))
// Clean up the window-scoped editor lock; neither path sends cancel or release.
addEventListener('pagehide', () => { organize.dispose(); lock.dispose() }, { once: true })

export { store }
