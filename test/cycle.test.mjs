import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { FishMemory } from '../lib/engine.js'

const SAMPLE = `# 我是谁
我叫阿蓝，23 岁，研究生。
## 底色
- 有主见，不讨好也不冷淡。
- 有点抽象，会一本正经说怪话。
## 人味
- 会突然问你在干嘛。
- 不完美，会记错会改口。
## 说话
大部分时候一句话，二十个字上下。
少用感叹号，句尾常常不带标点。
## 主人
主人是老周，他对我最重要。
## 边界
底线是不替人撒谎。
`

function fresh() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fish-'))
  const engine = new FishMemory({ stateDir: dir, config: { cycleMs: 0, personaSeed: SAMPLE } })
  return { dir, engine }
}

test('闭环：人设 → 三张卡各封一版，链对得上', () => {
  const { engine } = fresh()
  const result = engine.bootstrap()
  assert.equal(result.ok, true)
  assert.match(result.cards.memory.hash, /^[0-9a-f]{64}$/)
  const verify = engine.verify()
  assert.equal(verify.ok, true)
  assert.equal(verify.chains.memory.count, 1)
  assert.equal(verify.chains.persona.count, 1)
  assert.equal(verify.chains.character.count, 1)
})

test('闭环：已经封过就不能拿人设重造', () => {
  const { engine } = fresh()
  engine.bootstrap()
  const again = engine.bootstrap()
  assert.equal(again.ok, false)
  assert.equal(again.reason, 'already-sealed')
})

test('一轮 cycle：事件 → 接单 → 写回 → 三张卡各 +1 版', () => {
  const { engine } = fresh()
  engine.bootstrap()
  engine.ingestEvent({ source: 'user', kind: 'message', text: '今天有点累，但还是把活干完了。', isOwner: true })

  const evaluated = engine.evaluate()
  assert.equal(evaluated.ok, true)
  assert.equal(evaluated.decision, 'accept')

  const pending = engine.pendingBrief()
  assert.ok(pending && pending.brief.memories.length > 0, '简报里要有记忆前 N 条')
  assert.ok(pending.brief.events.length > 0, '简报里要有事件')

  const evidence = [pending.brief.memories[0].id]
  const before = engine.status().cards
  const revised = engine.revise({ text: '我有点累，但把活干完这件事让我踏实了一点。', evidence })
  assert.equal(revised.ok, true)
  assert.equal(revised.versions.memory, 2)
  assert.equal(revised.versions.persona, 2)
  assert.equal(revised.versions.character, 2)
  assert.equal(engine.status().cards.memory.version, before.memory.version + 1)
  assert.equal(engine.verify().ok, true)
  assert.equal(engine.pendingBrief(), null)
})

test('观察不合格就拒绝：太长 / 不是第一人称 / 缺证据', () => {
  const { engine } = fresh()
  engine.bootstrap()
  engine.ingestEvent({ source: 'user', text: '随便说一句', isOwner: true })
  engine.evaluate()
  const evidence = [engine.pendingBrief().brief.memories[0].id]

  const tooLong = engine.revise({ text: '我' + '很'.repeat(120), evidence })
  assert.equal(tooLong.ok, false)
  assert.equal(tooLong.reason, 'too-long')

  const notFirstPerson = engine.revise({ text: '这件事值得记一下。', evidence })
  assert.equal(notFirstPerson.ok, false)
  assert.equal(notFirstPerson.reason, 'not-first-person')

  const noEvidence = engine.revise({ text: '我记住了这件事。', evidence: [] })
  assert.equal(noEvidence.ok, false)
  assert.equal(noEvidence.reason, 'evidence-required')

  const fakeEvidence = engine.revise({ text: '我记住了这件事。', evidence: ['mem-不存在'] })
  assert.equal(fakeEvidence.ok, false)
  assert.equal(fakeEvidence.reason, 'evidence-required')
})

test('没有模型时兜底也能闭一轮', () => {
  const { engine } = fresh()
  engine.bootstrap()
  engine.ingestEvent({ source: 'timer', text: '过去了 12 小时', isOwner: false })
  engine.evaluate()
  const done = engine.autoComplete({ force: true })
  assert.equal(done.ok, true)
  assert.ok(done.observation.chars > 0 && done.observation.chars <= 100)
  assert.equal(engine.verify().ok, true)
})

test('提示词注入：有封存段，死档就空', () => {
  const { engine } = fresh()
  engine.bootstrap()
  const text = engine.promptText()
  assert.ok(text.includes('鱼的记忆'))
  assert.ok(text.includes('我'))
  assert.ok(/只读|封存/.test(text))
})

test('手改卡片 → 死档：不再注入，拒绝写入，原文件不被覆盖', () => {
  const { dir, engine } = fresh()
  engine.bootstrap()
  const file = path.join(dir, 'cards', 'memory.versions.json')
  const list = JSON.parse(fs.readFileSync(file, 'utf8'))
  const originalText = list[0].payload.longTerm[0].text
  list[0].payload.longTerm[0].text = '被人手改过的记忆'
  fs.writeFileSync(file, JSON.stringify(list, null, 2))

  const reopened = new FishMemory({ stateDir: dir, config: { cycleMs: 0 } })
  reopened.load()
  assert.ok(reopened.dead, '应该判死档')
  assert.equal(reopened.dead.kind, 'memory')
  assert.equal(reopened.dead.verdict, '死档')
  assert.equal(reopened.promptText(), '')
  const refused = reopened.revise({ text: '我想再写一条。', evidence: [] })
  assert.equal(refused.ok, false)
  assert.equal(refused.reason, 'dead-file')
  assert.equal(reopened.verify().ok, false)

  const onDisk = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.equal(onDisk[0].payload.longTerm[0].text, '被人手改过的记忆', '原文件不被覆盖，只标记')
  assert.notEqual(onDisk[0].payload.longTerm[0].text, originalText)
})

