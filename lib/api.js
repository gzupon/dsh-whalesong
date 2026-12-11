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
import { captureEndpoint, forwardGuest } from './bridge.js'
import { acquireFileLock } from './lock.js'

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

function bearerToken(req) {
  const header = String(req.headers?.authorization ?? '')
  return header.startsWith('Bearer ') ? header.slice(7).trim() : ''
}

/**
 * 写权限：没配 token 时只认同源（无 Origin 的本机调用也放行）；
 * 配了 config.apiToken 时，同源页面或正确 bearer 都行，其他一律 403。
 */
function authorizeWrite(req, config = {}) {
  const token = String(config?.apiToken ?? '').trim()
  if (!token) return sameOrigin(req)
  if (bearerToken(req) === token) return true
  if (req.headers?.origin) return sameOrigin(req)
  return false
}

function commitMeta(body = {}) {
  return {
    expectedRevision: body?.expectedRevision == null ? null : Number(body.expectedRevision),
    idempotencyKey: body?.idempotencyKey == null ? null : String(body.idempotencyKey),
    actor: body?.actor == null ? null : String(body.actor),
  }
}

/** 写结果到 HTTP：冲突/账本损坏 409，其余失败 400。 */
function writeStatus(result) {
  if (!result || result.ok !== false) return 200
  const reason = String(result.reason ?? '')
  if (reason === 'revision_conflict' || reason === 'ledger_corrupt' || reason === 'service_locked' || reason === 'already-built') return 409
  if (reason === 'unauthorized_scope') return 403
  if (reason === 'commit_failed') return 500
  return 400
}

/**
 * 跨进程提交锁：只包住 engine 的同步读-改-写，不包网络转发。
 * 拿不到锁直接 service_locked（409），不排队；意外异常统一记 commit_failed（500）。
 */
