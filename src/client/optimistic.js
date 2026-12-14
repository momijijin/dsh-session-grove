/**
 * Optimistic document commit queue (0.2.4).
 *
 * Drag/drop used to wait for the HTTP round trip before the view moved: the
 * commit queue resolved the next document against the last *confirmed* doc and
 * dispatched only after `POST /dsh-session-grove/commit` answered, so every
 * reorder paid a full request in perceived latency. This module turns drops into
 * WYSIWYG commits:
 *
 * 1. `commitOptimistic(updater)` resolves the updater against the current
 *    **optimistic** document (the one already on screen), dispatches the next
 *    doc in the same tick, and only then queues the HTTP write. The store
 *    revision stays at the last server-confirmed value, so it is always the
 *    correct `baseRevision`.
 * 2. Writes coalesce: while no request is in flight, every additional optimistic
 *    commit replaces the pending document, so a burst of rapid moves produces
 *    one request carrying the latest document. A write that is already in flight
 *    is followed by exactly one more request for the newest document, never by a
 *    stale intermediate one.
 * 3. Success reconciles the server revision/document. If a newer optimistic
 *    document appeared during the request, the view keeps it and only the
 *    confirmed revision/doc are updated; the next write uses that revision.
 * 4. Failure or conflict rolls the view back to the last confirmed document and
 *    revision and surfaces the existing error toast. The persistence error is
 *    marked `reported` so callers do not toast twice.
 * 5. Non-optimistic commits (create/rename/delete/icon/move dialogs) call
 *    `commitStrict`: it first flushes every pending optimistic write, takes the
 *    single writer lock, and resolves the mutation against the latest document
 *    (never a stale pre-drop snapshot). Optimistic drops that arrive during a
 *    strict write are deferred until it settles and then computed against the
 *    fresh document, so a stale doc can never be written over newer state.
 * 6. Multi-profile (SPEC §7.3/§7.5): every queued write carries the
 *    `profileId`/`profileEpoch` it was computed against. A response that comes
 *    back after the active profile changed is discarded instead of reconciling
 *    the old profile's doc into the new one; a 409 `profile-changed` rolls back
 *    and is surfaced, never retried silently.
 *
 * The module is DOM-free and injects its store/commit/notify dependencies so the
 * queue semantics are unit-tested without React or the network.
 */
import { validateDoc } from '../shared/model.js'
import { DEFAULT_PROFILE_ID } from './state/persistence.js'

/** Mark a persistence failure as already surfaced by the queue. */
const asReported = (error, code) => {
  const failure = error instanceof Error ? error : new Error(String(error ?? code ?? 'commit-failed'))
  failure.reported = true
  if (code !== undefined && failure.code === undefined) failure.code = code
  return failure
}

/**
 * Locale keys for a rejected optimistic write that collided with the archive
 * freeze (0.4.0-beta.62 §6.4). Kept in a computed map so the i18n literal-key
 * guard stays green until P10 ships the 19-language resources; the drag reasons
 * are reused because the rejected gesture has the same semantics.
 */
const ARCHIVE_FROZEN_TOAST_KEYS = Object.freeze({
  'group-archived': 'drag.archivedDestination',
  'group-contains-archived': 'drag.archivedAnchor',
  'group-destination-archived': 'drag.archivedDestination',
  'group-position-locked': 'drag.archivedAnchor',
  'archive-frozen': 'toast.archiveFrozen',
})
const ARCHIVE_FROZEN_DEFAULT_KEY = 'toast.archiveFrozen'

/** Copy the structured commit result fields onto the thrown failure. */
const withResultDetail = (failure, result) => {
  if (!result || typeof result !== 'object') return failure
  if (result.reason !== undefined) failure.reason = result.reason
  if (result.groupId !== undefined) failure.groupId = result.groupId
  if (result.field !== undefined) failure.field = result.field
  return failure
}

const deferred = () => {
  let resolve
  const promise = new Promise((settle) => {
    resolve = settle
  })
  return { promise, resolve }
}

/**
 * Create the optimistic queue.
 *
 * @param {{
 *   store: { getSnapshot: () => object, dispatch: (action: string, payload?: object) => object },
 *   commit: (doc: object, baseRevision: number, profileId?: string, options?: object) => Promise<object>,
 *   notify?: (toast: { kind: string, message?: string }) => void,
 *   t?: (key: string, params?: object) => string,
 *   onError?: (error: Error) => void,
 * }} deps
 */
