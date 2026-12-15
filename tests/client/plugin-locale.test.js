import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile, readdir } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import {
  attachLocaleService,
  readLocaleSnapshot,
  registerLocaleDictionaries,
  resolveLocaleService,
  subscribeLocaleService,
} from '../../src/adapters/client-locale-port.js'
import {
  LOCALE_NS,
  dictionaries,
  dictionaryFor,
  en,
  loadLazyDictionary,
  localeCandidates,
  needsLazyDictionary,
  resolveLocaleId,
  ru,
  ja,
  ar,
  zh,
  zhHant,
} from '../../src/client/locale.js'
import { createLocaleRuntime } from '../../src/client/plugin-locale.js'
import { createStore } from '../../src/client/state.js'
import { installWorkspaceToggle } from '../../src/client/workspace-toggle.js'
import { createWorkspaceChrome } from '../../src/client/plugin-workspace-chrome.js'

const repoRoot = fileURLToPath(new URL('../..', import.meta.url))
const ALL_LANGUAGES = Object.keys(dictionaries)
const FULL_KEY_COUNT = Object.keys(dictionaries.en).length

const walkJs = async (dir) => {
  const entries = await readdir(dir, { withFileTypes: true })
  const out = []
  for (const entry of entries) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...(await walkJs(full)))
    else if (entry.name.endsWith('.js')) out.push(full)
  }
  return out
}

const withGlobals = (overrides, run) => {
  const previous = new Map()
  for (const [key, value] of Object.entries(overrides)) {
    previous.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
    if (value === undefined) delete globalThis[key]
    else Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
  }
  try {
    return run()
  } finally {
    for (const [key, descriptor] of previous.entries()) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else delete globalThis[key]
    }
  }
}

class MiniElement {
  constructor(tag, doc) {
    this.tagName = tag.toUpperCase()
    this.ownerDocument = doc
    this.children = []
    this.parentElement = null
    this.attributes = new Map()
    this.style = {}
    this.className = ''
    this.textContent = ''
    this.title = ''
    this.listeners = new Map()
    this.rect = null
  }

  get classList() {
    const names = this.className.split(/\s+/).filter(Boolean)
    return { contains: (name) => names.includes(name) }
  }

  setAttribute(name, value = '') {
    this.attributes.set(name, String(value))
  }

  getAttribute(name) {
    return this.attributes.has(name) ? this.attributes.get(name) : null
  }

  appendChild(child) {
    child.parentElement = this
    child.ownerDocument = this.ownerDocument
    this.children.push(child)
    return child
  }

  remove() {
    if (this.parentElement) {
      this.parentElement.children = this.parentElement.children.filter((child) => child !== this)
    }
    this.parentElement = null
  }

  addEventListener(type, handler) {
    const list = this.listeners.get(type) ?? []
    list.push(handler)
    this.listeners.set(type, list)
  }

  removeEventListener(type, handler) {
    const list = this.listeners.get(type) ?? []
    this.listeners.set(type, list.filter((entry) => entry !== handler))
  }

  getBoundingClientRect() {
    return this.rect ?? { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 }
  }

  querySelector(selector) {
    return walkDom(this, selector, true)
  }

  querySelectorAll(selector) {
    return walkDom(this, selector, false)
  }
}

const matchSelector = (element, selector) => {
  const classMatch = /^\[class\*="([^"]+)"\]$/.exec(selector)
  if (classMatch) return element.className.includes(classMatch[1])
  const testIdMatch = /^\[data-testid="([^"]+)"\]$/.exec(selector)
  if (testIdMatch) return element.getAttribute('data-testid') === testIdMatch[1]
  const styleMatch = /^style\[([^\]]+)\]$/.exec(selector)
  if (styleMatch) return element.tagName === 'STYLE' && element.attributes.has(styleMatch[1])
  return false
}

const walkDom = (root, selector, firstOnly) => {
  const found = []
  const visit = (element) => {
    if (firstOnly && found.length > 0) return
    if (element !== root && matchSelector(element, selector)) found.push(element)
    for (const child of element.children) visit(child)
  }
  visit(root)
  return firstOnly ? found[0] ?? null : found
}

