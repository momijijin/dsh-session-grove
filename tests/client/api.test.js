import test from 'node:test'
import assert from 'node:assert/strict'
import {
  API_ERRORS,
  COMMIT_PATH,
  LOAD_PATH,
  ORGANIZE_APPLY_PATH,
  ORGANIZE_CANCEL_PATH,
  ORGANIZE_ESTIMATE_PATH,
  ORGANIZE_STATUS_PATH,
  PROFILES_ACTIVATE_PATH,
  PROFILES_ARCHIVE_PATH,
  PROFILES_CREATE_PATH,
  PROFILES_PATH,
  PROFILES_PREVIEW_PATH,
  PROFILES_RENAME_PATH,
  createApi,
} from '../../src/client/api.js'

const response = (status, body, contentType = 'application/json') => ({
  status,
  ok: status >= 200 && status < 300,
  headers: { get: (name) => (name.toLowerCase() === 'content-type' ? contentType : null) },
  json: async () => {
    if (body === undefined) throw new Error('no body')
    return body
  },
})

const fakeFetch = (handler) => {
  const calls = []
  const fetchImpl = async (url, init) => {
    calls.push({ url, init })
    return handler(url, init)
  }
  fetchImpl.calls = calls
  return fetchImpl
}

const doc = { version: 1, revision: 3, groups: [], ungrouped: [] }

test('load resolves the relative route against document.baseURI', async () => {
  const fetchImpl = fakeFetch(() => response(200, { ok: true, revision: 3, doc }))
  const api = createApi({ fetchImpl, baseURI: 'http://127.0.0.1:4401/' })
  const result = await api.load()
  assert.equal(result.ok, true)
  assert.equal(result.revision, 3)
  assert.equal(fetchImpl.calls[0].url, 'http://127.0.0.1:4401/dsh-session-grove/load')
  assert.match(fetchImpl.calls[0].url, new RegExp(LOAD_PATH))
})

test('load surfaces corrupt-file warnings and upgraded docs', async () => {
  const fetchImpl = fakeFetch(() => response(200, { ok: true, revision: 0, doc, warning: 'corrupt-file' }))
  const result = await createApi({ fetchImpl, baseURI: 'http://x/' }).load()
  assert.equal(result.ok, true)
  assert.equal(result.warning, 'corrupt-file')
})

test('non-JSON 404 is a route-unavailable fallback (not a crash)', async () => {
  const fetchImpl = fakeFetch(() => response(404, undefined, 'text/html'))
  const result = await createApi({ fetchImpl, baseURI: 'http://x/' }).load()
  assert.equal(result.ok, false)
  assert.equal(result.code, API_ERRORS.NOT_JSON)
  assert.equal(result.routeUnavailable, true)
})

test('network failure is classified without throwing', async () => {
  const fetchImpl = fakeFetch(() => {
    throw new Error('ECONNREFUSED')
  })
  const result = await createApi({ fetchImpl, baseURI: 'http://x/' }).load()
  assert.equal(result.ok, false)
  assert.equal(result.code, API_ERRORS.NETWORK)
})

test('commit success returns the new revision and doc', async () => {
  const next = { ...doc, revision: 4 }
  const fetchImpl = fakeFetch((url, init) => {
    const payload = JSON.parse(init.body)
    assert.equal(payload.baseRevision, 3)
    assert.equal(url, 'http://x/dsh-session-grove/commit')
    assert.match(init.headers['content-type'], /json/)
    return response(200, { ok: true, revision: 4, doc: next })
  })
  const result = await createApi({ fetchImpl, baseURI: 'http://x/' }).commit({ ...doc, revision: 999 }, 3)
  assert.equal(result.ok, true)
  assert.equal(result.revision, 4)
  assert.equal(result.doc, next)
  assert.match(fetchImpl.calls[0].url, new RegExp(COMMIT_PATH))
})

test('commit conflict adopts the server doc (409)', async () => {
  const serverDoc = { ...doc, revision: 9 }
  const fetchImpl = fakeFetch(() => response(409, { ok: false, code: 'conflict', revision: 9, doc: serverDoc }))
  const result = await createApi({ fetchImpl, baseURI: 'http://x/' }).commit(doc, 3)
  assert.equal(result.ok, false)
  assert.equal(result.code, API_ERRORS.CONFLICT)
  assert.equal(result.conflict, true)
  assert.equal(result.revision, 9)
  assert.equal(result.doc, serverDoc)
})

test('commit 422/503 classify to stable codes', async () => {
  const invalid = fakeFetch(() => response(422, { ok: false, code: 'invalid', message: 'duplicate session id: s1' }))
  const invalidResult = await createApi({ fetchImpl: invalid, baseURI: 'http://x/' }).commit(doc, 0)
  assert.equal(invalidResult.code, API_ERRORS.INVALID)
  assert.equal(invalidResult.message, 'duplicate session id: s1')

  const fence = fakeFetch(() => response(503, { ok: false, code: 'fence-unavailable' }))
  const fenceResult = await createApi({ fetchImpl: fence, baseURI: 'http://x/' }).commit(doc, 0)
  assert.equal(fenceResult.code, API_ERRORS.FENCE)
})

test('unsupported-version 409 does not look like a doc conflict', async () => {
  const fetchImpl = fakeFetch(() => response(409, { ok: false, code: 'unsupported-version' }))
  const result = await createApi({ fetchImpl, baseURI: 'http://x/' }).commit(doc, 0)
  assert.equal(result.code, API_ERRORS.UNSUPPORTED_VERSION)
  assert.equal(result.conflict, undefined)
})

test('load returns the active profileId (SPEC 5.1 additive field)', async () => {
  const fetchImpl = fakeFetch(() => response(200, { ok: true, profileId: 'work', revision: 3, doc }))
  const result = await createApi({ fetchImpl, baseURI: 'http://x/' }).load()
  assert.equal(result.ok, true)
  assert.equal(result.profileId, 'work')
})

test('load from a legacy host leaves profileId undefined', async () => {
  const fetchImpl = fakeFetch(() => response(200, { ok: true, revision: 3, doc }))
  const result = await createApi({ fetchImpl, baseURI: 'http://x/' }).load()
  assert.equal(result.ok, true)
  assert.equal(result.profileId, undefined)
})

test('commit sends profileId and echoes the confirmed profile', async () => {
  const next = { ...doc, revision: 4 }
  const fetchImpl = fakeFetch((url, init) => {
    const payload = JSON.parse(init.body)
    assert.equal(payload.baseRevision, 3)
    assert.equal(payload.profileId, 'work')
    assert.equal(url, 'http://x/dsh-session-grove/commit')
    return response(200, { ok: true, profileId: 'work', revision: 4, doc: next })
  })
  const result = await createApi({ fetchImpl, baseURI: 'http://x/' }).commit(doc, 3, 'work')
  assert.equal(result.ok, true)
  assert.equal(result.profileId, 'work')
  assert.match(fetchImpl.calls[0].url, new RegExp(COMMIT_PATH))
})

test('commit without a known profile omits profileId (legacy body compatibility)', async () => {
  const fetchImpl = fakeFetch((url, init) => {
    const payload = JSON.parse(init.body)
    assert.equal('profileId' in payload, false)
    return response(200, { ok: true, revision: 4, doc })
  })
  const result = await createApi({ fetchImpl, baseURI: 'http://x/' }).commit(doc, 3)
  assert.equal(result.ok, true)
})

