/**
 * 鲸歌 · ledger 旁路归档（v4.5 D17 后续）
 *
 * 只读 `ledger.jsonl`，生成：
 *   ledger/archive/segments/segment-0001.jsonl
 *   ledger/archive/snapshot.json
 *   ledger/archive/index.json
 *   ledger/archive/manifest.json
 *
 * 不裁剪、不移动、不覆盖 ledger.jsonl。归档是旁路，真相仍在原账本。
 */
import fs from 'node:fs'
import path from 'node:path'

import { ensureDir, nowIso, sha256Hex, writeJson } from './store.js'
import { ledgerPaths, readLedger, replayLedger } from './ledger.js'

export const ARCHIVE_SCHEMA = 'whalesong/ledger-archive@1'
export const SNAPSHOT_SCHEMA = 'whalesong/ledger-snapshot@1'
export const ARCHIVE_INDEX_SCHEMA = 'whalesong/ledger-archive-index@1'

export function ledgerArchivePaths(stateDir) {
  const root = path.join(ledgerPaths(stateDir).root, 'archive')
  return {
    root,
    segments: path.join(root, 'segments'),
    snapshot: path.join(root, 'snapshot.json'),
    index: path.join(root, 'index.json'),
    manifest: path.join(root, 'manifest.json'),
  }
}

function segmentName(index) {
  return `segment-${String(index + 1).padStart(4, '0')}.jsonl`
}

function idsOfEntry(entry) {
  if (!entry || typeof entry !== 'object') return []
  if (entry.op === 'upsert' && entry.record) {
    return [entry.record.id, ...(Array.isArray(entry.record.aliases) ? entry.record.aliases : [])]
      .filter((id) => id != null && String(id) !== '')
      .map(String)
  }
  if ((entry.op === 'status' || entry.op === 'purge') && entry.id != null) return [String(entry.id)]
  return []
}

/**
 * 生成旁路归档。默认按 1000 条一段；不改原 ledger。
 * 同一 id 多次出现时，索引取最后一次出现的位置。
 */
export function archiveLedger(stateDir, { segmentSize = 1000, now = Date.now() } = {}) {
  const loaded = readLedger(stateDir)
  if (!loaded.ok) return { ok: false, reason: 'ledger_corrupt', corruptAt: loaded.corruptAt ?? null }
  const entries = loaded.entries
  if (entries.length === 0) return { ok: false, reason: 'ledger_empty' }
  const size = Math.max(1, Math.min(50_000, Number(segmentSize) || 1000))
  const paths = ledgerArchivePaths(stateDir)
  ensureDir(paths.segments)
  const byId = {}
  const segments = []
  let offsetTotal = 0
  for (let start = 0; start < entries.length; start += size) {
    const chunk = entries.slice(start, start + size)
    const name = segmentName(segments.length)
    let content = ''
    for (const entry of chunk) {
      const line = JSON.stringify(entry) + '\n'
      const offset = Buffer.byteLength(content, 'utf8')
      const revision = Number(entry?.revision)
      for (const id of idsOfEntry(entry)) {
        byId[id] = {
          segment: name,
          offset,
          bytes: Buffer.byteLength(line, 'utf8'),
          revision: Number.isFinite(revision) ? revision : null,
          op: entry?.op ?? null,
          recordId: entry?.op === 'upsert' ? String(entry.record?.id ?? id) : String(id),
        }
      }
      content += line
      offsetTotal += Buffer.byteLength(line, 'utf8')
    }
    const file = path.join(paths.segments, name)
    fs.writeFileSync(file, content, 'utf8')
    const stamps = chunk.map((entry) => Date.parse(String(entry?.at ?? ''))).filter(Number.isFinite)
    segments.push({
      name,
      entries: chunk.length,
      bytes: Buffer.byteLength(content, 'utf8'),
      firstAt: stamps.length ? new Date(Math.min(...stamps)).toISOString() : null,
      lastAt: stamps.length ? new Date(Math.max(...stamps)).toISOString() : null,
    })
  }
  const records = replayLedger(entries)
  const revision = entries.reduce((max, entry) => Math.max(max, Number(entry?.revision) || 0), 0)
  const aliases = {}
  for (const record of records) {
    const canonical = String(record.id ?? '')
    if (!canonical) continue
    for (const alias of Array.isArray(record.aliases) ? record.aliases : []) {
      if (alias != null && String(alias) !== canonical) aliases[String(alias)] = canonical
    }
  }
  const at = nowIso(now)
  writeJson(paths.snapshot, {
    schema: SNAPSHOT_SCHEMA,
    createdAt: at,
    revision,
    entryCount: entries.length,
    records,
  })
  writeJson(paths.index, {
    schema: ARCHIVE_INDEX_SCHEMA,
    createdAt: at,
    revision,
    byId,
    aliases,
  })
  writeJson(paths.manifest, {
    schema: ARCHIVE_SCHEMA,
    createdAt: at,
    source: 'ledger.jsonl',
    sourceBytes: offsetTotal,
    entryCount: entries.length,
    revision,
    segmentSize: size,
    segments,
    snapshot: path.basename(paths.snapshot),
    index: path.basename(paths.index),
  })
  return {
    ok: true,
    archiveDir: paths.root,
    revision,
    entryCount: entries.length,
    segments,
    snapshotRecords: records.length,
    indexCount: Object.keys(byId).length,
  }
}

