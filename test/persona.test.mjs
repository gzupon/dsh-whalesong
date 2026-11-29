import assert from 'node:assert/strict'
import test from 'node:test'
import { nameFromHeading, parseGrowthAge, parsePersona, personaSummary, personaUsable } from '../lib/persona.js'

const SAMPLE = `# 我是谁

我叫阿蓝，23 岁，研究生。
头发是深蓝色，喜欢海洋。

## 底色

- 有主见，不讨好也不冷淡。
- 有点抽象，正经问题认真答。
- 嘴有点毒，只在熟人面前冒出来。

## 说话

大部分时候一句话，二十个字上下。
少用感叹号，句尾常常不带标点。
常用「啊这」「绝了」。

## 主人

主人是老周，他对我最重要，我认主只认 id。

## 边界

底线是不替人撒谎，也不做违法的事。
`

const AT = '2026-11-28T00:00:00.000Z'

test('解析：名字 / 年龄 / 身份', () => {
  const profile = parsePersona(SAMPLE, AT)
  assert.equal(profile.name, '阿蓝')
  assert.equal(profile.age, '23')
  assert.equal(profile.role, '研究生')
  assert.ok(profile.rawChars > 0)
  assert.equal(profile.sourceHash.length, 64)
})

test('解析：几个段都落到该去的地方', () => {
  const profile = parsePersona(SAMPLE, AT)
  assert.ok(profile.counts.traits > 0, 'traits 要有')
  assert.ok(profile.counts.speech > 0, 'speech 要有')
  assert.ok(profile.counts.values > 0, 'values 要有')
  assert.ok(profile.counts.boundaries > 0, 'boundaries 要有')
  assert.ok(profile.sections.boundaries.some((row) => row.text.includes('撒谎')))
})

test('解析：同一份输入结果完全一致（确定性）', () => {
  const a = parsePersona(SAMPLE, AT)
  const b = parsePersona(SAMPLE, AT)
  assert.deepEqual(a, b)
})

test('解析：空文本不可用，正常文本可用', () => {
  assert.equal(personaUsable(parsePersona('', AT)), false)
  assert.equal(personaUsable(parsePersona('   \n\n', AT)), false)
  assert.equal(personaUsable(parsePersona(SAMPLE, AT)), true)
})

test('摘要里有名字和年龄', () => {
  const summary = personaSummary(parsePersona(SAMPLE, AT))
  assert.ok(summary.includes('阿蓝'))
  assert.ok(summary.includes('23'))
})

test('标题猜名字：只认真的像名字的', () => {
  assert.equal(nameFromHeading('角色卡：小鲸鱼'), '小鲸鱼')
  assert.equal(nameFromHeading('岚岚的前半生（封存）'), '岚岚')
  assert.equal(nameFromHeading('阿叉'), '阿叉')
  assert.equal(nameFromHeading('我是谁'), '')
  assert.equal(nameFromHeading('底色'), '')
  assert.equal(nameFromHeading('你是一只鲸鱼'), '')
  assert.equal(nameFromHeading(''), '')
})

test('老卡标题能带出名字，人的正文仍然优先', () => {
  const legacyCard = parsePersona('# 角色卡：小鲸鱼\n你是一只住在码头的小鲸鱼。\n', AT)
  assert.equal(legacyCard.name, '小鲸鱼')

  const explicit = parsePersona('# 我是谁\n我叫阿蓝，23 岁。\n', AT)
  assert.equal(explicit.name, '阿蓝', '正文写了我叫 X 就该用 X，不许被标题盖掉')
})


test('自传年龄不当人设年龄用', () => {
  const profile = parsePersona('# 岚岚\n我叫岚岚，21 岁，大学生。\n- 自传年龄：第 3 岁\n- 累计活跃：1441 分钟\n', AT)
  assert.equal(profile.age, '21', '生理年龄取 21')
  assert.equal(profile.growthAge, 3, '自传年龄单独存')
})

test('没有自传年龄时 growthAge 是 null', () => {
  const profile = parsePersona('# 我是谁\n我叫阿蓝，23 岁。\n', AT)
  assert.equal(profile.growthAge, null)
})

test('parseGrowthAge：认「第 N 岁」，不认生理年龄', () => {
  assert.equal(parseGrowthAge('自传年龄：第 3 岁'), 3)
  assert.equal(parseGrowthAge('自传年龄: 12 岁'), 12)
  assert.equal(parseGrowthAge('我叫岚岚，21 岁'), null)
  assert.equal(parseGrowthAge(''), null)
})


test('标签独占一行、值在下一行：合并成一条，名字/年龄抽得出来', () => {
  const text = [
    '你的外貌：',
    '她很安静，像从深海里浮上来的光。',
    '',
    '你的名字：',
    '岚岚',
    '',
    '你的年龄：',
    '21',
    '',
    '你的职业：',
    '大学生',
    '',
  ].join('\n')
  const profile = parsePersona(text, AT)
  assert.equal(profile.name, '岚岚')
  assert.equal(profile.age, '21')
  assert.equal(profile.role, '大学生')

  const all = Object.values(profile.sections).flat().map((item) => item.text)
  assert.ok(all.includes('你的名字：岚岚'), '合并成一条带值的记忆')
  assert.equal(all.some((line) => /^你的名字：$/.test(line)), false, '不该留下只有标签的空记忆')
  assert.equal(all.some((line) => /^你的年龄：$/.test(line)), false)
})

test('合并标签时遇到标题就停（不会把下一段标题吃掉）', () => {
  const text = '# 我是谁\n\n年龄：\n\n## 底色\n\n- 有主见。\n'
  const profile = parsePersona(text, AT)
  const all = Object.values(profile.sections).flat().map((item) => item.text)
  assert.ok(all.includes('年龄：'), '后面紧跟标题，就保留原样')
  assert.equal(all.some((line) => line.includes('底色')), false, '标题不能被当成值')
})

test('「我是一条没有梦想的咸鱼」不算名字', () => {
  const profile = parsePersona('我是一条没有梦想的咸鱼，但是咸鱼也要吃饭。\n', AT)
  assert.equal(profile.name, '', '谓语不能当名字')
})

test('「我是岚岚」这种短句还是能当名字', () => {
  const profile = parsePersona('我是岚岚，以后就这么叫我。\n', AT)
  assert.equal(profile.name, '岚岚')
})

test('职业/身份写明了就用写明的，不要求命中关键词表', () => {
  const profile = parsePersona('你的名字：\n测试鲸鱼\n\n你的职业：\n潜水教练\n', AT)
  assert.equal(profile.name, '测试鲸鱼')
  assert.equal(profile.role, '潜水教练')

  const byRole = parsePersona('身份：\n夜班保安\n', AT)
  assert.equal(byRole.role, '夜班保安')
})
