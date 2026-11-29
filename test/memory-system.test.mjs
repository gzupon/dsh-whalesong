import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { FishMemory } from '../lib/engine.js'
import { AuditStream, describeSessionEvent, humanAgo } from '../lib/auditstream.js'
import { buildLayers, searchLayers } from '../lib/layers.js'
import { BEGIN, END, readBlock, renderBlock, writeBlock } from '../lib/agentsmd.js'
import { TopicZSet, extractTopics } from '../lib/topics.js'
import { VerbatimArchive } from '../lib/verbatim.js'

const AT = Date.parse('2026-11-29T00:00:00.000Z')
const SAMPLE = `# 我是谁
我叫阿蓝，23 岁，大学生。
## 底色
- 有主见，不讨好。
## 边界
底线是不替人撒谎。
## 说话
一句话二十个字上下。
`

function tmp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function engineAt(dir, config = {}) {
  const engine = new FishMemory({ stateDir: dir, config: { cycleMs: 0, ...config } })
  engine.bootstrap({ personaText: SAMPLE })
  return engine
}

function userEvent(text, extra = {}) {
  return {
    type: 'user/message',
    seq: 1,
    time: AT,
    data: { role: 'user', content: [{ type: 'text', text }] },
    ...extra,
  }
}

test('话题抽取：事务性词不进榜，重叠词只留一个', () => {
  const topics = extractTopics('好的，收到。记忆卡的分层结构要记得，记忆卡分层很重要。')
  assert.equal(topics.some((topic) => ['好的', '收到'].includes(topic)), false, '事务词要过滤')
  assert.ok(topics.length > 0)
  assert.ok(topics.some((topic) => topic.includes('记忆')), '要抓到真实话题')
  const overlapped = topics.filter((topic, index) => topics.some((other, otherIndex) => otherIndex !== index && other.includes(topic)))
  assert.equal(overlapped.length, 0, '不该同时出现子串和超串')
})

test('ZSET：ZINCRBY 累加、按分数排序、带关联事件', () => {
  const z = new TopicZSet({ key: 'hot', now: () => AT })
  z.zincrby('记忆分层', 2, { eventId: 'e1' })
  z.zincrby('记忆分层', 3, { eventId: 'e2' })
  z.zincrby('审计流', 1, { eventId: 'e3' })
  const top = z.zrevrange(0, 9)
  assert.equal(top[0].topic, '记忆分层')
  assert.equal(top[0].score, 5)
  assert.deepEqual(top[0].eventIds, ['e1', 'e2'])
  assert.equal(top[1].topic, '审计流')
})

test('ZSET：每个话题独立过期，续期会重置 TTL', () => {
  let now = AT
  const z = new TopicZSet({ key: 'hot', now: () => now, ttlMs: 1000 })
  z.zincrby('会过期的', 1, { ttlMs: 1000 })
  now = AT + 500
  z.zincrby('还在的', 1, { ttlMs: 60_000 })
  assert.equal(z.ttl('会过期的'), 500)
  now = AT + 2000
  assert.equal(z.ttl('会过期的'), -2, '过期了')
  const top = z.zrevrange(0, 9)
  assert.deepEqual(top.map((row) => row.topic), ['还在的'])
})

test('ZSET：落盘后能重新加载', () => {
  const dir = tmp('fish-zset-')
  const file = path.join(dir, 'topics.json')
  const first = new TopicZSet({ key: 'hot', file, now: () => AT })
  first.zincrby('持久化', 4, { eventId: 'e9' })
  const second = new TopicZSet({ key: 'hot', file, now: () => AT + 10 })
  const top = second.zrevrange(0, 3)
  assert.equal(top[0].topic, '持久化')
  assert.equal(top[0].score, 4)
})

test('逐字归档：写入、检索、统计', () => {
  const dir = tmp('fish-arc-')
  const archive = new VerbatimArchive({ root: dir, packId: 'p-test', now: () => AT, quotaBytes: 1024 * 1024 })
  archive.append({ sessionId: 's1', seq: 1, role: 'user', text: '我说过码头整点薯条这件事', at: new Date(AT).toISOString() })
  archive.append({ sessionId: 's1', seq: 2, role: 'assistant', text: '我回了一句关于薯条的话', at: new Date(AT + 1000).toISOString() })

  const hits = archive.search('薯条', { limit: 5 })
  assert.equal(hits.total, 2)
  assert.ok(hits.hits[0].text.includes('薯条'))

  const stats = archive.stats()
  assert.equal(stats.files, 1)
  assert.equal(stats.lines, 2)
  assert.ok(stats.bytes > 0)
  assert.equal(stats.sessions, 1)
  assert.ok(stats.dir.includes('p-test'))

  assert.equal(archive.search('不存在的词', { limit: 5 }).total, 0)
})

