import test from 'node:test'
import assert from 'node:assert/strict'

import {
  BUNDLED_CLIENT_PACKAGES,
  SEVERITY_RANK,
  evaluateBundledAudit,
  parseAuditOutput,
  runBundledAudit,
} from '../../scripts/qa/check-bundled-audit.mjs'

test('BUNDLED_CLIENT_PACKAGES is frozen and contains only react-dom', () => {
  assert.deepEqual(BUNDLED_CLIENT_PACKAGES, ['react-dom'])
  assert.equal(Object.isFrozen(BUNDLED_CLIENT_PACKAGES), true)
  assert.equal(Object.isFrozen(SEVERITY_RANK), true)
  assert.ok(SEVERITY_RANK.info < SEVERITY_RANK.low)
  assert.ok(SEVERITY_RANK.low < SEVERITY_RANK.moderate)
  assert.ok(SEVERITY_RANK.moderate < SEVERITY_RANK.high)
  assert.ok(SEVERITY_RANK.high < SEVERITY_RANK.critical)
})

test('evaluateBundledAudit passes when vulnerabilities map is empty', () => {
  const result = evaluateBundledAudit({ vulnerabilities: {} })
  assert.deepEqual(result, {
    ok: true,
    findings: [],
    checkedPackages: ['react-dom'],
    error: null,
  })
})

test('evaluateBundledAudit ignores critical/high vulnerabilities in unbundled dev packages', () => {
  const result = evaluateBundledAudit({
    vulnerabilities: {
      playwright: { severity: 'critical', range: '>=1.0.0', fixAvailable: true },
      esbuild: { severity: 'high', range: '<=0.25.0', fixAvailable: false },
    },
  })
  assert.deepEqual(result, {
    ok: true,
    findings: [],
    checkedPackages: ['react-dom'],
    error: null,
  })
})

test('evaluateBundledAudit fails on high or critical react-dom vulnerability', () => {
  for (const severity of ['high', 'critical']) {
    const result = evaluateBundledAudit({
      vulnerabilities: {
        playwright: { severity: 'critical', range: '*', fixAvailable: true },
        'react-dom': { severity, range: '>=19.0.0 <19.2.9', fixAvailable: true },
      },
    })
    assert.equal(result.ok, false)
    assert.equal(result.error, null)
    assert.deepEqual(result.checkedPackages, ['react-dom'])
    assert.deepEqual(result.findings, [
      {
        package: 'react-dom',
        severity,
        range: '>=19.0.0 <19.2.9',
        fixAvailable: true,
      },
    ])
  }
})

test('evaluateBundledAudit allows moderate/low/info under default high and flags them when threshold is lowered', () => {
  for (const severity of ['moderate', 'low', 'info']) {
    const auditJson = {
      vulnerabilities: {
        'react-dom': { severity },
      },
    }
    const defaultResult = evaluateBundledAudit(auditJson)
    assert.deepEqual(defaultResult, {
      ok: true,
      findings: [],
      checkedPackages: ['react-dom'],
      error: null,
    })

    const loweredResult = evaluateBundledAudit(auditJson, { minSeverity: severity })
    assert.equal(loweredResult.ok, false)
    assert.equal(loweredResult.error, null)
    assert.deepEqual(loweredResult.findings, [
      {
        package: 'react-dom',
        severity,
        range: null,
        fixAvailable: null,
      },
    ])
  }

  const moderateCheck = evaluateBundledAudit(
    { vulnerabilities: { 'react-dom': { severity: 'moderate', range: '<19.2.9', fixAvailable: false } } },
    { minSeverity: 'moderate' },
  )
  assert.equal(moderateCheck.ok, false)
  assert.equal(moderateCheck.findings.length, 1)
  assert.equal(moderateCheck.findings[0].severity, 'moderate')
})

test('evaluateBundledAudit fails closed on malformed, error, or unknown-severity inputs', () => {
  const malformedInputs = [
    null,
    undefined,
    'not-an-object',
    42,
    true,
    [],
    { error: { code: 'ENOLOCK', summary: 'audit requires an existing lockfile' }, vulnerabilities: {} },
    { error: 'network error', vulnerabilities: {} },
    {},
    { vulnerabilities: null },
    { vulnerabilities: [] },
    { vulnerabilities: { 'react-dom': null } },
    { vulnerabilities: { 'react-dom': [] } },
    { vulnerabilities: { 'react-dom': {} } },
    { vulnerabilities: { 'react-dom': { severity: 'severe' } } },
    { vulnerabilities: { 'react-dom': { severity: 4 } } },
  ]

  for (const input of malformedInputs) {
    const result = evaluateBundledAudit(input)
    assert.equal(result.ok, false, `expected fail-closed for ${JSON.stringify(input)}`)
    assert.equal(typeof result.error, 'string')
    assert.ok(result.error.length > 0)
    assert.deepEqual(result.findings, [])
  }

  const badThreshold = evaluateBundledAudit({ vulnerabilities: {} }, { minSeverity: 'urgent' })
  assert.equal(badThreshold.ok, false)
  assert.match(badThreshold.error, /minSeverity/)

  const badPackages = evaluateBundledAudit({ vulnerabilities: {} }, { packages: [] })
  assert.equal(badPackages.ok, false)
  assert.match(badPackages.error, /packages/)
})