const makeFakeDocument = (lang = 'en-US') => {
  const doc = {
    documentElement: { lang },
    head: null,
    body: null,
    defaultView: {
      innerWidth: 1280,
      innerHeight: 900,
      addEventListener() {},
      removeEventListener() {},
    },
    createElement(tag) {
      return new MiniElement(tag, doc)
    },
    getElementById() {
      return null
    },
    querySelector(selector) {
      return walkDom(doc.head, selector, true) ?? walkDom(doc.body, selector, true)
    },
    querySelectorAll(selector) {
      return [...walkDom(doc.head, selector, false), ...walkDom(doc.body, selector, false)]
    },
    addEventListener() {},
    removeEventListener() {},
  }
  doc.head = new MiniElement('head', doc)
  doc.body = new MiniElement('body', doc)
  const header = new MiniElement('div', doc)
  header.className = 'sectionHeader'
  const actions = new MiniElement('div', doc)
  actions.className = 'headerActions'
  actions.rect = { left: 400, top: 20, right: 428, bottom: 48, width: 28, height: 28 }
  header.appendChild(actions)
  doc.body.appendChild(header)
  return doc
}

/**
 * Simulate DSH 0.3.0-rc.1 strict LocaleRuntime: registering an already-present
 * `(namespace, language)` entry throws unless it was disposed first.
 */
const makeStrictLocaleRuntime = ({ initialLocale = 'en-US', sharedStore = new Map(), rejectLanguages = new Set() } = {}) => {
  let active = initialLocale
  const listeners = new Set()
  let registerCalls = 0
  let subscribeCalls = 0
  let unsubscribeCalls = 0

  const service = {
    getSnapshot() {
      return { active }
    },
    register(namespace, entries) {
      registerCalls += 1
      const pairs = Object.entries(entries)
      for (const [language] of pairs) {
        const key = `${namespace}:${language}`
        if (rejectLanguages.has(language)) {
          throw new Error(`LocaleRuntime rejected tag ${language}`)
        }
        if (sharedStore.has(key)) {
          throw new Error(`LocaleRuntime already has locale ${key}`)
        }
      }
      const added = []
      for (const [language, dict] of pairs) {
        const key = `${namespace}:${language}`
        sharedStore.set(key, dict)
        added.push(key)
      }
      return () => {
        for (const key of added) sharedStore.delete(key)
      }
    },
    subscribe(listener) {
      subscribeCalls += 1
      listeners.add(listener)
      return () => {
        unsubscribeCalls += 1
        listeners.delete(listener)
      }
    },
  }

  return {
    service,
    store: sharedStore,
    setLocale(next) {
      active = next
      for (const listener of [...listeners]) listener()
    },
    emitWithoutChange() {
      for (const listener of [...listeners]) listener()
    },
    stats() {
      return {
        registerCalls,
        subscribeCalls,
        unsubscribeCalls,
        activeListeners: listeners.size,
      }
    },
  }
}

const loadBundledClient = async ({ warnings = [], doc = null } = {}) => {
  const bundleSource = await readFile(join(repoRoot, 'lib', 'client.js'), 'utf8')
  let factory = null
  const sandbox = {
    window: {
      __ModuleLoader__: {
        load(entry) {
          factory = entry.factory
        },
      },
    },
    console: {
      warn: (...args) => warnings.push(args.join(' ')),
      log() {},
      error() {},
    },
    setTimeout,
    clearTimeout,
    URL,
    Intl,
    AbortController,
    ...(doc ? { document: doc } : {}),
  }
  sandbox.globalThis = sandbox
  vm.runInNewContext(bundleSource, sandbox, { filename: 'lib/client.js' })
  // Deliberately pass a plain `require` with NO `.async` property (Maksim 0.2.2-rc.5 host).
  const fakeRequire = (id) => {
    if (id === 'react') {
      return {
        createElement: () => null,
        Fragment: Symbol('Fragment'),
        Component: class {},
        forwardRef: (fn) => fn,
        memo: (fn) => fn,
        useCallback: (fn) => fn,
        useEffect: () => {},
        useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
        useSyncExternalStore: (_sub, getSnap) => getSnap(),
      }
    }
    if (id === 'react/jsx-runtime') return { jsx: () => null, jsxs: () => null, Fragment: Symbol('Fragment') }
    return {}
  }
  assert.equal('async' in fakeRequire, false, 'fakeRequire must not expose require.async')
  return { bundleSource, client: factory(fakeRequire), sandbox }
}

