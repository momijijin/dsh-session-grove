import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import { once } from 'node:events'
import { access, mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { after, before, test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { chromium } from 'playwright'
import { findBrowserExecutable } from './cdp.mjs'

const longMs = 310_000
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
  browser = await chromium.launch({ ...(executablePath ? { executablePath } : {}), args: ['--disable-background-networking'] })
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

async function host(t, mode = 'normal', home = null) {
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
    [mode, '62723', join(cwd, 'browser.js')], { env, stdio: ['ignore', 'inherit', 'inherit', 'ipc'] })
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
  const runQuery = (runId) => `?profileId=default${runId ? '&runId=' + encodeURIComponent(runId) : ''}`
  const api = (path, body) => request(`/dsh-session-grove${path}`, { body })
  return {
    url, cwd, port, pid: child.pid, stop, api,
    fixture: async (actions) => (await request(`/fixture${actions ? '?' + new URLSearchParams(actions) : ''}`, { method: actions ? 'POST' : 'GET' })).body,
    start: (body) => api('/organize/run/start', body),
    status: (id) => api(`/organize/run/status${runQuery(id)}`), result: (id) => api(`/organize/run/result${runQuery(id)}`),
    load: async () => (await api('/load')).body,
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
const waitState = (page, state, timeout = 12000) =>
  ui(page).and(page.locator(`[data-state="${state}"]`)).waitFor({ timeout })
const waitStage = (page, stage, timeout = 12000) =>
  ui(page, 'progress').and(page.locator(`[data-stage="${stage}"]`)).waitFor({ timeout })
const waitRun = (h, id, state, timeout) => until(async () => {
  const r = await h.status(id)
  return r.body.run?.state === state && r.body.run
}, `run ${id ?? '(discovery)'} ${state}`, timeout)

async function openPage(t, h, options = {}, context = null) {
  if (!context) {
    context = await browser.newContext({ viewport: { width: 1100, height: 800 }, ...options })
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
  await page.goto(h.url + (options.locale === 'ar' ? '/?locale=ar' : '/'))
  await page.locator('[data-document-state="ready"]').waitFor({ timeout: 12000 })
  return { page, context }
}

async function openOrganizer(page, { observe = false } = {}) {
  await testId(page, 'profile-trigger').click()
  await ui(page, observe ? 'observe' : 'entry').click()
  await ui(page).waitFor()
}
async function confirmDialog(page) {
  await openOrganizer(page)
  const ack = ui(page, 'first-ack')
  await Promise.race([ack.waitFor(), ui(page, 'start').waitFor()])
  if (await ack.isVisible()) await ack.click()
  await ui(page, 'start').click()
  await waitState(page, 'confirming')
}
const waitPost = (page, path) => page.waitForRequest((request) => new URL(request.url()).pathname.endsWith(path) && request.method() === 'POST')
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
  assert.ok(first.body.planId)
  assert.deepEqual(first.body.items.map(({ sessionId }) => sessionId).sort(), expectedIds)
  return first.body
}
function assertWorker(metrics, model = 'wide') {
  const summary = metrics.calls.filter(({ phase }) => phase === 'summary')
  const clusters = metrics.calls.filter(({ phase }) => phase === 'cluster')
  assert.equal(summary.length, 47)
  assert.deepEqual(summary.flatMap(({ ids }) => ids).sort(), expectedIds)
  assert.deepEqual(clusters.flatMap(({ ids }) => ids).sort(), expectedIds)
  assert.equal(metrics.maxInflight, 1)
  assert.equal(metrics.inflight, 0)
  assert.equal(metrics.logReads, 0)
  assert.ok(metrics.projectionReads >= 47 && metrics.meters > 0)
  for (const call of metrics.calls) {
    assert.deepEqual([call.provider, call.model, call.effort], ['synthetic', model, 'test-high'])
  }
  return { summaryCalls: summary.length, clusterCalls: clusters.length, clusterSizes: clusters.map(({ ids }) => ids.length),
    maxInflight: metrics.maxInflight, meterReads: metrics.meters, projectionReads: metrics.projectionReads }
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
  assert.ok(ackMs < 4000, `short receipt took ${ackMs} ms`)
  await waitStage(page, 'scan')
  assert.equal((await h.fixture()).calls.length, 0, '202 body received while scan/model work was held')
  assert.equal((await h.result(id)).body.code, 'organize-run-not-ready')
  await h.fixture({ release: 'scan' })
  await waitStage(page, 'summary')
  const offlineAt = performance.now()
  await context.setOffline(true)
  await ui(page, 'reconnecting').waitFor({ timeout: 12000 })
  assert.equal(await ui(page).getAttribute('data-state'), 'running')
  await delay(8200)
  const whileOffline = (await h.status(id)).body.run
  assert.ok(whileOffline.progress.processed >= 1, 'worker kept settling summaries while browser was offline')
  assert.equal((await h.fixture()).starts, 1, 'observer never resends start')
  await context.setOffline(false)
  const offlineMs = Math.round(performance.now() - offlineAt)
  await page.reload()
  await openOrganizer(page)
  await waitStage(page, 'summary')
  const { page: observer } = await openPage(t, h)
  await openOrganizer(observer)
  await waitStage(observer, 'summary')
  assert.equal((await h.status()).body.run.runId, id)
  assert.deepEqual(await h.load(), before)
  report('during long run', { runId: id, ackMs, offlineMs, offlineProcessed: whileOffline.progress.processed,
    offlineUsage: whileOffline.usage, revision: before.revision, port: h.port, pid: h.pid })
  await waitStage(observer, 'cluster', 331000)
  const held = (await h.status(id)).body.run
  assert.equal(held.usage.calls, 47)
  assert.deepEqual(await h.load(), before)
  const browsers = [page, observer].map((view) => view.waitForResponse((r) =>
    new URL(r.url()).pathname.endsWith('/run/result') && r.status() === 200, { timeout: 12000 }))
  const releasedAt = Date.now()
  await h.fixture({ release: 'provider' })
  await waitState(page, 'ready')
  await waitState(observer, 'ready')
  const elapsedMs = Math.round(performance.now() - sentAt)
  assert.ok(elapsedMs > longMs, `real wall duration ${elapsedMs} ms must exceed ${longMs} ms`)
  const result = await inspectReady(h, id)
  for (const response of await Promise.all(browsers)) {
    const visible = await response.json()
    assert.deepEqual([visible.runId, visible.planId, visible.usage], [id, result.planId, result.usage])
  }
  const ready = (await h.status(id)).body.run
  const checkedAt = Date.now()
  assert.ok(ready.expiresAt >= releasedAt + 900000 && ready.expiresAt <= checkedAt + 900000,
    'expiry is 15 minutes after readiness, not admission')
  assert.equal(ready.usage.calls, 48)
  assert.equal(ready.usage.totalTokens, 576)
  assert.equal(await ui(observer, 'usage').getAttribute('data-completeness'), 'reported')
  const metrics = await h.fixture()
  const evidence = assertWorker(metrics)
  const phases = [...new Set(metrics.events.filter((event) => event.runId === id && event.stage).map((event) => event.stage))]
  assert.deepEqual(phases, ['accepted', 'preflight', 'scan', 'summary', 'cluster', 'validate', 'preview'])
  assert.equal(evidence.clusterCalls, 1)
  assert.equal(metrics.starts, 1)
  assert.deepEqual(metrics.commits, [])
  assert.doesNotMatch(JSON.stringify(metrics.events), /PRIVATE-SYNTHETIC-EXCERPT|Synthetic summary|Fixture synthetic-/)
  assert.deepEqual(await h.load(), before)
  report('long ready', { ...evidence, elapsedMs, phases, runId: id, planId: result.planId, revision: before.revision,
    usage: ready.usage, previewTtlMs: ready.expiresAt - ready.updatedAt, realProviderCalls: 0 })
})

const cancel = (h, runId, action = 'cancel') => h.api('/organize/cancel', { profileId: 'default', runId, action })
const makeAdmission = (h, runId) => h.api('/organize/estimate', {
  protocol: 'background-v1', profileId: 'default', runId, mode: 'deep', logic: { preset: '', text: '' },
  modelSelection: { provider: 'synthetic', model: 'wide', reasoningEffort: 'test-high' },
})
const admissionStart = (runId, admission) => ({ profileId: 'default', runId, ticket: admission.token, confirmDeep: true, allowOverLimit: true })
const noCancel = (metrics) => assert.equal(metrics.posts.filter((path) => path.endsWith('/cancel')).length, 0)
const planDraft = (result) => ({ profileId: 'default', planId: result.planId, baseRevision: result.snapshot.docRevision,
  groups: result.groups, assignments: result.items.map(({ sessionId, target }) => ({ sessionId, target })), allowChanged: [] })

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
  assert.equal((await h.start(admissionStart('competing-start', competitor.body.admission))).body.code, 'organize-run-busy')
  assert.equal((await h.fixture()).calls.length, 1)
  await ui(page, 'request-close').click()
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
    await ui(page, 'stop').click()
    await ui(page, 'cancel-dismiss').click()
    noCancel(await h.fixture())
    await ui(page, 'stop').click()
    await ui(page, 'cancel-confirm').click()
    const cancelling = await waitRun(h, runId, 'cancelling')
    assert.equal((await cancel(h, runId)).body.run.state, 'cancelling')
    assert.equal((await h.result(runId)).body.code, 'organize-run-not-ready')
    await h.fixture({ release: 'provider' })
    const stopped = await waitRun(h, runId, 'cancelled')
    await waitState(page, 'cancelled')
    assert.deepEqual(stopped.progress, cancelling.progress)
    assert.equal(stopped.usage.calls, (old.usage?.calls ?? 0) + 1)
    assert.equal(stopped.usage.totalTokens, (old.usage?.totalTokens ?? 0) + 12)
    assert.equal((await cancel(h, runId)).body.run.state, 'cancelled')
    assert.equal((await h.result(runId)).body.code, 'organize-run-not-ready')
    const metrics = await h.fixture()
    assert.equal(metrics.calls.length, phase === 'summary' ? 1 : 48)
    assert.equal(metrics.aborts, 1)
    assert.deepEqual(metrics.commits, [])
    assert.deepEqual(await h.load(), before)
    report(`cancel ${phase}`, { runId, usageBefore: old.usage, usageAfter: stopped.usage, streams: metrics.calls.length, aborts: metrics.aborts })
  })
}

