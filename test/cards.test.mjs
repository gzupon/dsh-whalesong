import assert from 'node:assert/strict'
import test from 'node:test'
import { parsePersona } from '../lib/persona.js'
import { createMemoryCard } from '../lib/memory-card.js'
import { buildPersonaCard, diffPersonaCards, personaCardSummary } from '../lib/persona-card.js'
import { buildCharacterCard, characterCardSummary, diffCharacterCards, buildSpeech, inferSentenceLength } from '../lib/character-card.js'

const AT = '2026-11-28T00:00:00.000Z'
const SAMPLE = `# 我是谁
我叫阿蓝，23 岁，研究生。
## 底色
- 有主见，不讨好也不冷淡。
- 有点抽象，一本正经说怪话。
## 人味
- 会突然问你在干嘛。
- 不完美，会记错会改口。
## 说话
大部分时候一句话，二十个字上下。
少用感叹号，句尾常常不带标点。
一次回一两条，最多四条。
常用「啊这」「绝了」。
## 主人
主人是老周，他对我最重要。
## 边界
底线是不替人撒谎。
`

const profile = parsePersona(SAMPLE, AT)
const memory = createMemoryCard(profile, AT)

test('人格卡：四段都在', () => {
  const payload = buildPersonaCard({ profile, memory, memoryVersion: 1, observationIds: [] })
  assert.ok(payload.identity.summary.includes('阿蓝'))
  assert.ok(payload.identity.anchors.length > 0)
  assert.ok(Array.isArray(payload.values))
  assert.ok(Array.isArray(payload.cognition))
  assert.ok(Array.isArray(payload.behavior))
  assert.equal(payload.evolution.firstVersion, true)
  assert.ok(personaCardSummary(payload).length > 0)
})

test('人格卡：第二版能算出变化', () => {
  const first = buildPersonaCard({ profile, memory, memoryVersion: 1, observationIds: [] })
  const second = buildPersonaCard({
    profile,
    memory,
    prev: first,
    memoryVersion: 2,
    observationIds: ['obs-1'],
  })
  assert.equal(second.evolution.firstVersion, false)
  assert.ok(Array.isArray(second.evolution.added))
  assert.ok(Array.isArray(second.evolution.dropped))
  assert.equal(second.evolution.observationCount, 1)
  assert.equal(second.source.memoryVersion, 2)
})

test('人格卡差异：新增条目能被标出来', () => {
  const prev = { identity: { anchors: [] }, values: [], cognition: [], behavior: [] }
  const next = {
    identity: { anchors: [{ key: '名字', text: '阿蓝' }] },
    values: [{ key: '认主', text: '只认 id' }],
    cognition: [],
    behavior: [],
  }
  const diff = diffPersonaCards(prev, next)
  assert.equal(diff.firstVersion, false)
  assert.ok(diff.added.includes('values:认主'))
  assert.ok(diff.added.includes('identity:名字'))
})

test('性格卡：四段都在，句长认得出中文数字', () => {
  const personaCard = buildPersonaCard({ profile, memory, memoryVersion: 1 })
  const payload = buildCharacterCard({ profile, memory, personaCard, personaCardVersion: 1 })
  assert.ok(payload.traits.length > 0)
  assert.ok(payload.emotions.length > 0)
  assert.equal(payload.speech.sentenceLength, 20)
  assert.equal(payload.speech.maxParts, 4)
  assert.ok(payload.speech.catchphrases.includes('啊这'))
  assert.ok(payload.decisions.length > 0)
  assert.equal(payload.evolution.firstVersion, true)
  assert.ok(characterCardSummary(payload).length > 0)
})

test('句长推断：阿拉伯数字 / 中文 / 十以上', () => {
  assert.equal(inferSentenceLength('一句话 15 个字'), 15)
  assert.equal(inferSentenceLength('二十个字上下'), 20)
  assert.equal(inferSentenceLength('十四个字'), 14)
  assert.equal(inferSentenceLength('没有数字'), 20)
})

test('交流习惯：没有口头禅也不报错', () => {
  const speech = buildSpeech(parsePersona('我叫小 Q。\n我会说话。', AT))
  assert.equal(typeof speech.style, 'string')
  assert.deepEqual(speech.catchphrases, [])
  assert.ok(speech.sentenceLength > 0)
})

test('性格差异：跟上一版比得出新增', () => {
  const prev = { traits: [], emotions: [], decisions: [] }
  const next = { traits: [{ key: '主见' }], emotions: [], decisions: [{ key: '不撒谎' }] }
  const diff = diffCharacterCards(prev, next)
  assert.ok(diff.added.includes('traits:主见'))
  assert.ok(diff.added.includes('decisions:不撒谎'))
})
