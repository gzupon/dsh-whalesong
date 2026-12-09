#!/usr/bin/env node
/**
 * 鲸歌 · MCP 映射（v4.3 §16）
 *
 * 一个零依赖的 stdio MCP 服务：把 whalesong.project / recall / search /
 * propose / confirm / ingest / status 接到本机鲸歌 HTTP API。
 *
 * 明令不映射 /transcript/tail：原文不出境、不出本机。
 *
 * 用法（宿主 mcp-client 配置 transport: stdio）：
 *   command: node
 *   args: ["<仓库>/mcp/server.mjs"]
 *   env:
 *     DSH_WHALESONG_API: http://127.0.0.1:<port>/whalesong/api
 *     DSH_WHALESONG_TOKEN: <可选，写入口令>
 *
 * 也可以用 HTTP 直接打同一组端点，不走 MCP。
 */
import http from 'node:http'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

export const MCP_PROTOCOL_VERSION = '2025-06-18'
export const SERVER_NAME = 'whalesong-memory'
export const DEFAULT_API = 'http://127.0.0.1:59668/whalesong/api'

const TOOLS = [
  {
    name: 'whalesong_status',
    description: 'Read DSH-WHALESONG status: cards, plan, ledger, eligibility, protocol and audit summaries.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'whalesong_project',
    description: 'Freeze a PromptPlan for a task/session and return its text. Uses clientKind local|subagent|external; egress requires server-side opt-in.',
    inputSchema: {
      type: 'object',
      properties: {
        taskText: { type: 'string' },
        model: { type: 'string' },
        clientKind: { type: 'string', enum: ['local', 'subagent', 'external'] },
        conversation: { type: 'string' },
        contextWindow: { type: 'integer' },
        pressureTokens: { type: 'integer' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'whalesong_recall',
    description: 'Recall one record by id (mem_… / evt_…). Missing or unauthorized ids all return not_found.',
    inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false },
  },
  {
    name: 'whalesong_search',
    description: 'Literal keyword search over eligible memory and events.',
    inputSchema: {
      type: 'object',
      properties: { query: { type: 'string' }, limit: { type: 'integer' } },
      required: ['query'],
      additionalProperties: false,
    },
  },
  {
    name: 'whalesong_consult',
    description: 'Run one frozen-plan consultation through the host plugin. Requires subagent.enabled + egressOptIn on the server; only the plugin HTTP API can run agent-loop/host drivers (M1 pipe returns 501).',
    inputSchema: {
      type: 'object',
      properties: {
        task: { type: 'string' },
        taskOrigin: { type: 'string', enum: ['user_turn', 'agent_composed'] },
        model: { type: 'string' },
      },
      required: ['task'],
      additionalProperties: false,
    },
  },
  {
    name: 'whalesong_propose',
    description: 'Propose a memory/event candidate; it lands in the pending queue for human adjudication, never directly in cards. HTTP writes are owner-level; conversation-scoped writes must use the host tool (no host session over MCP).',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string' },
        kind: { type: 'string', enum: ['identity', 'memory', 'event'] },
        originKind: { type: 'string' },
        evidenceKind: { type: 'string' },
        audience: { type: 'string', enum: ['private', 'group'] },
        sharePolicy: { type: 'string', enum: ['owner_private', 'conversation_private', 'group_visible'] },
        evidenceHints: { type: 'array', items: { type: 'object' } },
        readFrom: { type: 'object' },
        modelId: { type: 'string' },
        expectedRevision: { type: 'integer' },
        idempotencyKey: { type: 'string' },
      },
      required: ['text'],
      additionalProperties: false,
    },
  },
  {
    name: 'whalesong_confirm',
    description: 'Adjudicate a pending proposal: queue write|ingest, action approve|reject|confirm. Lineage echo is refused by the server.',
    inputSchema: {
      type: 'object',
      properties: {
        queue: { type: 'string', enum: ['write', 'ingest'] },
        id: { type: 'string' },
        action: { type: 'string', enum: ['approve', 'reject', 'confirm'] },
        expectedRevision: { type: 'integer' },
        idempotencyKey: { type: 'string' },
      },
      required: ['id'],
      additionalProperties: false,
    },
  },
  {
    name: 'whalesong_ingest',
    description: 'Incremental ingestion. Only session-transcript is supported; dsh-fish is read-only and ingested by fish_build.',
    inputSchema: {
      type: 'object',
      properties: {
        source: { type: 'string' },
        cursor: {
          type: 'object',
          description: 'Read-offset floor: { sessions: { <sessionId>: offset } } or { sessionId, offset }. Only advances.',
          additionalProperties: true,
        },
        idempotencyKey: { type: 'string' },
        expectedRevision: { type: 'integer' },
      },
      additionalProperties: false,
    },
  },
]