test('commit 409 profile-changed is a recognizable non-conflict error', async () => {
  const fetchImpl = fakeFetch(() =>
    response(409, { ok: false, code: 'profile-changed', activeId: 'home', revision: 7, registryRevision: 4 }),
  )
  const result = await createApi({ fetchImpl, baseURI: 'http://x/' }).commit(doc, 3, 'work')
  assert.equal(result.ok, false)
  assert.equal(result.code, API_ERRORS.PROFILE_CHANGED)
  assert.equal(result.conflict, undefined)
  assert.equal(result.activeId, 'home')
  assert.equal(result.revision, 7)
  assert.equal(result.registryRevision, 4)
})

test('commit 409 archive-frozen keeps the structured reason/groupId/field (0.4.0-beta.62 §6.4)', async () => {
  const fetchImpl = fakeFetch(() =>
    response(409, {
      ok: false,
      code: 'archive-frozen',
      reason: 'group-archived',
      groupId: 'g-1',
      field: 'name',
      message: 'group-archived',
    }),
  )
  const result = await createApi({ fetchImpl, baseURI: 'http://x/' }).commit(doc, 3, 'default')
  assert.equal(result.ok, false)
  assert.equal(result.code, 'archive-frozen')
  assert.equal(result.conflict, undefined, 'an archive freeze is not a revision conflict')
  assert.equal(result.reason, 'group-archived')
  assert.equal(result.groupId, 'g-1')
  assert.equal(result.field, 'name')
  assert.equal(result.message, 'group-archived')
})

test('listProfiles gets the registry summary and forwards archived opt-in', async () => {
  const fetchImpl = fakeFetch((url) => {
    if (url.endsWith('?includeArchived=1')) {
      return response(200, {
        ok: true,
        registryRevision: 5,
        activeId: 'work',
        degraded: false,
        limits: { max: 20 },
        profiles: [{ id: 'work', name: 'Work', archived: true, healthy: true }],
      })
    }
    return response(200, {
      ok: true,
      registryRevision: 4,
      activeId: 'default',
      degraded: true,
      limits: { max: 20 },
      profiles: [{ id: 'default', name: null, archived: false, healthy: true, groupCount: 2, sessionCount: 3 }],
    })
  })
  const api = createApi({ fetchImpl, baseURI: 'http://x/' })
  const plain = await api.listProfiles()
  assert.equal(plain.ok, true)
  assert.equal(plain.registryRevision, 4)
  assert.equal(plain.activeId, 'default')
  assert.equal(plain.degraded, true)
  assert.equal(plain.profiles[0].groupCount, 2)
  assert.deepEqual(plain.limits, { max: 20 })
  assert.equal(fetchImpl.calls[0].url, 'http://x/dsh-session-grove/profiles')
  assert.match(fetchImpl.calls[0].url, new RegExp(PROFILES_PATH))

  const archived = await api.listProfiles({ includeArchived: true })
  assert.equal(archived.ok, true)
  assert.equal(archived.profiles[0].archived, true)
  assert.deepEqual(archived.limits, { max: 20 })
  assert.equal(fetchImpl.calls[1].url, 'http://x/dsh-session-grove/profiles?includeArchived=1')
})

test('listProfiles non-JSON 404 marks the profile surface unavailable (old host)', async () => {
  const fetchImpl = fakeFetch(() => response(404, undefined, 'text/html'))
  const result = await createApi({ fetchImpl, baseURI: 'http://x/' }).listProfiles()
  assert.equal(result.ok, false)
  assert.equal(result.code, API_ERRORS.NOT_JSON)
  assert.equal(result.routeUnavailable, true)
  assert.equal(result.profilesAvailable, false)
})

test('previewProfile requests the id query and returns doc + token', async () => {
  const targetDoc = { ...doc, revision: 9 }
  const fetchImpl = fakeFetch((url) => {
    assert.equal(url, 'http://x/dsh-session-grove/profiles/preview?id=work-1')
    return response(200, {
      ok: true,
      profile: { id: 'work-1', name: 'Work', archived: false, healthy: true },
      revision: 9,
      doc: targetDoc,
      activeId: 'default',
      activeRevision: 3,
      registryRevision: 4,
      previewToken: 'token-abc',
    })
  })
  const result = await createApi({ fetchImpl, baseURI: 'http://x/' }).previewProfile('work-1')
  assert.equal(result.ok, true)
  assert.equal(result.doc, targetDoc)
  assert.equal(result.revision, 9)
  assert.equal(result.activeRevision, 3)
  assert.equal(result.previewToken, 'token-abc')
  assert.match(fetchImpl.calls[0].url, new RegExp(PROFILES_PREVIEW_PATH))
})

test('profile write helpers POST the documented bodies', async () => {
  const seen = []
  const fetchImpl = fakeFetch((url, init) => {
    seen.push({ url, body: JSON.parse(init.body), method: init.method })
    return response(200, { ok: true, registryRevision: 6, activeId: 'work', profile: { id: 'work' }, doc })
  })
  const api = createApi({ fetchImpl, baseURI: 'http://x/' })
  await api.createProfile({ name: 'Work', baseRevision: 4 })
  await api.renameProfile({ id: 'work', name: 'Renamed', baseRevision: 6 })
  await api.archiveProfile({ id: 'work', baseRevision: 7 })
  await api.activateProfile({ id: 'work', previewToken: 'token-abc' })

  assert.match(seen[0].url, new RegExp(PROFILES_CREATE_PATH))
  assert.deepEqual(seen[0].body, { baseRevision: 4, name: 'Work' })
  assert.match(seen[1].url, new RegExp(PROFILES_RENAME_PATH))
  assert.deepEqual(seen[1].body, { id: 'work', name: 'Renamed', baseRevision: 6 })
  assert.match(seen[2].url, new RegExp(PROFILES_ARCHIVE_PATH))
  assert.deepEqual(seen[2].body, { id: 'work', baseRevision: 7 })
  assert.match(seen[3].url, new RegExp(PROFILES_ACTIVATE_PATH))
  assert.deepEqual(seen[3].body, { id: 'work', previewToken: 'token-abc' })
  for (const call of seen) assert.equal(call.method, 'POST')
})

test('profile errors keep their host codes and recovery context', async () => {
  const duplicate = fakeFetch(() => response(422, { ok: false, code: 'profile-name-duplicate', message: 'taken' }))
  const dup = await createApi({ fetchImpl: duplicate, baseURI: 'http://x/' }).createProfile({ name: 'Work', baseRevision: 1 })
  assert.equal(dup.ok, false)
  assert.equal(dup.code, API_ERRORS.PROFILE_NAME_DUPLICATE)
  assert.equal(dup.message, 'taken')

  const degraded = fakeFetch(() => response(409, { ok: false, code: 'registry-unhealthy' }))
  const reg = await createApi({ fetchImpl: degraded, baseURI: 'http://x/' }).renameProfile({ id: 'work', name: 'x', baseRevision: 1 })
  assert.equal(reg.code, API_ERRORS.REGISTRY_UNHEALTHY)

  const stale = fakeFetch(() =>
    response(409, { ok: false, code: 'preview-stale', activeId: 'default', activeRevision: 3, registryRevision: 8 }),
  )
  const preview = await createApi({ fetchImpl: stale, baseURI: 'http://x/' }).activateProfile({ id: 'work', previewToken: 'old' })
  assert.equal(preview.code, API_ERRORS.PREVIEW_STALE)
  assert.equal(preview.activeId, 'default')
  assert.equal(preview.activeRevision, 3)
  assert.equal(preview.registryRevision, 8)
})

