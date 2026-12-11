import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'

import { API_REV, createApiHandler } from '../lib/api.js'
import { acquireFileLock } from '../lib/lock.js'
import { removeDir, tempDir } from './helpers.mjs'

function makeRes() {
  return {
    status: 0,
    headers: {},
    body: '',
    writeHead(status, headers) {
      this.status = status
      this.headers = headers || {}
    },
    end(body) {
      this.body = String(body ?? '')
    },
  }
}

function makeReq({ method = 'GET', url = '/whalesong/api/status', headers = {}, body = '' } = {}) {
  const req = new EventEmitter()
  req.method = method
  req.url = url
  req.headers = headers
  setImmediate(() => {
    if (body) req.emit('data', Buffer.from(body))
    req.emit('end')
  })
  return req
}

function setup() {
  const calls = []
  const engine = {
    status: () => ({ ok: true, schema: 'test', initialized: true, protocol: { version: 'whalesong-memory/1.5' } }),
    readCards: () => ({ memory: { version: 1 }, persona: null, character: null }),
    promptInfo: (runtime = {}) => ({
      ok: true,
      initialized: true,
      verified: true,
      budget: 6000,
      length: 12,
      lines: 2,
      text: '第一行\n第二行',
      runtime,
    }),
    project: (input) => ({ ok: true, planId: 'sha256:plan-1', plan: { planId: 'sha256:plan-1' }, status: 'ready', text: '计划文本', input }),
    planById: (id) => (id === 'sha256:plan-1' ? { ok: true, plan: { planId: id } } : { ok: false, reason: 'plan_stale' }),
    servedPlanById: (id) => (id === 'sha256:plan-1' ? { ok: true, served: { planId: id, recordIds: ['mem_1'] } } : { ok: false, reason: 'not_found' }),
    recallById: (id, request) => ({ ok: id === 'mem_1', id, request }),
    recall: ({ query, limit, request }) => ({ ok: true, query, limit, request }),
    listPending: () => ({ ok: true, proposals: [{ proposalId: 'prop-1', state: 'new' }], writes: [{ id: 'pending-1', text: '候选' }] }),
    usageSummary: () => ({ ok: true, entries: 3, usedTokens: 120 }),
    listSubagentRecords: () => ({ ok: true, records: [{ id: 'mem_sub', text: '子代理记录', verifiedEvidence: 1 }] }),
    confirmWriteProposal: (id, options) => ({ ok: id === 'pending-1', action: options.action, queue: 'write' }),
    confirmProposal: (id, options) => ({ ok: id === 'prop-1', action: options.action, queue: 'ingest' }),
    writeCandidate: (input) => ({ ok: true, status: 'accepted', pending: { id: 'pending-2', partition: 'core' }, input }),
    reviseRecord: (input) => ({ ok: true, ...input }),
    retractRecord: (input) => ({ ok: true, ...input }),
    resolveConflict: (input) => ({ ok: true, ...input }),
    purgeRecord: (input) => ({ ok: true, ...input }),
    ingestSource: (input) => ({ ok: true, ...input }),
    recordConsultRound: (input) => ({
      ok: true,
      entry: {
        at: '2026-12-06T00:00:00.000Z',
        sessionId: input.childId ?? 'consult',
        planId: input.planId,
        tokens: input.tokens,
        transport: input.transport,
        status: input.status,
      },
    }),
    promoteToCore: (input) => ({ ok: true, ...input }),
    bridgeSay: (input) => ({ ok: true, pending: { id: 'pending-3' }, input }),
    noteBridgeCapture: (input) => ({ ok: true, ...input }),
    build: ({ force }) => {
      calls.push(Boolean(force))
      return { ok: true, built: true, force: Boolean(force), versions: { memory: 2 } }
    },
  }
  return { engine, calls, handler: createApiHandler({ engineFor: () => engine }) }
}

async function run(handler, options) {
  const req = makeReq(options)
  const res = makeRes()
  await handler(req, res)
  return { res, body: JSON.parse(res.body) }
}

