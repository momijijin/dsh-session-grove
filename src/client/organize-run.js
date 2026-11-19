/**
 * Smart-organize controller (spec §3.6/§3.8/§3.10/§3.11/§3.12/§3.13).
 *
 * React-free state machine + preview editing + apply/undo orchestration. The
 * module is DOM-free: it receives the store, the strict commit path, the queue
 * flush, the cross-window lock and the undo snapshot by injection, so the whole
 * apply chain is unit-testable without a browser.
 *
 * State machine (spec §3.8):
 *
 *   idle -> estimating -> confirming -> running -> ready -> applying
 *        -> done | failed | cancelled
 *
 * Only `ready` can apply. Apply chains the three guards from spec §3.10:
 * flush the optimistic queue, assert the plan revision, then a `commitStrict`
 * updater that refuses a moved document; the result is post-checked for
 * `baseRevision + 1` **and** the applied content (a 409 conflict returns the
 * server doc without throwing).
 */
import { docContainsApplied } from '../core/organize-apply.js'
import { buildTimeBuckets } from '../core/organize-candidates.js'
import { CONFIRM_TOKEN_LIMIT, MAX_NEW_GROUPS } from '../core/organize-limits.js'
import { effectiveArchived } from '../shared/archive.js'
import { MAX_GROUP_NAME } from '../shared/constants.js'
import { findGroup } from '../shared/model.js'
import { API_ERRORS } from './api.js'
import {
  DEFAULT_PROFILE_ID,
  ORGANIZE_LOGIC_PRESETS,
  readOrganizeLogic,
  readOrganizeOnboarded,
  writeOrganizeLogic,
  writeOrganizeOnboarded,
} from './state/persistence.js'

/** Reasons that disable the entry because the host has no usable model. */const NO_LLM_REASONS = new Set(['no-llm', 'no-provider', 'no-model'])
/** Reasons that mean a required host service is missing or unusable. */
const SERVICE_REASONS = new Set([
  'no-registry',
  'no-query',
  'no-cache',
  'no-projections',
  'no-agent',
  'profile-unavailable',
])

/** Preset label keys; used to render `organize.preview.logicUsed`. */
const LOGIC_PRESET_KEYS = Object.freeze({
  'project-stage': 'organize.logic.preset.projectStage',
  'work-item': 'organize.logic.preset.workItem',
  topic: 'organize.logic.preset.topic',
  time: 'organize.logic.preset.time',
  'existing-only': 'organize.logic.preset.existingOnly',
})

/** Upstream model failures mapped to the fixed copy set (spec §3.16). */
const LLM_ERROR_KEYS = Object.freeze({
  credential: 'organize.failed.credential',
  'sign-in': 'organize.failed.signIn',
  auth: 'organize.failed.auth',
  quota: 'organize.failed.quota',
  format: 'organize.failed.parse',
  empty: 'organize.failed.parse',
  partial: 'organize.failed.partial',
  timeout: 'organize.failed.body',
  aborted: 'organize.failed.body',
})

/** Per-item reconcile warnings the preview can explain without new keys. */
const ITEM_WARNING_KEYS = Object.freeze({
  titleChanged: 'organize.warning.titleChanged',
  contentChanged: 'organize.warning.contentChanged',
  removed: 'organize.warning.removed',
  groupedElsewhere: 'organize.warning.groupedElsewhere',
  archived: 'organize.warning.removed',
})

const BLOCKING_WARNINGS = new Set(['removed', 'groupedElsewhere', 'archived'])
const CHANGED_WARNINGS = new Set(['titleChanged', 'contentChanged'])

const coded = (code) => {
  const error = new Error(code)
  error.code = code
  return error
}

const defaultUuid = (prefix) => {
  const crypto = globalThis.crypto
  if (crypto && typeof crypto.randomUUID === 'function') return `${prefix}-${crypto.randomUUID()}`
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
}

const normalizeName = (value) => {
  const text = typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : ''
  return text.slice(0, MAX_GROUP_NAME)
}

const normalizeTarget = (target) => {
  if (!target || typeof target !== 'object' || Array.isArray(target)) return null
  if (target.kind === 'existing' && typeof target.id === 'string' && target.id !== '') {
    return { kind: 'existing', id: target.id }
  }
  if (target.kind === 'new' && typeof target.ref === 'string' && target.ref !== '') {
    return { kind: 'new', ref: target.ref }
  }
  return null
}

/** `logic.timeBuckets` only ever carries the four fixed bucket names. */
const timeBucketsFor = (eligibleUpdatedAt, now) =>
  eligibleUpdatedAt && typeof eligibleUpdatedAt === 'object'
    ? buildTimeBuckets(eligibleUpdatedAt, now)
    : {}

const initialStatus = () => ({ loaded: false, enabled: null, available: null, reason: null, model: null, counts: null })

/**
 * Create the smart-organize controller.
 *
 * @param {{
 *   api: object,
 *   store: { getSnapshot: () => object, subscribe?: Function, dispatch?: Function },
 *   commit: (updater: (doc: object) => object) => Promise<object>,
 *   flush: () => Promise<void>,
 *   t: (key: string, params?: object) => string,
 *   notify?: (toast: {kind: string, message: string}) => void,
 *   now?: () => number,
 *   getCurrentSessionId?: () => string|null,
 *   getSessions?: () => {byId?: object, archivedSessionIds?: string[]} | object,
 *   lock?: object,
 *   undo?: object,
 *   storage?: Storage | null,
 *   isPending?: () => boolean,
 *   uuid?: (prefix: string) => string,
 *   autoProbe?: boolean,
 *   initialMode?: 'quick'|'deep',
 * }} deps
 */
