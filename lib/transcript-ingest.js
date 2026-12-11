/**
 * 鲸歌 · 会话原文指针摄入（v4.3 P2.5，只读影子）
 *
 * 读 DSH 会话文件：session.v4.jsonl.zstd，多 zstd frame 拼接。
 * 只抽 user/assistant 的 text；system-reminder、工具结果、推理草稿一律跳过。
 * 默认关闭；只写指针/hash 与 cursor，不存正文、不进投影。
 */
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'

import { ensureDir, writeJson } from './store.js'
import { isEchoed, transcriptCursor, transcriptPointer } from './transcript.js'
import { readInjectedRanges } from './served-plan.js'
import { readConsultSessions } from './consult-registry.js'

export const TRANSCRIPT_INDEX_SCHEMA = 'whalesong/transcripts@1'
export const TRANSCRIPT_CURSOR_FILE = 'ingest-cursor.json'
const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])

export function transcriptsDir(stateDir) {
  return path.join(stateDir, 'transcripts')
}

/**
 * 从 DSH 的 overview 缓存读会话标题（只读，不猜）。
 * 路径：<DSH home>/storages/dsh-context/overview-cache.v3/shard-*.json
 * 取 sessions[].values.title；没有就回 null，不拿正文兜底。
 */
export function readSessionTitles(dshHome) {
  const dir = path.join(String(dshHome ?? ''), 'storages', 'dsh-context', 'overview-cache.v3')
  const titles = new Map()
  let files = []
  try {
    files = fs.readdirSync(dir).filter((name) => /^shard-\d+\.json$/.test(name))
  } catch {
    return titles
  }
  for (const name of files) {
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'))
      for (const session of Array.isArray(parsed?.sessions) ? parsed.sessions : []) {
        const id = String(session?.materialization?.facts?.id ?? session?.id ?? '')
        const title = String(session?.values?.title ?? '').replace(/\s+/g, ' ').trim().slice(0, 120)
        if (id && title) titles.set(id, title)
      }
    } catch {
      /* 坏 shard 跳过，不猜内容 */
    }
  }
  return titles
}

/**
 * 备用来源：<DSH home>/storages/session_projcache/sessions/<sessionId>.json
 * 结构：record.rows.title = { ver, seq, val }；只读 val，不猜。
 */
export function readProjCacheTitle(dshHome, sessionId) {
  const file = path.join(String(dshHome ?? ''), 'storages', 'session_projcache', 'sessions', `${String(sessionId ?? '')}.json`)
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
    const cell = parsed?.record?.rows?.title
    const value = typeof cell === 'string' ? cell : cell?.val
    const title = String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, 120)
    return title || null
  } catch {
    return null
  }
}

function splitZstdFrames(buffer) {
  const positions = []
  for (let index = 0; index + 3 < buffer.length; index += 1) {
    if (buffer[index] === 0x28 && buffer[index + 1] === 0xb5 && buffer[index + 2] === 0x2f && buffer[index + 3] === 0xfd) positions.push(index)
  }
  const chunks = []
  for (let index = 0; index < positions.length; index += 1) {
    const start = positions[index]
    const end = index + 1 < positions.length ? positions[index + 1] : buffer.length
    try {
      chunks.push(zlib.zstdDecompressSync(buffer.subarray(start, end)))
    } catch {
      // 尾部半帧/坏帧跳过，不猜内容
    }
  }
  return Buffer.concat(chunks)
}

export function readSessionEvents(file) {
  const raw = fs.readFileSync(file)
  const text = splitZstdFrames(raw).toString('utf8')
  const events = []
  let corruptTail = false
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    try {
      events.push(JSON.parse(line))
    } catch {
      corruptTail = true
    }
  }
  const header = events.find((event) => event?.type === 'session')
  const version = Number(header?.version)
  if (!header || version !== 4) return { ok: false, reason: 'transcript_unsupported', version: version || null }
  return { ok: true, header, events, corruptTail }
}

function messageText(event) {
  const data = event?.data ?? {}
  // user/message 把 content 写在 data.content；assistant/message 包在 data.message.content。
  const message = data.message && typeof data.message === 'object' ? data.message : data
  const content = message.content
  if (!Array.isArray(content)) return ''
  return content.filter((block) => block?.type === 'text').map((block) => String(block.text ?? '')).join('\n').trim()
}

