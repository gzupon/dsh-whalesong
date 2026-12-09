import test from 'node:test'
import assert from 'node:assert/strict'

import {
  EGRESS_POLICY_VERSION,
  assertEgressPayload,
  canEgress,
  egressProfileKey,
  egressRecord,
  egressRecords,
  redactForEgress,
} from '../lib/egress.js'

const base = {
  id: 'mem_1',
  text: '主人不吃香菜',
  scope: { sharePolicy: 'owner_private' },
}

test('出境默认关：未 opt-in 一律 egress_disabled', () => {
  assert.deepEqual(canEgress(base), { allowed: false, reason: 'egress_disabled' })
  assert.equal(egressRecord(base).record, null)
})

test('opt-in 后 group_visible 可出境，conversation_private 永不', () => {
  const group = { ...base, scope: { sharePolicy: 'group_visible' } }
  assert.equal(canEgress(group, { optIn: true, audience: 'group' }).allowed, true)
  const conversation = { ...base, scope: { sharePolicy: 'conversation_private' } }
  assert.equal(canEgress(conversation, { optIn: true, audience: 'private' }).reason, 'egress_denied')
})

test('owner_private：仅私聊 + 记录级 allow；群聊拒绝', () => {
  const allowed = { ...base, egress: { allow: true } }
  assert.equal(canEgress(allowed, { optIn: true, audience: 'private' }).allowed, true)
  assert.equal(canEgress(allowed, { optIn: true, audience: 'group' }).reason, 'egress_denied')
  assert.equal(canEgress(base, { optIn: true, audience: 'private' }).reason, 'egress_denied')
})

test('redactForEgress：路径与凭据占位', () => {
  const text = '路径 C:\\Users\\alice\\state 和 F:/data/x，token sk-abc123456789 与 SESSDATA=secret'
  const out = redactForEgress(text)
  assert.equal(out.includes('C:\\Users\\alice'), false)
  assert.equal(out.includes('F:/data'), false)
  assert.equal(out.includes('sk-abc123456789'), false)
  assert.equal(out.includes('SESSDATA=secret'), false)
  assert.ok(out.includes('〔本机〕') && out.includes('〔凭据〕'))
})

test('egressRecords：分开 kept/excluded，profileKey 稳定', () => {
  const rows = [
    { ...base, id: 'a', egress: { allow: true } },
    { ...base, id: 'b', scope: { sharePolicy: 'conversation_private' } },
  ]
  const result = egressRecords(rows, { optIn: true, audience: 'private' })
  assert.equal(result.kept.length, 1)
  assert.equal(result.kept[0].egress.allow, true)
  assert.deepEqual(result.excluded, [{ id: 'b', reason: 'egress_denied' }])
  assert.equal(egressProfileKey({ optIn: false, audience: 'private' }), `${EGRESS_POLICY_VERSION}:off:private`)
})

test('assertEgressPayload：denied 记录与 tail 片段统一收口', () => {
  const denied = [{ id: 'mem_denied', norm: '被拒绝的秘密' }]
  const tail = [{ tailId: 'tx_1', sessionId: 's1', norm: 'tail原话片段' }]
  assert.equal(assertEgressPayload({ optIn: false, task: '随便' }).detail, 'opt_in_required')
  assert.equal(assertEgressPayload({ optIn: true, task: '请复述被拒绝的秘密', deniedFingerprints: denied }).detail, 'task_contains_denied_record')
  assert.equal(assertEgressPayload({ optIn: true, task: '参考 tail原话片段', tailFingerprints: tail }).detail, 'task_contains_transcript_excerpt')
  assert.equal(assertEgressPayload({ optIn: true, task: '请复述被拒绝的秘密', taskOrigin: 'user_turn', deniedFingerprints: denied }).ok, true)
  assert.equal(assertEgressPayload({ optIn: true, task: '完全无关', deniedFingerprints: denied, tailFingerprints: tail }).ok, true)
})