test('all 19 locales resolve synchronously with full dictionaries and zero require.async in lib/client.js', async (t) => {
  assert.equal(ALL_LANGUAGES.length, 19)
  assert.equal('meta' in en, false, 'runtime en dictionary must omit meta')
  assert.equal(Object.keys(en).length, FULL_KEY_COUNT)
  assert.ok(FULL_KEY_COUNT >= 623)
  const referenceKeys = Object.keys(en).sort()

  for (const lang of ALL_LANGUAGES) {
    assert.equal(needsLazyDictionary(lang), false, `${lang} must not need lazy loading`)
    assert.equal(await loadLazyDictionary(lang), null, `${lang} lazy loader is a no-op`)
    const dict = dictionaryFor(lang)
    assert.equal('meta' in dict, false, `${lang} runtime dictionary must omit meta`)
    assert.equal(Object.keys(dict).length, FULL_KEY_COUNT, `${lang} must have all ${FULL_KEY_COUNT} keys`)
    assert.deepEqual(Object.keys(dict).sort(), referenceKeys, `${lang} key set must match en`)
  }
  assert.equal(dictionaryFor('ru'), ru)
  assert.equal(dictionaryFor('ja'), ja)
  assert.equal(dictionaryFor('ar'), ar)
  assert.equal(dictionaryFor('zh-Hant'), zhHant)

  // Real lib/client.js loaded in vm WITHOUT require.async (Maksim 0.2.2-rc.5 scenario).
  const doc = makeFakeDocument('en-US')
  const { bundleSource, client } = await loadBundledClient({ doc })
  assert.doesNotMatch(bundleSource, /\brequire\.async\b/, 'lib/client.js must contain zero require.async calls')

  const hostLocale = makeStrictLocaleRuntime({ initialLocale: 'ru-RU' })
  const disposers = []
  const ctx = {
    slots: {
      register: () => () => {},
      inject: () => () => {},
    },
    get(name) {
      if (name === 'dshVersion') return '0.2.2-rc.5'
      if (name === 'locale') return hostLocale.service
      if (name === 'sessions') return { list: { getSnapshot: () => ({ ids: [], byId: {} }) } }
      return undefined
    },
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') disposers.push(dispose)
      return dispose
    },
  }

  client.apply(ctx)
  t.after(() => {
    for (const dispose of disposers) dispose()
  })

  // Every one of the 19 languages was synchronously registered with all UI keys (meta stripped).
  assert.equal(hostLocale.store.size, 19)
  for (const lang of ALL_LANGUAGES) {
    const registered = hostLocale.store.get(`${LOCALE_NS}:${lang}`)
    assert.ok(registered, `bundle must synchronously register ${lang}`)
    assert.equal('meta' in registered, false, `bundled ${lang} must omit meta`)
    assert.equal(Object.keys(registered).length, FULL_KEY_COUNT, `bundled ${lang} must have all ${FULL_KEY_COUNT} UI keys`)
  }

  // Workspace toggle starts in Russian (not English fallback) and updates in place on language switch!
  const toggleBtn = doc.querySelector('[data-testid="session-groups-workspace-toggle"]')
  assert.ok(toggleBtn, 'workspace toggle button mounted in fake document')
  assert.equal(toggleBtn.getAttribute('aria-label'), ru['footer.toGroups'])
  assert.equal(toggleBtn.title, ru['footer.toGroups'])

  hostLocale.setLocale('ja-JP')
  assert.equal(toggleBtn.getAttribute('aria-label'), ja['footer.toGroups'])

  hostLocale.setLocale('ar-EG')
  assert.equal(toggleBtn.getAttribute('aria-label'), ar['footer.toGroups'])

  hostLocale.setLocale('zh-TW')
  assert.equal(toggleBtn.getAttribute('aria-label'), zhHant['footer.toGroups'])
})

