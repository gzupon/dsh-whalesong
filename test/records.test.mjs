import test from 'node:test'
import assert from 'node:assert/strict'

import {
  confidenceOf,
  legacyFields,
  makeRecordFields,
  titleOf,
  trustTierOf,
} from '../lib/records.js'

test('titleOf：折叠空白、取第一句、≤40 字', () => {
  assert.equal(titleOf('  主人不吃香菜。后面还有。'), '主人不吃香菜')
  assert.equal(titleOf('一'.repeat(80)).length, 40)
  assert.equal(titleOf(''), '')
})

test('confidenceOf：按证据等级推导，多条独立证据 +0.05，上限 0.95', () => {
  assert.equal(confidenceOf(['user_explicit']), 0.9)
  assert.equal(confidenceOf(['model_inference']), 0.4)
  assert.equal(confidenceOf(['user_explicit', 'user_explicit']), 0.95)
  assert.equal(confidenceOf([]), null)
})

test('trustTierOf：verified / user_asserted / model_generated / external_untrusted', () => {
  assert.equal(trustTierOf('human_curated', ['human_curated']), 'verified')
  assert.equal(trustTierOf('user_event', ['user_explicit']), 'user_asserted')
  assert.equal(trustTierOf('assistant_event', ['model_inference']), 'model_generated')
  assert.equal(trustTierOf('tool_result', ['external_source']), 'external_untrusted')
  assert.equal(trustTierOf('unknown', []), 'unknown')
})

test('makeRecordFields：identity 来自 persona/seed，记忆/事件分别归档', () => {
  const identity = makeRecordFields({ source: 'persona', key: 'anchor-1', at: '2026-12-01T00:00:00Z', text: '21 岁，大学生' })
  assert.equal(identity.kind, 'identity')
  assert.equal(identity.origin.kind, 'human_curated')
  assert.equal(identity.evidence[0].kind, 'human_curated')
  assert.equal(identity.confidence, 0.9)
  assert.equal(identity.trustTier, 'verified')
  assert.equal(identity.scope.sharePolicy, 'owner_private')

  const memory = makeRecordFields({ source: 'people', key: '示例人物', text: '示例人物（第一次见：12 月 1 日）' })
  assert.equal(memory.kind, 'memory')
  assert.equal(memory.origin.kind, 'user_event')
  assert.equal(memory.evidence[0].kind, 'user_implicit')

  const event = makeRecordFields({ source: 'fish', key: 'evt_1', text: '来啦', event: true, type: 'utterance' })
  assert.equal(event.kind, 'event')
  assert.equal(event.origin.kind, 'assistant_event')
  assert.equal(event.evidence[0].kind, 'model_inference')
  assert.equal(event.confidence, 0.4)
  assert.equal(event.trustTier, 'model_generated')
})

test('legacyFields：白名单内来源可推导；枚举外来源进 unknown，不洗成用户事实', () => {
  const known = legacyFields({ id: 'm1', source: 'diary', text: '日记内容', at: '2026-12-01T00:00:00Z' })
  assert.equal(known.kind, 'memory')
  assert.equal(known.origin.kind, 'assistant_event')
  assert.equal(known.evidence.length, 1)

  const unknown = legacyFields({ id: 'm2', source: 'mystery', text: '来路不明' })
  assert.equal(unknown.origin.kind, 'unknown')
  assert.deepEqual(unknown.evidence, [])
  assert.equal(unknown.trustTier, 'unknown')
})
