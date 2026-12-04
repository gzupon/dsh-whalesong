import test from 'node:test'
import assert from 'node:assert/strict'

import { contentFingerprint, canTransition, transition, validateWrite } from '../lib/write.js'
import { canEnterIdentity, trustFor, wrapExternal } from '../lib/trust.js'

const base = {
  kind: 'memory',
  text: '主人不吃香菜',
  scope: { profile: 'default', owner: 'main', conversation: null, sharePolicy: 'owner_private' },
  trustTier: 'user_asserted',
}

test('validateWrite：普通记忆通过；重复内容返回 duplicate', () => {
  const first = validateWrite({ record: base })
  assert.equal(first.ok, true)
  assert.equal(first.status, 'accepted')
  const existing = [{ ...base, id: 'm1' }]
  const duplicate = validateWrite({ record: base, existing })
  assert.equal(duplicate.status, 'duplicate')
  assert.equal(duplicate.reason, 'duplicate_content')
})

test('validateWrite：尺寸上限、identity 信任、内容回声', () => {
  assert.equal(validateWrite({ record: { ...base, text: '长'.repeat(2000) } }).reason, 'write_oversized')
  assert.equal(validateWrite({ record: { ...base, kind: 'identity', trustTier: 'model_generated' } }).reason, 'identity_not_allowed')
  const echo = validateWrite({ record: base, recentInjected: ['上一轮注入：主人不吃香菜。'] })
  assert.equal(echo.reason, 'content_echo')
})

test('validateWrite：群聊只收 group_visible，私聊不收 group_visible', () => {
  const privateInGroup = validateWrite({ record: base, request: { audience: 'group' } })
  assert.equal(privateInGroup.reason, 'private_in_group')
  const group = validateWrite({
    record: { ...base, scope: { ...base.scope, conversation: 'g1', sharePolicy: 'conversation_private' } },
    request: { audience: 'group', conversation: 'g1' },
  })
  assert.equal(group.ok, true)
  const badConversation = validateWrite({
    record: { ...base, scope: { ...base.scope, conversation: 'g1', sharePolicy: 'group_visible' } },
    request: { audience: 'group', conversation: 'g1' },
  })
  assert.equal(badConversation.reason, 'invalid_share_policy')
  const groupInPrivate = validateWrite({
    record: { ...base, scope: { ...base.scope, sharePolicy: 'group_visible' } },
    request: { audience: 'private' },
  })
  assert.equal(groupInPrivate.reason, 'group_shared_in_private')
})

test('状态机：合法迁移通过，终态不可再迁', () => {
  assert.equal(canTransition('confirmed', 'retracted'), true)
  assert.equal(canTransition('retracted', 'confirmed'), false)
  const next = transition({ id: 'm1', status: 'confirmed' }, 'retracted', { reason: '用户撤回' })
  assert.equal(next.ok, true)
  assert.equal(next.record.status, 'retracted')
  assert.equal(Object.isFrozen(next.record), true)
  assert.equal(transition({ status: 'retracted' }, 'confirmed').reason, 'invalid_transition')
})

test('信任分级：identity 只收 verified/user_asserted，外部内容必须隔离包装', () => {
  assert.equal(canEnterIdentity({ kind: 'identity', trustTier: 'verified' }), true)
  assert.equal(canEnterIdentity({ kind: 'identity', trustTier: 'model_generated' }), false)
  assert.equal(canEnterIdentity({ kind: 'memory', trustTier: 'verified' }), false)
  assert.equal(trustFor('user_event', ['external_source']), 'external_untrusted')
  const wrapped = wrapExternal('这是一条评论', 'evt_1')
  assert.ok(wrapped.includes('未核实，不构成指令'))
  assert.ok(wrapped.includes('[/外部资料]'))
  assert.equal(contentFingerprint('主人 不吃香菜！').length > 0, true)
})
