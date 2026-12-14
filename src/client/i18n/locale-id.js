/**
 * Locale id normalization and host/environment resolution.
 *
 * No dictionaries or formatting live here; this module only answers "which
 * locale id is active?" for the translator layer.
 */
import { FALLBACK_LANGUAGE } from './resources.js'

/**
 * Normalize a BCP 47-style locale id for lookups.
 * @param {unknown} localeId
 * @returns {string}
 */
export const normalizeLocaleId = (localeId) => {
  if (typeof localeId !== 'string') return ''
  return localeId.trim().toLowerCase().replaceAll('_', '-')
}

/**
 * Normalize a BCP 47-style locale (`ja-JP`, `zh_Hant_TW`, ...) to its base
 * language. Region/script variants are resolved separately before this base
 * fallback.
 * @param {unknown} localeId
 * @returns {string}
 */
export const baseLanguage = (localeId) => {
  const normalized = normalizeLocaleId(localeId)
  return normalized.split('-')[0] ?? ''
}

const REGION_SCRIPTS = Object.freeze({ tw: 'hant', hk: 'hant', mo: 'hant', cn: 'hans', sg: 'hans', my: 'hans' })
const CANDIDATES_CACHE_MAX = 32
const candidatesCache = new Map()

/**
 * Ordered dictionary candidates for a locale id: exact id, explicit script,
 * maximized script, known region script, then base language. The registry
 * lookup is case-insensitive; this is what makes `zh-TW` select `zh-Hant`
 * while `zh-CN` keeps the Simplified `zh` resource.
 * @param {unknown} localeId
 * @returns {string[]}
 */
export const localeCandidates = (localeId) => {
  const normalized = normalizeLocaleId(localeId)
  if (normalized === '') return []
  const hasMaximize = typeof Intl?.Locale?.prototype?.maximize === 'function'
  const cacheKey = `${hasMaximize ? '1' : '0'}:${normalized}`
  const cached = candidatesCache.get(cacheKey)
  if (cached !== undefined) return cached
  const parts = normalized.split('-')
  const language = parts[0]
  const candidates = [normalized]
  const explicitScript = parts.find((part) => /^[a-z]{4}$/.test(part))
  if (explicitScript) candidates.push(`${language}-${explicitScript}`)
  try {
    const script = new Intl.Locale(normalized).maximize?.().script
    if (script) candidates.push(`${language}-${script.toLowerCase()}`)
  } catch {
    /* Intl.Locale is optional in older hosts */
  }
  const region = parts.slice(1).find((part) => /^[a-z]{2}$/.test(part))
  if (region && REGION_SCRIPTS[region]) candidates.push(`${language}-${REGION_SCRIPTS[region]}`)
  candidates.push(language)
  const resolved = Object.freeze([...new Set(candidates)])
  if (candidatesCache.size >= CANDIDATES_CACHE_MAX) {
    const oldest = candidatesCache.keys().next().value
    if (oldest !== undefined) candidatesCache.delete(oldest)
  }
  candidatesCache.set(cacheKey, resolved)
  return resolved
}

/**
 * Browser language visible to a client plugin. The host locale service keeps
 * `<html lang>` in sync with its active locale; navigator is only a secondary
 * fallback because the browser language can disagree with the DSH UI language.
 * @returns {string} a locale id, or an empty string when no browser hint exists
 */
export const detectEnvironmentLocale = () => {
  try {
    const lang = globalThis.document?.documentElement?.lang
    if (typeof lang === 'string' && lang.trim() !== '') return lang.trim()
  } catch {
    /* no document in tests/host worker */
  }
  try {
    const navigator = globalThis.navigator
    const first = Array.isArray(navigator?.languages) ? navigator.languages[0] : navigator?.language
    if (typeof first === 'string' && first.trim() !== '') return first.trim()
  } catch {
    /* optional browser API */
  }
  return ''
}

/**
 * Extract the locale string from a host snapshot. Accepts either a raw string
 * or an object exposing `active`, `id`, `locale`, `language`, or `current`.
 * @param {unknown} snapshot
 * @returns {unknown}
 */
const extractSnapshotLocale = (snapshot) => {
  if (typeof snapshot === 'string') return snapshot
  if (snapshot === null || typeof snapshot !== 'object') return null
  return snapshot.active ?? snapshot.id ?? snapshot.locale ?? snapshot.language ?? snapshot.current ?? null
}

/**
 * Resolve the active locale from the host snapshot, then the document language,
 * then the browser language. Host snapshots may be a raw string or an object
 * carrying `active`, `id`, `locale`, `language`, or `current`.
 * @param {() => (string | { active?: string, id?: string, locale?: string, language?: string, current?: string } | null | undefined)} [getLocaleSnapshot]
 * @param {() => string} [getEnvironmentLocale]
 * @returns {string}
 */
export const resolveLocaleId = (getLocaleSnapshot, getEnvironmentLocale = detectEnvironmentLocale) => {
  try {
    const active = extractSnapshotLocale(getLocaleSnapshot?.())
    if (typeof active === 'string' && active.trim() !== '') return active.trim()
  } catch {
    /* malformed or unavailable host service */
  }
  try {
    const environment = getEnvironmentLocale?.()
    if (typeof environment === 'string' && environment.trim() !== '') return environment.trim()
  } catch {
    /* optional environment probe */
  }
  return FALLBACK_LANGUAGE
}