test('GET /whalesong/api/status：200 + no-store', async () => {
  const { handler } = setup()
  const { res, body } = await run(handler)
  assert.equal(res.status, 200)
  assert.equal(res.headers['cache-control'], 'no-store')
  assert.equal(body.ok, true)
  assert.equal(body.initialized, true)
  assert.equal(body.api, API_REV)
})

test('GET /whalesong/api/cards：返回三卡', async () => {
  const { handler } = setup()
  const { res, body } = await run(handler, { url: '/whalesong/api/cards' })
  assert.equal(res.status, 200)
  assert.equal(body.cards.memory.version, 1)
})

test('GET /whalesong/api/prompt：原样吐注入文本', async () => {
  const { handler } = setup()
  const { res, body } = await run(handler, { url: '/whalesong/api/prompt' })
  assert.equal(res.status, 200)
  assert.equal(body.ok, true)
  assert.equal(body.budget, 6000)
  assert.equal(body.length, 12)
  assert.equal(body.text, '第一行\n第二行')
})

test('GET /whalesong/api/prompt：引擎没这能力时 501', async () => {
  const handler = createApiHandler({ engineFor: () => ({ status: () => ({ ok: true }), readCards: () => ({}) }) })
  const { res } = await run(handler, { url: '/whalesong/api/prompt' })
  assert.equal(res.status, 501)
})

test('GET /prompt：可带 taskText / contextWindow，并标出是否含任务相关层（D10）', async () => {
  const { handler } = setup()
  const withTask = await run(handler, {
    url: '/whalesong/api/prompt?taskText=' + encodeURIComponent('林间') + '&contextWindow=4000&pressureTokens=100',
  })
  assert.equal(withTask.body.hasTaskText, true)
  assert.equal(withTask.body.runtime.taskText, '林间')
  assert.equal(withTask.body.runtime.contextWindow, 4000)
  assert.equal(withTask.body.runtime.pressureTokens, 100)
  const plain = await run(handler, { url: '/whalesong/api/prompt' })
  assert.equal(plain.body.hasTaskText, false)
  assert.deepEqual(plain.body.runtime, {})
})

test('未知路径 404；写路径用 GET 访问 405', async () => {
  const { handler } = setup()
  assert.equal((await run(handler, { url: '/whalesong/api/nope' })).res.status, 404)
  assert.equal((await run(handler, { url: '/whalesong/api/build' })).res.status, 405)
  assert.equal((await run(handler, { url: '/other/api/status' })).res.status, 404)
})

test('POST /whalesong/api/build：同源、force 透传', async () => {
  const { handler, calls } = setup()
  const { res, body } = await run(handler, {
    method: 'POST',
    url: '/whalesong/api/build',
    headers: { host: '127.0.0.1:61071', origin: 'http://127.0.0.1:61071', 'content-type': 'application/json' },
    body: JSON.stringify({ force: true }),
  })
  assert.equal(res.status, 200)
  assert.equal(body.force, true)
  assert.deepEqual(calls, [true])
})

test('POST /whalesong/api/build：跨源 403、坏 JSON 400、太大 413', async () => {
  const { handler } = setup()
  const cross = await run(handler, {
    method: 'POST',
    url: '/whalesong/api/build',
    headers: { host: '127.0.0.1:1', origin: 'http://evil.example' },
    body: '{}',
  })
  assert.equal(cross.res.status, 403)

  const badJson = await run(handler, {
    method: 'POST',
    url: '/whalesong/api/build',
    headers: { host: 'h', origin: 'http://h' },
    body: '{oops',
  })
  assert.equal(badJson.res.status, 400)
  assert.equal(badJson.body.error, 'bad-json')

  const huge = await run(handler, {
    method: 'POST',
    url: '/whalesong/api/build',
    headers: { host: 'h', origin: 'http://h' },
    body: 'x'.repeat(70 * 1024),
  })
  assert.equal(huge.res.status, 413)
})

test('构建失败回 409，页面能读到 reason', async () => {
  const handler = createApiHandler({
    engineFor: () => ({ status: () => ({ ok: true }), readCards: () => ({}), build: () => ({ ok: false, reason: 'already-built' }) }),
  })
  const { res, body } = await run(handler, {
    method: 'POST',
    url: '/whalesong/api/build',
    headers: { host: 'h', origin: 'http://h' },
    body: '{}',
  })
  assert.equal(res.status, 409)
  assert.equal(body.reason, 'already-built')
})

