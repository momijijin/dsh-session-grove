import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import { once } from 'node:events'
import { access, mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { after, before, test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { chromium } from 'playwright'
import { findBrowserExecutable } from './cdp.mjs'

const longMs = 310_000
const protocol = 'background-v2'
const profileId = 'default'
const unchangedEdits = { groups: null, items: [] }
const testId = (page, id) => page.getByTestId(`session-groups-${id}`)
const ui = (page, id = '') => testId(page, `organize${id ? '-' + id : ''}`)
const startPath = '/dsh-session-grove/organize/run/start'
const report = (lane, evidence) => console.log('ORGANIZE_LIFECYCLE', lane, JSON.stringify(evidence))
const expectedIds = Array.from({ length: 47 }, (_, i) => `synthetic-${i + 1}`).sort()
let browser
const homes = []
const exitWithin = async (exited) => {
  const timeout = new AbortController()
  try { return await Promise.race([exited, delay(6000, null, { signal: timeout.signal })]) }
  finally { timeout.abort() }
}

before(async () => {
  const bundled = chromium.executablePath()
  const executablePath = await access(bundled).then(() => bundled, () => findBrowserExecutable())
  browser = await chromium.launch({
    ...(executablePath ? { executablePath } : {}),
    headless: true,
    args: ['--disable-background-networking'],
    ignoreDefaultArgs: ['--hide-scrollbars'],
  })
})
after(async () => {
  await browser?.close()
  for (const home of homes) {
    assert.equal(dirname(home), await realpath(tmpdir()))
    assert.match(basename(home), /^dsg-organize-e2e-/)
    await rm(home, { recursive: true, force: true })
    await assert.rejects(access(home), { code: 'ENOENT' })
  }
  report('cleanup', { removed: homes, browserClosed: true })
})

async function host(t, mode = 'normal', home = null, clockOffset = 0) {
  const cwd = home ?? await mkdtemp(join(await realpath(tmpdir()), 'dsg-organize-e2e-'))
  if (home === null) homes.push(cwd)
  else assert.ok(homes.includes(cwd), 'can only reuse a suite-owned home')
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^DSH_|^NODE_OPTIONS$/i.test(key)))
  env.DSH_HOME = cwd
  env.DSH_PROFILE = 'organize-e2e'
  // The desktop URL is a deny-list input only. No request ever uses it as a target.
  const protectedPorts = new Set(['62723'])
  for (const url of [process.env.DSH_WEB_URL, process.env.DSH_CURRENT_WEB_URL]) {
    if (url) { try { protectedPorts.add(new URL(url).port) } catch { /* not a URL */ } }
  }
  const child = fork(fileURLToPath(new URL('./fixtures/organize-lifecycle-host.mjs', import.meta.url)),
    [mode, [...protectedPorts].join(','), join(cwd, 'browser.js'), String(clockOffset)],
    { env, stdio: ['ignore', 'inherit', 'inherit', 'ipc'] })
  const exited = once(child, 'exit')
  async function stop(crash = false) {
    if (child.exitCode !== null || child.signalCode !== null) return exited
    if (crash) child.kill('SIGKILL')
    else if (child.connected) child.send('stop')
    let outcome = await exitWithin(exited)
    if (!outcome) { child.kill('SIGKILL'); outcome = await exited; assert.fail(`fixture ${child.pid} failed graceful shutdown: ${outcome}`) }
    report('host exit', { pid: child.pid, crash, code: outcome[0], signal: outcome[1] })
    if (!crash) assert.deepEqual(outcome, [0, null])
    return outcome
  }
  t.after(() => stop())
  const [{ port }] = await Promise.race([
    once(child, 'message', { signal: AbortSignal.timeout(15000) }),
    exited.then((outcome) => assert.fail(`fixture exited before listen: ${outcome}`)),
  ])
  assert.ok(!protectedPorts.has(String(port)), 'refuse current desktop port')
  const url = `http://127.0.0.1:${port}`
  const request = async (path, { body, method = body === undefined ? 'GET' : 'POST' } = {}) => {
    const response = await fetch(url + path, { method, ...(body === undefined ? {} : {
      body: typeof body === 'string' ? body : JSON.stringify(body), headers: { 'content-type': 'application/json' },
    }), signal: AbortSignal.timeout(12000) })
    return { status: response.status, body: await response.json() }
  }
  const runQuery = (runId, requestedProfile = profileId) => `?${new URLSearchParams({
    protocol, profileId: requestedProfile, ...(runId ? { runId } : {}),
  })}`
  const api = (path, body) => request(`/dsh-session-grove${path}`, { body })
  return {
    url, cwd, port, pid: child.pid, stop, api,
    fixture: async (actions) => (await request(`/fixture${actions ? '?' + new URLSearchParams(actions) : ''}`, { method: actions ? 'POST' : 'GET' })).body,
    start: (body) => api('/organize/run/start', body),
    status: (id, profile) => api(`/organize/run/status${runQuery(id, profile)}`),
    result: (id, profile) => api(`/organize/run/result${runQuery(id, profile)}`),
    load: async () => (await api('/load')).body,
    recovery: () => readFile(join(cwd, 'organize-e2e', 'organize-run-recovery.json'), 'utf8'),
  }
}

async function until(fn, description, timeout = 12000) {
  const deadline = performance.now() + timeout
  let result
  while (performance.now() < deadline) {
    result = await fn()
    if (result) return result
    await delay(75)
  }
  assert.fail(`Timed out: ${description}`)
}
async function waitState(page, state, timeout = 12000) {
  try {
    await ui(page).and(page.locator(`[data-state="${state}"]`)).waitFor({ timeout })
  } catch (error) {
    const dialog = ui(page)
    if (await dialog.count()) {
      report('state timeout', { expected: state, state: await dialog.getAttribute('data-state'),
        runState: await dialog.getAttribute('data-run-state'), text: (await dialog.innerText()).slice(0, 600) })
    }
    throw error
  }
}
const waitStage = (page, stage, timeout = 12000) =>
  ui(page, 'progress').and(page.locator(`[data-stage="${stage}"]`)).waitFor({ timeout })
const waitRun = (h, id, state, timeout) => until(async () => {
  const r = await h.status(id)
  return r.body.run?.state === state && r.body.run
}, `run ${id ?? '(discovery)'} ${state}`, timeout)

async function openPage(t, h, options = {}, context = null) {
  const { locale, drawer, ...browserOptions } = options
  if (!context) {
    context = await browser.newContext({ viewport: { width: 1100, height: 800 }, ...browserOptions, serviceWorkers: 'block' })
    t.after(() => context.close())
    await context.route('**/*', async (route) => {
      if (new URL(route.request().url()).origin === h.url) await route.continue()
      else await route.abort('blockedbyclient')
    })
  }
  const page = await context.newPage()
  const errors = []
  page.on('pageerror', (err) => errors.push(err.message))
  t.after(() => assert.deepEqual(errors, [], 'uncaught browser errors'))
  const url = new URL(h.url)
  if (locale) url.searchParams.set('locale', locale)
  if (drawer) url.searchParams.set('drawer', 'true')
  await page.goto(url.href)
  await page.locator('[data-document-state="ready"]').waitFor({ timeout: 12000 })
  return { page, context }
}

async function openOrganizer(page, { observe = false } = {}) {
  await testId(page, 'profile-trigger').click()
  await ui(page, observe ? 'observe' : 'entry').click()
  await ui(page).waitFor()
}
async function prepareOrganizer(page) {
  await openOrganizer(page)
  await waitState(page, 'idle')
  const ack = ui(page, 'first-ack')
  const start = ui(page, 'start')
  await ack.or(start).first().waitFor({ timeout: 12000 })
  if (await ack.isVisible()) await ack.click()
  await start.waitFor({ timeout: 12000 })
}
async function confirmDialog(page, mode = 'deep') {
  await prepareOrganizer(page)
  await ui(page, 'mode').and(page.locator(`[data-mode="${mode}"]`)).click()
  await ui(page, 'candidates-all').click()
  await ui(page, 'start').click()
  await waitState(page, 'confirming')
}
const waitPost = (page, path) => page.waitForRequest((request) => new URL(request.url()).pathname.endsWith(path) && request.method() === 'POST')
const sameRect = (actual, expected) => actual && Object.keys(expected).every((key) => Math.abs(actual[key] - expected[key]) <= 1)
async function assertActionReachable(action) {
  await action.scrollIntoViewIfNeeded()
  assert.equal(await action.evaluate((element) => {
    const { left, right, top, bottom } = element.getBoundingClientRect()
    return element.contains(document.elementFromPoint((left + right) / 2, (top + bottom) / 2))
  }), true, 'action is reachable in the rendered scrollport')
}
async function clickLater(page) {
  await ui(page, 'later').click()
  const confirm = ui(page, 'cancel-confirm')
  if (await confirm.isVisible()) await confirm.click()
}
async function screenshot(page, name) {
  if (process.env.DSG_ORGANIZE_EVIDENCE !== '1') return
  const dir = join(await realpath(tmpdir()), 'dsh-organize-flow-20261123', 'E-evidence')
  await mkdir(dir, { recursive: true })
  await page.screenshot({ path: join(dir, `${name}.png`), animations: 'disabled' })
}
async function confirmStart(page, click = () => ui(page, 'confirm').click()) {
  const request = waitPost(page, '/run/start')
  const sentAt = performance.now()
  await click()
  return { raw: (await request).postData(), sentAt }
}
async function inspectReady(h, id) {
  const first = await h.result(id)
  const repeat = await h.result(id)
  assert.equal(first.status, 200)
  assert.deepEqual(repeat.body, first.body, 'result retrieval is stable and read-only')
  assert.equal(first.body.runId, id)
  assert.equal(first.body.protocol, protocol)
  assert.ok(first.body.planId)
  assert.deepEqual(first.body.items.map(({ sessionId }) => sessionId).sort(), expectedIds)
  assert.deepEqual(first.body.edits, unchangedEdits)
  assert.equal(first.body.draftRevision, 0)
  assert.equal(first.body.editable, true)
  return first.body
}
function assertWorker(metrics, model = 'wide') {
  const summary = metrics.calls.filter(({ phase }) => phase === 'summary')
  const clusters = metrics.calls.filter(({ phase }) => phase === 'cluster')
  const clusterSizes = clusters.map(({ ids }) => ids.length)
  assert.equal(summary.length, 47)
  assert.deepEqual(summary.flatMap(({ ids }) => ids).sort(), expectedIds)
  assert.deepEqual(clusters.flatMap(({ ids }) => ids).sort(), expectedIds)
  assert.deepEqual(clusterSizes, model === 'small' ? Array(47).fill(1) : [16, 16, 15])
  assert.deepEqual(metrics.calls.map(({ phase }) => phase), [...Array(47).fill('summary'), ...Array(clusters.length).fill('cluster')])
  assert.equal(metrics.maxInflight, 1)
  assert.equal(metrics.inflight, 0)
  assert.equal(metrics.logReads, 0)
  assert.ok(metrics.projectionReads >= 47 && metrics.meters > 0)
  for (const call of metrics.calls) {
    assert.deepEqual([call.provider, call.model, call.effort], ['synthetic', model, 'test-high'])
  }
  return { summaryCalls: summary.length, clusterCalls: clusters.length, clusterSizes,
    maxInflight: metrics.maxInflight, meterReads: metrics.meters, projectionReads: metrics.projectionReads }
}

async function holdAfterFirstCluster(h, page, runId) {
  const progress = ui(page, 'progress')
  await progress.getByText('Batches: 0/3', { exact: true }).waitFor({ timeout: 12000 })
  await until(async () => (await h.fixture()).waiting.includes('provider'), 'first cluster batch held')
  await h.fixture({ hold: 'cluster', release: 'provider' })
  await progress.getByText('Batches: 1/3', { exact: true }).waitFor({ timeout: 12000 })
  await until(async () => (await h.fixture()).waiting.includes('provider'), 'second cluster batch held')
  const partial = (await h.status(runId)).body.run
  assert.equal(partial.runId, runId)
  assert.deepEqual([partial.progress.total, partial.progress.processed, partial.progress.succeeded, partial.usage.calls], [3, 1, 1, 48])
  assert.equal((await h.result(runId)).body.code, 'organize-run-not-ready')
  return partial
}

async function readRunElapsed(page, acceptedAt) {
  const elapsed = ui(page, 'elapsed')
  await elapsed.waitFor()
  const { seconds, now, text } = await elapsed.evaluate((element) => ({
    seconds: Number(element.dataset.elapsedSeconds), now: Date.now(), text: element.textContent,
  }))
  assert.equal(text, `${seconds}s elapsed`)
  const expected = Math.max(0, Math.floor((now - acceptedAt) / 1000))
  assert.ok(Number.isInteger(seconds) && seconds >= 0 && Math.abs(seconds - expected) <= 3,
    `elapsed shows ${seconds}s, expected about ${expected}s from acceptedAt ${acceptedAt}`)
  return seconds
}

async function assertRunUsage(page, { calls, totalTokens }) {
  const usage = ui(page, 'usage')
  await usage.and(page.getByText(`Reported usage: ${totalTokens} tokens (${calls} calls)`, { exact: true })).waitFor()
  assert.equal(await usage.getAttribute('data-completeness'), 'reported')
}

// Regression this catches: a synchronous POST keeps the browser waiting for generation.
test('receives progress and finishes a 310-second simulated run across reload', { timeout: 380000 }, async (t) => {
  const red = process.env.DSG_TEST_OLD_SYNC === '1'
  const h = await host(t, red ? 'old-synchronous' : 'long')
  const { page, context } = await openPage(t, h)
  const before = await h.load()
  await confirmDialog(page)
  if (!red) await h.fixture({ holdScan: '1', hold: 'cluster' })
  const response = page.waitForResponse((r) => new URL(r.url()).pathname === startPath, { timeout: 10000 })
  const { raw, sentAt } = await confirmStart(page)
  const acceptedResponse = await response
  assert.equal(acceptedResponse.status(), 202, 'start must acknowledge asynchronously with HTTP 202')
  const accepted = await acceptedResponse.json()
  const ackMs = Math.round(performance.now() - sentAt)
  const id = JSON.parse(raw).runId
  assert.equal(accepted.run.runId, id)
  assert.equal(accepted.run.state, 'queued')
  const { acceptedAt } = accepted.run
  assert.ok(Number.isFinite(acceptedAt) && acceptedAt >= accepted.run.updatedAt)
  assert.ok(ackMs < 4000, `short receipt took ${ackMs} ms`)
  await waitStage(page, 'scan')
  assert.equal((await h.status(id)).body.run.acceptedAt, acceptedAt)
  assert.equal((await h.fixture()).calls.length, 0, '202 body received while scan/model work was held')
  assert.equal((await h.result(id)).body.code, 'organize-run-not-ready')
  await h.fixture({ release: 'scan' })
  await waitStage(page, 'summary')
  const beforeOfflineElapsed = await readRunElapsed(page, acceptedAt)
  const offlineAt = performance.now()
  await context.setOffline(true)
  await ui(page, 'reconnecting').waitFor({ timeout: 12000 })
  assert.equal(await ui(page).getAttribute('data-state'), 'running')
  await delay(8200)
  const whileOffline = (await h.status(id)).body.run
  assert.ok(whileOffline.progress.processed >= 1, 'worker kept settling summaries while browser was offline')
  assert.deepEqual([whileOffline.runId, whileOffline.acceptedAt], [id, acceptedAt])
  const offlineElapsed = await readRunElapsed(page, acceptedAt)
  assert.ok(offlineElapsed > beforeOfflineElapsed, 'the same elapsed clock advances during reconnect')
  assert.equal((await h.fixture()).starts, 1, 'observer never resends start')
  await h.fixture({ hold: 'summary' })
  await until(async () => (await h.fixture()).waiting.includes('provider'), 'a later summary held')
  const summary = (await h.status(id)).body.run
  assert.equal(summary.stage, 'summary')
  assert.equal(summary.progress.total, 47)
  assert.ok(summary.progress.processed >= 1 && summary.progress.processed < summary.progress.total)
  assert.deepEqual([summary.usage.calls, summary.usage.totalTokens], [summary.progress.processed, summary.progress.processed * 12])
  await context.setOffline(false)
  const offlineMs = Math.round(performance.now() - offlineAt)
  await page.reload()
  await openOrganizer(page)
  await waitStage(page, 'summary')
  const refreshedElapsed = await readRunElapsed(page, acceptedAt)
  const { page: observer } = await openPage(t, h)
  await openOrganizer(observer)
  await waitStage(observer, 'summary')
  const observerElapsed = await readRunElapsed(observer, acceptedAt)
  assert.ok(refreshedElapsed > 0 && refreshedElapsed >= offlineElapsed - 1, 'reload retains elapsed')
  assert.ok(observerElapsed > 0 && observerElapsed >= offlineElapsed - 1, 'a new view retains elapsed')
  assert.deepEqual((await h.status()).body.run, summary)
  await ui(observer, 'progress').getByText(`Sessions: ${summary.progress.processed}/47`, { exact: true }).waitFor()
  await assertRunUsage(observer, summary.usage)
  await h.fixture({ hold: 'cluster', release: 'provider' })
  assert.deepEqual(await h.load(), before)
  report('during long run', { runId: id, ackMs, offlineMs, offlineProcessed: whileOffline.progress.processed,
    offlineUsage: whileOffline.usage, acceptedAt, beforeOfflineElapsed, offlineElapsed, refreshedElapsed, observerElapsed,
    summaryProgress: summary.progress, summaryUsage: summary.usage, revision: before.revision, port: h.port, pid: h.pid })
  await waitStage(observer, 'cluster', 331000)
  const held = (await h.status(id)).body.run
  assert.equal(held.usage.calls, 47)
  const partial = await holdAfterFirstCluster(h, observer, id)
  assert.equal(partial.acceptedAt, acceptedAt)
  assert.equal(partial.usage.totalTokens, 576)
  await assertRunUsage(observer, partial.usage)
  const wide = observer.viewportSize()
  await observer.setViewportSize({ width: 350, height: 410 })
  const clusterElapsed = await readRunElapsed(observer, acceptedAt)
  await assertActionReachable(ui(observer, 'elapsed'))
  await assertActionReachable(ui(observer, 'cancel'))
  await assertActionReachable(ui(observer, 'request-close'))
  await screenshot(observer, 'r3-long-run-350x410')
  await observer.setViewportSize(wide)
  assert.deepEqual(await h.load(), before)
  const browsers = [page, observer].map((view) => view.waitForResponse((r) =>
    new URL(r.url()).pathname.endsWith('/run/result') && r.status() === 200, { timeout: 12000 }))
  const releasedAt = Date.now()
  await h.fixture({ release: 'provider' })
  await waitState(observer, 'ready')
  await page.bringToFront()
  await waitState(page, 'ready')
  for (const view of [page, observer]) assert.equal(await ui(view, 'elapsed').count(), 0)
  const elapsedMs = Math.round(performance.now() - sentAt)
  assert.ok(elapsedMs > longMs, `real wall duration ${elapsedMs} ms must exceed ${longMs} ms`)
  const result = await inspectReady(h, id)
  for (const response of await Promise.all(browsers)) {
    const visible = await response.json()
    assert.deepEqual([visible.runId, visible.planId, visible.usage], [id, result.planId, result.usage])
  }
  const ready = (await h.status(id)).body.run
  assert.equal(ready.acceptedAt, acceptedAt)
  assert.equal(ready.expiresAt, null, 'durable ready has no expiry')
  assert.ok(ready.updatedAt >= releasedAt, 'readiness follows the held generation')
  assert.equal(ready.usage.calls, 50)
  assert.equal(ready.usage.totalTokens, 600)
  assert.equal(await ui(observer, 'usage').getAttribute('data-completeness'), 'reported')
  const metrics = await h.fixture()
  const evidence = assertWorker(metrics)
  const phases = [...new Set(metrics.events.filter((event) => event.runId === id && event.stage).map((event) => event.stage))]
  assert.deepEqual(phases, ['accepted', 'preflight', 'scan', 'summary', 'cluster', 'validate', 'preview'])
  assert.equal(metrics.starts, 1)
  assert.deepEqual(metrics.commits, [])
  assert.deepEqual(metrics.applies, [])
  assert.doesNotMatch(JSON.stringify(metrics.events), /PRIVATE-SYNTHETIC-EXCERPT|Synthetic summary|Fixture synthetic-/)
  assert.deepEqual(await h.load(), before)
  report('long ready', { ...evidence, elapsedMs, clusterElapsed, phases, runId: id, planId: result.planId, revision: before.revision,
    usage: ready.usage, expiresAt: ready.expiresAt, realProviderCalls: 0 })
})

