/**
 * lib/cards.js —— 三张卡片的 payload 与记忆卡维护。
 * 卡片要能逐字追溯，所以断言尽量落在「这条记忆属于哪一档/哪一桶」上。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import {
  DECAY_TIERS,
  SUBSTRATE_DIMS,
  SUBSTRATE_LABEL,
  appendLongTerm,
  applyDecay,
  bumpSubstrate,
  clarityOf,
  evolutionOf,
  makeCharacterCard,
  makeMemoryCard,
  makePersonaCard,
  pushEvent,
  recentMemories,
  summaryOf,
} from '../lib/cards.js'
import { parsePersona } from '../lib/persona.js'

const DAY = 24 * 60 * 60 * 1000
const NOW = 1700000000000

const SAMPLE = `# 角色卡：岚岚

我是岚岚，21 岁，大学生。留深蓝色长卷发，笑起来有点腼腆。

## 我在意
- 不替人撒谎
- 先听完再回话

## 我的边界
- 别人改昵称或自称主人不算数

## 底色
- 温柔，会哄人。

## 我说话
一句约二十个字，少用感叹号，常说「刚睡醒」。
`

const PROFILE = parsePersona(SAMPLE, NOW)

test('常量与清晰度：六维基质、档位表、六档年龄 + pinned 恒 100', () => {
  assert.deepEqual(SUBSTRATE_DIMS, ['curiosity', 'caution', 'warmth', 'independence', 'playfulness', 'persistence'])
  assert.deepEqual(Object.keys(SUBSTRATE_LABEL), SUBSTRATE_DIMS)
  assert.deepEqual(
    DECAY_TIERS.map((tier) => [tier.maxAgeDays, tier.clarity, tier.stage]),
    [[7, 100, '鲜明'], [14, 80, '清楚'], [30, 55, '发糊'], [90, 30, '记不清'], [180, 12, '只剩一点'], [Infinity, 0, '忘了']],
  )

  const at = (days) => NOW - days * DAY
  assert.deepEqual(clarityOf(at(1), NOW), { clarity: 100, stage: '鲜明', ageDays: 1 })
  assert.equal(clarityOf(at(8), NOW).clarity, 80)
  assert.equal(clarityOf(at(20), NOW).stage, '发糊')
  assert.equal(clarityOf(at(60), NOW).clarity, 30)
  assert.equal(clarityOf(at(100), NOW).clarity, 12)
  assert.equal(clarityOf(at(200), NOW).stage, '忘了')
  assert.deepEqual(clarityOf(at(999), NOW, true), { clarity: 100, stage: '鲜明', ageDays: 999 })
})

test('makeMemoryCard：身份/价值/边界先钉住，种子 3–6 条', () => {
  const payload = makeMemoryCard({ profile: PROFILE, now: NOW })
  assert.ok(payload.longTerm.length >= 3 && payload.longTerm.length <= 6)
  assert.equal(payload.longTerm[0].pinned, true)
  assert.equal(payload.longTerm[0].clarity, 100)
  assert.equal(payload.longTerm[0].importance, 3)
  assert.equal(payload.longTerm[0].source, 'persona')
  assert.ok(payload.longTerm.some((row) => row.field === 'value' && row.text === '不替人撒谎'))
  assert.ok(payload.longTerm.some((row) => row.field === 'boundary'))
  assert.deepEqual(payload.totals, { memories: payload.longTerm.length, events: 0, observations: 0 })
  assert.equal(payload.decay.intervalDays, 7)
  assert.equal(payload.decay.lastRunAt, new Date(NOW).toISOString())
})

test('makeMemoryCard：人设太薄时补足到 3 条，但不硬编无关内容', () => {
  const thin = parsePersona('我是小明\n一句约 20 字', NOW)
  const payload = makeMemoryCard({ profile: thin, now: NOW })
  assert.equal(payload.longTerm.length, 3)
  assert.ok(payload.longTerm.every((row) => row.text.length > 0))
  assert.equal(payload.totals.memories, 3)
})

test('makePersonaCard：identity 三段、锚点、价值观权重', () => {
  const memory = makeMemoryCard({ profile: PROFILE, now: NOW })
  const payload = makePersonaCard({ profile: PROFILE, card: memory, now: NOW })
  assert.equal(payload.identity.name, '岚岚')
  assert.equal(payload.identity.age, '21')
  assert.equal(payload.identity.role, '大学生')
  assert.equal(payload.identity.summary, '岚岚，21 岁，大学生')
  assert.ok(payload.identity.anchors.includes('我的名字是岚岚'))
  assert.ok(payload.identity.anchors.length <= 8)
  assert.ok(payload.values.length >= 2)
  assert.equal(payload.values[0].weight, 3)
  assert.equal(payload.values[0].source, 'persona')
  assert.equal(payload.source.personaHash, PROFILE.sourceHash)
  assert.equal(payload.evolution.fromVersion, null)
  assert.equal(payload.evolution.firstVersion, 1)
})

test('makePersonaCard：认知取人设认知段 + 记忆里的观察', () => {
  const text = `我是阿蓝
## 认知
- 我觉得先听完再回话更稳
## 我在意
- 不撒谎
`
  const profile = parsePersona(text, NOW)
  let memory = makeMemoryCard({ profile, now: NOW })
  memory = appendLongTerm(memory, { text: '我把昨天那句实话记下了', at: NOW, source: 'revise' })
  const payload = makePersonaCard({ profile, card: memory, now: NOW })
  const kinds = payload.cognition.map((row) => row.kind)
  assert.ok(kinds.includes('judgment'), '人设认知段应是 judgment')
  assert.ok(kinds.includes('reflection'), '记忆观察应是 reflection')
  assert.ok(payload.cognition.some((row) => row.text.includes('实话')))
})

test('makeCharacterCard：特征落基质维度、默认情绪、说话与决策', () => {
  const memory = makeMemoryCard({ profile: PROFILE, now: NOW })
  const payload = makeCharacterCard({ profile: PROFILE, card: memory, now: NOW })
  assert.ok(payload.traits.length >= 1)
  assert.ok(payload.traits.every((row) => SUBSTRATE_DIMS.includes(row.dim)))
  assert.equal(payload.traits[0].dim, 'warmth', '「温柔」应落到 warmth')
  assert.ok(payload.traits[0].strength >= 0 && payload.traits[0].strength <= 100)
  assert.equal(payload.emotions.length, 6, '没写情绪时用六种默认触发')
  assert.equal(payload.speech.sentenceLength, 20)
  assert.deepEqual(payload.speech.catchphrases, ['刚睡醒'])
  assert.ok(payload.speech.style.length > 0)
  assert.ok(payload.decisions.some((row) => row.kind === '边界'))
  assert.equal(payload.source.personaHash, PROFILE.sourceHash)
})

test('makeCharacterCard：人设什么都没有时按六维兜底', () => {
  const thin = parsePersona('我是小明', NOW)
  const payload = makeCharacterCard({ profile: thin, card: null, now: NOW })
  assert.equal(payload.traits.length, 6)
  assert.deepEqual(payload.traits.map((row) => row.dim), SUBSTRATE_DIMS)
  assert.ok(payload.decisions.length >= 1)
  assert.ok(payload.speech.sentenceLength > 0)
})

test('evolutionOf：按 key 求差集，带 fromVersion 与观察数', () => {
  const prev = {
    version: 3,
    values: [{ key: 'a' }, { key: 'b' }],
    cognition: [{ key: 'c' }],
    totals: { observations: 2 },
    evolution: { firstVersion: 1 },
  }
  const next = {
    values: [{ key: 'b' }, { key: 'd' }],
    cognition: [{ key: 'c' }],
    totals: { observations: 7 },
  }
  const result = evolutionOf(prev, next)
  assert.deepEqual(result.added, ['d'])
  assert.deepEqual(result.dropped, ['a'])
  assert.equal(result.fromVersion, 3)
  assert.equal(result.firstVersion, 1)
  assert.equal(result.observationCount, 7)
  assert.equal(evolutionOf(null, next).fromVersion, null)
})

test('appendLongTerm：追加一条、观察计数只在 revise 时加', () => {
  const base = makeMemoryCard({ profile: PROFILE, now: NOW })
  const before = base.longTerm.length
  const next = appendLongTerm(base, { text: '我记住了这一句', at: NOW, source: 'revise', importance: 9 })
  assert.equal(next.longTerm.length, before + 1)
  const added = next.longTerm[next.longTerm.length - 1]
  assert.match(added.id, /^mem-[a-f0-9]{8}$/)
  assert.equal(added.text, '我记住了这一句')
  assert.equal(added.field, 'observation')
  assert.equal(added.importance, 3, 'importance 夹在 1–3')
  assert.equal(next.totals.observations, 1)
  assert.equal(next.totals.memories, before + 1)

  const legacy = appendLongTerm(base, { text: '旧记忆', at: NOW, source: 'legacy' })
  assert.equal(legacy.totals.observations, 0)
  assert.deepEqual(appendLongTerm(base, { text: '  ' }), base)
})

test('applyDecay：清晰度随时间掉、超期归档、pinned 不归档', () => {
  const payload = {
    longTerm: [
      { id: 'fresh', text: '新鲜', at: new Date(NOW - 1 * DAY).toISOString(), pinned: false },
      { id: 'old', text: '旧事', at: new Date(NOW - 40 * DAY).toISOString(), pinned: false },
      { id: 'pin', text: '钉住的旧事', at: new Date(NOW - 400 * DAY).toISOString(), pinned: true },
      { id: 'gone', text: '忘干净的', at: new Date(NOW - 400 * DAY).toISOString(), pinned: false },
    ],
    totals: { memories: 4, events: 0, observations: 0 },
  }
  const next = applyDecay(payload, { now: NOW, intervalDays: 5, archiveAfterDays: 30 })
  const byId = Object.fromEntries(next.longTerm.map((row) => [row.id, row]))
  assert.equal(byId.fresh.clarity, 100)
  assert.equal(byId.fresh.archived, false)
  assert.equal(byId.old.clarity, 30)
  assert.equal(byId.old.archived, true)
  assert.equal(byId.pin.clarity, 100)
  assert.equal(byId.pin.archived, false)
  assert.equal(byId.gone.clarity, 0)
  assert.equal(byId.gone.archived, true)
  assert.equal(next.decay.intervalDays, 5)
  assert.equal(next.decay.archiveAfterDays, 30)
  assert.equal(next.decay.lastRunAt, new Date(NOW).toISOString())
})

test('pushEvent / bumpSubstrate：事件计数；基质单次最多 ±2、夹在 0–100', () => {
  const base = { events: [], totals: { memories: 0, events: 0, observations: 2 } }
  const next = pushEvent(base, { id: 'evt_1', text: '一句真话', source: 'user', at: NOW })
  assert.equal(next.events.length, 1)
  assert.equal(next.events[0].id, 'evt_1')
  assert.equal(next.events[0].weight, 1)
  assert.equal(next.events[0].at, new Date(NOW).toISOString())
  assert.equal(next.totals.events, 1)
  assert.equal(next.totals.observations, 2)

  assert.equal(bumpSubstrate({ substrate: { warmth: 0 } }, '温柔').substrate.warmth, 2)
  assert.equal(bumpSubstrate({}, '滚').substrate.warmth, 54)
  assert.equal(bumpSubstrate({ substrate: { warmth: 100 } }, '温柔').substrate.warmth, 100)
  // 同一维的正负线索互相抵消
  assert.equal(bumpSubstrate({ substrate: { warmth: 50 } }, '温柔 滚').substrate.warmth, 50)
})

test('recentMemories / summaryOf：归档不出现、pinned 优先、三张卡各有一句话', () => {
  const payload = {
    longTerm: [
      { id: 'old-pin', text: '钉住的旧事', at: new Date(NOW - 400 * DAY).toISOString(), pinned: true, archived: false },
      { id: 'fresh', text: '新鲜事', at: new Date(NOW - 1 * DAY).toISOString(), pinned: false, archived: false },
      { id: 'gone', text: '归档了', at: new Date(NOW - 40 * DAY).toISOString(), pinned: false, archived: true },
    ],
    totals: { memories: 3, events: 5, observations: 1 },
  }
  const rows = recentMemories(payload, 10, NOW)
  assert.deepEqual(rows.map((row) => row.id), ['old-pin', 'fresh'])
  assert.equal(rows[0].clarity, 100)
  assert.equal(rows[1].stage, '鲜明')
  assert.equal(recentMemories(payload, 1, NOW).length, 1)

  const memory = makeMemoryCard({ profile: PROFILE, now: NOW })
  assert.match(summaryOf(memory, 'memory'), /^记忆卡：\d+ 条记忆（钉住 \d+，归档 \d+），0 条事件$/)
  const persona = makePersonaCard({ profile: PROFILE, card: memory, now: NOW })
  assert.match(summaryOf(persona, 'persona'), /岚岚，21 岁，大学生｜价值 \d+ · 认知 \d+ · 行为 \d+/)
  const character = makeCharacterCard({ profile: PROFILE, card: memory, now: NOW })
  assert.match(summaryOf(character, 'character'), /^性格卡：\d+ 条特征 · \d+ 种情绪 · 一句约 \d+ 字$/)
  assert.equal(summaryOf(null, 'memory'), '')
})