test('协议协商：不认识的版本整体拒；/status 仍报可用版本', async () => {
  const { handler } = setup()
  const bad = await run(handler, { url: '/whalesong/api/cards?protocolVersion=whalesong-memory/0.9' })
  assert.equal(bad.res.status, 400)
  assert.equal(bad.body.reason, 'protocol_unsupported')
  assert.ok(bad.body.supported.includes('whalesong-memory/1.3'))

  const header = await run(handler, {
    url: '/whalesong/api/cards',
    headers: { 'x-whalesong-protocol': 'whalesong-memory/0.9' },
  })
  assert.equal(header.res.status, 400)

  const status = await run(handler, { url: '/whalesong/api/status?protocolVersion=whalesong-memory/0.9' })
  assert.equal(status.res.status, 200)
  assert.equal(status.body.ok, true)
  assert.equal(status.body.protocol.version, 'whalesong-memory/1.5')

  const good = await run(handler, { url: '/whalesong/api/cards?protocolVersion=whalesong-memory/1.5' })
  assert.equal(good.res.status, 200)
  assert.equal(good.body.protocolVersion, 'whalesong-memory/1.5')

  // 旧客户端仍可用 1.3 / 1.4 协商；响应按服务端当前版本报 1.5。
  const legacy = await run(handler, { url: '/whalesong/api/cards?protocolVersion=whalesong-memory/1.4' })
  assert.equal(legacy.res.status, 200)
  assert.equal(legacy.body.protocolVersion, 'whalesong-memory/1.5')
})

test('只读端点：/project、/plan/{id}、/served/{planId}、/recall、/search', async () => {
  const { handler } = setup()
  const project = await run(handler, {
    url: '/whalesong/api/project?taskText=' + encodeURIComponent('林间') + '&clientKind=local&conversation=c1',
  })
  assert.equal(project.res.status, 200)
  assert.equal(project.body.planId, 'sha256:plan-1')
  assert.equal(project.body.input.request.conversation, 'c1')
  assert.equal(project.body.input.taskText, '林间')

  const plan = await run(handler, { url: '/whalesong/api/plan/sha256%3Aplan-1' })
  assert.equal(plan.body.ok, true)
  const stale = await run(handler, { url: '/whalesong/api/plan/sha256%3Anope' })
  assert.equal(stale.body.reason, 'plan_stale')

  const served = await run(handler, { url: '/whalesong/api/served/sha256%3Aplan-1' })
  assert.equal(served.body.served.recordIds[0], 'mem_1')

  const recall = await run(handler, { url: '/whalesong/api/recall?id=mem_1' })
  assert.equal(recall.body.ok, true)
  const search = await run(handler, { url: '/whalesong/api/search?q=' + encodeURIComponent('香菜') + '&limit=3' })
  assert.equal(search.body.query, '香菜')
  assert.equal(search.body.limit, '3')
})

test('裁定与台账端点：GET /pending、/usage；POST /pending/adjudicate', async () => {
  const { handler } = setup()
  const pending = await run(handler, { url: '/whalesong/api/pending' })
  assert.equal(pending.body.writes[0].id, 'pending-1')
  assert.equal(pending.body.proposals[0].proposalId, 'prop-1')

  const usage = await run(handler, { url: '/whalesong/api/usage' })
  assert.equal(usage.body.entries, 3)

  const approve = await run(handler, {
    method: 'POST',
    url: '/whalesong/api/pending/adjudicate',
    headers: { host: 'h', origin: 'http://h' },
    body: JSON.stringify({ queue: 'write', id: 'pending-1', action: 'approve' }),
  })
  assert.equal(approve.res.status, 200)
  assert.equal(approve.body.action, 'approve')
  assert.equal(approve.body.queue, 'write')

  const reject = await run(handler, {
    method: 'POST',
    url: '/whalesong/api/pending/adjudicate',
    headers: { host: 'h', origin: 'http://h' },
    body: JSON.stringify({ queue: 'ingest', id: 'prop-1', action: 'reject' }),
  })
  assert.equal(reject.body.action, 'reject')
  assert.equal(reject.body.queue, 'ingest')

  const missing = await run(handler, {
    method: 'POST',
    url: '/whalesong/api/pending/adjudicate',
    headers: { host: 'h', origin: 'http://h' },
    body: '{}',
  })
  assert.equal(missing.res.status, 400)
})