const runIdentity = ({ runId, hostEpoch, profileId }) => ({ protocol, profileId, runId, hostEpoch })
const cancel = (h, run) => h.api('/organize/cancel', { ...runIdentity(run), action: 'cancel' })
const makeAdmission = (h, runId, overrides = {}) => h.api('/organize/estimate', {
  protocol, profileId, runId, mode: 'deep', logic: { preset: '', text: '' },
  modelSelection: { provider: 'synthetic', model: 'wide', reasoningEffort: 'test-high' },
  ...overrides,
})
const admissionStart = (runId, admission) => ({ protocol, profileId, runId, ticket: admission.token, confirmDeep: true, allowOverLimit: true })
const draftIdentity = (result) => ({ ...runIdentity(result.run), planId: result.planId, draftRevision: result.draftRevision })
const releaseRequest = (result) => ({ ...draftIdentity(result), action: 'release', applyRevision: result.applyRevision, expectedState: result.run.state })
const applyRequest = (result, attemptId) => ({ ...draftIdentity(result), attemptId,
  applyRevision: result.applyRevision, baseRevision: result.snapshot.docRevision })

for (const mode of ['quick', 'deep']) {
  test(`${mode} confirmation gates model calls and preserves the selection on adjustment`, { timeout: 35000 }, async (t) => {
    const h = await host(t)
    const { page } = await openPage(t, h)
    const before = await h.load()
    const assertUnpaid = async () => {
      const { starts, calls, commits, applies } = await h.fixture()
      assert.deepEqual({ starts, calls, commits, applies }, { starts: 0, calls: [], commits: [], applies: [] })
      assert.deepEqual(await h.load(), before)
    }

    await prepareOrganizer(page)
    await ui(page, 'mode').and(page.locator(`[data-mode="${mode}"]`)).click()
    assert.equal(await ui(page, 'start').isDisabled(), true)
    await ui(page, 'candidates-all').click()
    await assertUnpaid()
    const estimate = waitPost(page, '/organize/estimate')
    await ui(page, 'start').click()
    const estimateBody = (await estimate).postDataJSON()
    await waitState(page, 'confirming')
    assert.equal(estimateBody.mode, mode)
    assert.deepEqual(estimateBody.selectedIds.slice().sort(), expectedIds)
    assert.deepEqual(estimateBody.modelSelection, { provider: 'synthetic', model: 'wide', reasoningEffort: 'test-high' })
    assert.equal(await ui(page, 'confirm-count').textContent(), 'Selected: 47 · Can be organized: 47')
    assert.match(await ui(page).innerText(), /^Model: Synthetic model · Reasoning: Test high$/m)
    assert.equal(await ui(page, 'estimate').isVisible(), true)
    await assertUnpaid()
    await ui(page, 'adjust').click()
    await waitState(page, 'idle')
    assert.equal(await ui(page, 'candidate').and(page.locator(':checked')).count(), expectedIds.length)
    await ui(page, 'start').click()
    await waitState(page, 'confirming')
    await assertUnpaid()
    const { runId } = JSON.parse((await confirmStart(page)).raw)
    await waitState(page, 'ready')
    assert.equal(await ui(page, 'item').count(), expectedIds.length)
    const metrics = await h.fixture()
    assert.equal(metrics.starts, 1)
    if (mode === 'deep') assertWorker(metrics)
    else {
      assert.deepEqual(metrics.calls.map(({ phase }) => phase), ['quick', 'quick', 'quick'])
      assert.deepEqual(metrics.calls.flatMap(({ ids }) => ids).sort(), expectedIds)
    }
    assert.deepEqual(await h.load(), before)
    report(`${mode} confirmation`, { runId, callsBeforeConfirm: 0, callsAfterConfirm: metrics.calls.length, starts: metrics.starts })
  })
}

test('trusted fence and old wire gates leave the durable slot and model untouched', { timeout: 20000 }, async (t) => {
  const h = await host(t)
  const before = await h.load()
  const runId = 'legacy-wire-guard'
  await h.fixture({ fenceAvailable: false })
  try {
    const status = await h.status(runId)
    assert.equal(status.status, 503)
    assert.equal(status.body.code, 'fence-unavailable')
    const estimate = await makeAdmission(h, runId)
    assert.equal(estimate.status, 503)
    assert.equal(estimate.body.code, 'fence-unavailable')
  } finally {
    await h.fixture({ fenceAvailable: true })
  }
  for (const path of ['/organize/run/status', '/organize/run/result']) {
    const denied = await h.api(`${path}?profileId=${profileId}&runId=${runId}`)
    assert.equal(denied.status, 409)
    assert.equal(denied.body.code, 'organize-client-refresh-required')
  }
  const old = await makeAdmission(h, runId, { protocol: 'background-v1' })
  assert.equal(old.status, 409)
  assert.equal(old.body.code, 'organize-client-refresh-required')
  const plan = await h.api('/organize/plan', { profileId, mode: 'quick' })
  assert.equal(plan.status, 409)
  assert.equal(plan.body.code, 'organize-client-refresh-required')
  assert.equal((await h.status()).body.run, null)
  assert.deepEqual((await h.fixture()).calls, [])
  assert.deepEqual(await h.load(), before)
})

test('candidate selection uses exact IDs and a per-request cap after reopening an interrupted run', { timeout: 35000 }, async (t) => {
  const old = await host(t, 'selection')
  const oldRunId = 'selection-interrupted'
  const oldEstimate = await makeAdmission(old, oldRunId, { selectedIds: ['synthetic-1', 'synthetic-2', 'synthetic-3'] })
  assert.equal(oldEstimate.status, 200, oldEstimate.body.code)
  await old.fixture({ hold: 'summary' })
  assert.equal((await old.start(admissionStart(oldRunId, oldEstimate.body.admission))).status, 202)
  await until(async () => (await old.fixture()).waiting.includes('provider'), 'old synthetic worker held')
  await old.stop(true)

  const restarted = await host(t, 'selection', old.cwd)
  const { page } = await openPage(t, restarted, { viewport: { width: 420, height: 680 } })
  await openOrganizer(page)
  await waitState(page, 'interrupted')
  await ui(page, 'adjust').click()
  await waitState(page, 'idle')
  await ui(page, 'first-ack').click()
  const rows = ui(page, 'candidate')
  await until(async () => await rows.count() === 3, 'deduplicated initial candidates')
  const start = ui(page, 'start')
  const model = ui(page, 'model-picker')
  const cap = ui(page, 'batch-size')
  assert.equal(await model.inputValue(), '')
  assert.equal(await cap.inputValue(), '16')
  assert.equal(await ui(page, 'candidates-count').textContent(), '0 of 3 selected')
  assert.equal(await start.isDisabled(), true)
  await model.selectOption(JSON.stringify(['synthetic', 'wide']))
  assert.equal(await start.isDisabled(), true)
  await ui(page, 'candidates-all').click()
  assert.equal(await rows.and(page.locator(':checked')).count(), 3)
  await ui(page, 'candidates-clear').click()
  assert.equal(await start.isDisabled(), true)
  await rows.and(page.locator('[value="synthetic-3"]')).press('Space')
  await rows.and(page.locator('[value="synthetic-1"]')).check()
  await cap.selectOption('1')
  await restarted.fixture({ addCandidate: '1' })
  await ui(page, 'candidates-refresh').click()
  await until(async () => await ui(page, 'candidates-count').textContent() === '2 of 4 selected', 'selection after refresh')
  assert.deepEqual(await rows.and(page.locator(':checked')).evaluateAll((nodes) => nodes.map(({ value }) => value)),
    ['synthetic-1', 'synthetic-3'])
  assert.deepEqual((await restarted.fixture()).posts, [])

  const estimated = waitPost(page, '/organize/estimate')
  await start.click()
  const body = (await estimated).postDataJSON()
  await waitState(page, 'confirming')
  assert.notEqual(body.runId, oldRunId)
  assert.deepEqual(body.selectedIds, ['synthetic-3', 'synthetic-1'])
  assert.equal(body.batchSize, 1)
  assert.deepEqual((await restarted.fixture()).calls, [])
  await ui(page, 'adjust').click()
  await waitState(page, 'idle')
  assert.equal(await cap.inputValue(), '1')
  assert.deepEqual(await rows.and(page.locator(':checked')).evaluateAll((nodes) => nodes.map(({ value }) => value)),
    ['synthetic-1', 'synthetic-3'])
  assert.equal((await restarted.fixture()).starts, 0)
  const nextEstimate = waitPost(page, '/organize/estimate')
  await start.click()
  const nextBody = (await nextEstimate).postDataJSON()
  await waitState(page, 'confirming')
  assert.notEqual(nextBody.runId, body.runId)
  assert.deepEqual(nextBody, { ...body, runId: nextBody.runId })
  const { raw } = await confirmStart(page)
  assert.deepEqual(Object.keys(JSON.parse(raw)).sort(), ['allowOverLimit', 'confirmDeep', 'profileId', 'protocol', 'runId', 'ticket'])
  await waitState(page, 'ready')
  assert.equal(await rows.count(), 0)
  const result = await restarted.result(nextBody.runId)
  assert.deepEqual(result.body.items.map(({ sessionId }) => sessionId), ['synthetic-1', 'synthetic-3'])
  assert.deepEqual((await restarted.fixture()).calls.map(({ phase, ids, maxTokens }) => [phase, ids, maxTokens]), [
    ['summary', ['synthetic-1'], 320], ['summary', ['synthetic-3'], 320],
    ['cluster', ['synthetic-1'], 8192], ['cluster', ['synthetic-3'], 8192],
  ])
  report('candidate selection', { oldRunId, runId: nextBody.runId, selected: body.selectedIds, batchSize: body.batchSize, calls: 4 })
})
test('organizer candidate scrollbar supports selection across the full list', { timeout: 35000 }, async (t) => {
  const h = await host(t)
  const { page } = await openPage(t, h)
  await prepareOrganizer(page)
  const rows = ui(page, 'candidate')
  await until(async () => await rows.count() === expectedIds.length, 'full candidate list')
  const list = ui(page).locator('.dsg-organize-candidate-list')
  const first = rows.first()
  const last = rows.last()
  const ids = [await first.inputValue(), await last.inputValue()]
  await first.click()
  await list.scrollIntoViewIfNeeded()
  const { height, maxScroll, gutter, rightBorder } = await list.evaluate((element) => ({
    height: element.clientHeight,
    maxScroll: element.scrollHeight - element.clientHeight,
    gutter: element.offsetWidth - element.clientWidth - element.clientLeft - parseFloat(getComputedStyle(element).borderRightWidth),
    rightBorder: parseFloat(getComputedStyle(element).borderRightWidth),
  }))
  assert.ok(height >= 240, `expected wide candidate list height >= 240, got ${height}`)
  assert.ok(maxScroll > height && gutter > 0, 'native candidate scrollbar is visible')

  const box = await list.boundingBox()
  const x = box.x + box.width - rightBorder - gutter / 2
  // The Windows scroll track starts below an arrow button. Other Chromium
  // platforms can put the thumb at the very top of the scrollbar.
  const thumbY = box.y + (process.platform === 'win32' ? gutter + 8 : 8)
  await page.mouse.move(x, thumbY)
  await page.mouse.down()
  assert.equal(await list.evaluate((element) => element.scrollTop), 0)
  await page.mouse.move(x, box.y + box.height - 4, { steps: 5 })
  await page.mouse.up()
  assert.equal(await list.evaluate((element) => element.scrollTop), maxScroll)
  await last.click()
  assert.deepEqual(await rows.and(page.locator(':checked')).evaluateAll((nodes) => nodes.map(({ value }) => value)), ids)
  assert.equal(await ui(page, 'candidates-count').textContent(), '2 of 47 selected')
  const estimated = waitPost(page, '/organize/estimate')
  await ui(page, 'start').click()
  assert.deepEqual((await estimated).postDataJSON().selectedIds, ids)
})

test('250-candidate filtered selection sends only the exact selected IDs to estimate', { timeout: 35000 }, async (t) => {
  const h = await host(t, 'filtered')
  const { page } = await openPage(t, h)
  const before = await h.load()
  await prepareOrganizer(page)
  const rows = ui(page, 'candidate')
  const rowFor = (id) => rows.and(page.locator(`[value="${id}"]`))
  const all = ui(page, 'candidates-all')
  const picker = ui(page, 'candidates')
  const query = picker.getByRole('searchbox').or(picker.getByRole('textbox'))
  const count = ui(page, 'candidates-count')
  await until(async () => await rows.count() === 250, 'initial list of 250 candidates')
  await rowFor('synthetic-1').check()
  await query.fill('needle-workspace')
  assert.deepEqual(await rows.evaluateAll((inputs) => inputs.map(({ value }) => value).sort()), ['synthetic-2', 'synthetic-4'])
  await all.click()
  assert.match(await count.textContent(), /3 of 250 selected/)

  await query.fill('Shared fixture title')
  assert.deepEqual(await rows.evaluateAll((inputs) => inputs.map(({ value }) => value).sort()), ['synthetic-2', 'synthetic-3'])
  assert.equal(await rowFor('synthetic-2').isChecked(), true)
  assert.equal(await rowFor('synthetic-3').isChecked(), false)
  assert.match(await rowFor('synthetic-2').locator('..').textContent(), /needle-workspace/)
  assert.match(await rowFor('synthetic-3').locator('..').textContent(), /other-workspace/)
  await query.fill('no-match-fixture')
  assert.equal(await rows.count(), 0)
  assert.match(await count.textContent(), /3 of 250 selected/)
  assert.match(await picker.innerText(), /\b(?:0\s+(?:matches|matching|results|visible)|(?:matches|matching|results|showing|visible)\s*:?\s*0)\b/i)
  assert.equal(await all.isDisabled(), true)

  const estimate = waitPost(page, '/organize/estimate')
  await ui(page, 'start').click()
  await waitState(page, 'confirming')
  assert.deepEqual((await estimate).postDataJSON().selectedIds.slice().sort(), ['synthetic-1', 'synthetic-2', 'synthetic-4'])
  await ui(page, 'adjust').click()
  await waitState(page, 'idle')
  await query.fill('no-match-fixture')
  await ui(page, 'candidates-clear').click()
  assert.match(await count.textContent(), /0 of 250 selected/)
  assert.equal(await ui(page, 'start').isDisabled(), true)
  await query.clear()
  assert.equal(await rows.and(page.locator(':checked')).count(), 0)
  const { calls, starts, commits, applies, posts } = await h.fixture()
  assert.deepEqual({ calls, starts, commits, applies }, { calls: [], starts: 0, commits: [], applies: [] })
  assert.deepEqual(posts, ['/dsh-session-grove/organize/estimate'])
  assert.deepEqual(await h.load(), before)
  report('250-candidate filtered selection', { selectedIds: ['synthetic-1', 'synthetic-2', 'synthetic-4'], starts, calls: 0 })
})

