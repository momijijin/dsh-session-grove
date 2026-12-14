/**
 * Locale-aware absolute time formatting.
 *
 * The i18n layer owns `Intl.DateTimeFormat`; UI components receive the already
 * formatted title through the runtime bridge instead of calling locale APIs.
 */
import { normalizeLocaleId } from './locale-id.js'

const DATE_FORMAT_CACHE_MAX = 32
const DATE_FORMAT_OPTIONS = Object.freeze({ dateStyle: 'medium', timeStyle: 'short' })
const dateFormatCache = new Map()

const setBounded = (cache, key, value) => {
  if (cache.size >= DATE_FORMAT_CACHE_MAX) {
    const oldest = cache.keys().next().value
    if (oldest !== undefined) cache.delete(oldest)
  }
  cache.set(key, value)
}

const dateTimeFormatterFor = (locale) => {
  const cached = dateFormatCache.get(locale)
  if (cached !== undefined) return cached
  try {
    const formatter = new Intl.DateTimeFormat(locale, DATE_FORMAT_OPTIONS)
    setBounded(dateFormatCache, locale, formatter)
    return formatter
  } catch {
    const fallbackCached = dateFormatCache.get('en')
    if (fallbackCached !== undefined) {
      setBounded(dateFormatCache, locale, fallbackCached)
      return fallbackCached
    }
    try {
      const formatter = new Intl.DateTimeFormat('en', DATE_FORMAT_OPTIONS)
      setBounded(dateFormatCache, 'en', formatter)
      if (locale !== 'en') setBounded(dateFormatCache, locale, formatter)
      return formatter
    } catch {
      return null
    }
  }
}

/** @param {unknown} value @param {string} [localeId] */
export const formatDateTime = (value, localeId = 'en') => {
  const timestamp = typeof value === 'number' ? value : Date.parse(String(value))
  if (!Number.isFinite(timestamp) || timestamp <= 0) return null
  const locale = normalizeLocaleId(localeId) || 'en'
  const formatter = dateTimeFormatterFor(locale)
  if (!formatter) return new Date(timestamp).toISOString()
  try {
    return formatter.format(new Date(timestamp))
  } catch {
    return new Date(timestamp).toISOString()
  }
}
