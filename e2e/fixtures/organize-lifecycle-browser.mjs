// Minimal host slot for real React views; model, timing and transport controls live outside the client.
import { createElement as h, useState, useSyncExternalStore } from 'react'
import { createRoot } from 'react-dom/client'
import ar from '../../locale/ar.json'
import { installClientRuntime } from '../../src/adapters/client-runtime.js'
import { createApi } from '../../src/client/api.js'
import { installStyles } from '../../src/client/css.js'
import { createTranslator, directionForLocale, registerRuntimeDictionary } from '../../src/client/locale.js'
import { createOptimisticQueue } from '../../src/client/optimistic.js'
import { OrganizeDialog } from '../../src/client/organize-dialog.js'
import { createOrganizeLock } from '../../src/client/organize-lock.js'
import { createOrganizeRun } from '../../src/client/organize-run.js'
import { createUndoStore } from '../../src/client/organize-undo.js'
import { createDocumentSync } from '../../src/client/plugin-document.js'
import { ProfileMenu } from '../../src/client/profile-switcher.js'
import { createStore } from '../../src/client/state.js'

const { locale = 'en' } = Object.fromEntries(new URLSearchParams(location.search))
if (locale === 'ar') registerRuntimeDictionary('ar', ar)
const t = createTranslator(() => ({ active: locale }))
const dir = directionForLocale(locale)
document.documentElement.lang = locale
document.documentElement.dir = dir
installStyles()

const api = createApi()
const store = createStore()
const queue = createOptimisticQueue({ store, commit: api.commit, t })
const diag = { enabled: () => false, trace() {}, context() {} }
const sync = createDocumentSync({ store, api, queue, diag })
const lock = createOrganizeLock()
const organize = createOrganizeRun({
  api, store, t, lock, undo: createUndoStore(), storage: localStorage, initialMode: 'deep',
  commit: sync.commitDoc, flush: sync.flushOptimistic, isPending: sync.isPending,
})
installClientRuntime({ t, organize, isPending: sync.isPending })

const Shell = () => {
  const doc = useSyncExternalStore(store.subscribe, store.getSnapshot)
  const [open, setOpen] = useState(false)
  return h('main', { className: 'dsg-root', dir, 'data-document-state': doc.docState },
    h(ProfileMenu, { store: doc, open, onOpenChange: setOpen }), doc.dialog?.kind === 'organize' ? h(OrganizeDialog) : null)
}

await sync.load()
createRoot(document.querySelector('#root')).render(h(Shell))
// Clean up the window-scoped editor lock; neither path sends cancel or release.
addEventListener('pagehide', () => { organize.dispose(); lock.dispose() }, { once: true })
