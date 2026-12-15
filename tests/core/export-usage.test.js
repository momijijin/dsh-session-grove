import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { join, relative, resolve, sep } from 'node:path'

/**
 * Dead-export guard.
 *
 * Treats an export as dead when its name appears nowhere in `src/` outside its
 * own declaration/export statement: no other module references it and the
 * defining module does not use it internally. `src/index.js` and
 * `src/client/index.js` keep their Cordis dynamic entry names (`Config`/`apply`
 * /`inject`/`name`) even though the host resolves them reflectively instead of
 * importing them.
 *
 * Covers both `export const|let|var|function|class` declarations and local
 * `export { a, b as c }` export lists (excluding barrel re-exports
 * `export { ... } from '...'`, which are exercised through their consumers).
 */

const root = resolve(import.meta.dirname, '..', '..')
const srcDir = join(root, 'src')
const testsDir = join(root, 'tests')

/** Host/client entry points whose Cordis exports are resolved dynamically. */
const HOST_ENTRY = 'src/index.js'
const CLIENT_ENTRY = 'src/client/index.js'
/** Dynamic entry APIs: the host resolves these names off the module. */
const DYNAMIC_ENTRIES = new Map([
  [HOST_ENTRY, new Set(['Config', 'apply', 'inject', 'name'])],
  [CLIENT_ENTRY, new Set(['inject', 'name', 'apply'])],
])

/**
 * Explicit audited allowlist for pre-existing helper exports consumed only by
 * unit tests (`relativeFile:exportName`). Every entry is checked in reverse to
 * ensure it still exists in `src/` and is still exercised by `tests/`.
 */
export const TEST_ONLY_EXPORTS = new Set([
  'src/core/organize-apply.js:docContainsApplied',
  'src/core/organize-estimate.js:estimateQuick',
  'src/core/organize-estimate.js:estimateDeep',
  'src/core/organize-estimate.js:estimateCluster',
  'src/core/organize-plan.js:parseModelJson',
  'src/host/storage-health.js:inspectProfileRegistry',
])

const DECLARATION_PATTERN = /^[ \t]*export\s+(?:async\s+)?(?:const|let|var|function\s*\*?|class)\s+([A-Za-z_$][\w$]*)/gm
const LOCAL_EXPORT_LIST_PATTERN = /^[ \t]*export\s*\{([^}]*)\}(?!\s*from\b)/gm
const IDENTIFIER_PATTERN = /^[A-Za-z_$][\w$]*$/

const walk = (dir) =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) return walk(path)
    return entry.isFile() && entry.name.endsWith('.js') ? [path] : []
  })

const toRepoPath = (absolutePath) => relative(root, absolutePath).split(sep).join('/')

const escapeRegExp = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

const stripCommentsPreservingLines = (source) =>
  source
    .replace(/\/\*[\s\S]*?\*\//g, (match) => match.replace(/[^\r\n]/g, ' '))
    .replace(/\/\/[^\r\n]*/g, '')

const stripNonCode = (source) =>
  source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/[^\r\n]*/g, '')

const countReferences = (source, name) => {
  const pattern = new RegExp(`(?<![\\w$])${escapeRegExp(name)}(?![\\w$])`, 'g')
  return (stripNonCode(source).match(pattern) ?? []).length
}

const lineNumberAt = (source, index) => source.slice(0, index).split(/\r?\n/).length

const parseExportsFromFile = (path, source) => {
  const code = stripCommentsPreservingLines(source)
  const parsed = []
  DECLARATION_PATTERN.lastIndex = 0
  let match
  while ((match = DECLARATION_PATTERN.exec(code)) !== null) {
    parsed.push({
      path,
      name: match[1],
      localName: match[1],
      kind: 'declaration',
      line: lineNumberAt(code, match.index),
    })
  }
  LOCAL_EXPORT_LIST_PATTERN.lastIndex = 0
  while ((match = LOCAL_EXPORT_LIST_PATTERN.exec(code)) !== null) {
    const line = lineNumberAt(code, match.index)
    for (const rawItem of match[1].split(',')) {
      const item = rawItem.trim()
      if (!item) continue
      const parts = item.split(/\s+as\s+/)
      const localName = parts[0].trim()
      const exportedName = (parts[1] ?? parts[0]).trim()
      if (!IDENTIFIER_PATTERN.test(localName) || !IDENTIFIER_PATTERN.test(exportedName)) continue
      parsed.push({
        path,
        name: exportedName,
        localName,
        kind: 'list',
        line,
      })
    }
  }
  return parsed
}

const stripLocalExportLists = (source) => {
  const code = stripCommentsPreservingLines(source)
  LOCAL_EXPORT_LIST_PATTERN.lastIndex = 0
  return code.replace(LOCAL_EXPORT_LIST_PATTERN, (match) => match.replace(/[^\r\n]/g, ' '))
}

const ownSourceWithoutDefinition = (source, entry) => {
  if (entry.kind === 'declaration') {
    const ownLines = source.split(/\r?\n/)
    return ownLines.filter((_, index) => index + 1 !== entry.line).join('\n')
  }
  const withoutLists = stripLocalExportLists(source)
  const ownLines = withoutLists.split(/\r?\n/)
  const declPattern = new RegExp(
    `^[ \\t]*(?:async\\s+)?(?:const|let|var|function\\s*\\*?|class)\\s+${escapeRegExp(entry.localName)}(?![\\w$])`
  )
  const declIndex = ownLines.findIndex((line) => declPattern.test(line))
  return (declIndex === -1 ? ownLines : ownLines.filter((_, index) => index !== declIndex)).join('\n')
}

