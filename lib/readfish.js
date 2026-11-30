/**
 * 鱼的记忆 · 读取大肥鱼（dsh-fish 的 events.jsonl）
 *
 * 大肥鱼的经历事件落在它自己家里的 `events.jsonl`，一行一条：
 *   { id, v, ts, day, stage, type, source, text, refs, verdict, confidence, flags }
 *
 * 这里只做「读 + 转成我们的事件」：
 *   - 按**字节游标**增量读，不重复处理老行
 *   - id 加前缀 `fish:`，跟自己采集的事件区分开
 *   - 只追加到 events.jsonl，不改别人的文件
 *   - 大肥鱼的文件只读，一个字节都不写
 */
import fs from 'node:fs'
import { appendJsonl, readJson, writeJson } from './store.js'

export const FISH_SOURCE_SCHEMA = 'fish-memory/read-fish@1'

/**
 * 大肥鱼的「机器记账行」：不是经历，是它自己的调度/浏览/调用回执。
 * 这些行搬进记忆只会占 L2 的名额，读取时直接跳过。
 */
const NOISE = /^(sched|browsed|browse[a-z-]*|seen|use|meta|timer|digest|look(ed)?|judged|mat)\s*[:：]/i
export function isFishNoise(text) {
  const value = String(text ?? '').trim()
  if (!value) return true
  if (NOISE.test(value)) return true
  // 一整行巨大 JSON 列表（浏览记录那种）也算记账
  if (value.length > 240 && /^[\[{]/.test(value)) return true
  return false
}

/** 游标文件：每个包一份。 */
export function cursorFile(files) {
  return `${files.root}/read-fish.json`
}

export function readCursor(files) {
  const stored = readJson(cursorFile(files), null)
  if (!stored || typeof stored !== 'object') {
    return { schema: FISH_SOURCE_SCHEMA, offset: 0, imported: 0, skipped: 0, lastRunAt: null, lastAt: null, sourceSize: 0 }
  }
  return {
    schema: FISH_SOURCE_SCHEMA,
    offset: Number(stored.offset ?? 0),
    imported: Number(stored.imported ?? 0),
    skipped: Number(stored.skipped ?? 0),
    lastRunAt: stored.lastRunAt ?? null,
    lastAt: stored.lastAt ?? null,
    sourceSize: Number(stored.sourceSize ?? 0),
  }
}

export function writeCursor(files, cursor, now = Date.now()) {
  const next = { ...cursor, schema: FISH_SOURCE_SCHEMA, lastRunAt: new Date(now).toISOString() }
  writeJson(cursorFile(files), next, { now })
  return next
}

/** 源文件现状（不读内容，只 stat）。 */
export function sourceInfo(file) {
  try {
    const stat = fs.statSync(file)
    return { exists: true, size: stat.size, modifiedAt: new Date(stat.mtimeMs).toISOString() }
  } catch (error) {
    return { exists: false, size: 0, modifiedAt: null, error: String(error?.message ?? error) }
  }
}

/**
 * 从游标往后读新字节，返回解析出来的原始事件。
 * 文件比游标短（被截断/换了个文件）就从头读一次。
 */
export function readNewRaw(file, offset, limit = 500) {
  const info = sourceInfo(file)
  if (!info.exists) return { ok: false, reason: 'source-missing', events: [], nextOffset: Number(offset ?? 0), info }
  const start = Number(offset ?? 0) > info.size ? 0 : Number(offset ?? 0)
  const fd = fs.openSync(file, 'r')
  let nextOffset = start
  const events = []
  try {
    const length = Math.max(0, info.size - start)
    const buffer = Buffer.alloc(length)
    let read = 0
    while (read < length) {
      const chunk = fs.readSync(fd, buffer, read, length - read, start + read)
      if (chunk <= 0) break
      read += chunk
    }
    const text = buffer.subarray(0, read).toString('utf8')
    const lines = text.split('\n')
    // 最后一段没有换行 = 半行，留给下次
    const tail = lines.pop()
    let consumed = 0
    for (const line of lines) {
      consumed += Buffer.byteLength(line, 'utf8') + 1
      const trimmed = line.trim()
      if (!trimmed) continue
      if (events.length >= limit) continue
      try {
        const parsed = JSON.parse(trimmed)
        if (parsed && typeof parsed === 'object' && parsed.id) events.push(parsed)
      } catch {
        /* 坏行跳过，不影响后面的 */
      }
    }
    // 若这批被 limit 截住了，游标只推进到已处理的那一行
    nextOffset = start + (events.length >= limit ? consumed : consumed)
    if (events.length >= limit) {
      // 重新算：只推进到最后一条被接收的行
      let offset = start
      let taken = 0
      for (const line of lines) {
        if (taken >= limit) break
        offset += Buffer.byteLength(line, 'utf8') + 1
        const trimmed = line.trim()
        if (!trimmed) continue
        try {
          const parsed = JSON.parse(trimmed)
          if (parsed && typeof parsed === 'object' && parsed.id) taken += 1
        } catch {
          /* 忽略 */
        }
      }
      nextOffset = start + offset
    }
    return { ok: true, events, nextOffset, info, tailPending: Boolean(tail) }
  } finally {
    fs.closeSync(fd)
  }
}

/** 大肥鱼事件 → 我们的事件（只在内存里转，不改源）。 */
export function mapFishEvent(raw, options = {}) {
  const at = String(raw.ts ?? new Date(options.now ?? Date.now()).toISOString())
  const text = String(raw.text ?? '').trim()
  return {
    id: `fish:${raw.id}`,
    at,
    source: 'dsh-fish',
    text,
    kind: String(raw.type ?? 'event'),
    day: raw.day ?? null,
    stage: raw.stage ?? null,
    refs: Array.isArray(raw.refs) ? raw.refs.slice(0, 20) : [],
    confidence: raw.confidence ?? null,
    origin: { id: String(raw.id), file: String(options.file ?? '') },
  }
}

/**
 * 跑一次读取：读新行 → 过滤已存在 → 追加。
 * @returns {{ok:boolean, reason?:string, read?:number, imported?:number, skipped?:number, total?:number, cursor?:object}}
 */
export function readFishOnce(input) {
  const files = input?.files
  const file = String(input?.file ?? '').trim()
  const now = Number(input?.now ?? Date.now())
  const limit = Math.max(1, Math.min(5000, Number(input?.limit ?? 500)))
  if (!files) return { ok: false, reason: 'no-files' }
  if (!file) return { ok: false, reason: 'no-source-file' }

  const cursor = readCursor(files)
  const read = readNewRaw(file, cursor.offset, limit)
  if (!read.ok) {
    return { ok: false, reason: read.reason ?? 'read-failed', cursor, info: read.info }
  }

  const known = new Set()
  try {
    const stored = readJsonlIds(files.events)
    for (const id of stored) known.add(id)
  } catch {
    /* 读不到就当全空 */
  }

  let imported = 0
  let skipped = 0
  let noise = 0
  let lastAt = cursor.lastAt
  const skipNoise = input?.skipNoise !== false
  for (const raw of read.events) {
    const mapped = mapFishEvent(raw, { file, now })
    if (!mapped.text) {
      skipped += 1
      continue
    }
    if (skipNoise && isFishNoise(mapped.text)) {
      // 机器记账行：不算失败，也不算入库
      noise += 1
      skipped += 1
      continue
    }
    if (known.has(mapped.id)) {
      skipped += 1
      continue
    }
    appendJsonl(files.events, mapped)
    known.add(mapped.id)
    imported += 1
    lastAt = mapped.at
  }

  const next = writeCursor(
    files,
    {
      ...cursor,
      offset: read.nextOffset,
      imported: cursor.imported + imported,
      skipped: cursor.skipped + skipped,
      lastAt,
      sourceSize: read.info?.size ?? 0,
    },
    now,
  )
  return {
    ok: true,
    read: read.events.length,
    imported,
    skipped,
    noise,
    total: cursor.imported + imported,
    cursor: next,
    info: read.info,
  }
}

/** 只取 events.jsonl 里的 id 集合（流式，避免整文件解析）。 */
function readJsonlIds(file) {
  const out = []
  let text = ''
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch {
    return out
  }
  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    const match = trimmed.match(/"id"\s*:\s*"([^"]+)"/)
    if (match) out.push(match[1])
  }
  return out
}
