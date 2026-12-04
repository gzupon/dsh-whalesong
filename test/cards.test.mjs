import test from 'node:test'
import assert from 'node:assert/strict'

import { loadMaterials } from '../lib/dshfish.js'
import { parsePersona } from '../lib/persona.js'
import { buildCards, clarityOf, makeCharacterCard, makeMemoryCard, makePersonaCard } from '../lib/cards.js'
import { makeSource, removeDir } from './helpers.mjs'

function build() {
  const root = makeSource()
  const materials = loadMaterials({ root })
  const profile = parsePersona(materials)
  const now = Date.parse('2026-12-02T00:00:00.000Z')
  const cards = buildCards({ profile, materials, now })
  return { root, materials, profile, cards, now }
}

test('记忆卡：长期记忆 / 遗忘曲线 / 记忆事件 / 人格基质 四段齐全', () => {
  const { root, cards } = build()
  try {
    const memory = cards.memory
    assert.ok(memory.longTerm.length >= 3)
    assert.equal(memory.longTerm.filter((row) => row.pinned).length >= 1, true)
    assert.equal(memory.decay.tiers.length, 6)
    assert.equal(memory.decay.archiveAfterDays, 180)
    assert.equal(memory.events.length, 2)
    assert.deepEqual(Object.keys(memory.substrate).sort(), ['caution', 'curiosity', 'independence', 'persistence', 'playfulness', 'warmth'])
    assert.equal(memory.totals.people, 2)
    // 记录契约
    const row = memory.longTerm[0]
    assert.equal(row.status, 'active')
    assert.ok(row.scope && row.scope.profile && row.scope.sharePolicy === 'owner_private')
    assert.ok(row.evidence.length > 0)
    assert.ok(row.origin && row.origin.kind)
    assert.ok(['identity', 'memory', 'event'].includes(row.kind))
    assert.ok(row.title && row.title.length <= 40)
    assert.ok(['verified', 'user_asserted', 'model_generated'].includes(row.trustTier))
    assert.ok(Array.isArray(row.relations.supersedes))
    assert.ok(memory.events[0].status === 'active' && memory.events[0].evidence.length > 0)
    assert.equal(memory.events[0].kind, 'event')
  } finally {
    removeDir(root)
  }
})

test('人格卡：身份认知 / 价值体系 / 认知模式 / 行为模式', () => {
  const { root, cards } = build()
  try {
    const persona = cards.persona
    assert.equal(persona.identity.name, '岚岚')
    assert.equal(persona.identity.age, '21')
    assert.equal(persona.identity.role, '大学生')
    assert.ok(persona.values.length > 0)
    assert.ok(persona.cognition.length > 0)
    assert.ok(persona.behavior.length > 0)
    assert.equal(persona.source.personaSource, 'seed')
  } finally {
    removeDir(root)
  }
})

test('性格卡：性格特征 / 情绪倾向 / 交流习惯 / 决策倾向', () => {
  const { root, cards } = build()
  try {
    const character = cards.character
    assert.ok(character.traits.length >= 3)
    assert.equal(character.emotions.length, 6)
    assert.equal(character.speech.sentenceLength, 20)
    assert.ok(character.speech.catchphrases.includes('才没有'))
    assert.ok(character.decisions.length > 0)
  } finally {
    removeDir(root)
  }
})

test('单卡构造器：空人设也不崩，只给空段', () => {
  const memory = makeMemoryCard({ profile: {}, materials: {}, now: 0 })
  assert.deepEqual(memory.longTerm, [])
  const persona = makePersonaCard({ profile: {}, materials: {}, now: 0 })
  assert.deepEqual(persona.values, [])
  const character = makeCharacterCard({ profile: {}, materials: {}, now: 0 })
  assert.equal(character.speech.sentenceLength, 20)
})

test('遗忘曲线：钉住的不衰减，旧的降档', () => {
  const now = Date.parse('2026-12-02T00:00:00.000Z')
  assert.equal(clarityOf('2020-01-01T00:00:00Z', now, true).clarity, 100)
  assert.equal(clarityOf('2026-12-01T00:00:00Z', now).clarity, 100)
  assert.equal(clarityOf('2026-11-01T00:00:00Z', now).clarity, 30)
  assert.equal(clarityOf('2025-01-01T00:00:00Z', now).clarity, 0)
})