function sourceOf(event) {
  const data = event?.data
  const source = data?.source ?? data?.message?.source
  return source && typeof source === 'object' ? source : null
}

/**
 * 宿主注入的 user 消息不是人说的话：时间快照、运行环境、技能目录、goal 提示、
 * 压缩检查点、主动唤醒。按 source.kind 判——正文可以被改写，kind 不会。
 * 老宿主没有 source 时返回 false，交给 isInjectedSystemText 用正文兜底。
 */
const INJECTED_USER_SOURCE_KINDS = new Set([
  'time-context',
  'runtime-context',
  'skill-catalog',
  'goal',
  'tool-goal',
  'compact-checkpoint',
  'fish-wake',
  'system',
  'system-reminder',
])

function isInjectedUserMessage(event) {
  const source = sourceOf(event)
  if (!source) return false
  if (source.bridge === true) return false
  const kind = String(source.kind ?? '').trim()
  if (!kind) return false
  return INJECTED_USER_SOURCE_KINDS.has(kind)
}

function isInjectedSystemText(text) {
  const value = String(text ?? '').trim()
  if (!value) return true
  return value.startsWith('<system-reminder>')
    || value.startsWith('<available_skills>')
    || value.startsWith('Current working directory:')
    || value.startsWith('Time sampled while preparing')
    || value.startsWith('Browser time zone for this request')
    || value.startsWith('This is an automatically generated checkpoint')
    || value.startsWith('<goal_round>')
    || value.startsWith('<goal_complete>')
}

/** 说话人：owner 本人、model 她自己、guest 外客（微信等桥）。 */
function speakerOf(event, role) {
  const source = sourceOf(event)
  if (role === 'assistant') {
    return {
      speaker: 'model',
      speakerId: [source?.provider, source?.model].filter(Boolean).join('/') || 'model',
    }
  }
  if (source?.kind === 'wechat' || source?.bridge === true) {
    return {
      speaker: 'guest',
      speakerId: String(source?.sender ?? source?.speakerId ?? 'guest'),
    }
  }
  return { speaker: 'owner', speakerId: 'owner' }
}

export function extractTranscriptMessages(events, { includeAssistant = true } = {}) {
  const messages = []
  for (const event of Array.isArray(events) ? events : []) {
    if (event?.type !== 'user/message' && event?.type !== 'assistant/message') continue
    const role = event.type === 'user/message' ? 'user' : 'assistant'
    if (role === 'assistant' && includeAssistant !== true) continue
    if (role === 'user' && isInjectedUserMessage(event)) continue
    const text = messageText(event)
    if (isInjectedSystemText(text)) continue
    const { speaker, speakerId } = speakerOf(event, role)
    messages.push({
      sessionId: String(event?.data?.sessionId ?? ''),
      offset: Number.isFinite(Number(event?.seq)) ? Number(event.seq) : messages.length,
      role,
      speaker,
      speakerId,
      at: Number.isFinite(Number(event?.time)) ? new Date(Number(event.time)).toISOString() : null,
      text,
    })
  }
  return messages
}

function indexFile(stateDir) {
  return path.join(transcriptsDir(stateDir), 'index.jsonl')
}

/** 读指针索引（证据回指核验用）。坏行跳过，不猜内容。 */
export function readTranscriptIndex(stateDir) {
  const file = indexFile(stateDir)
  if (!fs.existsSync(file)) return []
  const rows = []
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue
    try {
      const row = JSON.parse(line)
      if (row && row.id) rows.push(row)
    } catch {
      /* 坏行跳过 */
    }
  }
  return rows
}

function appendIndex(stateDir, pointers) {
  const dir = transcriptsDir(stateDir)
  ensureDir(dir)
  const file = indexFile(stateDir)
  const seen = new Set()
  if (fs.existsSync(file)) {
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
      if (!line.trim()) continue
      try { seen.add(JSON.parse(line).id) } catch { /* 跳过坏行 */ }
    }
  }
  const added = []
  for (const pointer of pointers) {
    if (seen.has(pointer.id)) continue
    seen.add(pointer.id)
    added.push(pointer)
  }
  if (added.length > 0) fs.appendFileSync(file, added.map((row) => JSON.stringify(row)).join('\n') + '\n', 'utf8')
  return { count: added.length, rows: added }
}

