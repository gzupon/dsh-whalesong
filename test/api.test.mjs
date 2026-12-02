import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'

import { createApiHandler } from '../lib/api.js'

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

function makeReq({ method = 'GET', url = '/fish-memory/v2/api/status', headers = {}, body = '' } = {}) {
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
    status: () => ({ ok: true, schema: 'test', initialized: true }),
    readCards: () => ({ memory: { version: 1 }, persona: null, character: null }),
    promptInfo: () => ({ ok: true, initialized: true, verified: true, budget: 6000, length: 12, lines: 2, text: '第一行\n第二行' }),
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

test('GET /fish-memory/v2/api/status：200 + no-store', async () => {
  const { handler } = setup()
  const { res, body } = await run(handler)
  assert.equal(res.status, 200)
  assert.equal(res.headers['cache-control'], 'no-store')
  assert.equal(body.ok, true)
  assert.equal(body.initialized, true)
})

test('GET /fish-memory/v2/api/cards：返回三卡', async () => {
  const { handler } = setup()
  const { res, body } = await run(handler, { url: '/fish-memory/v2/api/cards' })
  assert.equal(res.status, 200)
  assert.equal(body.cards.memory.version, 1)
})

test('GET /fish-memory/v2/api/prompt：原样吐注入文本', async () => {
  const { handler } = setup()
  const { res, body } = await run(handler, { url: '/fish-memory/v2/api/prompt' })
  assert.equal(res.status, 200)
  assert.equal(body.ok, true)
  assert.equal(body.budget, 6000)
  assert.equal(body.length, 12)
  assert.equal(body.text, '第一行\n第二行')
})

test('GET /fish-memory/v2/api/prompt：引擎没这能力时 501', async () => {
  const handler = createApiHandler({ engineFor: () => ({ status: () => ({ ok: true }), readCards: () => ({}) }) })
  const { res } = await run(handler, { url: '/fish-memory/v2/api/prompt' })
  assert.equal(res.status, 501)
})

test('未知路径 404；写路径用 GET 访问 405', async () => {
  const { handler } = setup()
  assert.equal((await run(handler, { url: '/fish-memory/v2/api/nope' })).res.status, 404)
  assert.equal((await run(handler, { url: '/fish-memory/v2/api/build' })).res.status, 405)
  assert.equal((await run(handler, { url: '/other/api/status' })).res.status, 404)
})

test('POST /fish-memory/v2/api/build：同源、force 透传', async () => {
  const { handler, calls } = setup()
  const { res, body } = await run(handler, {
    method: 'POST',
    url: '/fish-memory/v2/api/build',
    headers: { host: '127.0.0.1:61071', origin: 'http://127.0.0.1:61071', 'content-type': 'application/json' },
    body: JSON.stringify({ force: true }),
  })
  assert.equal(res.status, 200)
  assert.equal(body.force, true)
  assert.deepEqual(calls, [true])
})

test('POST /fish-memory/v2/api/build：跨源 403、坏 JSON 400、太大 413', async () => {
  const { handler } = setup()
  const cross = await run(handler, {
    method: 'POST',
    url: '/fish-memory/v2/api/build',
    headers: { host: '127.0.0.1:1', origin: 'http://evil.example' },
    body: '{}',
  })
  assert.equal(cross.res.status, 403)

  const badJson = await run(handler, {
    method: 'POST',
    url: '/fish-memory/v2/api/build',
    headers: { host: 'h', origin: 'http://h' },
    body: '{oops',
  })
  assert.equal(badJson.res.status, 400)
  assert.equal(badJson.body.error, 'bad-json')

  const huge = await run(handler, {
    method: 'POST',
    url: '/fish-memory/v2/api/build',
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
    url: '/fish-memory/v2/api/build',
    headers: { host: 'h', origin: 'http://h' },
    body: '{}',
  })
  assert.equal(res.status, 409)
  assert.equal(body.reason, 'already-built')
})