const createOrganizeRun = ({
  api = null,
  store = null,
  commit = null,
  flush = null,
  t = (key) => key,
  notify = () => {},
  now = () => Date.now(),
  getCurrentSessionId = () => null,
  getSessions = () => ({}),
  lock = null,
  undo = null,
  storage = null,
  isPending = () => false,
  uuid = defaultUuid,
  autoProbe = true,
  initialMode = 'quick',
  trace = () => {},
} = {}) => {
  let state = 'idle'
  let opened = false
  let disposed = false
  let mode = initialMode === 'deep' ? 'deep' : 'quick'
  let logic = { preset: '', text: '' }
  let firstUse = false
  let runId = null
  let startedAt = null
  let status = initialStatus()
  let statusToken = 0
  const usesModelPicker = typeof api?.organizeModels === 'function'
  let modelCatalog = null
  let modelSelection = null
  let runModelSelection = null
  let modelLoad = 'idle'
  let modelToken = 0
  const catalogModel = (selection) => modelCatalog?.groups
    .find((group) => group.id === selection?.provider)?.models.find((model) => model.id === selection?.model)
  const validModelSelection = (selection) => {
    const entry = catalogModel(selection)
    return Boolean(entry && (selection.reasoningEffort === undefined ||
      entry.reasoning?.efforts.some((effort) => effort.id === selection.reasoningEffort)))
  }
  const reportOrganizeError = (error) => {
    const detail = {
      code: typeof error?.code === 'string' ? error.code : 'organize-failed',
      key: typeof error?.key === 'string' ? error.key : null,
      reason: typeof error?.params?.reason === 'string' ? error.params.reason : null,
      truncated: error?.params?.truncated === true,
      stage: typeof error?.stage === 'string' ? error.stage : null,
      elapsedMs: Number.isFinite(error?.elapsedMs) ? error.elapsedMs : null,
    }
    try {
      globalThis.console?.warn?.('[dsh-session-grove] organize failed', detail)
    } catch {
      /* console unavailable */
    }
    try {
      trace?.('organize.error', detail)
    } catch {
      /* diagnostics unavailable */
    }
  }
  const reportOrganizeStatus = () => {
    try {
      trace?.('organize.status', {
        enabled: status.enabled,
        available: status.available,
        reason: status.reason,
      })
    } catch {
      /* diagnostics unavailable */
    }
  }
  /** @type {{planId: string|null, snapshot: object, estimate: object|null, usage: object|null, warnings: object[]}|null} */
  let plan = null
  /** Editable preview items (spec §3.8 `items[]`). */
  let items = []
  /** Editable new-group shell (`{ref,name,parentId}`); empty groups never apply. */
  let groups = []
  let estimateValue = null
  let usage = null
  let counts = null
  let overLimit = false
  let overLimitAllowed = false
  let pendingConfirm = null
  let cancelPrompt = false
  let error = null
  let applied = []
  let skipped = []
  let runToken = 0
  let lastStoreKey = null
  const listeners = new Set()

  const storeSnapshot = () => {
    try {
      return store?.getSnapshot?.() ?? {}
    } catch {
      return {}
    }
  }

  const profileIdOf = () => {
    const snapshot = storeSnapshot()
    return typeof snapshot.profileId === 'string' && snapshot.profileId !== ''
      ? snapshot.profileId
      : DEFAULT_PROFILE_ID
  }

  const dispatchDialog = (dialog) => {
    try {
      store?.dispatch?.('dialog', { dialog })
    } catch {
      /* a broken store must not break the controller */
    }
  }

  const releaseLock = () => {
    try {
      lock?.release?.()
    } catch {
      /* ignore */
    }
  }

  const setLockPhase = (phase) => {
    try {
      lock?.setPhase?.(phase)
    } catch {
      /* ignore */
    }
  }

  const recordStoreKey = () => {
    const snapshot = storeSnapshot()
    return [
      snapshot.profileId ?? '',
      snapshot.revision ?? '',
      snapshot.optimistic === true ? '1' : '0',
      snapshot.docState ?? '',
      snapshot.profileEpoch ?? '',
    ].join('|')
  }

  const undoState = () => {
    if (!undo || typeof undo.available !== 'function') return { available: false, reason: 'empty' }
    const snapshot = storeSnapshot()
    const result = undo.available({
      profileId: profileIdOf(),
      optimistic: snapshot.optimistic === true,
      revision: snapshot.revision,
      docState: snapshot.docState,
    })
    return { available: result?.available === true, reason: result?.reason ?? null }
  }

  /** Entry disabled matrix (plan §3.3); every branch reuses the 84-key copy. */
  const entryState = () => {
    if (!status.loaded) {
      return { disabled: true, key: 'organize.disabled.noService', params: { reason: 'status' } }
    }
    if (status.enabled === false) {
      return { disabled: true, key: 'organize.disabled.needsEnable', params: null }
    }
    if (status.available === false) {
      const reason = typeof status.reason === 'string' && status.reason !== '' ? status.reason : 'no-llm'
      if (NO_LLM_REASONS.has(reason)) return { disabled: true, key: 'organize.disabled.noLlm', params: null }
      if (SERVICE_REASONS.has(reason)) {
        return { disabled: true, key: 'organize.disabled.noService', params: { reason } }
      }
      return { disabled: true, key: 'organize.disabled.noService', params: { reason } }
    }
    let lockSnapshot = null
    try {
      lockSnapshot = lock?.getSnapshot?.() ?? null
    } catch {
      lockSnapshot = null
    }
    if (lockSnapshot && lockSnapshot.held === true && lockSnapshot.mine !== true) {
      return { disabled: true, key: 'organize.lock.heldByOther', params: null }
    }
    const snapshot = storeSnapshot()
    if (isPending() === true || snapshot.optimistic === true) {
      return { disabled: true, key: 'organize.disabled.noService', params: { reason: 'busy' } }
    }
    if (snapshot.docState !== 'ready') {
      return { disabled: true, key: 'organize.disabled.noService', params: { reason: 'busy' } }
    }
    return { disabled: false, key: null, params: null }
  }

  const logicLabel = () => {
    const parts = []
    const presetKey = LOGIC_PRESET_KEYS[logic.preset]
    if (presetKey) parts.push(t(presetKey))
    const text = typeof logic.text === 'string' ? logic.text.trim() : ''
    if (text !== '') parts.push(text)
    return parts.length === 0 ? t('organize.logic.hint') : parts.join(' · ')
  }

  const copyItem = (item) => ({
    sessionId: item.sessionId,
    title: item.title,
    updatedAt: item.updatedAt,
    current: item.current,
    running: item.running,
    confidence: item.confidence,
    selected: item.selected,
    pending: item.pending,
    skipped: item.skipped,
    allowed: item.allowed,
    wasSelected: item.wasSelected,
    blocked: item.blocked,
    changed: item.changed,
    selectable: item.selectable,
    target: item.target === null ? null : { ...item.target },
    reason: item.reason,
    warnings: [...item.warnings],
  })

  const isAppliedItem = (item) => item.selected === true && item.skipped !== true && item.target !== null

  const lookupGroup = (groupId) => {
    const doc = storeSnapshot().doc
    if (!doc || !Array.isArray(doc.groups)) return null
    return findGroup(doc, groupId)
  }

  /** An existing target must still exist and must not be effectively archived. */
  const isUsableExistingTarget = (groupId) => {
    const doc = storeSnapshot().doc
    if (!doc || !Array.isArray(doc.groups) || !findGroup(doc, groupId)) return false
    return effectiveArchived(doc, groupId) !== true
  }

  const pendingDisplayItems = () => {
    const notSkipped = items.filter((item) => item.skipped !== true)
    const visible = new Set()
    for (const group of groups) {
      const list = notSkipped.filter((item) => item.target?.kind === 'new' && item.target.ref === group.ref)
      if (list.some((item) => item.selected)) for (const item of list) visible.add(item.sessionId)
    }
    for (const item of notSkipped) {
      if (item.target?.kind !== 'existing') continue
      const targetId = item.target.id
      const sameTarget = notSkipped.filter(
        (candidate) => candidate.target?.kind === 'existing' && candidate.target.id === targetId,
      )
      if (sameTarget.some((candidate) => candidate.selected)) visible.add(item.sessionId)
    }
    return notSkipped.filter((item) => !visible.has(item.sessionId))
  }

  const buildPreview = () => {
    const notSkipped = items.filter((item) => item.skipped !== true)
    const groupSections = []
    for (const group of groups) {
      const list = notSkipped.filter((item) => item.target?.kind === 'new' && item.target.ref === group.ref)
      if (!list.some((item) => item.selected)) continue
      groupSections.push({
        ref: group.ref,
        name: group.name,
        parentId: group.parentId,
        items: list.map(copyItem),
        selectedCount: list.filter((item) => item.selected).length,
        singleSession: list.length === 1,
      })
    }
    const existingMap = new Map()
    for (const item of notSkipped) {
      if (item.target?.kind !== 'existing') continue
      const list = existingMap.get(item.target.id) ?? []
      list.push(item)
      existingMap.set(item.target.id, list)
    }
    const existingSections = []
    for (const [id, list] of existingMap) {
      if (!list.some((item) => item.selected)) continue
      existingSections.push({
        id,
        name: lookupGroup(id)?.name ?? id,
        items: list.map(copyItem),
        selectedCount: list.filter((item) => item.selected).length,
      })
    }
    return {
      groups: groupSections,
      existing: existingSections,
      pending: pendingDisplayItems().map(copyItem),
      warnings: previewWarnings(),
      empty: plan !== null && (plan.planId === null || items.length === 0),
      logicUsed: logicLabel(),
      limitHint: groups.length > MAX_NEW_GROUPS,
    }
  }

  const previewWarnings = () => {
    const list = []
    const snapshot = storeSnapshot()
    if (plan !== null && Number.isInteger(plan.snapshot?.docRevision) && snapshot.revision !== plan.snapshot.docRevision) {
      list.push({ key: 'organize.warning.revision', sessionId: null, params: null })
    }
    for (const item of items) {
      if (item.skipped === true) continue
      for (const code of item.warnings) {
        const key = ITEM_WARNING_KEYS[code]
        if (key) list.push({ key, sessionId: item.sessionId, params: null })
      }
    }
    for (const warning of plan?.warnings ?? []) {
      const key = ITEM_WARNING_KEYS[warning?.code]
      if (key) list.push({ key, sessionId: warning?.sessionId ?? null, params: null })
    }
    return list
  }

  const canApplyState = () => {
    if (state !== 'ready' || plan === null || typeof plan.planId !== 'string' || plan.planId === '') return false
    if (previewWarnings().some((warning) => warning.key === 'organize.warning.revision')) return false
    return items.some(isAppliedItem)
  }

  const buildSnapshot = () => {
    const current = storeSnapshot()
    return {
      state,
      open: opened,
      firstUse,
      startedAt,
      elapsedMs: startedAt === null ? null : Math.max(0, now() - startedAt),
      mode,
      logic: { ...logic },
      entry: entryState(),
      model: usesModelPicker ? (runModelSelection ?? modelSelection) : status.model,
      modelSelection: modelSelection === null ? null : { ...modelSelection },
      modelPicker: usesModelPicker ? { state: modelLoad, groups: modelCatalog?.groups ?? [] } : null,
      counts,
      estimate: estimateValue,
      usage: usage === null ? null : { ...usage },
      overLimit,
      plan:
        plan === null
          ? null
          : {
              planId: plan.planId,
              snapshot: plan.snapshot === null ? null : { ...plan.snapshot },
              estimate: plan.estimate,
              usage: plan.usage,
              warnings: [...(plan.warnings ?? [])],
            },
      preview: buildPreview(),
      confirm: pendingConfirm === null ? null : { ...pendingConfirm },
      applied: [...applied],
      skipped: [...skipped],
      error: error === null ? null : { ...error },
      undo: undoState(),
      cancelPrompt,
      canApply: canApplyState(),
      selectedCount: items.filter(isAppliedItem).length,
      revision: current.revision,
      profileId: current.profileId ?? null,
    }
  }

  let snapshot = buildSnapshot()

  const publish = () => {
    snapshot = buildSnapshot()
    for (const listener of [...listeners]) {
      try {
        listener(snapshot)
      } catch {
        /* a broken subscriber must not break the run */
      }
    }
    return snapshot
  }

  const subscribe = (listener) => {
    if (typeof listener !== 'function') return () => {}
    listeners.add(listener)
    return () => {
      listeners.delete(listener)
    }
  }

  const getSnapshot = () => snapshot

  // --- status ---------------------------------------------------------------
  const applyStatus = (result) => {
    if (result && result.ok === true) {
      status = {
        loaded: true,
        enabled: result.enabled !== false,
        available: result.available === true,
        reason: result.reason ?? null,
        model: result.model ?? null,
        counts: result.counts ?? null,
      }
      return
    }
    if (result && result.code === API_ERRORS.ORGANIZE_DISABLED) {
      status = { loaded: true, enabled: false, available: false, reason: null, model: null, counts: null }
      return
    }
    if (result && result.code === API_ERRORS.NOT_JSON) {
      // Old host: no organize routes at all. Treat it as "service missing" so
      // the entry explains itself instead of looking like a switched-off flag.
      status = { loaded: true, enabled: null, available: false, reason: 'no-service', model: null, counts: null }
      return
    }
    status = {
      loaded: true,
      enabled: null,
      available: false,
      reason: result?.code ?? 'io',
      model: null,
      counts: null,
    }
  }

  const refreshStatus = async () => {
    if (disposed || !api || typeof api.organizeStatus !== 'function') {
      status = { loaded: true, enabled: null, available: false, reason: 'no-service', model: null, counts: null }
      reportOrganizeStatus()
      publish()
      return status
    }
    const token = ++statusToken
    let result
    try {
      result = await api.organizeStatus()
    } catch {
      result = { ok: false, code: 'io' }
    }
    if (token !== statusToken || disposed) return status
    applyStatus(result)
    reportOrganizeStatus()
    publish()
    return status
  }

  const refreshModels = async ({ restorePreferred = false } = {}) => {
    if (!usesModelPicker || !opened || disposed) return false
    const token = ++modelToken
    modelLoad = 'loading'
    publish()
    let result
    try {
      result = await api.organizeModels(getCurrentSessionId())
    } catch {
      result = null
    }
    if (disposed || !opened || token !== modelToken) return false
    modelCatalog = result?.ok === true && Array.isArray(result.catalog?.groups) ? result.catalog : null
    modelLoad = modelCatalog === null ? 'error' : 'ready'
    const preferred = restorePreferred ? result?.selection : modelSelection
    modelSelection = validModelSelection(preferred) ? { ...preferred } : null
    publish()
    return modelCatalog !== null
  }

  // --- helpers --------------------------------------------------------------
  const buildHint = () => {
    const source = typeof getSessions === 'function' ? getSessions() : {}
    const byId = source?.byId && typeof source.byId === 'object' ? source.byId : source && typeof source === 'object' ? source : {}
    const archived = new Set(Array.isArray(source?.archivedSessionIds) ? source.archivedSessionIds : [])
    const doc = storeSnapshot().doc
    const assigned = new Set(
      (Array.isArray(doc?.groups) ? doc.groups : []).flatMap((group) =>
        Array.isArray(group?.sessionIds) ? group.sessionIds : [],
      ),
    )
    const updatedAtById = {}
    const eligibleUpdatedAt = {}
    for (const [sessionId, row] of Object.entries(byId)) {
      if (sessionId === '' || !row || typeof row !== 'object' || Array.isArray(row)) continue
      const updatedAt = row.updatedAt
      if (typeof updatedAt === 'number' && Number.isFinite(updatedAt) && updatedAt >= 0) {
        updatedAtById[sessionId] = updatedAt
      }
      if (row.origin === 'subagent') continue
      if (archived.has(sessionId)) continue
      if (assigned.has(sessionId)) continue
      if (row.blank === true) continue
      if (updatedAtById[sessionId] !== undefined) eligibleUpdatedAt[sessionId] = updatedAtById[sessionId]
    }
    let currentSessionId = null
    try {
      const value = getCurrentSessionId()
      currentSessionId = typeof value === 'string' && value !== '' ? value : null
    } catch {
      currentSessionId = null
    }
    return { updatedAtById, eligibleUpdatedAt, currentSessionId }
  }

  /**
   * The host only reads updatedAt for candidates it enumerates. Sending the
   * whole catalog's timestamps can exceed the 64 KiB organize body limit on a
   * long-lived profile. Ship only eligible sessions and cap the optional hint
   * at a safe byte budget; the host's deterministic updatedAt fallback covers
   * anything omitted.
   */
  const MAX_UPDATED_AT_HINT_BYTES = 48 * 1024
  const compactUpdatedAtHint = (source) => {
    const out = {}
    let bytes = 2
    for (const [sessionId, updatedAt] of Object.entries(source ?? {})) {
      if (sessionId === '' || !Number.isFinite(updatedAt) || updatedAt < 0) continue
      const cost = sessionId.length + 28
      if (bytes + cost > MAX_UPDATED_AT_HINT_BYTES) break
      out[sessionId] = updatedAt
      bytes += cost
    }
    return out
  }

  const requestLogic = (hint, withBuckets) => {
    const payload = { preset: logic.preset, text: logic.text }
    if (withBuckets && logic.preset === 'time') payload.timeBuckets = timeBucketsFor(hint.eligibleUpdatedAt, now())
    return payload
  }

  /** One retry without `timeBuckets` when the host cannot line them up. */
  const callWithBuckets = async (send) => {
    let result = await send(true)
    if (
      result &&
      result.ok !== true &&
      result.code === API_ERRORS.ORGANIZE_INVALID &&
      result.reason === 'timeBuckets'
    ) {
      result = await send(false)
    }
    return result
  }

  /**
   * A changed item stays locked until `allowChanged` releases it one by one
   * (spec §3.8: the group checkbox only toggles selectable rows).
   */
  const itemSelectable = (item) =>
    item.blocked !== true && !(item.changed === true && item.allowed !== true) && item.target !== null

  const toEditableItem = (item) => {
    const warnings = Array.isArray(item?.warnings)
      ? item.warnings.map((warning) => (typeof warning === 'string' ? warning : warning?.code)).filter((code) => typeof code === 'string')
      : []
    const blocked = warnings.some((code) => BLOCKING_WARNINGS.has(code))
    const changed = warnings.some((code) => CHANGED_WARNINGS.has(code))
    const confidence = item?.confidence === 'high' || item?.confidence === 'medium' ? item.confidence : 'low'
    const target = normalizeTarget(item?.target)
    const selected = blocked || changed ? false : item?.selected === true && target !== null
    return {
      sessionId: String(item?.sessionId ?? ''),
      title: typeof item?.title === 'string' ? item.title : '',
      updatedAt: Number.isFinite(item?.updatedAt) ? item.updatedAt : 0,
      current: item?.current === true,
      running: item?.running === true,
      confidence,
      selected,
      pending: selected ? false : item?.pending === true || confidence === 'low' || blocked || changed,
      skipped: false,
      allowed: false,
      wasSelected: false,
      blocked,
      changed,
      selectable: !blocked && !changed && target !== null,
      target,
      reason: typeof item?.reason === 'string' ? item.reason : '',
      warnings,
    }
  }

  const editable = () => state === 'idle' || state === 'failed'

  const cancelHostPlan = () => {
    const planId = plan?.planId
    plan = null
    if (typeof planId === 'string' && planId !== '' && api && typeof api.organizeCancel === 'function') {
      try {
        void Promise.resolve(api.organizeCancel({ planId })).catch(() => {})
      } catch {
        /* ignore */
      }
    }
  }

  const closeNow = () => {
    runToken += 1
    modelToken += 1
    cancelHostPlan()
    items = []
    groups = []
    applied = []
    skipped = []
    estimateValue = null
    usage = null
    counts = null
    overLimit = false
    overLimitAllowed = false
    pendingConfirm = null
    cancelPrompt = false
    error = null
    firstUse = false
    releaseLock()
    opened = false
    if (state !== 'done' && state !== 'failed') state = 'cancelled'
    dispatchDialog(null)
    publish()
    return true
  }

  const failWith = (key, token, { code = 'organize-failed', params = null, discardPlan = false, stage } = {}) => {
    if (token !== undefined && token !== runToken) return false
    if (discardPlan) cancelHostPlan()
    plan = null
    items = []
    groups = []
    overLimit = false
    overLimitAllowed = false
    pendingConfirm = null
    cancelPrompt = false
    const failedStage = stage ?? (state === 'applying' ? 'apply' : state === 'estimating' ? 'scan' : 'model')
    const elapsedMs = startedAt === null ? null : Math.max(0, now() - startedAt)
    error = { code, key, params, stage: failedStage, elapsedMs }
    reportOrganizeError(error)
    state = 'failed'
    releaseLock()
    publish()
    return false
  }

  const failFromResult = (result, token) => {
    const code = result?.code ?? 'io'
    if (usesModelPicker && (result?.reason === 'model-unavailable' || result?.reason === 'invalid-effort')) {
      modelSelection = null
      runModelSelection = null
      const failed = failWith('organize.model.unavailable', token, { code, params: { reason: result.reason } })
      void refreshModels()
      return failed
    }
    if (code === API_ERRORS.ORGANIZE_STALE || code === API_ERRORS.ORGANIZE_PLAN_EXPIRED) {
      return failWith('organize.apply.stale', token, { code, discardPlan: true, stage: 'preview' })
    }
    if (code === API_ERRORS.ORGANIZE_DISABLED) {
      return failWith('organize.disabled.needsEnable', token, { code })
    }
    if (code === API_ERRORS.ORGANIZE_UNAVAILABLE) {
      return failWith('organize.disabled.noService', token, {
        code,
        params: { reason: result?.reason ?? 'no-llm' },
      })
    }
    if (code === API_ERRORS.ORGANIZE_TOO_LARGE) {
      const key = mode === 'quick' ? 'organize.candidates.tooLarge' : 'organize.failed.body'
      return failWith(key, token, { code })
    }
    if (code === API_ERRORS.ORGANIZE_LLM_FAILED) {
      const truncated = result?.truncated === true
      const key = truncated ? 'organize.failed.truncated' : LLM_ERROR_KEYS[result?.reason] ?? 'organize.failed.body'
      const params = {
        ...(key === 'organize.failed.partial' ? { n: counts?.candidates ?? 0 } : {}),
        ...(typeof result?.reason === 'string' && result.reason !== '' ? { reason: result.reason } : {}),
        ...(truncated ? { truncated: true } : {}),
      }
      return failWith(key, token, { code, params })
    }
    return failWith('organize.failed.body', token, { code })
  }

  const applyError = (key, params = null) => {
    error = {
      code: 'organize-apply-failed',
      key,
      params,
      stage: 'apply',
      elapsedMs: startedAt === null ? null : Math.max(0, now() - startedAt),
    }
    reportOrganizeError(error)
    state = 'ready'
    publish()
    return false
  }

  const acquireLock = async () => {
    if (!lock || typeof lock.acquire !== 'function') return true
    let acquired = false
    try {
      acquired = (await lock.acquire(profileIdOf())) === true
    } catch {
      acquired = false
    }
    if (!acquired) return false
    let stolen = false
    try {
      stolen = lock.takeStealNotice?.() === true
    } catch {
      stolen = false
    }
    if (stolen) notify({ kind: 'info', message: t('organize.lock.crashed') })
    return true
  }

  // --- run ------------------------------------------------------------------
  const runPlan = async (token) => {
    const profileId = profileIdOf()
    const hint = buildHint()
    const withBuckets = logic.preset === 'time'
    let result
    try {
      result = await callWithBuckets((includeBuckets) =>
        api.organizePlan({
          profileId,
          mode,
          logic: requestLogic(hint, includeBuckets && withBuckets === true),
          allowOverLimit: overLimitAllowed === true,
          updatedAtById: compactUpdatedAtHint(hint.eligibleUpdatedAt),
          currentSessionId: hint.currentSessionId,
          ...(runModelSelection === null ? {} : { modelSelection: runModelSelection }),
          runId,
        }),
      )
    } catch {
      return failWith('organize.failed.body', token, { code: 'io' })
    }
    if (token !== runToken || disposed) return false
    if (!result || result.ok !== true) return failFromResult(result, token)
    plan = {
      planId: typeof result.planId === 'string' && result.planId !== '' ? result.planId : null,
      snapshot: result.snapshot && typeof result.snapshot === 'object' ? result.snapshot : null,
      estimate: result.estimate ?? estimateValue,
      usage: result.usage ?? null,
      warnings: Array.isArray(result.warnings) ? result.warnings : [],
    }
    if (result.estimate) estimateValue = result.estimate
    usage = result.usage ?? plan.usage
    items = (Array.isArray(result.items) ? result.items : []).map(toEditableItem)
    groups = (Array.isArray(result.groups) ? result.groups : []).map((group, index) => ({
      ref: typeof group?.ref === 'string' && group.ref !== '' ? group.ref : `n${index + 1}`,
      name: normalizeName(group?.name) || `n${index + 1}`,
      parentId: typeof group?.parentId === 'string' && group.parentId !== '' ? group.parentId : null,
    }))
    error = null
    cancelPrompt = false
    pendingConfirm = null
    overLimitAllowed = false
    state = 'ready'
    setLockPhase('preview')
    publish()
    return true
  }

  const start = async () => {
    if (disposed) return false
    if (state !== 'idle' && state !== 'failed') return false
    if (firstUse) return false
    if (usesModelPicker && (modelLoad !== 'ready' || modelSelection === null)) return false
    const selectedModel = modelSelection
    if (!status.loaded || status.enabled !== true || status.available !== true) {
      const entry = entryState()
      error = { code: 'organize-unavailable', key: entry.key, params: entry.params }
      state = 'failed'
      publish()
      return false
    }
    if (!api || typeof api.organizeEstimate !== 'function' || typeof api.organizePlan !== 'function') {
      return failWith('organize.failed.body')
    }
    const acquired = await acquireLock()
    if (!acquired) {
      error = {
        code: 'organize-lock',
        key: 'organize.lock.heldByOther',
        params: null,
        stage: 'scan',
        elapsedMs: startedAt === null ? null : Math.max(0, now() - startedAt),
      }
      state = 'failed'
      publish()
      return false
    }
    // Retries through start() (failed page) keep the dialog run id so the host
    // can reuse its deep-summary cache (spec §3.4.1); open()/regenerate() mint
    // a fresh one instead.
    if (runId === null) runId = uuid('orgRun')
    const token = ++runToken
    runModelSelection = selectedModel
    // Starting a new organize invalidates the previous undo snapshot (spec §3.11).
    if (undo && typeof undo.clear === 'function') undo.clear()
    state = 'estimating'
    startedAt = now()
    error = null
    plan = null
    items = []
    groups = []
    applied = []
    skipped = []
    estimateValue = null
    usage = null
    overLimit = false
    overLimitAllowed = false
    pendingConfirm = null
    cancelPrompt = false
    setLockPhase('estimating')
    publish()
    if (typeof flush === 'function') {
      try {
        await flush()
      } catch {
        return failWith('organize.failed.body', token, { code: 'io' })
      }
    }
    if (token !== runToken || disposed) return false
    const profileId = profileIdOf()
    if (typeof profileId !== 'string' || profileId === '') return failWith('organize.failed.body', token)
    const hint = buildHint()
    const withBuckets = logic.preset === 'time'
    let estimate
    try {
      estimate = await callWithBuckets((includeBuckets) =>
        api.organizeEstimate({
          profileId,
          mode,
          logic: requestLogic(hint, includeBuckets && withBuckets === true),
          updatedAtById: compactUpdatedAtHint(hint.eligibleUpdatedAt),
          currentSessionId: hint.currentSessionId,
          ...(runModelSelection === null ? {} : { modelSelection: runModelSelection }),
        }),
      )
    } catch {
      return failWith('organize.failed.body', token, { code: 'io' })
    }
    if (token !== runToken || disposed) return false
    if (!estimate || estimate.ok !== true) return failFromResult(estimate, token)
    estimateValue = estimate.estimate ?? null
    counts = estimate.counts ?? null
    const totalTokens = Number(estimateValue?.totalTokens ?? 0)
    overLimit = Number.isFinite(totalTokens) && totalTokens > CONFIRM_TOKEN_LIMIT
    if (mode === 'deep' || overLimit) {
      pendingConfirm = { deep: mode === 'deep', overLimit }
      state = 'confirming'
      publish()
      return true
    }
    state = 'running'
    setLockPhase('running')
    publish()
    return runPlan(token)
  }

  const confirm = async () => {
    if (state !== 'confirming') return false
    overLimitAllowed = overLimit === true
    pendingConfirm = null
    state = 'running'
    setLockPhase('running')
    publish()
    return runPlan(runToken)
  }

  const open = () => {
    if (disposed || opened) return false
    if (entryState().disabled) return false
    opened = true
    state = 'idle'
    modelCatalog = null
    modelSelection = null
    runModelSelection = null
    modelLoad = usesModelPicker ? 'loading' : 'idle'
    plan = null
    items = []
    groups = []
    applied = []
    skipped = []
    estimateValue = null
    usage = null
    counts = status.counts
    overLimit = false
    overLimitAllowed = false
    pendingConfirm = null
    cancelPrompt = false
    error = null
    // One run id per dialog instance; a failed-page retry reuses it.
    runId = uuid('orgRun')
    firstUse = !readOrganizeOnboarded(storage, profileIdOf())
    logic = readOrganizeLogic(storage, profileIdOf())
    dispatchDialog({ kind: 'organize', titleKey: 'organize.title' })
    publish()
    void refreshStatus()
    void refreshModels({ restorePreferred: true })
    return true
  }

  const requestClose = () => {
    if (disposed || !opened) return false
    if (state === 'applying') return false
    // Closing means "confirm cancel" (spec §3.12): a live estimate/run and an
    // editable preview all need the two-step confirmation before the plan dies.
    if (state === 'running' || state === 'estimating' || state === 'ready') {
      cancelPrompt = true
      publish()
      return false
    }
    return closeNow()
  }

  const dismissCancel = () => {
    if (!cancelPrompt) return false
    cancelPrompt = false
    publish()
    return true
  }

  const confirmCancel = () => {
    if (disposed || !opened) return false
    cancelPrompt = false
    return closeNow()
  }

  const ackFirstUse = () => {
    if (!firstUse) return false
    writeOrganizeOnboarded(storage, profileIdOf())
    firstUse = false
    publish()
    return true
  }

  const replaceModelSelection = (next) => {
    if (modelSelection?.provider === next.provider && modelSelection?.model === next.model &&
      modelSelection?.reasoningEffort === next.reasoningEffort) return true
    modelSelection = next
    runModelSelection = null
    runId = uuid('orgRun')
    publish()
    return true
  }

  const setModel = (provider, model) => {
    if (!opened || !editable() || modelLoad !== 'ready') return false
    const entry = catalogModel({ provider, model })
    if (!entry) return false
    const effort = entry.reasoning?.defaultEffort
    return replaceModelSelection({ provider, model, ...(effort === undefined ? {} : { reasoningEffort: effort }) })
  }

  const setReasoningEffort = (effort) => {
    if (!opened || !editable() || modelLoad !== 'ready' || modelSelection === null) return false
    const reasoning = catalogModel(modelSelection)?.reasoning
    if (!reasoning || (effort === '' ? reasoning.defaultEffort !== undefined : !reasoning.efforts.some((row) => row.id === effort))) return false
    const { provider, model } = modelSelection
    return replaceModelSelection({ provider, model, ...(effort === '' ? {} : { reasoningEffort: effort }) })
  }

  const setMode = (next) => {
    if (!editable()) return false
    const modeNext = next === 'deep' ? 'deep' : 'quick'
    if (modeNext === mode) return true
    mode = modeNext
    publish()
    return true
  }

  const setLogic = (next) => {
    if (!editable()) return false
    const preset = ORGANIZE_LOGIC_PRESETS.includes(next?.preset) ? next.preset : ''
    const text = typeof next?.text === 'string' ? next.text.slice(0, 500) : ''
    logic = { preset, text }
    writeOrganizeLogic(logic, storage, profileIdOf())
    publish()
    return true
  }

  // --- preview editing ------------------------------------------------------
  const findItem = (sessionId) => items.find((item) => item.sessionId === sessionId) ?? null

  const setSelected = (item, selected) => {
    if (!itemSelectable(item)) return false
    item.selected = selected
    item.pending = selected ? false : item.confidence === 'low'
    return true
  }

  const toggleItem = (sessionId) => {
    if (state !== 'ready') return false
    const item = findItem(sessionId)
    if (item === null || item.skipped === true) return false
    const changed = setSelected(item, item.selected !== true)
    if (changed) publish()
    return changed
  }

  const groupKeyItems = (key) => {
    if (key === 'pending') return pendingDisplayItems()
    if (key.startsWith('new:')) {
      const ref = key.slice(4)
      return items.filter((item) => item.skipped !== true && item.target?.kind === 'new' && item.target.ref === ref)
    }
    if (key.startsWith('existing:')) {
      const id = key.slice(9)
      return items.filter((item) => item.skipped !== true && item.target?.kind === 'existing' && item.target.id === id)
    }
    return []
  }

  const toggleGroup = (key) => {
    if (state !== 'ready') return false
    const list = groupKeyItems(key).filter(itemSelectable)
    if (list.length === 0) return false
    const selectAll = list.some((item) => item.selected !== true)
    let changed = false
    for (const item of list) changed = setSelected(item, selectAll) || changed
    if (changed) publish()
    return changed
  }

  const normalizeParent = (parentId) => {
    if (parentId === null || parentId === undefined || parentId === '') return null
    if (typeof parentId !== 'string') return null
    return isUsableExistingTarget(parentId) ? parentId : null
  }

  const setTarget = (sessionId, target) => {
    if (state !== 'ready') return false
    const item = findItem(sessionId)
    if (item === null) return false
    if (target === null || target === undefined) {
      item.target = null
      item.selected = false
      item.pending = true
      item.selectable = false
      publish()
      return true
    }
    const normalized = normalizeTarget(target)
    if (normalized === null) return false
    if (normalized.kind === 'existing') {
      if (!isUsableExistingTarget(normalized.id)) return false
    } else if (!groups.some((group) => group.ref === normalized.ref)) {
      const name = normalizeName(target.name)
      if (name === '') return false
      groups.push({ ref: normalized.ref, name, parentId: normalizeParent(target.parentId), sessionIds: [] })
    }
    item.target = normalized
    item.selectable = itemSelectable(item)
    item.pending = item.selected ? false : item.confidence === 'low'
    publish()
    return true
  }

  const renameGroup = (ref, name) => {
    if (state !== 'ready') return false
    const group = groups.find((candidate) => candidate.ref === ref)
    if (!group) return false
    const next = normalizeName(name)
    if (next === '') return false
    group.name = next
    publish()
    return true
  }

  const setParent = (ref, parentId) => {
    if (state !== 'ready') return false
    const group = groups.find((candidate) => candidate.ref === ref)
    if (!group) return false
    group.parentId = normalizeParent(parentId)
    publish()
    return true
  }

  const mergeGroup = (ref, target) => {
    if (state !== 'ready') return false
    const group = groups.find((candidate) => candidate.ref === ref)
    if (!group) return false
    const normalized = normalizeTarget(target)
    if (normalized === null) return false
    if (normalized.kind === 'new' && normalized.ref === ref) return false
    if (normalized.kind === 'new' && !groups.some((candidate) => candidate.ref === normalized.ref)) return false
    if (normalized.kind === 'existing' && !isUsableExistingTarget(normalized.id)) return false
    for (const item of items) {
      if (item.target?.kind !== 'new' || item.target.ref !== ref) continue
      item.target = normalized
      item.selectable = itemSelectable(item)
    }
    groups = groups.filter((candidate) => candidate.ref !== ref)
    publish()
    return true
  }

  const skipItem = (sessionId) => {
    if (state !== 'ready') return false
    const item = findItem(sessionId)
    if (item === null) return false
    if (item.skipped === true) {
      item.skipped = false
      item.selected = item.wasSelected === true && itemSelectable(item)
      item.pending = item.selected ? false : item.confidence === 'low'
      item.wasSelected = false
    } else {
      item.wasSelected = item.selected
      item.skipped = true
      item.selected = false
      item.pending = false
    }
    publish()
    return true
  }

  const allowChanged = (sessionId) => {
    if (state !== 'ready') return false
    const item = findItem(sessionId)
    if (item === null || !item.changed) return false
    item.allowed = true
    item.blocked = false
    item.selectable = itemSelectable(item)
    item.selected = item.target !== null
    item.pending = false
    publish()
    return true
  }

  // --- apply ----------------------------------------------------------------
  const applyGroups = () =>
    buildPreview()
      .groups.map((group) => ({ ref: group.ref, name: group.name, parentId: group.parentId ?? null }))

  const apply = async () => {
    if (!canApplyState() || plan === null || typeof plan.planId !== 'string') return false
    if (typeof commit !== 'function' || typeof flush !== 'function') return false
    if (!api || typeof api.organizeApply !== 'function') return false
    const token = ++runToken
    const targetPlan = plan
    const selected = items.filter(isAppliedItem)
    const assignments = []
    for (const item of selected) {
      if (item.target?.kind === 'existing') assignments.push({ sessionId: item.sessionId, target: { kind: 'existing', id: item.target.id } })
      else if (item.target?.kind === 'new') assignments.push({ sessionId: item.sessionId, target: { kind: 'new', ref: item.target.ref } })
    }
    state = 'applying'
    error = null
    setLockPhase('applying')
    publish()
    try {
      await flush()
    } catch {
      return applyError('organize.failed.body')
    }
    if (token !== runToken || disposed) return false
    // N1: the undo baseline is captured after the flush and before the commit.
    const before = storeSnapshot()
    if (!Number.isInteger(before.revision) || before.revision !== targetPlan.snapshot?.docRevision) {
      return failWith('organize.apply.stale', token, { code: 'organize-stale', discardPlan: true })
    }
    const profileId = profileIdOf()
    if (profileId !== targetPlan.snapshot?.profileId) {
      return failWith('organize.apply.stale', token, { code: 'organize-stale', discardPlan: true })
    }
    let result
    try {
      result = await api.organizeApply({
        profileId,
        planId: targetPlan.planId,
        baseRevision: before.revision,
        groups: applyGroups(),
        assignments,
        allowChanged: items.filter((item) => item.allowed).map((item) => item.sessionId),
      })
    } catch {
      return applyError('organize.failed.body')
    }
    if (token !== runToken || disposed) return false
    if (!result || result.ok !== true) {
      if (
        result?.code === API_ERRORS.ORGANIZE_STALE ||
        result?.code === API_ERRORS.ORGANIZE_PLAN_EXPIRED
      ) {
        return failWith('organize.apply.stale', token, { code: result.code, discardPlan: true })
      }
      if (result?.code === API_ERRORS.ORGANIZE_UNAVAILABLE) {
        return failWith('organize.disabled.noService', token, {
          code: result.code,
          params: { reason: result.reason ?? 'no-llm' },
          discardPlan: true,
        })
      }
      if (result?.code === API_ERRORS.ORGANIZE_DISABLED) {
        return failWith('organize.disabled.needsEnable', token, { code: result.code })
      }
      if (result?.code === API_ERRORS.ORGANIZE_LLM_FAILED) {
        return applyError(LLM_ERROR_KEYS[result.reason] ?? 'organize.failed.body', result.reason === 'partial' ? { n: counts?.candidates ?? 0 } : null)
      }
      return applyError('organize.failed.body')
    }
    const baseRevision = result.baseRevision
    if (!Number.isInteger(baseRevision) || baseRevision !== before.revision) {
      return failWith('organize.apply.stale', token, { code: 'organize-stale', discardPlan: true })
    }
    let committed
    try {
      committed = await commit((latest) => {
        if (!latest || latest.revision !== baseRevision) throw coded('organize-stale')
        return result.doc
      })
    } catch (commitError) {
      if (token !== runToken || disposed) return false
      // The updater assertion / transport failure happens after the server
      // produced a candidate doc: keep the plan, lock and preview so the user
      // can regenerate or retry instead of losing the run (plan §3.3).
      if (commitError?.code === 'organize-stale') return applyError('organize.apply.stale')
      return applyError('organize.failed.body')
    }
    if (token !== runToken || disposed) return false
    // B4: revision + content post-check (a 409 conflict returns the server doc).
    if (
      !committed ||
      committed.revision !== baseRevision + 1 ||
      !docContainsApplied(committed, result.applied)
    ) {
      return applyError('organize.apply.stale')
    }
    applied = Array.isArray(result.applied) ? result.applied : []
    skipped = Array.isArray(result.skipped) ? result.skipped : []
    if (undo && typeof undo.capture === 'function') {
      undo.capture({
        profileId,
        beforeDoc: before.doc,
        beforeRevision: before.revision,
        afterRevision: committed.revision,
        runId,
      })
    }
    releaseLock()
    plan = null
    items = []
    groups = []
    overLimit = false
    overLimitAllowed = false
    pendingConfirm = null
    cancelPrompt = false
    error = null
    state = 'done'
    publish()
    return true
  }

  const undoLast = async () => {
    if (!undo || typeof undo.undo !== 'function' || typeof commit !== 'function') return false
    const result = await undo.undo({ commit, profileId: profileIdOf(), snapshot: storeSnapshot() })
    if (result?.ok === true) {
      notify({ kind: 'success', message: t('organize.undo.done') })
      publish()
      return true
    }
    notify({ kind: 'error', message: t(result?.code === 'organize-undo-unavailable' ? 'organize.undoUnavailable' : 'organize.undo.failed') })
    publish()
    return false
  }

  const regenerate = async () => {
    if (state !== 'ready' && state !== 'failed') return false
    const wasOpen = opened
    runToken += 1
    cancelHostPlan()
    items = []
    groups = []
    applied = []
    skipped = []
    estimateValue = null
    usage = null
    overLimit = false
    overLimitAllowed = false
    pendingConfirm = null
    error = null
    state = 'idle'
    releaseLock()
    publish()
    if (!wasOpen) return true
    // Regenerate is an explicit new run: it mints a fresh run id.
    runId = uuid('orgRun')
    return start()
  }

  // --- lifecycle ------------------------------------------------------------
  const applyEpoch = () => {
    runToken += 1
    cancelHostPlan()
    if (undo && typeof undo.clear === 'function') undo.clear()
    items = []
    groups = []
    applied = []
    skipped = []
    estimateValue = null
    usage = null
    counts = null
    overLimit = false
    overLimitAllowed = false
    pendingConfirm = null
    cancelPrompt = false
    error = null
    firstUse = false
    releaseLock()
    if (opened) {
      opened = false
      dispatchDialog(null)
    }
    state = 'idle'
    lastStoreKey = null
    publish()
    void refreshStatus()
  }

  const onStoreChange = () => {
    const key = recordStoreKey()
    if (key === lastStoreKey) return
    lastStoreKey = key
    publish()
  }

  let unsubscribeStore = null
  if (store && typeof store.subscribe === 'function') unsubscribeStore = store.subscribe(onStoreChange)
  let unsubscribeLock = null
  if (lock && typeof lock.subscribe === 'function') {
    unsubscribeLock = lock.subscribe(() => {
      publish()
    })
  }

  const entry = () => ({ ...entryState() })

  const dispose = () => {
    if (disposed) return
    disposed = true
    runToken += 1
    cancelHostPlan()
    releaseLock()
    if (typeof unsubscribeStore === 'function') unsubscribeStore()
    unsubscribeStore = null
    if (typeof unsubscribeLock === 'function') unsubscribeLock()
    unsubscribeLock = null
    lock?.dispose?.()
    listeners.clear()
    opened = false
    state = 'idle'
  }

  if (autoProbe) void refreshStatus()

  return {
    getSnapshot,
    subscribe,
    entry,
    open,
    requestClose,
    close: closeNow,
    cancel: requestClose,
    confirmCancel,
    dismissCancel,
    ackFirstUse,
    setMode,
    setModel,
    setReasoningEffort,
    refreshModels,
    setLogic,
    start,
    confirm,
    apply,
    undo: undoLast,
    regenerate,
    refreshStatus,
    toggleItem,
    toggleGroup,
    setTarget,
    renameGroup,
    setParent,
    mergeGroup,
    skipItem,
    allowChanged,
    applyEpoch,
    dispose,
    get state() {
      return state
    },
  }
}

// Re-export form keeps the dead-export guard scoped to declaration lines.
export { createOrganizeRun }
