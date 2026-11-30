/**
 * 鱼的记忆 · L3 逐字档案（S1）
 *
 * 会话一压缩、一开新会话，逐字就从上下文里没了；这里把它们原样落到
 * `<root>/<packId>/verbatim/<YYYY-MM-DD>-<sessionId>.jsonl`，平时一个字都不注入，
 * 只有 fish_verbatim 来检索时才被翻出来。
 *
 * 写的是追加日志，不是数据库：单条过长就截断并标 truncated；总量超配额时
 * 从最旧的文件删到 90% 以下。没有索引文件——目录名自带日期，扫描就够用。
 */
import fs from 'node:fs'
import path from 'node:path'

import { appendJsonl, nowIso, readJsonl } from './store.js'

const MAX_RECORD_CHARS = 8000
const DEFAULT_QUOTA = 120 * 1024 * 1024 * 1024
// 引擎每次拼提示词都会读 stats；目录扫描结果短暂缓存，避免一轮对话扫很多遍。
const STATS_CACHE_MS = 5000
const EDGE_CHUNK = 64 * 1024

function safeSegment(value, fallback) {
  const text = String(value ?? '')
    .replace(/[^A-Za-z0-9_-]/g, '_')
    .slice(0, 60)
  return text || fallback
}

function dateOf(at, clock) {
  const text = String(at ?? '')
  const match = /^(\d{4}-\d{2}-\d{2})/.exec(text)
  if (match) return match[1]
  const fallback = new Date(Number(clock())).toISOString()
  return fallback.slice(0, 10)
}

function dateOfFile(name) {
  const match = /^(\d{4}-\d{2}-\d{2})-/.exec(name)
  return match ? match[1] : ''
}

/** 读文件头/尾一行里的 at；只为 stats 服务，不把整份档案读进内存。 */
function edgeAt(file, side) {
  let fd = null
  try {
    const stat = fs.statSync(file)
    if (!stat.isFile() || stat.size <= 0) return null
    const length = Math.min(stat.size, EDGE_CHUNK)
    const position = side === 'first' ? 0 : Math.max(0, stat.size - length)
    const buffer = Buffer.alloc(length)
    fd = fs.openSync(file, 'r')
    fs.readSync(fd, buffer, 0, length, position)
    const lines = buffer
      .toString('utf8')
      .split(/\r?\n/)
      .filter((line) => line.trim())
    if (lines.length === 0) return null
    const line = side === 'first' ? lines[0] : lines[lines.length - 1]
    const row = JSON.parse(line)
    if (typeof row?.at === 'string' && row.at) return row.at
    return null
  } catch {
    return null
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd)
      } catch {
        /* 关不掉也不影响已经读到的数据 */
      }
    }
  }
}

function queryTokens(query) {
  const text = String(query ?? '').toLowerCase()
  const tokens = new Set()
  for (const match of text.matchAll(/[a-z0-9_]{2,}/g)) tokens.add(match[0])
  for (const run of text.match(/[\u4e00-\u9fa5]+/g) ?? []) {
    if (run.length === 1) tokens.add(run)
    for (let index = 0; index < run.length - 1; index += 1) {
      tokens.add(run.slice(index, index + 2))
    }
  }
  return Array.from(tokens)
}

/**
 * 建一个归档器。`root` 是归档根（可以跨包，也可以只指向一个包的 archive 目录）；
 * `now` 可以是函数，也可以直接给毫秒数或 Date。
 */
