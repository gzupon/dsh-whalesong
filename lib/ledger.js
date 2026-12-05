/**
 * 鲸歌 · 影子账本（设计 v4.2 §4 / S7 / S8）
 *
 * 当前阶段只写不读：build 追加 ledger.jsonl，物化 records.json，写 ingest-cursor.json；
 * 投影仍读三卡。后续 S7 完整落地时再把读路径切到账本重放。
 */
import fs from 'node:fs'
import path from 'node:path'
import { ensureDir, readJson, sha256Hex, writeJson } from './store.js'

export const LEDGER_SCHEMA = 'whalesong/ledger@1'
export const RECORDS_SCHEMA = 'whalesong/records@3'
export const CURSOR_SCHEMA = 'whalesong/ingest-cursor@2'

function normalizeText(text) {
  return String(text ?? '').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '')
}

export function contentHashOf(text) {
  return sha256Hex(normalizeText(text))
}

export function identityKeyOf(record = {}) {
  if (record.identityKey) return String(record.identityKey)
  if (record.source && typeof record.key === 'string' && record.key.trim()) return `${record.source}:${record.key}`
  return String(record.id ?? '')
}

/** 账本路径：<stateDir>/ledger.jsonl 等 */
export function ledgerPaths(stateDir) {
  const root = path.join(stateDir, 'ledger')
  return {
    root,
    ledger: path.join(root, 'ledger.jsonl'),
    pending: path.join(root, 'pending.jsonl'),
    records: path.join(root, 'records.json'),
    cursor: path.join(root, 'ingest-cursor.json'),
  }
}

export function appendLedger(stateDir, entries) {
  const paths = ledgerPaths(stateDir)
  ensureDir(paths.root)
  const lines = (Array.isArray(entries) ? entries : []).map((entry) => JSON.stringify(entry)).join('\n')
  if (lines) fs.appendFileSync(paths.ledger, lines + '\n', 'utf8')
  return { ok: true, file: paths.ledger, appended: Array.isArray(entries) ? entries.length : 0 }
}

export function readLedger(stateDir) {
  const paths = ledgerPaths(stateDir)
  if (!fs.existsSync(paths.ledger)) return { ok: true, entries: [], corruptAt: null }
  const lines = fs.readFileSync(paths.ledger, 'utf8').split('\n').filter(Boolean)
  const entries = []
  for (let index = 0; index < lines.length; index += 1) {
    try {
      entries.push(JSON.parse(lines[index]))
    } catch {
      return { ok: false, entries, corruptAt: index, error: 'ledger_corrupt' }
    }
  }
  return { ok: true, entries, corruptAt: null }
}

/**
 * 重放：identityKey 合并；同一 key 的新 id 把旧 id 记到 aliases。
 * op=status 改状态；op=purge 抹掉记录（墓碑另存 tombstones.json）。
 */
export function replayLedger(entries) {
  const byKey = new Map()
  for (const entry of Array.isArray(entries) ? entries : []) {
    if (entry?.op === 'status' && entry.id) {
      for (const [key, record] of byKey) {
        if (String(record.id) !== String(entry.id)) continue
        byKey.set(key, { ...record, status: String(entry.status ?? record.status), updatedAt: entry.at ?? record.updatedAt ?? null })
        break
      }
      continue
    }
    if (entry?.op === 'purge' && entry.id) {
      for (const [key, record] of byKey) {
        const ids = new Set([String(record.id ?? ''), ...(Array.isArray(record.aliases) ? record.aliases.map(String) : [])])
        if (!ids.has(String(entry.id))) continue
        byKey.delete(key)
        break
      }
      continue
    }
    if (entry?.op !== 'upsert' || !entry.record) continue
    const key = identityKeyOf(entry.record)
    const previous = byKey.get(key)
    const record = { ...entry.record }
    if (previous) {
      const aliases = new Set([...(previous.aliases ?? []), previous.id, ...(record.aliases ?? [])])
      aliases.delete(record.id)
      record.aliases = [...aliases]
      record.firstSeenAt = previous.firstSeenAt ?? previous.at ?? null
    } else {
      record.aliases = [...new Set(record.aliases ?? [])].filter((id) => id !== record.id)
      record.firstSeenAt = record.at ?? entry.at ?? null
    }
    record.identityKey = key
    record.contentHash = record.contentHash ?? contentHashOf(record.text)
    byKey.set(key, record)
  }
  return [...byKey.values()]
}

export function writeRecords(stateDir, records, revision) {
  const paths = ledgerPaths(stateDir)
  ensureDir(paths.root)
  return writeJson(paths.records, {
    schema: RECORDS_SCHEMA,
    revision,
    count: records.length,
    records,
  })
}

export function readRecords(stateDir) {
  return readJson(ledgerPaths(stateDir).records, null)
}

export function writeCursor(stateDir, cursor) {
  const paths = ledgerPaths(stateDir)
  ensureDir(paths.root)
  return writeJson(paths.cursor, { schema: CURSOR_SCHEMA, ...cursor })
}

export function readCursor(stateDir) {
  return readJson(ledgerPaths(stateDir).cursor, null)
}

/** 把 cards 里的 memory 记录转成账本条目；只做影子，不改记录。 */
export function entriesFromCards(cards, { revision = 0, at = null } = {}) {
  const payload = cards?.memory?.payload ?? {}
  const rows = [
    ...(payload.longTerm ?? []).map((row) => ({ ...row, kind: row.kind ?? 'memory' })),
    ...(payload.events ?? []).map((row) => ({ ...row, kind: 'event' })),
  ]
  return rows.map((row) => ({
    schema: LEDGER_SCHEMA,
    op: 'upsert',
    at,
    revision,
    record: {
      ...row,
      identityKey: identityKeyOf(row),
      contentHash: contentHashOf(row.text),
    },
  }))
}
