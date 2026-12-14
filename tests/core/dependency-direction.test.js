import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const srcDir = fileURLToPath(new URL('../../src/', import.meta.url))

const layerOf = (file) => {
  const rel = relative(srcDir, file).replace(/\\/g, '/')
  if (rel.startsWith('shared/')) return 'shared'
  if (rel.startsWith('core/')) return 'core'
  if (rel.startsWith('adapters/')) return 'adapters'
  if (rel.startsWith('client/')) return 'client'
  if (rel.startsWith('host/')) return 'host'
  return 'root'
}

const allowed = {
  shared: new Set(['shared']),
  core: new Set(['core', 'shared']),
  adapters: new Set(['adapters', 'core', 'shared']),
  client: new Set(['client', 'core', 'shared', 'adapters']),
  host: new Set(['host', 'core', 'shared', 'adapters']),
  // Composition root may wire every layer, including the client half.
  root: new Set(['host', 'core', 'shared', 'adapters', 'client']),
}

const walk = (dir) => {
  const out = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...walk(path))
    else if (entry.isFile() && entry.name.endsWith('.js')) out.push(path)
  }
  return out
}

const specifiers = (source) => {
  const out = []
  for (const pattern of [
    /\bfrom\s+['"]([^'"]+)['"]/g,
    /(?:^|[\s;])import\s+['"]([^'"]+)['"]/g,
    /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
    /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  ]) {
    for (const match of source.matchAll(pattern)) out.push(match[1])
  }
  return out
}

const resolveTarget = (fromFile, specifier) => {
  const base = resolve(dirname(fromFile), specifier)
  for (const candidate of [base, `${base}.js`, `${base}.json`, join(base, 'index.js')]) {
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate
  }
  return null
}

const importGraph = () => {
  const files = walk(srcDir).sort()
  const graph = new Map(files.map((file) => [file, []]))
  for (const file of files) {
    for (const specifier of specifiers(readFileSync(file, 'utf8'))) {
      if (!specifier.startsWith('.') || specifier.endsWith('.json')) continue
      const target = resolveTarget(file, specifier)
      // Unresolved imports are reported by the layer test below.
      if (target === null || !graph.has(target)) continue
      graph.get(file).push(target)
    }
  }
  return graph
}

const findImportCycles = (graph) => {
  const state = new Map()
  const stack = []
  const cycles = []
  const visit = (file) => {
    state.set(file, 'visiting')
    stack.push(file)
    for (const target of graph.get(file)) {
      const seen = state.get(target)
      if (seen === 'visiting') {
        cycles.push([...stack.slice(stack.indexOf(target)), target])
      } else if (seen === undefined) {
        visit(target)
      }
    }
    stack.pop()
    state.set(file, 'visited')
  }
  for (const file of graph.keys()) {
    if (!state.has(file)) visit(file)
  }
  return cycles
}

const formatCycle = (cycle) => cycle.map((file) => relative(srcDir, file).replace(/\\/g, '/')).join(' -> ')

test('relative imports between src modules form no cycles', () => {
  const graph = importGraph()
  const cycles = findImportCycles(graph).map(formatCycle)
  assert.deepEqual(cycles, [])
})

test('static, side-effect and dynamic imports point only inward', () => {
  const violations = []
  for (const file of walk(srcDir)) {
    const source = readFileSync(file, 'utf8')
    const fromLayer = layerOf(file)
    for (const specifier of specifiers(source)) {
      if (!specifier.startsWith('.')) continue
      // Locale JSON files are package resources, not code layers.
      if (specifier.endsWith('.json')) continue
      const target = resolveTarget(file, specifier)
      if (target === null) {
        violations.push(`${relative(srcDir, file)} -> ${specifier} (unresolved)`)
        continue
      }
      const toLayer = layerOf(target)
      if (!allowed[fromLayer].has(toLayer)) {
        violations.push(`${relative(srcDir, file)} -> ${relative(srcDir, target)} (${fromLayer} -> ${toLayer})`)
      }
    }
  }
  assert.deepEqual(violations, [])
})

test('every core module loads in a plain Node process without DSH adapters', async () => {
  for (const file of walk(join(srcDir, 'core'))) {
    const mod = await import(new URL(`file:///${file.replace(/\\/g, '/')}`))
    assert.ok(mod && typeof mod === 'object')
  }
})

test('adapter modules never import node:* builtins (browser bundle safe)', () => {
  const violations = []
  for (const file of walk(join(srcDir, 'adapters'))) {
    const source = readFileSync(file, 'utf8')
    for (const specifier of specifiers(source)) {
      if (specifier.startsWith('node:')) {
        violations.push(`${relative(srcDir, file)} -> ${specifier}`)
      }
    }
  }
  assert.deepEqual(violations, [])
})