test('profile network failure classifies without throwing', async () => {
  const fetchImpl = fakeFetch(() => {
    throw new Error('ECONNREFUSED')
  })
  const result = await createApi({ fetchImpl, baseURI: 'http://x/' }).listProfiles()
  assert.equal(result.ok, false)
  assert.equal(result.code, API_ERRORS.NETWORK)
  assert.equal(result.profilesAvailable, undefined)
})

// ---------------------------------------------------------------------------
// Smart organize routes (spec §3.15)
// ---------------------------------------------------------------------------
test('organizeStatus GETs the probe and preserves model/counts/reason', async () => {
  const fetchImpl = fakeFetch((url) => {
    assert.equal(url, 'http://x/dsh-session-grove/organize/status')
    return response(200, {
      ok: true,
      enabled: true,
      available: true,
      reason: null,
      model: { provider: 'deepseek', model: 'chat' },
      counts: { eligibleTotal: 4, candidates: 3, empty: 1, unverified: 0, running: 1, groups: 2 },
    })
  })
  const api = createApi({ fetchImpl, baseURI: 'http://x/' })
  const result = await api.organizeStatus()
  assert.equal(result.ok, true)
  assert.equal(result.enabled, true)
  assert.equal(result.available, true)
  assert.deepEqual(result.model, { provider: 'deepseek', model: 'chat' })
  assert.equal(result.counts.candidates, 3)
  assert.match(fetchImpl.calls[0].url, new RegExp(ORGANIZE_STATUS_PATH))
  assert.equal(fetchImpl.calls[0].init.method, 'GET')
})

test('organizeStatus 403 keeps organize-disabled and unavailable reasons', async () => {
  const disabled = fakeFetch(() => response(403, { ok: false, code: 'organize-disabled', message: 'off' }))
  const disabledResult = await createApi({ fetchImpl: disabled, baseURI: 'http://x/' }).organizeStatus()
  assert.equal(disabledResult.ok, false)
  assert.equal(disabledResult.code, API_ERRORS.ORGANIZE_DISABLED)

  const unavailable = fakeFetch(() =>
    response(200, { ok: true, enabled: true, available: false, reason: 'no-registry', model: null, counts: null }),
  )
  const unavailableResult = await createApi({ fetchImpl: unavailable, baseURI: 'http://x/' }).organizeStatus()
  assert.equal(unavailableResult.ok, true)
  assert.equal(unavailableResult.available, false)
  assert.equal(unavailableResult.reason, 'no-registry')
  assert.equal(unavailableResult.counts, null)
})

test('organizeStatus on an old host is a non-JSON 404 without crashing', async () => {
  const fetchImpl = fakeFetch(() => response(404, undefined, 'text/html'))
  const result = await createApi({ fetchImpl, baseURI: 'http://x/' }).organizeStatus()
  assert.equal(result.ok, false)
  assert.equal(result.code, API_ERRORS.NOT_JSON)
})

const protocol = 'background-v2'
const priced = {
  ok: true, protocol,
  estimate: { calls: 1, inputTokens: 100, outputTokens: 20, totalTokens: 120, timeMs: 3000 },
  counts: { eligibleTotal: 2, candidates: 1, empty: 1, unverified: 0, groups: 0 },
  admission: { token: 'ticket', expiresAt: 100, hostEpoch: 'host' },
}
const mutation = { profileId: 'default', runId: 'r1', hostEpoch: 'host', planId: 'plan-1' }
const attempt = { ...mutation, attemptId: 'try-1', draftRevision: 2, applyRevision: 3, baseRevision: 5 }
const edits = { groups: null, items: [] }
const snapshot = (input, extra = {}) => ({
  profileId: input.profileId, runId: input.runId, hostEpoch: 'host',
  state: 'queued', stage: 'accepted', seq: 1, updatedAt: 50, expiresAt: null, usage: null, error: null,
  progress: { total: null, processed: 0, succeeded: 0, skipped: 0, retrying: 0, counts: {} },
  ...extra,
})
const ready = (input) => snapshot(input, { state: 'ready', stage: 'preview', draftRevision: 0, applyRevision: 0 })
const previewGroup = { ref: 'proposal-1', name: 'Topic', parentId: null }
const previewItem = {
  sessionId: 's1', title: null, updatedAt: null, current: false, running: false, confidence: 'high',
  selected: true, pending: false, target: { kind: 'new', ref: previewGroup.ref }, warnings: [],
}
const preview = (input, run = ready(input)) => ({
  ok: true, protocol, runId: input.runId, planId: 'plan-1', run, editable: run.state === 'ready',
  snapshot: { profileId: input.profileId, docRevision: 5, capturedAt: 10, mode: 'quick', logic: { preset: '', custom: false } },
  items: [previewItem], groups: [previewGroup], warnings: [{ code: 'merged-chunk', ref: previewGroup.ref, sessionId: 's1' }],
  estimate: priced.estimate, usage: { calls: 1, inputTokens: 100, outputTokens: null, totalTokens: null, completeness: 'partial' },
  draftRevision: run.draftRevision, applyRevision: run.applyRevision, edits,
})
const receipt = {
  profileId: attempt.profileId, runId: attempt.runId, planId: attempt.planId, attemptId: attempt.attemptId,
  draftRevision: attempt.draftRevision, baseRevision: attempt.baseRevision, afterRevision: 6, baselineDigest: 'a'.repeat(64),
  applied: [{ sessionId: 's1', groupId: 'new', title: 'Moved' }],
  skipped: [{ sessionId: 's2', reason: 'titleChanged', title: 'Skipped' }],
}
const success = { ok: true, protocol, runId: attempt.runId, receipt }

test('organizeEstimate posts the documented body and returns estimate+counts', async () => {
  const fetchImpl = fakeFetch((url, init) => {
    assert.equal(url, 'http://x/dsh-session-grove/organize/estimate')
    const payload = JSON.parse(init.body)
    assert.deepEqual(payload, {
      protocol,
      profileId: 'default',
      mode: 'quick',
      logic: { preset: 'topic', text: '' },
      updatedAtById: { s1: 10 },
      currentSessionId: 's1',
    })
    return response(200, priced)
  })
  const api = createApi({ fetchImpl, baseURI: 'http://x/' })
  const result = await api.organizeEstimate({
    profileId: 'default',
    mode: 'quick',
    logic: { preset: 'topic', text: '' },
    updatedAtById: { s1: 10 },
    currentSessionId: 's1',
  })
  assert.equal(result.ok, true)
  assert.equal(result.estimate.totalTokens, 120)
  assert.equal(result.counts.candidates, 1)
  assert.match(fetchImpl.calls[0].url, new RegExp(ORGANIZE_ESTIMATE_PATH))
  assert.equal(fetchImpl.calls[0].init.method, 'POST')
})