/**
 * @param {object} input
 * @param {string} input.sessionsRoot  ~/.dsh/sessions
 * @param {string} input.stateDir      ~/.dsh/whalesong
 * @param {Array} [input.echoRanges]   S13 注入区间
 * @param {number} [input.limitSessions]
 * @param {string|null} [input.timelineId] 服务侧 principal→timeline 映射的结果
 * @param {object} [input.sessionTimelines] 按会话覆盖的 timeline 配置
 * @param {boolean} [input.cacheText] 是否落正文副本（默认 false）
 * @param {number} [input.keepDays]   指针索引保留天数（最小 7）
 */
export function ingestTranscripts({
  sessionsRoot,
  stateDir,
  echoRanges = [],
  includeAssistant = true,
  limitSessions = 50,
  now = null,
  timelineId = null,
  sessionTimelines = null,
  cacheText = false,
  keepDays = 30,
  cursor = null,
  excludeSessions = [],
} = {}) {
  if (!sessionsRoot || !fs.existsSync(sessionsRoot)) return { ok: false, reason: 'transcript_missing', sessions: 0, pointers: 0 }
  // S22：consult 起过的 child 会话 + 配置排除表，都不进共享索引。
  const excluded = new Set(readConsultSessions(stateDir))
  for (const id of Array.isArray(excludeSessions) ? excludeSessions : []) {
    const value = String(id ?? '').trim()
    if (value) excluded.add(value)
  }
  let excludedSessions = 0
  const purgedExcluded = removeTranscriptSessions(stateDir, [...excluded])
  // 客户端游标是「已读到的 offset」下限：只能向前推进，不能回退覆盖服务端游标。
  const cursorFloors = (() => {
    const floors = new Map()
    if (!cursor || typeof cursor !== 'object') return floors
    const rows = cursor.sessions && typeof cursor.sessions === 'object'
      ? cursor.sessions
      : (cursor.sessionId != null ? { [String(cursor.sessionId)]: cursor.offset } : {})
    for (const [id, value] of Object.entries(rows)) {
      const offset = Number(value)
      if (Number.isFinite(offset) && offset >= 0) floors.set(String(id), offset)
    }
    return floors
  })()
  const sessionDirs = []
  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.isFile() && entry.name === 'session.v4.jsonl.zstd') sessionDirs.push(full)
    }
  }
  walk(sessionsRoot)
  sessionDirs.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)
  const pointers = []
  const cursors = []
  let unsupported = 0
  let skipped = 0
  let truncatedSessions = 0
  let cached = 0
  for (const file of sessionDirs.slice(0, Math.max(0, Number(limitSessions) || 0))) {
    const sessionId = path.basename(path.dirname(file))
    if (excluded.has(sessionId)) {
      excludedSessions += 1
      continue
    }
    const loaded = readSessionEvents(file)
    if (!loaded.ok) {
      unsupported += 1
      continue
    }
    const sessionTimeline = sessionTimelines && typeof sessionTimelines === 'object' && sessionTimelines[sessionId] != null
      ? String(sessionTimelines[sessionId])
      : (timelineId == null ? null : String(timelineId))
    const cursorPath = path.join(transcriptsDir(stateDir), `${sessionId}.cursor.json`)
    let lastOffset = -1
    let lastSize = null
    try {
      if (fs.existsSync(cursorPath)) {
        const prior = JSON.parse(fs.readFileSync(cursorPath, 'utf8'))
        lastOffset = Number(prior.offset ?? -1)
        lastSize = Number.isFinite(Number(prior.size)) ? Number(prior.size) : null
      }
    } catch {
      lastOffset = -1
    }
    const floor = cursorFloors.get(sessionId)
    if (floor != null && floor > lastOffset) lastOffset = floor
    const currentSize = fs.statSync(file).size
    if (lastSize != null && currentSize < lastSize) {
      // 源文件被截断/重写：游标回到起点重扫，已入索引的指针按 id 去重。
      lastOffset = -1
      truncatedSessions += 1
    }
    const allMessages = extractTranscriptMessages(loaded.events, { includeAssistant })
    const messages = allMessages.filter((message) => Number(message.offset) > lastOffset)
    skipped += allMessages.length - messages.length
    const textById = new Map()
    for (const message of messages) {
      const pointer = transcriptPointer({
        sessionId,
        offset: message.offset,
        role: message.role,
        speaker: message.speaker,
        speakerId: message.speakerId,
        at: message.at,
        text: message.text,
        echoed: isEchoed(message.text, echoRanges),
      })
      if (pointer.ok) {
        // transcriptPointer 不接受 timeline 字段，这里手工补上（只读指针，不含正文）。
        pointer.pointer.timelineId = sessionTimeline
        pointers.push(pointer.pointer)
        textById.set(pointer.pointer.id, pointer.text)
      }
    }
    // §13.5.3：默认不落正文；开启 cacheText 才写副本，并落审计。
    if (cacheText && messages.length > 0) {
      const bodyFile = path.join(transcriptsDir(stateDir), `${sessionId}.body.jsonl`)
      ensureDir(path.dirname(bodyFile))
      const lines = []
      for (const pointer of pointers.filter((row) => row.sessionId === sessionId && textById.has(row.id))) {
        lines.push(JSON.stringify({ schema: 'whalesong/transcript-body@1', id: pointer.id, offset: pointer.offset, role: pointer.role, speaker: pointer.speaker, at: pointer.at, text: textById.get(pointer.id) }))
      }
      if (lines.length > 0) {
        fs.appendFileSync(bodyFile, lines.join('\n') + '\n', 'utf8')
        cached += lines.length
      }
    }
    cursors.push({
      ...transcriptCursor({
        sessionId,
        offset: loaded.corruptTail ? Math.max(0, lastOffset) : (messages.length > 0 ? messages.at(-1).offset : (allMessages.at(-1)?.offset ?? lastOffset)),
        updatedAt: now ?? new Date().toISOString(),
      }),
      size: currentSize,
    })
  }
  const appended = appendIndex(stateDir, pointers)
  const pruned = pruneTranscriptIndex(stateDir, { keepDays, now })
  const dir = transcriptsDir(stateDir)
  ensureDir(dir)
  for (const cursor of cursors) writeJson(path.join(dir, `${cursor.sessionId}.cursor.json`), cursor)
  writeJson(path.join(dir, TRANSCRIPT_CURSOR_FILE), {
    schema: 'whalesong/ingest-cursor@2',
    sources: [{ source: 'session-transcript', updatedAt: now ?? new Date().toISOString(), sessions: cursors.length, pointers: pointers.length, pruned, cached }],
  })
  if (cacheText) {
    fs.appendFileSync(
      path.join(dir, 'audit.jsonl'),
      JSON.stringify({ schema: 'whalesong/transcript-audit@1', at: now ?? new Date().toISOString(), actor: 'ingest', action: 'cacheText', sessions: cursors.length, cached }) + '\n',
      'utf8',
    )
  }
  return {
    ok: true,
    sessions: cursors.length,
    pointers: pointers.length,
    added: appended.count,
    skipped,
    truncatedSessions,
    unsupported,
    cached,
    pruned,
    excludedSessions,
    excludedPointers: purgedExcluded.removed,
    excludedBodies: purgedExcluded.bodies,
    timelineId: timelineId == null ? null : String(timelineId),
    cursor: {
      schema: 'whalesong/ingest-cursor@2',
      source: 'session-transcript',
      updatedAt: now ?? new Date().toISOString(),
      sessions: Object.fromEntries(cursors.map((row) => [row.sessionId, row.offset])),
    },
  }
}