export function toolSchemas() {
  return TOOLS.map((tool) => ({ ...tool }))
}

function queryOf(input = {}, keys = []) {
  const params = new URLSearchParams()
  for (const key of keys) {
    const value = input?.[key]
    if (value == null || String(value).trim() === '') continue
    params.set(key, String(value))
  }
  const text = params.toString()
  return text ? `?${text}` : ''
}

/**
 * @param {object} options
 * @param {string} [options.apiBase]
 * @param {string} [options.token]
 * @param {string} [options.socketPath] 非空 = 走 named pipe / unix socket 的 HTTP-over-pipe
 * @param {number} [options.pipeTimeoutMs]
 * @param {Function} [options.fetchImpl]
 */
export function createMcpServer({
  apiBase = DEFAULT_API,
  token = '',
  socketPath = '',
  pipeTimeoutMs = 30000,
  fetchImpl = globalThis.fetch,
} = {}) {
  const base = String(apiBase).replace(/\/+$/, '')
  const pipe = String(socketPath ?? '').trim()
  const headers = { accept: 'application/json' }
  if (token) headers.authorization = `Bearer ${token}`

  function parseBody(text) {
    let parsed = null
    try {
      parsed = text ? JSON.parse(text) : null
    } catch {
      parsed = { ok: false, error: 'bad-json', raw: text.slice(0, 500) }
    }
    return parsed
  }

  function callPipeOnce(method, route, body = null) {
    return new Promise((resolve, reject) => {
      let prefix = '/whalesong/api'
      try { prefix = new URL(base).pathname.replace(/\/+$/, '') || '/whalesong/api' } catch { /* 用默认前缀 */ }
      const payload = body == null ? null : Buffer.from(JSON.stringify(body), 'utf8')
      const requestHeaders = {
        ...headers,
        host: 'localhost',
        connection: 'close',
        ...(payload == null ? {} : { 'content-type': 'application/json', 'content-length': payload.length }),
      }
      const req = http.request({
        socketPath: pipe,
        path: prefix + route,
        method,
        headers: requestHeaders,
        agent: false,
      }, (res) => {
        const chunks = []
        res.on('data', (chunk) => chunks.push(chunk))
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8')
          const parsed = parseBody(text)
          resolve({
            status: res.statusCode,
            ok: res.statusCode >= 200 && res.statusCode < 300 && !(parsed && parsed.ok === false),
            body: parsed,
          })
        })
      })
      req.setTimeout(Number(pipeTimeoutMs) || 30000, () => {
        req.destroy(new Error('pipe timeout'))
      })
      req.on('error', reject)
      if (payload) req.write(payload)
      req.end()
    })
  }

  /**
   * 只有读请求自动重试一次：EPIPE/ECONNRESET/ECONNREFUSED 常见于服务重启瞬间。
   * 写请求不重试，避免把一次 propose/confirm 变成两次。
   */
  async function callPipe(method, route, body = null) {
    try {
      return await callPipeOnce(method, route, body)
    } catch (error) {
      const code = String(error?.code ?? '')
      if (!['GET', 'HEAD'].includes(method) || !['EPIPE', 'ECONNRESET', 'ECONNREFUSED'].includes(code)) throw error
      await new Promise((resolve) => setTimeout(resolve, 50))
      return callPipeOnce(method, route, body)
    }
  }

  async function callHttp(method, route, body = null) {
    if (pipe) return callPipe(method, route, body)
    if (typeof fetchImpl !== 'function') throw new Error('fetch is unavailable')
    const init = { method, headers: { ...headers } }
    if (body) {
      init.headers['content-type'] = 'application/json'
      init.body = JSON.stringify(body)
    }
    const response = await fetchImpl(base + route, init)
    const text = await response.text()
    const parsed = parseBody(text)
    return {
      status: response.status,
      ok: response.ok && !(parsed && parsed.ok === false),
      body: parsed,
    }
  }

  async function callTool(name, input = {}) {
    if (name === 'whalesong_status') return callHttp('GET', '/status')
    if (name === 'whalesong_project') {
      const query = queryOf(input, ['taskText', 'model', 'clientKind', 'conversation', 'contextWindow', 'pressureTokens'])
      return callHttp('GET', '/project' + query)
    }
    if (name === 'whalesong_recall') return callHttp('GET', '/recall' + queryOf(input, ['id']))
    if (name === 'whalesong_search') return callHttp('GET', '/search' + queryOf(input, ['query', 'limit']))
    if (name === 'whalesong_consult') return callHttp('POST', '/consult', input)
    if (name === 'whalesong_propose') return callHttp('POST', '/propose', input)
    if (name === 'whalesong_confirm') return callHttp('POST', '/confirm', input)
    if (name === 'whalesong_ingest') return callHttp('POST', '/ingest', input)
    throw Object.assign(new Error(`unknown tool: ${name}`), { code: -32602 })
  }

  /** 处理一条 JSON-RPC message；notification 返回 null。 */
  async function handle(message) {
    if (!message || typeof message !== 'object') {
      return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'invalid request' } }
    }
    const { id = null, method, params = {} } = message
    const notification = id === null || id === undefined
    try {
      if (method === 'initialize') {
        const result = {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: { name: SERVER_NAME, version: '0.63.0' },
        }
        return notification ? null : { jsonrpc: '2.0', id, result }
      }
      if (method === 'notifications/initialized' || method?.startsWith('notifications/')) return null
      if (method === 'ping') return notification ? null : { jsonrpc: '2.0', id, result: {} }
      if (method === 'tools/list') {
        return notification ? null : { jsonrpc: '2.0', id, result: { tools: toolSchemas() } }
      }
      if (method === 'tools/call') {
        const name = String(params?.name ?? '')
        const args = params?.arguments && typeof params.arguments === 'object' ? params.arguments : {}
        const response = await callTool(name, args)
        const payload = JSON.stringify(response.body ?? {})
        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: payload }],
            isError: response.ok !== true,
            structuredContent: response.body ?? null,
          },
        }
      }
      return { jsonrpc: '2.0', id, error: { code: -32601, message: `method not found: ${String(method)}` } }
    } catch (error) {
      return {
        jsonrpc: '2.0',
        id,
        error: { code: Number(error?.code) || -32603, message: String(error?.message ?? error) },
      }
    }
  }

  return { handle, callTool, apiBase: base }
}

async function runStdio() {
  const { createInterface } = await import('node:readline')
  const { stdin, stdout } = process
  const server = createMcpServer({
    apiBase: process.env.DSH_WHALESONG_API || DEFAULT_API,
    token: process.env.DSH_WHALESONG_TOKEN || '',
    socketPath: process.env.DSH_WHALESONG_PIPE || '',
  })
  const rl = createInterface({ input: stdin, crlfDelay: Infinity })
  for await (const line of rl) {
    const text = String(line ?? '').trim()
    if (!text) continue
    let message = null
    try {
      message = JSON.parse(text)
    } catch {
      stdout.write(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } }) + '\n')
      continue
    }
    const response = await server.handle(message)
    if (response) stdout.write(JSON.stringify(response) + '\n')
  }
}

const invoked = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
if (invoked) {
  runStdio().catch((error) => {
    process.stderr.write(String(error?.stack ?? error) + '\n')
    process.exitCode = 1
  })
}
