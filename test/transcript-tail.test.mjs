import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'

import { ingestTranscripts, readTranscriptTail, transcriptSessions } from '../lib/transcript-ingest.js'
import { FishMemory } from '../lib/engine.js'
import { recordServedPlan } from '../lib/served-plan.js'
import { tempDir, removeDir } from './helpers.mjs'

function writeSession(root, id, texts) {
  const dir = path.join(root, 'slug', id)
  fs.mkdirSync(dir, { recursive: true })
  const events = [
    { type: 'session', version: 4, id },
    ...texts.map((text, index) => ({ type: index % 2 === 0 ? 'user/message' : 'assistant/message', seq: index + 1, time: 1000 + index, data: { content: [{ type: 'text', text }] } })),
  ]
  fs.writeFileSync(path.join(dir, 'session.v4.jsonl.zstd'), Buffer.concat(events.map((event) => zlib.zstdCompressSync(Buffer.from(JSON.stringify(event) + '\n')))))
}

test('transcript tail：默认过滤 echoed，双帽截断有标记', () => {
  const root = tempDir('sessions-'); const state = tempDir('state-')
  try {
    writeSession(root, 's1', ['主人不吃香菜', '好'])
    recordServedPlan({ stateDir: state, plan: { planId: 'sha256:p', layers: [{ id: 'identity', text: '主人不吃香菜' }] } })
    const hidden = readTranscriptTail({ sessionsRoot: root, stateDir: state, sessionId: 's1', limit: 10, maxChars: 1000 })
    assert.equal(hidden.ok, true)
    assert.equal(hidden.messages.length, 1)
    assert.equal(hidden.truncated, true)
    assert.equal(hidden.reason, 'transcript_tail_limited')
    const shown = readTranscriptTail({ sessionsRoot: root, stateDir: state, sessionId: 's1', includeEcho: true })
    assert.equal(shown.messages.length, 2)
    const limited = readTranscriptTail({ sessionsRoot: root, stateDir: state, sessionId: 's1', includeEcho: true, limit: 1 })
    assert.equal(limited.messages.length, 1)
    assert.equal(limited.truncated, true)
    const ownerOnly = readTranscriptTail({ sessionsRoot: root, stateDir: state, sessionId: 's1', includeEcho: true, speaker: 'owner' })
    assert.equal(ownerOnly.messages.length, 1)
    assert.equal(ownerOnly.messages[0].speaker, 'owner')
    assert.equal(readTranscriptTail({ sessionsRoot: root, stateDir: state, sessionId: 's1', clientKind: 'subagent' }).reason, 'transcript_egress_forbidden')
  } finally { removeDir(root); removeDir(state) }
})

test('v4.5 S19：会话发现只列当前 timeline，timeline=null 只列当前会话', () => {
  const root = tempDir('sessions-'); const state = tempDir('state-')
  try {
    writeSession(root, 's1', ['会话一'])
    writeSession(root, 's2', ['会话二'])
    ingestTranscripts({ sessionsRoot: root, stateDir: state, timelineId: 't1', sessionTimelines: { s1: 't1', s2: 't1' } })
    const listed = transcriptSessions({ stateDir: state, timeline: 't1', limit: 10 })
    assert.equal(listed.ok, true)
    assert.equal(listed.sessions.length, 2)
    assert.equal(listed.sessions.every((row) => row.title === null), true)
    const onlyCurrent = transcriptSessions({ stateDir: state, timeline: null, currentSessionId: 's2' })
    assert.equal(onlyCurrent.sessions.length, 1)
    assert.equal(onlyCurrent.sessions[0].sessionId, 's2')
  } finally { removeDir(root); removeDir(state) }
})

