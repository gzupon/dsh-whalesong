/**
 * 鱼的记忆 · 大肥鱼入口（只读源）
 *
 * 大肥鱼是另一个角色往 JSONL 里追加的事件流。这里只做「增量读 + 洗一遍」：
 * 字节游标读到哪算哪、没有换行收尾的半行留给下次、机器记账行丢掉、已入库的 id 不再收。
 * 三条底线：不写源文件、不动它的 mtime、不猜那半行是什么。
 */
import fs from 'node:fs'
import path from 'node:path'

import { appendJsonl, nowIso, readJson, readJsonl, writeJson } from './store.js'

/**
 * 机器记账行前缀（sched: / browsed: / seen: / use: …）。
 * 这些是别的系统写给自己的状态行，不是人话；读时丢一层，注入侧还会再滤一层。
 */
export const NOISE = /^(sched|browsed|browse[a-z-]*|seen|use|meta|timer|digest|look(ed)?|judged|mat)\s*[:：]/i

/** 大肥鱼事件入库后的来源标记，用来和会话事件区分。 */
const FISH_SOURCE = 'dsh-fish'

/** 超过这个字数、又长得像 JSON 数组/对象的整行，按「机器清单」丢掉（人话不会这么长还带一堆引号）。 */
const JSONISH_MAX_CHARS = 240

/** 单次顺序读的块大小：64KB 足够摊平 syscall，又不会为读几行把整个文件吞进内存。 */
const CHUNK_BYTES = 64 * 1024

const LF = 0x0a
const CR = 0x0d

/** 默认一次最多解析多少行；和 readFishOnce 的 limit 默认保持一致。 */
const DEFAULT_LIMIT = 500

/**
 * 噪声判定：空行、机器记账前缀、超长的 JSON 样清单。
 * 只认这三种——宁可多留一句怪话，也不要把人话误杀。
 */
export function isFishNoise(text) {
  if (typeof text !== 'string') return true
  const line = text.trim()
  if (!line) return true
  if (NOISE.test(line)) return true
  return isJsonishList(line)
}

/**
 * 一条大肥鱼原始事件 → 事件池里的事件。
 * 文本是必要字段：没有正文的记账号码没有记忆价值，直接返回 null。
 */
export function mapFishEvent(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const text = textOf(raw)
  if (!text) return null
  const rawId = raw.id ?? raw.eventId
  if (rawId === undefined || rawId === null || rawId === '') return null

  const at = isoOf(raw.ts ?? raw.at ?? null)
  const kind = stringOf(raw.kind) || stringOf(raw.type) || 'fish'
  return {
    id: `fish:${rawId}`,
    at,
    source: FISH_SOURCE,
    text,
    kind,
    day: stringOf(raw.day) || dayOf(at),
    stage: raw.stage ?? null,
    refs: Array.isArray(raw.refs) ? raw.refs.slice() : [],
    confidence: confidenceOf(raw.confidence),
    origin: { id: rawId },
  }
}

/**
 * 按字节从 offset 往后读，最多取 limit 条完整行。
 *
 * 返回的 offset 永远落在「完整行的末尾」（也就是下一行的起点）：
 * 文件末尾没有换行的半行不计入 lines，offset 也不越过它，放进 rest 等下次补齐再解析。
 * 文件变短（被截断或替换）时旧游标失效，本次从头读；重复入库由 id 去重兜住。
 */
export function readNewRaw(file, offset = 0, limit = DEFAULT_LIMIT) {
  const requested = Number(offset)
  const start = Number.isFinite(requested) && requested > 0 ? Math.floor(requested) : 0

  let fd
  try {
    fd = fs.openSync(file, 'r')
  } catch {
    // 源文件不在/没权限：不抛异常，按「这次没有新内容」返回；要区分原因用 sourceInfo()
    return { lines: [], offset: start, rest: '' }
  }

  try {
    const size = fs.fstatSync(fd).size
    let pos = start > size ? 0 : start
    if (pos >= size) return { lines: [], offset: pos, rest: '' }

    const cap = normalizeLimit(limit)
    const lines = []
    // 跨块的同一行：先攒字节，等遇到换行再一次性按 UTF-8 解码（避免多字节字符被块边界劈开）
    const frags = []
    let lineStart = pos
    let stoppedByLimit = false
    const buffer = Buffer.allocUnsafe(CHUNK_BYTES)

    while (pos < size) {
      const want = Math.min(CHUNK_BYTES, size - pos)
      const got = fs.readSync(fd, buffer, 0, want, pos)
      if (!got || got <= 0) break
      const view = buffer.subarray(0, got)
      const base = pos
      pos += got

      let from = 0
      while (true) {
        if (lines.length >= cap) {
          stoppedByLimit = true
          break
        }
        const nl = view.indexOf(LF, from)
        if (nl < 0) break
        const head = view.subarray(from, nl)
        let lineBuf
        if (frags.length === 0) {
          lineBuf = head
        } else {
          frags.push(Buffer.from(head))
          lineBuf = Buffer.concat(frags)
          frags.length = 0
        }
        lines.push(trimEol(lineBuf))
        lineStart = base + nl + 1
        from = nl + 1
        if (from >= got) break
      }
      if (stoppedByLimit) break
      if (from < got) frags.push(Buffer.from(view.subarray(from)))
    }

    // 只有一路读到 EOF 时，frags 里剩下的才是「真正的半行」；被 limit 拦住时那是还没读的下一段
    const reachedEof = pos >= size
    const rest = !stoppedByLimit && reachedEof && frags.length ? Buffer.concat(frags).toString('utf8') : ''
    return { lines, offset: lineStart, rest }
  } finally {
    try {
      fs.closeSync(fd)
    } catch {
      /* 关不掉也就算了：只读句柄，进程退出会回收 */
    }
  }
}