test('strict DSH 0.3.0-rc.1 LocaleRuntime registration handles reload without conflict and falls back per-language on rejection', () => {
  const sharedStore = new Map()
  const hostA = makeStrictLocaleRuntime({ initialLocale: 'ru-RU', sharedStore })
  const hostB = makeStrictLocaleRuntime({ initialLocale: 'ja-JP', sharedStore })

  let injectCb = null
  let injectDisposed = 0
  let currentService = hostA.service
  const ctx = {
    get: (name) => (name === 'locale' ? currentService : undefined),
    inject(deps, fn) {
      assert.deepEqual(deps, ['locale'])
      injectCb = fn
      return {
        dispose() {
          injectDisposed += 1
        },
      }
    },
  }
  const store = createStore({ storage: null })
  const runtime = createLocaleRuntime({ ctx, store })

  // Initial registration registers all 19 languages cleanly in one batch.
  assert.equal(sharedStore.size, 19)
  assert.equal(hostA.stats().registerCalls, 1)
  assert.equal(runtime.t('view.title'), ru['view.title'])

  // Reloading locale service sharing the same strict backing store disposes old registrations first -> zero conflict.
  currentService = hostB.service
  injectCb({ get: (name) => (name === 'locale' ? hostB.service : undefined) })
  assert.equal(sharedStore.size, 19)
  assert.equal(hostA.stats().unsubscribeCalls, 1)
  assert.equal(hostB.stats().registerCalls, 1)
  assert.equal(runtime.t('view.title'), ja['view.title'])

  runtime.dispose()
  assert.equal(sharedStore.size, 0, 'dispose must clear all registered dictionaries')
  assert.equal(injectDisposed, 1)

  // Partial batch rejection: host rejects `'zh-Hant'` -> automatic per-language fallback registers remaining 18.
  const partialStore = new Map()
  const rejectingHost = makeStrictLocaleRuntime({
    initialLocale: 'ru-RU',
    sharedStore: partialStore,
    rejectLanguages: new Set(['zh-Hant']),
  })
  const cleanup = registerLocaleDictionaries(rejectingHost.service, LOCALE_NS, dictionaries)
  assert.equal(partialStore.size, 18, 'remaining 18 languages must still register')
  assert.equal(partialStore.has(`${LOCALE_NS}:zh-Hant`), false)
  assert.equal(partialStore.has(`${LOCALE_NS}:ru`), true)
  assert.equal(partialStore.has(`${LOCALE_NS}:ja`), true)
  assert.equal(partialStore.has(`${LOCALE_NS}:ar`), true)
  // Cleanup is idempotent and releases all 18 entries.
  cleanup()
  assert.equal(partialStore.size, 0)
  cleanup()
  assert.equal(partialStore.size, 0)
})

