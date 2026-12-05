/**
 * 鲸歌 · 原文只读接入（v4.3 §13.5，P2.5 纯函数层）
 *
 * 只做指针、timeline 可见性、双帽 tail、S13 回声指纹、证据回指判定。
 * 不读真实会话文件、不进投影、不提供 HTTP tail；这些留到 P4。
 */
import { sha256Hex } from './store.js'
import { redactForEgress } from './egress.js'

export const TRANSCRIPT_SCHEMA = 'whalesong/transcripts@1'
export const TRANSCRIPT_CURSOR_SCHEMA = 'whalesong/transcript-cursor@1'
export const TRANSCRIPT_FORMAT_VERSION = 'session.v4'
export const TRANSCRIPT_KEEP_DAYS = 30
export const ECHO_K = 20

export const TRANSCRIPT_REASONS = Object.freeze([
  'transcript_unsupported',
  'transcript_scope_mismatch',
  'transcript_not_owner',
  'transcript_tail_limited',
  'transcript_missing',
  'transcript_echo_suppressed',
  'transcript_egress_forbidden',
])

export function txId(sessionId, offset) {
  return 'tx_' + sha256Hex(`${sessionId}:${offset}`).replace(/^sha256:/, '').slice(0, 24)
}

export function assertTranscriptFormat(version) {
  if (String(version) !== TRANSCRIPT_FORMAT_VERSION) {
    return { ok: false, reason: 'transcript_unsupported', version: String(version ?? '') }
  }
  return { ok: true }
}

/** 只存指针，不存正文。 */
export function transcriptPointer({ sessionId, offset, role, speaker = null, speakerId = null, at = null, text = '', timelineId = null, echoed = false }) {
  if (role !== 'user' && role !== 'assistant') {
    return { ok: false, reason: 'transcript_unsupported', detail: 'role_not_supported' }
  }
  const redacted = redactForEgress(String(text ?? ''))
  return {
    ok: true,
    pointer: {
      schema: TRANSCRIPT_SCHEMA,
      id: txId(sessionId, offset),
      sessionId: String(sessionId),
      offset: Number(offset),
      role,
      speaker: speaker == null ? null : String(speaker),
      speakerId: speakerId == null ? null : String(speakerId),
      at: at == null ? null : String(at),
      textSha256: sha256Hex(redacted),
      timelineId: timelineId == null ? null : String(timelineId),
      echoed: echoed === true,
    },
    text: redacted,
  }
}

/** timeline 窄者优先；conversation 级由调用方先判定。 */
export function transcriptVisible({ request = {}, session = {} } = {}) {
  if (request.clientKind === 'subagent' || request.clientKind === 'external') {
    return { ok: false, reason: 'transcript_egress_forbidden' }
  }
  if (request.owner != null && session.owner != null && String(request.owner) !== String(session.owner)) {
    return { ok: false, reason: 'transcript_not_owner' }
  }
  const recordTimeline = session.timelineId == null ? null : String(session.timelineId)
  const wanted = request.timeline == null ? null : String(request.timeline)
  if (recordTimeline != null && recordTimeline !== wanted) {
    return { ok: false, reason: 'transcript_scope_mismatch' }
  }
  return { ok: true, reason: null }
}

export function injectedRanges(text, layerId = 'identity') {
  const plain = String(text ?? '')
  const normalized = plain.toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '')
  return {
    layerId: String(layerId),
    chars: plain.length,
    normChars: normalized.length,
    head4: plain.slice(0, 4),
    tail4: plain.slice(-4),
    hash: sha256Hex(normalized),
  }
}

function normalize(text) {
  return String(text ?? '').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '')
}

/** S13：命中任一注入区间 → echoed。只抓近似原文，同义改写抓不到。 */
export function isEchoed(text, ranges = []) {
  const candidate = normalize(text)
  if (!candidate) return false
  for (const range of Array.isArray(ranges) ? ranges : []) {
    const head = normalize(range?.head4)
    const tail = normalize(range?.tail4)
    if (head.length >= 3 && !candidate.includes(head)) continue
    if (tail.length >= 3 && !candidate.includes(tail)) continue
    if (head.length >= 3 || tail.length >= 3) return true
  }
  return false
}

/** 条数 + 字符双帽；先到先截，明确 truncated/reason。 */
export function tailMessages(messages, { limit = 20, maxChars = 4000, includeEcho = false } = {}) {
  const capCount = Math.max(0, Math.floor(Number(limit) || 0))
  const capChars = Math.max(0, Math.floor(Number(maxChars) || 0))
  const kept = []
  let chars = 0
  let truncated = false
  for (const message of Array.isArray(messages) ? messages : []) {
    if (message?.echoed && !includeEcho) {
      truncated = true
      continue
    }
    if (kept.length >= capCount) {
      truncated = true
      break
    }
    const text = String(message?.text ?? '')
    if (chars + text.length > capChars) {
      truncated = true
      break
    }
    chars += text.length
    kept.push(message)
  }
  return {
    messages: kept,
    truncated,
    reason: truncated ? 'transcript_tail_limited' : null,
    chars,
  }
}

/** 证据回指：assistant 永不升级为 user_asserted。 */
export function evidenceVerdict({ tx, owner = null, hashMatch = false } = {}) {
  if (!tx) return { ok: false, reason: 'evidence_unverified' }
  if (tx.echoed) return { ok: false, reason: 'evidence_unverified' }
  if (tx.role === 'assistant') return { ok: true, tier: 'model_generated', reason: null }
  if (tx.role === 'user') {
    if (String(tx.speakerId ?? tx.speaker ?? '') !== String(owner ?? '')) return { ok: false, reason: 'evidence_unverified' }
    if (!hashMatch) return { ok: false, reason: 'evidence_unverified' }
    return { ok: true, tier: 'user_asserted', reason: null }
  }
  return { ok: false, reason: 'evidence_unverified' }
}

export function transcriptCursor({ sessionId, offset, eventId = null, updatedAt = null }) {
  return {
    schema: TRANSCRIPT_CURSOR_SCHEMA,
    sessionId: String(sessionId),
    offset: Number(offset),
    eventId,
    updatedAt,
    formatVersion: TRANSCRIPT_FORMAT_VERSION,
  }
}
