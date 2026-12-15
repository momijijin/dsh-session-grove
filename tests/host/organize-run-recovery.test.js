import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import fs, { mkdir, mkdtemp, readFile, readdir, rm, utimes, writeFile } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import test from 'node:test'

import { openOrganizeRunRecovery } from '../../src/host/organize-run-recovery.js'

const fields = ['hostEpoch', 'profileId', 'runId', 'state', 'updatedAt']
const markerName = 'organize-run-recovery.json'
const claimPrefix = 'organize-run-claim-'
const busy = { code: 'organize-run-owner-busy' }
const invalid = { code: 'organize-run-recovery-invalid' }
const marker = (hostEpoch, state = 'running') => ({
  runId: `run-${hostEpoch}`, profileId: 'profile-a', hostEpoch, state, updatedAt: 123,
})

const versioned = (active) => ({ version: 1, active, lastReceipt: null })

const fixture = async (t) => {
  const storageDir = await mkdtemp(join(tmpdir(), 'dsg-run-recovery-'))
  const cleanups = []
  t.after(async () => {
    try {
      await Promise.all(cleanups.map((cleanup) => cleanup()))
    } finally {
      await rm(storageDir, { recursive: true, force: true })
    }
  })
  return {
    storageDir,
    cleanups,
    markerPath: join(storageDir, markerName),
    claimNames: async () => (await readdir(storageDir)).filter((name) => name.startsWith(claimPrefix)),
    open: (hostEpoch, overrides) => openOrganizeRunRecovery({ storageDir, hostEpoch, ...overrides }),
  }
}

const moduleUrl = new URL('../../src/host/organize-run-recovery.js', import.meta.url).href
const processCode = `
  import { once } from 'node:events';
  import { openOrganizeRunRecovery } from ${JSON.stringify(moduleUrl)};

  const [{storageDir, hostEpoch, marker}] = await once(process, 'message');
  let recovery;
  try {
    recovery = await openOrganizeRunRecovery({ storageDir, hostEpoch });
  } catch (error) {
    process.send({ acquired: false, code: error.code });
    process.disconnect();
  }
  if (recovery) {
    await recovery.write({ version: 1, active: marker, lastReceipt: null }, await recovery.load());
    const command = once(process, 'message');
    process.send({ acquired: true });
    if ((await command)[0] === 'dispose') await recovery.dispose();
    process.disconnect();
  }
`

const contender = ({ storageDir, cleanups }, hostEpoch) => {
  const child = spawn(process.execPath, ['--input-type=module', '-e', processCode], {
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  })
  const closed = once(child, 'close')
  cleanups.push(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill()
    await closed
  })
  return {
    attempt: async () => {
      const result = once(child, 'message')
      child.send({ storageDir, hostEpoch, marker: marker(hostEpoch) })
      return Promise.race([
        result.then(([message]) => message),
        closed.then(([code]) => { throw new Error(`Claim process exited without replying (${code})`) }),
      ])
    },
    finish: async (command) => {
      if (command) child.send(command)
      assert.deepEqual(await closed, [0, null])
    },
  }
}

const withTimeout = { timeout: 10_000 }

test('reads an old ready marker as metadata without rewriting it', async (t) => {
  const { open, markerPath } = await fixture(t)
  const first = await open('first')
  assert.equal(await first.load(), null)
  const original = marker('first', 'ready')
  await writeFile(markerPath, JSON.stringify(original))
  assert.deepEqual(await first.load(), original)
  await first.dispose()

  const beforeBoot = await readFile(markerPath, 'utf8')
  const persisted = JSON.parse(beforeBoot)
  assert.deepEqual(Object.keys(persisted).sort(), fields)
  assert.deepEqual(persisted, original)

  const restarted = await open('second')
  const restored = await restarted.load()
  assert.equal(restored.state, 'ready')
  assert.deepEqual(Object.keys(restored).sort(), fields)
  assert.deepEqual(restored, original)
  assert.equal(await readFile(markerPath, 'utf8'), beforeBoot)
  await restarted.dispose()
})