/** 源文件现状，给状态页和「第一次读」判断用；读不到就当不存在。 */
export function sourceInfo(file) {
  if (!file) return { exists: false, size: 0, modifiedAt: null }
  try {
    const stat = fs.statSync(file)
    if (!stat.isFile()) return { exists: false, size: 0, modifiedAt: null }
    return { exists: true, size: stat.size, modifiedAt: new Date(stat.mtimeMs).toISOString() }
  } catch {
    return { exists: false, size: 0, modifiedAt: null }
  }
}

/**
 * 读一次大肥鱼：游标 → 增量读 → 洗（噪声/重复）→ 追加 events.jsonl → 写回游标。
 *
 * 参数里除了契约要求的 file / cursorFile / now / limit / skipNoise，另外认两个可选项：
 * - existingIds：调用方已有的 id 集合（Set 或数组，元素是入库后的 `fish:<原id>`）；
 *   给了它就不再自己扫 events.jsonl，避免大文件重复读。
 * - eventsPath：事件池路径；不传就按「游标文件同目录的 events.jsonl」推（见 REWRITE §1 布局）。
 * 返回的 read 只数非空行，恒等于 imported + skipped；noise 是 skipped 里属于噪声的那部分。
 */
export function readFishOnce({
  file,
  cursorFile,
  now = Date.now(),
  limit = DEFAULT_LIMIT,
  skipNoise = true,
  existingIds = null,
  eventsPath = null,
} = {}) {
  const info = sourceInfo(file)
  if (!info.exists) {
    return { ok: false, reason: 'source-missing', message: '大肥鱼源文件不在（或不是普通文件），游标原地不动' }
  }
  if (!cursorFile) {
    return { ok: false, reason: 'no-cursor-file', message: '没有给游标文件路径，没法记读完到哪儿' }
  }
  const eventsFile = eventsPath || path.join(path.dirname(cursorFile), 'events.jsonl')

  const cursor = normalizeCursor(readJson(cursorFile, null))
  const chunk = readNewRaw(file, cursor.offset, limit)

  const seen = toIdSet(existingIds)
  if (!existingIds) {
    for (const row of readJsonl(eventsFile).rows) {
      if (row && row.id) seen.add(String(row.id))
    }
  }

  const events = []
  let read = 0
  let skipped = 0
  let noise = 0
  for (const line of chunk.lines) {
    const raw = line.trim()
    if (!raw) continue
    read += 1

    let parsed
    try {
      parsed = JSON.parse(raw)
    } catch {
      skipped += 1
      continue
    }
    const event = mapFishEvent(parsed)
    if (!event) {
      skipped += 1
      continue
    }
    if (isFishNoise(event.text)) {
      noise += 1
      if (skipNoise) {
        skipped += 1
        continue
      }
    }
    if (seen.has(event.id)) {
      skipped += 1
      continue
    }
    seen.add(event.id)
    events.push(event)
  }

  // 先落事件再挪游标：万一追加半路失败，游标没动，下次靠 id 去重不会重复入库
  let imported = 0
  try {
    for (const event of events) {
      const written = appendJsonl(eventsFile, event)
      if (written && written.ok === false) throw new Error(written.reason || 'append-failed')
      imported += 1
    }
  } catch (error) {
    return { ok: false, reason: 'append-failed', message: messageOf(error) }
  }

  const after = sourceInfo(file)
  const nextCursor = {
    offset: chunk.offset,
    imported: cursor.imported + imported,
    skipped: cursor.skipped + skipped,
    lastRunAt: nowIso(now),
    sourceSize: after.exists ? after.size : info.size,
  }
  try {
    const written = writeJson(cursorFile, nextCursor)
    if (written && written.ok === false) throw new Error(written.reason || 'cursor-write-failed')
  } catch (error) {
    return { ok: false, reason: 'cursor-write-failed', message: messageOf(error) }
  }

  return {
    ok: true,
    read,
    imported,
    skipped,
    noise,
    // total = 大肥鱼累计入库数（游标里的 imported），等于事件池里 fish: 事件的总数
    total: nextCursor.imported,
    cursor: nextCursor,
  }
}

