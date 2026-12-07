import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'

import { ingestTranscripts, readSessionEvents } from '../lib/transcript-ingest.js'
import { injectedRanges } from '../lib/transcript.js'
import { tempDir, removeDir } from './helpers.mjs'

function writeSession(root, id, events) {
  const dir = path.join(root, 'slug', id)
  fs.mkdirSync(dir, { recursive: true })
  const frames = events.map((event) => zlib.zstdCompressSync(Buffer.from(JSON.stringify(event) + '\n', 'utf8')))
  fs.writeFileSync(path.join(dir, 'session.v4.jsonl.zstd'), Buffer.concat(frames))
}

const header = { type: 'session', version: 4, id: 's1', createdAt: Date.parse('2026-12-05T00:00:00Z') }
const T0 = Date.parse('2026-12-05T00:00:00Z')

test('transcript-ingest：只抽 user/assistant 文本，跳过 system-reminder', () => {
  const root = tempDir('sessions-'); const state = tempDir('state-')
  try {
    writeSession(root, 's1', [
      header,
      { type: 'user/message', seq: 1, time: T0 + 1000, data: { content: [{ type: 'text', text: '晚饭吃香菜吗' }] } },
      { type: 'user/message', seq: 2, time: T0 + 1001, data: { content: [{ type: 'text', text: '<system-reminder>x</system-reminder>' }] } },
      { type: 'assistant/message', seq: 3, time: T0 + 1002, data: { content: [{ type: 'text', text: '不吃' }], source: { provider: 'p', model: 'm' } } },
      { type: 'tool/result', seq: 4, time: T0 + 1003, data: { content: [{ type: 'text', text: 'tool' }] } },
    ])
    const result = ingestTranscripts({ sessionsRoot: root, stateDir: state, now: '2026-12-05T00:00:00Z' })
    assert.equal(result.ok, true)
    assert.equal(result.sessions, 1)
    assert.equal(result.pointers, 2)
    const index = fs.readFileSync(path.join(state, 'transcripts', 'index.jsonl'), 'utf8').trim().split('\n').map(JSON.parse)
    assert.equal(index.length, 2)
    assert.equal(index.some((row) => 'text' in row), false)
    assert.equal(index.some((row) => row.role === 'assistant'), true)
    assert.equal(fs.existsSync(path.join(state, 'transcripts', 's1.cursor.json')), true)
    const second = ingestTranscripts({ sessionsRoot: root, stateDir: state, now: '2026-12-05T00:01:00Z' })
    assert.equal(second.pointers, 0)
    assert.equal(second.added, 0)
    assert.equal(second.skipped, 2)
    assert.equal(fs.existsSync(path.join(state, 'transcripts', 'ingest-cursor.json')), true)
  } finally { removeDir(root); removeDir(state) }
})

test('transcript-ingest：S13 命中标 echoed；不认识的版本整体拒读', () => {
  const root = tempDir('sessions-'); const state = tempDir('state-')
  try {
    const text = '主人不吃香菜，这是注入的原文'
    writeSession(root, 's2', [header, { type: 'user/message', seq: 1, time: T0 + 1000, data: { content: [{ type: 'text', text }] } }])
    const result = ingestTranscripts({ sessionsRoot: root, stateDir: state, echoRanges: [injectedRanges(text)], now: '2026-12-05T00:00:00Z' })
    const index = fs.readFileSync(path.join(state, 'transcripts', 'index.jsonl'), 'utf8').trim().split('\n').map(JSON.parse)
    assert.equal(index[0].echoed, true)
    assert.equal(result.pointers, 1)

    writeSession(root, 's3', [{ ...header, version: 3 }, { type: 'user/message', seq: 1, data: { content: [{ type: 'text', text: '旧格式' }] } }])
    const unsupported = readSessionEvents(path.join(root, 'slug', 's3', 'session.v4.jsonl.zstd'))
    assert.equal(unsupported.ok, false)
    assert.equal(unsupported.reason, 'transcript_unsupported')
  } finally { removeDir(root); removeDir(state) }
})

test('transcript-ingest：客户端 cursor 只能向前，不能回退覆盖服务端游标', () => {
  const root = tempDir('sessions-'); const state = tempDir('state-')
  try {
    writeSession(root, 's1', [
      header,
      { type: 'user/message', seq: 1, time: T0 + 1000, data: { content: [{ type: 'text', text: '第一句' }] } },
      { type: 'user/message', seq: 2, time: T0 + 1001, data: { content: [{ type: 'text', text: '第二句' }] } },
    ])
    const first = ingestTranscripts({
      sessionsRoot: root,
      stateDir: state,
      cursor: { sessions: { s1: 1 } },
      now: '2026-12-05T00:00:00Z',
    })
    assert.equal(first.ok, true)
    assert.equal(first.pointers, 1)
    assert.equal(first.skipped, 1)
    assert.equal(first.cursor.sessions.s1, 2)

    const second = ingestTranscripts({
      sessionsRoot: root,
      stateDir: state,
      cursor: { sessions: { s1: 0 } },
      now: '2026-12-05T00:01:00Z',
    })
    assert.equal(second.pointers, 0)
    assert.equal(second.skipped, 2)
    assert.equal(second.cursor.sessions.s1, 2)
  } finally { removeDir(root); removeDir(state) }
})