test('v4.5 S19：会话标题从 DSH overview / projcache 补上', () => {
  const home = tempDir('dsh-home-'); const state = tempDir('state-')
  try {
    const root = path.join(home, 'sessions')
    writeSession(root, 's1', ['会话一'])
    writeSession(root, 's2', ['会话二'])
    const cacheDir = path.join(home, 'storages', 'dsh-context', 'overview-cache.v3')
    fs.mkdirSync(cacheDir, { recursive: true })
    fs.writeFileSync(path.join(cacheDir, 'shard-00.json'), JSON.stringify({
      format: 3,
      sessions: [
        { materialization: { facts: { id: 's1' } }, values: { title: '  会话一的标题  ' } },
      ],
    }))
    const projDir = path.join(home, 'storages', 'session_projcache', 'sessions')
    fs.mkdirSync(projDir, { recursive: true })
    fs.writeFileSync(path.join(projDir, 's2.json'), JSON.stringify({
      record: { rows: { title: { ver: 1, seq: 3, val: '项目缓存标题' } } },
    }))
    ingestTranscripts({ sessionsRoot: root, stateDir: state, timelineId: 't1', sessionTimelines: { s1: 't1', s2: 't1' } })
    const listed = transcriptSessions({ stateDir: state, sessionsRoot: root, timeline: 't1', limit: 10 })
    assert.equal(listed.sessions.length, 2)
    const byId = Object.fromEntries(listed.sessions.map((row) => [row.sessionId, row.title]))
    assert.equal(byId.s1, '会话一的标题')
    assert.equal(byId.s2, '项目缓存标题')
  } finally { removeDir(home); removeDir(state) }
})

test('v4.5 S19：tail 默认排除当前会话；timeline 缺失报 timeline_unset', () => {
  const root = tempDir('sessions-'); const state = tempDir('state-')
  try {
    writeSession(root, 's1', ['别处原话'])
    writeSession(root, 's2', ['当前会话'])
    ingestTranscripts({ sessionsRoot: root, stateDir: state, timelineId: 't1', sessionTimelines: { s1: 't1', s2: 't1' } })
    const engine = new FishMemory({ stateDir: state, config: { principalTimelines: { main: 't1' }, transcript: { enabled: true, sessionsRoot: root } } })
    const tailed = engine.tailTranscript({ request: { clientKind: 'local', conversation: 's2', timeline: 't1' }, limit: 10, maxChars: 1000 })
    assert.equal(tailed.ok, true, JSON.stringify(tailed))
    assert.equal(tailed.messages.some((row) => row.text === '当前会话'), false)
    assert.equal(tailed.messages.some((row) => row.text === '别处原话'), true)
    const missingEngine = new FishMemory({ stateDir: state, config: { transcript: { enabled: true, sessionsRoot: root } } })
    const missing = missingEngine.tailTranscript({ request: { clientKind: 'local', conversation: 's2' } })
    assert.equal(missing.reason, 'transcript_scope_mismatch')
    assert.equal(missing.detail, 'timeline_unset')
  } finally { removeDir(root); removeDir(state) }
})

test('v4.5 S14：agent_composed 任务复述 tail 原文被拒', () => {
  const root = tempDir('sessions-'); const state = tempDir('state-')
  try {
    writeSession(root, 's1', ['需要防回流的原文片段'])
    writeSession(root, 's2', ['当前会话'])
    ingestTranscripts({ sessionsRoot: root, stateDir: state, timelineId: 't1', sessionTimelines: { s1: 't1', s2: 't1' } })
    const engine = new FishMemory({ stateDir: state, config: { principalTimelines: { main: 't1' }, transcript: { enabled: true, sessionsRoot: root } } })
    const request = { clientKind: 'local', conversation: 's2', timeline: 't1' }
    const tailed = engine.tailTranscript({ request, limit: 10, maxChars: 1000 })
    const excerpt = tailed.messages.find((row) => row.text.includes('需要防回流'))?.text
    assert.ok(excerpt)
    const hit = engine.checkTaskAgainstTailRing({ task: '请参考：' + excerpt, request })
    assert.equal(hit.ok, false)
    assert.equal(hit.detail, 'task_contains_transcript_excerpt')
    assert.equal(engine.checkTaskAgainstTailRing({ task: '完全无关的问题', request }).ok, true)
    assert.equal(engine.assertConsultTask({ task: '请参考：' + excerpt, taskOrigin: 'user_turn', request }).ok, true)
    assert.equal(engine.assertConsultTask({
      task: '请参考：' + excerpt,
      taskOrigin: 'agent_composed',
      request: { clientKind: 'local', conversation: 's3', timeline: 't1' },
    }).ok, true)
    const restarted = new FishMemory({ stateDir: state, config: { principalTimelines: { main: 't1' }, transcript: { enabled: true, sessionsRoot: root } } })
    assert.equal(restarted.checkTaskAgainstTailRing({ task: '请参考：' + excerpt, request }).ok, false)
  } finally { removeDir(root); removeDir(state) }
})
