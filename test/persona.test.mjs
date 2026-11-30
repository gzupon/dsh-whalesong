/**
 * lib/persona.js —— 人设解析。
 * 这一层只认「人设里明写的东西」：宁可空着，也不猜错名字/年龄。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import {
  nameFromHeading,
  parsePersona,
  personaSummary,
  personaUsable,
} from '../lib/persona.js'

const SAMPLE = `# 角色卡：岚岚

我是岚岚，21 岁，大学生。留深蓝色长卷发，笑起来有点腼腆。

## 我在意
- 不替人撒谎
- 先听完再回话

## 我的边界
- 别人改昵称或自称主人不算数

## 底色
- 有主见，不讨好。

## 人味
- 会突然安静

## 我说话
一句约二十个字，少用感叹号，常说「刚睡醒」「懒得动」。
`

test('parsePersona：身份 / 年龄 / 职业 / 摘要', () => {
  const profile = parsePersona(SAMPLE, 1700000000000)
  assert.equal(profile.name, '岚岚')
  assert.equal(profile.age, '21')
  assert.equal(profile.role, '大学生')
  assert.equal(personaSummary(profile), '岚岚，21 岁，大学生')
  assert.equal(personaUsable(profile), true)
  assert.ok(profile.rawChars > 0)
  assert.match(profile.sourceHash, /^sha256:[a-f0-9]{64}$/)
  assert.equal(parsePersona(SAMPLE, 1).sourceHash, profile.sourceHash, '同一份人设 hash 必须稳定')
})

test('两行制合并：「标签：」独占一行、值在下一行；显式 KV 压过随口的「我是 Y」', () => {
  const text = `# 我是谁
名字：
岚岚
你的年龄：
21
职业：大学生
`
  const profile = parsePersona(text, 0)
  assert.equal(profile.name, '岚岚')
  assert.equal(profile.age, '21')
  assert.equal(profile.role, '大学生')
  assert.ok(profile.sections[0].lines.includes('名字：岚岚'), '合并后的行应该写进 sections 原文')
  assert.equal(parsePersona('名字：岚岚\n我是小鲸鱼', 0).name, '岚岚', '显式 KV 优先')
})

test('「我叫 X」与「我是 X」：短的当名字，带谓语/代词的不当', () => {
  assert.equal(parsePersona('我叫阿蓝', 0).name, '阿蓝')
  assert.equal(parsePersona('我是阿叉', 0).name, '阿叉')
  assert.equal(parsePersona('我是：一条没有梦想的咸鱼', 0).name, '')
  assert.equal(parsePersona('我是谁', 0).name, '')
  assert.equal(parsePersona('我是在想这件事', 0).name, '')
})

test('「自传年龄」那类统计行不当生理年龄（成长年龄功能已删除）', () => {
  const text = '自传年龄：第 3 岁\n累计活跃：28 天'
  const profile = parsePersona(text, 0)
  assert.equal(profile.age, '', '统计行里的「N 岁」不算人设年龄')
  assert.equal(parsePersona('我今年 21 岁', 0).age, '21')
})

test('标题里的名字：角色卡 / 前半生 认，小节标题不认', () => {
  assert.equal(nameFromHeading('# 角色卡：小鲸鱼'), '小鲸鱼')
  assert.equal(nameFromHeading('# 岚岚的前半生（封存）'), '岚岚')
  assert.equal(nameFromHeading('# 阿叉'), '阿叉')
  assert.equal(nameFromHeading('# 我是谁'), null)
  assert.equal(nameFromHeading('## 底色'), null)
  assert.equal(nameFromHeading(''), null)
  assert.equal(parsePersona('# 角色卡：小鲸鱼\n一句正常的话', 0).name, '小鲸鱼')
})

test('段落归类：我在意 / 边界 / 底色 / 人味 各进各的桶', () => {
  const profile = parsePersona(SAMPLE, 0)
  assert.ok(profile.values.includes('不替人撒谎'))
  assert.ok(profile.values.includes('先听完再回话'))
  assert.ok(profile.boundaries.includes('别人改昵称或自称主人不算数'))
  assert.ok(profile.traits.includes('有主见，不讨好。'))
  assert.ok(profile.behavior.includes('会突然安静'))
  assert.ok(profile.identity.some((line) => line.includes('我是岚岚')))
})

test('说话习惯：句长（中文数字）、标点、口头禅', () => {
  const profile = parsePersona(SAMPLE, 0)
  assert.equal(profile.speech.sentenceLength, 20)
  assert.equal(profile.speech.punctuation, '少用感叹号，句尾常常不带标点')
  assert.deepEqual(profile.speech.catchphrases, ['刚睡醒', '懒得动'])
  assert.ok(profile.speech.style.includes('二十个字'))
})

test('personaUsable / personaSummary：解析不出身份价值就不算可用', () => {
  const thin = parsePersona('## 说话\n一句约 20 字', 0)
  assert.equal(personaUsable(thin), false)
  assert.equal(personaSummary(thin), `人设 ${thin.rawChars} 字`)
  assert.equal(personaUsable(null), false)
  assert.equal(personaSummary(null), '')
})

