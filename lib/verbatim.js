/**
 * 鱼的记忆 · L3-ARCHIVE（逐字归档）
 *
 * 会话压缩、开新会话、跨会话都会把逐字从上下文里赶走。这里把它们**原样**落到磁盘，
 * 平时不注入，只有 `recall` 去找的时候才捞回来——「记忆回溯」就是这条路。
 *
 * 放在 `archiveRoot/<packId>/verbatim/`（默认 `<归档目录>`，老板给的目录），
 * 带总量上限（默认 120GB）：超了就按最旧的段删到 90%，不会无限涨。
 * 没有网络、没有外部服务，就是一个会自己收拾的追加日志。
 */
import fs from 'node:fs'
import path from 'node:path'

const MAX_RECORD_CHARS = 8000
const DEFAULT_QUOTA = 120 * 1024 * 1024 * 1024

function safeId(value) {
  return String(value ?? 'unknown')
    .replace(/[^A-Za-z0-9_.-]/g, '_')
    .slice(0, 60)
}

function dateOf(año) {
  return String(año).slice(0, 10)
}

export class VerbatimArchive {
  constructor(options = {}) {
    this.root = path.resolve(String(options.root ?? '.'))
    this.packId = safeId(options.packId ?? 'pack')
    this.dir = path.join(this.root, this.packId)
    this.verbatimDir = path.join(this.dir, 'verbatim')
    this.indexFile = path.join(this.dir, 'index.json')
    this.now = typeof options.now === 'function' ? options.now : () => Date.now()
    this.quotaBytes = Number(options.quotaBytes ?? DEFAULT_QUOTA)
    fs.mkdirSync(this.verbatimDir, { recursive: true })
    this.index = this.#loadIndex()
  }