test('逐字归档：超配额时按最旧的段删', () => {
  const dir = tmp('fish-arc-quota-')
  const archive = new VerbatimArchive({ root: dir, packId: 'p-q', now: () => AT, quotaBytes: 400 })
  for (let day = 0; day < 5; day += 1) {
    archive.append({
      sessionId: `s${day}`,
      seq: day,
      role: 'user',
      text: 'x'.repeat(120),
      at: new Date(AT + day * 86_400_000).toISOString(),
    })
  }
  const stats = archive.stats()
  assert.ok(stats.bytes <= 400, `配额内，实际 ${stats.bytes}`)
  assert.ok(stats.files < 5, '应该删掉了一些旧段')
})

test('审计流：追加、读回、带「多久以前」', () => {
  const dir = tmp('fish-audit-')
  const stream = new AuditStream({ file: path.join(dir, 'AUDIT.log'), now: () => AT + 5000 })
  stream.append({ action: 'user', session: 's1', digest: '说了句话', at: new Date(AT).toISOString() })
  stream.append({ action: 'tool', tool: 'fish_status', digest: '查状态', at: new Date(AT + 4000).toISOString() })
  const tail = stream.tail(10)
  assert.equal(tail.length, 2)
  assert.equal(tail[1].action, 'tool')
  assert.equal(tail[1].agoText, '刚刚')
  assert.ok(stream.stats().bytes > 0)
  assert.equal(humanAgo(120_000), '2 分钟前')
})

test('session/event 翻译：认识动作、忽略无关事件', () => {
  assert.equal(describeSessionEvent({ type: 'user/message', data: { content: '你好' } }).action, 'user')
  assert.equal(describeSessionEvent({ type: 'tool/call', data: { name: 'fish_status', arguments: '{}' } }).action, 'tool')
  assert.equal(describeSessionEvent({ type: 'step/start', data: { turn: 1, step: 1 } }), null)
})

test('分层：L1 事实 / L2 近期 / L0 线索 各归各位', () => {
  const dir = tmp('fish-layers-')
  const engine = engineAt(dir)
  engine.ingestEvent({ source: 'user', text: '昨天在聊记忆分层的设计', now: AT })
  engine.ingestEvent({ source: 'user', text: '很久以前的事', now: AT - 30 * 86_400_000 })

  const layers = engine.layers()
  assert.ok(layers.L1.some((fact) => fact.id === 'fact-identity'))
  assert.ok(layers.L1.some((fact) => fact.source === 'pinned'), '钉住的记忆进 L1')
  assert.equal(layers.L2.length, 1, '只收 3 天内的事件')
  assert.ok(layers.L2[0].text.includes('记忆分层'))
  assert.ok(layers.L0.some((row) => row.kind === 'memory'))
  assert.equal(layers.L0.some((row) => layers.L1.some((fact) => fact.id === row.id)), false, 'L0 不和 L1 重复')
  assert.equal(layers.stats.L3.files, 0)
})

test('分层检索：只在 L0/L1/L2 里找，L3 走 verbatim', () => {
  const dir = tmp('fish-layer-search-')
  const engine = engineAt(dir)
  engine.ingestEvent({ source: 'user', text: '今天聊到了鲸鱼娘的名字', now: AT })
  const found = engine.recallLayers('鲸鱼娘', 5)
  assert.ok(found.hits.length > 0)
  assert.ok(found.hits.every((hit) => ['L0', 'L1', 'L2'].includes(hit.layer)))
  assert.equal(searchLayers({ L0: [], L1: [], L2: [] }, '鲸鱼娘').total, 0)
})

