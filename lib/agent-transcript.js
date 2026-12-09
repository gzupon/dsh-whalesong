/**
 * 鲸歌 · 子代理原始转写（v4.3 §7 第 1 级）
 *
 * 一行一轮，只追加，L3 永不注入。字段：planId、卡版本、model、tokens、
 * readFrom、writeRefs。文件在 `<stateDir>/agent/transcript-<sessionId>.jsonl`，
 * 子代理与客户端都不能直接写，只有内核在 commit 时追加。
 */
import fs from 'node:fs'
import path from 'node:path'

import { ensureDir } from './store.js'

export const AGENT_TRANSCRIPT_SCHEMA = 'whalesong/agent-transcript@1'

export function agentTranscriptDir(stateDir) {
  return path.join(stateDir, 'agent')
}

function safeSession(sessionId) {
  const text = String(sessionId ?? '').trim()
  if (!text) return 'unknown'
  return text.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 120)
}

export function agentTranscriptPath(stateDir, sessionId) {
  return path.join(agentTranscriptDir(stateDir), `transcript-${safeSession(sessionId)}.jsonl`)
}

/** 只追加一行；没有正文以外的东西会进提示词——它本来就是 L3。 */
export function appendAgentTranscript({
  stateDir,
  sessionId = 'unknown',
  consultId = null,
  planId = null,
  cardVersions = null,
  model = null,
  tokens = null,
  readFrom = null,
  writeRefs = [],
  at = null,
  round = null,
  transport = null,
  endpoint = null,
  usage = null,
  status = null,
} = {}) {
  const entry = {
    schema: AGENT_TRANSCRIPT_SCHEMA,
    at: at ?? new Date().toISOString(),
    sessionId: String(sessionId ?? 'unknown'),
    round: round == null ? null : Number(round),
    consultId: consultId == null ? null : String(consultId),
    planId: planId == null ? null : String(planId),
    cardVersions: cardVersions && typeof cardVersions === 'object' ? { ...cardVersions } : null,
    model: model == null ? null : String(model),
    tokens: tokens == null ? null : Number(tokens),
    transport: transport == null ? null : String(transport),
    endpoint: endpoint == null ? null : String(endpoint),
    status: status == null ? null : String(status),
    usage: usage && typeof usage === 'object'
      ? {
          promptTokens: Number.isFinite(Number(usage.promptTokens)) ? Number(usage.promptTokens) : null,
          completionTokens: Number.isFinite(Number(usage.completionTokens)) ? Number(usage.completionTokens) : null,
          totalTokens: Number.isFinite(Number(usage.totalTokens)) ? Number(usage.totalTokens) : null,
        }
      : null,
    readFrom: readFrom && typeof readFrom === 'object'
      ? {
          planId: readFrom.planId == null ? null : String(readFrom.planId),
          revision: Number.isFinite(Number(readFrom.revision)) ? Number(readFrom.revision) : null,
          recordIds: Array.isArray(readFrom.recordIds) ? readFrom.recordIds.map(String) : [],
        }
      : null,
    writeRefs: (Array.isArray(writeRefs) ? writeRefs : []).map(String),
  }
  try {
    const file = agentTranscriptPath(stateDir, sessionId)
    ensureDir(path.dirname(file))
    fs.appendFileSync(file, JSON.stringify(entry) + '\n', 'utf8')
    return { ok: true, file, entry }
  } catch (error) {
    return { ok: false, reason: 'write_failed', message: String(error?.message ?? error) }
  }
}

export function readAgentTranscripts(stateDir) {
  const dir = agentTranscriptDir(stateDir)
  if (!fs.existsSync(dir)) return { files: 0, rounds: 0, entries: [] }
  let files = 0
  let rounds = 0
  const entries = []
  for (const name of fs.readdirSync(dir)) {
    if (!name.startsWith('transcript-') || !name.endsWith('.jsonl')) continue
    files += 1
    const text = fs.readFileSync(path.join(dir, name), 'utf8')
    for (const line of text.split('\n')) {
      if (!line.trim()) continue
      try {
        entries.push(JSON.parse(line))
        rounds += 1
      } catch {
        /* 坏行跳过，不猜 */
      }
    }
  }
  return { files, rounds, entries }
}

/** status 用：只回计数与最近一轮，不回正文。 */
export function agentTranscriptStatus(stateDir) {
  const { files, rounds, entries } = readAgentTranscripts(stateDir)
  const last = entries.at(-1) ?? null
  return {
    schema: AGENT_TRANSCRIPT_SCHEMA,
    files,
    rounds,
    last: last
      ? {
          at: last.at ?? null,
          sessionId: last.sessionId ?? null,
          planId: last.planId ?? null,
          model: last.model ?? null,
          tokens: last.tokens ?? null,
          transport: last.transport ?? null,
          endpoint: last.endpoint ?? null,
          status: last.status ?? null,
          usage: last.usage ?? null,
          readFrom: last.readFrom ? { planId: last.readFrom.planId, recordIds: last.readFrom.recordIds.length } : null,
          writeRefs: Array.isArray(last.writeRefs) ? last.writeRefs.length : 0,
        }
      : null,
  }
}
