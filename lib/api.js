/**
 * DSH-WHALESONG · 页面用的 JSON 接口
 *
 *   GET  /status   卡片状态 + 四段计数 + 数据源清单
 *   GET  /cards    三张卡的完整 payload（页面展示用）
 *   GET  /prompt   下一轮真正注入的原文
 *   POST /build    建卡 / 重建（body: {force?:boolean}，同源校验）
 *
 * 前缀不是写死一个：宿主热载留下的老实例会继续占着旧前缀，`register` 撞名
 * 会抛。于是注册侧按 ROUTE_PREFIXES 依次试，页面侧按同一张表依次探测；
 * 每个响应都带 `api: API_REV`，页面只认版本对得上的那个前缀。
 *
 * 别的路径一律 404；写路径用 GET 访问 405。响应都是 JSON、no-store。
 */

export const API_REV = 3

// 宿主热载留下的老实例会一直占着旧前缀；每次重载往后挪一格，重启宿主后从第一格重来。
export const ROUTE_PREFIXES = Object.freeze([
  '/whalesong/api',
  ...Array.from({ length: 63 }, (_, index) => `/whalesong/v${index + 2}/api`),
])

const MAX_BODY_BYTES = 64 * 1024

function send(res, status, value, headers = {}) {
  const payload = value && typeof value === 'object' && !Array.isArray(value) ? { ...value, api: API_REV } : value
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

    try {
      if (method === 'GET' || method === 'HEAD') {
        if (route === '/status') return send(res, 200, engine.status())
        if (route === '/cards') return send(res, 200, { ok: true, cards: engine.readCards() })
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
          const sessionId = url.searchParams.get('sessionId') ?? ''
          if (!sessionId) return send(res, 400, { ok: false, reason: 'transcript_missing' })
          return send(res, 200, engine.tailTranscript({
            sessionId,
            timeline: url.searchParams.get('timeline'),
            limit: url.searchParams.get('limit') ?? 20,
            maxChars: url.searchParams.get('maxChars') ?? 4000,
            includeEcho: url.searchParams.get('includeEcho') === 'true',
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
      if (route !== '/build') return send(res, 404, { ok: false, error: 'not-found' })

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
      const result = engine.build({ force: Boolean(body?.force) })
      return send(res, result?.ok === false ? 409 : 200, result)
    } catch (error) {
      return send(res, 500, { ok: false, error: 'internal', message: String(error?.message ?? error) })
    }
  }
}

export const API_PREFIX = ROUTE_PREFIXES[0]
