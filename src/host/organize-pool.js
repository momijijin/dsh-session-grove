/**
 * Shared bounded-concurrency worker pool for auto-organize host phases.
 *
 * Unifies quick batch execution, deep summary execution, and deep cluster
 * batch execution around one pool with:
 * - bounded parallelism (`<= concurrency`);
 * - sibling abort propagation (first fatal error aborts all sibling workers
 *   immediately and prevents queued items from starting);
 * - clean worker join before settlement (never abandons in-flight streams);
 * - exact live `inFlight` tracking (decremented in `finally` before any
 *   post-settlement callback runs, always returning to `0`);
 * - deterministic result ordering matching input indices.
 */

const clampConcurrency = (concurrency, count) => {
  const raw = Math.floor(Number(concurrency))
  const limit = Number.isFinite(raw) && raw > 0 ? raw : 1
  return Math.min(limit, count)
}

/**
 * Run `worker` across `items` with bounded concurrency, sibling abort
 * propagation, and live `inFlight` accounting.
 *
 * @template T, R
 * @param {readonly T[]} items
 * @param {{
 *   concurrency?: number,
 *   signal?: AbortSignal,
 *   onInFlight?: (inFlight: number) => void,
 *   onActive?: (delta: number, inFlight: number) => void,
 *   onResult?: (value: any, context: object) => R,
 *   onError?: (error: unknown, context: object) => 'continue' | void,
 *   mapAbortError?: (reason: unknown) => unknown,
 * }} [options]
 * @param {(item: T, context: {
 *   item: T,
 *   index: number,
 *   workIndex: number,
 *   workTotal: number,
 *   signal: AbortSignal,
 *   callerSignal: AbortSignal | undefined,
 *   siblingSignal: AbortSignal,
 *   abort: (reason?: unknown) => void,
 * }) => Promise<any> | any} worker
 * @returns {Promise<R[]>}
 */
export const runConcurrentPool = async (
  items,
  {
    concurrency = 1,
    signal,
    onInFlight,
    onActive,
    onResult,
    onError,
    mapAbortError,
  } = {},
  worker,
) => {
  const list = Array.isArray(items) ? items : []
  signal?.throwIfAborted()
  if (list.length === 0) return []

  const siblings = new AbortController()
  const shared = signal ? AbortSignal.any([signal, siblings.signal]) : siblings.signal
  const abort = (reason) => siblings.abort(reason)
  const results = new Array(list.length).fill(undefined)
  let cursor = 0
  let inFlight = 0

  const track = (delta) => {
    inFlight += delta
    onActive?.(delta, inFlight)
    onInFlight?.(inFlight)
  }

  const slot = async () => {
    while (!shared.aborted) {
      const index = cursor
      if (index >= list.length) return
      cursor += 1
      const item = list[index]
      const context = {
        item,
        index,
        workIndex: index + 1,
        workTotal: list.length,
        signal: shared,
        callerSignal: signal,
        siblingSignal: siblings.signal,
        abort,
      }
      let value
      let failed = false
      let caught
      try {
        track(1)
        value = await worker(item, context)
      } catch (error) {
        failed = true
        caught = error
      } finally {
        track(-1)
      }
      if (failed) {
        if (onError) {
          let action
          try {
            action = onError(caught, context)
          } catch (error) {
            abort(error)
            return
          }
          if (action === 'continue' && !shared.aborted) continue
        } else {
          abort(caught)
        }
        return
      }
      if (onResult) {
        try {
          const mapped = onResult(value, context)
          if (!shared.aborted) results[index] = mapped
        } catch (error) {
          abort(error)
          return
        }
      } else if (!shared.aborted) {
        results[index] = value
      }
    }
  }

  const poolSize = clampConcurrency(concurrency, list.length)
  // Workers catch their own failures, so this joins all in-flight slots
  // cleanly rather than abandoning a sibling still draining on abort.
  await Promise.all(Array.from({ length: poolSize }, () => slot()))
  signal?.throwIfAborted()
  if (siblings.signal.aborted) {
    const reason = siblings.signal.reason
    throw mapAbortError ? mapAbortError(reason) : reason
  }
  return results
}
