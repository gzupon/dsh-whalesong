import test from 'node:test'
import assert from 'node:assert/strict'

import { RELEVANCE_THRESHOLD, relevanceScore, tokenizeTask } from '../lib/relevance.js'

test('tokenizeTask：中文 bigram + ASCII 词', () => {
  const tokens = tokenizeTask('岚岚 fish 记忆')
  assert.ok(tokens.has('岚岚'))
  assert.ok(tokens.has('岚记'))
  assert.ok(tokens.has('记忆'))
  assert.ok(tokens.has('fish'))
})

test('relevanceScore：命中/查询词数，低于 θ 不进 relevant', () => {
  assert.equal(relevanceScore('林间（第一次见：12 月 1 日）', '林间'), 1)
  assert.equal(relevanceScore('今天天气不错', '林间'), 0)
  assert.ok(relevanceScore('主人让我刷B站评论区', 'B站评论区') >= RELEVANCE_THRESHOLD)
  assert.equal(relevanceScore('任意内容', ''), 0)
})
