import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createOrganizeLock } from '../../src/client/organize-lock.js'
import { LOCK_HEARTBEAT_MS, LOCK_TTL_MS } from '../../src/core/organize-limits.js'
import { ORGANIZE_LOCK_KEY } from '../../src/client/state/persistence.js'

const fakeStorage = () => {
  const map = new Map()
  return {
    map,
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => {
      map.set(key, String(value))
    },
    removeItem: (key) => {
      map.delete(key)
    },
  }
}

const fakeEvents = () => {
  const listeners = new Map()
  return {
    listeners,
    addEventListener: (type, handler) => {
      const list = listeners.get(type) ?? []
      list.push(handler)
      listeners.set(type, list)
    },
    removeEventListener: (type, handler) => {
      const list = listeners.get(type) ?? []
      listeners.set(
        type,
        list.filter((candidate) => candidate !== handler),
      )
    },
    dispatch: (type, event) => {
      for (const handler of listeners.get(type) ?? []) handler(event)
    },
  }
}

const createHarness = () => {
  const storage = fakeStorage()
  const windowRef = fakeEvents()
  const documentRef = { visibilityState: 'visible', ...fakeEvents() }
  const intervals = []
  const cleared = []
  let time = 1_000_000
  let ids = 0
  const lock = createOrganizeLock({
    storage,
    now: () => time,
    wait: async () => {},
    random: () => 0.5,
    uuid: (prefix) => `${prefix}-${(ids += 1)}`,
    setIntervalImpl: (handler, ms) => {
      const handle = { handler, ms, id: intervals.length + 1 }
      intervals.push(handle)
      return handle
    },
    clearIntervalImpl: (handle) => cleared.push(handle),
    windowRef,
    documentRef,
  })
  return {
    storage,
    windowRef,
    documentRef,
    intervals,
    cleared,
    lock,
    advance: (ms) => {
      time += ms
    },
    now: () => time,
    record: () => JSON.parse(storage.getItem(ORGANIZE_LOCK_KEY) ?? 'null'),
  }
}

test('acquire writes a phase/expiry record and starts exactly one 5s heartbeat', async () => {
  const harness = createHarness()
  const acquired = await harness.lock.acquire('default')
  assert.equal(acquired, true)
  const record = harness.record()
  assert.equal(typeof record.token, 'string')
  assert.equal(record.profileId, 'default')
  assert.equal(record.phase, 'estimating')
  assert.equal(record.heartbeatAt, harness.now())
  assert.equal(record.expiresAt, harness.now() + LOCK_TTL_MS)
  assert.equal(harness.intervals.length, 1, 'one heartbeat timer, no polling timer')
  assert.equal(harness.intervals[0].ms, LOCK_HEARTBEAT_MS)
  assert.deepEqual(harness.lock.getSnapshot(), {
    held: true,
    mine: true,
    other: false,
    phase: 'estimating',
    crashed: false,
  })
  assert.equal(await harness.lock.acquire('default'), true, 'a re-acquire is a no-op')
  assert.equal(harness.intervals.length, 1)
})

test('the heartbeat refreshes timestamps and re-writes the current phase (R4)', async () => {
  const harness = createHarness()
  await harness.lock.acquire('default')
  harness.advance(5_000)
  assert.equal(harness.lock.setPhase('running'), true)
  assert.equal(harness.record().phase, 'running')
  harness.advance(5_000)
  harness.intervals[0].handler()
  const record = harness.record()
  assert.equal(record.phase, 'running', 'the client side must add phase on every beat')
  assert.equal(record.heartbeatAt, harness.now())
  assert.equal(record.expiresAt, harness.now() + LOCK_TTL_MS)
  assert.equal(harness.lock.setPhase('bogus'), false)
  assert.equal(harness.record().phase, 'running')
})

test('release only deletes a record whose token still matches', async () => {
  const harness = createHarness()
  await harness.lock.acquire('default')
  assert.equal(harness.lock.release(), true)
  assert.equal(harness.storage.getItem(ORGANIZE_LOCK_KEY), null)
  assert.equal(harness.cleared.length, 1)
  assert.equal(harness.lock.getSnapshot().mine, false)

  // A stolen/replaced record must survive our release.
  await harness.lock.acquire('default')
  const secondMine = harness.record()
  harness.storage.setItem(
    ORGANIZE_LOCK_KEY,
    JSON.stringify({
      ...secondMine,
      token: 'org-foreign',
      windowId: 'win-foreign',
      heartbeatAt: harness.now(),
      expiresAt: harness.now() + LOCK_TTL_MS,
    }),
  )
  harness.lock.release()
  assert.equal(JSON.parse(harness.storage.getItem(ORGANIZE_LOCK_KEY)).token, 'org-foreign')
})

