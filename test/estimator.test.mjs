import test from 'node:test'
import assert from 'node:assert/strict'

import { budgetPlan, buildFittedPlan, promptText } from '../lib/plan.js'
import { detectEstimator, estimatorMeta, fallbackEstimator, hostEstimator } from '../lib/estimator.js'

test('fallbackEstimator：UTF-8 字节 ×0.40 + 8/消息边界', () => {
  const estimator = fallbackEstimator()
  assert.equal(estimator.estimate('abc'), 2)
  assert.equal(estimator.estimate(''), 0)
  assert.equal(estimator.estimate('鲸'), 2)
  assert.equal(estimator.measure('abc'), 10)
  assert.equal(estimator.kind, 'fallback_estimated')
  assert.equal(estimator.version, 'utf8_bytes_040_v1')
  assert.equal(estimator.exact, false)
})

test('hostEstimator：用宿主 estimateMessage；探测失败回退', () => {
  const meter = { estimateMessage: (message) => String(message.content[0].text).length * 2 }
  const host = hostEstimator(meter)
  assert.equal(host.estimate('abc'), 6)
  assert.equal(detectEstimator({ tokenMeter: meter }).kind, 'host_estimate')

  const broken = { estimateMessage: () => { throw new Error('nope') } }
  assert.equal(detectEstimator({ tokenMeter: broken }).kind, 'fallback_estimated')
  assert.equal(detectEstimator({}).kind, 'fallback_estimated')
  assert.equal(estimatorMeta(host).unit, 'estimated_tokens')
})

test('buildFittedPlan：整串复测超预算，按 index → recent → relevant → identity 丢完整记录', () => {
  const estimator = { kind: 'fallback_estimated', exact: false, estimate: (text) => String(text).length }
  const budget = budgetPlan(1000)
  const candidates = {
    identity: [{ id: 'i1', text: 'I'.repeat(220) }],
    relevant: [
      { id: 'r1', text: 'R'.repeat(190) },
      { id: 'r2', text: 'R'.repeat(190) },
    ],
    recent: [
      { id: 'e1', text: 'E'.repeat(100) },
      { id: 'e2', text: 'E'.repeat(100) },
    ],
    index: [{ id: 'x1', text: 'X'.repeat(100) }],
  }
  const result = buildFittedPlan({ budget, candidates, estimator })
  assert.equal(result.ok, true)
  assert.equal(result.validation.status, 'warning')
  assert.ok(result.measuredTokens <= result.allowedTokens)
  assert.deepEqual(result.dropped.map((row) => row.layer), ['index'])
  assert.equal(promptText(result.plan).length > 0, true)
})

test('buildFittedPlan：identity 候选放不下 → failed，不静默丢硬边界', () => {
  const estimator = { kind: 'fallback_estimated', exact: false, estimate: (text) => String(text).length }
  const budget = budgetPlan(1000)
  const result = buildFittedPlan({
    budget,
    candidates: { identity: [{ id: 'big', text: 'I'.repeat(400) }] },
    estimator,
  })
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'host_budget_insufficient')
  assert.equal(result.validation.status, 'failed')
})

test('buildFittedPlan：默认回退口径带 +8；estimator 抛错返回 failed', () => {
  const budget = budgetPlan(1000)
  const ok = buildFittedPlan({ budget, candidates: { identity: [{ id: 'i1', text: 'I'.repeat(100) }] } })
  assert.equal(ok.ok, true)
  assert.equal(ok.estimator.kind, 'fallback_estimated')
  assert.ok(ok.measuredTokens >= 8)

  const broken = { kind: 'host_estimate', exact: false, estimate: () => { throw new Error('boom') } }
  const failed = buildFittedPlan({ budget, candidates: { identity: [{ id: 'i1', text: 'x' }] }, estimator: broken })
  assert.equal(failed.ok, false)
  assert.equal(failed.reason, 'estimator_failed')
  assert.equal(failed.validation.status, 'failed')
})

test('buildFittedPlan：精确 estimator 时校验为 passed', () => {
  const estimator = { kind: 'tokenizer_exact', exact: true, estimate: (text) => String(text).length }
  const budget = budgetPlan(1000)
  const result = buildFittedPlan({
    budget,
    candidates: { identity: [{ id: 'i1', text: 'I'.repeat(100) }] },
    estimator,
  })
  assert.equal(result.ok, true)
  assert.equal(result.validation.status, 'passed')
})


test('buildFittedPlan：hardBoundary 未全入选 → failed', () => {
  const estimator = { kind: 'fallback_estimated', exact: false, estimate: (text) => String(text).length }
  const result = buildFittedPlan({
    budget: budgetPlan(1000),
    candidates: { identity: [{ id: 'hard', text: 'H'.repeat(300), hardBoundary: true }, { id: 'soft', text: 'S'.repeat(50) }] },
    estimator,
  })
  assert.equal(result.ok, false)
  assert.equal(result.validation.checks.includes('hard_boundary_missing'), true)
})
