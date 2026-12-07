import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'

import { readTranscriptTail } from '../lib/transcript-ingest.js'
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