/** §13.5.9：keepDays（默认 30，最小 7）只作用于指针索引。 */
/**
 * S22：把已排除会话的旧指针/正文副本从共享索引里清掉。
 * 只按 sessionId 精确匹配；坏行跳过，不猜。
 */
export function removeTranscriptSessions(stateDir, sessions = []) {
  const excluded = new Set()
  for (const id of Array.isArray(sessions) ? sessions : []) {
    const value = String(id ?? '').trim()
    if (value) excluded.add(value)
  }
  if (excluded.size === 0) return { removed: 0, bodies: 0 }
  const file = indexFile(stateDir)
  let removed = 0
  if (fs.existsSync(file)) {
    const rows = []
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
      if (!line.trim()) continue
      try {
        const row = JSON.parse(line)
        if (row?.sessionId && excluded.has(String(row.sessionId))) {
          removed += 1
          continue
        }
        rows.push(row)
      } catch {
        /* 坏行跳过 */
      }
    }
    if (removed > 0) fs.writeFileSync(file, rows.map((row) => JSON.stringify(row)).join('\n') + (rows.length > 0 ? '\n' : ''), 'utf8')
  }
  let bodies = 0
  const dir = transcriptsDir(stateDir)
  for (const id of excluded) {
    if (path.basename(id) !== id) continue
    const body = path.join(dir, `${id}.body.jsonl`)
    try {
      if (fs.existsSync(body)) {
        fs.unlinkSync(body)
        bodies += 1
      }
    } catch {
      /* 清正文失败不阻断摄入；指针已清 */
    }
  }
  return { removed, bodies }
}