/**
 * @param {{ path: string, source: string }[]} files repository-relative paths
 * @returns {{ exports: { path: string, name: string, line: number }[], dead: { path: string, name: string, line: number }[] }}
 */
export const findDeadExports = (files) => {
  const sources = new Map(files.map((file) => [file.path, file.source]))
  const exports = files.flatMap((file) => parseExportsFromFile(file.path, file.source))
  const dead = []
  for (const entry of exports) {
    const dynamicApi = DYNAMIC_ENTRIES.get(entry.path)
    if (dynamicApi !== undefined && dynamicApi.has(entry.name)) continue
    if (TEST_ONLY_EXPORTS.has(`${entry.path}:${entry.name}`)) continue
    let outsideReferences = 0
    for (const [path, source] of sources) {
      if (path !== entry.path) outsideReferences += countReferences(source, entry.name)
    }
    const ownSource = ownSourceWithoutDefinition(sources.get(entry.path), entry)
    if (outsideReferences === 0 && countReferences(ownSource, entry.localName) === 0) {
      dead.push({ path: entry.path, name: entry.name, line: entry.line })
    }
  }
  return {
    exports: exports.map(({ path, name, line }) => ({ path, name, line })),
    dead,
  }
}

const readSourceFiles = () =>
  walk(srcDir).map((absolutePath) => ({
    path: toRepoPath(absolutePath),
    source: readFileSync(absolutePath, 'utf8'),
  }))

test('every exported declaration and local export list entry in src is referenced', () => {
  const files = readSourceFiles()
  const { exports, dead } = findDeadExports(files)
  assert.ok(exports.length > 100, `expected to parse the production export surface, parsed ${exports.length}`)
  const deadExports = dead.map((entry) => `${entry.path}:${entry.name}`).sort()
  assert.deepEqual(deadExports, [], `dead exports (no reference outside the declaration/export statement):\n${deadExports.join('\n')}`)
})

test('the dead-export scanner detects synthetic dead declarations and local export lists', () => {
  const fixture = [
    {
      path: 'src/alpha.js',
      source: [
        'export const usedByOther = 1',
        'export function locallyUsed() {}',
        'locallyUsed()',
        '// DeadClass is mentioned only in a comment',
        'export class DeadClass {}',
        'export const allowlistedInOtherFile = 2',
        'export const ordinaryIndexExport = 3',
        'const deadFn = () => 1',
        'const internalDead = () => 2',
        'const usedLocalList = () => 3',
        'const usedAcrossFiles = () => 4',
        'usedLocalList()',
        'export { deadFn, internalDead as aliasedDead, usedLocalList, usedAcrossFiles }',
        "export { BarrelReexport } from './other.js'",
      ].join('\n'),
    },
    {
      path: 'src/beta.js',
      source: [
        "import { usedByOther, usedAcrossFiles } from './alpha.js'",
        'console.log(usedByOther, usedAcrossFiles)',
      ].join('\n'),
    },
    {
      path: 'src/index.js',
      source: [
        'export const Config = {}',
        'export function apply() {}',
        'export const inject = []',
        'export const name = "dsh-session-grove"',
        'export const helper = 1',
      ].join('\n'),
    },
  ]
  const { exports, dead } = findDeadExports(fixture)
  assert.equal(exports.length, 14)
  assert.deepEqual(
    dead.map((entry) => `${entry.path}:${entry.name}`).sort(),
    [
      'src/alpha.js:DeadClass',
      'src/alpha.js:aliasedDead',
      'src/alpha.js:allowlistedInOtherFile',
      'src/alpha.js:deadFn',
      'src/alpha.js:ordinaryIndexExport',
      'src/index.js:helper',
    ],
  )
})

test('the dead-export allowlists stay anchored to real exports', () => {
  assert.deepEqual([...DYNAMIC_ENTRIES.get(HOST_ENTRY)].sort(), ['Config', 'apply', 'inject', 'name'])
  assert.deepEqual([...DYNAMIC_ENTRIES.get(CLIENT_ENTRY)].sort(), ['apply', 'inject', 'name'])
  const files = readSourceFiles()
  const exportedKeys = new Set(findDeadExports(files).exports.map((entry) => `${entry.path}:${entry.name}`))

  for (const name of DYNAMIC_ENTRIES.get(HOST_ENTRY)) {
    assert.ok(exportedKeys.has(`${HOST_ENTRY}:${name}`), `allowlisted host API ${name} is no longer exported by ${HOST_ENTRY}`)
  }
  for (const name of DYNAMIC_ENTRIES.get(CLIENT_ENTRY)) {
    assert.ok(exportedKeys.has(`${CLIENT_ENTRY}:${name}`), `allowlisted client API ${name} is no longer exported by ${CLIENT_ENTRY}`)
  }

  const testSources = walk(testsDir)
    .filter((filePath) => toRepoPath(filePath) !== 'tests/core/export-usage.test.js')
    .map((filePath) => readFileSync(filePath, 'utf8'))
  for (const key of TEST_ONLY_EXPORTS) {
    assert.ok(exportedKeys.has(key), `stale TEST_ONLY_EXPORTS entry: ${key} is no longer exported`)
    const [, exportName] = key.split(':')
    const tested = testSources.some((source) => countReferences(source, exportName) > 0)
    assert.ok(tested, `stale TEST_ONLY_EXPORTS entry: ${key} is no longer referenced in tests/`)
  }
})