test('preserves old terminal markers after boot', async (t) => {
  const { open, markerPath } = await fixture(t)
  for (const state of ['empty', 'failed', 'cancelled', 'closed', 'expired', 'interrupted']) {
    const first = await open('first')
    const finished = marker('first', state)
    await writeFile(markerPath, JSON.stringify(finished))
    await first.dispose()

    const restarted = await open('second')
    assert.deepEqual(await restarted.load(), finished)
    await restarted.dispose()
  }
})

test('refuses a live owner despite old mtime', withTimeout, async (t) => {
  const env = await fixture(t)
  const owner = await env.open('first')
  await owner.write(versioned(marker('first')), await owner.load())
  const [claim] = await env.claimNames()
  const old = new Date('2000-01-01T00:00:00Z')
  await utimes(join(env.storageDir, claim), old, old)
  const before = await readFile(env.markerPath, 'utf8')

  const other = contender(env, 'second')
  assert.deepEqual(await other.attempt(), { acquired: false, code: busy.code })
  await other.finish()
  assert.equal(await readFile(env.markerPath, 'utf8'), before)
  assert.deepEqual(await env.claimNames(), [claim])
  await owner.write(versioned(marker('first', 'closed')), await owner.load())
  assert.equal((await owner.load()).active.state, 'closed')
  await owner.dispose()
})

test('dead owner is reclaimable', withTimeout, async (t) => {
  const env = await fixture(t)
  const oldProcess = contender(env, 'crashed')
  assert.deepEqual(await oldProcess.attempt(), { acquired: true })
  await oldProcess.finish('exit-without-dispose')
  const [deadClaim] = await env.claimNames()
  const groupPath = join(env.storageDir, 'dsh-session-grove.json')
  await writeFile(groupPath, 'unchanged group fixture')

  const current = await env.open('restarted')
  const activeClaims = await env.claimNames()
  assert.equal(activeClaims.length, 1)
  assert.notEqual(activeClaims[0], deadClaim)
  assert.deepEqual(await current.load(), versioned(marker('crashed')))
  assert.equal(await readFile(groupPath, 'utf8'), 'unchanged group fixture')
  await current.dispose()
  assert.deepEqual(await env.claimNames(), [])
})

test('never gives two live processes ownership', withTimeout, async (t) => {
  const env = await fixture(t)
  const original = await env.open('original')
  await original.write(versioned(marker('original', 'closed')), null)
  await original.dispose()
  const before = await readFile(env.markerPath, 'utf8')
  const candidates = [contender(env, 'a'), contender(env, 'b')]
  const outcomes = await Promise.all(candidates.map((entry) => entry.attempt()))
  const winners = outcomes.flatMap((result, index) => result.acquired ? [index] : [])
  assert.ok(winners.length <= 1, 'simultaneously live processes both acquired the same storage')
  for (const outcome of outcomes.filter((result) => !result.acquired)) assert.equal(outcome.code, busy.code)
  assert.equal((await env.claimNames()).length, winners.length)
  if (winners.length === 0) {
    assert.equal(await readFile(env.markerPath, 'utf8'), before)
  } else {
    assert.deepEqual(JSON.parse(await readFile(env.markerPath, 'utf8')), versioned(marker(winners[0] === 0 ? 'a' : 'b')))
  }
  await Promise.all(candidates.map((entry, index) => entry.finish(outcomes[index].acquired ? 'dispose' : undefined)))
  assert.deepEqual(await env.claimNames(), [])
})

test('uncertain liveness fails closed without deleting the claim or changing the marker', async (t) => {
  const env = await fixture(t)
  const owner = await env.open('first', { pid: process.pid === 1 ? 2 : 1 })
  const [originalClaim] = await env.claimNames()
  await owner.write(versioned(marker('first')), await owner.load())
  const before = await readFile(env.markerPath, 'utf8')

  for (const isAlive of [() => undefined, async () => null, () => 0, () => { throw new Error('unknown') }]) {
    await assert.rejects(env.open('second', { isAlive }), busy)
    assert.deepEqual(await env.claimNames(), [originalClaim])
    assert.equal(await readFile(env.markerPath, 'utf8'), before)
  }
  await owner.dispose()
})