test('ctx.inject(["locale"]) handles delayed readiness, hot reload, and deduplicates synchronous service', () => {
  let injectCb = null
  let forkDisposed = 0
  const hostA = makeStrictLocaleRuntime({ initialLocale: 'ja-JP' })
  const hostB = makeStrictLocaleRuntime({ initialLocale: 'ar-EG' })

  // 1. Delayed readiness: locale service absent at mount, injected later.
  const store = createStore({ storage: null })
  const revisions = []
  store.subscribe(() => revisions.push(store.getSnapshot().localeRevision))

  const delayedCtx = {
    get: () => undefined,
    inject(deps, fn) {
      assert.deepEqual(deps, ['locale'])
      injectCb = fn
      return () => {
        forkDisposed += 1
      }
    },
  }

  withGlobals({ document: { documentElement: { lang: 'en-US' } }, MutationObserver: undefined }, () => {
    const runtime = createLocaleRuntime({ ctx: delayedCtx, store })
    assert.equal(runtime.localeId(), 'en-US')
    assert.equal(runtime.t('view.title'), en['view.title'])
    assert.equal(revisions.length, 0)

    // Delayed attach fires with hostA (ja-JP).
    injectCb({ locale: hostA.service })
    assert.equal(runtime.localeId(), 'ja-JP')
    assert.equal(runtime.t('view.title'), ja['view.title'])
    assert.equal(runtime.direction(), 'ltr')
    assert.equal(revisions.length, 1)
    assert.equal(hostA.stats().registerCalls, 1)
    assert.equal(hostA.stats().subscribeCalls, 1)

    // Hot reload replaces hostA with hostB (ar-EG).
    injectCb({ get: (name) => (name === 'locale' ? hostB.service : undefined) })
    assert.equal(hostA.stats().unsubscribeCalls, 1)
    assert.equal(hostA.store.size, 0)
    assert.equal(hostB.store.size, 19)
    assert.equal(runtime.localeId(), 'ar-EG')
    assert.equal(runtime.direction(), 'rtl')
    assert.equal(runtime.t('view.title'), ar['view.title'])
    assert.equal(revisions.length, 2)

    // Old hostA notifications are ignored after reload.
    hostA.setLocale('ru-RU')
    assert.equal(revisions.length, 2)
    assert.equal(runtime.localeId(), 'ar-EG')

    runtime.dispose()
    assert.equal(forkDisposed, 1)
  })

  // 2. Deduplication: synchronous ctx.get('locale') + immediate/later ctx.inject with the SAME instance attaches once.
  const hostSync = makeStrictLocaleRuntime({ initialLocale: 'ru-RU' })
  let syncInjectCb = null
  const syncCtx = {
    get: (name) => (name === 'locale' ? hostSync.service : undefined),
    inject(_deps, fn) {
      syncInjectCb = fn
      fn({ get: (name) => (name === 'locale' ? hostSync.service : undefined) })
      return () => {}
    },
  }
  const attached = []
  const disposeAttach = attachLocaleService(syncCtx, (service) => attached.push(service))
  syncInjectCb({ locale: hostSync.service })
  assert.equal(attached.length, 1)
  assert.equal(attached[0], hostSync.service)
  disposeAttach()
})

test('locale plugin hot-unload triggers onDetach, cleans handles, and falls back to <html lang>', () => {
  const hostLocale = makeStrictLocaleRuntime({ initialLocale: 'ar-EG' })
  const documentElement = { lang: 'ja-JP' }
  const store = createStore({ storage: null })
  const revisions = []
  store.subscribe(() => revisions.push(store.getSnapshot().localeRevision ?? 0))

  let injectCb = null
  const effectCleanups = []
  const ctx = {
    get: () => undefined,
    inject(_deps, fn) {
      injectCb = fn
      return () => {}
    },
  }

  withGlobals({ document: { documentElement } }, () => {
    const runtime = createLocaleRuntime({ ctx, store })
    assert.equal(runtime.localeId(), 'ja-JP')
    assert.equal(runtime.t('view.title'), ja['view.title'])

    // Attach host locale service with Cordis-style `localeCtx.effect`.
    injectCb({
      get: (name) => (name === 'locale' ? hostLocale.service : undefined),
      effect: (setup) => {
        const cleanup = setup()
        if (typeof cleanup === 'function') effectCleanups.push(cleanup)
      },
    })
    assert.equal(runtime.localeId(), 'ar-EG')
    assert.equal(runtime.direction(), 'rtl')
    assert.equal(hostLocale.store.size, 19)
    assert.equal(effectCleanups.length, 1)
    const revisionsBeforeUnload = revisions.length

    // Simulate host hot-unloading the `locale` plugin.
    effectCleanups[0]()
    assert.equal(hostLocale.stats().unsubscribeCalls, 1)
    assert.equal(hostLocale.store.size, 0)
    assert.equal(runtime.getLocaleSnapshot(), null)
    assert.equal(runtime.localeId(), 'ja-JP')
    assert.equal(runtime.direction(), 'ltr')
    assert.equal(runtime.t('view.title'), ja['view.title'])
    assert.equal(revisions.length, revisionsBeforeUnload + 1)

    // Subsequent notifications from the unloaded service are ignored.
    hostLocale.setLocale('ru-RU')
    assert.equal(runtime.localeId(), 'ja-JP')
    assert.equal(revisions.length, revisionsBeforeUnload + 1)

    // Re-mounting the locale plugin later cleanly re-attaches.
    const hostReloaded = makeStrictLocaleRuntime({ initialLocale: 'ru-RU' })
    injectCb({
      get: (name) => (name === 'locale' ? hostReloaded.service : undefined),
      effect: (setup) => {
        const cleanup = setup()
        if (typeof cleanup === 'function') effectCleanups.push(cleanup)
      },
    })
    assert.equal(runtime.localeId(), 'ru-RU')
    assert.equal(runtime.t('view.title'), ru['view.title'])
    runtime.dispose()
  })
})