test('background lifecycle uses distinct routes, a whitelisted start and no legacy fallback', async () => {
  const base = 'http://x/dsh-session-grove/organize'
  const input = { profileId: 'a & b', runId: 'id-1', ticket: 'ticket', confirmDeep: true, allowOverLimit: false }
  const responses = [response(200, priced),
    response(202, { ok: true, protocol, run: snapshot(input) }),
    response(200, { ok: true, protocol, run: null }),
    response(404, { ok: false, code: 'organize-run-not-found', message: 'organize-run-not-found', admissionState: 'closed' }),
    response(200, preview(input)),
    response(200, { ok: true, protocol, run: snapshot(input, { state: 'closed', stage: 'preview', seq: 5, draftRevision: 0, applyRevision: 0 }) })]
  const fetchImpl = fakeFetch(() => responses.shift())
  const api = createApi({ fetchImpl, baseURI: 'http://x/' })
  assert.equal((await api.organizeEstimate({ profileId: input.profileId, runId: input.runId, protocol: 'background-v1' })).admission.token, 'ticket')
  assert.equal(typeof api.organizeStart, 'function')
  assert.equal((await api.organizeStart({ ...input, modelSelection: { model: 'do not override' } })).status, 202)
  assert.equal((await api.organizeRunStatus({ profileId: input.profileId })).run, null)
  assert.equal((await api.organizeRunStatus(input)).code, 'organize-run-not-found')
  assert.equal((await api.organizeRunResult(input)).planId, 'plan-1')
  assert.equal((await api.organizeStop({
    ...input, hostEpoch: 'host', action: 'release', planId: 'plan-1', draftRevision: 0, applyRevision: 0, expectedState: 'ready',
  })).run.state, 'closed')
  assert.deepEqual(fetchImpl.calls.map(({ url, init }) => [url, init.method, init.body === undefined ? null : JSON.parse(init.body)]), [
    [`${base}/estimate`, 'POST', { protocol, profileId: 'a & b', runId: 'id-1' }],
    [`${base}/run/start`, 'POST', { protocol, ...input }],
    [`${base}/run/status?protocol=background-v2&profileId=a+%26+b`, 'GET', null],
    [`${base}/run/status?protocol=background-v2&profileId=a+%26+b&runId=id-1`, 'GET', null],
    [`${base}/run/result?protocol=background-v2&profileId=a+%26+b&runId=id-1`, 'GET', null],
    [`${base}/cancel`, 'POST', {
      protocol, profileId: 'a & b', runId: 'id-1', hostEpoch: 'host', action: 'release',
      planId: 'plan-1', draftRevision: 0, applyRevision: 0, expectedState: 'ready',
    }],
  ])
})

test('review fix: lifecycle lookup forwards AbortSignal and does not accept authority from opaque media', async () => {
  const controller = new AbortController()
  const fetchImpl = fakeFetch((_, init) => {
    if (init.method === 'POST') return response(409, { ok: false, code: 'organize-run-busy' }, 'text/html')
    return new Promise((_, reject) => {
      assert.equal(init.signal, controller.signal)
      init.signal?.addEventListener('abort', () => reject(init.signal.reason), { once: true })
    })
  })
  const api = createApi({ fetchImpl, baseURI: 'http://x/' })
  const lookup = api.organizeRunStatus({ profileId: 'default', runId: 'a-run' }, { signal: controller.signal })
  controller.abort()
  assert.equal((await lookup).code, 'network')
  assert.deepEqual(await api.organizeStart({ profileId: 'default', runId: 'a-run', ticket: 'secret' }), {
    ok: false, status: 409, code: 'not-json',
  })
})

test('T5 round 2: actual result fetch receives abort and only named 404 projects admission evidence', async () => {
  const controller = new AbortController()
  let requestSignal
  let media = 'application/json'
  let state = 'accepting'
  let message = 'organize-run-not-found'
  let extra = {}
  const fetchImpl = fakeFetch((url, init) => {
    if (url.includes('/result?')) {
      requestSignal = init.signal
      if (!requestSignal) return response(200, { ok: true })
      return new Promise((_, reject) => requestSignal.addEventListener('abort', () => reject(requestSignal.reason), { once: true }))
    }
    return response(404, { ok: false, code: 'organize-run-not-found', message, admissionState: state, ...extra }, media)
  })
  const api = createApi({ fetchImpl, baseURI: 'http://x/' })
  const input = { profileId: 'default', runId: 'r1' }
  assert.equal((await api.organizeRunStatus(input)).admissionState, 'accepting')
  for (const stateValue of ['unconsumed', 'closed']) {
    state = stateValue
    assert.equal((await api.organizeRunStatus(input)).admissionState, stateValue)
  }
  for (const fields of [{ protocol: 'background-v1' }, { receipt }, { ticket: 'must-not-cross' }]) {
    extra = fields
    assert.deepEqual(await api.organizeRunStatus(input), { ok: false, status: 404, code: 'organize-run-not-found', message })
  }
  extra = {}
  assert.equal((await api.organizeRunStatus({ profileId: 'default' })).admissionState, undefined)
  state = 'invalid'
  assert.equal((await api.organizeRunStatus(input)).admissionState, undefined)
  state = 'closed'
  message = undefined
  assert.equal((await api.organizeRunStatus(input)).admissionState, undefined)
  message = 'organize-run-not-found'
  media = 'text/html'
  assert.equal((await api.organizeRunStatus(input)).admissionState, undefined)
  const result = api.organizeRunResult(input, { signal: controller.signal })
  controller.abort()
  assert.equal(requestSignal, controller.signal)
  assert.equal((await result).code, 'network')
})

test('organizeApply sends only the bound attempt and gives the same named receipt as Result', async () => {
  const fetchImpl = fakeFetch(() => response(200, success))
  const api = createApi({ fetchImpl, baseURI: 'http://x/' })
  const result = await api.organizeApply({ ...attempt, groups: [], assignments: [], allowChanged: [] })
  assert.deepEqual(result, { ...success, status: 200 })
  assert.equal(result.receipt.applied[0].title, 'Moved')
  assert.equal(result.receipt.skipped[0].title, 'Skipped')
  assert.deepEqual(await api.organizeRunResult(mutation), result)
  await api.organizeApply(attempt)
  assert.match(fetchImpl.calls[0].url, new RegExp(ORGANIZE_APPLY_PATH))
  assert.deepEqual(JSON.parse(fetchImpl.calls[0].init.body), { protocol, ...attempt })
  assert.equal(fetchImpl.calls[0].init.body, fetchImpl.calls[2].init.body)
})