test('does not remove or ignore a non-file claim', async (t) => {
  const env = await fixture(t)
  const claimDirectory = `${claimPrefix}123-${'a'.repeat(32)}`
  const path = join(env.storageDir, claimDirectory)
  await mkdir(path)
  const sentinel = join(path, 'preserve.txt')
  await writeFile(sentinel, 'not a claim file')
  await assert.rejects(env.open('first', { isAlive: () => false }), busy)
  assert.equal(await readFile(sentinel, 'utf8'), 'not a claim file')
  assert.deepEqual(await env.claimNames(), [claimDirectory])
})

test('dispose fences the old handle and waits for its pending writes', async (t) => {
  const env = await fixture(t)
  const owner = await env.open('first')
  await assert.rejects(env.open('first', { isAlive: () => false }), busy)
  const queued = versioned(marker('first', 'queued'))
  const running = versioned(marker('first', 'running'))
  const writes = [owner.write(queued, null), owner.write(running, queued)]
  const dispose = owner.dispose()
  await dispose
  const current = await env.open('second')
  const [currentClaim] = await env.claimNames()
  assert.equal(JSON.parse(await readFile(env.markerPath, 'utf8')).active.state, 'running')
  await Promise.all(writes)
  await assert.rejects(owner.write(versioned(marker('first', 'closed')), null))
  await assert.rejects(owner.load())
  await owner.dispose()
  assert.deepEqual(await env.claimNames(), [currentClaim])
  assert.deepEqual(await current.load(), versioned(marker('first', 'running')))
  await current.dispose()
})

// Exercise the real filesystem except for the selected unlink sharing violation.
const injectUnlinkBusy = (t, isBlocked) => {
  const original = fs.unlink
  const failure = Object.assign(new Error('simulated sharing violation'), { code: 'EBUSY' })
  t.mock.method(fs, 'unlink', async (path) => {
    if (isBlocked(path)) throw failure
    return original(path)
  })
  syncBuiltinESMExports()
  t.after(() => {
    t.mock.restoreAll()
    syncBuiltinESMExports()
  })
  return failure
}

test('dispose coalesces retries without reopening admission after an unlink failure', async (t) => {
  const env = await fixture(t)
  const owner = await env.open('first')
  await owner.write(versioned(marker('first')), await owner.load())
  const before = await readFile(env.markerPath, 'utf8')
  const [claim] = await env.claimNames()
  let stillBlocked = true
  let attempts = 0
  const failure = injectUnlinkBusy(t, (path) => {
    if (path !== join(env.storageDir, claim)) return false
    attempts += 1
    return stillBlocked
  })

  const firstRelease = owner.dispose()
  assert.equal(owner.dispose(), firstRelease)
  await assert.rejects(firstRelease, (error) => error === failure)
  await assert.rejects(owner.load())
  await assert.rejects(owner.write(versioned(marker('first', 'closed')), null))
  await assert.rejects(env.open('second'), busy)
  assert.deepEqual(await env.claimNames(), [claim])
  assert.equal(await readFile(env.markerPath, 'utf8'), before)

  stillBlocked = false
  const secondRelease = owner.dispose()
  assert.equal(owner.dispose(), secondRelease)
  await secondRelease
  assert.equal(attempts, 5, 'four bounded attempts, then one successful later attempt')
  const current = await env.open('second')
  assert.deepEqual(await current.load(), versioned(marker('first')))
  await current.dispose()
})

test('a rejected contender retries unlinking only its own claim', async (t) => {
  const env = await fixture(t)
  const owner = await env.open('first')
  const [claim] = await env.claimNames()
  let transientBusy = true
  injectUnlinkBusy(t, (path) => {
    if (basename(path) === claim || !transientBusy) return false
    transientBusy = false
    return true
  })

  await assert.rejects(env.open('second'), busy)
  assert.deepEqual(await env.claimNames(), [claim])
  await owner.dispose()
})