// ---------------------------------------------------------------- 内部小工具

/** limit 只接受正数；写错了就退回默认值，别让一次手滑把整份文件拖进内存。 */
function normalizeLimit(limit) {
  if (limit === Infinity) return Infinity
  const value = Number(limit)
  if (!Number.isFinite(value) || value <= 0) return DEFAULT_LIMIT
  return Math.floor(value)
}

/** 去掉行尾的 \r（CRLF 来源），其余字节原样按 UTF-8 解。 */
function trimEol(buffer) {
  let end = buffer.length
  if (end > 0 && buffer[end - 1] === CR) end -= 1
  return buffer.toString('utf8', 0, end)
}

/** 超长 + 以 [ 或 { 开头 + 能解析成对象/数组（或引号逗号密得像坏掉的 JSON）→ 机器清单。 */
function isJsonishList(text) {
  if (text.length <= JSONISH_MAX_CHARS) return false
  if (!/^[\[{]/.test(text)) return false
  try {
    const parsed = JSON.parse(text)
    return Array.isArray(parsed) || (parsed !== null && typeof parsed === 'object')
  } catch {
    // 被截断的 JSON 解析不了，但形状仍然骗不了人：引号成堆就是记账清单
    return text.split('"').length - 1 >= 8 && text.includes(',')
  }
}

/** 正文可能叫 text / content / message / body；数组形式的 content 只取文字块。 */
function textOf(raw) {
  for (const key of ['text', 'content', 'message', 'body', 'summary']) {
    const value = raw[key]
    if (typeof value === 'string') {
      const text = value.trim()
      if (text) return text
    }
    if (Array.isArray(value)) {
      const text = value
        .map((part) => (typeof part === 'string' ? part : typeof part?.text === 'string' ? part.text : ''))
        .join(' ')
        .replace(/\s+/g, ' ')
        .trim()
      if (text) return text
    }
  }
  return ''
}

/** 只要一行的字段（kind/type/day）：非空字符串才算数。 */
function stringOf(value) {
  if (typeof value !== 'string') return ''
  return value.trim()
}

/** 时间归一成 ISO：传数字按毫秒，传 Date 直接转，传字符串当作已经规范化过（原样返回）。 */
function isoOf(value) {
  if (value === undefined || value === null || value === '') return null
  if (typeof value === 'number') return Number.isFinite(value) ? new Date(value).toISOString() : null
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString()
  return String(value)
}

/** day 的兜底：从 ISO 时间里取日期部分；取不出来就给 null，不瞎编。 */
function dayOf(at) {
  if (typeof at !== 'string') return null
  const day = at.slice(0, 10)
  return /^\d{4}-\d{2}-\d{2}$/.test(day) ? day : null
}

/** 置信度默认 1（大肥鱼写进来的是直接观察，不是推测）；给了非数字就当没给。 */
function confidenceOf(value) {
  if (value === undefined || value === null) return 1
  const number = Number(value)
  return Number.isFinite(number) ? number : 1
}

/** 游标容错：坏的/缺字段的读成 0，别因为一个手改的 json 把增量读废掉。 */
function normalizeCursor(value) {
  const cursor = value && typeof value === 'object' && !Array.isArray(value) ? value : {}
  const offset = Number(cursor.offset)
  return {
    offset: Number.isFinite(offset) && offset > 0 ? Math.floor(offset) : 0,
    imported: countOf(cursor.imported),
    skipped: countOf(cursor.skipped),
    lastRunAt: typeof cursor.lastRunAt === 'string' ? cursor.lastRunAt : null,
    sourceSize: countOf(cursor.sourceSize),
  }
}

function countOf(value) {
  const number = Number(value)
  return Number.isFinite(number) && number > 0 ? Math.floor(number) : 0
}

function toIdSet(existingIds) {
  if (existingIds instanceof Set) return new Set([...existingIds].map(String))
  if (Array.isArray(existingIds)) return new Set(existingIds.map(String))
  return new Set()
}

function messageOf(error) {
  return error && typeof error.message === 'string' ? error.message : String(error)
}