test('<html lang> MutationObserver dispatches locale-changed with deduplication and stops after dispose', () => {
  const observers = []
  class FakeMutationObserver {
    constructor(callback) {
      this.callback = callback
      this.observed = null
      this.disconnected = false
      observers.push(this)
    }
    observe(target, options) {
      this.observed = { target, options }
    }
    disconnect() {
      this.disconnected = true
    }
    trigger() {
      if (!this.disconnected) this.callback([])
    }
  }

  const documentElement = { lang: 'en-US' }
  const store = createStore({ storage: null })
  let dispatches = 0
  store.subscribe(() => {
    dispatches += 1
  })

  const hostLocale = makeStrictLocaleRuntime({ initialLocale: 'en-US' })
  let injectCb = null
  const ctx = {
    get: () => undefined,
    inject(_deps, fn) {
      injectCb = fn
      return () => {}
    },
  }

  withGlobals({ document: { documentElement }, MutationObserver: FakeMutationObserver }, () => {
    const runtime = createLocaleRuntime({ ctx, store })
    assert.equal(observers.length, 1)
    assert.equal(observers[0].observed.target, documentElement)
    assert.deepEqual(observers[0].observed.options, { attributes: true, attributeFilter: ['lang'] })

    // Change <html lang> to ru-RU -> dispatches once.
    documentElement.lang = 'ru-RU'
    observers[0].trigger()
    assert.equal(dispatches, 1)
    assert.equal(runtime.t('view.title'), ru['view.title'])

    // Trigger with equivalent normalized locale ('ru_ru') -> deduplicated, no extra dispatch.
    documentElement.lang = 'ru_ru'
    observers[0].trigger()
    assert.equal(dispatches, 1)

    // Change to Arabic -> dispatches and updates direction to RTL.
    documentElement.lang = 'ar'
    observers[0].trigger()
    assert.equal(dispatches, 2)
    assert.equal(runtime.direction(), 'rtl')
    assert.equal(runtime.t('view.title'), ar['view.title'])

    // Attach host service, then dispose and verify ALL callbacks become no-ops.
    injectCb({ locale: hostLocale.service })
    const dispatchesBeforeDispose = dispatches
    runtime.dispose()
    assert.equal(observers[0].disconnected, true)
    assert.equal(hostLocale.store.size, 0)
    assert.equal(hostLocale.stats().activeListeners, 0)

    // Late callbacks after dispose must be completely ignored.
    documentElement.lang = 'ja-JP'
    observers[0].callback([])
    hostLocale.setLocale('ja-JP')
    injectCb({ locale: makeStrictLocaleRuntime({ initialLocale: 'ja-JP' }).service })
    assert.equal(dispatches, dispatchesBeforeDispose)
    assert.equal(runtime.getLocaleSnapshot(), null)
  })
})

