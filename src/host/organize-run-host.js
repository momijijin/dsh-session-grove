import { randomUUID } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { resolve } from 'node:path'
import { createOrganizeRunCoordinator } from './organize-run-coordinator.js'
import { openOrganizeRunRecovery } from './organize-run-recovery.js'

// A host remount can re-evaluate this module. Keep the exact release handle
// in the host realm until it releases; the durable claim still fences other
// processes. Released entries are removed from this map.
const ownerRegistry = Symbol.for('dsh-session-grove.organize-run-owners.v1')
const owners = (globalThis[ownerRegistry] ??= new Map())
const errorFor = (code, status) => Object.assign(new Error(code), { code, status })
const busy = () => errorFor('organize-run-owner-busy', 409)
const disposed = () => errorFor('organize-run-disposed', 409)

const storageKey = (storageDir) => {
  if (!storageDir) return null
  let path = resolve(storageDir)
  try { path = realpathSync.native(path) } catch { /* new storage directory */ }
  return process.platform === 'win32' ? path.toLowerCase() : path
}

/** A lazy mount generation. Its exact release survives a failed Cordis teardown. */
export const createOrganizeRunHost = ({ storageDir, now, log = () => {}, ...controls }) => {
  const hostEpoch = randomUUID()
  const key = storageKey(storageDir)
  let mount
  let closed = false

  const forget = (entry) => {
    if (owners.get(key) === entry) owners.delete(key)
    if (mount === entry) mount = undefined
  }

  const release = (entry) => {
    entry.closing = true
    if (entry.releasing) return entry.releasing
    // If initialized, dispose synchronously fences ready/dispatch and revokes
    // before the first await. During initialization the same handle is awaited.
    const dispose = () => (entry.coordinator ?? entry.recovery)?.dispose()
    let stopped
    try {
      stopped = entry.recovery ? dispose() : entry.open.then(dispose)
    } catch (error) {
      stopped = Promise.reject(error)
    }
    entry.releasing = Promise.resolve(stopped).then(() => {
      forget(entry)
      return true
    }, () => {
      // Keep entry (and its exact coordinator/recovery handle), not the
      // rejected promise. A later dispose or remount retries only that claim.
      entry.releasing = undefined
      log({ event: 'io', hostEpoch, operation: 'dispose', code: 'organize-run-io' })
      return false
    })
    return entry.releasing
  }

  const get = async () => {
    if (closed) throw disposed()
    if (key === null) throw errorFor('organize-run-io', 500)
    const previous = owners.get(key)
    if (previous && previous !== mount) {
      if (!previous.closing || previous.releasing) throw busy()
      if (!(await previous.release())) throw busy()
      return get()
    }
    if (!mount) {
      const entry = { release: () => release(entry) }
      owners.set(key, entry)
      mount = entry
      entry.open = openOrganizeRunRecovery({ storageDir, hostEpoch, now }).then((recovery) => {
        entry.recovery = recovery
        entry.coordinator = createOrganizeRunCoordinator({ ...controls, recovery, hostEpoch, now, log })
        return { coordinator: entry.coordinator }
      }).catch((error) => {
        const failure = error?.code === 'organize-run-owner-busy' ? busy() : errorFor('organize-run-io', 500)
        log({ event: 'io', hostEpoch, operation: 'open', code: failure.code })
        if (!entry.closing && !entry.recovery) forget(entry)
        return { failure }
      })
    }
    const { coordinator, failure } = await mount.open
    if (closed) throw disposed()
    if (failure) throw failure
    await coordinator.initialize()
    if (closed) throw disposed()
    return coordinator
  }

  return {
    get,
    logWorker: (event) => mount?.coordinator?.logWorker(event),
    dispose: () => {
      closed = true
      return mount && release(mount)
    },
  }
}
