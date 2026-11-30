/**
 * 鱼的记忆 · 跨人格授权（TTL 临时 Token）
 *
 * 默认拒绝：没有令牌的跨人格读取一律不通过。
 *
 * 流程：
 *   1. 认知层 / 外部 Agent `request`：说明「想读哪个包、为什么、要哪几条」
 *   2. 用户 `confirm`：真的同意了，才发一张 TTL 令牌（默认 10 分钟）
 *   3. 带令牌 `verify` → `consume`（一次性）→ 读 → 立刻写审计
 *
 * 令牌只存在内存里，进程重启即失效 —— 这是有意的：授权不该跨重启。
 */
export const TOKEN_DEFAULTS = { ttlMinutes: 10, maxPending: 20 }

let counter = 0
function nextId(prefix) {
  counter += 1
  return `${prefix}-${Date.now().toString(36)}-${counter.toString(36)}`
}

export function createTokenStore(options = {}) {
  const now = typeof options.now === 'function' ? options.now : () => Date.now()
  const ttlMinutes = Math.max(1, Number(options.ttlMinutes ?? TOKEN_DEFAULTS.ttlMinutes))
  const maxPending = Math.max(1, Number(options.maxPending ?? TOKEN_DEFAULTS.maxPending))

  /** requestId → 申请 */
  const requests = new Map()
  /** token → 已授权 */
  const tokens = new Map()

  function prune() {
    const at = now()
    for (const [id, request] of requests) {
      // 未确认的申请 30 分钟后作废，免得挂着没人管
      if (at - Number(request.createdAt) > 30 * 60 * 1000) requests.delete(id)
    }
    for (const [token, grant] of tokens) {
      if (at >= Number(grant.expiresAt) || grant.used) tokens.delete(token)
    }
  }

  function request(input = {}) {
    prune()
    const target = String(input.targetPersonaId ?? '').trim()
    const from = String(input.personaId ?? '').trim()
    if (!target) return { ok: false, reason: 'need-target-persona' }
    if (!from) return { ok: false, reason: 'need-persona' }
    if (target === from) {
      // 同一个包不需要授权，直接放行（不占令牌）
      return { ok: true, state: 'same-persona', token: null, reason: 'same-persona' }
    }
    if (requests.size >= maxPending) return { ok: false, reason: 'too-many-pending' }
    const id = nextId('req')
    const record = {
      id,
      personaId: from,
      targetPersonaId: target,
      memoryIds: Array.isArray(input.memoryIds) ? input.memoryIds.map(String).slice(0, 50) : [],
      reason: String(input.reason ?? '').slice(0, 300),
      createdAt: now(),
      state: 'pending',
    }
    requests.set(id, record)
    return { ok: true, state: 'pending', requestId: id, record }
  }

  function confirm(requestId, options2 = {}) {
    prune()
    const record = requests.get(String(requestId ?? ''))
    if (!record) return { ok: false, reason: 'no-such-request' }
    if (record.state !== 'pending') return { ok: false, reason: 'already-handled' }
    if (options2.approve === false) {
      record.state = 'denied'
      record.decidedBy = String(options2.by ?? 'user')
      record.decidedAt = now()
      return { ok: true, state: 'denied', requestId: record.id }
    }
    const token = nextId('tok')
    const expiresAt = now() + ttlMinutes * 60 * 1000
    record.state = 'approved'
    record.decidedBy = String(options2.by ?? 'user')
    record.decidedAt = now()
    tokens.set(token, {
      token,
      requestId: record.id,
      personaId: record.personaId,
      targetPersonaId: record.targetPersonaId,
      memoryIds: record.memoryIds,
      expiresAt,
      used: false,
    })
    return { ok: true, state: 'approved', token, expiresAt, ttlMinutes, requestId: record.id }
  }

  /** 只看这张票行不行，不消耗。 */
  function verify(token, input = {}) {
    prune()
    const grant = tokens.get(String(token ?? ''))
    if (!grant) return { ok: false, reason: 'no-token' }
    if (grant.used) return { ok: false, reason: 'used' }
    if (now() >= Number(grant.expiresAt)) return { ok: false, reason: 'expired' }
    const target = String(input.targetPersonaId ?? '').trim()
    if (target && target !== grant.targetPersonaId) return { ok: false, reason: 'wrong-persona' }
    return {
      ok: true,
      reason: 'granted',
      grant: {
        personaId: grant.personaId,
        targetPersonaId: grant.targetPersonaId,
        memoryIds: grant.memoryIds,
        expiresAt: grant.expiresAt,
        expiresInSeconds: Math.max(0, Math.round((grant.expiresAt - now()) / 1000)),
      },
    }
  }

  /** 一次性使用：校验通过后立刻作废。 */
  function consume(token, input = {}) {
    const result = verify(token, input)
    if (!result.ok) return result
    const grant = tokens.get(String(token))
    grant.used = true
    tokens.delete(String(token))
    return { ...result, consumed: true }
  }

  function list() {
    prune()
    return {
      pending: Array.from(requests.values()).filter((row) => row.state === 'pending'),
      tokens: Array.from(tokens.values()).map((row) => ({
        targetPersonaId: row.targetPersonaId,
        expiresInSeconds: Math.max(0, Math.round((row.expiresAt - now()) / 1000)),
      })),
      ttlMinutes,
    }
  }

  return { request, confirm, verify, consume, list, prune, ttlMinutes }
}
