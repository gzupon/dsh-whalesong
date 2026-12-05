import test from 'node:test'
import assert from 'node:assert/strict'

import { freezePromptPlan, planFreshness, planIsFresh, planSummary } from '../lib/prompt-plan.js'
import { composePlan, budgetPlan, promptText } from '../lib/plan.js'

const NOW = Date.parse('2026-12-04T00:00:00.000Z')

function fakePlan() {
  const budget = budgetPlan(1000)
  const selections = {
    identity: { text: '我是岚岚', selectedIds: ['i'], dropped: [], candidateCount: 1, usedTokens: 4, remainingTokens: 216 },
    recent: { text: '一条', selectedIds: ['e'], dropped: [{ id: 'x', reason: 'budget_low_priority' }], candidateCount: 2, usedTokens: 2, remainingTokens: 198 },
  }
  return composePlan({ budget, selections })
}

test('freezePromptPlan：深冻结、planId 是 sha256、摘要可读', () => {
  const plan = freezePromptPlan({
    plan: fakePlan(),
    revision: 7,
    estimator: { kind: 'host_estimate', exact: false, version: 'v1' },
    now: NOW,
    status: 'warning',
    budget: { configTokens: 1000, effectiveTokens: 1000 },
    validation: { status: 'warning', checks: ['estimated_only'], reasonCodes: [] },
  })
  assert.equal(Object.isFrozen(plan), true)
  assert.equal(Object.isFrozen(plan.layers), true)
  assert.match(plan.planId, /^sha256:[a-f0-9]{64}$/)
  assert.equal(plan.storeRevision, 7)
  assert.equal(plan.expiresAt, new Date(NOW + 120_000).toISOString())
  assert.equal(plan.injectedText, promptText(plan))
  const summary = planSummary(plan)
  assert.equal(summary.planId, plan.planId)
  assert.equal(summary.layers.find((layer) => layer.id === 'recent').droppedCount, 1)
})

test('freezePromptPlan：expiresAt 取 min(now+120s, 最早 validUntil)；failed 清空注入文本', () => {
  const plan = freezePromptPlan({
    plan: fakePlan(),
    revision: 1,
    estimator: { kind: 'fallback_estimated', exact: false },
    now: NOW,
    status: 'warning',
    budget: { configTokens: 1000, effectiveTokens: 1000 },
    validation: { status: 'warning', checks: [], reasonCodes: [] },
    validUntil: ['2026-12-04T00:01:00.000Z', '2026-12-04T00:03:00.000Z'],
  })
  assert.equal(plan.expiresAt, '2026-12-04T00:01:00.000Z')

  const failed = freezePromptPlan({
    plan: fakePlan(),
    revision: 1,
    now: NOW,
    status: 'failed',
    budget: {},
    validation: { status: 'failed', checks: ['x'], reasonCodes: ['estimator_failed'] },
  })
  assert.equal(failed.injectedText, '')
  assert.equal(failed.status, 'failed')
})

test('planIsFresh：revision 相同且未过期才复用', () => {
  const plan = freezePromptPlan({
    plan: fakePlan(),
    revision: 2,
    estimator: { kind: 'fallback_estimated' },
    now: NOW,
    status: 'warning',
    budget: {},
    validation: { status: 'warning', checks: [], reasonCodes: [] },
  })
  assert.equal(planIsFresh(plan, { revision: 2, now: NOW + 1000 }), true)
  assert.equal(planIsFresh(plan, { revision: 3, now: NOW + 1000 }), false)
  assert.equal(planIsFresh(plan, { revision: 2, now: NOW + 120_001 }), false)
  assert.equal(planFreshness(plan, { revision: 2, now: NOW + 120_001 }).reason, 'plan_expired')
  assert.equal(planFreshness(plan, { revision: 3, now: NOW + 1000 }).reason, 'plan_stale')
})

test('freezePromptPlan：时间不进 planId（§12），scope/clientKind/egress 进', () => {
  const base = {
    plan: fakePlan(),
    revision: 5,
    estimator: { kind: 'fallback_estimated', version: 'v1' },
    budget: { configTokens: 1000, effectiveTokens: 1000 },
    validation: { status: 'warning', checks: [], reasonCodes: [] },
    scope: { profile: 'default', owner: 'main', conversation: null, timeline: null, sharePolicy: 'owner_private' },
  }
  const a = freezePromptPlan({ ...base, now: NOW })
  const b = freezePromptPlan({ ...base, now: NOW + 60_000 })
  assert.equal(a.planId, b.planId)
  assert.notEqual(a.createdAt, b.createdAt)

  const c = freezePromptPlan({ ...base, now: NOW, scope: { ...base.scope, conversation: 'c1' } })
  assert.notEqual(c.planId, a.planId)
  const d = freezePromptPlan({ ...base, now: NOW, clientKind: 'subagent' })
  assert.notEqual(d.planId, a.planId)
  const e = freezePromptPlan({ ...base, now: NOW, egressProfile: 'whalesong-egress/1:on:private' })
  assert.notEqual(e.planId, a.planId)
  const g = freezePromptPlan({ ...base, now: NOW, plan: { ...base.plan, injectedText: base.plan.injectedText + '\n改一句' } })
  assert.notEqual(g.planId, a.planId)
})

test('freezePromptPlan：最早 validUntil 已过期 → 立即 failed/plan_expired，不给负有效期', () => {
  const plan = freezePromptPlan({
    plan: fakePlan(),
    revision: 1,
    now: NOW,
    status: 'warning',
    budget: {},
    validation: { status: 'warning', checks: [], reasonCodes: [] },
    validUntil: ['2026-12-03T00:00:00.000Z'],
  })
  assert.equal(plan.status, 'failed')
  assert.equal(plan.injectedText, '')
  assert.equal(plan.expiresAt, new Date(NOW).toISOString())
  assert.ok(plan.validation.reasonCodes.includes('plan_expired'))
  assert.equal(Date.parse(plan.expiresAt) >= NOW, true)
})
