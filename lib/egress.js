/**
 * 鲸歌 · 出境治理（设计 v4.2 §8 S11）
 *
 * 纯函数，默认 deny：
 *   - 总闸 opt-in 关闭 → egress_disabled
 *   - conversation_private → 永不出境
 *   - owner_private → 仅私聊 + 记录级 egress.allow
 *   - group_visible → opt-in 后可出境
 *   - external/未知 → 拒
 *
 * 出境前文本做路径/凭据占位；本地注入不经过这里。
 */

export const EGRESS_POLICY_VERSION = 'whalesong-egress/1'
export const EGRESS_REASONS = Object.freeze(['egress_disabled', 'egress_denied'])

const CREDENTIAL_PATTERNS = Object.freeze([
  /\b(?:sk-|ghp_|github_pat_)[A-Za-z0-9_-]{8,}\b/g,
  /\bAIza[0-9A-Za-z_-]{20,}\b/g,
  /\b(?:SESSDATA|bili_jct|sessionid|cookie)\s*[:=]\s*[^\s;]+/gi,
])

const PATH_PATTERNS = Object.freeze([
  /[A-Za-z]:\\[^\s<>|]+/g,
  /[A-Za-z]:\/[^\s<>|]+/g,
  /\/Users\/[^\s/]+/g,
  /\/home\/[^\s/]+/g,
])

export function redactForEgress(text) {
  let value = String(text ?? '')
  for (const pattern of CREDENTIAL_PATTERNS) value = value.replace(pattern, '〔凭据〕')
  for (const pattern of PATH_PATTERNS) value = value.replace(pattern, '〔本机〕')
  return value
}

export function egressProfileKey({ optIn = false, audience = 'private' } = {}) {
  return `${EGRESS_POLICY_VERSION}:${optIn ? 'on' : 'off'}:${audience === 'group' ? 'group' : 'private'}`
}

/**
 * @returns {{allowed: boolean, reason: string|null}}
 */
export function canEgress(record = {}, { optIn = false, audience = 'private' } = {}) {
  if (optIn !== true) return { allowed: false, reason: 'egress_disabled' }
  const policy = String(record?.scope?.sharePolicy ?? 'owner_private')
  if (policy === 'conversation_private') return { allowed: false, reason: 'egress_denied' }
  if (policy === 'group_visible') return { allowed: true, reason: null }
  if (policy === 'owner_private') {
    if (audience !== 'private') return { allowed: false, reason: 'egress_denied' }
    if (record?.egress?.allow !== true) return { allowed: false, reason: 'egress_denied' }
    return { allowed: true, reason: null }
  }
  return { allowed: false, reason: 'egress_denied' }
}

/** 返回脱敏后的出境副本；不允许则为 null，调用方记原因码。 */
export function egressRecord(record, options = {}) {
  const verdict = canEgress(record, options)
  if (!verdict.allowed) return { record: null, ...verdict }
  return {
    allowed: true,
    reason: null,
    record: Object.freeze({
      ...record,
      text: redactForEgress(record.text),
      egress: { allow: true, reason: 'opted_in' },
    }),
  }
}

/**
 * v4.5 S14/BUG-9：任务来源会话白名单。
 * - 显式名单含 '*' → 任意会话
 * - 显式名单非空 → 只放名单内
 * - 名单为空 → 本地 owner 私聊默认放行；群聊/外部默认拒
 */
export function conversationAllowed({ request = {}, allowedConversations = [] } = {}) {
  const allowed = Array.isArray(allowedConversations)
    ? allowedConversations.map((id) => String(id ?? '').trim()).filter(Boolean)
    : []
  const conversation = request?.conversation == null ? null : String(request.conversation)
  if (allowed.includes('*')) return true
  if (conversation && allowed.includes(conversation)) return true
  if (allowed.length > 0) return false
  return String(request?.clientKind ?? 'local') === 'local' && (request?.audience ?? 'private') === 'private'
}

export function egressRecords(records, options = {}) {
  const kept = []
  const excluded = []
  for (const record of Array.isArray(records) ? records : []) {
    const result = egressRecord(record, options)
    if (result.allowed) kept.push(result.record)
    else excluded.push({ id: String(record?.id ?? ''), reason: result.reason })
  }
  return { kept, excluded }
}

function normTask(text) {
  return String(text ?? '').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '')
}

/**
 * v4.5 S14：出境唯一判定点。
 * 只做「任务是否复述了不应出境的内容」；记录级白名单仍由 canEgress/egressRecords 负责。
 */
export function assertEgressPayload({
  optIn = false,
  task = '',
  taskOrigin = 'agent_composed',
  deniedFingerprints = [],
  tailFingerprints = [],
} = {}) {
  if (optIn !== true) return { ok: false, reason: 'egress_disabled', detail: 'opt_in_required' }
  if (taskOrigin === 'user_turn') return { ok: true }
  const norm = normTask(task)
  if (norm.length < 4) return { ok: true }
  for (const item of Array.isArray(deniedFingerprints) ? deniedFingerprints : []) {
    if (String(item?.norm ?? '').length >= 6 && norm.includes(String(item.norm))) {
      return {
        ok: false,
        reason: 'egress_denied',
        detail: 'task_contains_denied_record',
        recordId: item.id ?? null,
      }
    }
  }
  for (const item of Array.isArray(tailFingerprints) ? tailFingerprints : []) {
    if (String(item?.norm ?? '').length >= 6 && norm.includes(String(item.norm))) {
      return {
        ok: false,
        reason: 'egress_denied',
        detail: 'task_contains_transcript_excerpt',
        tailId: item.tailId ?? null,
        sessionId: item.sessionId ?? null,
      }
    }
  }
  return { ok: true }
}