test('写端点：/propose /revise /retract /resolve /purge /ingest 透传参数', async () => {
  const { handler } = setup()
  const headers = { host: 'h', origin: 'http://h' }
  const propose = await run(handler, {
    method: 'POST',
    url: '/whalesong/api/propose',
    headers,
    body: JSON.stringify({ text: '候选', kind: 'memory', evidenceHints: [{ sourceId: 'fish:ev_heard_1' }], readFrom: { planId: 'sha256:p' }, expectedRevision: 3, idempotencyKey: 'k1', actor: 'tester' }),
  })
  assert.equal(propose.res.status, 200)
  assert.equal(propose.body.input.text, '候选')
  assert.equal(propose.body.input.evidenceHints[0].sourceId, 'fish:ev_heard_1')
  assert.equal(propose.body.input.expectedRevision, 3)

  const revise = await run(handler, { method: 'POST', url: '/whalesong/api/revise', headers, body: JSON.stringify({ id: 'mem_1', text: '新的' }) })
  assert.equal(revise.body.id, 'mem_1')
  assert.equal(revise.body.text, '新的')

  const retract = await run(handler, { method: 'POST', url: '/whalesong/api/retract', headers, body: JSON.stringify({ id: 'mem_1', reason: '作废' }) })
  assert.equal(retract.body.reason, '作废')

  const resolve = await run(handler, { method: 'POST', url: '/whalesong/api/resolve', headers, body: JSON.stringify({ winnerId: 'mem_1', loserIds: ['mem_2'], decision: 'retract' }) })
  assert.equal(resolve.body.decision, 'retract')

  const purge = await run(handler, { method: 'POST', url: '/whalesong/api/purge', headers, body: JSON.stringify({ id: 'mem_2' }) })
  assert.equal(purge.res.status, 403)
  assert.equal(purge.body.error, 'purge_forbidden')

  const ingest = await run(handler, { method: 'POST', url: '/whalesong/api/ingest', headers, body: JSON.stringify({ source: 'session-transcript' }) })
  assert.equal(ingest.body.source, 'session-transcript')
})

test('写权限：配了 apiToken 后无凭据拒绝，Bearer 放行；GET 不受影响', async () => {
  const { engine } = setup()
  const handler = createApiHandler({ engineFor: () => engine, config: { apiToken: 'secret' } })
  const noAuth = await run(handler, { method: 'POST', url: '/whalesong/api/retract', headers: {}, body: JSON.stringify({ id: 'mem_1' }) })
  assert.equal(noAuth.res.status, 403)
  const bearer = await run(handler, {
    method: 'POST',
    url: '/whalesong/api/retract',
    headers: { authorization: 'Bearer secret' },
    body: JSON.stringify({ id: 'mem_1' }),
  })
  assert.equal(bearer.res.status, 200)
  const page = await run(handler, {
    method: 'POST',
    url: '/whalesong/api/retract',
    headers: { host: 'h', origin: 'http://h' },
    body: JSON.stringify({ id: 'mem_1' }),
  })
  assert.equal(page.res.status, 200)
  const read = await run(handler, { url: '/whalesong/api/usage' })
  assert.equal(read.res.status, 200)
})

