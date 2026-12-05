import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'

import { ingestTranscripts, readTranscriptTail, transcriptIndexSessions, transcriptStatus } from '../lib/transcript-ingest.js'
import { FishMemory } from '../lib/engine.js'
import { makeSource, removeDir, tempDir } from './helpers.mjs'

const T0 = Date.parse('2026-12-05T00:00:00Z')
const header = { type: 'session', version: 4, id: 's', createdAt: T0 }

function writeSession(root, id, events) {
  const dir = path.join(root, 'slug', id)
  fs.mkdirSync(dir, { recursive: true })
  const frames = events.map((event) => zlib.zstdCompressSync(Buffer.from(JSON.stringify(event) + '\n', 'utf8')))
  fs.writeFileSync(path.join(dir, 'session.v4.jsonl.zstd'), Buffer.concat(frames))
}

function user(seq, text, offset = 0) {
  return { type: 'user/message', seq, time: T0 + offset, data: { content: [{ type: 'text', text }] } }
}

function assistant(seq, text, offset = 0) {
  return { type: 'assistant/message', seq, time: T0 + offset, data: { content: [{ type: 'text', text }], source: { provider: 'p', model: 'm' } } }
}

test('transcript：timeline 显式绑定后按 timeline 聚合两个会话', () => {
  const root = tempDir('sessions-')
  const state = tempDir('state-')
  const fishRoot = makeSource()
  try {
    writeSession(root, 's1', [header, user(1, '第一条', 1000)])
    writeSession(root, 's2', [header, user(1, '第二条', 2000), assistant(2, '应答', 3000)])
    const ingest = ingestTranscripts({ sessionsRoot: root, stateDir: state, timelineId: 't1', now: '2026-12-05T00:00:00Z' })
    assert.equal(ingest.ok, true)
    assert.equal(ingest.pointers, 3)
    assert.deepEqual(transcriptIndexSessions(state, 't1').sort(), ['s1', 's2'])
    assert.deepEqual(transcriptIndexSessions(state, 't2'), [])

    const engine = new FishMemory({
      stateDir: state,
      config: {
        fishDir: fishRoot,
        principalTimelines: { main: 't1' },
        transcript: { enabled: true, sessionsRoot: root },
      },
      now: () => T0,
    })
    const tail = engine.tailTranscript({})
    assert.equal(tail.ok, true)
    assert.equal(tail.sessions, 2)
    assert.equal(tail.messages.length, 3)
    assert.deepEqual(tail.messages.map((row) => row.text), ['第一条', '第二条', '应答'])
    assert.equal(engine.status().transcripts.sessions, 2)
    assert.equal(engine.status().transcripts.timelines, 1)
  } finally {
    removeDir(root)
    removeDir(state)
    removeDir(fishRoot)
  }
})

test('transcript：since/until 与 includeAssistant 过滤；双帽仍生效', () => {
  const root = tempDir('sessions-')
  const state = tempDir('state-')
  try {
    writeSession(root, 's1', [header, user(1, '早先', 1000), user(2, '中间', 5000), assistant(3, '后来', 9000)])
    ingestTranscripts({ sessionsRoot: root, stateDir: state, now: '2026-12-05T00:00:00Z' })
    const window = readTranscriptTail({
      sessionsRoot: root,
      stateDir: state,
      sessionIds: ['s1'],
      since: new Date(T0 + 2000).toISOString(),
      until: new Date(T0 + 8000).toISOString(),
    })
    assert.deepEqual(window.messages.map((row) => row.text), ['中间'])
    const userOnly = readTranscriptTail({ sessionsRoot: root, stateDir: state, sessionIds: ['s1'], includeAssistant: false })
    assert.deepEqual(userOnly.messages.map((row) => row.text), ['早先', '中间'])
    const capped = readTranscriptTail({ sessionsRoot: root, stateDir: state, sessionIds: ['s1'], limit: 1 })
    assert.equal(capped.messages.length, 1)
    assert.equal(capped.truncated, true)
    assert.equal(capped.reason, 'transcript_tail_limited')
  } finally {
    removeDir(root)
    removeDir(state)
  }
})

test('transcript：cacheText 落正文副本；源文件没了可退回副本', () => {
  const root = tempDir('sessions-')
  const state = tempDir('state-')
  try {
    writeSession(root, 's1', [header, user(1, '原文还在吗', 1000)])
    const ingest = ingestTranscripts({ sessionsRoot: root, stateDir: state, cacheText: true, now: '2026-12-05T00:00:00Z' })
    assert.equal(ingest.cached, 1)
    assert.equal(fs.existsSync(path.join(state, 'transcripts', 's1.body.jsonl')), true)
    removeDir(path.join(root, 'slug', 's1'))
    const tail = readTranscriptTail({ sessionsRoot: root, stateDir: state, sessionIds: ['s1'] })
    assert.equal(tail.ok, true)
    assert.deepEqual(tail.messages.map((row) => row.text), ['原文还在吗'])
  } finally {
    removeDir(root)
    removeDir(state)
  }
})

test('transcript：keepDays 只清指针索引，status 计数跟着变', () => {
  const root = tempDir('sessions-')
  const state = tempDir('state-')
  try {
    writeSession(root, 's1', [header, user(1, '会过期的指针', 1000)])
    const first = ingestTranscripts({ sessionsRoot: root, stateDir: state, keepDays: 30, now: '2026-12-05T00:00:00Z' })
    assert.equal(first.pruned, 0)
    assert.equal(transcriptStatus(state).pointers, 1)
    const second = ingestTranscripts({ sessionsRoot: root, stateDir: state, keepDays: 30, now: '2027-03-01T00:00:00Z' })
    assert.equal(second.pruned, 1)
    assert.equal(transcriptStatus(state).pointers, 0)
  } finally {
    removeDir(root)
    removeDir(state)
  }
})
