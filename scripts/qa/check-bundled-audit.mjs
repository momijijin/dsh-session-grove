#!/usr/bin/env node
/**
 * Bundled client dependency audit gate for dsh-session-grove.
 *
 * Dependency-free by design: runs locally and in CI / Release workflows.
 *
 * `react-dom` stays in `devDependencies` (not installed at host plugin install
 * time), while its lightweight `createPortal` production entry is bundled into
 * `lib/client.js`. Because `npm audit --omit=dev` skips `devDependencies` and
 * a full `npm audit` fails on unrelated dev-only tools (such as `playwright`
 * or `esbuild`), this script inspects `npm audit --json` strictly for the
 * bundled client packages and fails closed on any malformed or error output.
 */

import { spawnSync } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

export const BUNDLED_CLIENT_PACKAGES = Object.freeze(['react-dom'])

export const SEVERITY_RANK = Object.freeze({
  info: 0,
  low: 1,
  moderate: 2,
  high: 3,
  critical: 4,
})

const MAX_AUDIT_BUFFER = 10 * 1024 * 1024

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

const formatAuditError = (errorValue) => {
  if (typeof errorValue === 'string') return errorValue
  if (isPlainObject(errorValue)) {
    const parts = [errorValue.code, errorValue.summary].filter((part) => typeof part === 'string' && part.trim() !== '')
    if (parts.length > 0) return parts.join(': ')
  }
  try {
    return JSON.stringify(errorValue)
  } catch {
    return String(errorValue)
  }
}

export function parseAuditOutput(stdout) {
  if (typeof stdout !== 'string' || stdout.trim() === '') {
    return {
      ok: false,
      data: null,
      error: 'npm audit produced empty output',
    }
  }
  try {
    return {
      ok: true,
      data: JSON.parse(stdout),
      error: null,
    }
  } catch (error) {
    return {
      ok: false,
      data: null,
      error: `npm audit output is not valid JSON (${error.message})`,
    }
  }
}

export function evaluateBundledAudit(
  auditJson,
  { packages = BUNDLED_CLIENT_PACKAGES, minSeverity = 'high' } = {},
) {
  if (!Array.isArray(packages) || packages.length === 0 || packages.some((pkg) => typeof pkg !== 'string' || pkg.trim() === '')) {
    return {
      ok: false,
      findings: [],
      checkedPackages: [],
      error: 'invalid packages list: expected a non-empty array of package names',
    }
  }
  const checkedPackages = [...packages]

  if (typeof minSeverity !== 'string' || !Object.hasOwn(SEVERITY_RANK, minSeverity)) {
    return {
      ok: false,
      findings: [],
      checkedPackages,
      error: `invalid minSeverity "${String(minSeverity)}"`,
    }
  }

  if (!isPlainObject(auditJson)) {
    return {
      ok: false,
      findings: [],
      checkedPackages,
      error: 'npm audit JSON must be a plain object',
    }
  }

  if (auditJson.error) {
    return {
      ok: false,
      findings: [],
      checkedPackages,
      error: `npm audit reported an error: ${formatAuditError(auditJson.error)}`,
    }
  }

  if (!isPlainObject(auditJson.vulnerabilities)) {
    return {
      ok: false,
      findings: [],
      checkedPackages,
      error: 'npm audit JSON is missing a valid vulnerabilities map',
    }
  }

  const threshold = SEVERITY_RANK[minSeverity]
  const findings = []
  const { vulnerabilities } = auditJson

  for (const pkg of checkedPackages) {
    if (!Object.hasOwn(vulnerabilities, pkg)) continue
    const entry = vulnerabilities[pkg]
    if (!isPlainObject(entry)) {
      return {
        ok: false,
        findings: [],
        checkedPackages,
        error: `invalid vulnerability entry for "${pkg}"`,
      }
    }
    if (typeof entry.severity !== 'string' || !Object.hasOwn(SEVERITY_RANK, entry.severity)) {
      return {
        ok: false,
        findings: [],
        checkedPackages,
        error: `invalid severity "${String(entry.severity)}" for "${pkg}"`,
      }
    }
    if (SEVERITY_RANK[entry.severity] >= threshold) {
      findings.push({
        package: pkg,
        severity: entry.severity,
        range: entry.range ?? null,
        fixAvailable: entry.fixAvailable ?? null,
      })
    }
  }

  return {
    ok: findings.length === 0,
    findings,
    checkedPackages,
    error: null,
  }
}

const defaultRunAudit = () => {
  const options = {
    encoding: 'utf8',
    maxBuffer: MAX_AUDIT_BUFFER,
  }
  if (process.platform === 'win32') {
    return spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', 'npm', 'audit', '--json'], options)
  }
  return spawnSync('npm', ['audit', '--json'], options)
}

export function runBundledAudit({
  runAudit = defaultRunAudit,
  packages = BUNDLED_CLIENT_PACKAGES,
  minSeverity = 'high',
} = {}) {
  const checkedPackages = Array.isArray(packages) ? [...packages] : []
  const result = runAudit()
  if (!isPlainObject(result)) {
    return {
      ok: false,
      findings: [],
      checkedPackages,
      error: 'npm audit runner returned an invalid result',
    }
  }

  if (result.error) {
    return {
      ok: false,
      findings: [],
      checkedPackages,
      error: `failed to execute npm audit: ${result.error.message || String(result.error)}`,
    }
  }

  const parsed = parseAuditOutput(result.stdout)
  if (!parsed.ok) {
    const stderrNote = typeof result.stderr === 'string' && result.stderr.trim() !== ''
      ? `; stderr: ${result.stderr.trim()}`
      : ''
    return {
      ok: false,
      findings: [],
      checkedPackages,
      error: `${parsed.error}${stderrNote}`,
    }
  }

  const evaluation = evaluateBundledAudit(parsed.data, { packages, minSeverity })
  if (result.status !== 0 && result.status !== 1 && !evaluation.error) {
    const statusLabel = result.status === null || result.status === undefined
      ? `signal ${result.signal || 'unknown'}`
      : `status ${result.status}`
    return {
      ok: false,
      findings: [],
      checkedPackages: evaluation.checkedPackages,
      error: `npm audit exited unexpectedly with ${statusLabel}`,
    }
  }

  return evaluation
}

const invokedPath = process.argv[1]
const isDirectRun = (() => {
  if (!invokedPath) return false
  try {
    return realpathSync(invokedPath) === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return false
  }
})()

if (isDirectRun) {
  const result = runBundledAudit()
  if (result.ok) {
    console.log(`bundled audit: OK (checked ${result.checkedPackages.join(', ')}; threshold: high)`)
  } else if (result.error) {
    console.error(`bundled audit: FAILED (${result.error})`)
    process.exitCode = 1
  } else {
    const plural = result.findings.length === 1 ? 'finding' : 'findings'
    console.error(`bundled audit: FAILED (${result.findings.length} ${plural} at or above high)`)
    for (const finding of result.findings) {
      const rangeSuffix = finding.range ? ` (${finding.range})` : ''
      console.error(`  - ${finding.package}: ${finding.severity}${rangeSuffix}`)
    }
    process.exitCode = 1
  }
}