test('250 long Chinese titles, preview edits and skipped selection survive a day and a new process', { timeout: 65000 }, async (t) => {
  const h = await host(t, 'large')
  const { page } = await openPage(t, h, { locale: 'zh' })
  const before = await h.load()
  const dialog = ui(page)
  await prepareOrganizer(page)
  const candidates = ui(page, 'candidate')
  await until(async () => await candidates.count() === 250, '250 Chinese candidate titles')
  const wide = await dialog.boundingBox()
  assert.deepEqual({ width: wide.width, height: wide.height }, { width: 920, height: 680 })
  const candidateList = dialog.locator('.dsg-organize-candidate-list')
  assert.equal(await candidateList.evaluate((list) => list.scrollHeight > list.clientHeight && list.scrollWidth <= list.clientWidth + 1), true)
  const lastCandidate = candidates.and(page.locator('[value="synthetic-250"]'))
  assert.match(await lastCandidate.locator('..').textContent(), /会话 synthetic-250 智能整理长标题/u)
  await ui(page, 'candidates-all').click()
  await screenshot(page, 'zh-560x600-prepare')

  // The same scope exceeds the supported Quick range. Reject during estimation.
  await ui(page, 'mode').and(page.locator('[data-mode="quick"]')).click()
  const estimate = page.waitForResponse((reply) => reply.url().endsWith('/organize/estimate'))
  await ui(page, 'start').click()
  const oversized = await estimate
  assert.equal(oversized.status(), 409)
  assert.equal((await oversized.json()).code, 'organize-too-large')
  assert.deepEqual((await h.fixture()).calls, [])
  assert.equal((await h.fixture()).starts, 0)
  await waitState(page, 'failed')
  await ui(page, 'adjust').click()
  await waitState(page, 'idle')

  const logic = 'PRIVATE-SYNTHETIC-INSTRUCTION 根据长标题测试分组'
  await ui(page, 'logic-text').fill(logic)
  await ui(page, 'mode').and(page.locator('[data-mode="deep"]')).click()
  await ui(page, 'start').click()
  await waitState(page, 'confirming')
  assert.equal((await h.fixture()).starts, 0)
  assert.deepEqual((await h.fixture()).calls, [])
  const { runId, confirmDeep, allowOverLimit } = JSON.parse((await confirmStart(page)).raw)
  assert.deepEqual([confirmDeep, allowOverLimit], [true, true])
  await waitState(page, 'ready', 22000)
  const first = (await h.result(runId)).body
  const expected = Array.from({ length: 250 }, (_, i) => `synthetic-${i + 1}`).sort()
  assert.deepEqual(first.items.map(({ sessionId }) => sessionId).sort(), expected)
  assert.deepEqual(first.edits, unchangedEdits)
  assert.equal(first.run.expiresAt, null)
  assert.deepEqual(first.snapshot.logic, { preset: '', custom: true })
  assert.equal(/PRIVATE-SYNTHETIC/.test(JSON.stringify(first)), false, 'the host preview exposes only safe data')
  await screenshot(page, 'zh-560x600-preview')

  const viewportEvidence = []
  for (const viewport of [{ width: 350, height: 410 }, { width: 320, height: 180 }]) {
    await page.setViewportSize(viewport)
    const rect = await until(async () => {
      const box = await dialog.boundingBox()
      return box && box.x >= 0 && box.y >= 0 && box.x + box.width <= viewport.width && box.y + box.height <= viewport.height && box
    }, `organizer fits ${viewport.width}×${viewport.height}`)
    const content = dialog.locator('.dsg-organize-content')
    assert.equal(await content.evaluate((element) => element.scrollWidth <= element.clientWidth + 1), true)
    if (viewport.height === 410) {
      const row = await ui(page, 'item').first().boundingBox()
      const body = await content.boundingBox()
      assert.ok(row.y < body.y + body.height && row.y + row.height > body.y, 'first suggestion appears before scrolling')
    }
    await assertActionReachable(ui(page, 'later'))
    await assertActionReachable(ui(page, 'apply'))
    await screenshot(page, `zh-${viewport.width}x${viewport.height}-preview`)
    viewportEvidence.push({ viewport, rect })
  }
  await page.setViewportSize({ width: 1100, height: 800 })
  await until(async () => sameRect(await dialog.boundingBox(), wide), 'wide Chinese preview rect restored')
  assert.equal(/PRIVATE-SYNTHETIC-MODEL-REASON|PRIVATE-SYNTHETIC-INSTRUCTION/.test(await dialog.textContent()), false,
    'preview DOM excludes private model reasons and the raw instruction')
  await ui(page, 'tab-output').click()
  const logicShown = await ui(page, 'output').innerText()
  await ui(page, 'tab-output').click()

  const renamed = '重新命名后的中文分组'
  await ui(page, 'group-edit').first().click()
  const name = ui(page, 'rename').first()
  await name.fill(renamed)
  await name.press('Enter')
  const sessionId = await ui(page, 'item').first().getAttribute('data-session-id')
  const sessionSelector = page.locator(`[data-session-id="${sessionId}"]`)
  const row = ui(page, 'item').and(sessionSelector)
  assert.equal(await row.getAttribute('data-selected'), 'true')
  await row.getByTestId('session-groups-organize-skip').click()
  const skipped = ui(page, 'skipped').locator(`[data-session-id="${sessionId}"]`)
  assert.match(await skipped.textContent(), /会话/u)
  assert.equal(await row.count(), 0)
  await clickLater(page)
  await dialog.waitFor({ state: 'detached' })
  const saved = (await h.result(runId)).body
  assert.ok(saved.draftRevision > 0)
  assert.ok(saved.edits.groups.some(({ name }) => name === renamed))
  const itemEdit = saved.edits.items.find((item) => item.sessionId === sessionId)
  assert.deepEqual([itemEdit.selected, itemEdit.skipped, itemEdit.wasSelected], [false, true, true])
  const disk = await h.recovery()
  assert.doesNotMatch(disk, /PRIVATE-SYNTHETIC|Synthetic summary|"ticket"/)
  assert.equal(JSON.parse(disk).version, 1)
  assert.deepEqual(await h.load(), before)
  const generated = await h.fixture()
  assert.equal(generated.starts, 1)
  assert.equal(generated.calls.filter(({ phase }) => phase === 'summary').length, 250)
  assert.deepEqual(generated.calls.filter(({ phase }) => phase === 'cluster').flatMap(({ ids }) => ids).sort(), expected)
  noCancel(generated)
  await h.stop()

  const restarted = await host(t, 'large', h.cwd, 25 * 60 * 60 * 1000)
  assert.notEqual(restarted.pid, h.pid)
  assert.notEqual(restarted.port, h.port)
  const { page: fresh } = await openPage(t, restarted, { locale: 'zh' })
  await openOrganizer(fresh)
  await waitState(fresh, 'ready')
  const restored = (await restarted.result(runId)).body
  assert.notEqual(restored.run.hostEpoch, saved.run.hostEpoch)
  for (const key of ['runId', 'planId', 'items', 'groups', 'edits', 'draftRevision', 'estimate', 'usage']) {
    assert.deepEqual(restored[key], saved[key], `durable ${key}`)
  }
  assert.equal(await restarted.recovery(), disk, 'recovering and reading do not rewrite durable preview bytes')
  assert.equal(await ui(fresh, 'rename').first().inputValue(), renamed)
  await ui(fresh, 'edit').click()
  await ui(fresh, 'skipped').getByTestId('session-groups-organize-restore').click()
  const restoredRow = ui(fresh, 'item').and(fresh.locator(`[data-session-id="${sessionId}"]`))
  assert.equal(await restoredRow.getAttribute('data-selected'), 'true')
  assert.equal(await ui(fresh, 'skipped').count(), 0)
  await clickLater(fresh)
  await ui(fresh).waitFor({ state: 'detached' })
  const restoredDraft = (await restarted.result(runId)).body
  assert.ok(restoredDraft.draftRevision > saved.draftRevision)
  assert.deepEqual(restoredDraft.edits.items, [])
  assert.deepEqual(await restarted.load(), before)
  const { calls, starts, commits, applies } = await restarted.fixture()
  assert.deepEqual({ calls, starts, commits, applies }, { calls: [], starts: 0, commits: [], applies: [] })
  report('long Chinese preview recovery', { runId, candidates: expected.length, skippedAndRestored: sessionId,
    draftRevisions: [saved.draftRevision, restoredDraft.draftRevision], advanceHours: 25, callsAfterRestart: 0, wide, viewportEvidence })
  assert.match(logicShown, /自定义/u)
})

const noCancel = (metrics) => assert.equal(metrics.posts.filter((path) => path.endsWith('/cancel')).length, 0)

// Regression: a lost acknowledgement must never start another worker (including identical wire replay).
test('lost POST response and transparent replay never repeat generation', { timeout: 35000 }, async (t) => {
  const h = await host(t)
  const { page, context } = await openPage(t, h)
  const before = await h.load()
  const competitor = await makeAdmission(h, 'competing-start')
  assert.equal(competitor.status, 200)
  await confirmDialog(page)
  await h.fixture({ cutStart: '1', hold: 'summary' })
  const lost = page.waitForEvent('requestfailed', (r) => new URL(r.url()).pathname === startPath)
  const { raw } = await confirmStart(page, () => ui(page, 'confirm').evaluate((button) => { button.click(); button.click() }))
  const { runId } = JSON.parse(raw)
  const failed = await lost
  await waitStage(page, 'summary')
  const observed = (await h.status(runId)).body.run
  assert.equal(observed.runId, runId)
  assert.ok(Number.isFinite(observed.acceptedAt) && observed.acceptedAt >= 0)
  assert.equal((await h.fixture()).starts, 1, 'duplicate click/client observation did not start another POST')
  const { page: second } = await openPage(t, h, {}, context)
  await openOrganizer(second, { observe: true })
  await waitStage(second, 'summary')
  const replayed = await page.evaluate(async ({ path, body }) => {
    const response = await fetch(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body })
    return { status: response.status, body: await response.json() }
  }, { path: startPath, body: raw })
  assert.equal(replayed.status, 202)
  assert.equal(replayed.body.run.runId, runId)
  assert.equal(replayed.body.run.acceptedAt, observed.acceptedAt)
  assert.equal((await h.start(admissionStart('competing-start', competitor.body.admission))).body.code, 'organize-run-busy')
  assert.equal((await h.fixture()).calls.length, 1)
  await ui(page, 'cancel').click()
  await ui(page).waitFor({ state: 'hidden' })
  noCancel(await h.fixture())
  await h.fixture({ release: 'provider' })
  await waitState(second, 'ready')
  const plan = await inspectReady(h, runId)
  const { page: fresh } = await openPage(t, h)
  await openOrganizer(fresh)
  await waitState(fresh, 'ready')
  assert.equal((await h.result(runId)).body.planId, plan.planId)
  const metrics = await h.fixture()
  const delivery = metrics.events.filter((event) => event.operation === 'start' && event.runId === runId)
  assert.deepEqual(delivery.map(({ event, status }) => [event, status]), [['response-close', 202], ['response-finish', 202]])
  assert.equal(metrics.events.filter((event) => event.event === 'accepted' && event.runId === runId).length, 1)
  assert.equal(metrics.starts, 3, 'one browser POST, one byte-identical replay, and one rejected competitor')
  assert.deepEqual(metrics.commits, [])
  assert.deepEqual(await h.load(), before)
  report('lost ACK and replay', { ...assertWorker(metrics), runId, planId: plan.planId, delivery, clientFailure: failed.failure(), starts: metrics.starts })
})

// Regression: only named and authoritatively unconsumed admissions offer an explicit retry.
test('explicit retry after unsent POST uses identical admission bytes', { timeout: 35000 }, async (t) => {
  const h = await host(t)
  const { page } = await openPage(t, h)
  await confirmDialog(page)
  const cut = (route) => route.abort('connectionreset')
  await page.route(`**${startPath}`, cut, { times: 1 })
  const first = await confirmStart(page)
  const id = JSON.parse(first.raw).runId
  await waitState(page, 'retry-admission')
  assert.equal((await h.status(id)).body.admissionState, 'unconsumed')
  assert.equal((await h.fixture()).starts, 0)
  const retry = await confirmStart(page)
  assert.equal(retry.raw, first.raw)
  await waitState(page, 'ready')
  const plan = await inspectReady(h, id)
  const metrics = await h.fixture()
  assert.equal(metrics.starts, 1)
  assert.equal((await h.load()).revision, 0)
  report('explicit retry', { ...assertWorker(metrics), startsAtHost: metrics.starts, sameBytes: true, runId: id, planId: plan.planId })
})

// Regression: durable metadata must distinguish a crash from absence, without reusing the ticket or dispatching a worker.
test('fresh process on new port reports interruption without local storage', { timeout: 35000 }, async (t) => {
  const h = await host(t)
  const before = await h.load()
  const { page } = await openPage(t, h)
  await confirmDialog(page)
  await h.fixture({ hold: 'summary' })
  const { raw } = await confirmStart(page)
  const { runId } = JSON.parse(raw)
  await waitStage(page, 'summary')
  await until(async () => (await h.fixture()).waiting.includes('provider'), 'old worker held')
  const oldRun = (await h.status(runId)).body.run
  await h.stop(true)
  await page.close()
  const restarted = await host(t, 'normal', h.cwd)
  assert.notEqual(h.pid, restarted.pid)
  assert.notEqual(h.port, restarted.port)
  const { page: fresh } = await openPage(t, restarted)
  assert.deepEqual(await fresh.evaluate(() => Object.keys(localStorage).filter((key) => key.includes('organize'))), [])
  await openOrganizer(fresh)
  await waitState(fresh, 'interrupted')
  const interrupted = (await restarted.status()).body.run
  assert.equal(interrupted.runId, runId)
  assert.notEqual(interrupted.hostEpoch, oldRun.hostEpoch)
  assert.equal(interrupted.state, 'interrupted')
  assert.equal((await restarted.result(runId)).body.code, 'organize-run-not-ready')
  assert.equal((await restarted.start(raw)).body.code, 'organize-admission-expired')
  assert.equal(await ui(fresh, 'preview-editor').count(), 0)
  const metrics = await restarted.fixture()
  assert.equal(metrics.starts, 1, 'only the test probe sent an old ticket')
  assert.deepEqual(metrics.calls, [])
  assert.doesNotMatch(JSON.stringify(interrupted), /PRIVATE-SYNTHETIC-EXCERPT|Synthetic summary|Fixture synthetic-|ticket|planId/)
  assert.deepEqual(await restarted.load(), before)
  report('restart interruption', { old: { port: h.port, pid: h.pid, epoch: oldRun.hostEpoch },
    next: { port: restarted.port, pid: restarted.pid, epoch: interrupted.hostEpoch }, runId, generatedAfterRestart: 0, oldTicket: 'organize-admission-expired' })
})

// Regression: neither cancel nor late provider usage/JSON may publish a plan or schedule further work.
for (const phase of ['summary', 'cluster']) {
  test(`explicit ${phase} cancel drains late usage without preview`, { timeout: 35000 }, async (t) => {
    const h = await host(t)
    const before = await h.load()
    const { page } = await openPage(t, h)
    await confirmDialog(page)
    await h.fixture({ hold: phase })
    const { raw } = await confirmStart(page)
    const { runId } = JSON.parse(raw)
    await waitStage(page, phase)
    await until(async () => (await h.fixture()).waiting.includes('provider'), 'provider held before cancel')
    const old = (await h.status(runId)).body.run
    await ui(page, 'request-close').click()
    await ui(page, 'cancel-dismiss').waitFor()
    await page.keyboard.press('Escape')
    await ui(page, 'cancel-dismiss').waitFor({ state: 'hidden' })
    noCancel(await h.fixture())
    await page.keyboard.press('Escape')
    await ui(page, 'cancel-confirm').waitFor()
    const confirmBox = await ui(page, 'cancel-confirm').boundingBox()
    await page.mouse.dblclick(confirmBox.x + confirmBox.width / 2, confirmBox.y + confirmBox.height / 2)
    const cancelling = await waitRun(h, runId, 'cancelling')
    assert.equal(await ui(page).isVisible(), true, 'a repeated click cannot close the pending discard')
    assert.equal((await h.fixture()).posts.filter((path) => path.endsWith('/cancel')).length, 1)
    assert.equal((await cancel(h, cancelling)).body.run.state, 'cancelling')
    assert.equal((await h.result(runId)).body.code, 'organize-run-not-ready')
    await h.fixture({ release: 'provider' })
    const stopped = await waitRun(h, runId, 'cancelled')
    await ui(page).waitFor({ state: 'hidden' })
    assert.deepEqual(stopped.progress, cancelling.progress)
    assert.equal(stopped.usage.calls, (old.usage?.calls ?? 0) + 1)
    assert.equal(stopped.usage.totalTokens, (old.usage?.totalTokens ?? 0) + 12)
    assert.equal((await cancel(h, stopped)).body.run.state, 'cancelled')
    assert.equal((await h.result(runId)).body.code, 'organize-run-not-ready')
    const metrics = await h.fixture()
    assert.equal(metrics.calls.length, phase === 'summary' ? 1 : 48)
    assert.equal(metrics.aborts, 1)
    assert.deepEqual(metrics.commits, [])
    assert.deepEqual(await h.load(), before)
    report(`cancel ${phase}`, { runId, usageBefore: old.usage, usageAfter: stopped.usage, streams: metrics.calls.length, aborts: metrics.aborts })
  })
}

// Reconnect preserves the original batches and explicit release closes the same durable preview.
test('narrow fake context keeps every candidate and releases its durable RTL preview after a day', { timeout: 35000 }, async (t) => {
  const h = await host(t, 'narrow')
  const { page, context } = await openPage(t, h, { locale: 'ar', viewport: { width: 360, height: 620 } })
  const before = await h.load()
  await confirmDialog(page)
  await h.fixture({ hold: 'cluster' })
  const { raw } = await confirmStart(page)
  const { runId } = JSON.parse(raw)
  await waitStage(page, 'cluster')
  await until(async () => (await h.fixture()).waiting.includes('provider'), 'first small-window cluster batch held')
  const running = (await h.status(runId)).body.run
  assert.equal(running.progress.counts.candidates, 47)
  assert.deepEqual([running.progress.total, running.progress.processed], [47, 0])
  await context.setOffline(true)
  await ui(page, 'reconnecting').waitFor({ timeout: 12000 })
  await context.setOffline(false)
  await page.reload()
  await openOrganizer(page)
  await waitStage(page, 'cluster')
  await h.fixture({ release: 'provider' })
  await waitState(page, 'ready')
  const result = await inspectReady(h, runId)
  const geometry = await ui(page).evaluate((dialog) => {
    const rect = dialog.getBoundingClientRect()
    const content = dialog.querySelector('.dsg-organize-content')
    const title = dialog.querySelector('.dsg-dialog-title').textContent
    return { width: rect.width, height: rect.height, left: rect.left, right: rect.right, bottom: rect.bottom,
      scrollWidth: content.scrollWidth, clientWidth: content.clientWidth, scrollHeight: content.scrollHeight, clientHeight: content.clientHeight,
      lang: document.documentElement.lang, direction: getComputedStyle(dialog).direction, title }
  })
  assert.equal(geometry.lang, 'ar')
  assert.equal(geometry.direction, 'rtl')
  assert.match(geometry.title, /\p{Script=Arabic}/u)
  assert.ok(geometry.left >= 0 && geometry.right <= 360 && geometry.bottom <= 620, JSON.stringify(geometry))
  assert.ok(geometry.scrollWidth <= geometry.clientWidth + 1 && geometry.scrollHeight > geometry.clientHeight, JSON.stringify(geometry))
  const metrics = await h.fixture()
  const evidence = assertWorker(metrics, 'small')
  assert.equal(metrics.starts, 1)
  assert.ok(metrics.calls.filter(({ phase }) => phase === 'cluster').every(({ maxTokens }) => maxTokens === 800))
  assert.deepEqual(await h.load(), before)
  await page.route('**/dsh-session-grove/organize/cancel', async (route) => {
    assert.deepEqual(route.request().postDataJSON(), releaseRequest(result))
    await h.fixture({ advance: String(25 * 60 * 60 * 1000) })
    assert.deepEqual((await h.result(runId)).body, result)
    await route.continue()
  }, { times: 1 })
  await ui(page, 'request-close').click()
  const released = page.waitForResponse((response) => new URL(response.url()).pathname.endsWith('/organize/cancel'))
  await ui(page, 'cancel-confirm').click()
  const reply = await released
  assert.equal(reply.status(), 200)
  assert.equal((await reply.json()).run.state, 'closed')
  await ui(page).waitFor({ state: 'detached' })
  assert.equal((await h.result(runId)).body.code, 'organize-run-not-ready')
  const rejected = await h.api('/organize/apply', applyRequest(result, 'released-preview'))
  assert.equal(rejected.status, 409)
  assert.equal((await h.status(runId)).body.run.state, 'closed')
  assert.deepEqual(await h.load(), before)
  assert.deepEqual((await h.fixture()).commits, [])
  assert.deepEqual((await h.fixture()).applies, [{ status: 409, cut: false }])
  report('narrow context and RTL release', { ...evidence, scanCandidates: running.progress.counts.candidates,
    contextWindow: metrics.contextWindow, defaultMaxTokens: metrics.defaultMaxTokens, estimate: result.estimate,
    reportedSynthetic: result.usage, runId, planId: result.planId, geometry, revision: before.revision })
})

