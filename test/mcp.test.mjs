import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { randomUUID } from 'node:crypto'

import { DEFAULT_API, MCP_PROTOCOL_VERSION, createMcpServer, toolSchemas } from '../mcp/server.mjs'
import { startWhalesongService } from '../lib/service.js'
import { removeDir, tempDir } from './helpers.mjs'

function stubFetch(payload = { ok: true }) {
  const calls = []
  const impl = async (url, init = {}) => {
    calls.push({ url: String(url), method: String(init.method ?? 'GET'), body: init.body ? JSON.parse(init.body) : null, headers: init.headers })
    return {
      status: 200,
      ok: true,
      text: async () => JSON.stringify(payload),
    }
  }
  impl.calls = calls
  return impl
}

test('mcp：tools/list 映射 7 个工具，不映射 /transcript/tail', async () => {
  const server = createMcpServer({ fetchImpl: stubFetch() })
  const response = await server.handle({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
  assert.equal(response.jsonrpc, '2.0')
  assert.equal(response.id, 1)
  const names = response.result.tools.map((tool) => tool.name)
  assert.deepEqual(names, [
    'whalesong_status',
    'whalesong_project',
    'whalesong_recall',
    'whalesong_search',
    'whalesong_consult',
    'whalesong_propose',
    'whalesong_confirm',
    'whalesong_ingest',
  ])
  assert.equal(names.some((name) => name.includes('transcript')), false)
  const schemas = toolSchemas()
  assert.equal(schemas[0].name, 'whalesong_status')
  assert.equal(schemas[0].inputSchema.type, 'object')
  const ingest = schemas.find((tool) => tool.name === 'whalesong_ingest')
  assert.ok(ingest.inputSchema.properties.cursor)
  const propose = schemas.find((tool) => tool.name === 'whalesong_propose')
  assert.equal(Object.hasOwn(propose.inputSchema.properties, 'conversation'), false)
})

test('mcp：initialize / ping / notification', async () => {
  const server = createMcpServer({ fetchImpl: stubFetch() })
  const init = await server.handle({ jsonrpc: '2.0', id: 'a', method: 'initialize', params: {} })
  assert.equal(init.result.protocolVersion, MCP_PROTOCOL_VERSION)
  assert.equal(init.result.serverInfo.name, 'whalesong-memory')
  assert.deepEqual(init.result.capabilities.tools, {})
  assert.equal(await server.handle({ jsonrpc: '2.0', method: 'notifications/initialized' }), null)
  const ping = await server.handle({ jsonrpc: '2.0', id: 2, method: 'ping' })
  assert.deepEqual(ping.result, {})
})

test('mcp：status/project/recall/search 走 GET，中文与 scope 正确编码', async () => {
  const impl = stubFetch({ ok: true, initialized: true })
  const server = createMcpServer({ apiBase: DEFAULT_API, fetchImpl: impl })
  const status = await server.handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'whalesong_status', arguments: {} } })
  assert.equal(status.result.isError, false)
  assert.equal(impl.calls[0].method, 'GET')
  assert.equal(impl.calls[0].url, DEFAULT_API + '/status')

  await server.handle({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'whalesong_project', arguments: { taskText: '林间 的事', clientKind: 'local', contextWindow: 4000 } } })
  const projectUrl = new URL(impl.calls[1].url)
  assert.equal(projectUrl.pathname.endsWith('/project'), true)
  assert.equal(projectUrl.searchParams.get('taskText'), '林间 的事')
  assert.equal(projectUrl.searchParams.get('clientKind'), 'local')
  assert.equal(projectUrl.searchParams.get('contextWindow'), '4000')
  assert.equal(projectUrl.searchParams.has('timeline'), false)

  await server.handle({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'whalesong_recall', arguments: { id: 'mem_1' } } })
  assert.ok(impl.calls[2].url.includes('/recall?id=mem_1'))
  await server.handle({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'whalesong_search', arguments: { query: '香菜', limit: 3 } } })
  const searchUrl = decodeURIComponent(impl.calls[3].url)
  assert.ok(searchUrl.includes('query=香菜'))
  assert.ok(searchUrl.includes('limit=3'))
})