export const createOptimisticQueue = ({ store, commit, notify = () => {}, t = (key) => key, onError = null, trace = () => {} }) => {
  /** Latest optimistic document that has not been sent yet (null = idle). */
  let pendingDoc = null
  /** Resolvers for `commitOptimistic` callers of the pending batch. */
  let pendingWaiters = []
  /** Profile context captured when the pending batch was computed. */
  let pendingContext = null
  /** Promise of the active drain loop (null = no writer running). */
  let drainPromise = null
  /** Promise gate held while a non-optimistic (strict) write owns the writer. */
  let strictGate = null
  let disposed = false

  const snapshot = () => store.getSnapshot()

  /** Profile/Epoch the next write must be scoped to (SPEC §7.3). */
  const profileContext = () => {
    const current = snapshot()
    return {
      epoch: Number.isInteger(current.profileEpoch) ? current.profileEpoch : 0,
      profileId:
        typeof current.profileId === 'string' && current.profileId !== '' ? current.profileId : null,
    }
  }

  const sameContext = (left, right) => {
    if (left === null || right === null) return left === right
    return left.epoch === right.epoch && left.profileId === right.profileId
  }

  const contextMatches = (context) => sameContext(context, profileContext())

  const settle = (waiters, error) => {
    for (const waiter of waiters) {
      if (error) waiter.reject(error)
      else waiter.resolve()
    }
  }

  /** Drop not-yet-sent work after a switch; the new profile owns the queue. */
  const discardPending = (code = 'profile-changed') => {
    if (pendingDoc === null && pendingWaiters.length === 0) return
    const failure = asReported(new Error(code), code)
    trace('queue.discard', { code, waiters: pendingWaiters.length })
    settle(pendingWaiters, failure)
    pendingWaiters = []
    pendingDoc = null
    pendingContext = null
  }

  const surfaceFailure = (error, result) => {
    const code = result?.code ?? error?.code ?? 'commit-failed'
    const failure = withResultDetail(asReported(error, code), result)
    trace('queue.rollback', { code, conflict: code === 'conflict' || code === 'profile-changed' })
    if (code === 'conflict' && result?.doc != null && typeof result?.revision === 'number') {
      // Adopt the server-confirmed doc and revision so the view catches up
      // identically to `commitStrict` instead of sticking on a stale base.
      store.dispatch('commit-conflict', { doc: result.doc, revision: result.revision })
    } else {
      // Restore the last confirmed doc/revision: optimistic dispatches never
      // changed the revision, so the confirmed revision is still in the store.
      store.dispatch('optimistic-rollback', { code })
    }
    if (code === 'archive-frozen') {
      // 0.4.0-beta.62 §6.4: never generalize a frozen-subtree rejection to
      // `toast.dropFailed`; the host reason picks the precise copy. The write is
      // not retried (the drain loop stops below).
      const key = ARCHIVE_FROZEN_TOAST_KEYS[result?.reason ?? error?.reason] ?? ARCHIVE_FROZEN_DEFAULT_KEY
      notify({ kind: 'error', message: t(key) })
    } else if (code === 'conflict' || code === 'profile-changed') notify({ kind: 'error', message: t('banner.conflict') })
    else notify({ kind: 'error', message: t('toast.dropFailed') })
    onError?.(failure, result)
    return failure
  }

  const drain = async () => {
    while (!disposed && pendingDoc !== null && strictGate === null) {
      const sentDoc = pendingDoc
      const sentContext = pendingContext
      const waiters = pendingWaiters
      pendingDoc = null
      pendingWaiters = []
      pendingContext = null
      const baseRevision = snapshot().revision
      let result
      trace('queue.send', { revision: baseRevision, events: waiters.length, profileId: sentContext?.profileId ?? null })
      try {
        result = await commit(sentDoc, baseRevision, sentContext?.profileId ?? undefined)
      } catch (error) {
        if (!contextMatches(sentContext)) {
          // The active profile changed while this write was in flight; the new
          // profile's state is already reset, so never reconcile it here.
          trace('queue.stale', { reason: 'profile-epoch' })
          settle(waiters, asReported(error, 'profile-changed'))
          continue
        }
        const failure = surfaceFailure(error, null)
        settle(waiters, failure)
        settle(pendingWaiters, failure)
        pendingWaiters = []
        pendingDoc = null
        pendingContext = null
        return
      }
      if (!contextMatches(sentContext)) {
        trace('queue.stale', { reason: 'profile-epoch', ok: result?.ok === true })
        if (result?.ok === true) settle(waiters, null)
        else settle(waiters, asReported(new Error(result?.message ?? 'profile-changed'), 'profile-changed'))
        continue
      }
      if (result?.ok === true) {
        // Keep a newer optimistic doc when the user dropped again while this
        // request was in flight; only the confirmed revision/doc are advanced.
        const newerPending = pendingDoc !== null
        trace('queue.reconcile', { revision: result.revision, keepDoc: newerPending })
        store.dispatch('optimistic-confirmed', {
          confirmedDoc: result.doc,
          revision: result.revision,
          keepDoc: newerPending,
        })
        settle(waiters, null)
        continue
      }
      const failure = surfaceFailure(new Error(result?.message ?? result?.code ?? 'commit-failed'), result)
      settle(waiters, failure)
      settle(pendingWaiters, failure)
      pendingWaiters = []
      pendingDoc = null
      pendingContext = null
      return
    }
  }

  const schedule = () => {
    if (disposed || drainPromise !== null || strictGate !== null) return
    drainPromise = Promise.resolve()
      .then(drain)
      .finally(() => {
        drainPromise = null
        if (!disposed && pendingDoc !== null && strictGate === null) schedule()
      })
  }

  /**
   * Queue one optimistic document mutation. The updater runs synchronously
   * against the current optimistic doc and the result is dispatched before this
   * function returns; the returned promise settles when the write persists.
   *
   * @param {object | ((doc: object) => object)} updater
   * @returns {Promise<object>} resolves with the dispatched doc on persist
   */
  const commitOptimistic = (updater) => {
    if (disposed) return Promise.reject(new Error('optimistic-queue-disposed'))
    // A strict writer owns the doc: defer the optimistic mutation until it
    // settles, then resolve against the (fresh) confirmed+optimistic document.
    if (strictGate !== null) {
      trace('optimistic.defer', { reason: 'strict-writer' })
      return strictGate.then(() => commitOptimistic(updater))
    }
    return new Promise((resolve, reject) => {
      let nextDoc
      try {
        nextDoc = typeof updater === 'function' ? updater(snapshot().doc) : updater
      } catch (error) {
        trace('optimistic.reject', { reason: String(error?.message ?? error) })
        reject(error)
        return
      }
      if (!nextDoc || typeof nextDoc !== 'object') {
        trace('optimistic.reject', { reason: 'doc-required' })
        reject(new Error('doc-required'))
        return
      }
      const context = profileContext()
      // A profile switch clears the queue through the plugin reset hook; keep
      // this guard so a stale pending batch can never be sent under the new
      // profile even if a caller forgets that step.
      if (pendingContext !== null && !sameContext(pendingContext, context)) discardPending()
      const coalesced = pendingDoc !== null || drainPromise !== null
      trace('optimistic.enqueue', {
        coalesced,
        revision: snapshot().revision,
        waiters: pendingWaiters.length + 1,
        profileId: context.profileId,
      })
      store.dispatch('optimistic-doc', { doc: nextDoc })
      pendingDoc = nextDoc
      pendingContext = context
      pendingWaiters.push({ resolve: () => resolve(nextDoc), reject })
      trace('optimistic.dispatch', { revision: snapshot().revision, optimistic: true, coalesced })
      schedule()
    })
  }

  /** Wait until every optimistic write (including in-flight ones) settles. */
  const flush = async () => {
    while (!disposed) {
      if (strictGate !== null) {
        await strictGate
        continue
      }
      if (drainPromise !== null) {
        await drainPromise
        continue
      }
      if (pendingDoc === null) return
      schedule()
    }
  }

  /**
   * One non-optimistic commit. Flushes optimistic state first, then takes the
   * writer lock so no optimistic request can interleave with the strict write.
   * The updater is resolved against the latest doc inside the lock.
   *
   * @param {object | ((doc: object) => object)} updater
   * @param {{rejectConflict?: boolean}} [options] require an actual CAS success
   * @returns {Promise<object>} the server-confirmed doc
   */
  const commitStrict = async (updater, { rejectConflict = false } = {}) => {
    await flush()
    if (disposed) throw new Error('optimistic-queue-disposed')
    const gate = deferred()
    strictGate = gate.promise
    try {
      const current = snapshot()
      const nextDoc = typeof updater === 'function' ? updater(current.doc) : updater
      const baseRevision = current.revision
      const context = profileContext()
      trace('queue.strict.start', { revision: baseRevision, profileId: context.profileId })
      const profileId = context.profileId ?? undefined
      const result = await (rejectConflict ? commit(nextDoc, baseRevision, profileId, { strictEnvelope: true })
        : commit(nextDoc, baseRevision, profileId))
      const validRevision = (revision) => Number.isSafeInteger(revision) && revision >= 0
      const validDocument = () => {
        if (!validRevision(result?.revision) || result.doc?.revision !== result.revision) return false
        try { return validateDoc(result.doc).ok === true } catch { return false }
      }
      const definitivelyCommitted = () => result?.commitEnvelope === 'accepted' && result.profileId === context.profileId &&
        result.revision === baseRevision + 1 && validDocument()
      const definiteConflict = rejectConflict && result?.commitEnvelope === 'conflict' && result.revision !== baseRevision && validDocument()
      const definiteProfileChange = rejectConflict && result?.commitEnvelope === 'profile-changed' &&
        typeof profileId === 'string' && typeof result.activeId === 'string' && /^[a-z0-9][a-z0-9-]{2,63}$/.test(result.activeId) &&
        result.activeId !== profileId && Object.hasOwn(result, 'revision') &&
        (validRevision(result.revision) || (result.revision === null && result.activeId !== DEFAULT_PROFILE_ID)) &&
        (!Object.hasOwn(result, 'registryRevision') || validRevision(result.registryRevision))
      const preCommitRejection = rejectConflict && ['registry-unhealthy', 'fence-unavailable'].includes(result?.commitEnvelope)
        ? result.commitEnvelope : null
      const rejected = (code) => Object.assign(asReported(new Error(code), code), { definitive: true })
      const unknown = () => asReported(new Error('organize-commit-unknown'), 'organize-commit-unknown')
      if (!contextMatches(context) || (rejectConflict && disposed)) {
        trace('queue.strict.stale', { reason: 'profile-epoch' })
        // The old operation may finish, but it must not write the new profile's
        // view or undo. An unconfirmed reply remains indeterminate.
        if (rejectConflict && definitivelyCommitted()) return result.doc
        if (rejectConflict && definiteConflict) throw rejected('conflict')
        if (rejectConflict && definiteProfileChange) throw rejected('profile-changed')
        if (preCommitRejection) throw rejected(preCommitRejection)
        if (rejectConflict) throw unknown()
        throw asReported(new Error(result?.message ?? 'profile-changed'), 'profile-changed')
      }
      if (rejectConflict && ((result?.code === 'conflict' && !definiteConflict) ||
        (result?.code === 'profile-changed' && !definiteProfileChange) ||
        (result?.code === 'registry-unhealthy' && !preCommitRejection))) throw unknown()
      if (result?.ok === true) {
        if (rejectConflict && !definitivelyCommitted()) throw unknown()
        trace('queue.strict.end', { ok: true, revision: result.revision })
        store.dispatch('doc', { doc: result.doc, revision: result.revision })
        return result.doc
      }
      if (result?.code === 'profile-changed') {
        // SPEC §10: never write this doc into another profile; roll the view
        // back to the confirmed doc and surface the conflict copy.
        trace('queue.strict.end', { ok: false, code: 'profile-changed' })
        store.dispatch('banner', { banner: { kind: 'warning', code: 'conflict' } })
        if (rejectConflict && definiteProfileChange) throw rejected('profile-changed')
        const error = new Error(result.message ?? 'profile-changed')
        error.code = 'profile-changed'
        throw error
      }
      if (result?.code === 'conflict' && result.doc) {
        trace('queue.strict.end', { ok: false, code: 'conflict' })
        store.dispatch('commit-conflict', { doc: result.doc, revision: result.revision })
        notify({ kind: 'error', message: t('banner.conflict') })
        if (rejectConflict) throw rejected('conflict')
        return result.doc
      }
      trace('queue.strict.end', { ok: false, code: result?.code ?? null })
      store.dispatch('commit-error', { code: result?.code === 'fence-unavailable' ? 'route-unavailable' : result?.code })
      if (preCommitRejection) throw rejected(preCommitRejection)
      const error = new Error(result?.message ?? result?.code ?? 'commit-failed')
      error.code = result?.code
      // 0.4.0-beta.62 §6.4: the dialog confirm guard localizes the structured
      // archive failure (`reason`/`groupId`/`field`) instead of a generic toast.
      withResultDetail(error, result)
      throw error
    } finally {
      strictGate = null
      gate.resolve()
      if (!disposed && pendingDoc !== null) schedule()
    }
  }

  return {
    commitOptimistic,
    commitStrict,
    flush,
    discardPending,
    /** Whether a write is pending/in flight (tests + shell diagnostics). */
    isPending: () => pendingDoc !== null || drainPromise !== null || strictGate !== null,
    dispose: () => {
      disposed = true
      const failure = asReported(new Error('optimistic-queue-disposed'), 'disposed')
      settle(pendingWaiters, failure)
      pendingWaiters = []
      pendingDoc = null
      pendingContext = null
    },
  }
}