// Preview is read-only, Apply creates one new revision, and Undo uses the common commit route.
test('only apply writes the grouping document', { timeout: 45000 }, async (t) => {
  const h = await host(t)
  const before = await h.load()
  const { page } = await openPage(t, h)
  await confirmDialog(page)
  await h.fixture({ hold: 'cluster' })
  const { raw } = await confirmStart(page)
  const { runId } = JSON.parse(raw)
  await holdAfterFirstCluster(h, page, runId)
  assert.deepEqual(await h.load(), before)
  await h.fixture({ release: 'provider' })
  await waitState(page, 'ready')
  const result = await inspectReady(h, runId)
  assert.deepEqual([result.usage.calls, result.usage.totalTokens], [50, 600])
  const draft = applyRequest(result, 'guard-probe')
  await h.fixture({ enabled: 'false' })
  assert.equal((await h.api('/organize/apply', draft)).body.code, 'organize-disabled')
  await h.fixture({ enabled: 'true' })
  assert.deepEqual(await h.load(), before)
  assert.deepEqual((await h.fixture()).commits, [])
  // Wrong profile and stale base are rejected without modifying the production store.
  const wrongProfile = await h.api('/organize/apply', { ...draft, profileId: 'not-default' })
  assert.equal(wrongProfile.status, 409)
  assert.equal(wrongProfile.body.code, 'organize-stale')
  const newPreview = page.waitForResponse(async (reply) => {
    if (!new URL(reply.url()).pathname.endsWith('/run/result') || reply.status() !== 200) return false
    return (await reply.json()).applyRevision === draft.applyRevision + 1
  })
  const wrongBase = await h.api('/organize/apply', { ...draft, baseRevision: before.revision + 1 })
  assert.equal(wrongBase.status, 409)
  assert.equal(wrongBase.body.applyOutcome, 'rejected')
  assert.equal(wrongBase.body.applyRevision, draft.applyRevision + 1)
  assert.equal((await h.status(runId)).body.run.state, 'ready')
  assert.deepEqual(await h.load(), before)
  await newPreview
  const sent = waitPost(page, '/organize/apply')
  await ui(page, 'apply').click()
  const request = (await sent).postDataJSON()
  assert.equal(request.applyRevision, wrongBase.body.applyRevision)
  await waitState(page, 'done')
  await waitRun(h, runId, 'closed')
  const applied = await h.load()
  assert.equal(applied.revision, before.revision + 1)
  assert.deepEqual(applied.doc.groups.flatMap(({ sessionIds }) => sessionIds).sort(), expectedIds)
  assert.deepEqual((await h.fixture()).commits, [])
  const { receipt } = (await h.result(runId)).body
  assert.equal(receipt.attemptId, request.attemptId)
  assert.equal(receipt.baseRevision, before.revision)
  assert.equal(receipt.afterRevision, applied.revision)
  assert.match(receipt.baselineDigest, /^[a-f0-9]{64}$/)
  assert.deepEqual(receipt.applied.map(({ sessionId }) => sessionId).sort(), expectedIds)
  assert.deepEqual(receipt.skipped, [])
  await ui(page, 'undo').click()
  await ui(page).getByText('The last organize was undone.').waitFor()
  await until(async () => (await h.load()).revision === before.revision + 2, 'Undo commits next revision')
  const undone = await h.load()
  assert.deepEqual(undone.doc.groups, before.doc.groups)
  assert.deepEqual(undone.doc.ungrouped, before.doc.ungrouped)
  const metrics = await h.fixture()
  assert.deepEqual(metrics.commits, [200])
  assert.deepEqual(metrics.applies.map(({ status }) => status), [403, 409, 409, 200])
  noCancel(metrics)
  report('manual apply and undo', { ...assertWorker(metrics), revisions: [before.revision, applied.revision, undone.revision],
    applyResponses: metrics.applies, commonCommits: metrics.commits, releases: 0, runId, planId: result.planId })
})

test('organizer footer stays fixed in RTL and its actions remain reachable in a short viewport', { timeout: 35000 }, async (t) => {
  const h = await host(t, 'narrow')
  const { page } = await openPage(t, h, { locale: 'ar', timezoneId: 'UTC' })
  const before = await h.load()
  await confirmDialog(page)
  const dialog = ui(page)
  assert.equal(await dialog.locator('.dsg-organize-status').count(), 0)
  const { raw } = await confirmStart(page)
  const { runId } = JSON.parse(raw)
  await waitState(page, 'ready')
  const result = await inspectReady(h, runId)
  const { run } = (await h.status(runId)).body
  const formattedTime = await page.evaluate((time) =>
    new Intl.DateTimeFormat('ar', { dateStyle: 'medium', timeStyle: 'short' }).format(time), run.updatedAt)
  assert.equal(await ui(page, 'updated').textContent(), `آخر تحديث: ${formattedTime}`)
  assert.equal(await ui(page, 'usage').getAttribute('data-completeness'), 'reported')
  assert.equal(await ui(page, 'usage').textContent(),
    `الاستخدام المُبلّغ عنه: ${result.usage.totalTokens} رمزًا (الاستدعاءات: ${result.usage.calls})`)
  assert.equal(await ui(page, 'item').count(), result.items.length)
  assert.equal(await ui(page, 'apply').isEnabled(), true)

  const measure = ({ scroll, whole = false, output = false } = {}) => dialog.evaluate((frame, options) => {
    const rect = (element) => {
      const { top, bottom, left, right } = element.getBoundingClientRect()
      return { top, bottom, left, right }
    }
    const find = (id) => frame.querySelector(`[data-testid="session-groups-${id}"]`)
    const layout = frame.querySelector('.dsg-organize-layout')
    const body = frame.querySelector('.dsg-organize-content')
    const outputPanel = find('organize-output')
    const rows = options.output ? outputPanel.children : body.querySelectorAll('[data-testid="session-groups-organize-item"]')
    const last = rows[rows.length - 1]
    const port = options.whole ? layout : body
    if (options.scroll === 'top') port.scrollTop = 0
    if (options.scroll === 'end') port.scrollTop = port.scrollHeight
    if (options.scroll === 'last-start') port.scrollTop += rect(last).top - rect(port).top - 2
    if (options.scroll === 'last-end') port.scrollTop += rect(last).bottom - rect(port).bottom + 4
    return {
      frame: rect(frame), body: rect(body), title: rect(find('dialog-titlebar')),
      footer: rect(frame.querySelector('.dsg-organize-footer')), actions: rect(frame.querySelector('.dsg-organize-actions')),
      updated: rect(find('organize-updated')), usage: rect(find('organize-usage')),
      later: rect(find('organize-later')), apply: rect(find('organize-apply')),
      first: rect(rows[0]), last: rect(last),
      scrollTop: [layout.scrollTop, body.scrollTop, outputPanel.scrollTop],
      layoutScrollRange: layout.scrollHeight - layout.clientHeight,
      overflowY: [layout, body, outputPanel].map((element) => getComputedStyle(element).overflowY),
      direction: getComputedStyle(frame).direction,
    }
  }, { scroll, whole, output })
  const contains = (outer, inner) => inner.top >= outer.top - 1 && inner.bottom <= outer.bottom + 1 &&
    inner.left >= outer.left - 1 && inner.right <= outer.right + 1
  const disjoint = (a, b) => a.right <= b.left || b.right <= a.left || a.bottom <= b.top || b.bottom <= a.top
  const showsY = (port, y) => y >= port.top && y <= port.bottom
  const footerParts = ['footer', 'actions', 'updated', 'usage', 'later', 'apply']
  const assertFooterFlow = (layout) => {
    for (const part of footerParts.slice(1)) assert.ok(contains(layout.footer, layout[part]), part)
    assert.ok(layout.body.bottom <= layout.footer.top)
    assert.ok(disjoint(layout.updated, layout.usage))
    assert.ok(disjoint(layout.updated, layout.actions))
    assert.ok(disjoint(layout.usage, layout.actions))
    assert.ok(disjoint(layout.later, layout.apply))
  }
  const assertBodyScroll = async (output = false) => {
    const start = await measure({ output, scroll: 'top' })
    const end = await measure({ output, scroll: output ? 'last-end' : 'end' })
    assertFooterFlow(end)
    assert.ok(contains(end.frame, end.footer))
    assert.equal(end.layoutScrollRange, 0, JSON.stringify(end))
    assert.deepEqual(end.overflowY.slice(1), ['auto', 'visible'])
    const [frameScroll, bodyScroll, outputScroll] = end.scrollTop
    assert.ok(bodyScroll > 0 && end.first.top < start.first.top)
    assert.deepEqual([frameScroll, outputScroll], [0, 0])
    assert.ok(showsY(end.body, end.last.bottom), JSON.stringify(end))
    const lastStart = await measure({ output, scroll: 'last-start' })
    assert.ok(showsY(lastStart.body, lastStart.last.top), JSON.stringify(lastStart))
    for (const part of footerParts) assert.deepEqual(end[part], start[part], part)
    return end
  }

  const wide = await assertBodyScroll()
  assert.equal(wide.direction, 'rtl')
  assert.equal(wide.updated.right, wide.body.right)
  assert.equal(wide.actions.left, wide.body.left)
  assert.ok(wide.updated.left > wide.actions.right)

  await page.setViewportSize({ width: 350, height: 410 })
  await until(async () => (await dialog.boundingBox()).height === 348, '350×410 RTL organizer geometry')
  const compact = await measure({ scroll: 'top' })
  assert.ok(compact.first.top < compact.body.bottom && compact.first.bottom > compact.body.top)
  await assertActionReachable(ui(page, 'apply'))
  await screenshot(page, 'ar-350x410-preview')

  await page.setViewportSize({ width: 350, height: 245 })
  await until(async () => (await dialog.boundingBox()).height === 208, '350×245 organizer geometry')
  const narrow = await assertBodyScroll()
  assert.ok(narrow.usage.bottom < narrow.actions.top, 'status and actions wrap onto separate lines')
  await ui(page, 'tab-output').click()
  await assertBodyScroll(true)

  const corner = testId(page, 'dialog-resizer')
  await ui(page, 'tab-output').click()
  for (let step = 0; step < 3; step++) await corner.press('ArrowUp')
  assert.equal((await dialog.boundingBox()).height, 180)
  await assertBodyScroll()

  await page.setViewportSize({ width: 350, height: 120 })
  await until(async () => (await dialog.boundingBox()).height === 102, '350×120 organizer geometry')
  const tinyTop = await measure({ whole: true, scroll: 'top' })
  const tinyLast = await measure({ whole: true, scroll: 'last-end' })
  assertFooterFlow(tinyLast)
  assert.deepEqual(tinyLast.overflowY, ['auto', 'visible', 'visible'])
  const [wholeScroll, tinyBodyScroll, tinyOutputScroll] = tinyLast.scrollTop
  assert.ok(wholeScroll > 0)
  assert.deepEqual([tinyBodyScroll, tinyOutputScroll], [0, 0])
  assert.equal(tinyLast.title.top, tinyTop.title.top - wholeScroll)
  assert.equal(tinyLast.footer.top, tinyTop.footer.top - wholeScroll)
  assert.ok(showsY(tinyLast.frame, tinyLast.last.bottom))
  const tinyLastStart = await measure({ whole: true, scroll: 'last-start' })
  assert.ok(showsY(tinyLastStart.frame, tinyLastStart.last.top))

  await corner.focus()
  const tinyEnd = await measure({ whole: true, scroll: 'end' })
  assert.ok(tinyEnd.title.bottom < tinyEnd.frame.top)
  await page.keyboard.press('Tab')
  const titlebar = testId(page, 'dialog-titlebar')
  assert.equal(await titlebar.evaluate((element) => document.activeElement === element), true)
  const wrapped = await measure({ whole: true })
  assert.ok(contains(wrapped.frame, wrapped.title))

  await ui(page, 'tab-output').click()
  const tinyOutputTop = await measure({ whole: true, output: true })
  const tinyOutputEnd = await measure({ whole: true, output: true, scroll: 'last-end' })
  assert.ok(tinyOutputEnd.scrollTop[0] > tinyOutputTop.scrollTop[0])
  assert.deepEqual(tinyOutputEnd.scrollTop.slice(1), [0, 0])
  assert.ok(showsY(tinyOutputEnd.frame, tinyOutputEnd.last.bottom))
  await ui(page, 'reconfigure').evaluate((element) => element.focus({ preventScroll: true }))
  const beforeTab = await measure({ whole: true, output: true, scroll: 'top' })
  assert.ok(beforeTab.later.top >= beforeTab.frame.bottom)
  await page.keyboard.press('Tab')
  const later = ui(page, 'later')
  assert.equal(await later.evaluate((element) => document.activeElement === element), true)
  const focused = await measure({ whole: true, output: true })
  assert.ok(contains(focused.frame, focused.later))
  assert.ok(focused.scrollTop[0] > beforeTab.scrollTop[0])
  const x = (focused.later.left + focused.later.right) / 2
  const y = (focused.later.top + focused.later.bottom) / 2
  assert.equal(await later.evaluate((element, point) => element.contains(document.elementFromPoint(point.x, point.y)), { x, y }), true)
  await page.mouse.click(x, y)
  await dialog.waitFor({ state: 'detached' })
  assert.equal((await h.status(runId)).body.run.state, 'ready')
  assert.deepEqual((await h.result(runId)).body, result)
  assert.deepEqual(await h.load(), before)
  noCancel(await h.fixture())
})

test('shared organizer frame keeps a keyboard height edit through pointer release and reopen', { timeout: 28000 }, async (t) => {
  const h = await host(t, 'selection')
  const { page } = await openPage(t, h, { viewport: { width: 1100, height: 410 } })
  const dialog = ui(page)
  const key = 'dsh-session-grove.dialog.geometry.v9'
  const preferred = { x: 299, y: 114, width: 570, height: 600 }
  const other = { x: 650, y: 100, width: 360, height: 200 }
  const original = JSON.stringify({ organize: preferred, 'profile-manage': other })
  const storage = () => page.evaluate((key) => localStorage.getItem(key), key)
  const afterPaint = () => page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  await page.evaluate(([key, value]) => localStorage.setItem(key, value), [key, original])
  await prepareOrganizer(page)
  const clamped = { x: 299, y: 54, width: 570, height: 348 }
  assert.deepEqual(await dialog.boundingBox(), clamped)

  const east = await dialog.locator('.dsg-dialog-resizer[data-dir="e"]').boundingBox()
  const x = east.x + east.width / 2
  const y = east.y + east.height / 2
  await page.mouse.move(x, y)
  await page.mouse.down()
  await page.mouse.move(x - 30, y, { steps: 3 })
  await afterPaint()
  assert.deepEqual(await dialog.boundingBox(), { ...clamped, width: 540 })
  assert.equal(await storage(), original, 'pointer edits stay transient until release')

  await page.setViewportSize({ width: 1100, height: 800 })
  await afterPaint()
  assert.deepEqual(await dialog.boundingBox(), { ...preferred, width: 540 })
  assert.equal(await storage(), original, 'passive viewport growth preserves stored bytes')

  await testId(page, 'dialog-resizer').focus()
  await page.keyboard.press('ArrowUp')
  await afterPaint()
  const afterKey = await dialog.boundingBox()
  const expected = { ...preferred, width: 540, height: 590 }
  assert.deepEqual(afterKey, expected)
  assert.deepEqual(JSON.parse(await storage()), {
    organize: { ...preferred, height: 590 }, 'profile-manage': other,
  }, 'key release only saves the keyboard edit')

  await page.mouse.up()
  await afterPaint()
  const afterRelease = await dialog.boundingBox()
  const saved = JSON.parse(await storage())
  await page.keyboard.press('Escape')
  await dialog.waitFor({ state: 'detached' })
  await prepareOrganizer(page)
  await afterPaint()
  const reopened = await dialog.boundingBox()
  const { starts, calls } = await h.fixture()
  report('concurrent dialog geometry', { chromium: browser.version(), afterKey, afterRelease, saved, reopened, starts, calls: calls.length })
  assert.deepEqual(afterRelease, expected, 'pointer release keeps the accepted keyboard height')
  assert.deepEqual(reopened, expected, 'reopening restores both edits')
  assert.deepEqual(saved, { organize: expected, 'profile-manage': other })
  assert.equal(starts, 0)
  assert.deepEqual(calls, [])
})

async function checkQueuedResizeAndKey(t, { key, dx, keyboardOnly, combined }) {
  const h = await host(t, 'selection')
  const { page } = await openPage(t, h)
  const dialog = ui(page)
  const storageKey = 'dsh-session-grove.dialog.geometry.v9'
  const preferred = { x: 299, y: 114, width: 570, height: 600 }
  const other = { x: 650, y: 100, width: 360, height: 200 }
  const original = JSON.stringify({ organize: preferred, 'profile-manage': other })
  const storage = () => page.evaluate((key) => localStorage.getItem(key), storageKey)
  const close = async () => {
    await page.keyboard.press('Escape')
    await dialog.waitFor({ state: 'detached' })
  }

  for (const endType of ['pointerup', 'pointercancel']) {
    await page.evaluate(([key, value]) => localStorage.setItem(key, value), [storageKey, original])
    await prepareOrganizer(page)
    assert.deepEqual(await dialog.boundingBox(), preferred)
    const { sample, beforeKey, afterKeyDown, keyHandled } = await dialog.evaluate((element, input) => {
      const east = element.querySelector('.dsg-dialog-resizer[data-dir="e"]')
      const keyboardTarget = element.querySelector(input.key === 'Home'
        ? '[data-testid="session-groups-dialog-titlebar"]'
        : '[data-testid="session-groups-dialog-resizer"]')
      const edge = east.getBoundingClientRect()
      const origin = { clientX: edge.left + edge.width / 2, clientY: edge.top + edge.height / 2 }
      const sample = { clientX: origin.clientX + input.dx, clientY: origin.clientY }
      const pointer = { bubbles: true, cancelable: true, pointerId: 1, pointerType: 'mouse', buttons: 1 }
      const keyboard = { bubbles: true, cancelable: true, key: input.key }
      keyboardTarget.focus()
      east.dispatchEvent(new PointerEvent('pointerdown', { ...pointer, ...origin }))
      document.dispatchEvent(new PointerEvent('pointermove', { ...pointer, ...sample }))
      // The key and pointermove are in the same task, before the queued frame can run.
      const beforeKey = localStorage.getItem(input.storageKey)
      const keyHandled = !keyboardTarget.dispatchEvent(new KeyboardEvent('keydown', keyboard))
      const afterKeyDown = localStorage.getItem(input.storageKey)
      keyboardTarget.dispatchEvent(new KeyboardEvent('keyup', keyboard))
      return { sample, beforeKey, afterKeyDown, keyHandled }
    }, { key, dx, storageKey })
    assert.equal(keyHandled, true, `${key} is handled by the dialog`)
    assert.equal(beforeKey, original, 'queued pointer alone does not write v9 storage')
    if (key !== 'Home') assert.equal(afterKeyDown, original, 'arrow key is persisted on keyup')

    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    assert.deepEqual(await dialog.boundingBox(), combined, `${key} uses the queued pointer preview`)
    assert.deepEqual(JSON.parse(await storage()), { organize: keyboardOnly, 'profile-manage': other },
      'before the gesture ends, storage reflects only the keyboard edit')

    await page.evaluate(({ type, sample }) => {
      const coords = type === 'pointerup' ? sample : { clientX: 0, clientY: 0 }
      document.dispatchEvent(new PointerEvent(type, {
        ...coords, bubbles: true, pointerId: 1, pointerType: 'mouse',
      }))
    }, { type: endType, sample })
    assert.deepEqual(await dialog.boundingBox(), combined, `${endType} settles both edits`)
    assert.deepEqual(JSON.parse(await storage()), { organize: combined, 'profile-manage': other })
    await close()
    await prepareOrganizer(page)
    assert.deepEqual(await dialog.boundingBox(), combined, `${endType} geometry survives reopening`)
    await close()
  }

  const { starts, calls } = await h.fixture()
  assert.equal(starts, 0)
  assert.deepEqual(calls, [])
  report('queued pointer and keyboard geometry', { key, keyboardOnly, combined, starts, calls: calls.length })
}

test('shared organizer frame applies ArrowRight after a queued east resize to the minimum', { timeout: 28000 }, (t) =>
  checkQueuedResizeAndKey(t, {
    key: 'ArrowRight',
    dx: -300,
    keyboardOnly: { x: 299, y: 114, width: 580, height: 600 },
    combined: { x: 299, y: 114, width: 330, height: 600 },
  }))

test('shared organizer frame centers Home using the queued east resize width', { timeout: 28000 }, (t) =>
  checkQueuedResizeAndKey(t, {
    key: 'Home',
    dx: -30,
    keyboardOnly: { x: 265, y: 100, width: 570, height: 600 },
    combined: { x: 280, y: 100, width: 540, height: 600 },
  }))

