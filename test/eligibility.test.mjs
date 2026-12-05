import test from 'node:test'
import assert from 'node:assert/strict'

import { eligibilityFilter, normalizeRecord } from '../lib/eligibility.js'

const NOW = Date.parse('2026-12-03T00:00:00.000Z')

function rec(overrides = {}) {
  return {
    id: overrides.id ?? 'm1',
    text: overrides.text ?? '主人不吃香菜',
    status: 'active',
    scope: { profile: 'default', conversation: null, owner: 'main' },
    validFrom: '2026-12-01T00:00:00.000Z',
    validUntil: null,
    confidence: 0.9,
    evidence: [{ sourceId: 'evt_1', kind: 'user_explicit', at: '2026-12-01T00:00:00.000Z' }],
    origin: { kind: 'user_event', pluginId: null, artifactKind: null },
    relations: { supersedes: [], contradicts: [], derivedFrom: [] },
    ...overrides,
  }
}

test('eligibility：active 且有证据 → 通过', () => {
  const result = eligibilityFilter([rec()], { now: NOW })
  assert.equal(result.kept.length, 1)
  assert.equal(result.excluded.length, 0)
})

test('eligibility：scope/sharePolicy 强制；null 不是通配', () => {
  const request = { profile: 'default', owner: 'main', conversation: null, audience: 'private' }
  assert.equal(eligibilityFilter([rec()], { now: NOW, scope: { ...request, profile: 'work' } }).byReason.scope_mismatch, 1)
  const nullProfile = rec({ scope: { profile: null, conversation: null, owner: null } })
  assert.equal(eligibilityFilter([nullProfile], { now: NOW, scope: { ...request, profile: 'work' } }).byReason.scope_mismatch, 1)

  const groupPrivate = rec({ scope: { profile: 'default', owner: 'main', conversation: null, sharePolicy: 'owner_private' } })
  assert.equal(eligibilityFilter([groupPrivate], { now: NOW, scope: { ...request, audience: 'group' } }).byReason.scope_mismatch, 1)
  const groupShared = rec({ scope: { profile: 'default', owner: 'main', conversation: null, sharePolicy: 'group_visible' } })
  assert.equal(eligibilityFilter([groupShared], { now: NOW, scope: { ...request, audience: 'group' } }).kept.length, 1)
  const conversationLevel = rec({ scope: { profile: 'default', owner: 'main', conversation: 'c1', sharePolicy: 'conversation_private' } })
  assert.equal(eligibilityFilter([conversationLevel], { now: NOW, scope: request }).byReason.scope_mismatch, 1)
  assert.equal(eligibilityFilter([conversationLevel], { now: NOW, scope: { ...request, conversation: 'c1' } }).kept.length, 1)
})

test('eligibility：撤回 / 替代 / 过期 / 过时 / 争议 都是硬淘汰', () => {
  const cases = [
    ['retracted', { status: 'retracted' }],
    ['stale', { status: 'stale' }],
    ['archived', { status: 'archived' }],
    ['expired', { status: 'expired' }],
    ['conflict_unresolved', { status: 'disputed' }],
  ]
  for (const [reason, override] of cases) {
    const result = eligibilityFilter([rec(override)], { now: NOW })
    assert.equal(result.excluded[0].reason, reason, reason)
  }
})

test('eligibility：validUntil 过期 → expired；validFrom 在未来 → not_yet_valid', () => {
  assert.equal(
    eligibilityFilter([rec({ validUntil: '2026-12-02T00:00:00.000Z' })], { now: NOW }).byReason.expired,
    1,
  )
  assert.equal(
    eligibilityFilter([rec({ validFrom: '2026-12-04T00:00:00.000Z' })], { now: NOW }).byReason.not_yet_valid,
    1,
  )
})

test('eligibility：替代关系与未裁定冲突都在排序前淘汰', () => {
  const newer = rec({ id: 'm2', relations: { supersedes: ['m1'], contradicts: [], derivedFrom: [] } })
  const result = eligibilityFilter([rec(), newer], { now: NOW })
  assert.equal(result.byReason.superseded, 1)
  assert.equal(result.kept.length, 1)

  const a = rec({ id: 'a', relations: { supersedes: [], contradicts: ['b'], derivedFrom: [] } })
  const b = rec({ id: 'b', relations: { supersedes: [], contradicts: [], derivedFrom: [] } })
  const conflicted = eligibilityFilter([a, b], { now: NOW })
  assert.equal(conflicted.byReason.conflict_unresolved, 2)
  assert.equal(conflicted.kept.length, 0)
})

