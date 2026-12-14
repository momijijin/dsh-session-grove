/**
 * Verify the committed lib/client.js output matches a fresh build from src/.
 *
 * Builds into a system temp directory and compares normalized content hashes;
 * the repository's lib/ is never modified. A stale bundle (or a source change
 * without a rebuild, or any leftover `require.async` call) fails.
 */
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const root = process.cwd()
const libDir = join(root, 'lib')
const committedClient = join(libDir, 'client.js')
if (!existsSync(committedClient)) {
  console.error('lib freshness: lib/client.js does not exist; run npm run build')
  process.exit(1)
}

const normalize = (file) => readFileSync(file, 'utf8').replaceAll('\r\n', '\n')
const hashText = (text) => createHash('sha256').update(text).digest('hex')

const committedText = normalize(committedClient)
if (/\brequire\.async\b/.test(committedText)) {
  console.error('lib freshness: FAILED; lib/client.js must not reference require.async')
  process.exit(1)
}

const expected = hashText(committedText)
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
const builtText = normalize(builtClient)
if (/\brequire\.async\b/.test(builtText)) {
  console.error('lib freshness: FAILED; freshly built client.js must not reference require.async')
  process.exit(1)
}
const built = hashText(builtText)
if (expected !== built) {
  console.error(`lib freshness: FAILED; lib/client.js is stale (${expected.slice(0, 12)} -> ${built.slice(0, 12)})`)
  process.exit(1)
}

const legacyChunks = readdirSync(libDir).filter((name) => /^client\.locale-.*\.js$/.test(name))
if (legacyChunks.length > 0) {
  console.log(`lib freshness: note (${legacyChunks.length} legacy client.locale-*.js file(s) pending release cleanup)`)
}
console.log(`lib freshness: OK (${expected.slice(0, 12)})`)
