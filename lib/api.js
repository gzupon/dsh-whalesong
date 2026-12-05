/**
 * DSH-WHALESONG · 页面与只读服务接口
 *
 *   GET  /status   卡片状态 + 四段计数 + 数据源清单 + 协议/审计/恢复
 *   GET  /cards    三张卡的完整 payload（页面展示用）
 *   GET  /prompt   下一轮真正注入的原文
 *   POST /build    建卡 / 重建（body: {force?:boolean}，同源校验）
 *   GET  /project  冻结一份计划（local 或 egress）
 *   GET  /plan/<planId>    计划摘要或 plan_stale
 *   GET  /served/<planId>  served-plan 台账摘要
 *   GET  /recall?id=…     按 id 回查
 *   GET  /search?q=…      字面检索
 *   GET  /transcript/tail 原文回查（本机、双帽）
 *
 * 前缀不是写死一个：宿主热载留下的老实例会继续占着旧前缀，`register` 撞名
 * 会抛。于是注册侧按 ROUTE_PREFIXES 依次试，页面侧按同一张表依次探测；
 * 每个响应都带 `api: API_REV`，页面只认版本对得上的那个前缀。
 *
 * 别的路径一律 404；写路径用 GET 访问 405。响应都是 JSON、no-store。
 */
import { PROTOCOL_VERSION, SUPPORTED_PROTOCOLS, negotiateProtocol } from './protocol.js'

export const API_REV = 4

// 宿主热载留下的老实例会一直占着旧前缀；每次重载往后挪一格，重启宿主后从第一格重来。
export const ROUTE_PREFIXES = Object.freeze([
  '/whalesong/api',
  ...Array.from({ length: 63 }, (_, index) => `/whalesong/v${index + 2}/api`),
])

const MAX_BODY_BYTES = 64 * 1024

function send(res, status, value, headers = {}) {
  const payload = value && typeof value === 'object' && !Array.isArray(value)
    ? { ...value, api: API_REV, protocolVersion: PROTOCOL_VERSION }
    : value
  const body = JSON.stringify(payload)
  if (typeof res.writeHead === 'function') {
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      ...headers,
    })
  }
  if (typeof res.end === 'function') res.end(body)
}