test('策略改了版本 +1，冷却期挡住第二次接单', () => {
  const { engine } = fresh()
  engine.bootstrap()
  engine.ingestEvent({ source: 'user', text: '第一件事', isOwner: true })
  assert.equal(engine.evaluate().decision, 'accept')
  const evidence = [engine.pendingBrief().brief.memories[0].id]
  engine.revise({ text: '我把第一件事记下了。', evidence })

  engine.ingestEvent({ source: 'user', text: '第二件事', isOwner: true })
  const blocked = engine.evaluate()
  assert.equal(blocked.decision, 'ignore')
  assert.equal(blocked.reason, 'cooldown')

  const patched = engine.updatePolicy({ rules: { cooldownMs: 0 } })
  assert.equal(patched.ok, true)
  assert.equal(patched.policy.version, 2)
  const after = engine.evaluate()
  assert.equal(after.decision, 'accept')
})

test('页面状态：只读、有版本、有审计', () => {
  const { engine } = fresh()
  engine.bootstrap()
  const status = engine.status()
  assert.equal(status.mode, 'read-only')
  assert.equal(status.initialized, true)
  assert.equal(status.dead, null)
  assert.equal(status.persona.summary.includes('阿蓝'), true)
  assert.ok(status.memory.stats.memories > 0)
  assert.ok(status.memory.substrate.length === 6)
  assert.ok(Array.isArray(status.audit))
  assert.ok(status.audit.length > 0)
  assert.equal(status.policy.version, 1)
})

test('版本清单与单版读取', () => {
  const { engine } = fresh()
  engine.bootstrap()
  const rows = engine.cardVersions('memory')
  assert.equal(rows.length, 1)
  assert.equal(rows[0].ok, true)
  const card = engine.cardAt('memory', 1)
  assert.equal(card.kind, 'memory')
  assert.equal(engine.cardAt('persona', 99), null)
  assert.equal(engine.cardVersions('不存在'), null)
})

test('检索：能按字面找回记忆', () => {
  const { engine } = fresh()
  engine.bootstrap()
  const hits = engine.recall('撒谎', 3)
  assert.ok(hits.hits.length > 0)
})

test('成长年龄：接着旧自传年龄长，每完成一轮 +1', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fish-age-'))
  const seed = '# 岚岚\n我叫岚岚，21 岁，大学生。\n## 自传\n自传年龄：第 3 岁\n'
  const engine = new FishMemory({ stateDir: dir, config: { cycleMs: 0 } })
  engine.bootstrap({ personaText: seed })

  assert.equal(engine.status().cycle.age, 3, '建卡时接着旧自传年龄')
  assert.ok(engine.promptText().includes('自传年龄：第 3 岁'))
  assert.ok(engine.status().persona.summary.includes('21'), '人设生理年龄还是 21')

  engine.ingestEvent({ source: 'user', text: '今天干了点活', isOwner: true })
  engine.evaluate()
  engine.revise({ text: '我把今天这点活记下了。', evidence: [engine.pendingBrief().brief.memories[0].id] })
  assert.equal(engine.status().cycle.age, 4)
  assert.ok(engine.promptText().includes('自传年龄：第 4 岁'))

  engine.updatePolicy({ rules: { cooldownMs: 0 } })
  engine.ingestEvent({ source: 'user', text: '又干了一点', isOwner: true })
  engine.evaluate()
  engine.revise({ text: '我又把这点活记下了。', evidence: [engine.pendingBrief().brief.memories[0].id] })
  assert.equal(engine.status().cycle.age, 5)
  assert.equal(engine.verify().ok, true)
})

test('成长年龄：没有自传年龄就从第 1 岁开始；导入不算一轮', () => {
  const { engine } = fresh()
  engine.bootstrap()
  assert.equal(engine.status().cycle.age, 1)

  const imported = engine.importLegacyMemories({
    records: [{ id: 'x1', text: '一条旧记忆', at: new Date(Date.now() - 86400000).toISOString() }],
  })
  assert.equal(imported.ok, true)
  assert.equal(engine.status().cycle.age, 1, '导入不是成长循环，不该涨年龄')
})

test('第二轮会新建单并登记（复用只认还开着的单）', () => {
  const { engine } = fresh()
  engine.bootstrap()
  engine.ingestEvent({ source: 'user', text: '第一句', isOwner: true })
  const first = engine.evaluate()
  assert.equal(first.ok, true)
  engine.revise({ text: '我记下了第一句。', evidence: [engine.pendingBrief().brief.memories[0].id] })

  // 事件日志里第一句还在，第二轮接单时 eventIds 会包含它：
  // 必须认出「旧单已结束」→ 新建单并落盘，不能挂在 -1 位置上。
  engine.updatePolicy({ rules: { cooldownMs: 0 } })
  engine.ingestEvent({ source: 'user', text: '第二句', isOwner: true })
  const second = engine.evaluate()
  assert.equal(second.ok, true)
  assert.notEqual(second.ticketId, first.ticketId)

  const done = engine.revise({ text: '我又记下了第二句。', evidence: [engine.pendingBrief().brief.memories[0].id] })
  assert.equal(done.ok, true, '新单要落了盘，revise 才找得到')
  assert.equal(done.versions.memory, 3)
  assert.equal(engine.status().tickets.total, 2)
})
