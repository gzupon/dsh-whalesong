import test from 'node:test'
import assert from 'node:assert/strict'

import {
  B_MIN,
  POLICY_VERSION,
  REASON_CODES,
  applyLayerOverheads,
  budgetPlan,
  compareRecords,
  composePlan,
  estimateConservative,
  promptText,
  resolveBudget,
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

test('budgetPlan：subagent 档多一层，配额 22/34/18/8/8/10', () => {
  const plan = budgetPlan(5500, 'subagent')
  assert.equal(plan.profile, 'subagent')
  assert.deepEqual(plan.layers.map((layer) => layer.id), ['identity', 'relevant', 'recent', 'index', 'subagent', 'reserve'])
  const byId = Object.fromEntries(plan.layers.map((layer) => [layer.id, layer]))
  assert.equal(byId.identity.allocatedTokens, 1210)
  assert.equal(byId.relevant.allocatedTokens, 1870)
  assert.equal(byId.recent.allocatedTokens, 990)
  assert.equal(byId.index.allocatedTokens, 440)
  assert.equal(byId.subagent.allocatedTokens, 440)
  assert.equal(byId.reserve.allocatedTokens, 550)
  assert.equal(plan.layers.reduce((sum, layer) => sum + layer.allocatedTokens, 0), 5500)
  // 未知档回退 core
  assert.equal(budgetPlan(1000, 'nope').profile, 'core')
})

test('REASON_CODES：§17 原因码在册，状态词表里没有 confirmed', () => {
  for (const code of ['subagent_core_forbidden', 'lineage_echo', 'evidence_unverified', 'egress_disabled', 'transcript_egress_forbidden', 'revision_conflict', 'plan_expired', 'duplicate_of_selected', 'bridge_disabled']) {
    assert.ok(REASON_CODES.includes(code), code)
  }
  assert.equal(REASON_CODES.includes('confirmed'), false)
})

test('selectLayer：空层 usedTokens=0，不记层头开销（D5）', () => {
  const picked = selectLayer([], { allocatedTokens: 100, overheadTokens: 20 })
  assert.equal(picked.selectedIds.length, 0)
  assert.equal(picked.usedTokens, 0)
  assert.equal(picked.remainingTokens, 100)
  assert.equal(picked.candidateCount, 0)
})

test('sortRecords：分数 → 置信度 → verifiedAt（缺省回退 validFrom）→ ID，且输入顺序不影响结果', () => {
  const records = [
    { id: 'b', score: 1, confidence: 0.9, validFrom: '2026-12-02T00:00:00Z' },
    { id: 'a', score: 1, confidence: 0.9, validFrom: '2026-12-02T00:00:00Z' },
    { id: 'c', score: 2, confidence: 0.1, validFrom: '2026-11-01T00:00:00Z' },
    { id: 'd', score: 1, confidence: 0.9, verifiedAt: '2026-12-03T00:00:00Z', validFrom: '2026-11-01T00:00:00Z' },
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

test('promptText：只认常量层序与表头，不读数组顺序/header', () => {
  const plan = {
    layers: [
      { id: 'reserve', header: '', text: '不该出现' },
      { id: 'recent', header: '假表头', text: '一条' },
      { id: 'identity', header: '另一个假表头', text: '两条' },
    ],
  }
  assert.equal(promptText(plan), '身份/价值核心\n两条\n\n近期事件\n一条')
  assert.equal(promptText({ layers: [] }), '')
})

test('estimateConservative：按 UTF-8 字节 ×0.40 向上取整', () => {
  assert.equal(estimateConservative('abc'), 2)
  assert.equal(estimateConservative('鲸'), 2) // 3 bytes × 0.4 = 1.2 → 2
  assert.equal(estimateConservative(''), 0)
})


test('resolveBudget：B_eff = min(B_config, H−W)，W 超 reserve / B_eff < B_min 两个 failed 码', () => {
  const normal = resolveBudget({ budgetTokens: 5500 })
  assert.equal(normal.ok, true)
  assert.equal(normal.effectiveTokens, 5500)
  assert.equal(normal.budget.totalTokens, 5500)

  const windowed = resolveBudget({ budgetTokens: 5500, hostWindow: 4000 })
  assert.equal(windowed.effectiveTokens, 4000)

  const overhead = resolveBudget({ budgetTokens: 5500, overheadTokens: 600 })
  assert.equal(overhead.ok, true)
  const unmeasured = resolveBudget({ budgetTokens: 5500, overheadTokens: 600, overheadMeasured: false })
  assert.equal(unmeasured.ok, false)
  assert.equal(unmeasured.reason, 'host_overhead_exceeds_reserve')

  const tooSmall = resolveBudget({ budgetTokens: 1500, hostWindow: 900 })
  assert.equal(tooSmall.ok, false)
  assert.equal(tooSmall.reason, 'host_budget_insufficient')
  assert.ok(tooSmall.effectiveTokens < B_MIN)
})

test('applyLayerOverheads：层头与分隔符写进每层配额', () => {
  const estimator = { estimate: (text) => String(text).length }
  const budget = applyLayerOverheads(budgetPlan(1000), estimator)
  const identity = budget.layers.find((layer) => layer.id === 'identity')
  assert.equal(identity.overheadTokens, '身份/价值核心\n'.length + 2)
  assert.equal(budget.layers.find((layer) => layer.id === 'reserve').overheadTokens, 0)
})

test('selectLayer：开销先占配额，剩余不够就丢记录', () => {
  const picked = selectLayer(
    [
      { id: 'a', text: 'aaaa' },
      { id: 'b', text: 'bbbbbbb' },
      { id: 'c', text: 'cc' },
    ],
    { allocatedTokens: 150, overheadTokens: 50, estimate: (text) => text.length * 10 },
  )
  assert.deepEqual(picked.selectedIds, ['a', 'c'])
  assert.equal(picked.usedTokens, 110)
  assert.equal(picked.remainingTokens, 40)
  assert.deepEqual(picked.dropped, [{ id: 'b', reason: 'budget_low_priority' }])
})

test('budgetPlan：v8 每层上限只削不借，0 关闭该层', () => {
  const full = budgetPlan(1000)
  const capped = budgetPlan(1000, 'core', { recent: 0, index: 50 })
  const byId = (rows, id) => rows.find((layer) => layer.id === id)
  assert.equal(byId(capped.layers, 'recent').allocatedTokens, 0)
  assert.equal(byId(capped.layers, 'index').allocatedTokens, 50)
  assert.equal(byId(capped.layers, 'identity').allocatedTokens, byId(full.layers, 'identity').allocatedTokens)
  assert.equal(byId(capped.layers, 'reserve').allocatedTokens, byId(full.layers, 'reserve').allocatedTokens)
  const sum = capped.layers.reduce((total, layer) => total + layer.allocatedTokens, 0)
  assert.ok(sum < 1000, '被削掉的额度不回借')
})

test('selectLayer：配额 0 的层整层关闭，usedTokens=0', () => {
  const picked = selectLayer(
    [{ id: 'a', text: 'aaa' }],
    { allocatedTokens: 0, overheadTokens: 10, estimate: (text) => text.length },
  )
  assert.equal(picked.usedTokens, 0)
  assert.equal(picked.overheadTokens, 0)
  assert.equal(picked.text, '')
  assert.deepEqual(picked.dropped, [{ id: 'a', reason: 'budget_low_priority' }])
})