function readBody(req, limit = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > limit) {
        const error = new Error('too-large')
        error.code = 'too-large'
        reject(error)
        if (typeof req.destroy === 'function') req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

function sameOrigin(req) {
  const origin = req.headers?.origin
  if (!origin) return true
  try {
    return new URL(origin).host === String(req.headers?.host ?? '')
  } catch {
    return false
  }
}

/** 客户端只能请求这几项；timeline 由服务侧 principal 映射，不接受自报。 */
function requestFromQuery(url) {
  const request = {}
  for (const key of ['profile', 'owner', 'conversation', 'audience', 'clientKind']) {
    const value = url.searchParams.get(key)
    if (value != null && String(value).trim() !== '') request[key] = value
  }
  return request
}

export function createApiHandler({ engineFor, prefix = ROUTE_PREFIXES[0] } = {}) {
  const mount = String(prefix ?? ROUTE_PREFIXES[0])
  return async function handle(req, res) {
    let url
    try {
      url = new URL(String(req.url ?? '/'), 'http://127.0.0.1')
    } catch {
      return send(res, 400, { ok: false, error: 'bad-url' })
    }
    if (!url.pathname.startsWith(mount)) return send(res, 404, { ok: false, error: 'not-found' })

    const route = url.pathname.slice(mount.length) || '/'
    const method = String(req.method ?? 'GET').toUpperCase()
    const engine = typeof engineFor === 'function' ? engineFor() : null
    if (!engine) return send(res, 500, { ok: false, error: 'no-engine' })

    // S5：协议版本协商。没带按当前；不认识就整体拒，不猜（/status 例外，用来报可用版本）。
    const requestedProtocol = url.searchParams.get('protocolVersion') ?? req.headers?.['x-whalesong-protocol'] ?? null
    const negotiated = negotiateProtocol(requestedProtocol)
    if (!negotiated.ok && route !== '/status') {
      return send(res, 400, {
        ok: false,
        error: 'protocol_unsupported',
        reason: 'protocol_unsupported',
        version: negotiated.version,
        supported: [...SUPPORTED_PROTOCOLS],
      })
    }

    try {
      if (method === 'GET' || method === 'HEAD') {
        if (route === '/status') return send(res, 200, engine.status())
        if (route === '/cards') return send(res, 200, { ok: true, cards: engine.readCards() })
        if (route === '/project') {
          if (typeof engine.project !== 'function') return send(res, 501, { ok: false, error: 'no-project' })
          return send(res, 200, engine.project({
            request: requestFromQuery(url),
            taskText: url.searchParams.get('taskText') ?? '',
            contextWindow: url.searchParams.get('contextWindow'),
            pressureTokens: url.searchParams.get('pressureTokens'),
            model: url.searchParams.get('model'),
          }))
        }
        if (route.startsWith('/plan/')) {
          const planId = decodeURIComponent(route.slice('/plan/'.length))
          if (!planId || typeof engine.planById !== 'function') return send(res, 404, { ok: false, error: 'not-found' })
          return send(res, 200, engine.planById(planId))
        }
        if (route.startsWith('/served/')) {
          const planId = decodeURIComponent(route.slice('/served/'.length))
          if (!planId || typeof engine.servedPlanById !== 'function') return send(res, 404, { ok: false, error: 'not-found' })
          return send(res, 200, engine.servedPlanById(planId))
        }
        if (route === '/recall') {
          const id = url.searchParams.get('id') ?? ''
          if (!id) return send(res, 400, { ok: false, error: 'missing-id' })
          return send(res, 200, engine.recallById(id, requestFromQuery(url)))
        }
        if (route === '/search') {
          return send(res, 200, engine.recall({
            query: url.searchParams.get('q') ?? '',
            limit: url.searchParams.get('limit') ?? 6,
            request: requestFromQuery(url),
          }))
        }
        if (route === '/pending') {
          if (typeof engine.listPending !== 'function') return send(res, 501, { ok: false, error: 'no-pending' })
          return send(res, 200, engine.listPending())
        }
        if (route === '/usage') {
          if (typeof engine.usageSummary !== 'function') return send(res, 501, { ok: false, error: 'no-usage' })
          return send(res, 200, engine.usageSummary())
        }
        if (route === '/prompt') {
          if (typeof engine.promptInfo !== 'function') return send(res, 501, { ok: false, error: 'no-prompt' })
          // D10：预览可以带任务文本与窗口；不带就显式标「不含任务相关层」。
          const taskText = url.searchParams.get('taskText')
          const contextWindow = url.searchParams.get('contextWindow')
          const pressureTokens = url.searchParams.get('pressureTokens')
          const runtime = {}
          if (taskText != null) runtime.taskText = taskText.slice(0, 2000)
          if (contextWindow != null && Number.isFinite(Number(contextWindow))) runtime.contextWindow = Number(contextWindow)
          if (pressureTokens != null && Number.isFinite(Number(pressureTokens))) runtime.pressureTokens = Number(pressureTokens)
          const info = engine.promptInfo(runtime)
          return send(res, 200, { ...info, hasTaskText: taskText != null && String(taskText).trim() !== '' })
        }
        if (route === '/transcript/tail') {
          if (typeof engine.tailTranscript !== 'function') return send(res, 501, { ok: false, error: 'no-transcript' })
          // sessionId 可省：省了就看服务侧 timeline 映射，把同 timeline 的会话聚合起来。
          return send(res, 200, engine.tailTranscript({
            sessionId: url.searchParams.get('sessionId') ?? null,
            limit: url.searchParams.get('limit') ?? 20,
            maxChars: url.searchParams.get('maxChars') ?? 4000,
            includeEcho: url.searchParams.get('includeEcho') === 'true',
            includeAssistant: url.searchParams.get('includeAssistant') !== 'false',
            since: url.searchParams.get('since'),
            until: url.searchParams.get('until'),
          }))
        }
        if (route === '/build') {
          return send(res, 405, { ok: false, error: 'use-post' }, { allow: 'POST' })
        }
        return send(res, 404, { ok: false, error: 'not-found' })
      }
      if (method !== 'POST') {
        return send(res, 405, { ok: false, error: 'read-only' }, { allow: 'GET, HEAD' })
      }
      if (!sameOrigin(req)) return send(res, 403, { ok: false, error: 'cross-origin' })
      if (route !== '/build' && route !== '/pending/adjudicate') return send(res, 404, { ok: false, error: 'not-found' })

      let raw = ''
      try {
        raw = await readBody(req)
      } catch (error) {
        return send(res, error?.code === 'too-large' ? 413 : 400, {
          ok: false,
          error: error?.code === 'too-large' ? 'too-large' : 'bad-body',
        })
      }
      let body = {}
      if (String(raw).trim()) {
        try {
          body = JSON.parse(raw)
        } catch {
          return send(res, 400, { ok: false, error: 'bad-json' })
        }
      }
      if (route === '/pending/adjudicate') {
        const queue = String(body?.queue ?? 'write')
        const id = String(body?.id ?? '')
        const action = String(body?.action ?? (queue === 'write' ? 'approve' : 'confirm'))
        if (!id) return send(res, 400, { ok: false, error: 'missing-id' })
        const result = queue === 'write'
          ? engine.confirmWriteProposal(id, { action: action === 'reject' ? 'reject' : 'approve' })
          : engine.confirmProposal(id, { action: action === 'reject' ? 'reject' : 'confirm' })
        return send(res, result?.ok === false ? 409 : 200, result)
      }
      const result = engine.build({ force: Boolean(body?.force) })
      return send(res, result?.ok === false ? 409 : 200, result)
    } catch (error) {
      return send(res, 500, { ok: false, error: 'internal', message: String(error?.message ?? error) })
    }
  }
}

export const API_PREFIX = ROUTE_PREFIXES[0]