export function pruneTranscriptIndex(stateDir, { keepDays = 30, now = null } = {}) {
  const file = indexFile(stateDir)
  if (!fs.existsSync(file)) return 0
  const days = Math.max(7, Number(keepDays) || 30)
  const numeric = Number(now)
  const stampNow = Number.isFinite(numeric) ? numeric : Date.parse(String(now ?? ''))
  const cutoff = (Number.isFinite(stampNow) ? stampNow : Date.now()) - days * 24 * 3600 * 1000
  const rows = []
  let pruned = 0
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue
    try {
      const row = JSON.parse(line)
      const stamp = Date.parse(String(row?.at ?? ''))
      if (Number.isFinite(stamp) && stamp < cutoff) {
        pruned += 1
        continue
      }
      rows.push(row)
    } catch {
      /* 坏行跳过 */
    }
  }
  if (pruned > 0) fs.writeFileSync(file, rows.map((row) => JSON.stringify(row)).join('\n') + (rows.length > 0 ? '\n' : ''), 'utf8')
  return pruned
}

/** timeline 聚合：同一个 timelineId 下的会话 id（去重、按索引顺序）。 */
export function transcriptIndexSessions(stateDir, timelineId = null) {
  const rows = readTranscriptIndex(stateDir)
  const wanted = timelineId == null ? null : String(timelineId)
  const seen = new Set()
  for (const row of rows) {
    if (wanted == null ? row.timelineId != null : String(row.timelineId ?? '') !== wanted) continue
    if (row.sessionId) seen.add(String(row.sessionId))
  }
  return [...seen]
}

/**
 * v4.5 S19：会话发现只回元数据，不回正文/路径/cwd。
 * timeline=null 时只允许 currentSessionId 这一条；调用方负责给 scope。
 */
export function transcriptSessions({ stateDir, sessionsRoot = null, timeline = null, currentSessionId = null, limit = 20 } = {}) {
  const rows = readTranscriptIndex(stateDir)
  const dshHome = sessionsRoot ? path.dirname(String(sessionsRoot)) : null
  const titles = dshHome ? readSessionTitles(dshHome) : new Map()
  const wantedTimeline = timeline == null ? null : String(timeline)
  const wantedSession = currentSessionId == null ? null : String(currentSessionId)
  const bySession = new Map()
  for (const row of rows) {
    const sessionId = String(row.sessionId ?? '')
    if (!sessionId) continue
    if (wantedTimeline == null) {
      if (wantedSession == null || sessionId !== wantedSession) continue
    } else if (String(row.timelineId ?? '') !== wantedTimeline) {
      continue
    }
    const at = String(row.at ?? '')
    const stamp = Date.parse(at)
    const entry = bySession.get(sessionId) ?? {
      sessionId,
      title: titles.get(sessionId) ?? null,
      timelineId: row.timelineId == null ? null : String(row.timelineId),
      firstAt: null,
      lastAt: null,
      messages: 0,
      _ids: new Set(),
    }
    bySession.set(sessionId, entry)
    const pointerId = row.txId == null ? row.id : row.txId
    if (pointerId && !entry._ids.has(String(pointerId))) {
      entry._ids.add(String(pointerId))
      entry.messages += 1
    }
    if (Number.isFinite(stamp)) {
      if (entry.firstAt == null || stamp < Date.parse(entry.firstAt)) entry.firstAt = at
      if (entry.lastAt == null || stamp > Date.parse(entry.lastAt)) entry.lastAt = at
    }
  }
  const all = [...bySession.values()]
    .map(({ _ids, ...row }) => {
      const title = row.title ?? (dshHome ? readProjCacheTitle(dshHome, row.sessionId) : null)
      return { ...row, title }
    })
    .sort((a, b) => (Date.parse(String(b.lastAt ?? '')) || 0) - (Date.parse(String(a.lastAt ?? '')) || 0) || a.sessionId.localeCompare(b.sessionId))
  const cap = Math.max(0, Math.floor(Number(limit) || 0))
  return {
    ok: true,
    sessions: all.slice(0, cap),
    truncated: all.length > cap,
  }
}

