import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'

import { ingestTranscripts, readSessionEvents } from '../lib/transcript-ingest.js'
import { appendConsultRecord } from '../lib/consult-registry.js'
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

test('transcript-ingest：按 source.kind 过滤宿主注入，微信消息记 guest', () => {
  const root = tempDir('sessions-'); const state = tempDir('state-')
  try {
    writeSession(root, 's4', [
      header,
      {
        type: 'user/message', seq: 1, time: T0 + 1000,
        data: { content: [{ type: 'text', text: 'Time sampled while preparing turn 1, step 1: ...' }], source: { kind: 'time-context', form: 'snapshot' } },
      },
      {
        type: 'user/message', seq: 2, time: T0 + 1001,
        data: { content: [{ type: 'text', text: 'Current DSH file policy: danger-full-access' }], source: { kind: 'runtime-context', form: 'snapshot' } },
      },
      {
        type: 'user/message', seq: 3, time: T0 + 1002,
        data: { content: [{ type: 'text', text: '晚饭吃香菜吗' }], source: { kind: 'user', rpcId: 'x' } },
      },
      {
        type: 'user/message', seq: 4, time: T0 + 1003,
        data: { content: [{ type: 'text', text: '暮春初十：在群里说了句话' }], source: { kind: 'wechat', sender: 'wxid_1' } },
      },
      {
        type: 'user/message', seq: 5, time: T0 + 1004,
        data: { content: [{ type: 'text', text: '<goal_round>Objective: x</goal_round>' }], source: { kind: 'goal', goalId: 'g1' } },
      },
    ])
    const result = ingestTranscripts({ sessionsRoot: root, stateDir: state, now: '2026-12-05T00:00:00Z' })
    assert.equal(result.ok, true)
    assert.equal(result.pointers, 2)
    const rows = fs.readFileSync(path.join(state, 'transcripts', 'index.jsonl'), 'utf8').trim().split('\n').map(JSON.parse)
    assert.deepEqual(rows.map((row) => row.speaker), ['owner', 'guest'])
    assert.deepEqual(rows.map((row) => row.speakerId), ['owner', 'wxid_1'])
  } finally { removeDir(root); removeDir(state) }
})

test('transcript-ingest：consult child 与 excludeSessions 都不进共享索引', () => {
  const root = tempDir('sessions-'); const state = tempDir('state-')
  try {
    writeSession(root, 's1', [header, { type: 'user/message', seq: 1, time: T0 + 1000, data: { content: [{ type: 'text', text: '主会话' }], source: { kind: 'user' } } }])
    writeSession(root, 'child-1', [header, { type: 'user/message', seq: 1, time: T0 + 1001, data: { content: [{ type: 'text', text: '子代理任务' }], source: { kind: 'user' } } }])
    writeSession(root, 'other', [header, { type: 'user/message', seq: 1, time: T0 + 1002, data: { content: [{ type: 'text', text: '另一个会话' }], source: { kind: 'user' } } }])
    const first = ingestTranscripts({ sessionsRoot: root, stateDir: state, now: '2026-12-05T00:00:00Z' })
    assert.equal(first.sessions, 3)
    appendConsultRecord(state, { consultId: 'c1', sessionId: 'child-1', planId: 'p1', model: 'qwen', driver: 'agent-loop', at: '2026-12-05T00:00:00Z', status: 'ok' })
    const result = ingestTranscripts({ sessionsRoot: root, stateDir: state, excludeSessions: ['other'], now: '2026-12-05T00:00:00Z' })
    assert.equal(result.ok, true)
    assert.equal(result.sessions, 1)
    assert.equal(result.excludedSessions, 2)
    assert.equal(result.excludedPointers, 2)
    const rows = fs.readFileSync(path.join(state, 'transcripts', 'index.jsonl'), 'utf8').trim().split('\n').map(JSON.parse)
    assert.deepEqual(rows.map((row) => row.sessionId), ['s1'])
  } finally { removeDir(root); removeDir(state) }
})

test('transcript-ingest：旧 agent transcript 文件名也能识别 consult child', () => {
  const root = tempDir('sessions-'); const state = tempDir('state-')
  try {
    writeSession(root, 's1', [header, { type: 'user/message', seq: 1, time: T0 + 1000, data: { content: [{ type: 'text', text: '主会话' }], source: { kind: 'user' } } }])
    writeSession(root, 'child-1', [header, { type: 'user/message', seq: 1, time: T0 + 1001, data: { content: [{ type: 'text', text: '旧子代理' }], source: { kind: 'user' } } }])
    fs.mkdirSync(path.join(state, 'agent'), { recursive: true })
    fs.writeFileSync(path.join(state, 'agent', 'transcript-child-1.jsonl'), '{}\n', 'utf8')
    const result = ingestTranscripts({ sessionsRoot: root, stateDir: state, now: '2026-12-05T00:00:00Z' })
    assert.equal(result.ok, true)
    assert.equal(result.excludedSessions, 1)
    const rows = fs.readFileSync(path.join(state, 'transcripts', 'index.jsonl'), 'utf8').trim().split('\n').map(JSON.parse)
    assert.deepEqual(rows.map((row) => row.sessionId), ['s1'])
  } finally { removeDir(root); removeDir(state) }
})

test('transcript-ingest：assistant/message 的 data.message.content 也能抽出来', () => {
  const root = tempDir('sessions-'); const state = tempDir('state-')
  try {
    writeSession(root, 's5', [
      header,
      { type: 'user/message', seq: 1, time: T0 + 1000, data: { content: [{ type: 'text', text: '你说呢' }], source: { kind: 'user' } } },
      {
        type: 'assistant/message', seq: 2, time: T0 + 1001,
        data: {
          turn: 1,
          step: 1,
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: '我觉得行' }, { type: 'tool-call', id: 'c1', name: 'x' }],
            source: { kind: 'model', provider: 'deepseek-account', model: 'deepseek-flash' },
          },
        },
      },
    ])
    const result = ingestTranscripts({ sessionsRoot: root, stateDir: state, now: '2026-12-05T00:00:00Z' })
    assert.equal(result.pointers, 2)
    const rows = fs.readFileSync(path.join(state, 'transcripts', 'index.jsonl'), 'utf8').trim().split('\n').map(JSON.parse)
    const asst = rows.find((row) => row.role === 'assistant')
    assert.equal(asst.speaker, 'model')
    assert.equal(asst.speakerId, 'deepseek-account/deepseek-flash')
  } finally { removeDir(root); removeDir(state) }
})