test('organizeDraft preserves revision zero and sends distinct retryReady bytes', async () => {
  const run = ready(mutation)
  let raw = response(200, { ok: true, draftRevision: 0, edits })
  const fetchImpl = fakeFetch(() => raw)
  const api = createApi({ fetchImpl, baseURI: 'http://x/' })
  const saved = { ...mutation, draftRevision: 0, edits }
  assert.equal((await api.organizeDraft(saved)).draftRevision, 0)
  raw = response(200, { ok: true, draftRevision: 0, edits, run })
  const retry = { ...mutation, action: 'retryReady' }
  assert.deepEqual((await api.organizeDraft({ ...saved, ...retry })).run, run)
  assert.deepEqual(fetchImpl.calls.map(({ url, init }) => [new URL(url).pathname, JSON.parse(init.body)]), [
    ['/dsh-session-grove/organize/run/draft', { protocol, ...saved }],
    ['/dsh-session-grove/organize/run/draft', { protocol, ...retry }],
  ])
  for (const replacement of [{ draftRevision: -1 }, { draftRevision: 1 }, { run: { ...run, hostEpoch: 'old' } },
    { run: { ...run, state: 'apply-unknown' } }, { edits: { groups: [], items: [{}] } }]) {
    raw = response(200, { ok: true, draftRevision: 0, edits, run, ...replacement })
    assert.equal((await api.organizeDraft(retry)).ok, false)
  }
  raw = response(409, { ok: false, message: 'conflict', code: 'organize-draft-conflict', draftRevision: 8 })
  assert.equal((await api.organizeDraft(saved)).draftRevision, 8)
  raw = response(503, { ok: false, message: 'unsaved', code: 'organize-preview-unsaved' })
  assert.equal((await api.organizeDraft(retry)).code, 'organize-preview-unsaved')
})

test('organizeDraft acknowledges the exact JSON edits at the same or a later revision', async () => {
  const row = {
    sessionId: 's1', target: { kind: 'new', ref: previewGroup.ref },
    selected: true, skipped: false, wasSelected: false, allowed: false,
  }
  const second = { ...row, sessionId: 's2', target: { kind: 'existing', id: 'g1' } }
  const otherGroup = { ref: 'proposal-2', name: 'Other', parentId: 'g1' }
  const sent = { groups: [{ ...previewGroup, name: 'Work   items' }, otherGroup], items: [row, second] }
  const same = {
    items: [{ ...row, target: { ref: previewGroup.ref, kind: 'new' } }, second],
    groups: [{ parentId: null, name: 'Work   items', ref: previewGroup.ref }, otherGroup],
  }
  let reply
  const api = createApi({ baseURI: 'http://x/', fetchImpl: fakeFetch(() => reply) })
  const save = { ...mutation, draftRevision: 3, edits: sent }
  for (const revision of [3, 8]) {
    const ack = { ok: true, draftRevision: revision, edits: same }
    reply = response(200, ack)
    assert.deepEqual(await api.organizeDraft(save), { ...ack, status: 200 })
  }
  for (const [revision, different] of [
    [3, { ...same, groups: [{ ...same.groups[0], name: 'Work items' }, otherGroup] }],
    [8, { ...same, groups: [{ ...same.groups[0], name: 'Work items' }, otherGroup] }],
    [3, { ...same, items: [row, { ...second, allowed: true }] }],
    [8, { ...same, items: [row, { ...second, target: { kind: 'new', ref: previewGroup.ref } }] }],
    [8, { ...same, items: [second, row] }],
    [8, { ...same, groups: [otherGroup, same.groups[0]] }],
    [8, { ...same, groups: [{ ...same.groups[0], name: 'Unrelated' }, otherGroup] }],
    [8, { ...same, groups: [{ ...same.groups[0], parentId: 'g1' }, otherGroup] }],
    [8, { groups: null, items: same.items }],
    [2, same],
  ]) {
    reply = response(200, { ok: true, draftRevision: revision, edits: different })
    assert.deepEqual(await api.organizeDraft(save), { ok: false, status: 200, code: 'not-json' })
  }
  reply = response(200, { ok: true, draftRevision: 8, edits: { groups: [], items: [] } })
  assert.equal((await api.organizeDraft({ ...save, edits })).ok, false, 'inherit and explicit empty groups differ')
})

test('organizeDraft checks the serialized submission when caller editing continues in flight', async () => {
  let complete
  const fetchImpl = fakeFetch(() => new Promise((resolve) => { complete = resolve }))
  const api = createApi({ baseURI: 'http://x/', fetchImpl })
  const sent = { groups: [{ ...previewGroup }], items: [] }
  const saving = api.organizeDraft({ ...mutation, draftRevision: 3, edits: sent })
  sent.groups[0].name = 'Later local edit'
  assert.equal(JSON.parse(fetchImpl.calls[0].init.body).edits.groups[0].name, 'Topic')
  complete(response(200, { ok: true, draftRevision: 4, edits: sent }))
  assert.deepEqual(await saving, { ok: false, status: 200, code: 'not-json' })

  const savingAgain = api.organizeDraft({ ...mutation, draftRevision: 3, edits: sent })
  sent.groups[0].name = 'Another local edit'
  complete(response(200, { ok: true, draftRevision: 4, edits: { groups: [{ ...previewGroup, name: 'Later local edit' }], items: [] } }))
  assert.equal((await savingAgain).ok, true)
})

test('Result requires the cleaned H preview fields, valid rows, and consistent edit authority', async () => {
  let raw
  const api = createApi({ baseURI: 'http://x/', fetchImpl: fakeFetch(() => raw) })
  const valid = preview(mutation)
  const unknown = { state: 'apply-unknown', attemptId: 'try-1', applyOutcome: 'unknown' }
  const unsaved = { ...preview(mutation, { ...ready(mutation), state: 'preview-unsaved', draftRevision: null }),
    code: 'organize-preview-unsaved' }
  const clearedTarget = { groups: [], items: [{
    sessionId: previewItem.sessionId, target: null, selected: false, skipped: false, wasSelected: false, allowed: false,
  }] }
  for (const body of [valid, { ...valid, editable: false, code: 'organize-stale', docRevision: 8 }, unsaved,
    preview(mutation, { ...ready(mutation), ...unknown }), { ...valid, usage: null },
    { ...valid, edits: clearedTarget }]) {
    raw = response(200, body)
    assert.deepEqual(await api.organizeRunResult(mutation), { ...body, status: 200 })
  }
  for (const body of [
    { ...valid, items: [null] },
    { ...valid, items: [{ ...previewItem, title: undefined }] },
    { ...valid, items: [{ ...previewItem, updatedAt: -1 }] },
    { ...valid, items: [{ ...previewItem, pending: 'false' }] },
    { ...valid, items: [{ ...previewItem, confidence: 'certain' }] },
    { ...valid, items: [{ ...previewItem, target: { kind: 'new', ref: 'absent' } }] },
    { ...valid, items: [{ ...previewItem, warnings: ['invalid-target'] }] },
    { ...valid, items: [previewItem, previewItem] },
    { ...valid, groups: [null] },
    { ...valid, groups: [{ ...previewGroup, parentId: undefined }] },
    { ...valid, groups: [previewGroup, previewGroup] },
    { ...valid, warnings: [null] },
    { ...valid, warnings: [{ code: 'unrecognized' }] },
    { ...valid, warnings: [{ code: 'invalid-target', sessionId: 'absent' }] },
    { ...valid, warnings: [{ code: 'invalid-target', ref: 'absent' }] },
    { ...valid, warnings: [{ code: 'invalid-target', message: 'unexpected field' }] },
    { ...valid, snapshot: { ...valid.snapshot, capturedAt: undefined } },
    { ...valid, snapshot: { ...valid.snapshot, mode: 'fast' } },
    { ...valid, snapshot: { ...valid.snapshot, logic: { preset: 'topic' } } },
    { ...valid, estimate: undefined },
    { ...valid, estimate: { ...valid.estimate, timeMs: -1 } },
    { ...valid, usage: undefined },
    { ...valid, usage: { ...valid.usage, completeness: 'invalid' } },
    { ...valid, edits: { groups: [], items: [] } },
    { ...valid, edits: { groups: null, items: [{
      sessionId: 'absent', target: null, selected: false, skipped: false, wasSelected: false, allowed: false,
    }] } },
    { ...valid, editable: false },
    { ...valid, docRevision: 8 },
    { ...unsaved, code: undefined },
  ]) {
    raw = response(200, body)
    assert.deepEqual(await api.organizeRunResult(mutation), { ok: false, status: 200, code: 'not-json' }, JSON.stringify(body))
  }
})