// Regression: budget splitting must keep all identities and not re-batch on reconnect; expired result cannot be applied.
test('narrow fake context keeps every candidate and expires its RTL preview', { timeout: 35000 }, async (t) => {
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
  assert.ok(evidence.clusterCalls > 1)
  assert.equal(metrics.starts, 1)
  assert.ok(metrics.calls.every(({ maxTokens }) => maxTokens <= 800))
  assert.deepEqual(await h.load(), before)
  await h.fixture({ advance: '900001' })
  assert.equal((await h.result(runId)).body.code, 'organize-plan-expired')
  await waitState(page, 'expired')
  assert.equal((await h.api('/organize/apply', planDraft(result))).body.code, 'organize-plan-expired')
  assert.deepEqual(await h.load(), before)
  assert.deepEqual((await h.fixture()).commits, [])
  report('narrow context and RTL expiry', { ...evidence, scanCandidates: running.progress.counts.candidates,
    contextWindow: metrics.contextWindow, defaultMaxTokens: metrics.defaultMaxTokens, estimate: result.estimate,
    reportedSynthetic: result.usage, runId, planId: result.planId, geometry, revision: before.revision })
})

// Regression: preview/apply route never writes, and exactly one real CAS/release follows manual Apply.
test('only apply writes the grouping document', { timeout: 45000 }, async (t) => {
  const h = await host(t)
  const before = await h.load()
  const { page } = await openPage(t, h)
  await confirmDialog(page)
  const { raw } = await confirmStart(page)
  const { runId } = JSON.parse(raw)
  await waitState(page, 'ready')
  const result = await inspectReady(h, runId)
  const draft = planDraft(result)
  await h.fixture({ enabled: 'false' })
  assert.equal((await h.api('/organize/apply', draft)).body.code, 'organize-disabled')
  await h.fixture({ enabled: 'true' })
  assert.deepEqual(await h.load(), before)
  assert.deepEqual((await h.fixture()).commits, [])
  // Wrong profile and stale base are rejected without modifying the production store.
  assert.notEqual((await h.api('/organize/apply', { ...draft, profileId: 'not-default' })).status, 200)
  assert.notEqual((await h.api('/organize/apply', { ...draft, baseRevision: before.revision + 1 })).status, 200)
  assert.equal((await h.status(runId)).body.run.state, 'ready')
  assert.deepEqual(await h.load(), before)
  await ui(page, 'apply').click()
  await waitState(page, 'done')
  await waitRun(h, runId, 'closed')
  const applied = await h.load()
  assert.equal(applied.revision, before.revision + 1)
  assert.deepEqual(applied.doc.groups.flatMap(({ sessionIds }) => sessionIds).sort(), expectedIds)
  assert.deepEqual((await h.fixture()).commits, [200])
  assert.equal((await h.result(runId)).body.code, 'organize-run-not-ready')
  await ui(page, 'undo').click()
  await until(async () => (await h.load()).revision === before.revision + 2, 'Undo commits next revision')
  const undone = await h.load()
  assert.deepEqual(undone.doc.groups, before.doc.groups)
  assert.deepEqual(undone.doc.ungrouped, before.doc.ungrouped)
  const metrics = await h.fixture()
  assert.deepEqual(metrics.commits, [200, 200])
  assert.equal(metrics.posts.filter((path) => path.endsWith('/cancel')).length, 1)
  report('manual apply and undo', { ...assertWorker(metrics), revisions: [before.revision, applied.revision, undone.revision],
    CAS: metrics.commits, releases: 1, runId, planId: result.planId })
})

// Regression: a genuine CAS conflict arriving after /apply must never lead to an extra commit/release.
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
  let competitor
  await page.route('**/dsh-session-grove/commit', async (route) => {
    competitor = await h.api('/commit', { profileId: 'default', baseRevision: before.revision, doc: competingDoc })
    await route.continue()
  }, { times: 1 })
  await ui(page, 'apply').click()
  await until(async () => (await h.fixture()).commits.length >= 2, 'competing write and rejected CAS')
  assert.equal(competitor.status, 200)
  await ui(page, 'error').waitFor({ timeout: 12000 })
  const metrics = await h.fixture()
  assert.deepEqual(metrics.commits, [200, 409])
  noCancel(metrics)
  assert.equal((await h.status(runId)).body.run.state, 'ready')
  assert.equal((await h.load()).revision, before.revision + 1)
  assert.deepEqual((await h.load()).doc, competitor.body.doc, 'the canonical competing document was not overwritten')
  report('CAS conflict', { CAS: metrics.commits, automaticRelease: false, runId, planId: result.planId, revision: before.revision + 1 })
})
