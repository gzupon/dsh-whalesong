/**
 * 鲸歌 · 写入侧契约（设计 v4.3 §5/§6/§7/§17）
 * 纯函数：尺寸上限、来源/信任、去重合并、内容回声、audience、状态迁移。
 * 状态词表只有 candidate/active/superseded/retracted/expired/stale/disputed/archived，
 * 没有 confirmed——confirm 是把 candidate 映射成 active，不是状态名。
 */
import { fallbackEstimator } from './estimator.js'
import { sha256Hex } from './store.js'
import { canEnterIdentity } from './trust.js'

export const WRITE_STATES = Object.freeze([
  'candidate',
  'active',
  'superseded',
  'retracted',
  'expired',
  'stale',
  'disputed',
  'archived',
])

const TRANSITIONS = Object.freeze({
  candidate: ['active', 'retracted', 'archived'],
  active: ['superseded', 'retracted', 'expired', 'stale', 'disputed', 'archived'],
  disputed: ['active', 'superseded', 'retracted', 'archived'],
  stale: ['active', 'expired', 'superseded', 'archived'],
  superseded: ['archived'],
  retracted: ['archived'],
  expired: ['archived'],
  archived: [],
})

export const SHARE_POLICIES = Object.freeze(['owner_private', 'conversation_private', 'group_visible'])
export const SIZE_CAPS = Object.freeze({ identity: 400, memory: 1000, event: 1000 })
export const ECHO_K = 20

export function canTransition(from, to) {
  return Boolean(TRANSITIONS[from]?.includes(to))
}

export function transition(record = {}, to, { at = null, reason = null } = {}) {
  const from = String(record.status ?? 'candidate')
  if (!canTransition(from, to)) {
    return { ok: false, reason: 'invalid_transition', from, to }
  }
  return {
    ok: true,
    record: Object.freeze({
      ...record,
      status: to,
      updatedAt: at ?? record.updatedAt ?? null,
      transitionReason: reason,
    }),
  }
}

/**
 * 原子拆分（C5）：超过尺寸帽的记录按句边界切成几段完整句子，绝不从句子中间截断。
 * 单句本身超帽 → null（调用方按 write_oversized 拒收，不偷偷截半句）。
 */
export function splitAtomic(text, capTokens, estimator = fallbackEstimator()) {
  const plain = String(text ?? '').trim()
  if (!plain) return []
  const measure = estimator && typeof estimator.estimate === 'function' ? estimator : fallbackEstimator()
  if (measure.estimate(plain) <= capTokens) return [plain]
  const units = plain.match(/[^\n。！？!?；;]+[。！？!?；;]*|\n+/g) ?? [plain]
  const chunks = []
  let current = ''
  for (const unit of units) {
    const next = current + unit
    if (measure.estimate(next) <= capTokens) {
      current = next
      continue
    }
    if (current.trim()) chunks.push(current.trim())
    if (measure.estimate(unit) > capTokens) return null
    current = unit
  }
  if (current.trim()) chunks.push(current.trim())
  return chunks.length > 0 ? chunks : null
}

function normalizeForFingerprint(text) {
  return String(text ?? '').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '')
}

export function contentFingerprint(text) {
  return sha256Hex(normalizeForFingerprint(text))
}

function sameScope(a = {}, b = {}) {
  return String(a.profile ?? '') === String(b.profile ?? '') &&
    String(a.owner ?? '') === String(b.owner ?? '') &&
    String(a.conversation ?? '') === String(b.conversation ?? '')
}

/**
 * @param {object} input
 * @param {object} input.record       待写记录 {kind,text,scope,trustTier,...}
 * @param {object[]} [input.existing] 已有记录
 * @param {string[]} [input.recentInjected] 最近注入过的提示段正文（最多取最后 K 条）
 * @param {{audience?: 'private'|'group', conversation?: string|null, profile?: string, owner?: string}} [input.request]
 */