test('ordinary dialog Home centers the visible size and preserves the saved size', { timeout: 28000 }, async (t) => {
  const h = await host(t, 'selection')
  const wide = { width: 1100, height: 800 }
  const narrow = { width: 420, height: 410 }
  const storageKey = 'dsh-session-grove.dialog.geometry.v9'
  const preferred = { x: 299, y: 114, width: 570, height: 600 }
  const visible = { x: 21, y: 31, width: 378, height: 348 }
  const restored = { ...preferred, x: visible.x, y: visible.y }
  const other = { x: 50, y: 60, width: 560, height: 600 }
  const { page } = await openPage(t, h)
  // The fixture has no launchers for these dialogs. Export its store from the
  // unminified fixture entry so the real DialogHost handles both geometry keys.
  await page.route(`${h.url}/browser.js`, async (route) => {
    const response = await route.fetch()
    await route.fulfill({ response, body: `${await response.text()}\nexport { store as geometryStore }\n` })
  })
  await page.reload()
  await page.locator('[data-document-state="ready"]').waitFor()
  const open = (dialog) => page.evaluate(async (descriptor) => {
    const { geometryStore } = await import('/browser.js')
    geometryStore.dispatch('dialog', { dialog: descriptor })
  }, dialog)
  const storage = () => page.evaluate((key) => localStorage.getItem(key), storageKey)
  for (const descriptor of [
    { kind: 'profile-manage', titleKey: 'profiles.title' },
    { kind: 'new-group', titleKey: 'dialog.newGroup' },
    { kind: 'profile-preview', targetName: 'Geometry profile' },
  ]) {
    const { kind } = descriptor
    await t.test(kind, async () => {
      await page.setViewportSize(wide)
      const initial = JSON.stringify({ [kind]: preferred, organize: other })
      await page.evaluate(([key, value]) => localStorage.setItem(key, value), [storageKey, initial])
      await open(descriptor)
      const dialog = testId(page, 'dialog').and(page.locator(`[data-kind="${kind}"][data-positioned="true"]`))
      const target = testId(dialog, kind === 'new-group' ? 'dialog-resizer' : 'dialog-titlebar')
      try {
        assert.deepEqual(await dialog.boundingBox(), preferred)
        await page.setViewportSize(narrow)
        await until(async () => (await dialog.boundingBox()).width === visible.width, `${kind} narrow width`)
        assert.deepEqual(await dialog.boundingBox(), { x: 34, y: 114, width: 378, height: 348 })
        assert.equal(await storage(), initial, 'viewport resize must leave the v9 preference intact')

        await target.press('Home')
        assert.deepEqual(await dialog.boundingBox(), visible, 'Home centers the visible rectangle')
        assert.deepEqual(JSON.parse(await storage()), { [kind]: restored, organize: other })

        await page.setViewportSize(wide)
        await until(async () => (await dialog.boundingBox()).width === restored.width, `${kind} restored width`)
        assert.deepEqual(await dialog.boundingBox(), restored)
        await target.press('Escape')
        await dialog.waitFor({ state: 'hidden' })
        await open(descriptor)
        assert.deepEqual(await dialog.boundingBox(), restored, 'Home position and original size survive reopening')
      } finally {
        await open(null)
        await dialog.waitFor({ state: 'hidden' })
      }
    })
  }
  const { calls, starts } = await h.fixture()
  assert.equal(starts, 0)
  assert.deepEqual(calls, [])
  report('ordinary dialog Home geometry', { narrow, visible, restored, starts, calls: calls.length })
})

async function openPointerGeometry(t) {
  const h = await host(t, 'selection')
  const { page, context } = await openPage(t, h)
  const storageKey = 'dsh-session-grove.dialog.geometry.v9'
  const preferred = { x: 299, y: 114, width: 570, height: 600 }
  const other = { x: 650, y: 100, width: 360, height: 200 }
  const original = JSON.stringify({ organize: preferred, 'profile-manage': other })
  await page.evaluate(([key, value]) => localStorage.setItem(key, value), [storageKey, original])
  await prepareOrganizer(page)
  const dialog = ui(page)
  assert.deepEqual(await dialog.boundingBox(), preferred)
  const storage = () => page.evaluate((key) => localStorage.getItem(key), storageKey)
  return { h, page, context, dialog, preferred, other, original, storage }
}

test('shared organizer frame ignores move, release and cancel from a different pointer', { timeout: 28000 }, async (t) => {
  const { h, page, dialog, preferred, other, original, storage } = await openPointerGeometry(t)
  const east = dialog.locator('.dsg-dialog-resizer[data-dir="e"]')
  const emit = (target, type, pointerId, clientX) => target.dispatchEvent(type, {
    pointerId, clientX, clientY: 414, pointerType: pointerId === 1 ? 'touch' : 'pen',
    isPrimary: true, button: 0, buttons: type === 'pointerup' || type === 'pointercancel' ? 0 : 1,
    bubbles: true, cancelable: true,
  })
  const surface = page.locator('html')
  const afterPaint = () => page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  const resized = { ...preferred, width: 540 }

  await emit(east, 'pointerdown', 1, 869)
  await emit(surface, 'pointermove', 1, 839)
  await emit(surface, 'pointerup', 2, 1030)
  assert.equal(await storage(), original, 'a different pointerup cannot save the resize')
  await afterPaint()
  assert.deepEqual(await dialog.boundingBox(), resized)

  await emit(surface, 'pointermove', 2, 1030)
  await afterPaint()
  assert.deepEqual(await dialog.boundingBox(), resized, 'a different pointermove cannot replace the pending rectangle')
  assert.equal(await storage(), original)
  await emit(surface, 'pointercancel', 2, 0)
  assert.equal(await storage(), original, 'a different pointercancel cannot settle the resize')

  await emit(surface, 'pointerup', 1, 839)
  assert.deepEqual(await dialog.boundingBox(), resized)
  assert.deepEqual(JSON.parse(await storage()), { organize: resized, 'profile-manage': other })
  await page.keyboard.press('Escape')
  await dialog.waitFor({ state: 'detached' })
  await prepareOrganizer(page)
  assert.deepEqual(await dialog.boundingBox(), resized)

  const { starts, calls } = await h.fixture()
  assert.equal(starts, 0)
  assert.deepEqual(calls, [])
})

test('shared organizer frame releases the active pointer listeners and queued frame on close', { timeout: 28000 }, async (t) => {
  const { h, page, context, dialog, preferred, original, storage } = await openPointerGeometry(t)
  const cdp = await context.newCDPSession(page)
  const { result: { objectId } } = await cdp.send('Runtime.evaluate', { expression: 'document' })
  const pointerTypes = ['pointermove', 'pointerup', 'pointercancel']
  const pointerListeners = async () => {
    const { listeners } = await cdp.send('DOMDebugger.getEventListeners', { objectId })
    return listeners.map(({ type }) => type).filter((type) => pointerTypes.includes(type)).sort()
  }
  const before = await pointerListeners()
  const queued = await dialog.evaluate((element) => {
    const east = element.querySelector('.dsg-dialog-resizer[data-dir="e"]')
    const title = element.querySelector('.dsg-dialog-titlebar')
    const emit = (target, type, pointerId, clientX) => target.dispatchEvent(new PointerEvent(type, {
      pointerId, clientX, clientY: 414, pointerType: pointerId === 1 ? 'touch' : 'pen',
      isPrimary: true, button: 0, buttons: 1, bubbles: true, cancelable: true,
    }))
    const requestFrame = window.requestAnimationFrame
    const cancelFrame = window.cancelAnimationFrame
    const pending = new Map()
    let id = 0
    // Hold only the callbacks scheduled by these synchronous pointer events.
    window.requestAnimationFrame = (callback) => {
      pending.set(--id, callback)
      return id
    }
    window.cancelAnimationFrame = (frameId) => {
      if (frameId < 0) pending.delete(frameId)
      else cancelFrame.call(window, frameId)
    }
    window.readPendingDialogFrames = () => {
      window.cancelAnimationFrame = cancelFrame
      delete window.readPendingDialogFrames
      return pending.size
    }
    try {
      emit(east, 'pointerdown', 1, 869)
      emit(title, 'pointerdown', 2, 1030)
      emit(document, 'pointermove', 2, 1000)
      emit(document, 'pointermove', 1, 839)
      return pending.size
    } finally {
      window.requestAnimationFrame = requestFrame
    }
  })
  const during = await pointerListeners()
  const beforeClose = await storage()
  await page.keyboard.press('Escape')
  await dialog.waitFor({ state: 'detached' })
  const after = await pointerListeners()
  const pending = await page.evaluate(() => window.readPendingDialogFrames())

  assert.deepEqual({ after, pending }, { after: before, pending: 0 }, 'close removes the original listeners and cancels its frame')
  assert.deepEqual(during, [...before, ...pointerTypes].sort(), 'a second press does not subscribe another gesture')
  assert.equal(queued, 1, 'only the active pointer schedules a frame')
  assert.equal(beforeClose, original)
  assert.equal(await storage(), original, 'close does not persist the transient resize')
  await prepareOrganizer(page)
  assert.deepEqual(await dialog.boundingBox(), preferred)
  const { starts, calls } = await h.fixture()
  assert.equal(starts, 0)
  assert.deepEqual(calls, [])
})

test('organizer portal stays interactive outside a transformed inert drawer', { timeout: 35000 }, async (t) => {
  const h = await host(t, 'selection')
  const { page } = await openPage(t, h, { locale: 'ar', drawer: true })
  const dialog = ui(page)
  const backdrop = ui(page, 'backdrop')
  const titlebar = testId(page, 'dialog-titlebar')
  const trigger = testId(page, 'profile-trigger')
  const outside = page.locator('#outside-drawer')
  const wide = page.viewportSize()
  const narrow = { width: 320, height: 180 }
  const hasFocus = (locator) => locator.evaluate((element) => element === document.activeElement)
  const hit = (locator) => locator.evaluate((element) => {
    const rect = element.getBoundingClientRect()
    return element.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2))
  })

  await page.evaluate(() => {
    // Count only DialogHost's native listeners, excluding React's delegation.
    const watched = new Map([
      ['onKeyDown', 'keydown'], ['onWindowEscape', 'keydown'], ['onMove', 'pointermove'],
      ['onEnd', 'pointerup'],
    ])
    const counts = new Map()
    for (const target of [document, window]) {
      const add = target.addEventListener.bind(target)
      const remove = target.removeEventListener.bind(target)
      const track = (type, listener, delta) => {
        if (watched.get(listener?.name) !== type && !(listener?.name === 'onEnd' && type === 'pointercancel')) return
        const key = `${listener.name}:${type}`
        counts.set(key, (counts.get(key) ?? 0) + delta)
      }
      target.addEventListener = (type, listener, options) => { track(type, listener, 1); add(type, listener, options) }
      target.removeEventListener = (type, listener, options) => { track(type, listener, -1); remove(type, listener, options) }
    }
    window.organizerListeners = () => Object.fromEntries([...counts].filter(([, count]) => count !== 0))
  })
  const listeners = () => page.evaluate(() => window.organizerListeners())
  const openKeys = { 'onKeyDown:keydown': 1, 'onWindowEscape:keydown': 1 }

  await prepareOrganizer(page)
  await ui(page, 'candidate').first().waitFor()
  await ui(page, 'model-picker').selectOption(JSON.stringify(['synthetic', 'wide']))
  const original = await dialog.elementHandle()
  const originalRect = await dialog.boundingBox()
  const typography = await dialog.evaluate((element) => {
    const wrapper = element.parentElement
    const candidate = element.querySelector('.dsg-organize-candidate > span > span')
    const mode = element.querySelector('.dsg-organize-mode')
    const body = getComputedStyle(document.body)
    const root = getComputedStyle(document.querySelector('.dsg-root'))
    const text = getComputedStyle(candidate)
    return {
      portal: wrapper.parentElement === document.body,
      direction: [body.direction, root.direction, wrapper.dir, getComputedStyle(element).direction],
      size: [body.fontSize, root.fontSize, text.fontSize],
      line: [root.lineHeight, text.lineHeight],
      families: [body.fontFamily, root.fontFamily, text.fontFamily, getComputedStyle(mode).fontFamily,
        getComputedStyle(element.querySelector('select')).fontFamily],
      align: getComputedStyle(mode).textAlign,
      themedTitle: getComputedStyle(element.querySelector('.dsg-dialog-title')).fontSize,
      background: getComputedStyle(element).backgroundColor,
    }
  })
  assert.deepEqual(typography, {
    portal: true, direction: ['ltr', 'rtl', 'rtl', 'rtl'], size: ['11px', '19px', '19px'], line: ['26.6px', '26.6px'],
    families: ['Arial', 'Georgia', 'Georgia', 'Georgia', 'Georgia'], align: 'right', themedTitle: '17px', background: 'rgb(232, 231, 230)',
  })
  assert.deepEqual(await listeners(), openKeys)
  await page.setViewportSize(narrow)
  await until(() => trigger.evaluate((element) => {
    const drawer = element.closest('[inert]')
    return drawer && new DOMMatrix(getComputedStyle(drawer).transform).m41 === -272
  }), 'drawer translates and becomes inert')
  await until(async () => (await dialog.boundingBox()).height === 153, '320×180 organizer height')
  const rect = await dialog.boundingBox()
  assert.ok(rect.x >= 0 && rect.y >= 0 && rect.x + rect.width <= narrow.width && rect.y + rect.height <= narrow.height, JSON.stringify(rect))
  assert.equal(await hit(titlebar), true)
  await titlebar.click()
  await titlebar.focus()
  assert.equal(await hasFocus(titlebar), true)
  await page.keyboard.press('Tab')
  assert.equal(await hasFocus(ui(page, 'request-close')), true)
  const candidate = ui(page, 'candidate').first()
  const selected = await candidate.isChecked()
  await candidate.click()
  assert.equal(await hit(candidate), true)
  assert.equal(await hasFocus(candidate), true)
  assert.equal(await candidate.isChecked(), !selected)
  assert.ok(await dialog.locator('.dsg-organize-layout').evaluate((element) => element.scrollTop > 0))
  const selectAll = ui(page, 'candidates-all')
  if (await selectAll.isEnabled()) await selectAll.click()
  await ui(page, 'start').click({ trial: true })
  assert.equal(await hit(ui(page, 'start')), true)

  await page.setViewportSize(wide)
  await until(async () => (await dialog.boundingBox()).height === originalRect.height, 'restored organizer height')
  assert.deepEqual(await dialog.boundingBox(), originalRect)
  assert.equal(await dialog.evaluate((element, opened) => element === opened, original), true)
  await original.dispose()
  await page.keyboard.press('Escape')
  await backdrop.waitFor({ state: 'detached' })
  await until(() => hasFocus(trigger), 'exact wide profile trigger focus')
  assert.deepEqual(await listeners(), {})

  await prepareOrganizer(page)
  await page.setViewportSize(narrow)
  await until(() => trigger.evaluate((element) => !!element.closest('[inert]')), 'inert trigger on second opening')
  await trigger.evaluate((element) => {
    const focus = element.focus.bind(element)
    window.inertTriggerFocusAttempts = 0
    element.focus = (...args) => { window.inertTriggerFocusAttempts += 1; focus(...args) }
  })
  await ui(page, 'request-close').click()
  await backdrop.waitFor({ state: 'detached' })
  assert.equal(await hasFocus(trigger), false)
  assert.equal(await page.evaluate(() => window.inertTriggerFocusAttempts), 0)
  assert.deepEqual(await listeners(), {})

  await page.locator('#open-drawer').click()
  await prepareOrganizer(page)
  assert.equal((await dialog.boundingBox()).height, rect.height)
  await ui(page, 'request-close').click()
  await backdrop.waitFor({ state: 'detached' })
  assert.deepEqual(await listeners(), {})

  await page.setViewportSize(wide)
  await prepareOrganizer(page)
  await until(() => trigger.evaluate((element) => !element.closest('[inert]')), 'reachable trigger before externally focused close')
  await titlebar.scrollIntoViewIfNeeded()
  const box = await titlebar.boundingBox()
  const x = box.x + box.width / 2
  const y = box.y + box.height / 2
  await page.mouse.move(x, y)
  await page.mouse.down()
  assert.deepEqual(await listeners(), { ...openKeys, 'onMove:pointermove': 1, 'onEnd:pointerup': 1, 'onEnd:pointercancel': 1 })
  await page.evaluate(() => {
    // Hold a frame for the pending move until Escape disposes the gesture.
    const frames = new Set()
    const request = window.requestAnimationFrame.bind(window)
    const cancel = window.cancelAnimationFrame.bind(window)
    window.requestAnimationFrame = (fn) => {
      const id = request(() => {})
      frames.add(id)
      return id
    }
    window.cancelAnimationFrame = (id) => { frames.delete(id); cancel(id) }
    window.pendingOrganizerFrames = () => frames.size
    window.restoreOrganizerFrames = () => { window.requestAnimationFrame = request; window.cancelAnimationFrame = cancel }
  })
  await page.mouse.move(x - 10, y + 5)
  assert.equal(await page.evaluate(() => window.pendingOrganizerFrames()), 1)
  await outside.focus()
  await page.keyboard.press('Escape')
  await backdrop.waitFor({ state: 'detached' })
  assert.equal(await hasFocus(outside), true)
  assert.deepEqual(await listeners(), {})
  assert.equal(await page.evaluate(() => window.pendingOrganizerFrames()), 0)
  await page.evaluate(() => window.restoreOrganizerFrames())
  await page.mouse.up()

  await prepareOrganizer(page)
  await page.evaluate(async () => {
    const { store } = await import('/browser.js')
    store.dispatch('dialog', { dialog: { kind: 'new-group', titleKey: 'dialog.newGroup', parentId: null } })
  })
  await backdrop.waitFor({ state: 'detached' })
  const ordinary = testId(page, 'dialog')
  await ordinary.waitFor()
  assert.equal(await ordinary.evaluate((element) => Boolean(element.closest('.dsg-root'))), true)
  await until(async () => !('onWindowEscape:keydown' in await listeners()), 'ordinary dialog owns the remaining keyboard listener')
  assert.deepEqual(await listeners(), { 'onKeyDown:keydown': 1 })
  await page.keyboard.press('Escape')
  await ordinary.waitFor({ state: 'detached' })
  assert.deepEqual(await listeners(), {})

  const { starts, calls, posts } = await h.fixture()
  assert.equal(starts, 0)
  assert.deepEqual(calls, [])
  assert.deepEqual(posts.filter((path) => path.includes('/organize/')), [])
  report('inert drawer organizer portal', { typography, rect, restored: originalRect, organizerPosts: 0 })
})

