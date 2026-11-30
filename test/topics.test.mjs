/**
 * lib/topics.js —— 本地话题 ZSET。
 * 抽词是启发式，不追求「分得对」，只要求：同一段文字每次结果一样、口水词进不来。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { TRANSACTION_WORDS, createTopics, extractTopics } from '../lib/topics.js'

const dirs = []
function tmp(prefix = 'fish-topics-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  dirs.push(dir)
  return dir
}
test.after(() => {
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true })
})

const topicsOf = (text) => extractTopics(text).map((row) => row.topic)

test('TRANSACTION_WORDS：至少含契约点名的口水词', () => {
  for (const word of ['收到', '好的', '谢谢', '嗯嗯', '在吗', '哈哈', '转发', '打卡']) {
    assert.ok(TRANSACTION_WORDS.includes(word), `缺少事务词 ${word}`)
  }
})

test('extractTopics：抽中文词块、score 就是 weight、同一段内去重', () => {
  assert.deepEqual(extractTopics('量子计算', 2), [{ topic: '量子计算', score: 2 }])
  assert.deepEqual(extractTopics('量子计算 量子计算', 2), [{ topic: '量子计算', score: 2 }], '同一段内同词只算一次')
  assert.deepEqual(extractTopics('量子计算', 3), extractTopics('量子计算', 3))
  assert.deepEqual(extractTopics('   ', 1), [])
})

test('extractTopics：纯事务词/纯数字/纯标点不冒成话题', () => {
  assert.deepEqual(extractTopics('收到，好的，谢谢，嗯嗯'), [])
  assert.deepEqual(extractTopics('哈哈 在吗'), [])
  assert.deepEqual(extractTopics('12345 67890'), [])
  assert.deepEqual(extractTopics('！！！？？？……'), [])
})

test('extractTopics：#话题 整块保留，ASCII 词转小写且 ≥3 字符', () => {
  const topics = extractTopics('#量子计算 真有意思，Redis 也好用').map((row) => row.topic)
  assert.ok(topics.includes('#量子计算'))
  assert.ok(topics.includes('redis'))
  assert.equal(topics.includes('量子计算'), false, '#话题 的字面不该再抽一遍')
  assert.equal(topics.includes('Re'), false)
})

test('bump / top / ttl：分数累加、按分排序、TTL 是剩下的毫秒数，过期即消失', () => {
  const topics = createTopics({ now: () => 1000, ttlMs: 60000 })
  topics.bump([
    { id: 'e1', text: '量子计算', weight: 2 },
    { id: 'e2', text: '量子计算', weight: 3 },
  ])
  const top = topics.top(5)
  assert.equal(top.length, 1)
  assert.equal(top[0].topic, '量子计算')
  assert.equal(top[0].score, 5)
  assert.equal(top[0].expireAt, 61000)
  assert.equal(topics.ttl('量子计算'), 60000)
  assert.equal(topics.ttl('不存在的话题'), 0)

  topics.bump([{ id: 'e3', text: '量子计算', weight: 1 }])
  assert.equal(topics.top(5)[0].score, 6)
  assert.deepEqual(topics.overview(5), { top: [{ topic: '量子计算', score: 6 }], total: 1 })

  let clock = 1000
  const expiring = createTopics({ now: () => clock, ttlMs: 1000 })
  expiring.bump([{ id: 'e1', text: '量子计算', weight: 1 }])
  clock = 2500
  assert.deepEqual(expiring.top(5), [])
  assert.equal(expiring.overview(5).total, 0)
  assert.equal(expiring.ttl('量子计算'), 0)
})

test('maxPerEvent：每个话题只留最近 N 个事件 id（FIFO），重复 id 不重复记', () => {
  const file = path.join(tmp(), 'topics.json')
  const topics = createTopics({ file, now: () => 1000, maxPerEvent: 3 })
  for (let index = 1; index <= 5; index += 1) topics.bump([{ id: `e${index}`, text: '量子计算', weight: 1 }])
  topics.bump([{ id: 'e5', text: '量子计算', weight: 1 }])
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.deepEqual(saved.members['量子计算'].events, ['e3', 'e4', 'e5'])
})

test('remove / save / load：删话题、落盘后再起一个实例还能读回', () => {
  const file = path.join(tmp(), 'topics.json')
  const topics = createTopics({ file, now: () => 1000, ttlMs: 60000 })
  topics.bump([
    { id: 'e1', text: '量子计算', weight: 2 },
    { id: 'e2', text: '猫的睡姿', weight: 1 },
  ])
  topics.remove('猫的睡姿')
  assert.deepEqual(topics.top(5).map((row) => row.topic), ['量子计算'])

  const reopened = createTopics({ file, now: () => 1000, ttlMs: 60000 })
  assert.equal(reopened.top(5)[0].topic, '量子计算')
  assert.equal(reopened.top(5)[0].score, 2)
  assert.deepEqual(reopened.overview(5).top, [{ topic: '量子计算', score: 2 }])
})
