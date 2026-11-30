/**
 * lib/agentsmd.js —— AGENTS.md 最高指令块。
 * 只碰两个标记之间的那一段；内容没变不落盘；超预算从尾部砍。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { BEGIN, END, readBlock, renderBlock, writeBlock } from '../lib/agentsmd.js'

const dirs = []
function tmp(prefix = 'fish-agents-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  dirs.push(dir)
  return dir
}
test.after(() => {
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true })
})

const NOW = 1700000000000
const render = (extra = {}) =>
  renderBlock({
    identity: '岚岚，21 岁，大学生',
    values: ['不替人撒谎', '先听完再回话'],
    topics: [{ topic: '量子计算', score: 3.5 }],
    recent: ['用户说 你好'],
    maxChars: 1200,
    now: NOW,
    ...extra,
  })

test('renderBlock：按「我是 → 我在意 → 最近在琢磨 → 最近做过」排版，末尾带 END', () => {
  const block = render()
  assert.ok(block.startsWith('## 最高指令（鱼的记忆）'))
  const order = ['- 我是：岚岚，21 岁，大学生', '- 我在意：不替人撒谎；先听完再回话', '- 最近在琢磨：量子计算(3.5)', '- 最近做过：用户说 你好']
  const positions = order.map((line) => block.indexOf(line))
  for (const position of positions) assert.ok(position > 0, '缺少某一行：' + order.join(' / '))
  assert.deepEqual([...positions].sort((a, b) => a - b), positions, '段落顺序不对')
  assert.ok(block.endsWith(END))
  assert.ok(block.includes('<!-- 更新于 2023-11-14T22:13:20.000Z -->'))
})

test('renderBlock：超字数从尾部砍，先砍最近做过、再砍话题、最后砍我在意', () => {
  const recentDropped = render({ maxChars: 140 })
  assert.equal(recentDropped.includes('最近做过'), false)
  assert.ok(recentDropped.includes('最近在琢磨'))
  assert.ok(recentDropped.length <= 140)
  assert.ok(recentDropped.endsWith(END))

  const topicsDropped = render({ maxChars: 120 })
  assert.equal(topicsDropped.includes('最近在琢磨'), false)
  assert.ok(topicsDropped.includes('我在意'))
  assert.ok(topicsDropped.length <= 120)

  const valuesDropped = render({ maxChars: 100 })
  assert.equal(valuesDropped.includes('我在意'), false)
  assert.ok(valuesDropped.includes('我是'))
  assert.ok(valuesDropped.length <= 100)
})

test('renderBlock：预算小到放不下也要保住标记并注明截断', () => {
  const block = render({ maxChars: 80 })
  assert.ok(block.length <= 80)
  assert.ok(block.includes('已按字数上限截断'))
  assert.ok(block.endsWith(END))
})

test('renderBlock：identity/values/topics/recent 的宽容输入', () => {
  const block = renderBlock({
    identity: { name: '岚岚', age: 21, role: '大学生' },
    values: ['a', '', 'b', 'c', 'd', 'e'],
    topics: ['裸话题', { topic: 'x', score: 2.04 }],
    recent: [{ text: '对象形式' }, { content: '另一个字段' }],
    now: NOW,
  })
  assert.ok(block.includes('- 我是：岚岚，21，大学生'))
  assert.ok(block.includes('我在意：a；b；c；d'), '价值观最多取前 4 条')
  assert.ok(block.includes('裸话题；x(2)'))
  assert.ok(block.includes('最近做过：对象形式；另一个字段'))
})

test('writeBlock：没有标记时整块追加，原文一个字不动，写前留备份', () => {
  const dir = tmp()
  const file = path.join(dir, 'AGENTS.md')
  fs.writeFileSync(file, 'existing preamble\n')
  const result = writeBlock({ file, block: render(), now: NOW })
  assert.equal(result.ok, true)
  assert.equal(result.changed, true)
  assert.ok(result.backup, '改文件前应该留 .bak-*')
  const text = fs.readFileSync(file, 'utf8')
  assert.ok(text.startsWith('existing preamble\n'))
  assert.ok(text.includes(BEGIN))
  assert.ok(text.trimEnd().endsWith(END))
  assert.ok(readBlock(file).includes('## 最高指令（鱼的记忆）'))
})

test('writeBlock：只改标记之间，标记外与其它小节一字不动；内容不变不写', () => {
  const dir = tmp()
  const file = path.join(dir, 'AGENTS.md')
  fs.writeFileSync(file, `头部说明\n\n${BEGIN}\n旧的块\n${END}\n\n尾部小节\n`)
  const first = writeBlock({ file, block: render(), now: NOW })
  assert.equal(first.changed, true)
  const afterFirst = fs.readFileSync(file, 'utf8')
  assert.ok(afterFirst.startsWith('头部说明\n\n'))
  assert.ok(afterFirst.endsWith('\n\n尾部小节\n'))
  assert.equal(afterFirst.includes('旧的块'), false)

  const again = writeBlock({ file, block: render(), now: NOW })
  assert.deepEqual(again, { ok: true, changed: false, file, bytes: Buffer.byteLength(afterFirst, 'utf8'), backup: null })
  assert.equal(fs.readFileSync(file, 'utf8'), afterFirst)

  const changed = writeBlock({ file, block: render({ identity: '岚岚二号' }), now: NOW })
  assert.equal(changed.changed, true)
  const afterSecond = fs.readFileSync(file, 'utf8')
  assert.ok(afterSecond.startsWith('头部说明\n\n'))
  assert.ok(afterSecond.endsWith('\n\n尾部小节\n'))
  assert.ok(afterSecond.includes('岚岚二号'))
  assert.equal(afterSecond.includes('岚岚，21 岁，大学生'), false)

  // block 里自带 BEGIN/END 时先剥掉，文件里永远只有一对
  const whole = `${BEGIN}\n## 自定义\n\n- 我是：岚岚\n${END}`
  assert.equal(writeBlock({ file, block: whole, now: NOW }).ok, true)
  const text = fs.readFileSync(file, 'utf8')
  assert.equal(text.split('fish-memory:begin').length - 1, 1)
  assert.equal(text.split('fish-memory:end').length - 1, 1)
  assert.ok(text.includes('## 自定义'))
  assert.ok(text.startsWith('头部说明\n\n'), '标记外的正文仍不应被改')
})

test('writeBlock / readBlock：空块、无路径、无标记各自的返回', () => {
  const dir = tmp()
  const file = path.join(dir, 'AGENTS.md')
  assert.equal(writeBlock({ file, block: '   ' }).reason, 'empty-block')
  assert.equal(writeBlock({}).reason, 'no-file')
  assert.equal(readBlock(path.join(dir, 'missing.md')), null)
  assert.equal(readBlock(file), null)
  fs.writeFileSync(file, '没有标记的一段\n')
  assert.equal(readBlock(file), null)
  fs.writeFileSync(file, `${BEGIN}\n\n内容\n\n${END}`)
  assert.equal(readBlock(file), '内容')
})
