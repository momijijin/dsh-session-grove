/**
 * Host locale-service wiring for the plugin composition root.
 *
 * Binds reactively to the optional host `locale` service through the
 * adapter-pure `client-locale-port`, registers all 19 synchronously bundled
 * dictionaries without key conflicts, observes `<html lang>` as a fallback,
 * and exposes live translator/direction/date helpers for the runtime bridge.
 */
import {
  attachLocaleService,
  readLocaleSnapshot,
  registerLocaleDictionaries,
  subscribeLocaleService,
} from '../adapters/client-locale-port.js'
import {
  createTranslator,
  directionForLocale,
  dictionaries,
  formatDateTime,
  LOCALE_NS,
  normalizeLocaleId,
  resolveLocaleId,
} from './locale.js'

export const createLocaleRuntime = ({ ctx, store }) => {
  let disposed = false
  let activeService = null
  let registrationDisposer = null
  let subscriptionDisposer = null
  let injectDisposer = null
  let langObserver = null

  const getLocaleSnapshot = () => readLocaleSnapshot(activeService)
  const t = createTranslator(getLocaleSnapshot)

  const currentEffectiveLocale = () => {
    try {
      return normalizeLocaleId(resolveLocaleId(getLocaleSnapshot))
    } catch {
      return 'en'
    }
  }

  let lastEffectiveLocale = currentEffectiveLocale()

  const dispatchLocaleChanged = (force = false) => {
    if (disposed) return
    const nextLocale = currentEffectiveLocale()
    if (!force && nextLocale === lastEffectiveLocale) return
    lastEffectiveLocale = nextLocale
    try {
      store?.dispatch('locale-changed')
    } catch {
      /* locale refresh must not break the view */
    }
  }

  const detachService = () => {
    try {
      subscriptionDisposer?.()
    } catch {
      /* already unsubscribed */
    }
    subscriptionDisposer = null
    try {
      registrationDisposer?.()
    } catch {
      /* already disposed */
    }
    registrationDisposer = null
    activeService = null
  }

  const attachService = (service) => {
    if (disposed || !service || service === activeService) return
    detachService()
    activeService = service
    registrationDisposer = registerLocaleDictionaries(service, LOCALE_NS, dictionaries)
    subscriptionDisposer = subscribeLocaleService(service, () => {
      dispatchLocaleChanged(true)
    })
    dispatchLocaleChanged(false)
  }

  const handleDetach = (service) => {
    if (disposed || activeService === null) return
    if (service !== undefined && service !== activeService) return
    detachService()
    dispatchLocaleChanged(true)
  }

  injectDisposer = attachLocaleService(ctx, attachService, handleDetach)

  // Observe `<html lang>` changes as a fallback for hosts that update the
  // document language before or without emitting a locale-service subscription.
  const ObserverCtor = globalThis.document?.defaultView?.MutationObserver ?? globalThis.MutationObserver
  const documentElement = globalThis.document?.documentElement
  if (typeof ObserverCtor === 'function' && documentElement) {
    try {
      langObserver = new ObserverCtor(() => {
        dispatchLocaleChanged(false)
      })
      langObserver.observe(documentElement, { attributes: true, attributeFilter: ['lang'] })
    } catch {
      langObserver = null
    }
  }

  return {
    t,
    getLocaleSnapshot,
    localeId: () => {
      try {
        return resolveLocaleId(getLocaleSnapshot)
      } catch {
        return 'en'
      }
    },
    direction: () => {
      try {
        return directionForLocale(resolveLocaleId(getLocaleSnapshot))
      } catch {
        return 'ltr'
      }
    },
    formatAbsoluteTime: (value) => {
      try {
        return formatDateTime(value, resolveLocaleId(getLocaleSnapshot))
      } catch {
        return null
      }
    },
    dispose: () => {
      if (disposed) return
      disposed = true
      try {
        langObserver?.disconnect?.()
      } catch {
        /* already disconnected */
      }
      langObserver = null
      try {
        injectDisposer?.()
      } catch {
        /* already disposed */
      }
      injectDisposer = null
      detachService()
    },
  }
}
