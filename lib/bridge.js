/**
 * 鲸歌 · 桥 /say（v4.3 §7 / §14 / §16）
 *
 * guest 投递一条外部声音：默认关；开启后必须带 config.bridge.token（loopback）。
 * 它不进 dsh-fish 的 events.jsonl（源只读），而是：
 *   1) 落一条 subagent 分区的 external_untrusted 写候选；
 *   2) 追加 bridge/say.jsonl 作为交给外部 capture 的投递队列；
 *   3) 走与子代理相同的血缘闸门，批准也不会进 core/identity。
 *
 * 纯记录构造与队列读取放在这里；落盘与裁定在 engine。
 */
import fs from 'node:fs'
import path from 'node:path'

export const BRIDGE_SCHEMA = 'whalesong/bridge-say@1'
export const BRIDGE_MAX_CHARS = 4000

export function bridgeEnabled(config = {}) {
  return config?.bridge?.enabled === true
}

export function validateGuest({ guest = '', speakerId = '', text = '' } = {}) {
  const name = String(guest ?? '').trim()
  const textValue = String(text ?? '').trim()
  if (!name) return { ok: false, reason: 'guest_required' }
  if (!textValue) return { ok: false, reason: 'empty_text' }
  if (textValue.length > BRIDGE_MAX_CHARS) return { ok: false, reason: 'write_oversized', chars: textValue.length, cap: BRIDGE_MAX_CHARS }
  return { ok: true, guest: name, speakerId: String(speakerId ?? name), text: textValue }
}

/**
 * guest 记录的固定形状：外部来源、子代理分区、永不进 core。
 */
export function guestRecord({ guest, speakerId, text, readFrom = null, at = null, scope = null } = {}) {  return {
    kind: 'memory',
    partition: 'subagent',
    text: String(text ?? ''),
    title: String(text ?? '').replace(/\s+/g, ' ').slice(0, 40),
    status: 'candidate',
    scope: {
      profile: scope?.profile ?? 'default',
      owner: scope?.owner ?? 'main',
      conversation: scope?.conversation ?? null,
      timeline: scope?.timeline ?? null,
      sharePolicy: 'owner_private',
    },
    validFrom: at,
    validUntil: null,
    verifiedAt: null,
    confidence: 0.4,
    evidence: [{ sourceId: `bridge:${String(speakerId ?? guest ?? 'guest')}`, kind: 'external_source', at }],
    origin: { kind: 'user_event', pluginId: 'bridge', artifactKind: 'guest_say', guest: String(guest ?? ''), speakerId: String(speakerId ?? guest ?? '') },
    egress: { allow: false, reason: 'default_deny' },
    relations: { supersedes: [], contradicts: [], derivedFrom: [] },
    readFrom: readFrom && typeof readFrom === 'object'
      ? {
          planId: readFrom.planId == null ? null : String(readFrom.planId),
          revision: Number.isFinite(Number(readFrom.revision)) ? Number(readFrom.revision) : null,
          recordIds: Array.isArray(readFrom.recordIds) ? readFrom.recordIds.map(String) : [],
        }
      : null,
    trustTier: 'external_untrusted',
  }
}

/** 投递队列只给外部 capture 取；读失败当空。 */
export function readBridgeQueue(stateDir, { limit = 50 } = {}) {
  const file = path.join(String(stateDir ?? ''), 'bridge', 'say.jsonl')
  if (!fs.existsSync(file)) return []
  const rows = []
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue
    try {
      rows.push(JSON.parse(line))
    } catch {
      /* 坏行跳过 */
    }
  }
  return rows.slice(-Math.max(1, Number(limit) || 50))
}