export function validateWrite({ record = {}, existing = [], recentInjected = [], request = {} } = {}) {
  const text = String(record.text ?? '').trim()
  const kind = String(record.kind ?? 'memory')
  const cap = SIZE_CAPS[kind] ?? SIZE_CAPS.memory
  if (!text) return { ok: false, status: 'rejected', reason: 'empty_text' }
  const tokens = fallbackEstimator().estimate(text)
  if (tokens > cap) return { ok: false, status: 'rejected', reason: 'write_oversized', tokens, cap }
  if (kind === 'identity' && !canEnterIdentity(record)) {
    return { ok: false, status: 'rejected', reason: 'identity_not_allowed', trustTier: record.trustTier ?? 'unknown' }
  }

  const scope = record.scope && typeof record.scope === 'object' ? record.scope : {}
  const conversation = request.conversation ?? scope.conversation ?? null
  const audience = request.audience ?? 'private'
  const sharePolicy = scope.sharePolicy ?? 'owner_private'
  if (!SHARE_POLICIES.includes(sharePolicy)) return { ok: false, status: 'rejected', reason: 'invalid_share_policy' }
  // v3 §7：conversation 级记录必须 conversation_private，反向也成立。
  if (conversation != null && sharePolicy !== 'conversation_private') {
    return { ok: false, status: 'rejected', reason: 'invalid_share_policy' }
  }
  if (conversation == null && sharePolicy === 'conversation_private') {
    return { ok: false, status: 'rejected', reason: 'invalid_share_policy' }
  }
  if (conversation == null) {
    if (audience === 'group' && sharePolicy !== 'group_visible') {
      return { ok: false, status: 'rejected', reason: 'private_in_group' }
    }
    if (audience === 'private' && sharePolicy === 'group_visible') {
      return { ok: false, status: 'rejected', reason: 'group_shared_in_private' }
    }
  }
  if (scope.conversation != null && conversation != null && String(scope.conversation) !== String(conversation)) {
    return { ok: false, status: 'rejected', reason: 'scope_mismatch' }
  }

  const fingerprint = contentFingerprint(text)
  for (const row of Array.isArray(existing) ? existing : []) {
    if (contentFingerprint(row.text) !== fingerprint) continue
    // 跨分区同内容不能合并证据：core 记录不该被外部证据加硬。
    if (String(row.partition ?? 'core') !== String(record.partition ?? 'core')) continue
    if (!sameScope(row.scope ?? {}, { profile: request.profile ?? scope.profile, owner: request.owner ?? scope.owner, conversation })) continue
    // C7：同一内容但带着独立新证据（sourceId 没在旧记录里出现过）→ 合并，不是拒绝。
    const known = new Set((Array.isArray(row.evidence) ? row.evidence : []).map((item) => String(item?.sourceId ?? '')))
    const fresh = (Array.isArray(record.evidence) ? record.evidence : []).filter(
      (item) => item && item.sourceId && !known.has(String(item.sourceId)),
    )
    if (fresh.length > 0) {
      return {
        ok: true,
        status: 'merge',
        reason: 'duplicate_content',
        fingerprint,
        tokens,
        mergeInto: String(row.id ?? ''),
        mergeEvidence: fresh,
      }
    }
    return { ok: false, status: 'duplicate', reason: 'duplicate_content', fingerprint }
  }

  // 回声兜底：既认正文（本进程最近计划），也认持久环里的指纹（重启后仍在）。
  const normalized = normalizeForFingerprint(text)
  if (normalized.length >= 6) {
    const recent = (Array.isArray(recentInjected) ? recentInjected : []).slice(-ECHO_K)
    for (const item of recent) {
      if (typeof item === 'string') {
        if (normalizeForFingerprint(item).includes(normalized)) {
          return { ok: false, status: 'rejected', reason: 'content_echo', fingerprint }
        }
        continue
      }
      if (!item || typeof item !== 'object') continue
      const candidateHash = sha256Hex(normalized)
      if (item.hash && item.hash === candidateHash) {
        return { ok: false, status: 'rejected', reason: 'content_echo', fingerprint }
      }
      const head = normalizeForFingerprint(item.head4)
      const tail = normalizeForFingerprint(item.tail4)
      if (head.length < 2 || tail.length < 2) continue
      if (!normalized.includes(head) || !normalized.includes(tail)) continue
      if (Number.isFinite(Number(item.normChars))) {
        const expected = Number(item.normChars)
        if (Math.abs(expected - normalized.length) > Math.max(8, expected * 0.2)) continue
      }
      return { ok: false, status: 'rejected', reason: 'content_echo', fingerprint }
    }
  }

  return {
    ok: true,
    status: 'accepted',
    reason: null,
    fingerprint,
    tokens,
    cap,
    record: Object.freeze({ ...record, kind, text, scope: { ...scope, conversation, sharePolicy } }),
  }
}
