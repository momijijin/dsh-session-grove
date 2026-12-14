/**
 * Pure shared document helpers with zero imports from `model.js` or
 * `archive.js`, preventing circular dependencies between shared modules.
 */

/** Deep-clone a JSON-serializable GroupDoc. */
export const cloneDoc = (doc) => JSON.parse(JSON.stringify(doc))

/**
 * Normalize user/host input to the canonical `#rrggbb` shape. Accepts `#RGB`,
 * `RGB`, `#RRGGBB` and `RRGGBB`; expands the short form and lowercases it.
 * Alpha (`#RGBA`, `#RRGGBBAA`) and every other shape return `null`.
 */
export const normalizeColorHex = (value) => {
  if (typeof value !== 'string') return null
  const raw = value.trim().replace(/^#/, '')
  if (/^[0-9a-fA-F]{3}$/.test(raw)) {
    return `#${raw[0]}${raw[0]}${raw[1]}${raw[1]}${raw[2]}${raw[2]}`.toLowerCase()
  }
  if (/^[0-9a-fA-F]{6}$/.test(raw)) return `#${raw.toLowerCase()}`
  return null
}
