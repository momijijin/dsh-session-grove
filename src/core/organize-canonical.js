// Keep array order: it determines the rendered group and session order.
const sorted = (value) => {
  if (Array.isArray(value)) return value.map(sorted)
  if (value === null || typeof value !== 'object') return value
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, sorted(value[key])]))
}

export const canonicalGroupDoc = (doc) => JSON.stringify(sorted(doc))
