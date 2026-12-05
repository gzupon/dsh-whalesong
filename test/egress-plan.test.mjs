import test from 'node:test'
import assert from 'node:assert/strict'

import { FishMemory } from '../lib/engine.js'
import { writeRecords } from '../lib/ledger.js'
import { makeSource, removeDir, tempDir } from './helpers.mjs'

const NOW = Date.parse('2026-12-05T00:00:00.000Z')

function record(id, text, scope, overrides = {}) {
  return {
    id,
    text,
    kind: 'identity',
    partition: 'core',
    status: 'active',
    scope: { profile: 'default', owner: 'main', conversation: null, timeline: null, sharePolicy: 'owner_private', ...scope },
    validFrom: '2026-12-01T00:00:00.000Z',
    validUntil: null,
    verifiedAt: '2026-12-01T00:00:00.000Z',
    confidence: 0.9,
    evidence: [{ sourceId: 'seed:' + id, kind: 'human_curated', at: '2026-12-01T00:00:00.000Z' }],
    origin: { kind: 'human_curated', pluginId: null, artifactKind: null },
    egress: { allow: false, reason: 'default_deny' },
    relations: { supersedes: [], contradicts: [], derivedFrom: [] },
    readFrom: null,
    trustTier: 'verified',
    ...overrides,
  }
}

function setup() {
  const fishRoot = makeSource()
  const stateDir = tempDir('whale-egress-')
  const engine = new FishMemory({ stateDir, config: { fishDir: fishRoot }, now: () => NOW })
  engine.build()
  writeRecords(stateDir, [
    record('mem_group', '群聊里可以说的身份', { sharePolicy: 'group_visible' }),
    record('mem_private', '只给主人看的身份', { sharePolicy: 'owner_private' }),
    record('mem_allowed', '主人点头可以出境的', { sharePolicy: 'owner_private' }, { egress: { allow: true, reason: 'opted_in' } }),
    record('mem_conversation', '只在这个会话里', { conversation: 'c1', sharePolicy: 'conversation_private' }),
  ], 60)
  return { fishRoot, stateDir }
}

function teardown(env) {
  removeDir(env.fishRoot)
  removeDir(env.stateDir)
}

test('planEgress：opt-in 后才建；只含白名单记录、不含 conversation_private、不含原文', () => {
  const env = setup()
  try {
    const off = new FishMemory({ stateDir: env.stateDir, config: { fishDir: env.fishRoot }, now: () => NOW })
    const refused = off.project({ request: { clientKind: 'subagent' } })
    assert.equal(refused.ok, false)
    assert.equal(refused.reasonCodes[0], 'egress_disabled')

    const on = new FishMemory({ stateDir: env.stateDir, config: { fishDir: env.fishRoot, egressOptIn: true }, now: () => NOW })
    const plan = on.project({ request: { clientKind: 'subagent' }, taskText: '整理身份' })
    assert.equal(plan.ok, true)
    assert.match(plan.plan.egressProfile, /^whalesong-egress\/1:on:/)
    const text = plan.text
    assert.ok(text.includes('群聊里可以说的身份'))
    assert.ok(text.includes('主人点头可以出境的'))
    assert.equal(text.includes('只给主人看的身份'), false)
    assert.equal(text.includes('只在这个会话里'), false)
    // 出境计划不进原文层：层 id 只有 identity/relevant/recent/index/subagent
    const layerIds = plan.plan.layers.map((layer) => layer.id)
    assert.equal(layerIds.some((id) => id.includes('transcript')), false)
    assert.ok(plan.plan.budget.egressDenied >= 1)
  } finally {
    teardown(env)
  }
})

test('planEgress：external 客户端同样走白名单；本地计划不受影响', () => {
  const env = setup()
  try {
    const on = new FishMemory({ stateDir: env.stateDir, config: { fishDir: env.fishRoot, egressOptIn: true }, now: () => NOW })
    const local = on.promptInfo()
    assert.equal(local.text.includes('只给主人看的身份'), true)
    const external = on.project({ request: { clientKind: 'external' } })
    assert.equal(external.ok, true)
    assert.equal(external.text.includes('只给主人看的身份'), false)
    assert.equal(external.plan.clientKind, 'external')
    assert.match(external.plan.egressProfile, /:on:/)
  } finally {
    teardown(env)
  }
})

test('原文不出境：子代理/外部请求 tail 直接拒', () => {
  const env = setup()
  try {
    const engine = new FishMemory({
      stateDir: env.stateDir,
      config: { fishDir: env.fishRoot, transcript: { enabled: true } },
      now: () => NOW,
    })
    assert.equal(engine.tailTranscript({ sessionId: 'session-1', clientKind: 'subagent' }).reason, 'transcript_egress_forbidden')
    assert.equal(engine.tailTranscript({ sessionId: 'session-1', clientKind: 'external' }).reason, 'transcript_egress_forbidden')
  } finally {
    teardown(env)
  }
})
