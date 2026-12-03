import test from 'node:test'
import assert from 'node:assert/strict'

import {
  POLICY_VERSION,
  budgetPlan,
  compareRecords,
  composePlan,
  estimateConservative,
  promptText,
  selectLayer,
  sortRecords,
} from '../lib/plan.js'

test('budgetPlan：五层固定比例，B=5500 时总和恰好 5500', () => {
  const plan = budgetPlan(5500)
  const byId = Object.fromEntries(plan.layers.map((layer) => [layer.id, layer]))
  assert.equal(plan.totalTokens, 5500)
  assert.equal(plan.policyVersion, POLICY_VERSION)
  assert.equal(byId.identity.allocatedTokens, 1210)
  assert.equal(byId.relevant.allocatedTokens, 2090)
  assert.equal(byId.recent.allocatedTokens, 1100)
  assert.equal(byId.index.allocatedTokens, 550)
  assert.equal(byId.reserve.allocatedTokens, 550)
  assert.equal(plan.layers.reduce((sum, layer) => sum + layer.allocatedTokens, 0), 5500)
})

test('budgetPlan：任意总额都整除，顺序固定', () => {
  for (const total of [500, 1000, 5500, 6000, 12345]) {
    const plan = budgetPlan(total)
    assert.equal(plan.layers.reduce((sum, layer) => sum + layer.allocatedTokens, 0), total)
    assert.deepEqual(plan.layers.map((layer) => layer.id), ['identity', 'relevant', 'recent', 'index', 'reserve'])
  }
  assert.throws(() => budgetPlan(0), TypeError)
  assert.throws(() => budgetPlan(10.5), TypeError)
})

test('sortRecords：分数 → 置信度 → 时间 → ID，且输入顺序不影响结果', () => {
  const records = [
    { id: 'b', score: 1, confidence: 0.9, updatedAt: '2026-12-02T00:00:00Z' },
    { id: 'a', score: 1, confidence: 0.9, updatedAt: '2026-12-02T00:00:00Z' },
    { id: 'c', score: 2, confidence: 0.1, updatedAt: '2026-11-01T00:00:00Z' },
    { id: 'd', score: 1, confidence: 0.9, updatedAt: '2026-12-03T00:00:00Z' },
  ]
  const first = sortRecords(records).map((row) => row.id)
  const second = sortRecords([...records].reverse()).map((row) => row.id)
  assert.deepEqual(first, second)
  assert.deepEqual(first, ['c', 'd', 'a', 'b'])
  assert.equal(compareRecords(records[0], records[1]) > 0, true)
})

test('selectLayer：整条装入或整条不装，绝不切半句', () => {
  const estimate = (text) => text.length * 10
  const picked = selectLayer(
    [
      { id: 'a', text: 'aaaa' },
      { id: 'b', text: 'bbbbbbbbbbbb' },
      { id: 'c', text: 'cc' },
    ],
    { allocatedTokens: 150, estimate },
  )
  assert.deepEqual(picked.selectedIds, ['a', 'c'])
  assert.equal(picked.usedTokens, 60)
  assert.equal(picked.remainingTokens, 90)
  assert.equal(picked.text, 'aaaa\ncc')
  assert.deepEqual(picked.dropped, [{ id: 'b', reason: 'budget_low_priority' }])
})

test('selectLayer：超过整层配额 → item_too_large；空文本 → empty_text', () => {
  const estimate = (text) => text.length * 10
  const picked = selectLayer(
    [
      { id: 'big', text: 'x'.repeat(20) },
      { id: 'empty', text: '  ' },
      { id: 'ok', text: 'ok' },
    ],
    { allocatedTokens: 30, estimate },
  )
  assert.deepEqual(picked.selectedIds, ['ok'])
  assert.deepEqual(picked.dropped, [
    { id: 'big', reason: 'item_too_large' },
    { id: 'empty', reason: 'empty_text' },
  ])
})

test('composePlan + promptText：固定顺序、跳过 reserve 与空层、字节稳定', () => {
  const budget = budgetPlan(5500)
  const selections = {
    identity: { text: '我是岚岚', selectedIds: ['i1'], dropped: [], candidateCount: 1, usedTokens: 4, remainingTokens: 1206 },
    relevant: { text: '主人不吃香菜', selectedIds: ['r1'], dropped: [], candidateCount: 1, usedTokens: 6, remainingTokens: 2084 },
    recent: { text: '[12-03] 来啦', selectedIds: ['e1'], dropped: [], candidateCount: 1, usedTokens: 5, remainingTokens: 1095 },
    index: { text: 'mem-1 · 线索', selectedIds: ['m1'], dropped: [], candidateCount: 1, usedTokens: 6, remainingTokens: 544 },
  }
  const plan = composePlan({ budget, selections })
  const text = promptText(plan)
  assert.equal(text, '身份/价值核心\n我是岚岚\n\n当前任务相关记忆\n主人不吃香菜\n\n近期事件\n[12-03] 来啦\n\n索引线索\nmem-1 · 线索')
  assert.equal(plan.injectedText, text)
  assert.equal(promptText(plan), promptText(plan))
  assert.equal(promptText(plan), promptText(JSON.parse(JSON.stringify(plan))))
  assert.equal(text.includes('预留'), false)
})

test('promptText：只认 layers，不读其余字段', () => {
  const plan = {
    layers: [
      { id: 'reserve', header: '', text: '不该出现' },
      { id: 'recent', header: '近期事件', text: '一条' },
      { id: 'identity', header: '身份/价值核心', text: '两条' },
    ],
  }
  assert.equal(promptText(plan), '近期事件\n一条\n\n身份/价值核心\n两条')
  assert.equal(promptText({ layers: [] }), '')
})

test('estimateConservative：按 UTF-8 字节 ×1.10 向上取整', () => {
  assert.equal(estimateConservative('abc'), 4)
  assert.equal(estimateConservative('鲸'), 4) // 3 bytes × 1.1 = 3.3 → 4
  assert.equal(estimateConservative(''), 0)
})
