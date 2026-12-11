/**
 * 鲸歌 · 子代理咨询登记（v4.5 S22）
 *
 * 只记「起过哪些 child 会话」，供原文摄入排除；不存正文、不进投影。
 * 落盘：<stateDir>/agent/consult.jsonl，只追加。
 */
import fs from 'node:fs'
import path from 'node:path'

import { ensureDir } from './store.js'

export const CONSULT_SCHEMA = 'whalesong/consult@1'
export const CONSULT_FILE = 'consult.jsonl'

export function consultDir(stateDir) {
  return path.join(stateDir, 'agent')
}

export function consultFile(stateDir) {
  return path.join(consultDir(stateDir), CONSULT_FILE)
}

function normalizeReadFrom(value) {
  if (!value || typeof value !== 'object') return null
  return {
    planId: value.planId == null ? null : String(value.planId),
    revision: Number.isFinite(Number(value.revision)) ? Number(value.revision) : null,
    recordIds: Array.isArray(value.recordIds) ? value.recordIds.map(String) : [],
  }
}

/** 追加一条咨询登记；写不进去只返回失败，不抛。 */
export function appendConsultRecord(stateDir, record = {}) {
  const row = {
    schema: CONSULT_SCHEMA,
    consultId: record.consultId == null ? null : String(record.consultId),
    sessionId: record.sessionId == null ? null : String(record.sessionId),
    planId: record.planId == null ? null : String(record.planId),
    readFrom: normalizeReadFrom(record.readFrom),
    model: record.model == null ? null : String(record.model),
    driver: record.driver == null ? null : String(record.driver),
    at: record.at == null ? null : String(record.at),
    status: record.status == null ? null : String(record.status),
  }
  try {
    ensureDir(consultDir(stateDir))
    fs.appendFileSync(consultFile(stateDir), JSON.stringify(row) + '\n', 'utf8')
    return { ok: true, row }
  } catch (error) {
    return { ok: false, reason: 'consult_registry_failed', detail: String(error?.message ?? error) }
  }
}

/** 读全部登记；坏行跳过，不猜内容。 */
export function readConsultRecords(stateDir) {
  const file = consultFile(stateDir)
  if (!fs.existsSync(file)) return []
  const rows = []
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue
    try {
      const row = JSON.parse(line)
      if (row && typeof row === 'object') rows.push(row)
    } catch {
      /* 坏行跳过 */
    }
  }
  return rows
}

/** 按 consultId 取最近一条登记；不存在返回 null。 */
export function readConsultRecord(stateDir, consultId) {
  const wanted = String(consultId ?? '').trim()
  if (!wanted) return null
  const rows = readConsultRecords(stateDir)
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    if (String(rows[index]?.consultId ?? '') === wanted) return rows[index]
  }
  return null
}

/** child 会话 id 集合：原文摄入时按它跳过。 */
export function readConsultSessions(stateDir) {
  const sessions = new Set()
  for (const row of readConsultRecords(stateDir)) {
    if (row.sessionId) sessions.add(String(row.sessionId))
  }
  // 兼容旧数据：v4.5 之前只落了 agent/transcript-<childId>.jsonl，没有 consult.jsonl。
  try {
    const dir = consultDir(stateDir)
    for (const name of fs.readdirSync(dir)) {
      const match = /^transcript-(.+)\.jsonl$/.exec(name)
      if (!match) continue
      const id = String(match[1] ?? '').trim()
      if (id && id !== 'unknown') sessions.add(id)
    }
  } catch {
    /* 目录不存在或不可读时只认 consult.jsonl */
  }
  return sessions
}
