const itemEdit = ({ sessionId, target, selected, skipped, wasSelected, allowed }) =>
  ({ sessionId, target: target && { ...target }, selected, skipped, wasSelected, allowed })

const groupEdit = ({ ref, name, parentId }) => ({ ref, name, parentId })
const targetKey = (target) => target?.kind === 'new' ? ['new', target.ref] : ['existing', target?.id]
const editKey = (item) => JSON.stringify([
  item.sessionId, targetKey(item.target), item.selected, item.skipped, item.wasSelected, item.allowed,
])
const groupKey = (groups) => JSON.stringify(groups?.map(groupEdit) ?? null)

const copyDraftEdits = ({ items, groups }) => ({
  groups: groups?.map(groupEdit) ?? null,
  items: items.map(itemEdit),
})

const sameDraftEdits = (left, right) => {
  if (left.items.length !== right.items.length || groupKey(left.groups) !== groupKey(right.groups)) return false
  const rightKeys = right.items.map(editKey).sort()
  return left.items.map(editKey).sort().every((key, index) => key === rightKeys[index])
}

const draftEdits = (original, items, groups) => ({
  groups: groupKey(original.groups) === groupKey(groups) ? null : groups.map(groupEdit),
  items: items.map(itemEdit).filter((item, index) => editKey(item) !== editKey(original.items[index])),
})

const isUnchangedItem = (item) =>
  typeof item?.sourceGroupId === 'string' && item.sourceGroupId !== '' &&
  item.target?.kind === 'existing' && item.target.id === item.sourceGroupId

const restoreDraft = (original, edits) => {
  const changes = new Map(edits.items.map((item) => [item.sessionId, item]))
  return {
    groups: (edits.groups ?? original.groups).map(groupEdit),
    items: original.items.map((item) => {
      const change = changes.get(item.sessionId)
      if (!change) return { ...item }
      const next = { ...item, ...change }
      const unchanged = isUnchangedItem(next)
      next.selectable = !unchanged && !next.blocked && (!next.changed || next.allowed) && next.target !== null
      if (unchanged) {
        next.selected = false
        next.pending = false
      } else {
        next.pending = !next.selected && !next.skipped &&
          (next.confidence === 'low' || !next.selectable)
      }
      return next
    }),
  }
}

export { copyDraftEdits, draftEdits, restoreDraft, sameDraftEdits }