  #loadIndex() {
    try {
      const data = JSON.parse(fs.readFileSync(this.indexFile, 'utf8'))
      if (data && typeof data === 'object' && data.segments) return data
    } catch {
      /* 没有索引就从空开始 */
    }
    return { schema: 'fish-memory/archive@1', packId: this.packId, segments: [], updatedAt: null }
  }

  #saveIndex() {
    this.index.updatedAt = new Date(this.now()).toISOString()
    fs.mkdirSync(this.dir, { recursive: true })
    const tmp = `${this.indexFile}.tmp-${process.pid}-${Date.now()}`
    fs.writeFileSync(tmp, `${JSON.stringify(this.index, null, 2)}\n`, 'utf8')
    fs.renameSync(tmp, this.indexFile)
  }

  fileFor(sessionId, at) {
    return path.join(this.verbatimDir, `${dateOf(at ?? new Date(this.now()).toISOString())}-${safeId(sessionId)}.jsonl`)
  }

  #segmentFor(sessionId, at) {
    const file = this.fileFor(sessionId, at)
    let segment = this.index.segments.find((item) => item.file === file)
    if (!segment) {
      segment = {
        sessionId: String(sessionId ?? 'unknown'),
        date: dateOf(at ?? new Date(this.now()).toISOString()),
        file,
        bytes: 0,
        lines: 0,
        firstAt: null,
        lastAt: null,
      }
      this.index.segments.push(segment)
    }
    return segment
  }

  /** 追加一条逐字（原样，只在过长时截断并标注）。 */
  append(input) {
    const text = String(input?.text ?? '')
    if (!text.trim()) return { ok: false, reason: 'empty' }
    const at = input.at ?? new Date(this.now()).toISOString()
    const record = {
      id: input.id ?? `v-${safeId(input.sessionId)}-${input.seq ?? 0}-${Math.abs(hashCode(text))}`,
      at,
      session: String(input.sessionId ?? 'unknown'),
      seq: Number(input.seq ?? 0),
      role: String(input.role ?? 'user'),
      text: text.slice(0, MAX_RECORD_CHARS),
      truncated: text.length > MAX_RECORD_CHARS,
      topics: Array.isArray(input.topics) ? input.topics.slice(0, 8) : [],
    }
    const segment = this.#segmentFor(record.session, at)
    const line = `${JSON.stringify(record)}\n`
    try {
      fs.mkdirSync(this.verbatimDir, { recursive: true })
      fs.appendFileSync(segment.file, line, 'utf8')
    } catch (error) {
      return { ok: false, reason: 'write-failed', message: String(error?.message ?? error) }
    }
    const bytes = Buffer.byteLength(line)
    segment.bytes = Number(segment.bytes ?? 0) + bytes
    segment.lines = Number(segment.lines ?? 0) + 1
    segment.firstAt = segment.firstAt ?? at
    segment.lastAt = at
    this.#saveIndex()
    const pruned = this.enforceQuota()
    return { ok: true, record, file: segment.file, pruned }
  }

  /** 总量超配额就从最旧的段删起，删到 90% 以下。 */
  enforceQuota() {
    let total = this.totalBytes()
    if (total <= this.quotaBytes) return 0
    const target = Math.floor(this.quotaBytes * 0.9)
    let removed = 0
    const sorted = this.index.segments.slice().sort((a, b) => String(a.firstAt ?? '').localeCompare(String(b.firstAt ?? '')))
    for (const segment of sorted) {
      if (total <= target) break
      try {
        const size = fs.existsSync(segment.file) ? fs.statSync(segment.file).size : 0
        fs.rmSync(segment.file, { force: true })
        total -= size
        removed += 1
      } catch {
        /* 删不掉就跳过，下次再试 */
      }
      this.index.segments = this.index.segments.filter((item) => item !== segment)
    }
    if (removed > 0) this.#saveIndex()
    return removed
  }

  totalBytes() {
    return this.index.segments.reduce((sum, segment) => sum + Number(segment.bytes ?? 0), 0)
  }

  stats() {
    const segments = this.index.segments.slice()
    const lines = segments.reduce((sum, segment) => sum + Number(segment.lines ?? 0), 0)
    const bytes = this.totalBytes()
    const times = segments.map((segment) => segment.firstAt).filter(Boolean).sort()
    const last = segments.map((segment) => segment.lastAt).filter(Boolean).sort()
    return {
      dir: this.dir,
      files: segments.length,
      lines,
      bytes,
      quotaBytes: this.quotaBytes,
      quotaRatio: this.quotaBytes > 0 ? bytes / this.quotaBytes : 0,
      sessions: new Set(segments.map((segment) => segment.sessionId)).size,
      oldestAt: times[0] ?? null,
      newestAt: last[last.length - 1] ?? null,
    }
  }

  segments() {
    return this.index.segments
      .slice()
      .sort((a, b) => String(b.lastAt ?? '').localeCompare(String(a.lastAt ?? '')))
      .map((segment) => ({ ...segment }))
  }

  /** 回溯检索：按字面命中打分，返回逐字原文。 */
  search(query, options = {}) {
    const limit = Math.max(1, Math.min(50, Number(options.limit ?? 8)))
    const grams = bigrams(String(query ?? ''))
    if (grams.length === 0) return { total: 0, hits: [], scanned: 0 }
    let scanned = 0
    const hits = []
    const files = this.index.segments.slice().sort((a, b) => String(b.lastAt ?? '').localeCompare(String(a.lastAt ?? '')))
    for (const segment of files) {
      let text = ''
      try {
        text = fs.readFileSync(segment.file, 'utf8')
      } catch {
        continue
      }
      for (const line of text.split('\n')) {
        if (!line.trim()) continue
        scanned += 1
        let record = null
        try {
          record = JSON.parse(line)
        } catch {
          continue
        }
        const body = String(record.text ?? '')
        let score = 0
        for (const gram of grams) if (body.includes(gram)) score += gram.length
        if (score <= 0) continue
        hits.push({
          id: record.id,
          at: record.at,
          session: record.session,
          role: record.role,
          text: body,
          topics: record.topics ?? [],
          score,
        })
      }
    }
    hits.sort((a, b) => (b.score === a.score ? String(b.at).localeCompare(String(a.at)) : b.score - a.score))
    return { total: hits.length, hits: hits.slice(0, limit), scanned }
  }
}

function bigrams(value) {
  const text = String(value ?? '').toLowerCase().trim()
  if (!text) return []
  const out = new Set()
  for (const word of text.match(/[a-z0-9_]{2,}/g) ?? []) out.add(word)
  const cjk = text.replace(/[^\u4e00-\u9fa5]/g, '')
  for (let index = 0; index < cjk.length - 1; index += 1) out.add(cjk.slice(index, index + 2))
  if (out.size === 0 && text.length >= 2) out.add(text.slice(0, 2))
  return Array.from(out)
}

function hashCode(value) {
  let hash = 0
  for (let index = 0; index < value.length; index += 1) {
    hash = (hash * 31 + value.charCodeAt(index)) | 0
  }
  return hash
}