test('shared organizer frame stays positioned through preview and done and restores focus', { timeout: 35000 }, async (t) => {
  const h = await host(t, 'selection')
  const { page } = await openPage(t, h)
  const before = await h.load()
  const dialog = ui(page)
  const titlebar = testId(page, 'dialog-titlebar')
  const corner = testId(page, 'dialog-resizer')
  const trigger = testId(page, 'profile-trigger')
  await openOrganizer(page)
  await waitState(page, 'idle')
  assert.deepEqual(await dialog.boundingBox(), { x: 90, y: 60, width: 920, height: 680 })
  const title = await titlebar.boundingBox()
  await page.mouse.move(title.x + title.width / 2, title.y + title.height / 2)
  await page.mouse.down()
  await page.mouse.move(title.x + title.width / 2 + 15, 799, { steps: 5 })
  await page.mouse.up()
  assert.equal((await dialog.boundingBox()).y, 112, 'footer remains in the viewport after dragging down')
  await corner.press('Shift+ArrowUp')
  const adjusted = await dialog.boundingBox()
  assert.equal(adjusted.height, 679)
  await titlebar.press('Home')
  const saved = await dialog.boundingBox()
  assert.equal(saved.y, 60.5)
  await page.keyboard.press('Escape')
  await dialog.waitFor({ state: 'detached' })
  await until(() => trigger.evaluate((element) => element === document.activeElement), 'profile trigger restored')

  await openOrganizer(page)
  assert.deepEqual(await dialog.boundingBox(), saved)
  const ack = ui(page, 'first-ack')
  await ack.click()
  await ui(page, 'model-picker').selectOption(JSON.stringify(['synthetic', 'wide']))
  await ui(page, 'candidates-all').click()
  await ui(page, 'start').click()
  await waitState(page, 'confirming')
  assert.deepEqual(await dialog.boundingBox(), saved)
  const { raw } = await confirmStart(page)
  const { runId } = JSON.parse(raw)
  await waitState(page, 'ready')
  assert.deepEqual(await dialog.boundingBox(), saved)
  await ui(page, 'group-edit').first().click()
  const renamed = ui(page, 'rename').first()
  const original = await renamed.inputValue()
  await renamed.fill('Manual group name')
  assert.equal(await renamed.evaluate((input) => input === document.activeElement), true)
  await page.keyboard.press('Escape')
  await ui(page, 'cancel-confirm').waitFor()
  await page.keyboard.press('Escape')
  await ui(page, 'cancel-confirm').waitFor({ state: 'hidden' })
  assert.equal(await renamed.inputValue(), 'Manual group name')
  await clickLater(page)
  await dialog.waitFor({ state: 'detached' })
  noCancel(await h.fixture())
  assert.equal((await h.status(runId)).body.run.state, 'ready')
  const savedDraft = (await h.result(runId)).body
  assert.notEqual(savedDraft.edits.groups[0].name, original)
  assert.deepEqual(await h.load(), before)

  await openOrganizer(page)
  await waitState(page, 'ready')
  assert.deepEqual(await dialog.boundingBox(), saved)
  assert.equal(await ui(page, 'preview-editor').evaluate((fieldset) => fieldset.disabled), true)
  assert.equal(await ui(page, 'rename').first().evaluate((input) => input.matches(':disabled')), true)
  assert.equal(await ui(page, 'rename').first().inputValue(), 'Manual group name')
  await corner.press('Tab')
  assert.equal(await titlebar.evaluate((element) => element === document.activeElement), true)
  await titlebar.press('Shift+Tab')
  assert.equal(await corner.evaluate((element) => element === document.activeElement), true)
  await ui(page, 'edit').click()
  await page.setViewportSize({ width: 350, height: 245 })
  await until(async () => {
    const rect = await dialog.boundingBox()
    return rect && rect.y >= 8 && rect.y + rect.height <= 237 && rect.x + rect.width <= 342 && rect
  }, 'organizer settles inside the smaller viewport')
  const scroll = await dialog.locator('.dsg-organize-content').evaluate((element) => {
    element.scrollTop = 50
    return element.scrollTop
  })
  assert.ok(scroll > 0)
  await assertActionReachable(ui(page, 'apply'))
  await page.setViewportSize({ width: 1100, height: 800 })
  await until(async () => sameRect(await dialog.boundingBox(), saved), 'the original user rectangle is restored')
  let resume
  const paused = new Promise((resolve) => { resume = resolve })
  await page.route('**/dsh-session-grove/organize/apply', async (route) => {
    await paused
    await route.continue()
  }, { times: 1 })
  try {
    await ui(page, 'apply').click()
    await waitState(page, 'applying')
    assert.equal(await ui(page, 'request-close').count(), 0)
    assert.equal(await titlebar.evaluate((element) => element === document.activeElement), true)
    await page.keyboard.press('Escape')
    assert.equal(await dialog.isVisible(), true)
    assert.deepEqual(await h.load(), before)
  } finally {
    resume()
  }
  await waitState(page, 'done')
  assert.deepEqual(await dialog.boundingBox(), saved)
  assert.equal(await ui(page, 'request-close').count(), 0)
  await page.keyboard.press('Escape')
  assert.equal(await dialog.isVisible(), true)
  await ui(page, 'close').click()
  await dialog.waitFor({ state: 'detached' })
  const applied = await h.load()
  assert.deepEqual((await h.fixture()).commits, [])
  assert.deepEqual((await h.fixture()).applies, [{ status: 200, cut: false }])
  assert.equal(applied.revision, before.revision + 1)
  assert.ok(applied.doc.groups.some(({ name }) => name === 'Manual group name'))
  await trigger.click()
  const menuUndo = ui(page, 'undo-entry')
  assert.equal(await menuUndo.isEnabled(), true)
})

test('organizer result and footer remain reachable at 180px in German', { timeout: 35000 }, async (t) => {
  const h = await host(t)
  const { page } = await openPage(t, h, { locale: 'de', timezoneId: 'UTC' })
  await confirmDialog(page)
  await confirmStart(page)
  await waitState(page, 'ready')
  await ui(page, 'apply').click()
  await waitState(page, 'done')

  const dialog = ui(page)
  await page.setViewportSize({ width: 350, height: 245 })
  await until(async () => (await dialog.boundingBox()).height === 208, '350×245 organizer geometry')
  const corner = testId(page, 'dialog-resizer')
  for (let step = 0; step < 3; step++) await corner.press('ArrowUp')
  assert.equal((await dialog.boundingBox()).height, 180)

  const undo = ui(page, 'undo')
  const finish = ui(page, 'close')
  assert.equal(await undo.textContent(), 'Diese Organisation rückgängig machen')
  assert.equal(await finish.textContent(), 'Fertig')
  const summary = ui(page, 'done')
  assert.equal(await summary.textContent(), '47 Sitzungen wurden verschoben')
  const body = dialog.locator('.dsg-organize-content')
  const height = await body.evaluate((element) => element.clientHeight)
  const lineHeight = await summary.evaluate((element) => Number.parseFloat(getComputedStyle(element).lineHeight))
  assert.ok(height >= lineHeight, `result must show a full line (got ${height}px)`)
  await summary.scrollIntoViewIfNeeded()
  assert.ok(await body.evaluate((element) => element.scrollTop) > 0)
  assert.ok(await summary.evaluate((element) => {
    const { left, right, top, bottom } = element.getBoundingClientRect()
    return element.contains(document.elementFromPoint((left + right) / 2, (top + bottom) / 2))
  }), 'summary is visible in both scroll containers')

  const footer = await dialog.evaluate((frame) => {
    const layout = frame.querySelector('.dsg-organize-layout')
    layout.scrollTop = layout.scrollHeight
    const bounds = (part) => frame.querySelector(`[data-testid="session-groups-organize-${part}"]`).getBoundingClientRect().toJSON()
    return {
      scrollTop: layout.scrollTop, frame: frame.getBoundingClientRect().toJSON(),
      body: frame.querySelector('.dsg-organize-content').getBoundingClientRect().toJSON(),
      updated: bounds('updated'), usage: bounds('usage'), undo: bounds('undo'), finish: bounds('close'),
    }
  })
  assert.match(await ui(page, 'updated').textContent(), /^Zuletzt aktualisiert: /)
  assert.match(await ui(page, 'usage').textContent(), /^Gemeldeter Verbrauch: /)
  assert.ok(footer.scrollTop > 0)
  assert.ok(footer.frame.top <= footer.updated.top && footer.finish.bottom <= footer.frame.bottom)
  assert.ok(footer.body.bottom <= footer.updated.top && footer.updated.bottom <= footer.usage.top)
  assert.ok(footer.usage.bottom <= footer.undo.top && footer.undo.bottom <= footer.finish.top)
  await screenshot(page, 'de-180px-result')

  await undo.click({ timeout: 5000 })
  const undone = dialog.getByText('Die letzte Organisation wurde rückgängig gemacht.', { exact: true })
  await undone.scrollIntoViewIfNeeded()
  assert.ok(await undone.isVisible())
  await finish.click({ timeout: 5000 })
  await dialog.waitFor({ state: 'detached' })
})

const stopPath = '/dsh-session-grove/organize/cancel'
const runStatusPath = '/dsh-session-grove/organize/run/status'
const stopPost = (request) => new URL(request.url()).pathname === stopPath && request.method() === 'POST'
const namedStatus = (url, runId) => url.pathname === runStatusPath && url.searchParams.get('runId') === runId &&
  url.searchParams.get('profileId') === profileId && url.searchParams.get('protocol') === protocol

test('organizer steps match confirmed progress and an unknown Apply', { timeout: 35000 }, async (t) => {
  const h = await host(t)
  const { page } = await openPage(t, h)
  const before = await h.load()
  const estimate = waitPost(page, '/organize/estimate')
  await confirmDialog(page)
  const { runId } = (await estimate).postDataJSON()
  await h.fixture({ holdScan: '1' })
  const releaseStatus = Promise.withResolvers()
  let heldStatus
  await page.route((url) => url.origin === h.url && namedStatus(url, runId), async (route) => {
    await until(async () => (await h.fixture()).waiting.includes('scan'), 'worker held at scan')
    heldStatus = await route.fetch()
    await releaseStatus.promise
    await route.fulfill({ response: heldStatus })
  }, { times: 1 })
  const card = ui(page, 'progress')
  try {
    assert.equal(JSON.parse((await confirmStart(page)).raw).runId, runId)
    await until(() => heldStatus, 'first named Status held')
    assert.equal(heldStatus.status(), 200)
    const { run } = await heldStatus.json()
    assert.deepEqual([run.runId, run.stage], [runId, 'scan'])
    await t.test('looking for the run leaves all steps pending', async () => {
      await card.getByText('Looking for an organize run…', { exact: true }).waitFor()
      const steps = ui(page, 'stages').getByRole('listitem')
      assert.deepEqual(await steps.evaluateAll((items) => items.map(({ dataset }) => [dataset.stage, dataset.state])), [
        ['scan', 'pending'], ['model', 'pending'], ['preview', 'pending'], ['apply', 'pending'],
      ])
    })
  } finally {
    releaseStatus.resolve()
  }
  await waitStage(page, 'scan')
  await card.getByText('Scanning sessions…', { exact: true }).waitFor()
  assert.equal(await ui(page, 'stage-scan').getAttribute('data-state'), 'active')
  await h.fixture({ release: 'scan' })
  await waitState(page, 'ready')

  // The real Apply intent is durable while its scan is held, before any grouping CAS.
  await h.fixture({ holdScan: '1' })
  await ui(page, 'apply').click()
  await until(async () => (await h.fixture()).waiting.includes('scan'), 'Apply held before grouping CAS')
  const applying = await waitRun(h, runId, 'applying')
  assert.deepEqual((await h.fixture()).groupCas, { commitOrganize: 0, commit: 0 })
  await h.stop(true)
  await page.close()

  const restarted = await host(t, 'normal', h.cwd)
  const unknown = await waitRun(restarted, runId, 'apply-unknown')
  assert.equal(unknown.attemptId, applying.attemptId)
  const { page: fresh } = await openPage(t, restarted)
  await openOrganizer(fresh)
  await waitState(fresh, 'ready')
  const dialog = ui(fresh)
  const notice = ui(fresh, 'error').getByText(
    'Could not determine whether Apply saved the groups. Check the current groups before discarding this preview.', { exact: true })
  await notice.waitFor()
  assert.equal(await ui(fresh, 'preview-editor').evaluate((editor) => editor.disabled), true)
  await ui(fresh, 'tab-output').click()
  await ui(fresh, 'panel-output').waitFor()
  assert.equal(await ui(fresh, 'tab-output').getAttribute('aria-expanded'), 'true')
  assert.equal(await notice.isVisible(), true)
  for (const name of ['Check current groups', 'Close and keep run', 'Discard preview']) {
    const action = dialog.getByRole('button', { name, exact: true })
    assert.equal(await action.isVisible() && await action.isEnabled(), true, name)
  }
  for (const id of ['apply', 'apply-retry', 'edit']) assert.equal(await ui(fresh, id).count(), 0, id)
  assert.deepEqual(await restarted.load(), before)
  await t.test('unknown Apply highlights Apply and marks Preview done in Model output', async () => {
    assert.deepEqual(await Promise.all(['apply', 'preview'].map((step) => ui(fresh, 'stage-' + step).getAttribute('data-state'))),
      ['active', 'done'])
  })
})

test('closing unknown Apply preserves the mounted rename on Cancel and the saved preview on close', { timeout: 35000 }, async (t) => {
  const h = await host(t)
  const { page } = await openPage(t, h)
  await confirmDialog(page)
  const { runId } = JSON.parse((await confirmStart(page)).raw)
  await waitState(page, 'ready')
  const preview = await inspectReady(h, runId)
  await ui(page, 'group-edit').first().click()
  const input = ui(page, 'rename').first()
  const savedName = 'Saved before losing Apply'
  await input.fill(savedName)
  await input.press('Enter')
  const saved = await until(async () => {
    const result = (await h.result(runId)).body
    return result.edits.groups?.some(({ name }) => name === savedName) && result
  }, 'preview edit is durable')
  assert.equal(saved.draftRevision, preview.draftRevision + 1)

  const rawName = 'Still typing in the original preview'
  const originalInput = await input.elementHandle()
  const browserPosts = []
  page.on('request', (request) => {
    if (request.method() === 'POST') browserPosts.push(new URL(request.url()).pathname)
  })
  const newTarget = Promise.withResolvers()
  await page.route((url) => url.origin === h.url && url.pathname.startsWith('/dsh-session-grove/'), async (route) => {
    const target = await newTarget.promise
    if (!target) return route.abort()
    const { pathname, search } = new URL(route.request().url())
    await route.fulfill({ response: await route.fetch({ url: target.url + pathname + search }) })
  })

  let restarted
  try {
    await input.fill(rawName)
    assert.equal(await originalInput.evaluate((node) => node.defaultValue), savedName)
    await h.fixture({ holdScan: '1' })
    const request = applyRequest(saved, 'fixture-unknown-close')
    const interrupted = assert.rejects(h.api('/organize/apply', request))
    await until(async () => (await h.fixture()).waiting.includes('scan'), 'other actor Apply held before CAS')
    assert.equal((await waitRun(h, runId, 'applying')).attemptId, request.attemptId)
    await h.stop(true)
    await interrupted
    restarted = await host(t, 'normal', h.cwd)
    assert.equal((await waitRun(restarted, runId, 'apply-unknown')).attemptId, request.attemptId)
  } finally {
    newTarget.resolve(restarted)
  }

  const recovered = (await restarted.result(runId)).body
  const recoveryBeforeClose = await restarted.recovery()
  const beforeClose = await restarted.load()
  const metricsBeforeClose = await restarted.fixture()
  assert.deepEqual(recovered.edits, saved.edits)
  assert.equal(recovered.planId, saved.planId)

  const close = ui(page, 'cancel').and(page.getByRole('button', { name: 'Close and keep run', exact: true }))
  await close.waitFor()
  assert.equal(await input.isDisabled(), true)
  assert.equal(await input.inputValue(), rawName)
  await close.click()
  const warning = ui(page).getByText('Closing will discard unsaved changes in this window. The saved preview will remain available.', { exact: true })
  await warning.waitFor()
  assert.equal(await input.isVisible(), false)
  assert.equal(await originalInput.evaluate((node) => node.isConnected && node.closest('[hidden]') !== null), true)
  assert.equal(await originalInput.evaluate((node) => node.value), rawName)
  await ui(page, 'cancel-dismiss').click()
  await input.waitFor()
  assert.equal(await originalInput.evaluate((node) => node.isConnected && node.closest('[hidden]') === null), true)
  assert.equal(await input.inputValue(), rawName)

  await close.click()
  await warning.waitFor()
  await ui(page, 'cancel-confirm').click()
  await ui(page).waitFor({ state: 'detached' })
  await openOrganizer(page)
  await waitState(page, 'ready')
  assert.equal(await input.inputValue(), savedName)
  assert.equal(await input.isDisabled(), true)
  assert.equal(await ui(page, 'apply').count(), 0)
  await close.click()
  await ui(page).waitFor({ state: 'detached' })
  assert.deepEqual(browserPosts, [])
  assert.deepEqual((await restarted.result(runId)).body, recovered)
  assert.equal(await restarted.recovery(), recoveryBeforeClose)
  assert.deepEqual(await restarted.load(), beforeClose)
  const { posts, calls, groupCas } = await restarted.fixture()
  assert.deepEqual(posts, metricsBeforeClose.posts)
  assert.deepEqual(calls, metricsBeforeClose.calls)
  assert.deepEqual(groupCas, { commitOrganize: 0, commit: 0 })
  report('unknown Apply local close', { runId, planId: recovered.planId, draftRevision: recovered.draftRevision,
    applyRevision: recovered.applyRevision, browserPosts, groupCas, preservedRecovery: true })
})

test('the old window can close a protected Ready preview after the restarted host supplies its Result', { timeout: 35000 }, async (t) => {
  const h = await host(t)
  const { page } = await openPage(t, h)
  const before = await h.load()
  await confirmDialog(page)
  const { runId } = JSON.parse((await confirmStart(page)).raw)
  await waitState(page, 'ready')
  await ui(page, 'group-edit').first().click()
  const input = ui(page, 'rename').first()
  const savedName = 'Saved before the unsent Apply'
  await input.fill(savedName)
  await input.press('Enter')
  const saved = await until(async () => {
    const result = (await h.result(runId)).body
    return result.edits.groups?.some(({ name }) => name === savedName) && result
  }, 'the edited preview is saved')
  const disk = await h.recovery()
  const initial = await h.fixture()

  const browserPosts = []
  page.on('request', (request) => {
    if (request.method() === 'POST') browserPosts.push(new URL(request.url()).pathname)
  })
  const applyPath = '/dsh-session-grove/organize/apply'
  const resultPath = '/dsh-session-grove/organize/run/result'
  const newTarget = Promise.withResolvers()
  const heldResult = Promise.withResolvers()
  const releaseResult = Promise.withResolvers()
  await page.route((url) => url.origin === h.url && url.pathname.startsWith('/dsh-session-grove/'), async (route) => {
    const target = await newTarget.promise
    if (!target) return route.abort()
    const { pathname, search } = new URL(route.request().url())
    const response = await route.fetch({ url: target.url + pathname + search })
    if (pathname === resultPath) {
      heldResult.resolve(response)
      await releaseResult.promise
    }
    await route.fulfill({ response })
  })
  await page.route((url) => url.origin === h.url && url.pathname === applyPath, (route) => route.abort(), { times: 1 })

  const close = ui(page, 'cancel').and(page.getByRole('button', { name: 'Close and keep run', exact: true }))
  const discard = page.getByRole('button', { name: 'Discard preview', exact: true })
  let restarted
  let recovered
  try {
    const sent = waitPost(page, '/organize/apply')
    await ui(page, 'apply').click()
    const intent = (await sent).postDataJSON()
    assert.deepEqual(intent, applyRequest(saved, intent.attemptId))
    await ui(page, 'check-document').waitFor({ timeout: 5000 })
    assert.deepEqual((await h.fixture()).posts, initial.posts, 'the Apply POST never reached the original host')
    assert.equal(await h.recovery(), disk)
    assert.deepEqual((await h.fixture()).groupCas, { commitOrganize: 0, commit: 0 })

    await h.stop(true)
    restarted = await host(t, 'normal', h.cwd)
    assert.notEqual(restarted.pid, h.pid)
    assert.notEqual(restarted.port, h.port)
    newTarget.resolve(restarted)
    const result = await Promise.race([heldResult.promise, delay(10000, null, { ref: false })])
    assert.ok(result, 'the original foreground window requests the recovered Result')
    assert.equal(result.status(), 200)
    recovered = await result.json()
    assert.notEqual(recovered.run.hostEpoch, intent.hostEpoch)
    assert.equal(recovered.run.state, 'ready')
    assert.deepEqual(applyRequest(recovered, intent.attemptId), { ...intent, hostEpoch: recovered.run.hostEpoch })
    assert.deepEqual(recovered.edits, saved.edits)
    assert.equal(await close.count(), 0, 'Status alone cannot authorize detach using the old Result')
    assert.equal(await discard.count(), 0, 'discard also waits for the current Result')
  } finally {
    newTarget.resolve(restarted)
    releaseResult.resolve()
  }

  await discard.waitFor()
  assert.equal(await close.isVisible(), true, 'the matching Result authorizes local detach')
  assert.equal(await input.isDisabled(), true)
  assert.equal(await ui(page, 'apply').count(), 0)
  assert.equal(await ui(page, 'apply-retry').count(), 0)
  const recoveryBeforeClose = await restarted.recovery()
  const metricsBeforeClose = await restarted.fixture()
  assert.deepEqual(metricsBeforeClose.posts, [])
  await close.click()
  await ui(page).waitFor({ state: 'detached' })

  await openOrganizer(page)
  await close.waitFor()
  assert.equal(await input.inputValue(), savedName)
  assert.equal(await input.isDisabled(), true)
  for (const id of ['apply', 'apply-retry', 'edit']) assert.equal(await ui(page, id).count(), 0, id)
  await close.click()
  await ui(page).waitFor({ state: 'detached' })
  assert.deepEqual(browserPosts, [applyPath], 'both closes and reopen issue zero additional POSTs')
  assert.deepEqual((await restarted.result(runId)).body, recovered)
  assert.equal(await restarted.recovery(), recoveryBeforeClose)
  assert.deepEqual(await restarted.load(), before)
  const { posts, calls, groupCas } = await restarted.fixture()
  assert.deepEqual(posts, metricsBeforeClose.posts)
  assert.deepEqual(calls, metricsBeforeClose.calls)
  assert.deepEqual(groupCas, { commitOrganize: 0, commit: 0 })
  report('protected Ready local close after restart', { runId, oldPid: h.pid, newPid: restarted.pid,
    oldEpoch: saved.run.hostEpoch, newEpoch: recovered.run.hostEpoch, browserPosts, groupCas, preservedRecovery: true })
})

