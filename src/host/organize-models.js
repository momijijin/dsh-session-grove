/** Model choices for one organize run, separate from the host's chat selection. */
import { serviceOf as resolveService } from '../adapters/dsh-capabilities.js'
import { readLiveState } from '../adapters/dsh-selector.js'

const list = (value) => Array.isArray(value) ? value : []
const text = (value) => typeof value === 'string' && value !== ''
const selectionOf = (value) =>
  text(value?.provider) && text(value?.model)
    ? { provider: value.provider, model: value.model, ...(text(value.reasoningEffort) ? { reasoningEffort: value.reasoningEffort } : {}) }
    : null

const serviceOf = (getService, name) => resolveService(getService, name) ?? null

/** Public display fields only. In particular, provider failure text is not returned. */
const reasoningOf = (reasoning) => {
  const efforts = list(reasoning?.efforts)
    .filter((row) => text(row?.id) && text(row?.name))
    .map(({ id, name }) => ({ id, name }))
  if (efforts.length === 0) return undefined
  const defaultEffort = efforts.some((row) => row.id === reasoning.defaultEffort) ? reasoning.defaultEffort : undefined
  return { efforts, ...(defaultEffort === undefined ? {} : { defaultEffort }) }
}

export const modelInCatalog = (catalog, selection) => list(catalog?.groups)
  .find((group) => group.id === selection?.provider)?.models.find((model) => model.id === selection?.model)

/** Prefer the exact native picker catalog. Earlier hosts can expose the same adapter metadata. */
export const readOrganizeModelCatalog = async (getService) => {
  const controller = serviceOf(getService, 'sessionController')
  let raw
  if (typeof controller?.modelCatalog === 'function') {
    raw = await controller.modelCatalog()
  } else {
    const llm = serviceOf(getService, 'llm')
    if (typeof llm?.listProviders !== 'function' || typeof llm.listModels !== 'function' || typeof llm.resolveModelInfo !== 'function') return null
    const providers = list(llm.listProviders())
    const groups = await Promise.allSettled(providers.map(async ({ id, name }) => ({
      id,
      name,
      models: await Promise.all(list(await llm.listModels(id)).map(async (model) => ({
        ...model,
        reasoning: (await llm.resolveModelInfo(id, model.id)).reasoning,
      }))),
    })))
    raw = {
      default: serviceOf(getService, 'agentDefaultModel')?.currentSelection?.(),
      groups: groups.filter((group) => group.status === 'fulfilled').map((group) => group.value),
    }
  }
  if (!Array.isArray(raw?.groups)) return null
  const groups = raw.groups.filter((row) => text(row?.id)).map((row) => ({
    id: row.id,
    name: text(row.name) ? row.name : row.id,
    models: list(row.models).filter((model) => text(model?.id)).map((model) => {
      const reasoning = reasoningOf(model.reasoning)
      return { id: model.id, name: text(model.name) ? model.name : model.id, ...(reasoning ? { reasoning } : {}) }
    }),
  })).filter((row) => row.models.length > 0)
  return { default: selectionOf(raw.default), groups }
}

/** A stale current selection stays unselected rather than silently routing elsewhere. */
export const preferredOrganizeModel = (getService, catalog, currentSessionId) => {
  let current = null
  if (currentSessionId !== null) {
    try {
      const live = serviceOf(getService, 'sessions')?.get?.(currentSessionId)
      if (live != null) current = selectionOf(readLiveState(getService, live, 'modelSelection')?.next)
    } catch {
      // An unavailable projection is equivalent to no per-session selection.
    }
  }
  const preferred = current ?? catalog.default
  const model = modelInCatalog(catalog, preferred)
  if (!model) return null
  const effort = preferred.reasoningEffort
  return selectionOf({
    ...preferred,
    reasoningEffort: model.reasoning?.efforts.some((row) => row.id === effort) ? effort : model.reasoning?.defaultEffort,
  })
}
