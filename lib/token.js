/**
 * 鱼的记忆 · 跨人格令牌（第二版）
 *
 * 跨包读记忆是例外，不是默认能力：没有一张「人点头」发出来的票，就不给读。
 * 所以这里的规则刻意窄：
 *   - 申请只登记，确认动作要单独来一次；approve === false 就是拒绝；
 *   - 票只在内存里，进程重启即失效（授权不该跨重启）；
 *   - 票一次性、有 TTL，verify 只看不耗，consume 才作废；
 *   - 默认拒绝：token 缺失、过期、已用、目标对不上，全部返回 ok:false。
 *
 * 每个目标挂起的申请最多 maxPending 条，避免有人用申请把队列塞满。
 * 模块不读盘、不联网，所有时间从传入的 now 取。
 */
import { randomBytes } from 'node:crypto'

export const TOKEN_DEFAULTS = Object.freeze({ ttlMinutes: 10, maxPending: 20 })

/** 没人处理的老申请自动作废，免得内存和列表里一直挂着。 */
const PENDING_TTL_MS = 30 * 60 * 1000

function toMs(value, fallback = Date.now()) {
  if (value instanceof Date) return value.getTime()
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return fallback
}

/** now 既可能是函数（引擎传 this.now），也可能是毫秒数或 Date。 */
function clockOf(now) {
  if (typeof now === 'function') return () => now()
  return () => now
}

function clip(value, max) {
  const text = String(value ?? '').trim()
  return text.length <= max ? text : `${text.slice(0, Math.max(0, max - 1))}…`
}

function shortId(prefix) {
  return `${prefix}_${randomBytes(6).toString('hex')}`
}

function publicRequest(row) {
  return {
    id: row.id,
    from: row.from,
    to: row.to,
    reason: row.reason ?? '',
    createdAt: row.createdAt ?? null,
    state: row.state,
  }
}

export function createTokenStore(options = {}) {
  const clock = clockOf(options.now)
  const now = () => toMs(clock())
  const ttlMinutes = Math.max(1, Number(options.ttlMinutes ?? TOKEN_DEFAULTS.ttlMinutes) || TOKEN_DEFAULTS.ttlMinutes)
  const maxPending = Math.max(
    1,
    Math.floor(Number(options.maxPending ?? TOKEN_DEFAULTS.maxPending) || TOKEN_DEFAULTS.maxPending),
  )

  /** requestId → 申请；一确认就从「挂起」里消失，只剩状态给审计用。 */
  const requests = new Map()
  /** token → 授权凭据；consume 后立刻删除，不留可重放的副本。 */
  const tokens = new Map()

  /** 清理过期/已用的票和陈旧申请；返回清掉的条数，方便调用方观察。 */
  function prune() {
    const at = now()
    let removed = 0
    for (const [id, row] of requests) {
      const decidedAt = Number(row.decidedAt ?? 0)
      const expired = row.state === 'pending'
        ? at - Number(row.createdAt ?? 0) > PENDING_TTL_MS
        : at - decidedAt > PENDING_TTL_MS
      if (expired) {
        requests.delete(id)
        removed += 1
      }
    }
    for (const [token, grant] of tokens) {
      if (grant.used || at >= Number(grant.expiresAt ?? 0)) {
        tokens.delete(token)
        removed += 1
      }
    }
    return removed
  }

  /**
   * 登记一次跨包读取申请。from 缺省为 'self'（契约层会尽量传真实包 id），to 必填。
   * 同一个目标挂起太多就先挡掉——这是对「默认拒绝」的机械保证。
   */
  function request(input = {}) {
    const from = String(input.from ?? input.personaId ?? 'self').trim() || 'self'
    const to = String(input.to ?? input.targetPersonaId ?? input.target ?? '').trim()
    if (!to) return { ok: false, reason: 'need-target' }
    if (to === from) return { ok: false, reason: 'same-persona' }
    prune()
    const pendingForTarget = Array.from(requests.values()).filter(
      (row) => row.state === 'pending' && row.to === to,
    ).length
    if (pendingForTarget >= maxPending) return { ok: false, reason: 'too-many-pending' }

    const record = {
      id: shortId('req'),
      from,
      to,
      reason: clip(input.reason, 300),
      createdAt: now(),
      state: 'pending',
      decidedAt: null,
    }
    requests.set(record.id, record)
    return { ok: true, id: record.id, state: 'pending', request: publicRequest(record) }
  }

  /**
   * 人点头（approve !== false）才发一张 TTL 票；拒绝也留下决定记录。
   * 重复确认返回失败，避免一张申请被点出多张票。
   */
  function confirm(id, config = {}) {
    prune()
    const key = String(id ?? '').trim()
    if (!key) return { ok: false, reason: 'need-id' }
    const record = requests.get(key)
    if (!record) return { ok: false, reason: 'not-found' }
    if (record.state !== 'pending') return { ok: false, reason: 'already-handled' }

    const approve = config?.approve !== false
    record.decidedAt = now()
    if (!approve) {
      record.state = 'denied'
      return { ok: true, id: key, state: 'denied', approved: false }
    }

    record.state = 'approved'
    const token = shortId('tok') + randomBytes(18).toString('hex')
    const grant = {
      token,
      requestId: record.id,
      from: record.from,
      to: record.to,
      reason: record.reason,
      createdAt: record.decidedAt,
      expiresAt: record.decidedAt + ttlMinutes * 60 * 1000,
      used: false,
    }
    tokens.set(token, grant)
    return {
      ok: true,
      id: key,
      state: 'approved',
      approved: true,
      token,
      expiresAt: grant.expiresAt,
      ttlMinutes,
      request: publicRequest(record),
    }
  }

  /** 只看票行不行，不消耗。目标对不上也拒绝（票绑定目标包）。 */
  function verify(token, config = {}) {
    const key = String(token ?? '').trim()
    if (!key) return { ok: false, reason: 'no-token' }
    const grant = tokens.get(key)
    if (!grant) return { ok: false, reason: 'no-token' }
    if (grant.used) {
      tokens.delete(key)
      return { ok: false, reason: 'used' }
    }
    if (now() >= Number(grant.expiresAt ?? 0)) {
      tokens.delete(key)
      return { ok: false, reason: 'expired' }
    }
    const to = String(config.to ?? config.targetPersonaId ?? '').trim()
    if (to && to !== grant.to) return { ok: false, reason: 'wrong-target' }
    return {
      ok: true,
      reason: 'granted',
      expiresAt: grant.expiresAt,
      request: {
        id: grant.requestId,
        from: grant.from,
        to: grant.to,
        reason: grant.reason,
        expiresAt: grant.expiresAt,
        grantedAt: grant.createdAt,
      },
    }
  }

  /** 一次性：校验通过立刻作废，之后 verify / consume 都只能拿到失败。 */
  function consume(token, config = {}) {
    const checked = verify(token, config)
    if (!checked.ok) return checked
    const key = String(token).trim()
    const grant = tokens.get(key)
    if (!grant) return { ok: false, reason: 'no-token' }
    grant.used = true
    tokens.delete(key)
    const record = requests.get(grant.requestId)
    if (record) record.state = 'consumed'
    return { ...checked, consumed: true }
  }

  /** 只列还没被处理的申请；已批准/拒绝/已用掉的都不再显示。 */
  function list() {
    prune()
    return Array.from(requests.values())
      .filter((row) => row.state === 'pending')
      .map((row) => ({ ...publicRequest(row) }))
  }

  return { request, confirm, verify, consume, list, prune, ttlMinutes, maxPending }
}
