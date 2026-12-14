import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { join } from 'node:path'
import test from 'node:test'
import { captureManagedStorageRead } from '../../src/host/managed-storage-fence.js'
import { createOrganizeRunHost } from '../../src/host/organize-run-host.js'
import { createTestProfileManager, makeTempProfileHome, PROFILE_ID } from './helpers.js'

const linkDirectory = (target, path) => fs.symlink(target, path, process.platform === 'win32' ? 'junction' : 'dir')
const empty = { version: 1, groups: [], ungrouped: [] }

for (const file of ['defaultFilePath', 'registryFilePath']) {
  test(`directory aliases share the ${file} freshness key before and after creation`, async (t) => {
    const home = await makeTempProfileHome()
    t.after(home.cleanup)
    const aliasDir = join(home.dir, 'alias')
    await linkDirectory(home.storageDir, aliasDir)
    const suffix = ['not-yet-created', 'nested']
    const direct = createTestProfileManager(home, { storageDir: join(home.storageDir, ...suffix) })
    const viaAlias = createTestProfileManager(home, { storageDir: join(aliasDir, ...suffix) })
    await assert.rejects(fs.stat(direct[file]), { code: 'ENOENT' })
    const initial = captureManagedStorageRead([direct[file]])
    assert.equal(initial(), true)
    if (file === 'defaultFilePath') {
      assert.equal((await viaAlias.storeFor('default').commit(0, empty)).kind, 'ok')
    } else {
      assert.equal((await viaAlias.registry.createProfile({ baseRevision: 0, id: PROFILE_ID, name: 'Other' })).kind, 'ok')
    }
    assert.equal(initial(), false, 'a write admitted through the alias must invalidate a pre-creation direct read')
    await fs.stat(viaAlias[file])
    const afterCreate = captureManagedStorageRead([viaAlias[file]])
    assert.equal(afterCreate(), true)
    if (file === 'defaultFilePath') {
      assert.equal((await direct.storeFor('default').commit(1, empty)).kind, 'ok')
    } else {
      assert.equal((await direct.registry.activateProfile({ id: 'default', expectedRegistryRevision: 1 })).kind, 'ok')
    }
    assert.equal(afterCreate(), false, 'the key stays shared after the target is present')
  })
}

test('does not manufacture a missing-file key below a non-directory or dangling link', async (t) => {
  const home = await makeTempProfileHome()
  t.after(home.cleanup)
  const file = join(home.storageDir, 'regular-file')
  const dangling = join(home.dir, 'dangling')
  await fs.writeFile(file, 'fixture')
  await linkDirectory(join(home.dir, 'absent-target'), dangling)
  assert.throws(() => captureManagedStorageRead([join(file, 'child')]), { code: 'ENOTDIR' })
  assert.throws(() => captureManagedStorageRead([join(dangling, 'child')]), { code: 'ENOENT' })
})

test('remount through the direct path retries the exact alias lease opened before storage existed', async (t) => {
  const home = await makeTempProfileHome()
  const aliasDir = join(home.dir, 'alias')
  await linkDirectory(home.storageDir, aliasDir)
  const suffix = ['future', 'storages']
  const originalPath = join(aliasDir, ...suffix)
  const directPath = join(home.storageDir, ...suffix)
  const first = createOrganizeRunHost({ storageDir: originalPath })
  let second
  let block = true
  t.after(async () => {
    block = false
    try {
      await second?.dispose()
      await first.dispose()
    } finally {
      t.mock.restoreAll()
      syncBuiltinESMExports()
      await home.cleanup()
    }
  })
  await assert.rejects(fs.stat(directPath), { code: 'ENOENT' })
  await first.get()
  const [claim] = await fs.readdir(directPath)
  const unlink = fs.unlink
  let attempts = 0
  t.mock.method(fs, 'unlink', async (path) => {
    if (path === join(originalPath, claim)) {
      attempts += 1
      if (block) throw Object.assign(new Error('simulated sharing violation'), { code: 'EBUSY' })
    }
    return unlink(path)
  })
  syncBuiltinESMExports()
  assert.equal(await first.dispose(), false)
  assert.deepEqual(await fs.readdir(directPath), [claim])
  assert.equal(attempts, 4)
  block = false
  second = createOrganizeRunHost({ storageDir: directPath })
  await second.get()
  assert.equal(attempts, 5)
  const names = await fs.readdir(directPath)
  assert.equal(names.length, 1)
  assert.notEqual(names[0], claim)
})