test('桥 /bridge/say：默认关；开启后要 token；成功返回投递回执', async () => {
  const disabled = createApiHandler({ engineFor: () => setup().engine })
  const off = await run(disabled, {
    method: 'POST',
    url: '/whalesong/api/bridge/say',
    headers: {},
    body: JSON.stringify({ guest: '小灰', text: '在吗' }),
  })
  assert.equal(off.res.status, 403)
  assert.equal(off.body.reason, 'bridge_disabled')

  const { engine } = setup()
  const handler = createApiHandler({ engineFor: () => engine, config: { bridge: { enabled: true, token: 'bt' } } })
  const noToken = await run(handler, {
    method: 'POST',
    url: '/whalesong/api/bridge/say',
    headers: {},
    body: JSON.stringify({ guest: '小灰', text: '在吗' }),
  })
  assert.equal(noToken.res.status, 403)
  const withToken = await run(handler, {
    method: 'POST',
    url: '/whalesong/api/bridge/say',
    headers: { authorization: 'Bearer bt' },
    body: JSON.stringify({ guest: '小灰', speakerId: 'guest-1', text: '群里的一句话', readFrom: { planId: 'sha256:p' } }),
  })
  assert.equal(withToken.res.status, 200)
  assert.equal(withToken.body.input.guest, '小灰')
  assert.equal(withToken.body.input.speakerId, 'guest-1')
  assert.equal(withToken.body.input.readFrom.planId, 'sha256:p')
})

test('core 晋升端点：/promote 要求显式 confirmation', async () => {
  const { handler } = setup()
  const headers = { host: 'h', origin: 'http://h' }
  const promoted = await run(handler, {
    method: 'POST',
    url: '/whalesong/api/promote',
    headers,
    body: JSON.stringify({ id: 'mem_1', confirmation: true, actor: 'owner' }),
  })
  assert.equal(promoted.res.status, 200)
  assert.equal(promoted.body.id, 'mem_1')
  assert.equal(promoted.body.confirmation, true)
  const missing = await run(handler, {
    method: 'POST',
    url: '/whalesong/api/promote',
    headers,
    body: JSON.stringify({ id: 'mem_1' }),
  })
  assert.equal(missing.body.confirmation, false)
})

test('bridge capture：配了 captureUrl 就转投 dsh-fish /say；非回环地址不投', async () => {
  const { engine } = setup()
  const calls = []
  const fetchImpl = async (url, init) => {
    calls.push({ url, init })
    return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true, said: [] }) }
  }
  const handler = createApiHandler({
    engineFor: () => engine,
    config: { bridge: { enabled: true, token: 'bt', captureUrl: 'http://127.0.0.1:17322/say' } },
    fetchImpl,
  })
  const result = await run(handler, {
    method: 'POST',
    url: '/whalesong/api/bridge/say',
    headers: { authorization: 'Bearer bt' },
    body: JSON.stringify({ guest: '小灰', speakerId: 'g1', text: '在吗' }),
  })
  assert.equal(result.res.status, 200)
  assert.equal(result.body.capture.ok, true)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, 'http://127.0.0.1:17322/say')
  const payload = JSON.parse(calls[0].init.body)
  assert.equal(payload.guest, true)
  assert.equal(payload.speaker, '小灰')

  const bad = createApiHandler({
    engineFor: () => engine,
    config: { bridge: { enabled: true, token: 'bt', captureUrl: 'http://example.com/say' } },
    fetchImpl,
  })
  const badResult = await run(bad, {
    method: 'POST',
    url: '/whalesong/api/bridge/say',
    headers: { authorization: 'Bearer bt' },
    body: JSON.stringify({ guest: '小灰', text: '在吗' }),
  })
  assert.equal(badResult.body.capture.reason, 'capture_not_loopback')
  assert.equal(calls.length, 1)
})

test('提交锁：锁被占时写端点 409 service_locked；释放后恢复', async () => {
  const dir = tempDir('api-lock-')
  try {
    const engine = { stateDir: dir, reviseRecord: (input) => ({ ok: true, ...input }) }
    const handler = createApiHandler({ engineFor: () => engine })
    const held = acquireFileLock(dir)
    assert.equal(held.ok, true)
    const blocked = await run(handler, {
      method: 'POST',
      url: '/whalesong/api/revise',
      headers: { host: 'h', origin: 'http://h' },
      body: JSON.stringify({ id: 'mem_1', text: '改一句' }),
    })
    assert.equal(blocked.res.status, 409)
    assert.equal(blocked.body.reason, 'service_locked')
    held.release()
    const ok = await run(handler, {
      method: 'POST',
      url: '/whalesong/api/revise',
      headers: { host: 'h', origin: 'http://h' },
      body: JSON.stringify({ id: 'mem_1', text: '改一句' }),
    })
    assert.equal(ok.res.status, 200)
    assert.equal(ok.body.id, 'mem_1')
  } finally {
    removeDir(dir)
  }
})