test('a rejected contender surfaces exhausted claim cleanup without deleting the owner', async (t) => {
  const env = await fixture(t)
  const owner = await env.open('first')
  const [claim] = await env.claimNames()
  const attempted = []
  const failure = injectUnlinkBusy(t, (path) => {
    if (basename(path) === claim) return false
    attempted.push(basename(path))
    return true
  })

  await assert.rejects(env.open('second'), (error) => {
    assert.equal(error.code, 'organize-run-claim-cleanup-failed')
    assert.deepEqual(error.errors.map((cause) => cause.code), [busy.code, 'EBUSY'])
    assert.equal(error.errors[1], failure)
    return true
  })
  assert.equal(attempted.length, 4)
  const [orphan] = new Set(attempted)
  assert.deepEqual([...new Set(attempted)], [orphan])
  assert.notEqual(orphan, claim)
  assert.deepEqual((await env.claimNames()).sort(), [claim, orphan].sort())
  await owner.dispose()
  assert.deepEqual(await env.claimNames(), [orphan])
})

test('writes bounded scalar metadata and never replaces a valid marker on bad input', async (t) => {
  const env = await fixture(t)
  const owner = await env.open('first')
  const valid = versioned(marker('first', 'queued'))
  assert.equal(await owner.write(valid, null), 'written')
  assert.deepEqual(await owner.load(), valid)
  const before = await readFile(env.markerPath, 'utf8')
  for (const overrides of [
    { hostEpoch: 'someone-else' }, { runId: '' }, { runId: { text: 'not an identifier' } },
    { profileId: '界'.repeat(8_000) }, { state: 'preview' }, { updatedAt: null },
  ]) {
    await assert.rejects(owner.write(versioned({ ...marker('first'), ...overrides }), valid), invalid)
    assert.equal(await readFile(env.markerPath, 'utf8'), before)
  }
  await owner.dispose()
})

test('oversized and corrupt marker files are rejected without repair', async (t) => {
  const env = await fixture(t)
  const owner = await env.open('first')
  for (const text of [JSON.stringify({ ...marker('first'), extra: '界'.repeat(8_000) }), '{broken']) {
    await writeFile(env.markerPath, text)
    await assert.rejects(owner.load(), invalid)
    assert.equal(await readFile(env.markerPath, 'utf8'), text)
  }
  const oversize = Buffer.alloc(16 * 1024 * 1024 + 1, 0x20)
  await writeFile(env.markerPath, oversize)
  await assert.rejects(owner.load(), invalid)
  assert.deepEqual(await readFile(env.markerPath), oversize)
  await owner.dispose()
})

test('load projects only metadata even from an on-disk file with unknown keys', async (t) => {
  const env = await fixture(t)
  const owner = await env.open('first')
  const before = JSON.stringify({ ...marker('first'), progress: { text: 'not metadata' } })
  await writeFile(env.markerPath, before)
  assert.deepEqual(await owner.load(), marker('first'))
  assert.equal(await readFile(env.markerPath, 'utf8'), before)
  await owner.dispose()
})

test('an old reader rejects the new format even below its byte limit', async (t) => {
  const env = await fixture(t)
  const owner = await env.open('first')
  const next = versioned(marker('first', 'queued'))
  assert.equal(await owner.write(next, null), 'written')
  await owner.dispose()
  const bytes = await readFile(env.markerPath)
  assert.ok(bytes.length < 4096)
  const oldReader = (input) => {
    const projected = JSON.parse(input.toString('utf8'))
    for (const key of ['hostEpoch', 'runId', 'profileId']) {
      if (typeof projected[key] !== 'string' || projected[key].length === 0) throw new Error('invalid legacy marker')
    }
    assert.equal(typeof projected.state, 'string')
    assert.equal(Number.isFinite(projected.updatedAt), true)
    return projected
  }
  assert.deepEqual(oldReader(Buffer.from(JSON.stringify(marker('first', 'queued')))), marker('first', 'queued'))
  assert.throws(() => oldReader(bytes), /invalid legacy marker/)
  assert.deepEqual(await readFile(env.markerPath), bytes)
})

