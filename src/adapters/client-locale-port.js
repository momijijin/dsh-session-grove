/**
 * Adapter-pure client locale service port.
 *
 * Isolates Cordis / DSH host locale-service discovery, reactive `ctx.inject`,
 * snapshot reads, change subscriptions, and conflict-safe dictionary
 * registration behind one narrow adapter boundary. Never imports `src/client/*`
 * or `node:*` builtins so dependency-direction and browser-bundle invariants
 * hold unconditionally.
 */

const runDisposer = (handle) => {
  try {
    if (typeof handle === 'function') handle()
    else if (typeof handle?.dispose === 'function') handle.dispose()
  } catch {
    /* already disposed */
  }
}

/**
 * Resolve the optional host locale service from a Cordis context.
 * Prefers `ctx.get('locale')` and falls back to `ctx.locale`.
 *
 * @param {object | null | undefined} ctx
 * @returns {object | null}
 */
export const resolveLocaleService = (ctx) => {
  if (!ctx) return null
  try {
    const service = ctx.get?.('locale') ?? null
    if (typeof service === 'object' && service !== null) return service
  } catch {
    /* optional service */
  }
  try {
    return typeof ctx.locale === 'object' && ctx.locale !== null ? ctx.locale : null
  } catch {
    return null
  }
}

/**
 * Safely read the active locale snapshot from a host locale service.
 *
 * @param {object | null | undefined} localeService
 * @returns {unknown}
 */
export const readLocaleSnapshot = (localeService) => {
  try {
    return localeService?.getSnapshot?.() ?? localeService?.getLocale?.() ?? null
  } catch {
    return null
  }
}

/**
 * Reactively attach to the host `locale` service.
 *
 * When `ctx.inject` is available, listens for late-bound or reloaded `locale`
 * services while also checking for an already-mounted synchronous instance.
 * Deduplicates by service object identity so the same instance is never
 * attached twice. When the host hot-unloads the injected `locale` service,
 * `localeCtx.effect` triggers `onDetach` for that specific instance.
 *
 * @param {object | null | undefined} ctx
 * @param {(service: object) => void} onAttach
 * @param {(service: object) => void} [onDetach]
 * @returns {() => void} idempotent disposer for the inject fork
 */
export const attachLocaleService = (ctx, onAttach, onDetach) => {
  if (typeof onAttach !== 'function') return () => {}
  let disposed = false
  let lastService = null
  const notify = (service) => {
    if (disposed || service === null || service === lastService) return
    lastService = service
    onAttach(service)
  }

  let injectHandle = null
  if (typeof ctx?.inject === 'function') {
    try {
      injectHandle = ctx.inject(['locale'], (localeCtx) => {
        const service = resolveLocaleService(localeCtx) ?? resolveLocaleService(ctx)
        notify(service)
        if (service !== null && typeof localeCtx?.effect === 'function') {
          try {
            localeCtx.effect(() => () => {
              if (disposed) return
              if (lastService === service) {
                lastService = null
                onDetach?.(service)
              }
            })
          } catch {
            /* effect hook unavailable */
          }
        }
      })
    } catch {
      /* fallback to synchronous lookup */
    }
  }
  notify(resolveLocaleService(ctx))

  return () => {
    if (disposed) return
    disposed = true
    lastService = null
    runDisposer(injectHandle)
    injectHandle = null
  }
}

/**
 * Safely subscribe to host locale change notifications.
 *
 * @param {object | null | undefined} localeService
 * @param {() => void} listener
 * @returns {() => void} idempotent unsubscribe function
 */
export const subscribeLocaleService = (localeService, listener) => {
  if (typeof localeService?.subscribe !== 'function' || typeof listener !== 'function') {
    return () => {}
  }
  let active = true
  let handle = null
  try {
    handle = localeService.subscribe(() => {
      if (active) listener()
    })
  } catch {
    return () => {}
  }
  return () => {
    if (!active) return
    active = false
    runDisposer(handle)
    handle = null
  }
}

/**
 * Register a map of locale dictionaries with the host locale service.
 *
 * Attempts a single batch `register(namespace, dictionaries)` first. If a host
 * rejects the batch (for example due to an already-registered key or strict
 * tag validation), automatically falls back to per-language registration so
 * one rejected entry never blocks the remaining languages.
 *
 * @param {object | null | undefined} localeService
 * @param {string} namespace
 * @param {Record<string, object>} dictionaries
 * @returns {() => void} idempotent cleanup function disposing all registrations
 */
export const registerLocaleDictionaries = (localeService, namespace, dictionaries) => {
  if (typeof localeService?.register !== 'function' || !dictionaries || typeof dictionaries !== 'object') {
    return () => {}
  }
  const disposers = []
  let batchSucceeded = false
  try {
    const handle = localeService.register(namespace, { ...dictionaries })
    if (handle) disposers.push(handle)
    batchSucceeded = true
  } catch {
    /* fall back to per-language registration below */
  }
  if (!batchSucceeded) {
    for (const [language, dictionary] of Object.entries(dictionaries)) {
      if (dictionary == null) continue
      try {
        const handle = localeService.register(namespace, { [language]: dictionary })
        if (handle) disposers.push(handle)
      } catch {
        /* skip rejected language without blocking the rest */
      }
    }
  }

  let disposed = false
  return () => {
    if (disposed) return
    disposed = true
    while (disposers.length > 0) runDisposer(disposers.pop())
  }
}