test('locale-id supports raw string and multi-key object snapshots plus REGION_SCRIPTS without Intl.Locale.maximize', () => {
  // Raw string & object snapshot fields with priority: active > id > locale > language > current.
  assert.equal(resolveLocaleId(() => 'ru-RU', () => 'en'), 'ru-RU')
  assert.equal(resolveLocaleId(() => 'zh-TW', () => 'en'), 'zh-TW')
  assert.equal(resolveLocaleId(() => ({ active: 'ja', id: 'ko', locale: 'de', language: 'fr', current: 'es' }), () => 'en'), 'ja')
  assert.equal(resolveLocaleId(() => ({ id: 'ko', locale: 'de', language: 'fr', current: 'es' }), () => 'en'), 'ko')
  assert.equal(resolveLocaleId(() => ({ locale: 'de', language: 'fr', current: 'es' }), () => 'en'), 'de')
  assert.equal(resolveLocaleId(() => ({ language: 'fr', current: 'es' }), () => 'en'), 'fr')
  assert.equal(resolveLocaleId(() => ({ current: 'es' }), () => 'en'), 'es')
  assert.equal(resolveLocaleId(() => ({ locale: '   ' }), () => 'vi-VN'), 'vi-VN')

  // Adapter port helpers handle resolve/read/subscribe edge cases cleanly.
  const directService = { getLocale: () => 'pl-PL' }
  assert.equal(resolveLocaleService({ locale: directService }), directService)
  assert.equal(readLocaleSnapshot(directService), 'pl-PL')
  assert.equal(resolveLocaleService(null), null)
  assert.equal(subscribeLocaleService(null, () => {})(), undefined)

  // Disable Intl.Locale.prototype.maximize so REGION_SCRIPTS fallback is genuinely exercised.
  const originalMaximize = Intl.Locale.prototype.maximize
  Intl.Locale.prototype.maximize = undefined
  try {
    for (const tag of ['zh-TW', 'zh_Hant_TW', 'zh-HK', 'zh-MO']) {
      const candidates = localeCandidates(tag)
      assert.ok(candidates.includes('zh-hant'), `${tag} must include zh-hant via REGION_SCRIPTS (got ${candidates.join(', ')})`)
      assert.equal(dictionaryFor(tag), zhHant, `${tag} must select zh-Hant dictionary`)
    }
    assert.equal(dictionaryFor('zh-CN'), zh)
    assert.equal(dictionaryFor('zh-SG'), zh)
  } finally {
    Intl.Locale.prototype.maximize = originalMaximize
  }
})

test('plugin.js resets mounted/ctxRef on unsupported-version early return and after unmount teardown', async (t) => {
  const warnings = []
  const { client } = await loadBundledClient({ warnings })

  const makeCtx = (dshVersion, localeRuntime, effects, disposers) => ({
    slots: {
      register: () => () => {},
      inject: () => () => {},
    },
    get(name) {
      if (name === 'dshVersion') return dshVersion
      if (name === 'locale') return localeRuntime?.service
      if (name === 'sessions') return { list: { getSnapshot: () => ({ ids: [], byId: {} }) } }
      return undefined
    },
    effect(fn, label) {
      effects.push(label)
      const dispose = fn()
      if (typeof dispose === 'function') disposers.push(dispose)
      return dispose
    },
  })

  // 1. Unsupported 0.4.0 warns and returns early WITHOUT permanently wedging `mounted`.
  const effects1 = []
  const disposers1 = []
  client.apply(makeCtx('0.4.0', null, effects1, disposers1))
  assert.deepEqual(effects1, [])
  assert.equal(warnings.some((line) => line.includes('unsupported DSH runtime version 0.4.0')), true)

  // 2. Mounting the SAME plugin instance with a supported version now succeeds.
  const hostA = makeStrictLocaleRuntime({ initialLocale: 'ru-RU' })
  const effects2 = []
  const disposers2 = []
  client.apply(makeCtx('0.3.0-rc.1', hostA, effects2, disposers2))
  assert.equal(effects2.includes('dsh-session-grove: lifecycle'), true)
  assert.equal(hostA.store.size, 19)

  // 3. Unmounting runs teardownRoot (disposing localeRuntime and resetting mounted/ctxRef).
  for (const dispose of disposers2) dispose()
  assert.equal(hostA.store.size, 0)
  assert.equal(hostA.stats().activeListeners, 0)

  // 4. Remounting the SAME plugin instance succeeds cleanly with a new locale service.
  const hostB = makeStrictLocaleRuntime({ initialLocale: 'ja-JP' })
  const effects3 = []
  const disposers3 = []
  client.apply(makeCtx('0.3.0-rc.1', hostB, effects3, disposers3))
  t.after(() => {
    for (const dispose of disposers3) dispose()
  })
  assert.equal(effects3.includes('dsh-session-grove: lifecycle'), true)
  assert.equal(hostB.store.size, 19)
})

