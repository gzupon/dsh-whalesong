/**
 * 鲸歌 · 写入侧契约（设计 v2 §6/§7/§15）
 * 纯函数：尺寸上限、来源/信任、去重、内容回声、audience、状态迁移。
 * 真正落盘与工具接线放到下一步。
 */
import { fallbackEstimator } from './estimator.js'
import { sha256Hex } from './store.js'
import { canEnterIdentity } from './trust.js'

export const WRITE_STATES = Object.freeze([
  'candidate',
  'confirmed',
  'superseded',
  'retracted',
  'expired',
  'stale',
  'disputed',
])

const TRANSITIONS = Object.freeze({
  candidate: ['confirmed', 'retracted'],
  confirmed: ['superseded', 'retracted', 'expired', 'stale', 'disputed'],
  disputed: ['confirmed', 'retracted', 'superseded'],
  stale: ['confirmed', 'expired', 'superseded'],
  superseded: [],
  retracted: [],
  expired: [],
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
    if (!sameScope(row.scope ?? {}, { profile: request.profile ?? scope.profile, owner: request.owner ?? scope.owner, conversation })) continue
    return { ok: false, status: 'duplicate', reason: 'duplicate_content', fingerprint }
  }

  const normalized = normalizeForFingerprint(text)
  if (normalized.length >= 6) {
    const recent = (Array.isArray(recentInjected) ? recentInjected : []).slice(-ECHO_K)
    for (const prompt of recent) {
      if (normalizeForFingerprint(prompt).includes(normalized)) {
        return { ok: false, status: 'rejected', reason: 'content_echo', fingerprint }
      }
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