test('lifecycle rejects legacy and mismatched v2 success replies', async () => {
  const queued = snapshot(mutation)
  let raw
  const api = createApi({ fetchImpl: fakeFetch(() => raw), baseURI: 'http://x/' })
  for (const [call, badReplies] of [
    [() => api.organizeEstimate(mutation), [
      response(200, { ...priced, protocol: 'background-v1' }),
      response(200, { ...priced, admission: { ...priced.admission, hostEpoch: null } }),
    ]],
    [() => api.organizeStart(mutation), [
      response(202, { ok: true, run: queued }),
      response(200, { ok: true, protocol, run: queued }),
      response(202, { ok: true, protocol, run: { ...queued, hostEpoch: 'old' } }),
      response(202, { ok: true, protocol, run: { ...queued, profileId: 'other' } }),
    ]],
    [() => api.organizeRunStatus(mutation), [
      response(200, { ok: true, protocol, run: null }),
      response(200, { ok: true, protocol, run: { ...queued, runId: 'other' } }),
    ]],
    [() => api.organizeStop({ ...mutation, action: 'cancel' }), [
      response(200, { ok: true, protocol, run: { ...queued, state: 'cancelled', hostEpoch: 'old' } }),
      response(200, { ok: true, protocol, run: queued }),
    ]],
    [() => api.organizeStop({ ...mutation, action: 'release', expectedState: 'ready', draftRevision: 0, applyRevision: 2 }), [
      response(200, { ok: true, protocol, run: snapshot(mutation, { state: 'closed', draftRevision: 0, applyRevision: 3 }) }),
      response(200, { ok: true, protocol, run: snapshot(mutation, { state: 'closed', draftRevision: null, applyRevision: 2 }) }),
    ]],
    [() => api.organizeRunResult(mutation), [
      response(200, { ...preview(mutation), draftRevision: 1 }),
      response(200, { ...preview(mutation), snapshot: { profileId: 'elsewhere', docRevision: 5 } }),
      response(200, { ...success, runId: 'another-run' }),
    ]],
    [() => api.organizeApply(attempt), [
      response(200, { ok: true, doc }),
      response(200, { ...success, doc }),
      response(200, { ...success, receipt: { ...receipt, attemptId: 'another-attempt' } }),
      response(200, { ...success, receipt: { ...receipt, draftRevision: 1 } }),
      response(200, { ...success, receipt: { ...receipt, baselineDigest: 'UNKNOWN' } }),
      response(200, { ...success, receipt: { ...receipt, afterRevision: 8 } }),
      response(200, { ...success, receipt: { ...receipt, skipped: [{ sessionId: 's2', reason: 'titleChanged' }] } }),
      response(202, { ok: true, protocol, run: queued }),
    ]],
  ]) {
    for (const bad of badReplies) {
      raw = bad
      const reply = await call()
      assert.equal(reply.ok, false)
      assert.equal(reply.receipt, undefined)
      assert.equal(reply.doc, undefined)
    }
  }
  raw = response(409, { ok: false, code: 'organize-client-refresh-required', message: 'organize-client-refresh-required' })
  assert.equal((await api.organizeRunStatus(mutation)).code, 'organize-client-refresh-required')
  raw = response(202, { ok: true, protocol, run: snapshot(attempt, {
    state: 'applying', applyOutcome: 'applying', attemptId: attempt.attemptId,
    draftRevision: attempt.draftRevision, applyRevision: attempt.applyRevision,
  }) })
  assert.equal((await api.organizeApply(attempt)).run.state, 'applying')
})

test('Apply and Result receipts require a complete success envelope without contradictory authority', async () => {
  let raw
  const api = createApi({ baseURI: 'http://x/', fetchImpl: fakeFetch(() => raw) })
  for (const fields of [
    { applyOutcome: 'rejected', attemptId: attempt.attemptId, applyRevision: attempt.applyRevision + 1 },
    { status: 200 },
  ]) {
    raw = response(200, { ...success, ...fields })
    const invalid = { ok: false, status: 200, code: 'not-json' }
    assert.deepEqual(await api.organizeApply(attempt), invalid)
    assert.deepEqual(await api.organizeRunResult(mutation), invalid)
  }
  const pending = { ok: true, protocol, run: snapshot(attempt, {
    state: 'applying', applyOutcome: 'applying', attemptId: attempt.attemptId,
    draftRevision: attempt.draftRevision, applyRevision: attempt.applyRevision,
  }) }
  raw = response(202, { ...pending, applyOutcome: 'rejected' })
  assert.deepEqual(await api.organizeApply(attempt), { ok: false, status: 202, code: 'not-json' })
})

test('lifecycle successes require the endpoint envelope even when its primary fields match', async () => {
  let raw
  const api = createApi({ baseURI: 'http://x/', fetchImpl: fakeFetch(() => raw) })
  const discovery = { profileId: mutation.profileId }
  const run = snapshot(mutation)
  const envelope = { ok: true, protocol, run }
  const cancelled = { ...envelope, run: { ...run, state: 'cancelled' } }
  const discoveryEmpty = { ...envelope, run: null }
  for (const [name, status, body, call] of [
    ['unnamed empty Status', 200, discoveryEmpty, () => api.organizeRunStatus(discovery)],
    ['unnamed active Status', 200, envelope, () => api.organizeRunStatus(discovery)],
    ['named Status', 200, envelope, () => api.organizeRunStatus(mutation)],
    ['Start replay in ready', 202, { ...envelope, run: ready(mutation) }, () => api.organizeStart(mutation)],
    ['Cancel', 200, cancelled, () => api.organizeStop({ ...mutation, action: 'cancel' })],
    ['Release', 200, { ...envelope, run: { ...ready(mutation), state: 'closed' } }, () =>
      api.organizeStop({ ...mutation, action: 'release', expectedState: 'ready', draftRevision: 0, applyRevision: 0 })],
    ['Estimate', 200, priced, () => api.organizeEstimate(mutation)],
  ]) {
    raw = response(status, body)
    assert.deepEqual(await call(), { ...body, status }, name)
    for (const extra of [{ receipt }, { admissionState: 'closed' }, { status }, { code: 'organize-run-not-found' }]) {
      raw = response(status, { ...body, ...extra })
      assert.deepEqual(await call(), { ok: false, status, code: 'not-json' }, `${name} with ${Object.keys(extra)[0]}`)
    }
  }
  for (const [expectedState, draftRevision, applyOutcome] of [
    ['ready', 0, 'rejected'], ['preview-unsaved', null, undefined], ['apply-unknown', 0, 'unknown'],
  ]) {
    const input = { ...mutation, action: 'release', expectedState, draftRevision, applyRevision: 1 }
    const closed = { ...ready(mutation), state: 'closed', draftRevision, applyRevision: 1,
      ...(applyOutcome ? { applyOutcome, attemptId: attempt.attemptId } : {}) }
    raw = response(200, { ...envelope, run: closed })
    assert.deepEqual((await api.organizeStop(input)).run, closed)
    raw = response(200, { ...envelope, run: { ...closed, applyOutcome: 'success', attemptId: attempt.attemptId } })
    assert.deepEqual(await api.organizeStop(input), { ok: false, status: 200, code: 'not-json' })
  }
})

