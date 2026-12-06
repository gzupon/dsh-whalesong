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

/**
 * dsh-fish 的桥投递口（回环 /say）：config.bridge.captureUrl。
 * 只接受 127.0.0.1 / localhost / [::1]，路径固定 /say；默认不配 = 不转投。
 */
export function captureEndpoint(config = {}) {
  const raw = String(config?.bridge?.captureUrl ?? '').trim()
  if (!raw) return null
  let url = null
  try {
    url = new URL(raw)
  } catch {
    return { ok: false, reason: 'bad_capture_url' }
  }
  if (url.protocol !== 'http:') return { ok: false, reason: 'bad_capture_url' }
  const host = url.hostname.toLowerCase()
  if (!['127.0.0.1', 'localhost', '::1', '[::1]'].includes(host)) return { ok: false, reason: 'capture_not_loopback' }
  if (url.pathname !== '/' && url.pathname !== '/say') return { ok: false, reason: 'bad_capture_url' }
  url.pathname = '/say'
  const timeoutMs = Math.max(1000, Math.min(120000, Number(config?.bridge?.captureTimeoutMs) || 30000))
  return { ok: true, url: url.toString(), timeoutMs }
}

/**
 * 把 guest 一句话转投给 dsh-fish 的 /say。guest:true 让 dsh-fish 按外客处理；
 * speaker/speakerId 只影响她怎么称呼这个人。
 * 失败不抛：返回原因，鲸歌这边仍保留队列与待裁定候选。
 */
export async function forwardGuest({ endpoint = null, guest = '', speakerId = '', text = '', fetchImpl = globalThis.fetch } = {}) {
  if (!endpoint || endpoint.ok !== true) return { ok: false, reason: endpoint?.reason ?? 'capture_disabled' }
  if (typeof fetchImpl !== 'function') return { ok: false, reason: 'capture_unavailable' }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), endpoint.timeoutMs)
  const request = {
    text: String(text ?? ''),
    guest: true,
    speaker: String(guest ?? ''),
    speakerId: String(speakerId ?? guest ?? ''),
    relay: false,
    scene: 'private',
    channel: 'whalesong-bridge',
  }
  try {
    const response = await fetchImpl(endpoint.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify(request),
      signal: controller.signal,
    })
    const raw = await response.text()
    let parsed = null
    try {
      parsed = raw ? JSON.parse(raw) : null
    } catch {
      parsed = null
    }
    return {
      ok: response.ok === true && !(parsed && parsed.ok === false),
      status: response.status,
      endpoint: endpoint.url,
      body: parsed ?? String(raw ?? '').slice(0, 500),
    }
  } catch (error) {
    return { ok: false, reason: 'capture_unavailable', endpoint: endpoint.url, message: String(error?.message ?? error) }
  } finally {
    clearTimeout(timer)
  }
}
