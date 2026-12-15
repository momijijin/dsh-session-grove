/**
 * Dictionary selection + translator construction.
 *
 * This is the public i18n entry point; keep the UI-facing surface as
 * `t(key, params)` and leave resource loading, id resolution and plural
 * assembly in their own modules.
 */
import { FALLBACK_LANGUAGE, dictionaries } from './resources.js'
import { detectEnvironmentLocale, localeCandidates, normalizeLocaleId, resolveLocaleId } from './locale-id.js'
import { formatMessage } from './message-format.js'

const DICTIONARY_CACHE_MAX = 32
const registryByLowerId = new Map(Object.entries(dictionaries).filter(([, dictionary]) => dictionary != null).map(([id, dictionary]) => [id.toLowerCase(), dictionary]))
const dictionaryCache = new Map()

/** Register a dictionary loaded at runtime (lazy client chunks). */
export const registerRuntimeDictionary = (language, dictionary) => {
  if (typeof language === 'string' && language !== '' && dictionary != null) {
    registryByLowerId.set(language.toLowerCase(), dictionary)
    dictionaryCache.clear()
  }
}

/** Pick a dictionary for a locale id, falling back to English. */
export const dictionaryFor = (localeId) => {
  const key = normalizeLocaleId(localeId)
  if (dictionaryCache.has(key)) return dictionaryCache.get(key)
  let resolved = registryByLowerId.get(FALLBACK_LANGUAGE) ?? null
  for (const candidate of localeCandidates(key)) {
    const dictionary = registryByLowerId.get(candidate)
    if (dictionary !== undefined) {
      resolved = dictionary
      break
    }
  }
  if (dictionaryCache.size >= DICTIONARY_CACHE_MAX) {
    const oldest = dictionaryCache.keys().next().value
    if (oldest !== undefined) dictionaryCache.delete(oldest)
  }
  dictionaryCache.set(key, resolved)
  return resolved
}

/**
 * Create a translator bound to a host locale snapshot getter.
 * @param {() => ({ active?: string, id?: string } | null | undefined)} [getLocaleSnapshot]
 * @param {() => string} [getEnvironmentLocale]
 */
export const createTranslator = (getLocaleSnapshot, getEnvironmentLocale = detectEnvironmentLocale) => (key, params) => {
  const localeId = resolveLocaleId(getLocaleSnapshot, getEnvironmentLocale)
  return formatMessage(dictionaryFor(localeId), key, params, localeId)
}