test('Stop rejections keep the generic error when the body or HTTP status is contradictory', async () => {
  let raw
  const api = createApi({ baseURI: 'http://x/', fetchImpl: fakeFetch(() => raw) })
  const stop = { ...mutation, action: 'release', expectedState: 'ready', draftRevision: 0, applyRevision: 0 }
  const conflict = { ok: false, code: 'organize-run-conflict', message: 'organize-run-conflict' }
  raw = response(409, conflict)
  assert.deepEqual(await api.organizeStop(stop), { ...conflict, status: 409, stopRejected: true })
  for (const extra of [{ protocol: 'background-v1', receipt }, { receipt }, { protocol }, { run: ready(mutation) },
    { admissionState: 'closed' }, { reason: 'body' }, { status: 409 }]) {
    raw = response(409, { ...conflict, ...extra })
    assert.equal((await api.organizeStop(stop)).stopRejected, undefined, JSON.stringify(extra))
    assert.equal((await api.organizeStop(stop)).code, conflict.code)
  }
  raw = response(422, conflict)
  assert.deepEqual(await api.organizeStop(stop), { ...conflict, status: 422 })
  for (const [status, code, message, reason] of [
    [400, 'bad-request', 'body is not valid JSON'],
    [413, 'payload-too-large', 'request body is too large'],
    [415, 'unsupported-media-type', 'content-type must be application/json'],
    [422, 'organize-invalid', 'unexpected or missing stop fields', 'body'],
    [422, 'organize-invalid', 'cancel identities are mutually exclusive', 'body'],
    [404, 'organize-run-not-found', 'organize-run-not-found'],
    [409, 'organize-client-refresh-required', 'organize-client-refresh-required'],
    [503, 'fence-unavailable', 'connection.requestRejection is unavailable; refusing to serve group routes'],
  ]) {
    const error = { ok: false, code, message, ...(reason ? { reason } : {}) }
    raw = response(status, error)
    assert.deepEqual(await api.organizeStop(stop), { ...error, status, stopRejected: true })
  }
  raw = response(409, { ...conflict, code: 'organize-stale', docRevision: 5 })
  assert.deepEqual(await api.organizeStop(stop), {
    ok: false, code: 'organize-stale', status: 409, message: conflict.message, docRevision: 5,
  })
})

test('only an exact Draft conflict carries a current revision', async () => {
  let raw
  const api = createApi({ baseURI: 'http://x/', fetchImpl: fakeFetch(() => raw) })
  const save = { ...mutation, draftRevision: 0, edits }
  const conflict = { ok: false, code: 'organize-draft-conflict', message: 'organize-draft-conflict' }
  raw = response(409, { ...conflict, draftRevision: 1 })
  assert.deepEqual(await api.organizeDraft(save), { ...conflict, status: 409, draftRevision: 1 })
  for (const [status, extra] of [[422, {}], [409, { receipt }], [409, { protocol: 'background-v1' }]]) {
    raw = response(status, { ...conflict, draftRevision: 1, ...extra })
    assert.deepEqual(await api.organizeDraft(save), { ...conflict, status })
  }
})

test('the old host query and estimate protocol rejections reach the existing refresh hint', async () => {
  let raw
  const api = createApi({ baseURI: 'http://x/', fetchImpl: fakeFetch(() => raw) })
  const invalid = { ok: false, code: 'organize-invalid' }
  const query = { ...invalid, reason: 'query', message: 'unexpected or duplicate query field' }
  const estimate = { ...invalid, reason: 'protocol', message: 'unsupported organize protocol' }
  raw = response(422, query)
  assert.equal((await api.organizeRunStatus({ profileId: mutation.profileId })).code, API_ERRORS.ORGANIZE_CLIENT_REFRESH_REQUIRED)
  assert.equal((await api.organizeRunStatus(mutation)).code, API_ERRORS.ORGANIZE_CLIENT_REFRESH_REQUIRED)
  assert.equal((await api.organizeRunResult(mutation)).code, API_ERRORS.ORGANIZE_CLIENT_REFRESH_REQUIRED)
  assert.equal((await api.organizeApply(attempt)).code, invalid.code)
  raw = response(422, estimate)
  assert.equal((await api.organizeEstimate({ ...mutation, mode: 'quick' })).code, API_ERRORS.ORGANIZE_CLIENT_REFRESH_REQUIRED)
  assert.equal((await api.organizeRunStatus(mutation)).code, invalid.code)
  raw = response(422, { ...query, message: 'invalid query' })
  assert.equal((await api.organizeRunStatus(mutation)).code, invalid.code)
  raw = response(422, { ...estimate, reason: 'logic' })
  assert.equal((await api.organizeEstimate({ ...mutation, mode: 'quick' })).code, invalid.code)
  raw = response(422, { ...query, protocol: 'background-v2' })
  assert.equal((await api.organizeRunStatus(mutation)).code, invalid.code)
})

test('only authenticated structured attempt outcomes can settle the pending Apply', async () => {
  let raw
  const api = createApi({ baseURI: 'http://x/', fetchImpl: fakeFetch(() => raw) })
  const rejection = { ok: false, code: 'organize-stale', message: 'stale', reason: 'doc', docRevision: 8,
    draftRevision: 2, attemptId: attempt.attemptId, applyOutcome: 'rejected', applyRevision: 4, settling: true }
  raw = response(409, rejection)
  assert.deepEqual(await api.organizeApply(attempt), { ...rejection, status: 409 })
  for (const replacement of [{ attemptId: 'prior' }, { applyRevision: 3 }, { applyRevision: 5 },
    { applyOutcome: 'success' }, { settling: 'false' }, { message: undefined }]) {
    raw = response(409, { ...rejection, ...replacement })
    const reply = await api.organizeApply(attempt)
    assert.equal(reply.applyOutcome, undefined)
    assert.equal(reply.attemptId, undefined)
    assert.equal(reply.applyRevision, undefined)
    assert.equal(reply.settling, undefined)
  }
  const unknown = { ok: false, code: 'organize-apply-unknown', message: 'unknown',
    attemptId: attempt.attemptId, applyOutcome: 'unknown', applyRevision: 3 }
  raw = response(409, unknown)
  assert.deepEqual(await api.organizeApply(attempt), { ...unknown, status: 409 })
  for (const extra of [{ draftRevision: -1 }, { docRevision: -1 }, { settling: true }, { protocol: 'background-v1' }]) {
    raw = response(409, { ...unknown, ...extra })
    assert.deepEqual(await api.organizeApply(attempt), { ok: false, status: 409, code: unknown.code, message: unknown.message })
  }
  raw = response(409, rejection, 'text/html')
  assert.equal((await api.organizeApply(attempt)).applyOutcome, undefined)
  raw = response(409, { ...unknown, code: 'organize-run-conflict' })
  assert.equal((await api.organizeApply(attempt)).applyOutcome, undefined)
  const stop = { ...mutation, action: 'release', expectedState: 'preview-unsaved', draftRevision: null, applyRevision: 0 }
  const stopRejected = { ok: false, code: 'organize-run-conflict', message: 'organize-run-conflict' }
  raw = response(409, stopRejected)
  assert.equal((await api.organizeStop(stop)).stopRejected, true)
  raw = response(409, stopRejected, 'text/html')
  assert.equal((await api.organizeStop(stop)).stopRejected, undefined)
  raw = response(503, { ok: false, code: 'organize-run-io', message: 'organize-run-io' })
  assert.equal((await api.organizeStop(stop)).stopRejected, undefined)
})