async function assertNoDiscardSideEffects(h, before, initial) {
  const loaded = await h.load()
  assert.deepEqual(loaded, before, 'discard leaves the grouping document and its revision intact')
  const { calls, applies, commits, posts, groupCas } = await h.fixture()
  const groupCasDelta = {
    commitOrganize: groupCas.commitOrganize - initial.groupCas.commitOrganize,
    commit: groupCas.commit - initial.groupCas.commit,
  }
  assert.deepEqual(groupCasDelta, { commitOrganize: 0, commit: 0 }, 'discard does not enter either grouping CAS')
  assert.deepEqual(calls, initial.calls, 'discard does not invoke the model')
  assert.deepEqual(applies, initial.applies, 'discard does not reach Apply')
  assert.deepEqual(commits, initial.commits, 'discard does not reach commit')
  assert.deepEqual(posts.filter((path) => path.endsWith('/apply') || path.endsWith('/commit')),
    initial.posts.filter((path) => path.endsWith('/apply') || path.endsWith('/commit')))
  return { groupCasDelta, modelCallDelta: calls.length - initial.calls.length, revisionDelta: loaded.revision - before.revision }
}

test('unsent discard can be retried once only after a new named status proves the exact preview', { timeout: 35000 }, async (t) => {
  const h = await host(t)
  const { page } = await openPage(t, h)
  const before = await h.load()
  await confirmDialog(page)
  const { runId } = JSON.parse((await confirmStart(page)).raw)
  await waitState(page, 'ready')
  const preview = await inspectReady(h, runId)
  const initial = await h.fixture()
  const original = releaseRequest(preview)
  const browserPosts = []
  const heldNamed = new Set()
  const namedReads = []
  let firstFailed = false
  page.on('request', (request) => { if (stopPost(request)) browserPosts.push(request.postDataJSON()) })
  page.on('requestfailed', (request) => { if (stopPost(request)) firstFailed = true })
  page.on('response', (reply) => { if (heldNamed.has(reply.request())) namedReads.push(reply) })

  const dropFirst = Promise.withResolvers()
  const allowStatus = Promise.withResolvers()
  await page.route(`**${runStatusPath}?*`, async (route) => {
    const request = route.request()
    if (firstFailed && namedStatus(new URL(request.url()), runId)) {
      heldNamed.add(request)
      await allowStatus.promise
    }
    await route.continue()
  })
  await page.route(`**${stopPath}`, async (route) => {
    await dropFirst.promise
    await route.abort('connectionreset')
  }, { times: 1 })

  const retry = ui(page, 'retry-release')
  const confirm = ui(page, 'cancel-confirm')
  let oldConfirm
  try {
    await page.keyboard.press('Escape')
    oldConfirm = await confirm.elementHandle({ timeout: 5000 })
    const first = page.waitForRequest(stopPost, { timeout: 5000 })
    await oldConfirm.evaluate((button) => { button.click(); button.click() })
    assert.deepEqual((await first).postDataJSON(), original)
    await ui(page).locator('[data-stopping="true"]').waitFor({ timeout: 5000 })
    assert.equal(await retry.isVisible() && await retry.isEnabled(), false, 'the first release is still in flight')

    const failed = page.waitForEvent('requestfailed', { predicate: stopPost, timeout: 5000 })
    dropFirst.resolve()
    await failed
    await ui(page, 'error').waitFor({ timeout: 5000 })
    await until(() => heldNamed.size > 0, 'a new named status is requested after the failed release', 5000)
    assert.equal(await retry.isVisible() && await retry.isEnabled(), false, 'cached ready cannot authorize a retry')
    assert.equal(await ui(page, 'apply').count(), 0)
    assert.equal(await ui(page, 'close').isEnabled(), true)
    assert.deepEqual(browserPosts, [original], 'repeated confirmation and polling have sent no retry')
    assert.deepEqual((await h.fixture()).posts, initial.posts, 'the first release never reached the host')
    assert.deepEqual((await h.result(runId)).body, preview)
    assert.deepEqual(namedReads, [], 'no held named response has yet reached the browser')
  } finally {
    dropFirst.resolve()
    allowStatus.resolve()
  }

  const proof = await until(() => namedReads.find((reply) => reply.ok()), 'held named status reaches the browser', 6000)
  const { run } = await proof.json()
  assert.deepEqual(runIdentity(run), runIdentity(preview.run))
  assert.deepEqual([run.planId, run.state, run.draftRevision, run.applyRevision],
    [original.planId, original.expectedState, original.draftRevision, original.applyRevision])
  report('discard retry status', { runId, planId: run.planId, seq: run.seq,
    draftRevision: run.draftRevision, applyRevision: run.applyRevision, browserPosts: browserPosts.length, hostPosts: 0 })
  const retryButton = retry.and(page.getByRole('button', { name: 'Retry discard', exact: true }))
  await retryButton.waitFor({ timeout: 8000 })
  assert.equal(await retryButton.isEnabled(), true)
  assert.equal(await confirm.count(), 0)
  await oldConfirm.evaluate((button) => button.click())
  assert.deepEqual(browserPosts, [original], 'the retired confirmation cannot submit a release')

  const released = page.waitForResponse((reply) => stopPost(reply.request()), { timeout: 5000 })
  await retryButton.click()
  const reply = await released
  assert.equal(reply.status(), 200)
  assert.equal((await reply.json()).run.state, 'closed')
  await ui(page).waitFor({ state: 'detached', timeout: 5000 })
  assert.deepEqual(browserPosts, [original, original], 'the retry preserves all fields of the original JSON')
  const metrics = await h.fixture()
  assert.deepEqual(metrics.posts.slice(initial.posts.length), [stopPath], 'only the manual retry reached the host')
  const effects = await assertNoDiscardSideEffects(h, before, initial)
  report('manual discard retry', { runId, planId: preview.planId, browserPosts: browserPosts.length, hostPosts: 1, ...effects })
})

test('opaque release reply keeps Apply blocked until the original discard is confirmed by polling', { timeout: 35000 }, async (t) => {
  const h = await host(t, 'release-after-rename')
  const { page } = await openPage(t, h)
  const before = await h.load()
  await confirmDialog(page)
  const { runId } = JSON.parse((await confirmStart(page)).raw)
  await waitState(page, 'ready')
  const preview = (await h.result(runId)).body
  const initial = await h.fixture()
  let closedBytes

  const poll = Promise.withResolvers()
  let held = false
  let sentIncomplete = false
  await page.route('**/dsh-session-grove/organize/run/status?*', async (route) => {
    if (held) {
      await poll.promise
      if (!sentIncomplete) {
        sentIncomplete = true
        const actual = await route.fetch()
        const { run } = await actual.json()
        assert.equal(run.state, 'closed')
        assert.equal(run.planId, preview.planId)
        const { profileId, runId, hostEpoch, seq, state, error } = run
        await route.fulfill({ status: 200, json: { ok: true, protocol, run: { profileId, runId, hostEpoch, seq, state, error } } })
        return
      }
    }
    await route.continue()
  })
  await page.route('**/dsh-session-grove/organize/cancel', async (route) => {
    assert.deepEqual(route.request().postDataJSON(), releaseRequest(preview))
    held = true
    const actual = await route.fetch()
    assert.equal(actual.status(), 200)
    assert.equal((await actual.json()).run.state, 'closed')
    closedBytes = await h.recovery()
    const { active, lastReceipt } = JSON.parse(closedBytes)
    assert.deepEqual(runIdentity(active), runIdentity(preview.run))
    assert.equal(active.state, 'closed')
    assert.equal(lastReceipt, null)
    await route.fulfill({ status: 404, contentType: 'text/html', body: '<h1>Not found</h1>' })
  }, { times: 1 })

  try {
    await page.keyboard.press('Escape')
    await ui(page, 'cancel-confirm').waitFor()
    const rejected = page.waitForResponse((response) => response.url().endsWith('/organize/cancel') && response.status() === 404)
    await ui(page, 'cancel-confirm').click()
    await rejected
    await ui(page, 'error').waitFor()
    assert.equal(await ui(page, 'apply').count(), 0)
    assert.equal(await ui(page, 'close').isEnabled(), true)
    assert.equal(await ui(page).isVisible(), true)
  } finally {
    poll.resolve()
  }
  await ui(page, 'reconnecting').waitFor()
  assert.equal(await ui(page).isVisible(), true)
  assert.equal(await ui(page, 'apply').count(), 0)
  assert.equal(await ui(page, 'close').isEnabled(), true)
  await ui(page).waitFor({ state: 'detached' })
  assert.equal(await h.recovery(), closedBytes, 'polling leaves the installed recovery record intact')
  const metrics = await h.fixture()
  assert.equal(metrics.posts.filter((path) => path.endsWith('/cancel')).length, 1)
  assert.equal(metrics.posts.filter((path) => path.endsWith('/apply')).length, 0)
  assert.deepEqual(metrics.commits, [])
  assert.equal(metrics.releaseRenameFailures, 1)
  const effects = await assertNoDiscardSideEffects(h, before, initial)
  report('polled discard after rename', { runId, injectedRenameFailures: metrics.releaseRenameFailures, hostPosts: 1, ...effects })
})

test('opaque unsent release followed by a host restart preserves the durable preview', { timeout: 35000 }, async (t) => {
  const h = await host(t)
  const { page } = await openPage(t, h)
  const before = await h.load()
  await confirmDialog(page)
  const { runId } = JSON.parse((await confirmStart(page)).raw)
  await waitState(page, 'ready')
  const ready = await waitRun(h, runId, 'ready')
  const preview = (await h.result(runId)).body
  const initial = await h.fixture()

  const nextStatus = Promise.withResolvers()
  await page.route('**/dsh-session-grove/organize/run/status?*', async (route) => {
    await nextStatus.promise
    await route.continue()
  })
  await page.route('**/dsh-session-grove/organize/cancel', async (route) => {
    assert.deepEqual(route.request().postDataJSON(), releaseRequest(preview))
    await route.fulfill({ status: 404, contentType: 'text/html', body: '<h1>Not found</h1>' })
  }, { times: 1 })

  try {
    await page.keyboard.press('Escape')
    await ui(page, 'cancel-confirm').click()
    await ui(page, 'error').waitFor()
    await ui(page).locator('[data-stopping="true"]').waitFor()
    const beforeExit = await assertNoDiscardSideEffects(h, before, initial)
    await h.stop(true)
    const restarted = await host(t, 'normal', h.cwd)
    const status = await restarted.status(runId)
    assert.equal(status.body.run.state, 'ready')
    assert.equal(status.body.run.runId, runId)
    assert.notEqual(status.body.run.hostEpoch, ready.hostEpoch)
    const oldRelease = await restarted.api('/organize/cancel', releaseRequest(preview))
    assert.equal(oldRelease.status, 409)
    assert.equal((await restarted.status(runId)).body.run.state, 'ready')
    const { page: fresh } = await openPage(t, restarted)
    await openOrganizer(fresh)
    await waitState(fresh, 'ready')
    const recovered = (await restarted.result(runId)).body
    assert.equal(recovered.planId, preview.planId)
    assert.deepEqual(recovered.items, preview.items)
    assert.deepEqual(recovered.edits, preview.edits)
    assert.deepEqual(await restarted.load(), before)
    assert.deepEqual((await restarted.fixture()).calls, [])
    const afterRestart = await assertNoDiscardSideEffects(restarted, before, {
      groupCas: { commitOrganize: 0, commit: 0 }, calls: [], applies: [], commits: [], posts: [],
    })
    report('unsent discard across restart', {
      runId, oldHostPid: h.pid, restartedHostPid: restarted.pid, beforeExit, afterRestart,
    })

    // Calibrate both entry counters with real writes after the discard checks.
    await ui(fresh, 'edit').click({ timeout: 5000 })
    await ui(fresh, 'apply').click({ timeout: 5000 })
    await waitState(fresh, 'done')
    const applied = await restarted.load()
    assert.equal(applied.revision, before.revision + 1)
    const afterApplyCas = (await restarted.fixture()).groupCas
    assert.deepEqual(afterApplyCas, { commitOrganize: 1, commit: 0 })
    await ui(fresh, 'undo').click({ timeout: 5000 })
    await ui(fresh).getByText('The last organize was undone.', { exact: true }).waitFor({ timeout: 5000 })
    const undone = await restarted.load()
    assert.equal(undone.revision, applied.revision + 1)
    assert.deepEqual(undone.doc, { ...before.doc, revision: undone.revision })
    const afterUndoCas = (await restarted.fixture()).groupCas
    assert.deepEqual(afterUndoCas, { commitOrganize: 1, commit: 1 })
    report('group CAS counter calibration', { runId, afterApplyCas, afterUndoCas, revisions: [before.revision, applied.revision, undone.revision] })
  } finally {
    nextStatus.resolve()
  }
})

for (const discoveryOutcome of ['failed', 'held']) {
  test(`discard remains closable after a cancelled replacement with default discovery ${discoveryOutcome}`, { timeout: 45000 }, async (t) => {
    const h = await host(t)
    const { page } = await openPage(t, h)
    const before = await h.load()
    await confirmDialog(page)
    const { runId } = JSON.parse((await confirmStart(page)).raw)
    await waitState(page, 'ready')
    const preview = await inspectReady(h, runId)
    const ready = await waitRun(h, runId, 'ready')
    assert.equal(ready.planId, preview.planId)
    const initial = await h.fixture()
    const original = releaseRequest(preview)
    const browserPosts = []
    page.on('request', (request) => { if (stopPost(request)) browserPosts.push(request.postDataJSON()) })
    const allowNamed = Promise.withResolvers()
    const allowDefault = Promise.withResolvers()
    const defaultReads = []
    await page.route(`**${runStatusPath}?*`, async (route) => {
      const url = new URL(route.request().url())
      if (namedStatus(url, runId)) {
        await allowNamed.promise
        await route.continue()
      } else if (!url.searchParams.has('runId') && url.searchParams.get('profileId') === profileId) {
        defaultReads.push(route.request())
        if (discoveryOutcome === 'held') await allowDefault.promise
        await route.abort('connectionreset')
      } else await route.continue()
    })
    await page.route(`**${stopPath}`, (route) => route.abort('connectionreset'), { times: 1 })

    try {
      await page.keyboard.press('Escape')
      await ui(page, 'cancel-confirm').click()
      await ui(page, 'error').waitFor({ timeout: 5000 })
      await ui(page).locator('[data-stopping="true"]').waitFor({ timeout: 5000 })
      assert.deepEqual(browserPosts, [original])
      assert.equal((await h.api('/organize/cancel', original)).body.run.state, 'closed')

      // Expire and evict A's admission while the browser's named read is held.
      for (let index = 0; index < 127; index++) {
        assert.equal((await makeAdmission(h, `discard-admission-${index}`)).status, 200)
      }
      await h.fixture({ advance: String(15 * 60 * 1000 + 1) })
      assert.equal((await makeAdmission(h, 'discard-evict-admission')).status, 200)
      const forgotten = await h.status(runId)
      assert.deepEqual([forgotten.status, forgotten.body.admissionState], [404, 'closed'])

      const admission = await makeAdmission(h, runId)
      assert.equal(admission.status, 200)
      await h.fixture({ holdScan: '1' })
      const started = await h.start(admissionStart(runId, admission.body.admission))
      assert.equal(started.status, 202)
      await until(async () => (await h.fixture()).waiting.includes('scan'), 'the replacement stops before model work')
      assert.equal((await cancel(h, started.body.run)).status, 200)
      await h.fixture({ release: 'scan' })
      const cancelled = await waitRun(h, runId, 'cancelled')
      assert.deepEqual(runIdentity(cancelled), runIdentity(ready))
      assert.ok(cancelled.seq < ready.seq)
      assert.equal(Object.hasOwn(cancelled, 'planId'), false)

      const observed = page.waitForResponse((reply) => reply.ok() && namedStatus(new URL(reply.url()), runId), { timeout: 5000 })
      allowNamed.resolve()
      assert.deepEqual((await (await observed).json()).run, cancelled)
      report('cancelled replacement status', { runId, discoveryOutcome, readySeq: ready.seq, cancelledSeq: cancelled.seq })
      const discovery = await until(() => defaultReads[0], 'the cancelled replacement starts default discovery', 5000)
      if (discoveryOutcome === 'failed') {
        assert.equal(await discovery.response(), null)
        assert.ok(discovery.failure())
      }
      await ui(page).locator('[data-stopping="true"]').waitFor({ state: 'hidden', timeout: 5000 })
      assert.equal(await ui(page).isVisible(), true, 'the cancelled replacement cannot execute the old close intent')
      assert.equal(await ui(page, 'apply').count(), 0)
      assert.equal(await ui(page, 'retry-release').count(), 0)
      assert.equal(await ui(page, 'cancel-confirm').count(), 0)
      await ui(page, 'close').click({ timeout: 5000 })
      await ui(page).waitFor({ state: 'detached', timeout: 5000 })
      assert.equal(defaultReads.length, 1)
      assert.deepEqual(browserPosts, [original])
      const metrics = await h.fixture()
      assert.deepEqual(metrics.posts.slice(initial.posts.length).filter((path) => path === stopPath), [stopPath, stopPath],
        'only the direct fixture release and cancellation reached the host')
      const effects = await assertNoDiscardSideEffects(h, before, initial)
      report('dismiss after cancelled replacement', { runId, discoveryOutcome, defaultReads: defaultReads.length, ...effects })
    } finally {
      allowNamed.resolve()
      allowDefault.resolve()
    }
  })
}

