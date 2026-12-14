/**
 * Verify the committed lib/ output matches a fresh build from src/.
 *
 * Builds into a system temp directory and compares normalized whole-directory
 * content hashes; the repository's lib/ is never modified. A stale bundle, any
 * unexpected leftover file in lib/ (such as obsolete client.locale-*.js chunks),
 * or any leftover `require.async` reference fails.
 */
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { tmpdir } from 'node:os'

const root = process.cwd()
const libDir = join(root, 'lib')
if (!existsSync(libDir)) {
  console.error('lib freshness: lib/ does not exist; run npm run build')
  process.exit(1)
}
const committedClient = join(libDir, 'client.js')
if (!existsSync(committedClient)) {
  console.error('lib freshness: lib/client.js does not exist; run npm run build')
  process.exit(1)
}

const walk = (dir, out = []) => {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) walk(path, out)
    else if (entry.isFile()) out.push(path)
  }
  return out
}
const normalize = (file) => readFileSync(file, 'utf8').replaceAll('\r\n', '\n')
const digest = (dir) => {
  const hash = createHash('sha256')
  for (const file of walk(dir).sort()) {
    hash.update(relative(dir, file).replaceAll('\\', '/'))
    hash.update('\0')
    hash.update(normalize(file))
    hash.update('\0')
  }
  return hash.digest('hex')
}

if (/\brequire\.async\b/.test(normalize(committedClient))) {
  console.error('lib freshness: FAILED; lib/client.js must not reference require.async')
  process.exit(1)
}

const expected = digest(libDir)
const tmp = mkdtempSync(join(tmpdir(), 'dsh-grove-lib-'))
execFileSync(process.execPath, [join(root, 'scripts', 'build-client.mjs')], {
  cwd: root,
  stdio: 'inherit',
  env: { ...process.env, DSH_GROVE_BUILD_OUT: tmp },
})
const builtClient = join(tmp, 'client.js')
if (!existsSync(builtClient)) {
  console.error('lib freshness: FAILED; build did not emit client.js')
  process.exit(1)
}
if (/\brequire\.async\b/.test(normalize(builtClient))) {
  console.error('lib freshness: FAILED; freshly built client.js must not reference require.async')
  process.exit(1)
}
const built = digest(tmp)
if (expected !== built) {
  console.error(`lib freshness: FAILED; lib/ is stale (${expected.slice(0, 12)} -> ${built.slice(0, 12)})`)
  process.exit(1)
}
console.log(`lib freshness: OK (${expected.slice(0, 12)})`)