/** status 用：指针/会话/正文副本计数，只回计数。 */
export function transcriptStatus(stateDir) {
  const dir = transcriptsDir(stateDir)
  const rows = readTranscriptIndex(stateDir)
  const sessions = new Set(rows.map((row) => String(row.sessionId ?? '')).filter(Boolean))
  const timelines = new Set(rows.map((row) => row.timelineId).filter((value) => value != null).map(String))
  let bodies = 0
  if (fs.existsSync(dir)) {
    bodies = fs.readdirSync(dir).filter((name) => /^.+\.body\.jsonl$/.test(name)).length
  }
  return {
    schema: 'whalesong/transcripts@1',
    pointers: rows.length,
    sessions: sessions.size,
    timelines: timelines.size,
    bodies,
    echoed: rows.filter((row) => row.echoed === true).length,
  }
}

export function findSessionFile(sessionsRoot, sessionId) {
  if (!sessionsRoot || !sessionId || !fs.existsSync(sessionsRoot)) return null
  let found = null
  function walk(dir) {
    if (found) return
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        if (entry.name === sessionId && fs.existsSync(path.join(full, 'session.v4.jsonl.zstd'))) {
          found = path.join(full, 'session.v4.jsonl.zstd')
          return
        }
        walk(full)
      }
    }
  }
  walk(sessionsRoot)
  return found
}

function parseStamp(value) {
  if (value == null || String(value).trim() === '') return null
  const ms = Date.parse(String(value))
  return Number.isFinite(ms) ? ms : null
}

function readCachedBody(stateDir, sessionId) {
  const file = path.join(transcriptsDir(stateDir), `${String(sessionId)}.body.jsonl`)
  if (!fs.existsSync(file)) return null
  const rows = []
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue
    try {
      const row = JSON.parse(line)
      rows.push({ txId: row.id, offset: Number(row.offset) || 0, role: row.role, speaker: row.speaker, speakerId: row.speaker, at: row.at, text: row.text })
    } catch {
      /* 坏行跳过 */
    }
  }
  return rows
}

/**
 * v4.3 §13.5.5：按需读取原文；双帽、scope、S13、审计。不写 system prompt。
 * sessionIds 可传多条（同 timeline 聚合）；since/until 按 at 过滤；
 * includeAssistant=false 只回 user 侧；源文件缺失时可退回 cacheText 副本。
 */