test('桥 /bridge/say：开启但没配 token 时拒收（503 bridge_token_required）', async () => {
  const { engine } = setup()
  const handler = createApiHandler({ engineFor: () => engine, config: { bridge: { enabled: true } } })
  const result = await run(handler, {
    method: 'POST',
    url: '/whalesong/api/bridge/say',
    headers: {},
    body: JSON.stringify({ guest: '小灰', text: '在吗' }),
  })
  assert.equal(result.res.status, 503)
  assert.equal(result.body.reason, 'bridge_token_required')
})

test('GET /capture/status：未配 / 探活 / 坏地址', async () => {
  const { engine } = setup()
  const none = createApiHandler({ engineFor: () => engine })
  const empty = await run(none, { url: '/whalesong/api/capture/status' })
  assert.equal(empty.body.configured, false)

  const fetchImpl = async (url) => ({
    ok: true,
    status: 200,
    text: async () => JSON.stringify({ ok: true, plugin: 'dsh-fish', version: '1.1.8', home: true, writable: true, bridge: 'http://127.0.0.1:17322' }),
  })
  const handler = createApiHandler({
    engineFor: () => engine,
    config: { bridge: { captureUrl: 'http://127.0.0.1:17322/say' } },
    fetchImpl,
  })
  const probe = await run(handler, { url: '/whalesong/api/capture/status' })
  assert.equal(probe.body.ok, true)
  assert.equal(probe.body.probe.plugin, 'dsh-fish')
  assert.equal(probe.body.probe.version, '1.1.8')
  assert.equal(probe.body.probe.bridge, true)

  const bad = createApiHandler({
    engineFor: () => engine,
    config: { bridge: { captureUrl: 'https://127.0.0.1:1/say' } },
  })
  const badBody = (await run(bad, { url: '/whalesong/api/capture/status' })).body
  assert.equal(badBody.configured, true)
  assert.equal(badBody.reason, 'bad_capture_url')
})

test('purge：默认 403；开了 allowPurge 也要 confirmation', async () => {
  const { engine } = setup()
  const handler = createApiHandler({ engineFor: () => engine, config: { allowPurge: true } })
  const headers = { host: 'h', origin: 'http://h' }
  const noConfirm = await run(handler, { method: 'POST', url: '/whalesong/api/purge', headers, body: JSON.stringify({ id: 'mem_2' }) })
  assert.equal(noConfirm.res.status, 400)
  assert.equal(noConfirm.body.error, 'confirm_required')
  const confirmed = await run(handler, {
    method: 'POST',
    url: '/whalesong/api/purge',
    headers,
    body: JSON.stringify({ id: 'mem_2', confirmation: true }),
  })
  assert.equal(confirmed.res.status, 200)
  assert.equal(confirmed.body.id, 'mem_2')
})

test('GET /subagent/records：已批准的子代理记录列表', async () => {
  const { handler } = setup()
  const result = await run(handler, { url: '/whalesong/api/subagent/records' })
  assert.equal(result.body.ok, true)
  assert.equal(result.body.records[0].id, 'mem_sub')
  assert.equal(result.body.records[0].verifiedEvidence, 1)
})

test('POST /transcript：只追加回执；缺 planId 400', async () => {
  const { handler } = setup()
  const ok = await run(handler, {
    method: 'POST',
    url: '/whalesong/api/transcript',
    headers: { host: 'h', origin: 'http://h' },
    body: JSON.stringify({
      childId: 'child-1',
      planId: 'sha256:plan-1',
      model: 'qwen-max',
      tokens: 12,
      transport: 'agent-loop',
      status: 'completed',
    }),
  })
  assert.equal(ok.res.status, 200)
  assert.equal(ok.body.ok, true)
  assert.equal(ok.body.planId, 'sha256:plan-1')
  assert.equal(ok.body.tokens, 12)
  assert.equal(ok.body.transport, 'agent-loop')
  assert.equal('file' in ok.body, false)

  const missing = await run(handler, {
    method: 'POST',
    url: '/whalesong/api/transcript',
    headers: { host: 'h', origin: 'http://h' },
    body: JSON.stringify({ childId: 'child-1' }),
  })
  assert.equal(missing.res.status, 400)
  assert.equal(missing.body.error, 'missing-plan-id')
})