test('eligibility：插件快照/派生/诊断/未知来源拒收，血缘也查', () => {
  for (const kind of ['plugin_system_snapshot', 'plugin_derived_summary', 'plugin_diagnostic', 'unknown']) {
    const result = eligibilityFilter([rec({ origin: { kind, pluginId: 'x', artifactKind: null } })], { now: NOW })
    assert.equal(result.excluded[0].reason, kind === 'unknown' ? 'unknown_provenance' : kind)
  }
  const parent = rec({ id: 'p', origin: { kind: 'plugin_derived_summary', pluginId: 'x', artifactKind: null } })
  const child = rec({ id: 'c', relations: { supersedes: [], contradicts: [], derivedFrom: ['p'] } })
  assert.equal(eligibilityFilter([parent, child], { now: NOW }).byReason.plugin_derived_summary, 2)
  const orphan = rec({ id: 'o', relations: { supersedes: [], contradicts: [], derivedFrom: ['missing'] } })
  assert.equal(eligibilityFilter([orphan], { now: NOW }).byReason.unknown_provenance, 1)
})

test('eligibility：没有证据 → unknown_provenance；旧卡按来源白名单兜底', () => {
  const noEvidence = rec({ evidence: [] })
  assert.equal(eligibilityFilter([noEvidence], { now: NOW }).byReason.unknown_provenance, 1)
  const legacy = { id: 'old', text: '旧卡', source: 'diary', at: '2026-12-01T00:00:00.000Z' }
  assert.equal(eligibilityFilter([legacy], { now: NOW }).kept.length, 1)
  const unknown = { id: 'old-unknown', text: '来路不明的旧卡', source: 'mystery' }
  assert.equal(eligibilityFilter([unknown], { now: NOW }).byReason.unknown_provenance, 1)
})

test('normalizeRecord：缺字段补默认，但显式 unknown 不冒充用户事实', () => {
  const normalized = normalizeRecord({ id: 'x', text: 't', source: 'seed' })
  assert.equal(normalized.status, 'active')
  assert.equal(normalized.origin.kind, 'human_curated')
  assert.equal(normalized.evidence.length, 1)
  assert.equal(normalized.trustTier, 'verified')
  const unknown = normalizeRecord({ id: 'y', text: 't', origin: { kind: 'unknown' } })
  assert.equal(unknown.origin.kind, 'unknown')
})

test('normalizeRecord：v13 旧证据种类按白名单重推，不原样放过', () => {
  const old = {
    id: 'old',
    text: '旧日记',
    source: 'diary',
    at: '2026-12-01T00:00:00Z',
    origin: { kind: 'assistant_event' },
    evidence: [{ sourceId: 'diary', kind: 'material' }],
    confidence: 0.9,
  }
  const normalized = normalizeRecord(old)
  assert.equal(normalized.evidence[0].kind, 'model_inference')
  assert.equal(normalized.confidence, 0.4)
})

test('eligibility：candidate 状态按 not_ready 淘汰，不冒充其它原因码', () => {
  const result = eligibilityFilter([rec({ status: 'candidate' })], { now: NOW })
  assert.equal(result.excluded[0].reason, 'not_ready')
  assert.equal(result.kept.length, 0)
})

test('eligibility：timeline 显式绑定才跨会话可见；conversation 级另算', () => {
  const request = { profile: 'default', owner: 'main', conversation: null, timeline: null, audience: 'private' }
  const timelineRecord = rec({ scope: { profile: 'default', owner: 'main', conversation: null, timeline: 't1' } })
  assert.equal(eligibilityFilter([timelineRecord], { now: NOW, scope: request }).byReason.scope_mismatch, 1)
  assert.equal(eligibilityFilter([timelineRecord], { now: NOW, scope: { ...request, timeline: 't2' } }).byReason.scope_mismatch, 1)
  assert.equal(eligibilityFilter([timelineRecord], { now: NOW, scope: { ...request, timeline: 't1' } }).kept.length, 1)

  const conversationRecord = rec({
    scope: { profile: 'default', owner: 'main', conversation: 'c1', timeline: null, sharePolicy: 'conversation_private' },
  })
  assert.equal(eligibilityFilter([conversationRecord], { now: NOW, scope: request }).byReason.scope_mismatch, 1)
  assert.equal(eligibilityFilter([conversationRecord], { now: NOW, scope: { ...request, conversation: 'c1' } }).kept.length, 1)
  const wrongTimeline = rec({
    scope: { profile: 'default', owner: 'main', conversation: 'c1', timeline: 't1', sharePolicy: 'conversation_private' },
  })
  assert.equal(
    eligibilityFilter([wrongTimeline], { now: NOW, scope: { ...request, conversation: 'c1', timeline: 't2' } }).byReason.scope_mismatch,
    1,
  )
})

test('eligibility：子代理分区在 core 档硬拒，在 subagent 档保留', () => {
  const row = rec({ partition: 'subagent', origin: { kind: 'assistant_event', pluginId: 'subagent:qwen', artifactKind: 'subagent_output' } })
  const core = eligibilityFilter([row], { now: NOW, profile: 'core' })
  assert.equal(core.excluded[0].reason, 'subagent_core_forbidden')
  const viaSubagent = eligibilityFilter([row], { now: NOW, profile: 'subagent' })
  assert.equal(viaSubagent.kept.length, 1)
  const normalized = normalizeRecord(row)
  assert.equal(normalized.partition, 'subagent')
  assert.equal(normalized.verifiedAt, null)
})