test('mcp：propose/confirm/ingest 走 POST；ok:false 标 isError', async () => {
  const impl = stubFetch({ ok: true })
  const server = createMcpServer({ fetchImpl: impl, token: 'tkn' })
  const propose = await server.handle({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'whalesong_propose', arguments: { text: '候选', evidenceHints: [{ sourceId: 'fish:ev_1' }], expectedRevision: 4, idempotencyKey: 'k' } },
  })
  assert.equal(propose.result.isError, false)
  assert.equal(impl.calls[0].method, 'POST')
  assert.equal(impl.calls[0].headers.authorization, 'Bearer tkn')
  assert.equal(impl.calls[0].body.text, '候选')
  assert.equal(impl.calls[0].body.expectedRevision, 4)

  await server.handle({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'whalesong_confirm', arguments: { queue: 'write', id: 'pending-1', action: 'approve' } } })
  assert.equal(impl.calls[1].body.action, 'approve')
  await server.handle({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'whalesong_ingest', arguments: { source: 'session-transcript', cursor: { sessions: { s1: 7 } } } } })
  assert.equal(impl.calls[2].body.source, 'session-transcript')
  assert.deepEqual(impl.calls[2].body.cursor, { sessions: { s1: 7 } })
  await server.handle({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'whalesong_consult', arguments: { task: '看计划', model: 'qwen-max' } } })
  assert.equal(impl.calls[3].url, 'http://127.0.0.1:59668/whalesong/api/consult')
  assert.equal(impl.calls[3].body.task, '看计划')
  assert.equal(impl.calls[3].body.model, 'qwen-max')

  const rejecting = stubFetch({ ok: false, reason: 'lineage_echo' })
  const strict = createMcpServer({ fetchImpl: rejecting })
  const refused = await strict.handle({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'whalesong_confirm', arguments: { id: 'pending-2' } } })
  assert.equal(refused.result.isError, true)
  assert.equal(refused.result.structuredContent.reason, 'lineage_echo')
})

test('mcp：未知方法 -32601，未知工具 -32602，坏消息 -32600', async () => {
  const server = createMcpServer({ fetchImpl: stubFetch() })
  const missing = await server.handle({ jsonrpc: '2.0', id: 1, method: 'nope' })
  assert.equal(missing.error.code, -32601)
  const badTool = await server.handle({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'whalesong_nope', arguments: {} } })
  assert.equal(badTool.error.code, -32602)
  const bad = await server.handle(null)
  assert.equal(bad.error.code, -32600)
})

test('mcp over pipe：socketPath 走 named pipe，不再走 fetch', async () => {
  const state = tempDir('mcp-pipe-')
  const pipe = process.platform === 'win32'
    ? `\\\\.\\pipe\\whalesong-mcp-${randomUUID()}`
    : path.join(state, 'whalesong.sock')
  const service = await startWhalesongService({ stateDir: state, pipe, port: 0 })
  try {
    const server = createMcpServer({
      socketPath: pipe,
      fetchImpl: () => { throw new Error('must not use fetch') },
    })
    const response = await server.handle({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'whalesong_status', arguments: {} },
    })
    assert.equal(response.result.isError, false)
    const body = JSON.parse(response.result.content[0].text)
    assert.equal(body.api, 4)
    assert.equal(body.initialized, false)
  } finally {
    await service.close().catch(() => {})
    removeDir(state)
  }
})

test('mcp over pipe：pipe 不存在时返回 JSON-RPC 错误，不静默回 HTTP', async () => {
  const server = createMcpServer({ socketPath: '\\\\.\\pipe\\whalesong-missing-' + randomUUID() })
  const response = await server.handle({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: 'whalesong_status', arguments: {} },
  })
  assert.equal(response.error.code, -32603)
  assert.ok(String(response.error.message).length > 0)
})
