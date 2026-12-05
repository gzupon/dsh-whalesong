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

export const TRANSCRIPT_INDEX_SCHEMA = 'whalesong/transcripts@1'
export const TRANSCRIPT_CURSOR_FILE = 'ingest-cursor.json'
const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])

export function transcriptsDir(stateDir) {
  return path.join(stateDir, 'transcripts')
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

function messageText(message) {
  const content = message?.data?.content
  if (!Array.isArray(content)) return ''
  return content.filter((block) => block?.type === 'text').map((block) => String(block.text ?? '')).join('\n').trim()
}

function isInjectedSystemText(text) {
  const value = String(text ?? '').trim()
  if (!value) return true
  return value.startsWith('<system-reminder>') || value.startsWith('<available_skills>') || value.startsWith('Current working directory:')
}

export function extractTranscriptMessages(events, { includeAssistant = true } = {}) {
  const messages = []
  for (const event of Array.isArray(events) ? events : []) {
    if (event?.type !== 'user/message' && event?.type !== 'assistant/message') continue
    const role = event.type === 'user/message' ? 'user' : 'assistant'
    if (role === 'assistant' && includeAssistant !== true) continue
    const text = messageText(event)
    if (isInjectedSystemText(text)) continue
    const source = event?.data?.source ?? {}
    const speaker = role === 'user' ? 'owner' : 'model'
    const speakerId = role === 'user' ? 'owner' : [source.provider, source.model].filter(Boolean).join('/') || 'model'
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
  return added.length
}

/**
 * @param {object} input
 * @param {string} input.sessionsRoot  ~/.dsh/sessions
 * @param {string} input.stateDir      ~/.dsh/whalesong
 * @param {Array} [input.echoRanges]   S13 注入区间
 * @param {number} [input.limitSessions]
 */
export function ingestTranscripts({ sessionsRoot, stateDir, echoRanges = [], includeAssistant = true, limitSessions = 50, now = null } = {}) {
  if (!sessionsRoot || !fs.existsSync(sessionsRoot)) return { ok: false, reason: 'transcript_missing', sessions: 0, pointers: 0 }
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
  for (const file of sessionDirs.slice(0, Math.max(0, Number(limitSessions) || 0))) {
    const sessionId = path.basename(path.dirname(file))
    const loaded = readSessionEvents(file)
    if (!loaded.ok) {
      unsupported += 1
      continue
    }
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
    const currentSize = fs.statSync(file).size
    if (lastSize != null && currentSize < lastSize) {
      // 源文件被截断/重写：游标回到起点重扫，已入索引的指针按 id 去重。
      lastOffset = -1
      truncatedSessions += 1
    }
    const allMessages = extractTranscriptMessages(loaded.events, { includeAssistant })
    const messages = allMessages.filter((message) => Number(message.offset) > lastOffset)
    skipped += allMessages.length - messages.length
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
      if (pointer.ok) pointers.push(pointer.pointer)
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
  const added = appendIndex(stateDir, pointers)
  const dir = transcriptsDir(stateDir)
  ensureDir(dir)
  for (const cursor of cursors) writeJson(path.join(dir, `${cursor.sessionId}.cursor.json`), cursor)
  writeJson(path.join(dir, TRANSCRIPT_CURSOR_FILE), {
    schema: 'whalesong/ingest-cursor@2',
    sources: [{ source: 'session-transcript', updatedAt: now ?? new Date().toISOString(), sessions: cursors.length, pointers: pointers.length }],
  })
  return { ok: true, sessions: cursors.length, pointers: pointers.length, added, skipped, truncatedSessions, unsupported }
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

/** v4.3 §13.5.5：按需读取原文；双帽、scope、S13、审计。不写 system prompt。 */
export function readTranscriptTail({ sessionsRoot, stateDir, sessionId, timeline = null, limit = 20, maxChars = 4000, includeEcho = false, clientKind = 'local', owner = 'owner', at = null } = {}) {
  if (clientKind === 'subagent' || clientKind === 'external') return { ok: false, reason: 'transcript_egress_forbidden' }
  const file = findSessionFile(sessionsRoot, String(sessionId ?? ''))
  if (!file) return { ok: false, reason: 'transcript_missing' }
  const loaded = readSessionEvents(file)
  if (!loaded.ok) return { ok: false, reason: loaded.reason }
  const indexFile = path.join(transcriptsDir(stateDir), 'index.jsonl')
  let timelineMismatch = false
  if (timeline != null && fs.existsSync(indexFile)) {
    for (const line of fs.readFileSync(indexFile, 'utf8').split('\n')) {
      if (!line.trim()) continue
      try {
        const row = JSON.parse(line)
        if (row.sessionId === sessionId && row.timelineId != null && row.timelineId !== timeline) timelineMismatch = true
      } catch { /* skip */ }
    }
  }
  if (timelineMismatch) return { ok: false, reason: 'transcript_scope_mismatch' }
  const ranges = readInjectedRanges(stateDir)
  const messages = extractTranscriptMessages(loaded.events, { includeAssistant: true }).map((message) => {
    const pointer = transcriptPointer({ sessionId, offset: message.offset, role: message.role, speaker: message.speaker, speakerId: message.speakerId, at: message.at, text: message.text, echoed: isEchoed(message.text, ranges) })
    return { ...message, txId: pointer.ok ? pointer.pointer.id : null, text: pointer.ok ? pointer.text : message.text, echoed: Boolean(pointer.pointer?.echoed) }
  }).filter((message) => message.txId)
  const wanted = messages.filter((message) => includeEcho || !message.echoed)
  let truncated = wanted.length < messages.length
  const capCount = Math.max(0, Math.floor(Number(limit) || 0))
  if (wanted.length > capCount) truncated = true
  const picked = wanted.slice(-capCount)
  let chars = 0
  const output = []
  for (let index = picked.length - 1; index >= 0; index -= 1) {
    const message = picked[index]
    if (chars + message.text.length > Math.max(0, Number(maxChars) || 0)) { truncated = true; break }
    chars += message.text.length
    output.unshift({ txId: message.txId, role: message.role, speaker: message.speaker, at: message.at, text: message.text })
  }
  const cursor = { sessionId: String(sessionId), offset: messages.at(-1)?.offset ?? 0, updatedAt: at ?? new Date().toISOString(), formatVersion: 'session.v4' }
  const audit = { schema: 'whalesong/transcript-audit@1', at: at ?? new Date().toISOString(), actor: clientKind, sessionId: String(sessionId), count: output.length, bytes: chars, includeEcho: includeEcho === true }
  const dir = transcriptsDir(stateDir)
  ensureDir(dir)
  fs.appendFileSync(path.join(dir, 'audit.jsonl'), JSON.stringify(audit) + '\n', 'utf8')
  return { ok: true, messages: output, truncated, reason: truncated ? 'transcript_tail_limited' : null, cursor }
}