test('POST /ingest：cursor 原样传到引擎；非对象 400', async () => {
  const { handler } = setup()
  const cursor = { sessions: { s1: 7 } }
  const ok = await run(handler, {
    method: 'POST',
    url: '/whalesong/api/ingest',
    headers: { host: 'h', origin: 'http://h' },
    body: JSON.stringify({ source: 'session-transcript', cursor }),
  })
  assert.equal(ok.res.status, 200)
  assert.deepEqual(ok.body.cursor, cursor)

  const bad = await run(handler, {
    method: 'POST',
    url: '/whalesong/api/ingest',
    headers: { host: 'h', origin: 'http://h' },
    body: JSON.stringify({ source: 'session-transcript', cursor: 'not-an-object' }),
  })
  assert.equal(bad.res.status, 400)
  assert.equal(bad.body.error, 'bad_cursor')
})

test('写端点：unauthorized_scope → 403；commit 意外异常 → 500 commit_failed', async () => {
  const { engine, handler } = setup()
  engine.writeCandidate = () => ({ ok: false, reason: 'unauthorized_scope' })
  const denied = await run(handler, {
    method: 'POST',
    url: '/whalesong/api/propose',
    headers: { host: 'h', origin: 'http://h' },
    body: JSON.stringify({ text: '跨会话写法', conversation: 'c1' }),
  })
  assert.equal(denied.res.status, 403)
  assert.equal(denied.body.reason, 'unauthorized_scope')

  const throwingEngine = {
    build: () => { throw new Error('boom') },
  }
  const throwingHandler = createApiHandler({ engineFor: () => throwingEngine })
  const failed = await run(throwingHandler, {
    method: 'POST',
    url: '/whalesong/api/build',
    headers: { host: 'h', origin: 'http://h' },
    body: '{}',
  })
  assert.equal(failed.res.status, 500)
  assert.equal(failed.body.reason, 'commit_failed')
  assert.equal(String(failed.body.message).includes('boom'), true)
})

test('POST /transcript：服务租约挡住时 409 service_locked', async () => {
  const { engine, handler } = setup()
  engine.recordConsultRound = () => ({ ok: false, reason: 'service_locked', holder: { pid: 1 } })
  const result = await run(handler, {
    method: 'POST',
    url: '/whalesong/api/transcript',
    headers: { host: 'h', origin: 'http://h' },
    body: JSON.stringify({ planId: 'sha256:plan-1' }),
  })
  assert.equal(result.res.status, 409)
  assert.equal(result.body.reason, 'service_locked')
})

test('POST /consult：有 consult 回调才 200；缺 task 400；没回调 501', async () => {
  const { engine } = setup()
  const handler = createApiHandler({
    engineFor: () => engine,
    consult: async (input) => ({ ok: true, mode: 'test', task: input.task, model: input.model }),
  })
  const response = await run(handler, {
    method: 'POST',
    url: '/whalesong/api/consult',
    headers: { host: 'h', origin: 'http://h' },
    body: JSON.stringify({ task: '看计划', model: 'qwen-max' }),
  })
  assert.equal(response.res.status, 200)
  assert.equal(response.body.ok, true)
  assert.equal(response.body.task, '看计划')
  assert.equal(response.body.model, 'qwen-max')

  const missing = await run(handler, {
    method: 'POST',
    url: '/whalesong/api/consult',
    headers: { host: 'h', origin: 'http://h' },
    body: '{}',
  })
  assert.equal(missing.res.status, 400)
  assert.equal(missing.body.error, 'missing-task')

  const noConsult = createApiHandler({ engineFor: () => engine })
  const unavailable = await run(noConsult, {
    method: 'POST',
    url: '/whalesong/api/consult',
    headers: { host: 'h', origin: 'http://h' },
    body: JSON.stringify({ task: 'x' }),
  })
  assert.equal(unavailable.res.status, 501)
})