function commitLocked(engine, config, operation) {
  const run = () => {
    try {
      return operation()
    } catch (error) {
      return { ok: false, reason: 'commit_failed', message: String(error?.message ?? error).slice(0, 500) }
    }
  }
  const stateDir = String(engine?.stateDir ?? '').trim()
  if (!stateDir) return run()
  const lock = acquireFileLock(stateDir, { ttlMs: Number(config?.lock?.ttlMs) || 30_000 })
  if (!lock.ok) return { ok: false, reason: lock.reason ?? 'service_locked', holder: lock.holder ?? null }
  try {
    return run()
  } finally {
    lock.release()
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

export function createApiHandler({ engineFor, prefix = ROUTE_PREFIXES[0], config = {}, fetchImpl = null, consult = null } = {}) {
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
        if (route === '/capture/status') {
          const endpoint = captureEndpoint(config)
          if (!endpoint) return send(res, 200, { ok: true, configured: false })
          if (endpoint.ok !== true) return send(res, 200, { ok: false, configured: true, reason: endpoint.reason })
          let probe = null
          try {
            const who = new URL('/whoami', endpoint.url)
            const controller = new AbortController()
            const timer = setTimeout(() => controller.abort(), 3000)
            try {
              const response = await (fetchImpl ?? globalThis.fetch)(who.toString(), { signal: controller.signal, headers: { accept: 'application/json' } })
              const raw = await response.text()
              let body = null
              try {
                body = raw ? JSON.parse(raw) : null
              } catch {
                body = null
              }
              probe = {
                ok: response.ok === true && !(body && body.ok === false),
                status: response.status,
                plugin: body?.plugin ?? null,
                version: body?.version ?? null,
                home: body?.home === true,
                writable: body?.writable === true,
                bridge: Boolean(body?.bridge),
              }
            } finally {
              clearTimeout(timer)
            }
          } catch (error) {
            probe = { ok: false, reason: 'capture_unavailable', message: String(error?.message ?? error) }
          }
          return send(res, 200, { ok: probe?.ok === true, configured: true, endpoint: endpoint.url, probe })
        }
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
        if (route === '/subagent/records') {
          if (typeof engine.listSubagentRecords !== 'function') return send(res, 501, { ok: false, error: 'no-subagent-records' })
          return send(res, 200, engine.listSubagentRecords())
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
        if (route === '/transcript/sessions') {
          if (typeof engine.transcriptSessions !== 'function') return send(res, 501, { ok: false, error: 'no-transcript-sessions' })
          return send(res, 200, engine.transcriptSessions({
            timeline: url.searchParams.get('timeline'),
            currentSessionId: url.searchParams.get('sessionId'),
            limit: url.searchParams.get('limit') ?? 20,
          }))
        }
        if (route === '/transcript/tail') {
          if (typeof engine.tailTranscript !== 'function') return send(res, 501, { ok: false, error: 'no-transcript' })
          // sessionId 可省：省了就看服务侧 timeline 映射，把同 timeline 的会话聚合起来。
          return send(res, 200, engine.tailTranscript({
            sessionId: url.searchParams.get('sessionId') ?? null,
            timeline: url.searchParams.get('timeline') ?? null,
            excludeSessionId: url.searchParams.get('excludeSessionId') ?? null,
            limit: url.searchParams.get('limit') ?? 20,
            maxChars: url.searchParams.get('maxChars') ?? 4000,
            includeEcho: url.searchParams.get('includeEcho') === 'true',
            includeAssistant: url.searchParams.get('includeAssistant') !== 'false',
            since: url.searchParams.get('since'),
            until: url.searchParams.get('until'),
            speaker: url.searchParams.get('speaker'),
          }))
        }
        if (route === '/build') {
          return send(res, 405, { ok: false, error: 'use-post' }, { allow: 'POST' })
        }
        return send(res, 404, { ok: false, error: 'not-found' })
      }
      if (method === 'PATCH') {
        if (!authorizeWrite(req, config)) return send(res, 403, { ok: false, error: 'cross-origin' })
        const match = route.match(/^\/records\/([^/]+)\/egress$/)
        if (!match) return send(res, 404, { ok: false, error: 'not-found' })
        let raw = ''
        try {
          raw = await readBody(req)
        } catch (error) {
          return send(res, error?.code === 'too-large' ? 413 : 400, { ok: false, error: error?.code === 'too-large' ? 'too-large' : 'bad-body' })
        }
        let body = {}
        if (String(raw).trim()) {
          try { body = JSON.parse(raw) } catch { return send(res, 400, { ok: false, error: 'bad-json' }) }
        }
        const result = commitLocked(engine, config, () => engine.setRecordEgress({
          id: decodeURIComponent(match[1]),
          allow: body?.allow === true,
          reason: body?.reason ?? null,
          ...commitMeta(body),
        }))
        return send(res, writeStatus(result), result)
      }
      if (method !== 'POST') {
        return send(res, 405, { ok: false, error: 'read-only' }, { allow: 'GET, HEAD, PATCH, POST' })
      }
      if (route !== '/bridge/say' && !authorizeWrite(req, config)) return send(res, 403, { ok: false, error: 'cross-origin' })
      const WRITE_ROUTES = ['/build', '/consult', '/pending/settings', '/budget/settings', '/transcript', '/pending/adjudicate', '/propose', '/confirm', '/revise', '/retract', '/resolve', '/purge', '/promote', '/ingest', '/bridge/say']
      if (!WRITE_ROUTES.includes(route)) return send(res, 404, { ok: false, error: 'not-found' })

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
      const meta = commitMeta(body)
      if (route === '/bridge/say') {
        if (config?.bridge?.enabled !== true) return send(res, 403, { ok: false, reason: 'bridge_disabled' })
        const token = String(config?.bridge?.token ?? '').trim()
        // 桥是写入口：开了就必须有 token，空 token 直接拒，不给本机任意进程留缝。
        if (!token) return send(res, 503, { ok: false, reason: 'bridge_token_required' })
        if (bearerToken(req) !== token) return send(res, 403, { ok: false, error: 'unauthorized' })
        const result = commitLocked(engine, config, () => engine.bridgeSay({
          guest: body?.guest,
          speakerId: body?.speakerId,
          text: body?.text,
          readFrom: body?.readFrom && typeof body.readFrom === 'object' ? body.readFrom : null,
          actor: body?.actor == null ? null : String(body.actor),
        }))
        // 配了 dsh-fish 回环投递口就顺手转投；失败不回滚 —— 本地队列与候选还在。
        let capture = null
        const endpoint = captureEndpoint(config)
        if (result?.ok) {
          if (endpoint) {
            capture = await forwardGuest({
              endpoint,
              guest: body?.guest,
              speakerId: body?.speakerId,
              text: body?.text,
              fetchImpl: fetchImpl ?? globalThis.fetch,
            })
            if (typeof engine.noteBridgeCapture === 'function') {
              engine.noteBridgeCapture({
                capture,
                guest: body?.guest,
                pendingId: result?.pending?.id ?? null,
              })
            }
          } else if (config?.bridge?.captureUrl) {
            capture = { ok: false, reason: endpoint?.reason ?? 'capture_disabled' }
          }
        }
        return send(res, writeStatus(result), capture ? { ...result, capture } : result)
      }
      if (route === '/consult') {
        if (typeof consult !== 'function') return send(res, 501, { ok: false, error: 'no-consult' })
        const task = String(body?.task ?? '').trim()
        if (!task) return send(res, 400, { ok: false, error: 'missing-task' })
        const result = await consult({ task, taskOrigin: body?.taskOrigin ?? 'agent_composed', model: body?.model ?? null })
        return send(res, 200, result)
      }
      if (route === '/transcript') {
        // §16：一轮子代理转写，只追加回执；正文不在请求里，planId 必填。
        if (typeof engine.recordConsultRound !== 'function') return send(res, 501, { ok: false, error: 'no-transcript' })
        const planId = String(body?.planId ?? '').trim()
        if (!planId) return send(res, 400, { ok: false, error: 'missing-plan-id' })
        const tokens = Number.isFinite(Number(body?.tokens)) ? Number(body.tokens) : null
        const result = commitLocked(engine, config, () => engine.recordConsultRound({
          childId: body?.childId == null ? null : String(body.childId),
          planId,
          model: body?.model == null ? null : String(body.model),
          tokens,
          readFrom: body?.readFrom && typeof body.readFrom === 'object' ? body.readFrom : null,
          writeRefs: Array.isArray(body?.writeRefs) ? body.writeRefs.map(String) : [],
          transport: body?.transport == null ? null : String(body.transport),
          endpoint: body?.endpoint == null ? null : String(body.endpoint).slice(0, 200),
          usage: body?.usage && typeof body.usage === 'object' ? body.usage : null,
          status: body?.status == null ? null : String(body.status),
        }))
        if (result?.ok !== true) {
          if (result?.reason === 'service_locked') return send(res, 409, result)
          return send(res, 500, { ok: false, error: 'transcript_write_failed', reason: result?.reason ?? null })
        }
        return send(res, 200, {
          ok: true,
          at: result.entry?.at ?? null,
          sessionId: result.entry?.sessionId ?? null,
          planId: result.entry?.planId ?? null,
          tokens: result.entry?.tokens ?? null,
          transport: result.entry?.transport ?? null,
          status: result.entry?.status ?? null,
        })
      }
      if (route === '/build') {
        const result = commitLocked(engine, config, () => engine.build({ force: Boolean(body?.force), ...meta }))
        return send(res, writeStatus(result), result)
      }
      if (route === '/pending/settings') {
        const result = engine.setPendingSettings({
          autoDiscardStale: body?.autoDiscardStale,
          autoApprove: body?.autoApprove,
        })
        if (result?.reason === 'service_locked') return send(res, 409, result)
        if (result?.reason === 'invalid_setting') return send(res, 400, result)
        return send(res, 200, result)
      }
      if (route === '/budget/settings') {
        if (typeof engine.setBudgetSettings !== 'function') return send(res, 501, { ok: false, error: 'no-budget-settings' })
        const result = engine.setBudgetSettings({
          promptBudgetTokens: body?.promptBudgetTokens,
          layerCaps: body?.layerCaps,
        })
        if (result?.reason === 'service_locked') return send(res, 409, result)
        if (result?.ok === false) return send(res, 400, result)
        return send(res, 200, result)
      }
      if (route === '/pending/adjudicate' || route === '/confirm') {
        const queue = String(body?.queue ?? 'write')
        const id = String(body?.id ?? '')
        const action = String(body?.action ?? (queue === 'write' ? 'approve' : 'confirm'))
        if (!id) return send(res, 400, { ok: false, error: 'missing-id' })
        const result = commitLocked(engine, config, () => queue === 'write'
          ? engine.confirmWriteProposal(id, { action: action === 'reject' ? 'reject' : 'approve', ...meta })
          : engine.confirmProposal(id, { action: action === 'reject' ? 'reject' : 'confirm', ...meta }))
        return send(res, writeStatus(result), result)
      }
      if (route === '/propose') {
        const result = commitLocked(engine, config, () => engine.writeCandidate({
          text: String(body?.text ?? ''),
          kind: body?.kind ?? 'memory',
          originKind: body?.originKind ?? 'user_event',
          evidenceKind: body?.evidenceKind ?? 'user_explicit',
          audience: body?.audience ?? 'private',
          sharePolicy: body?.sharePolicy ?? 'owner_private',
          conversation: body?.conversation ?? null,
          apply: true,
          evidenceHints: Array.isArray(body?.evidenceHints) ? body.evidenceHints : [],
          readFrom: body?.readFrom && typeof body.readFrom === 'object' ? body.readFrom : null,
          modelId: body?.modelId == null ? null : String(body.modelId),
          request: { audience: body?.audience ?? 'private' },
          ...meta,
        }))
        return send(res, writeStatus(result), result)
      }
      if (route === '/revise') {
        const result = commitLocked(engine, config, () => engine.reviseRecord({ id: String(body?.id ?? ''), text: String(body?.text ?? ''), ...meta }))
        return send(res, writeStatus(result), result)
      }
      if (route === '/retract') {
        const result = commitLocked(engine, config, () => engine.retractRecord({ id: String(body?.id ?? ''), reason: body?.reason ?? null, ...meta }))
        return send(res, writeStatus(result), result)
      }
      if (route === '/resolve') {
        const result = commitLocked(engine, config, () => engine.resolveConflict({
          winnerId: String(body?.winnerId ?? ''),
          loserIds: Array.isArray(body?.loserIds) ? body.loserIds : [],
          decision: body?.decision === 'retract' ? 'retract' : 'supersede',
          ...meta,
        }))
        return send(res, writeStatus(result), result)
      }
      if (route === '/purge') {
        // purge 是控制面操作：默认关，开了还要显式确认；普通写入不会走到这里。
        if (config?.allowPurge !== true) {
          return send(res, 403, { ok: false, error: 'purge_forbidden', hint: 'config.allowPurge=true 才开放' })
        }
        if (body?.confirmation !== true) return send(res, 400, { ok: false, error: 'confirm_required' })
        const result = commitLocked(engine, config, () => engine.purgeRecord({ id: String(body?.id ?? ''), ...meta }))
        return send(res, writeStatus(result), result)
      }
      if (route === '/promote') {
        const result = commitLocked(engine, config, () => engine.promoteToCore({
          id: String(body?.id ?? ''),
          confirmation: body?.confirmation === true,
          ...meta,
        }))
        return send(res, writeStatus(result), result)
      }
      if (body?.cursor != null && typeof body.cursor !== 'object') {
        return send(res, 400, { ok: false, error: 'bad_cursor' })
      }
      const result = commitLocked(engine, config, () => engine.ingestSource({
        source: body?.source ?? 'session-transcript',
        cursor: body?.cursor ?? null,
        ...meta,
      }))
      return send(res, writeStatus(result), result)
    } catch (error) {
      return send(res, 500, { ok: false, error: 'internal', message: String(error?.message ?? error) })
    }
  }
}

export const API_PREFIX = ROUTE_PREFIXES[0]