export function createArchive({ root, quotaBytes = DEFAULT_QUOTA, now } = {}) {
  const baseRoot = path.resolve(String(root ?? '.').trim() || '.')
  const clock = typeof now === 'function' ? now : () => (now === undefined ? Date.now() : now)
  const quota = Number.isFinite(Number(quotaBytes)) ? Number(quotaBytes) : DEFAULT_QUOTA

  let statsCache = null

  function invalidateStats() {
    statsCache = null
  }

  function walk(dir, out) {
    let entries
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        walk(full, out)
      } else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
        let size = 0
        let mtimeMs = 0
        try {
          const stat = fs.statSync(full)
          size = stat.size
          mtimeMs = stat.mtimeMs
        } catch {
          continue
        }
        out.push({ file: full, size, mtimeMs, name: entry.name, date: dateOfFile(entry.name) })
      }
    }
  }

  function listFiles(packId) {
    const out = []
    const start =
      packId === undefined || packId === null || String(packId).trim() === ''
        ? baseRoot
        : path.join(baseRoot, safeSegment(packId, 'unknown'), 'verbatim')
    walk(start, out)
    return out
  }

  function listForScope(packId) {
    if (packId === undefined || packId === null || String(packId).trim() === '') {
      return listFiles()
    }
    return listFiles(packId)
  }

  function append(input = {}) {
    const text = String(input?.text ?? '')
    if (!text.trim()) return { ok: false, reason: 'empty' }
    const packId = safeSegment(input?.packId, 'unknown')
    const sessionId = safeSegment(input?.sessionId, 'session')
    const role = String(input?.role ?? 'user')
    const rawAt = input?.at
    const at =
      rawAt === undefined || rawAt === null
        ? nowIso(clock())
        : typeof rawAt === 'string'
          ? rawAt
          : nowIso(rawAt)
    const truncated = text.length > MAX_RECORD_CHARS
    const row = {
      at,
      sessionId,
      role,
      text: truncated ? text.slice(0, MAX_RECORD_CHARS) : text,
    }
    if (truncated) row.truncated = true

    const file = path.join(baseRoot, packId, 'verbatim', `${dateOf(at, clock)}-${sessionId}.jsonl`)
    const written = appendJsonl(file, row)
    if (!written.ok) {
      return { ok: false, reason: written.reason ?? 'write-failed', message: written.message }
    }
    invalidateStats()
    prune()
    return { ok: true, file }
  }

  function stats() {
    const realNow = Date.now()
    if (statsCache && realNow - statsCache.at < STATS_CACHE_MS) return { ...statsCache.value }
    const files = listFiles()
    let bytes = 0
    let oldest = null
    let newest = null
    for (const entry of files) {
      bytes += entry.size
      const first = edgeAt(entry.file, 'first')
      const last = edgeAt(entry.file, 'last')
      if (first && (oldest === null || Date.parse(first) < Date.parse(oldest))) oldest = first
      if (last && (newest === null || Date.parse(last) > Date.parse(newest))) newest = last
    }
    const value = { files: files.length, bytes, oldest, newest }
    statsCache = { at: realNow, value }
    return { ...value }
  }

  /**
   * 总量超配额就从最旧的文件删到 90% 以下。
   * 删除顺序按文件名里的日期，其次按路径，保证同一份档案每次裁的都是同一批。
   */
  function prune() {
    const files = listFiles()
    let total = files.reduce((sum, entry) => sum + entry.size, 0)
    if (total <= quota) return { removed: 0, freed: 0 }
    const target = Math.floor(quota * 0.9)
    files.sort((a, b) => {
      if (a.date !== b.date) return a.date < b.date ? -1 : 1
      return a.file < b.file ? -1 : a.file > b.file ? 1 : 0
    })
    let removed = 0
    let freed = 0
    for (const entry of files) {
      if (total <= target) break
      try {
        fs.unlinkSync(entry.file)
        total -= entry.size
        removed += 1
        freed += entry.size
      } catch {
        /* 删不掉就留到下次；不能因为一个文件被占用把整次裁剪搞崩 */
      }
    }
    if (removed > 0) invalidateStats()
    return { removed, freed }
  }

  /** 字面检索：中文 bigram + ASCII 词，命中即收，按 at 倒序取前 limit 条。 */
  function search(query, options = {}) {
    const tokens = queryTokens(query)
    if (tokens.length === 0) return []
    const limit = Number.isFinite(Number(options?.limit ?? 10))
      ? Math.max(0, Math.trunc(Number(options?.limit ?? 10)))
      : 10
    if (limit === 0) return []
    const hits = []
    for (const entry of listForScope(options?.packId)) {
      const { rows } = readJsonl(entry.file)
      for (const row of rows) {
        if (!row || typeof row !== 'object') continue
        const text = String(row.text ?? '')
        if (!text) continue
        const lower = text.toLowerCase()
        let matched = false
        for (const token of tokens) {
          if (lower.includes(token)) {
            matched = true
            break
          }
        }
        if (!matched) continue
        hits.push({
          at: String(row.at ?? ''),
          role: String(row.role ?? ''),
          sessionId: String(row.sessionId ?? row.session ?? ''),
          text,
          file: entry.file,
        })
      }
    }
    hits.sort((a, b) => {
      const left = Date.parse(a.at)
      const right = Date.parse(b.at)
      if (Number.isFinite(left) && Number.isFinite(right)) return right - left
      return String(b.at).localeCompare(String(a.at))
    })
    return hits.slice(0, limit)
  }

  return { append, search, stats, prune }
}