test('opaque cancel followed by authoritative ready reopens preview actions and requires a separate release', { timeout: 35000 }, async (t) => {
  const h = await host(t)
  const { page } = await openPage(t, h)
  const before = await h.load()
  await confirmDialog(page)
  await h.fixture({ hold: 'summary' })
  const { runId } = JSON.parse((await confirmStart(page)).raw)
  await waitStage(page, 'summary')
  await until(async () => (await h.fixture()).waiting.includes('provider'), 'provider held before cancel')
  const running = (await h.status(runId)).body.run
  const poll = Promise.withResolvers()
  let cancelling = false
  await page.route('**/dsh-session-grove/organize/run/status?*', async (route) => {
    if (cancelling) await poll.promise
    await route.continue()
  })
  await page.route('**/dsh-session-grove/organize/cancel', async (route) => {
    assert.deepEqual(route.request().postDataJSON(), { ...runIdentity(running), action: 'cancel' })
    cancelling = true
    await h.fixture({ release: 'provider' })
    await waitRun(h, runId, 'ready')
    const actual = await route.fetch()
    assert.equal(actual.status(), 409)
    assert.equal((await actual.json()).code, 'organize-run-not-running')
    await route.fulfill({ status: 404, contentType: 'text/html', body: '<h1>Not found</h1>' })
  }, { times: 1 })
  try {
    await page.keyboard.press('Escape')
    await ui(page, 'cancel-confirm').click()
    await ui(page, 'error').waitFor()
    assert.equal(await ui(page, 'close').isEnabled(), true)
    assert.equal(await ui(page, 'apply').count(), 0)
  } finally {
    poll.resolve()
  }
  await waitState(page, 'ready')
  assert.equal(await ui(page, 'apply').isEnabled(), true)
  const preview = (await h.result(runId)).body
  assert.equal((await h.fixture()).posts.filter((path) => path.endsWith('/cancel')).length, 1)
  await page.keyboard.press('Escape')
  const released = waitPost(page, '/organize/cancel')
  await ui(page, 'cancel-confirm').click()
  assert.deepEqual((await released).postDataJSON(), releaseRequest(preview))
  await ui(page).waitFor({ state: 'detached' })
  assert.equal((await h.status(runId)).body.run.state, 'closed')
  assert.deepEqual(await h.load(), before)
  assert.deepEqual((await h.fixture()).commits, [])
})

for (const failure of ['a matching 409 document', 'a lost CAS reply', 'a verified fence 503']) {
  test('result Undo handles ' + failure, { timeout: 35000 }, async (t) => {
    const h = await host(t, 'selection')
    const { page } = await openPage(t, h)
    const before = await h.load()
    await openOrganizer(page)
    await waitState(page, 'idle')
    await ui(page, 'first-ack').click()
    await ui(page, 'model-picker').selectOption(JSON.stringify(['synthetic', 'wide']))
    await ui(page, 'candidates-all').click()
    await ui(page, 'start').click()
    await waitState(page, 'confirming')
    await confirmStart(page)
    await waitState(page, 'ready')
    await ui(page, 'apply').click()
    await waitState(page, 'done')
    const applied = await h.load()
    const error = ui(page, 'error')
    if (failure === 'a verified fence 503') {
      await h.fixture({ fenceAvailable: false })
      try {
        const denied = page.waitForResponse((response) => response.url().endsWith('/commit') && response.status() === 503)
        await ui(page, 'undo').click()
        assert.equal((await (await denied).json()).code, 'fence-unavailable')
        await error.waitFor()
        assert.match(await error.textContent(), /write conflicted/)
        assert.match(await ui(page, 'done').textContent(), /moved/i)
        assert.equal(await ui(page, 'undo').isEnabled(), true)
      } finally {
        await h.fixture({ fenceAvailable: true })
      }
      assert.deepEqual(await h.load(), applied)
      await ui(page, 'undo').click()
      await ui(page).getByText('The last organize was undone.').waitFor()
      assert.deepEqual(await h.load(), { ...applied, doc: { ...before.doc, revision: applied.revision + 1 }, revision: applied.revision + 1 })
      const metrics = await h.fixture()
      assert.deepEqual(metrics.commits, [503, 200])
      assert.deepEqual(metrics.applies, [{ status: 200, cut: false }])
      return
    }
    const conflict = failure === 'a matching 409 document'
    await page.route('**/dsh-session-grove/commit', async (route) => {
      if (conflict) {
        const other = await h.api('/commit', { profileId: 'default', baseRevision: applied.revision, doc: before.doc })
        assert.equal(other.status, 200)
        await route.continue()
      } else {
        assert.equal((await route.fetch()).status(), 200)
        await route.abort('connectionreset')
      }
    }, { times: 1 })
    await ui(page, 'undo').click()
    await error.waitFor()
    assert.match(await error.textContent(), conflict ? /write conflicted/ : /Could not confirm the undo/)
    assert.match(await ui(page, 'done').textContent(), /moved/i)
    assert.equal(await ui(page, 'undo').isDisabled(), true)
    assert.equal(await ui(page, 'close').isEnabled(), true)
    const restored = await h.load()
    assert.equal(restored.revision, before.revision + 2)
    assert.deepEqual(restored.doc, { ...before.doc, revision: restored.revision })
    const metrics = await h.fixture()
    assert.deepEqual(metrics.commits, conflict ? [200, 409] : [200])
    assert.deepEqual(metrics.applies, [{ status: 200, cut: false }])
  })
}

// The ordinary host writer races the already admitted Apply while its real scan is held.
test('CAS conflict racing manual Apply does not release or overwrite', { timeout: 35000 }, async (t) => {
  const h = await host(t)
  const { page } = await openPage(t, h)
  const before = await h.load()
  await confirmDialog(page)
  const { raw } = await confirmStart(page)
  const { runId } = JSON.parse(raw)
  await waitState(page, 'ready')
  const result = await inspectReady(h, runId)
  const competingDoc = { ...before.doc, groups: [{ id: 'g-competing-write', name: 'Competitor', icon: 'folder', parentId: null, sessionIds: [] }] }
  await h.fixture({ holdScan: '1' })
  const sent = waitPost(page, '/organize/apply')
  const response = page.waitForResponse((reply) => reply.url().endsWith('/organize/apply'))
  await ui(page, 'apply').click()
  const applyBytes = (await sent).postData()
  const request = JSON.parse(applyBytes)
  let competitor
  try {
    await until(async () => (await h.fixture()).waiting.includes('scan'), 'admitted Apply held during live scan')
    const applying = await waitRun(h, runId, 'applying')
    assert.equal(applying.attemptId, request.attemptId)
    assert.deepEqual(await h.load(), before)
    competitor = await h.api('/commit', { profileId, baseRevision: before.revision, doc: competingDoc })
  } finally {
    await h.fixture({ release: 'scan' })
  }
  assert.equal(competitor.status, 200)
  const rejected = await response
  assert.equal(rejected.status(), 409)
  const failure = await rejected.json()
  assert.equal(failure.applyOutcome, 'rejected')
  assert.equal(failure.attemptId, request.attemptId)
  assert.equal(failure.applyRevision, request.applyRevision + 1)
  await ui(page, 'error').waitFor({ timeout: 12000 })
  const metrics = await h.fixture()
  assert.deepEqual(metrics.commits, [200])
  assert.deepEqual(metrics.applies, [{ status: 409, cut: false }])
  noCancel(metrics)
  const ready = await waitRun(h, runId, 'ready')
  assert.equal(ready.applyRevision, request.applyRevision + 1)
  const staleRelease = await h.api('/organize/cancel', releaseRequest(result))
  assert.equal(staleRelease.status, 409)
  assert.equal(staleRelease.body.code, 'organize-run-conflict')
  assert.equal((await h.status(runId)).body.run.state, 'ready')
  const replay = await h.api('/organize/apply', applyBytes)
  assert.equal(replay.status, 409)
  assert.deepEqual(replay.body, failure)
  assert.equal((await h.load()).revision, before.revision + 1)
  assert.deepEqual((await h.load()).doc, competitor.body.doc, 'the canonical competing document was not overwritten')
  report('CAS conflict', { applyResponses: metrics.applies, commonCommits: metrics.commits,
    automaticRelease: false, runId, planId: result.planId, revision: before.revision + 1 })
})

test('lost successful Apply ACK recovers the named receipt, refreshes the document, and allows one Undo', { timeout: 35000 }, async (t) => {
  const h = await host(t)
  const { page } = await openPage(t, h)
  const before = await h.load()
  await confirmDialog(page)
  const { runId } = JSON.parse((await confirmStart(page)).raw)
  await waitState(page, 'ready')
  const preview = await inspectReady(h, runId)
  const metricsBefore = await h.fixture()
  const archived = 'synthetic-1'
  const affected = expectedIds.filter((id) => id !== archived)
  await h.fixture({ cutApply: '1', archiveCandidate: archived })
  const lost = page.waitForEvent('requestfailed', { predicate: (request) => request.url().endsWith('/organize/apply') })
  const refreshed = page.waitForResponse((reply) => new URL(reply.url()).pathname === '/dsh-session-grove/load' && reply.status() === 200)
  const initial = waitPost(page, '/organize/apply')
  await ui(page, 'apply').click()
  const raw = (await initial).postData()
  const request = JSON.parse(raw)
  const attemptId = request.attemptId
  assert.deepEqual(request, applyRequest(preview, attemptId))
  await lost
  await waitState(page, 'done')
  const { receipt } = (await h.result(runId)).body
  assert.deepEqual([receipt.runId, receipt.planId, receipt.attemptId, receipt.afterRevision],
    [runId, preview.planId, attemptId, before.revision + 1])
  assert.deepEqual(receipt.applied.map(({ sessionId }) => sessionId).sort(), affected)
  assert.deepEqual(receipt.skipped, [{ sessionId: archived, title: `Fixture ${archived}`, reason: 'archived' }])
  const skipLabels = await ui(page).locator('.dsg-organize-skipped-row').allTextContents()
  assert.equal((await (await refreshed).json()).revision, receipt.afterRevision)
  await page.locator(`[data-document-revision="${receipt.afterRevision}"]`).waitFor()
  assert.equal(await ui(page, 'undo').isEnabled(), true)
  const applied = await h.load()
  assert.equal(applied.revision, receipt.afterRevision)
  assert.deepEqual(applied.doc.groups.flatMap(({ sessionIds }) => sessionIds).sort(), affected)
  const metrics = await h.fixture()
  assert.deepEqual(metrics.applies, [{ status: 200, cut: true }], 'polling did not resend Apply')
  assert.deepEqual(metrics.commits, [])
  assert.deepEqual(metrics.calls, metricsBefore.calls)
  const replay = await h.api('/organize/apply', raw)
  assert.equal(replay.status, 200)
  assert.deepEqual(replay.body.receipt, receipt)
  assert.deepEqual(await h.load(), applied)
  await ui(page, 'undo').click()
  await ui(page).getByText('The last organize was undone.', { exact: true }).waitFor()
  const undone = await h.load()
  assert.equal(undone.revision, before.revision + 2)
  assert.deepEqual(undone.doc, { ...before.doc, revision: undone.revision })
  const afterUndo = await h.fixture()
  assert.deepEqual(afterUndo.commits, [200])
  assert.deepEqual(afterUndo.applies, [{ status: 200, cut: true }, { status: 200, cut: false }])
  noCancel(afterUndo)
  await h.stop()

  const restarted = await host(t, 'normal', h.cwd)
  assert.deepEqual((await restarted.result(runId)).body.receipt, receipt)
  assert.deepEqual(await restarted.load(), undone)
  assert.deepEqual((await restarted.fixture()).calls, [])
  report('lost Apply ACK', { runId, attemptId, revisionAfterApply: applied.revision, afterUndo: undone.revision,
    automaticResends: 0, actualApplyResponses: afterUndo.applies, commonCommits: afterUndo.commits, storedReceiptReadAfterRestart: true })
  assert.equal(skipLabels.length, 1)
  assert.match(skipLabels[0], /Fixture synthetic-1/)
  assert.match(skipLabels[0], /archiv/i)
})

test('concurrent windows protect acknowledged edits and stale discard confirmation', { timeout: 35000 }, async (t) => {
  const h = await host(t)
  const { page: first } = await openPage(t, h)
  const { page: second } = await openPage(t, h)
  const before = await h.load()
  await confirmDialog(first)
  const { runId } = JSON.parse((await confirmStart(first)).raw)
  await waitState(first, 'ready')
  await openOrganizer(second)
  await waitState(second, 'ready')
  const preview = await inspectReady(h, runId)
  const firstCalls = (await h.fixture()).calls

  // Hold the first editor's Apply-independent save after it has captured revision zero.
  const waiting = Promise.withResolvers()
  const proceed = Promise.withResolvers()
  await first.route('**/dsh-session-grove/organize/run/draft', async (route) => {
    waiting.resolve(route.request().postDataJSON())
    await proceed.promise
    await route.continue()
  }, { times: 1 })
  await ui(first, 'group-edit').first().click()
  const firstName = ui(first, 'rename').first()
  const secondName = ui(second, 'rename').first()
  await ui(second, 'edit').click()
  await firstName.fill('First window edit')
  await firstName.press('Enter')
  const conflictReply = first.waitForResponse((reply) => reply.url().endsWith('/run/draft') && reply.status() === 409)
  try {
    const pending = await Promise.race([waiting.promise, delay(10000, null, { ref: false })])
    assert.ok(pending, 'first editor autosaves or flushes a draft')
    assert.equal(pending.draftRevision, preview.draftRevision)
    await ui(second, 'group-edit').first().click()
    await secondName.fill('Second window edit')
    await secondName.press('Enter')
    await clickLater(second)
    await ui(second).waitFor({ state: 'detached' })
    const current = (await h.result(runId)).body
    assert.equal(current.draftRevision, preview.draftRevision + 1)
    assert.ok(current.edits.groups.some(({ name }) => name === 'Second window edit'))
    const stale = await h.api('/organize/cancel', releaseRequest(preview))
    assert.equal(stale.status, 409)
    assert.equal(stale.body.code, 'organize-run-conflict')
    assert.deepEqual((await h.result(runId)).body, current)
  } finally {
    proceed.resolve()
  }
  const conflict = await (await conflictReply).json()
  assert.equal(conflict.code, 'organize-draft-conflict')
  assert.equal(conflict.draftRevision, preview.draftRevision + 1)
  assert.equal(await firstName.inputValue(), 'First window edit')
  const apply = ui(first, 'apply')
  assert.equal(await apply.count() > 0 && await apply.isEnabled(), false)
  const current = (await h.result(runId)).body
  const released = await h.api('/organize/cancel', releaseRequest(current))
  assert.equal(released.status, 200)
  assert.equal(released.body.run.state, 'closed')
  assert.equal((await h.result(runId)).body.code, 'organize-run-not-ready')
  const metrics = await h.fixture()
  assert.deepEqual(metrics.calls, firstCalls)
  assert.deepEqual(metrics.applies, [])
  assert.deepEqual(metrics.commits, [])
  assert.deepEqual(await h.load(), before)
  report('concurrent draft and discard', { runId, staleRevision: preview.draftRevision, confirmedRevision: current.draftRevision,
    staleDiscard: 'organize-run-conflict', generationCount: metrics.starts })
})

test('save failure keeps the edited preview open and offers a retry before Later closes it', { timeout: 35000 }, async (t) => {
  const h = await host(t)
  const { page } = await openPage(t, h)
  const before = await h.load()
  await confirmDialog(page)
  const { runId } = JSON.parse((await confirmStart(page)).raw)
  await waitState(page, 'ready')
  const preview = await inspectReady(h, runId)
  const firstSave = Promise.withResolvers()
  const failSave = Promise.withResolvers()
  let injectFailure = true
  await page.route('**/dsh-session-grove/organize/run/draft', async (route) => {
    if (!injectFailure) return route.continue()
    firstSave.resolve(route.request().postDataJSON())
    await failSave.promise
    await route.fulfill({ status: 503, json: { ok: false, code: 'organize-run-io', message: 'organize-run-io' } })
  })
  await ui(page, 'group-edit').first().click()
  const name = ui(page, 'rename').first()
  const renamed = 'Draft survives save failure'
  const rejected = page.waitForResponse((reply) => reply.url().endsWith('/run/draft') && reply.status() === 503)
  try {
    await name.fill(renamed)
    await clickLater(page)
    const pending = await Promise.race([firstSave.promise, delay(10000, null, { ref: false })])
    assert.ok(pending, 'Later attempts to save the current edit')
    assert.equal(pending.draftRevision, preview.draftRevision)
    assert.ok(pending.edits.groups.some(({ name }) => name === renamed))
    assert.equal(await ui(page).isVisible(), true)
  } finally {
    failSave.resolve()
  }
  await rejected
  const retry = ui(page).getByRole('button', { name: /retry|try again/i })
  await retry.waitFor()
  assert.equal(await name.inputValue(), renamed)
  assert.equal(await ui(page).isVisible(), true)
  assert.deepEqual((await h.result(runId)).body.edits, preview.edits)
  assert.deepEqual(await h.load(), before)
  injectFailure = false
  await retry.click()
  const saved = await until(async () => {
    const result = (await h.result(runId)).body
    return result.draftRevision > preview.draftRevision && result
  }, 'retry persists the same preview')
  assert.equal(saved.planId, preview.planId)
  assert.ok(saved.edits.groups.some(({ name }) => name === renamed))
  await retry.waitFor({ state: 'hidden' })
  if (await ui(page).isVisible()) await clickLater(page)
  await ui(page).waitFor({ state: 'detached' })
  const metrics = await h.fixture()
  assert.equal(metrics.starts, 1)
  assert.deepEqual(metrics.applies, [])
  assert.deepEqual(metrics.commits, [])
  noCancel(metrics)
  assert.deepEqual(await h.load(), before)
})

test('durable preview stays private and occupies the slot across profiles', { timeout: 35000 }, async (t) => {
  const h = await host(t)
  const before = await h.load()
  const runId = 'profile-private-preview'
  const estimated = await makeAdmission(h, runId)
  assert.equal(estimated.status, 200)
  assert.equal((await h.start(admissionStart(runId, estimated.body.admission))).status, 202)
  await waitRun(h, runId, 'ready')
  const preview = await inspectReady(h, runId)
  const persisted = await h.recovery()
  const { body: registry } = await h.api('/profiles')
  const alternate = await h.api('/profiles/create', { baseRevision: registry.registryRevision, name: 'Alternate fixture profile' })
  assert.equal(alternate.status, 200)
  const alternateId = alternate.body.activeId
  assert.notEqual(alternateId, profileId)
  const discovery = await h.status(undefined, alternateId)
  assert.deepEqual([discovery.status, discovery.body.code], [409, 'organize-run-busy'])
  assert.ok(!('run' in discovery.body))
  assert.doesNotMatch(JSON.stringify(discovery.body), new RegExp(runId))
  const result = await h.result(runId, alternateId)
  assert.equal(result.status, 404)
  assert.equal(result.body.code, 'organize-run-not-found')
  const save = await h.api('/organize/run/draft', { ...draftIdentity(preview), edits: unchangedEdits })
  assert.equal(save.status, 409)
  assert.equal(save.body.code, 'organize-stale')
  assert.equal(await h.recovery(), persisted)
  const switchBack = await h.api(`/profiles/preview?id=${profileId}`)
  assert.equal(switchBack.status, 200)
  const activated = await h.api('/profiles/activate', { id: profileId, previewToken: switchBack.body.previewToken })
  assert.equal(activated.status, 200)
  assert.deepEqual(await inspectReady(h, runId), preview)
  assert.deepEqual(await h.load(), before)
  const metrics = await h.fixture()
  assert.equal(metrics.starts, 1)
  assert.deepEqual(metrics.commits, [])
  assert.deepEqual(metrics.applies, [])
  assertWorker(metrics)
})