test('atomic rename failures reconcile under the current claim and preserve malformed authority', async (t) => {
  const env = await fixture(t)
  const owner = await env.open('first')
  const previous = versioned(marker('first', 'queued'))
  const next = versioned(marker('first', 'cancelled'))
  assert.equal(await owner.write(previous, null), 'written')
  let disposition = 'before'
  const rename = fs.rename
  t.mock.method(fs, 'rename', async (from, to) => {
    if (to !== env.markerPath) return rename(from, to)
    if (disposition === 'after') await rename(from, to)
    throw Object.assign(new Error('injected rename error'), { code: 'EIO' })
  })
  syncBuiltinESMExports()
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports() })
  assert.equal(await owner.write(next, previous), 'unchanged')
  assert.deepEqual(await owner.load(), previous)
  disposition = 'after'
  assert.equal(await owner.write(next, previous), 'written')
  assert.deepEqual(await owner.load(), next)
  const malformed = '{"version":1,"active":null,"lastReceipt":{"unexpected":true}}'
  await writeFile(env.markerPath, malformed)
  await assert.rejects(owner.write(previous, next), invalid)
  assert.equal(await readFile(env.markerPath, 'utf8'), malformed)
  await owner.dispose()
})

test('same-PID claim with different bootToken is reclaimed while same-process bootToken stays mutually exclusive', async (t) => {
  const env = await fixture(t)
  const firstBoot = '1111222233334444'
  const secondBoot = 'aaaabbbbccccdddd'

  const first = await env.open('epoch-1', { pid: process.pid, bootToken: firstBoot })
  const [firstClaim] = await env.claimNames()
  assert.match(firstClaim, new RegExp(`^organize-run-claim-${process.pid}-${firstBoot}[a-f0-9]{16}$`))

  // Same PID + same bootToken (in-process double mount) must fail closed even if isAlive returns false.
  await assert.rejects(
    env.open('epoch-same-boot', { pid: process.pid, bootToken: firstBoot, isAlive: () => false }),
    busy,
  )
  assert.deepEqual(await env.claimNames(), [firstClaim])

  // Same PID + different bootToken (PID-1 container restart / PID reuse) reclaims stale claim.
  const restarted = await env.open('epoch-2', { pid: process.pid, bootToken: secondBoot, isAlive: () => true })
  const claimsAfter = await env.claimNames()
  assert.equal(claimsAfter.length, 1)
  assert.notEqual(claimsAfter[0], firstClaim)
  assert.match(claimsAfter[0], new RegExp(`^organize-run-claim-${process.pid}-${secondBoot}[a-f0-9]{16}$`))

  await restarted.dispose()
  assert.deepEqual(await env.claimNames(), [])
  await first.dispose()
})

test('quarantineCorrupt copies corrupt marker aside and resets to idle v1 while load stays read-only', async (t) => {
  const env = await fixture(t)
  const owner = await env.open('first')
  const corrupt = '{"version":1,"active":broken'
  await writeFile(env.markerPath, corrupt, 'utf8')

  // load() stays strictly read-only.
  await assert.rejects(owner.load(), invalid)
  assert.equal(await readFile(env.markerPath, 'utf8'), corrupt)

  const quarantined = await owner.quarantineCorrupt()
  assert.match(quarantined.quarantinedTo, /organize-run-recovery\.corrupt-.*\.json$/)
  assert.equal(await readFile(quarantined.quarantinedTo, 'utf8'), corrupt)
  assert.deepEqual(quarantined.record, { version: 1, active: null, lastReceipt: null })
  assert.deepEqual(await owner.load(), { version: 1, active: null, lastReceipt: null })
  await owner.dispose()
})
