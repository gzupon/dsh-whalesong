/**
 * 鲸歌 · 服务协议（v4.3 §16）
 *
 * 三个版本号分开管：policyVersion（投影策略）、protocolVersion（服务契约）、
 * storageSchema（落盘格式）。这里只负责协议协商。
 */

export const PROTOCOL_VERSION = 'whalesong-memory/1.5'
// 兼容旧客户端：1.3（只读骨架）、1.4（三入口收口/consult 字段）、1.5（会话发现 + replyPolicy）。
export const SUPPORTED_PROTOCOLS = Object.freeze([
  'whalesong-memory/1.3',
  'whalesong-memory/1.4',
  PROTOCOL_VERSION,
])

/** 没带版本号按当前版本；带了不认识的整体拒，不猜。 */
export function negotiateProtocol(version = null) {
  if (version == null || String(version).trim() === '') {
    return { ok: true, version: PROTOCOL_VERSION, supported: SUPPORTED_PROTOCOLS }
  }
  const wanted = String(version).trim()
  if (SUPPORTED_PROTOCOLS.includes(wanted)) {
    return { ok: true, version: wanted, supported: SUPPORTED_PROTOCOLS }
  }
  return { ok: false, reason: 'protocol_unsupported', version: wanted, supported: SUPPORTED_PROTOCOLS }
}

export const STORAGE_SCHEMA = Object.freeze({
  ledger: 'whalesong/ledger@1',
  records: 'whalesong/records@3',
  ingestCursor: 'whalesong/ingest-cursor@2',
  servedPlan: 'whalesong/served-plan@2',
  transcripts: 'whalesong/transcripts@1',
  agentTranscript: 'whalesong/agent-transcript@1',
  consult: 'whalesong/consult@1',
})
