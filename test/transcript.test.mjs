import test from 'node:test'
import assert from 'node:assert/strict'

import {
  assertTranscriptFormat,
  evidenceVerdict,
  injectedRanges,
  isEchoed,
  tailMessages,
  transcriptCursor,
  transcriptPointer,
  transcriptVisible,
  txId,
} from '../lib/transcript.js'

test('transcript：指针不含正文，id 稳定，role 只收 user/assistant', () => {
  const first = transcriptPointer({ sessionId: 's1', offset: 3, role: 'user', speaker: '主人', text: '路径 C:/Users/alice' })
  const again = transcriptPointer({ sessionId: 's1', offset: 3, role: 'user', speaker: '主人', text: '路径 C:/Users/alice' })
  assert.equal(first.ok, true)
  assert.equal(first.pointer.id, again.pointer.id)
  assert.equal(first.pointer.id, txId('s1', 3))
  assert.equal('text' in first.pointer, false)
  assert.equal(first.pointer.textSha256.startsWith('sha256:'), true)
  assert.equal(transcriptPointer({ sessionId: 's1', offset: 4, role: 'system' }).reason, 'transcript_unsupported')
  assert.equal(assertTranscriptFormat('session.v3').reason, 'transcript_unsupported')
})

test('transcript：timeline 窄者优先，subagent 直接拒', () => {
  const request = { owner: 'main', timeline: null, clientKind: 'local' }
  assert.equal(transcriptVisible({ request, session: { owner: 'main', timelineId: null } }).ok, true)
  assert.equal(transcriptVisible({ request, session: { owner: 'main', timelineId: 't1' } }).reason, 'transcript_scope_mismatch')
  assert.equal(transcriptVisible({ request: { ...request, timeline: 't1' }, session: { owner: 'main', timelineId: 't1' } }).ok, true)
  assert.equal(transcriptVisible({ request: { ...request, owner: 'other' }, session: { owner: 'main', timelineId: null } }).reason, 'transcript_not_owner')
  assert.equal(transcriptVisible({ request: { ...request, clientKind: 'subagent' }, session: { owner: 'main' } }).reason, 'transcript_egress_forbidden')
})

test('transcript：S13 区间命中与双帽截断', () => {
  const ranges = [injectedRanges('主人不吃香菜，这是注入的原文')]
  assert.equal(isEchoed('主人不吃香菜，这是注入的原文', ranges), true)
  assert.equal(isEchoed('今晚吃火锅', ranges), false)
  const messages = [
    { text: '一二三', echoed: false },
    { text: '四五六', echoed: true },
    { text: '七八九', echoed: false },
  ]
  const hidden = tailMessages(messages, { limit: 10, maxChars: 100 })
  assert.equal(hidden.messages.length, 2)
  assert.equal(hidden.truncated, true)
  assert.equal(hidden.reason, 'transcript_tail_limited')
  const shown = tailMessages(messages, { limit: 10, maxChars: 100, includeEcho: true })
  assert.equal(shown.messages.length, 3)
  assert.equal(tailMessages(messages, { limit: 1, maxChars: 2 }).messages.length, 0)
})

test('transcript：assistant 侧永不作证，user 侧需 owner + hash', () => {
  assert.equal(evidenceVerdict({ tx: { role: 'assistant', speakerId: 'main' }, owner: 'main', hashMatch: true }).tier, 'model_generated')
  assert.equal(evidenceVerdict({ tx: { role: 'user', speakerId: 'main' }, owner: 'main', hashMatch: true }).tier, 'user_asserted')
  assert.equal(evidenceVerdict({ tx: { role: 'user', speakerId: 'main' }, owner: 'main', hashMatch: false }).reason, 'evidence_unverified')
  assert.equal(evidenceVerdict({ tx: { role: 'user', speakerId: 'guest' }, owner: 'main', hashMatch: true }).reason, 'evidence_unverified')
  assert.equal(transcriptCursor({ sessionId: 's1', offset: 3 }).formatVersion, 'session.v4')
})