test('only H Apply rejection code and status pairs carry a settled attempt', async () => {
  let raw
  const api = createApi({ baseURI: 'http://x/', fetchImpl: fakeFetch(() => raw) })
  const outcome = { ok: false, attemptId: attempt.attemptId, applyOutcome: 'rejected', applyRevision: 4 }
  for (const [status, code, details] of [
    [409, 'organize-stale', { docRevision: 8 }],
    [409, 'organize-draft-conflict', { draftRevision: 6 }],
    [409, 'organize-unavailable', { reason: 'profile-unavailable' }],
    [422, 'organize-invalid', { reason: 'archive', settling: true }],
    [403, 'organize-disabled', {}],
    [503, 'organize-run-io', {}],
  ]) {
    const body = { ...outcome, code, message: code, ...details }
    raw = response(status, body)
    assert.deepEqual(await api.organizeApply(attempt), { ...body, status })
  }
  for (const [status, code, details] of [
    [409, 'organize-run-conflict', {}],
    [409, 'organize-client-refresh-required', {}],
    [409, 'organize-run-not-ready', {}],
    [404, 'organize-run-not-found', {}],
    [503, 'organize-run-recovery-invalid', {}],
    [502, 'organize-llm-failed', {}],
    [409, 'organize-invalid', {}],
    [422, 'organize-stale', {}],
    [503, 'organize-stale', {}],
    [409, 'organize-stale', { receipt }],
    [409, 'organize-stale', { draftRevision: -1 }],
  ]) {
    raw = response(status, { ...outcome, code, message: code, ...details })
    assert.deepEqual(await api.organizeApply(attempt), { ok: false, status, code, message: code })
  }
  raw = response(409, { ...outcome, code: 'organize-stale', message: 'organize-stale', draftRevision: 1 })
  assert.equal((await api.organizeApply(attempt)).applyOutcome, undefined)
  raw = response(409, { ...outcome, code: 'organize-stale', message: 'organize-stale' })
  assert.equal((await api.organizeApply({ ...attempt, baseRevision: -1 })).applyOutcome, undefined)
})

test('organizeApply stale and llm failures keep their codes and reason/docRevision', async () => {
  const stale = fakeFetch(() =>
    response(409, { ok: false, code: 'organize-stale', docRevision: 9, message: 'moved' }),
  )
  const staleResult = await createApi({ fetchImpl: stale, baseURI: 'http://x/' }).organizeApply({
    profileId: 'default',
    planId: 'p',
    baseRevision: 5,
    groups: [],
    assignments: [],
    allowChanged: [],
  })
  assert.equal(staleResult.ok, false)
  assert.equal(staleResult.code, API_ERRORS.ORGANIZE_STALE)
  assert.equal(staleResult.docRevision, 9)

  const failed = fakeFetch(() =>
    response(502, { ok: false, code: 'organize-llm-failed', reason: 'quota', message: 'quota' }),
  )
  const failedResult = await createApi({ fetchImpl: failed, baseURI: 'http://x/' }).organizeApply({
    profileId: 'default',
    planId: 'p',
    baseRevision: 5,
    groups: [],
    assignments: [],
    allowChanged: [],
  })
  assert.equal(failedResult.code, API_ERRORS.ORGANIZE_LLM_FAILED)
  assert.equal(failedResult.reason, 'quota')

  const expired = fakeFetch(() => response(409, { ok: false, code: 'organize-plan-expired', message: 'gone' }))
  const expiredResult = await createApi({ fetchImpl: expired, baseURI: 'http://x/' }).organizeApply({
    profileId: 'default',
    planId: 'p',
    baseRevision: 5,
    groups: [],
    assignments: [],
    allowChanged: [],
  })
  assert.equal(expiredResult.code, API_ERRORS.ORGANIZE_PLAN_EXPIRED)
})

test('the organize surface never exposes a signal route', () => {
  for (const path of [
    LOAD_PATH,
    COMMIT_PATH,
    ORGANIZE_STATUS_PATH,
    ORGANIZE_ESTIMATE_PATH,
    ORGANIZE_APPLY_PATH,
    ORGANIZE_CANCEL_PATH,
  ]) {
    assert.equal(path.includes('signal'), false)
  }
})

test('R6 Status accepts old snapshots and validates additive plan tokens on named and default GET', async () => {
  let raw
  const api = createApi({ fetchImpl: fakeFetch(() => raw), baseURI: 'http://x/' })
  for (const input of [mutation, { profileId: mutation.profileId }]) {
    for (const planId of [undefined, 'plan_A-9', 'a'.repeat(64), null, '', 'a'.repeat(65), 'A.B', 5]) {
      const value = ready(mutation)
      if (planId !== undefined) value.planId = planId
      raw = response(200, { ok: true, protocol, run: value })
      const reply = await api.organizeRunStatus(input)
      if (planId === undefined || planId === 'plan_A-9' || planId === 'a'.repeat(64)) {
        assert.deepEqual(reply.run, value)
      } else {
        assert.deepEqual(reply, { ok: false, status: 200, code: API_ERRORS.NOT_JSON })
      }
    }
  }
})

test('R6 Result and write acknowledgements can carry the additive plan token consistently', async () => {
  let raw
  const api = createApi({ fetchImpl: fakeFetch(() => raw), baseURI: 'http://x/' })
  const current = { ...ready(mutation), planId: mutation.planId }
  for (const planId of [undefined, mutation.planId, 'another-plan']) {
    const run = { ...current }
    if (planId === undefined) delete run.planId
    else run.planId = planId
    raw = response(200, preview(mutation, run))
    assert.equal((await api.organizeRunResult(mutation)).ok, planId !== 'another-plan')
    raw = response(200, { ok: true, protocol, run: { ...run, state: 'closed' } })
    assert.equal((await api.organizeStop({
      ...mutation, action: 'release', expectedState: 'ready', draftRevision: 0, applyRevision: 0,
    })).ok, planId !== 'another-plan')
    raw = response(200, { ok: true, run, draftRevision: 0, edits })
    assert.equal((await api.organizeDraft({ ...mutation, action: 'retryReady' })).ok, planId !== 'another-plan')
  }
})