test('evaluateBundledAudit ignores Object.prototype properties', () => {
  const result = evaluateBundledAudit({ vulnerabilities: {} }, { packages: ['toString'] })
  assert.deepEqual(result, {
    ok: true,
    findings: [],
    checkedPackages: ['toString'],
    error: null,
  })
})

test('parseAuditOutput parses valid JSON and fails closed on invalid output', () => {
  const valid = parseAuditOutput('{"vulnerabilities":{}}')
  assert.equal(valid.ok, true)
  assert.deepEqual(valid.data, { vulnerabilities: {} })
  assert.equal(valid.error, null)

  for (const bad of ['', '   ', 'not json', null, undefined, 123]) {
    const parsed = parseAuditOutput(bad)
    assert.equal(parsed.ok, false)
    assert.equal(parsed.data, null)
    assert.equal(typeof parsed.error, 'string')
    assert.ok(parsed.error.length > 0)
  }
})

test('runBundledAudit handles exit 0, exit 1 dev-only, exit 1 react-dom high, spawn errors, and bad JSON', () => {
  const clean = runBundledAudit({
    runAudit: () => ({ status: 0, stdout: JSON.stringify({ vulnerabilities: {} }), stderr: '', error: null }),
  })
  assert.deepEqual(clean, {
    ok: true,
    findings: [],
    checkedPackages: ['react-dom'],
    error: null,
  })

  const devOnlyCritical = runBundledAudit({
    runAudit: () => ({
      status: 1,
      stdout: JSON.stringify({
        vulnerabilities: {
          playwright: { severity: 'critical', range: '*', fixAvailable: true },
          esbuild: { severity: 'high', range: '<=0.25.0', fixAvailable: true },
        },
      }),
      stderr: '',
      error: null,
    }),
  })
  assert.equal(devOnlyCritical.ok, true)
  assert.deepEqual(devOnlyCritical.findings, [])
  assert.equal(devOnlyCritical.error, null)

  const bundledHigh = runBundledAudit({
    runAudit: () => ({
      status: 1,
      stdout: JSON.stringify({
        vulnerabilities: {
          'react-dom': { severity: 'high', range: '<19.2.9', fixAvailable: true },
        },
      }),
      stderr: '',
      error: null,
    }),
  })
  assert.equal(bundledHigh.ok, false)
  assert.equal(bundledHigh.error, null)
  assert.equal(bundledHigh.findings.length, 1)
  assert.equal(bundledHigh.findings[0].package, 'react-dom')
  assert.equal(bundledHigh.findings[0].severity, 'high')

  const spawnError = runBundledAudit({
    runAudit: () => ({ status: null, stdout: '', stderr: '', error: new Error('spawn npm ENOENT') }),
  })
  assert.equal(spawnError.ok, false)
  assert.match(spawnError.error, /ENOENT/)

  const invalidJson = runBundledAudit({
    runAudit: () => ({ status: 1, stdout: 'not valid json', stderr: 'registry error', error: null }),
  })
  assert.equal(invalidJson.ok, false)
  assert.equal(typeof invalidJson.error, 'string')
  assert.ok(invalidJson.error.length > 0)

  const npmErrorJson = runBundledAudit({
    runAudit: () => ({
      status: 1,
      stdout: JSON.stringify({ error: { code: 'EAI_AGAIN', summary: 'network unreachable' } }),
      stderr: '',
      error: null,
    }),
  })
  assert.equal(npmErrorJson.ok, false)
  assert.match(npmErrorJson.error, /EAI_AGAIN/)

  const unexpectedExit = runBundledAudit({
    runAudit: () => ({ status: 2, stdout: JSON.stringify({ vulnerabilities: {} }), stderr: 'fatal', error: null }),
  })
  assert.equal(unexpectedExit.ok, false)
  assert.match(unexpectedExit.error, /status 2/)
})
