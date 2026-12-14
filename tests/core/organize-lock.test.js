import test from 'node:test'
import assert from 'node:assert/strict'
import {
  acquireDecision,
  lockStateAt,
  nextHeartbeat,
  parseLockRecord,
} from '../../src/core/organize-lock.js'
import {
  LOCK_ACQUIRE_JITTER_MS,
  LOCK_HEARTBEAT_MS,
  LOCK_TTL_MS,
} from '../../src/core/organize-limits.js'

const record = (overrides = {}) => ({
  token: 'org-a',
  windowId: 'win-a',
  profileId: 'default',
  phase: 'running',
  startedAt: 1000,
  heartbeatAt: 1000,
  expiresAt: 61000,
  ...overrides,
})

test('lock limits pin the 60s release, 5s heartbeat and 50ms acquire jitter', () => {
  assert.equal(LOCK_TTL_MS, 60_000)
  assert.equal(LOCK_HEARTBEAT_MS, 5_000)
  assert.equal(LOCK_ACQUIRE_JITTER_MS, 50)
})

test('parseLockRecord accepts the canonical record and rejects malformed storage', () => {
  const parsed = parseLockRecord(JSON.stringify(record()))
  assert.deepEqual(parsed, record())

  assert.equal(parseLockRecord(null), null)
  assert.equal(parseLockRecord(''), null)
  assert.equal(parseLockRecord('not json'), null)
  assert.equal(parseLockRecord('null'), null)
  assert.equal(parseLockRecord('[]'), null)
  assert.equal(parseLockRecord(JSON.stringify({ ...record(), token: '' })), null)
  assert.equal(parseLockRecord(JSON.stringify({ ...record(), token: 42 })), null)
  assert.equal(parseLockRecord(JSON.stringify({ ...record(), heartbeatAt: 'soon' })), null)
  assert.equal(parseLockRecord(JSON.stringify({ ...record(), heartbeatAt: undefined })), null)
  assert.equal(parseLockRecord(JSON.stringify({ ...record(), startedAt: null })), null)
  assert.equal(parseLockRecord(JSON.stringify({ ...record(), expiresAt: 0 })), null)
  assert.equal(parseLockRecord(JSON.stringify({ ...record(), phase: 'napping' })), null)
  assert.equal(parseLockRecord(JSON.stringify({ ...record(), windowId: 7 })), null)
  assert.equal(parseLockRecord(JSON.stringify({ ...record(), profileId: null })), null)
})

test('lockStateAt treats the exact 60s heartbeat boundary as expired', () => {
  const held = record()
  assert.equal(lockStateAt(null, 1000), 'free')
  assert.equal(lockStateAt(undefined, 1000), 'free')
  assert.equal(lockStateAt({ token: 'x' }, 1000), 'free')
  assert.equal(lockStateAt(held, 1000), 'held')
  assert.equal(lockStateAt(held, 1000 + LOCK_TTL_MS - 1), 'held')
  assert.equal(lockStateAt(held, 1000 + LOCK_TTL_MS), 'expired')
  assert.equal(lockStateAt(held, 1000 + LOCK_TTL_MS + 1), 'expired')
  // A clock that moved backwards must not steal a live lock.
  assert.equal(lockStateAt(held, 0), 'held')
  assert.equal(lockStateAt(held, Number.NaN), 'free')
})

test('acquireDecision waits on live foreign locks, steals expired ones and re-enters its own', () => {
  const mine = record({ token: 'org-mine', windowId: 'win-mine' })
  assert.equal(acquireDecision(null, mine, 1000), 'acquire')
  assert.equal(acquireDecision({ token: 'x' }, mine, 1000), 'acquire')
  assert.equal(acquireDecision(record({ token: 'org-other' }), mine, 1000), 'wait')
  assert.equal(acquireDecision(record({ token: 'org-other' }), null, 1000), 'wait')
  assert.equal(acquireDecision(record({ token: 'org-other' }), mine, 1000 + LOCK_TTL_MS), 'steal')
  assert.equal(acquireDecision(record({ token: 'org-other' }), mine, 1000 + LOCK_TTL_MS + 1), 'steal')
  assert.equal(acquireDecision(record({ token: 'org-mine' }), mine, 1000), 'acquire')
  assert.equal(acquireDecision(record({ token: 'org-mine' }), mine, 1000 + LOCK_TTL_MS), 'acquire')
  assert.equal(acquireDecision(record({ token: 'org-mine' }), 'org-mine', 1000), 'acquire')
  assert.equal(acquireDecision(record({ token: 'org-other' }), 'org-mine', 1000), 'wait')
})

test('nextHeartbeat extends expiry without mutating the previous record', () => {
  const current = record()
  const next = nextHeartbeat(current, 2000)
  assert.notEqual(next, current)
  assert.deepEqual(next, { ...current, heartbeatAt: 2000, expiresAt: 2000 + LOCK_TTL_MS })
  assert.equal(current.heartbeatAt, 1000)
  assert.equal(current.expiresAt, 61000)

  assert.equal(nextHeartbeat(null, 2000), null)
  assert.equal(nextHeartbeat(current, Number.NaN), null)
})
