import assert from 'node:assert/strict'
import test from 'node:test'
import { parsePersona } from '../lib/persona.js'
import {
  applyDecay,
  appendMemory,
  clarityOf,
  createMemoryCard,
  deriveSubstrate,
  nudgeSubstrate,
  searchMemories,
  stageOf,
  topMemories,
} from '../lib/memory-card.js'

const DAY = 24 * 60 * 60 * 1000
const AT = Date.parse('2026-11-01T00:00:00.000Z')
const persona = parsePersona(
  `# 我是谁\n我叫阿蓝，23 岁，研究生。喜欢海洋。\n## 底色\n- 有主见，不讨好。\n## 边界\n- 底线是不替人撒谎。\n## 说话\n- 一句话二十个字上下。\n`,
  new Date(AT).toISOString(),
)

test('初始记忆卡：人设线索变成长期记忆，基质是 0-100', () => {
  const card = createMemoryCard(persona, new Date(AT).toISOString())
  assert.ok(card.longTerm.length > 0)
  assert.ok(card.longTerm.some((entry) => entry.pinned), '前三条要钉住')
  assert.ok(card.events.length > 0)
  for (const value of Object.values(card.substrate)) {
    assert.ok(value >= 0 && value <= 100)
  }
  assert.equal(card.totals.observations, 0)
})

test('遗忘曲线：按年龄降档，钉住的不降', () => {
  const card = createMemoryCard(persona, new Date(AT).toISOString())
  const entry = card.longTerm.find((row) => !row.pinned)
  const pinned = card.longTerm.find((row) => row.pinned)
  assert.equal(clarityOf(entry, AT), 100)
  assert.equal(clarityOf(entry, AT + 10 * DAY), 80)
  assert.equal(clarityOf(entry, AT + 20 * DAY), 55)
  assert.equal(clarityOf(entry, AT + 60 * DAY), 30)
  assert.equal(clarityOf(entry, AT + 100 * DAY), 12)
  assert.equal(clarityOf(entry, AT + 400 * DAY), 0)
  assert.equal(clarityOf(pinned, AT + 400 * DAY), 100)
  assert.equal(stageOf(0), '忘了')
  assert.equal(stageOf(80), '清楚')
})

test('遗忘评估：过期就归档，但原文留着', () => {
  const card = createMemoryCard(persona, new Date(AT).toISOString())
  const result = applyDecay(card, AT + 400 * DAY, { archiveAfterDays: 30, intervalDays: 7 })
  assert.ok(result.archived > 0)
  assert.equal(result.payload.longTerm.length, card.longTerm.length, '条数不变，只改标记')
  assert.ok(result.payload.longTerm.every((entry) => (!entry.pinned ? entry.archived : !entry.archived)))
  assert.ok(result.payload.longTerm.some((entry) => entry.text.length > 0))
})

test('追一条观察：计数 +1，基质被推动但不越界', () => {
  const card = createMemoryCard(persona, new Date(AT).toISOString())
  const before = card.substrate.curiosity
  const result = appendMemory(card, {
    id: 'obs-1',
    text: '我想弄明白自己为什么怕被误会。',
    at: new Date(AT).toISOString(),
  })
  assert.equal(result.payload.longTerm.length, card.longTerm.length + 1)
  assert.equal(result.payload.totals.observations, 1)
  assert.equal(result.payload.substrate.curiosity, Math.min(100, before + 2))
  assert.ok(result.payload.substrate.curiosity <= 100)
})

test('取前 N 条：钉住优先、归档不进来', () => {
  const card = createMemoryCard(persona, new Date(AT).toISOString())
  const top = topMemories(card, 3, AT)
  assert.equal(top.length, 3)
  assert.equal(top[0].pinned, true)
  const aged = applyDecay(card, AT + 400 * DAY, { archiveAfterDays: 30 }).payload
  const active = topMemories(aged, 50, AT + 400 * DAY)
  assert.ok(active.every((entry) => !entry.archived))
})

test('检索：中文 bigram 能命中', () => {
  const card = createMemoryCard(persona, new Date(AT).toISOString())
  const hits = searchMemories(card, '撒谎', 5, AT)
  assert.ok(hits.length > 0)
  assert.ok(hits[0].text.includes('撒谎'))
})

test('基质：命中线索往上推，夹在 0-100', () => {
  const base = deriveSubstrate(persona)
  const nudged = nudgeSubstrate(base, '我又试了一遍，想弄明白，还查了资料')
  assert.ok(nudged.curiosity >= base.curiosity)
  const saturated = nudgeSubstrate({ curiosity: 100 }, '又想弄明白')
  assert.equal(saturated.curiosity, 100)
})
