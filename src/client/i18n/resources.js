/**
 * Packaged locale resources and the dictionary registry.
 *
 * This module is the only place that imports `locale/*.json`; resolution,
 * plural formatting and host registration consume the exported dictionaries.
 */

/** Locale namespace owned by this plugin. */
export const LOCALE_NS = 'dsh-session-grove'

import rawZh from '../../../locale/zh.json' with { type: 'json' }
import rawEn from '../../../locale/en.json' with { type: 'json' }
import rawJa from '../../../locale/ja.json' with { type: 'json' }
import rawKo from '../../../locale/ko.json' with { type: 'json' }
import rawDe from '../../../locale/de.json' with { type: 'json' }
import rawFr from '../../../locale/fr.json' with { type: 'json' }
import rawEs from '../../../locale/es.json' with { type: 'json' }
import rawPt from '../../../locale/pt.json' with { type: 'json' }
import rawIt from '../../../locale/it.json' with { type: 'json' }
import rawNl from '../../../locale/nl.json' with { type: 'json' }
import rawPl from '../../../locale/pl.json' with { type: 'json' }
import rawTr from '../../../locale/tr.json' with { type: 'json' }
import rawVi from '../../../locale/vi.json' with { type: 'json' }
import rawTh from '../../../locale/th.json' with { type: 'json' }
import rawId from '../../../locale/id.json' with { type: 'json' }
import rawRu from '../../../locale/ru.json' with { type: 'json' }
import rawHi from '../../../locale/hi.json' with { type: 'json' }
import rawAr from '../../../locale/ar.json' with { type: 'json' }
import rawZhHant from '../../../locale/zh-Hant.json' with { type: 'json' }

/**
 * Strip DSH plugin metadata (`meta: { title, description, detail }`) from raw
 * locale JSON files so runtime client dictionaries contain only UI entries.
 */
const stripMeta = (raw) => {
  const clean = {}
  for (const [key, value] of Object.entries(raw)) {
    if (key === 'meta') continue
    clean[key] = value
  }
  return Object.freeze(clean)
}

export const zh = stripMeta(rawZh)
export const en = stripMeta(rawEn)
export const ja = stripMeta(rawJa)
export const ko = stripMeta(rawKo)
export const de = stripMeta(rawDe)
export const fr = stripMeta(rawFr)
export const es = stripMeta(rawEs)
export const pt = stripMeta(rawPt)
export const it = stripMeta(rawIt)
export const nl = stripMeta(rawNl)
export const pl = stripMeta(rawPl)
export const tr = stripMeta(rawTr)
export const vi = stripMeta(rawVi)
export const th = stripMeta(rawTh)
export const id = stripMeta(rawId)
export const ru = stripMeta(rawRu)
export const hi = stripMeta(rawHi)
export const ar = stripMeta(rawAr)
export const zhHant = stripMeta(rawZhHant)

/** Language used whenever the active locale has no packaged dictionary. */
export const FALLBACK_LANGUAGE = 'en'

/** Dictionaries keyed by base language, plus the zh-Hant script variant. */
export const dictionaries = Object.freeze({ zh, 'zh-Hant': zhHant, en, ja, ko, de, fr, es, pt, it, nl, pl, tr, vi, th, id, ru, hi, ar })