export function readLedgerArchive(stateDir) {
  const paths = ledgerArchivePaths(stateDir)
  if (!fs.existsSync(paths.manifest)) return { ok: false, reason: 'archive_missing' }
  let manifest = null
  try {
    manifest = JSON.parse(fs.readFileSync(paths.manifest, 'utf8'))
  } catch {
    return { ok: false, reason: 'archive_corrupt' }
  }
  const entries = []
  for (const segment of Array.isArray(manifest?.segments) ? manifest.segments : []) {
    const file = path.join(paths.segments, String(segment.name ?? ''))
    if (!fs.existsSync(file)) return { ok: false, reason: 'segment_missing', segment: segment.name ?? null }
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
      if (!line.trim()) continue
      try {
        entries.push(JSON.parse(line))
      } catch {
        return { ok: false, reason: 'segment_corrupt', segment: segment.name ?? null }
      }
    }
  }
  return { ok: true, manifest, entries }
}

function readSnapshot(stateDir) {
  try {
    return JSON.parse(fs.readFileSync(ledgerArchivePaths(stateDir).snapshot, 'utf8'))
  } catch {
    return null
  }
}

function readIndex(stateDir) {
  try {
    return JSON.parse(fs.readFileSync(ledgerArchivePaths(stateDir).index, 'utf8'))
  } catch {
    return null
  }
}

/** 按 recordId（或 alias）查最后一次出现的位置与原始 entry。 */
export function findArchivedRecord(stateDir, id) {
  const wanted = String(id ?? '')
  if (!wanted) return null
  const index = readIndex(stateDir)
  if (!index) return null
  const alias = index.aliases?.[wanted]
  const canonical = alias ?? wanted
  const loc = index.byId?.[canonical] ?? index.byId?.[wanted] ?? null
  if (!loc) return null
  const file = path.join(ledgerArchivePaths(stateDir).segments, String(loc.segment ?? ''))
  try {
    const buffer = fs.readFileSync(file)
    const start = Number(loc.offset)
    const end = buffer.indexOf(0x0a, start)
    const row = JSON.parse(buffer.subarray(start, end < 0 ? undefined : end).toString('utf8'))
    return { ...loc, id: canonical, entry: row, snapshot: readSnapshot(stateDir) }
  } catch {
    return { ...loc, id: canonical, entry: null, snapshot: null }
  }
}

export function ledgerArchiveStatus(stateDir) {
  const paths = ledgerArchivePaths(stateDir)
  try {
    const manifest = JSON.parse(fs.readFileSync(paths.manifest, 'utf8'))
    return {
      ok: true,
      schema: ARCHIVE_SCHEMA,
      createdAt: manifest.createdAt ?? null,
      revision: manifest.revision ?? null,
      entryCount: manifest.entryCount ?? 0,
      segments: Array.isArray(manifest.segments) ? manifest.segments.length : 0,
      sourceBytes: manifest.sourceBytes ?? 0,
    }
  } catch {
    return { ok: false, reason: 'archive_missing' }
  }
}

export function ledgerArchiveDigest(stateDir) {
  try {
    const raw = fs.readFileSync(ledgerArchivePaths(stateDir).manifest, 'utf8')
    return sha256Hex(raw)
  } catch {
    return null
  }
}