test('POST /pending/settings：开关读写与 400/409', async () => {
  const { engine, handler } = setup()
  engine.setPendingSettings = (input) => input.autoDiscardStale === 'bad'
    ? { ok: false, reason: 'invalid_setting' }
    : input.autoDiscardStale === 'locked'
      ? { ok: false, reason: 'service_locked', holder: { pid: 1 } }
      : { ok: true, settings: { autoDiscardStale: input.autoDiscardStale, autoApprove: input.autoApprove, source: 'runtime' } }
  const ok = await run(handler, {
    method: 'POST',
    url: '/whalesong/api/pending/settings',
    headers: { host: 'h', origin: 'http://h' },
    body: JSON.stringify({ autoDiscardStale: true }),
  })
  assert.equal(ok.res.status, 200)
  assert.equal(ok.body.settings.autoDiscardStale, true)
  const approve = await run(handler, {
    method: 'POST',
    url: '/whalesong/api/pending/settings',
    headers: { host: 'h', origin: 'http://h' },
    body: JSON.stringify({ autoApprove: true }),
  })
  assert.equal(approve.res.status, 200)
  assert.equal(approve.body.settings.autoApprove, true)
  const bad = await run(handler, {
    method: 'POST',
    url: '/whalesong/api/pending/settings',
    headers: { host: 'h', origin: 'http://h' },
    body: JSON.stringify({ autoDiscardStale: 'bad' }),
  })
  assert.equal(bad.res.status, 400)
  const locked = await run(handler, {
    method: 'POST',
    url: '/whalesong/api/pending/settings',
    headers: { host: 'h', origin: 'http://h' },
    body: JSON.stringify({ autoDiscardStale: 'locked' }),
  })
  assert.equal(locked.res.status, 409)
})

test('GET /transcript/sessions：会话发现只走引擎元数据', async () => {
  const { engine, handler } = setup()
  let seen = null
  engine.transcriptSessions = (input) => {
    seen = input
    return { ok: true, sessions: [{ sessionId: 's1', messages: 2 }], truncated: false }
  }
  const result = await run(handler, {
    method: 'GET',
    url: '/whalesong/api/transcript/sessions?timeline=t1&limit=5',
    headers: { host: 'h' },
  })
  assert.equal(result.res.status, 200)
  assert.equal(result.body.sessions.length, 1)
  assert.equal(seen.timeline, 't1')
  assert.equal(seen.limit, '5')
})

test('PATCH /records/{id}/egress：记录级授权入口', async () => {
  const { engine, handler } = setup()
  let seen = null
  engine.setRecordEgress = (input) => {
    seen = input
    return { ok: true, id: input.id, egress: { allow: input.allow } }
  }
  const result = await run(handler, {
    method: 'PATCH',
    url: '/whalesong/api/records/mem_1/egress',
    headers: { host: 'h', origin: 'http://h' },
    body: JSON.stringify({ allow: true, reason: 'owner' }),
  })
  assert.equal(result.res.status, 200)
  assert.equal(seen.id, 'mem_1')
  assert.equal(seen.allow, true)
})

test('D16：capture 成功时 API 把 pendingId 传给 noteBridgeCapture', async () => {
  const dir = tempDir('api-d16-')
  try {
    const seen = []
    const engine = {
      stateDir: dir,
      bridgeSay: () => ({ ok: true, pending: { id: 'pending-d16' } }),
      noteBridgeCapture: (input) => { seen.push(input); return { ok: true } },
    }
    const handler = createApiHandler({
      engineFor: () => engine,
      config: { bridge: { enabled: true, token: 'bt', captureUrl: 'http://127.0.0.1:17322/say' } },
      fetchImpl: async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ ok: true }) }),
    })
    const result = await run(handler, {
      method: 'POST',
      url: '/whalesong/api/bridge/say',
      headers: { authorization: 'Bearer bt' },
      body: JSON.stringify({ guest: '小灰', text: 'D16' }),
    })
    assert.equal(result.body.capture.ok, true)
    assert.equal(seen.length, 1)
    assert.equal(seen[0].pendingId, 'pending-d16')
    assert.equal(seen[0].guest, '小灰')
  } finally {
    removeDir(dir)
  }
})
