/**
 * 鲸歌 · 审计与幂等（v4.3 §3/§4/§16）
 *
 * 每次 commit 追加一行 audit.jsonl：actor/clientId/action/revision/hash/原因码。
 * 不记正文。幂等键也记在这份台账里：同一个 key 再来一次不重做，直接回放摘要。
 */
import fs from 'node:fs'
import path from 'node:path'

import { ensureDir, nowIso, sha256Hex } from './store.js'
import { deleteIndexEntry, readIndexEntry, writeIndexEntry } from './index-store.js'
import { pruneJsonlFile, RETENTION_LIMITS } from './retention.js'

export const AUDIT_SCHEMA = 'whalesong/audit@1'

export function auditPath(stateDir) {
  return path.join(stateDir, 'audit.jsonl')
}

export function appendAudit(stateDir, entry = {}) {
  const row = {
    schema: AUDIT_SCHEMA,
    at: entry.at ?? nowIso(),
    actor: entry.actor ?? null,
    clientId: entry.clientId ?? null,
    action: String(entry.action ?? 'unknown'),
    revision: Number.isFinite(Number(entry.revision)) ? Number(entry.revision) : null,
    hash: entry.hash ?? null,
    reason: entry.reason ?? null,
    idempotencyKey: entry.idempotencyKey ?? null,
    summary: entry.summary ?? null,
  }
  try {
    ensureDir(path.dirname(auditPath(stateDir)))
    fs.appendFileSync(auditPath(stateDir), JSON.stringify(row) + '\n', 'utf8')
    // D17：只给带幂等键的行建派生索引；失败不挡写入，find 回退全量扫。
    if (row.idempotencyKey != null && String(row.idempotencyKey) !== '') {
      writeIndexEntry(stateDir, 'audit-idempotency', String(row.idempotencyKey), row)
    }
    maybePruneAudit(stateDir)
    return { ok: true, row }
  } catch (error) {
    return { ok: false, reason: 'write_failed', message: String(error?.message ?? error) }
  }
}

/**
 * 裁 audit：90 天 / 20k 行，双帽先到先删。
 * 被裁掉的行如果带幂等键，索引也一起删；否则旧 key 会从索引复活。
 */
export function pruneAudit(stateDir, { now = Date.now() } = {}) {
  const limits = RETENTION_LIMITS.audit
  const result = pruneJsonlFile(auditPath(stateDir), { ...limits, now })
  for (const row of result.removedRows) {
    if (row?.idempotencyKey != null && String(row.idempotencyKey) !== '') {
      deleteIndexEntry(stateDir, 'audit-idempotency', String(row.idempotencyKey))
    }
  }
  return result
}

function maybePruneAudit(stateDir) {
  try {
    const size = fs.statSync(auditPath(stateDir)).size
    if (size < 512 * 1024) return
    pruneAudit(stateDir)
  } catch {
    /* 裁剪失败不影响写入 */
  }
}

export function readAudit(stateDir, { limit = 200 } = {}) {
  const file = auditPath(stateDir)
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
  return rows.slice(-Math.max(1, Number(limit) || 200))
}

export function auditSummary(stateDir) {
  const rows = readAudit(stateDir, { limit: 1_000_000 })
  const last = rows.at(-1) ?? null
  return {
    schema: AUDIT_SCHEMA,
    entries: rows.length,
    last: last
      ? { at: last.at, action: last.action, revision: last.revision, actor: last.actor, reason: last.reason }
      : null,
  }
}

/** 幂等键的稳定摘要：不记正文，只记 action/结果码/新 revision。 */
export function idempotencyFingerprint({ action, key }) {
  return sha256Hex(`${action}:${key}`)
}

export function findIdempotent(stateDir, key) {
  const wanted = key == null ? '' : String(key)
  if (!wanted) return null
  const indexed = readIndexEntry(stateDir, 'audit-idempotency', wanted)
  if (indexed?.summary) return indexed
  const rows = readAudit(stateDir, { limit: 1_000_000 })
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const row = rows[index]
    if (row?.idempotencyKey === wanted && row.summary) {
      // 旧台账没有索引：命中后补一份，下次走快路径。
      writeIndexEntry(stateDir, 'audit-idempotency', wanted, row)
      return row
    }
  }
  return null
}