test('引擎：吃到 session/event 会同时写审计、逐字、记忆事件和话题', () => {
  const dir = tmp('fish-observe-')
  const engine = engineAt(dir)
  const result = engine.observeSessionEvent({
    event: userEvent('记忆分层决定了上下文有多大'),
    sessionId: 'sess-1',
    userText: '记忆分层决定了上下文有多大',
    rawText: '记忆分层决定了上下文有多大',
  })
  assert.equal(result.ingested, true)
  assert.equal(engine.recentEvents(10).total, 1)
  assert.ok(engine.auditTail(5).some((row) => row.action === 'user' && row.session === 'sess-1'))
  const archiveHits = engine.recallVerbatim('记忆分层')
  assert.equal(archiveHits.total, 1)
  const hot = engine.hotTopics(5)
  assert.equal(hot.top[0].topic, '记忆分层', '最长且不重叠的那个才该是第一名')
  assert.ok(hot.top[0].eventIds.length > 0, '话题要挂回事件 id')
})

test('引擎：ignorable 的过滤在 index.js 那一层（直调引擎仍会入库）', () => {
  const dir = tmp('fish-ignorable-')
  const engine = engineAt(dir)
  engine.observeSessionEvent({ event: userEvent('不该记的', { ignorable: true }), sessionId: 's', userText: '不该记的', rawText: '不该记的' })
  assert.equal(engine.recentEvents(10).total, 1, '引擎不做 ignorable 判断，别在这层假装它做了')
})

test('注入：分层段落都在，L3 正文一个字都不进', () => {
  const dir = tmp('fish-prompt-')
  const engine = engineAt(dir)
  engine.ingestEvent({ source: 'user', text: '最近在研究逐字回溯', now: AT })
  engine.observeSessionEvent({
    event: userEvent('这句进逐字归档'),
    sessionId: 's',
    userText: '这句进逐字归档',
    rawText: '这句进逐字归档',
  })
  const text = engine.promptText()
  assert.ok(text.includes('L1 · 事实'))
  assert.ok(text.includes('L2 · 近期'))
  assert.ok(text.includes('自传年龄'), '年龄行还在')
  assert.ok(!text.includes('这段是逐字原文'), '逐字正文不该出现')
  assert.ok(text.length <= Number(engine.config.injectMaxChars))
})

test('最高指令：渲染受字数限制，写盘只动标记之间', () => {
  const block = renderBlock({
    identity: '岚岚，21 岁，大学生',
    values: ['不替人撒谎', '先听完再回话'],
    topics: [{ topic: '记忆分层', score: 6 }],
    recent: ['tool fish_status', 'user 问了一句'],
    age: 2,
    maxChars: 420,
    now: AT,
  })
  assert.ok(block.startsWith(BEGIN))
  assert.ok(block.trimEnd().endsWith(END))
  assert.ok(block.length <= 420)

  const dir = tmp('fish-agents-')
  const file = path.join(dir, 'AGENTS.md')
  fs.writeFileSync(file, '# 项目说明\n\n原有内容不能动。\n', 'utf8')
  const first = writeBlock({ file, block, now: AT })
  assert.equal(first.ok, true)
  assert.equal(first.changed, true)
  assert.ok(first.backup && fs.existsSync(first.backup), '写前要备份')
  const after = fs.readFileSync(file, 'utf8')
  assert.ok(after.includes('原有内容不能动'))
  assert.ok(after.includes(BEGIN))
  assert.equal(readBlock(file), block)

  // 再写一次同样的内容：不该产生改动
  const second = writeBlock({ file, block, now: AT + 1000 })
  assert.equal(second.changed, false)

  // 换一段：只替换块，正文保留
  const next = renderBlock({ identity: '换了个人', age: 3, maxChars: 420, now: AT })
  writeBlock({ file, block: next, now: AT + 2000 })
  const final = fs.readFileSync(file, 'utf8')
  assert.ok(final.includes('原有内容不能动'))
  assert.ok(final.includes('换了个人'))
  assert.equal(final.includes('岚岚，21 岁'), false)
})

test('最高指令：引擎写进 AGENTS.md 用的是当前事实与热点', () => {
  const dir = tmp('fish-agents-engine-')
  const agentsFile = path.join(dir, 'AGENTS.md')
  const engine = new FishMemory({ stateDir: path.join(dir, 'pack'), config: { cycleMs: 0, agentsFile, agentsMaxChars: 600 } })
  engine.bootstrap({ personaText: SAMPLE })
  engine.ingestEvent({ source: 'user', text: '最近一直在想记忆分层怎么切' })
  const result = engine.writeAgents({})
  assert.equal(result.ok, true)
  const text = fs.readFileSync(agentsFile, 'utf8')
  assert.ok(text.includes('最高指令（鱼的记忆）'))
  assert.ok(text.includes('阿蓝'), '身份要写进去')
  assert.ok(engine.agentsSummary().hasBlock)
})