test('a second window waits while the first heartbeat is live', async () => {
  const storage = fakeStorage()
  let time = 1_000_000
  let ids = 0
  const make = () =>
    createOrganizeLock({
      storage,
      now: () => time,
      wait: async () => {},
      uuid: (prefix) => `${prefix}-${(ids += 1)}`,
      setIntervalImpl: () => ({ unref: () => {} }),
      clearIntervalImpl: () => {},
      windowRef: fakeEvents(),
      documentRef: { visibilityState: 'visible', ...fakeEvents() },
    })
  const first = make()
  const second = make()
  assert.equal(await first.acquire('default'), true)
  assert.equal(await second.acquire('default'), false)
  assert.equal(second.getSnapshot().other, true)
  assert.equal(second.getSnapshot().mine, false)
  assert.equal(second.takeStealNotice(), false, 'a live foreign lock is not a crash')
  first.dispose()
})

test('a heartbeat exactly 60s old is expired and can be stolen with one notice', async () => {
  const harness = createHarness()
  await harness.lock.acquire('default')
  const stale = harness.record()
  harness.lock.release()
  const expired = {
    ...stale,
    token: 'org-expired',
    windowId: 'win-expired',
    heartbeatAt: harness.now() - LOCK_TTL_MS,
    expiresAt: harness.now(),
  }
  harness.storage.setItem(ORGANIZE_LOCK_KEY, JSON.stringify(expired))
  assert.equal(await harness.lock.acquire('default'), true)
  assert.equal(harness.lock.takeStealNotice(), true, 'stealing an expired record reports the crash once')
  assert.equal(harness.lock.takeStealNotice(), false)
  assert.notEqual(harness.record().token, 'org-expired')
})

test('a write-then-read race loses the lock instead of assuming success', async () => {
  const storage = fakeStorage()
  const lock = createOrganizeLock({
    storage,
    now: () => 5_000,
    wait: async () => {},
    uuid: (prefix) => `${prefix}-mine`,
    setIntervalImpl: () => ({ unref: () => {} }),
    clearIntervalImpl: () => {},
    windowRef: fakeEvents(),
    documentRef: { visibilityState: 'visible', ...fakeEvents() },
  })
  // Another writer overwrites the key while we are in the jitter window.
  const originalSet = storage.setItem
  storage.setItem = (key, value) => {
    originalSet(key, value)
    originalSet(
      key,
      JSON.stringify({
        token: 'org-other',
        windowId: 'win-other',
        profileId: 'default',
        phase: 'estimating',
        startedAt: 5_000,
        heartbeatAt: 5_000,
        expiresAt: 65_000,
      }),
    )
  }
  assert.equal(await lock.acquire('default'), false)
  assert.equal(lock.getSnapshot().mine, false)
  assert.equal(lock.getSnapshot().other, true)
})

test('storage and visibilitychange signals refresh a foreign holder; other keys are ignored', async () => {
  const harness = createHarness()
  const seen = []
  harness.lock.subscribe((snapshot) => seen.push(snapshot.other))
  harness.windowRef.dispatch('storage', { key: 'unrelated-key' })
  assert.deepEqual(seen, [], 'an unrelated key does not notify')
  harness.storage.setItem(
    ORGANIZE_LOCK_KEY,
    JSON.stringify({
      token: 'org-other',
      windowId: 'win-other',
      profileId: 'default',
      phase: 'running',
      startedAt: harness.now(),
      heartbeatAt: harness.now(),
      expiresAt: harness.now() + LOCK_TTL_MS,
    }),
  )
  harness.windowRef.dispatch('storage', { key: ORGANIZE_LOCK_KEY })
  assert.deepEqual(seen, [true])
  assert.equal(harness.lock.getSnapshot().other, true)
  harness.storage.removeItem(ORGANIZE_LOCK_KEY)
  harness.documentRef.dispatch('visibilitychange', {})
  assert.equal(harness.lock.getSnapshot().other, false)
  harness.documentRef.visibilityState = 'hidden'
  const before = seen.length
  harness.documentRef.dispatch('visibilitychange', {})
  assert.equal(seen.length, before, 'a hidden window does not do the extra read')
  harness.documentRef.visibilityState = 'visible'
  harness.documentRef.dispatch('visibilitychange', {})
  assert.equal(seen.length, before + 1)
})