export function readTranscriptTail({
  sessionsRoot,
  stateDir,
  sessionId = null,
  sessionIds = null,
  timeline = null,
  limit = 20,
  maxChars = 4000,
  includeEcho = false,
  includeAssistant = true,
  since = null,
  until = null,
  speaker = null,
  clientKind = 'local',
  owner = 'owner',
  at = null,
} = {}) {
  if (clientKind === 'subagent' || clientKind === 'external') return { ok: false, reason: 'transcript_egress_forbidden' }
  const wantedSessions = []
  if (Array.isArray(sessionIds) && sessionIds.length > 0) {
    for (const item of sessionIds) if (item) wantedSessions.push(String(item))
  } else if (sessionId) {
    wantedSessions.push(String(sessionId))
  }
  const uniqueSessions = [...new Set(wantedSessions)]
  if (uniqueSessions.length === 0) return { ok: false, reason: 'transcript_missing' }

  const indexRows = readTranscriptIndex(stateDir)
  const timelineBySession = new Map()
  for (const row of indexRows) {
    const key = String(row.sessionId ?? '')
    if (!key) continue
    const value = row.timelineId == null ? null : String(row.timelineId)
    if (!timelineBySession.has(key) || (timelineBySession.get(key) == null && value != null)) timelineBySession.set(key, value)
  }
  const wantedTimeline = timeline == null ? null : String(timeline)
  if (wantedTimeline != null) {
    for (const sid of uniqueSessions) {
      const bound = timelineBySession.get(sid)
      if (bound != null && bound !== wantedTimeline) return { ok: false, reason: 'transcript_scope_mismatch' }
    }
  }

  const ranges = readInjectedRanges(stateDir)
  const sinceMs = parseStamp(since)
  const untilMs = parseStamp(until)
  const merged = []
  let missing = 0
  for (const sid of uniqueSessions) {
    let messages = null
    const file = findSessionFile(sessionsRoot, sid)
    if (file) {
      const loaded = readSessionEvents(file)
      if (!loaded.ok) return { ok: false, reason: loaded.reason }
      messages = extractTranscriptMessages(loaded.events, { includeAssistant: includeAssistant !== false })
    } else {
      messages = readCachedBody(stateDir, sid)
      if (!messages) {
        missing += 1
        continue
      }
    }
    for (const message of messages) {
      const stamp = Date.parse(String(message.at ?? ''))
      if (sinceMs !== null && Number.isFinite(stamp) && stamp < sinceMs) continue
      if (untilMs !== null && Number.isFinite(stamp) && stamp > untilMs) continue
      const pointer = transcriptPointer({
        sessionId: sid,
        offset: message.offset,
        role: message.role,
        speaker: message.speaker,
        speakerId: message.speakerId,
        at: message.at,
        text: message.text,
        echoed: isEchoed(message.text, ranges),
      })
      if (!pointer.ok) continue
      merged.push({
        sessionId: sid,
        txId: message.txId ?? pointer.pointer.id,
        role: message.role,
        speaker: message.speaker,
        at: message.at,
        offset: Number(message.offset) || 0,
        text: pointer.text,
        echoed: pointer.pointer.echoed,
      })
    }
  }
  if (merged.length === 0 && missing > 0) return { ok: false, reason: 'transcript_missing' }
  merged.sort((a, b) => (Date.parse(String(a.at ?? '')) || 0) - (Date.parse(String(b.at ?? '')) || 0) || a.offset - b.offset)
  const wantedSpeakers = speaker == null
    ? null
    : new Set((Array.isArray(speaker) ? speaker : [speaker]).map(String))
  const bySpeaker = wantedSpeakers == null
    ? merged
    : merged.filter((message) => wantedSpeakers.has(String(message.speaker ?? '')) || wantedSpeakers.has(String(message.speakerId ?? '')))
  const wanted = bySpeaker.filter((message) => includeEcho || !message.echoed)
  let truncated = wanted.length < bySpeaker.length
  const capCount = Math.max(0, Math.floor(Number(limit) || 0))
  if (wanted.length > capCount) truncated = true
  const picked = wanted.slice(-capCount)
  let chars = 0
  const output = []
  for (let index = picked.length - 1; index >= 0; index -= 1) {
    const message = picked[index]
    if (chars + message.text.length > Math.max(0, Number(maxChars) || 0)) {
      truncated = true
      break
    }
    chars += message.text.length
    output.unshift({ txId: message.txId, role: message.role, speaker: message.speaker, at: message.at, text: message.text, sessionId: message.sessionId })
  }
  const last = picked.at(-1) ?? null
  const cursor = {
    sessionId: last?.sessionId ?? uniqueSessions[0],
    offset: last?.offset ?? 0,
    updatedAt: at ?? new Date().toISOString(),
    formatVersion: 'session.v4',
  }
  const dir = transcriptsDir(stateDir)
  ensureDir(dir)
  const audit = {
    schema: 'whalesong/transcript-audit@1',
    at: at ?? new Date().toISOString(),
    actor: clientKind,
    sessionId: uniqueSessions.length === 1 ? uniqueSessions[0] : null,
    sessions: uniqueSessions.length,
    count: output.length,
    bytes: chars,
    includeEcho: includeEcho === true,
  }
  fs.appendFileSync(path.join(dir, 'audit.jsonl'), JSON.stringify(audit) + '\n', 'utf8')
  return { ok: true, messages: output, truncated, reason: truncated ? 'transcript_tail_limited' : null, cursor, sessions: uniqueSessions.length, missing }
}