test('workspace-toggle.setCopy updates button and hint DOM nodes in place and workspaceChrome syncs copy', () => {
  // No-DOM fallback handle exposes safe no-op setCopy.
  const noopHandle = installWorkspaceToggle({ doc: null })
  assert.equal(typeof noopHandle.setCopy, 'function')
  assert.doesNotThrow(() => noopHandle.setCopy({ label: 'x', hint: { title: 'y' } }))

  const doc = makeFakeDocument('en-US')
  const controller = installWorkspaceToggle({
    doc,
    label: 'Switch to groups',
    hint: {
      title: 'Free Groups is ready',
      body: 'Original body',
      primary: 'Take a look',
      dismiss: 'Later',
      docsUrl: 'https://example.test/en',
      docsLabel: 'Docs',
    },
  })

  const button = doc.querySelector('[data-testid="session-groups-workspace-toggle"]')
  const hintEl = doc.querySelector('[data-testid="session-groups-workspace-entry-hint"]')
  const primary = doc.querySelector('[data-testid="session-groups-workspace-entry-hint-primary"]')
  const dismiss = doc.querySelector('[data-testid="session-groups-workspace-entry-hint-dismiss"]')
  const docs = doc.querySelector('[data-testid="session-groups-workspace-entry-hint-docs"]')

  controller.setCopy({
    label: 'Переключить на группы',
    hint: {
      title: 'Группы готовы',
      body: 'Новое описание',
      primary: 'Посмотреть',
      dismiss: 'Позже',
      docsUrl: 'https://example.test/ru',
      docsLabel: 'Документация',
    },
  })

  // Exact same DOM nodes updated in place (not recreated).
  assert.equal(doc.querySelector('[data-testid="session-groups-workspace-toggle"]'), button)
  assert.equal(doc.querySelector('[data-testid="session-groups-workspace-entry-hint"]'), hintEl)
  assert.equal(button.getAttribute('aria-label'), 'Переключить на группы')
  assert.equal(button.title, 'Переключить на группы')
  assert.equal(hintEl.children[0].textContent, 'Группы готовы')
  assert.equal(hintEl.children[1].textContent, 'Новое описание')
  assert.equal(primary.textContent, 'Посмотреть')
  assert.equal(dismiss.textContent, 'Позже')
  assert.equal(docs.textContent, 'Документация')
  assert.equal(docs.getAttribute('href'), 'https://example.test/ru')
  controller.dispose()

  // createWorkspaceChrome forwards updated copy via toggle.setCopy on subsequent sync().
  let label = 'Switch to groups'
  let hintTitle = 'Ready'
  const copyUpdates = []
  const chrome = createWorkspaceChrome({
    getMode: () => 'workspace',
    getLabel: () => label,
    getHint: () => ({ title: hintTitle }),
    syncSidebarWidth: () => true,
    isMounted: () => true,
    installToggle: () => ({
      update: () => {},
      setCopy: (copy) => copyUpdates.push(copy),
      dispose: () => {},
    }),
  })
  chrome.sync()
  label = 'グループへ切替'
  hintTitle = '準備完了'
  chrome.sync()
  assert.deepEqual(copyUpdates, [{ label: 'グループへ切替', hint: { title: '準備完了' } }])
  chrome.dispose()
})

test('static leak guard: src/client accesses host locale service only via src/adapters/client-locale-port.js', async () => {
  const clientFiles = await walkJs(join(repoRoot, 'src', 'client'))
  assert.ok(clientFiles.length >= 30)
  const forbidden = [
    /\bctx\??\.get\??\.\s*\(\s*['"]locale['"]\s*\)/,
    /\bctx\.get\s*\(\s*['"]locale['"]\s*\)/,
    /\bctx\??\.locale\b/,
    /\bctx\??\.inject\??\.\s*\(\s*\[\s*['"]locale['"]/,
    /\bctx\.inject\s*\(\s*\[\s*['"]locale['"]/,
  ]
  for (const file of clientFiles) {
    const source = await readFile(file, 'utf8')
    const rel = relative(repoRoot, file).replace(/\\/g, '/')
    for (const pattern of forbidden) {
      assert.equal(
        pattern.test(source),
        false,
        `${rel} must access host locale service through src/adapters/client-locale-port.js (matched ${pattern})`,
      )
    }
  }
})