test('a broadcast event that removes our record drops the lock and the heartbeat', async () => {
  const harness = createHarness()
  await harness.lock.acquire('default')
  harness.storage.removeItem(ORGANIZE_LOCK_KEY)
  harness.windowRef.dispatch('storage', { key: ORGANIZE_LOCK_KEY })
  assert.equal(harness.lock.getSnapshot().mine, false)
  assert.equal(harness.cleared.length, 1, 'the lost lock stops its heartbeat')
})

test('refresh never creates a timer: only the 5s heartbeat exists', async () => {
  const harness = createHarness()
  await harness.lock.acquire('default')
  for (let index = 0; index < 20; index += 1) harness.lock.refresh()
  harness.windowRef.dispatch('storage', { key: ORGANIZE_LOCK_KEY })
  harness.documentRef.dispatch('visibilitychange', {})
  assert.equal(harness.intervals.length, 1)
  assert.equal(harness.intervals[0].ms, 5_000)
})

test('dispose releases the lock and removes both listeners', async () => {
  const harness = createHarness()
  await harness.lock.acquire('default')
  harness.lock.dispose()
  assert.equal(harness.storage.getItem(ORGANIZE_LOCK_KEY), null)
  assert.equal((harness.windowRef.listeners.get('storage') ?? []).length, 0)
  assert.equal((harness.documentRef.listeners.get('visibilitychange') ?? []).length, 0)
  assert.equal(await harness.lock.acquire('default'), false, 'a disposed lock cannot be acquired')
})

test('a delayed heartbeat and phase change never overwrite a replacement editor', async () => {
  const h = createHarness()
  await h.lock.acquire('default')
  const foreign = { ...h.record(), token: 'replacement', windowId: 'another-window' }
  h.storage.setItem(ORGANIZE_LOCK_KEY, JSON.stringify(foreign))
  h.intervals[0].handler()
  assert.deepEqual(h.record(), foreign)
  assert.equal(h.lock.setPhase('applying'), false)
  assert.equal(h.lock.getSnapshot().mine, false)
})

test('a blocked storage degrades to a single-window lock and ownsEditor stays true', async () => {
  const lock = createOrganizeLock({
    storage: {
      getItem: () => {
        throw new Error('blocked')
      },
      setItem: () => {
        throw new Error('blocked')
      },
      removeItem: () => {},
    },
    now: () => 1,
    wait: async () => {},
    uuid: (prefix) => `${prefix}-1`,
    setIntervalImpl: () => ({ unref: () => {} }),
    clearIntervalImpl: () => {},
    windowRef: fakeEvents(),
    documentRef: { visibilityState: 'visible', ...fakeEvents() },
  })
  assert.equal(lock.ownsEditor(), false)
  assert.equal(await lock.acquire('default'), true)
  assert.equal(lock.ownsEditor(), true, 'degraded single-window lock must report ownsEditor() === true')
  assert.equal(lock.getSnapshot().mine, true)
  assert.equal(lock.setPhase('running'), true)
  assert.equal(lock.getSnapshot().phase, 'running')
  assert.equal(lock.release(), true)
  assert.equal(lock.ownsEditor(), false)
  lock.dispose()
})

test('expired background-tab lease agrees between getSnapshot().mine and ownsEditor()', async () => {
  const harness = createHarness()
  assert.equal(await harness.lock.acquire('default'), true)
  assert.equal(harness.lock.ownsEditor(), true)
  assert.equal(harness.lock.getSnapshot().mine, true)

  // Advance past LOCK_TTL_MS without firing a heartbeat (throttled background tab).
  harness.advance(LOCK_TTL_MS + 1)
  assert.equal(harness.lock.ownsEditor(), false)
  const snapshot = harness.lock.getSnapshot()
  assert.equal(snapshot.mine, false)
  assert.equal(snapshot.held, false)
  assert.equal(snapshot.other, false)
  assert.equal(snapshot.phase, null)
  harness.lock.dispose()
})

test('no /organize/signal route or polling loop exists in the client lock', () => {
  const source = readFileSync(new URL('../../src/client/organize-lock.js', import.meta.url), 'utf8')
  assert.equal(source.includes('organizeSignal'), false)
  assert.equal(/['"`]\/?dsh-session-grove\/organize\/signal/.test(source), false, 'no signal route constant')
  assert.equal((source.match(/setTimeout\(/g) ?? []).length, 1, 'the only timeout is the injected jitter wait default')
  assert.equal(/\bwhile\s*\(/.test(source), false, 'no polling loop')
})
