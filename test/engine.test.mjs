/**
 * lib/engine.js —— 单包引擎（装配 + 循环 + 卡操作）。
 * 这里跑的是「建包 → 注入 → evaluate → revise → 写回 → 校验」的完整链路，
 * 时间全部冻结，断言只落在结构和版本号上。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { FishMemory } from '../lib/engine.js'
import { createPackStore } from '../lib/packs.js'
import * as store from '../lib/store.js'

const dirs = []
function tmp(prefix = 'fish-engine-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  dirs.push(dir)
  return dir
}
test.after(() => {
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true })
})

const NOW = 1700000000000
const HOUR = 60 * 60 * 1000
const AT = new Date(NOW).toISOString()

const PERSONA = `# 角色卡：岚岚

我是岚岚，21 岁，大学生。

## 我在意
- 不替人撒谎
- 先听完再回话

## 我说话
一句约 20 字，句尾常常不带标点，常说「刚睡醒」。
`

/** 建包 + 引擎（卡已封好，等价于客户端建包后的状态）。 */
function setup(config = {}) {
  const dir = tmp()
  const packs = createPackStore({ stateDir: dir, now: () => NOW })
  packs.ensure()
  const created = packs.create({ name: '岚岚', personaText: PERSONA })
  const engine = new FishMemory({ stateDir: dir, config: { cycleMs: 0, ...config }, now: () => NOW })
  engine.load()
  return { dir, packs, created, engine }
}

/** 造一个只有 pack.json / active.json、还没封卡的「空包」。 */
function emptyPack() {
  const dir = tmp()
  const packId = 'p-boot1'
  const paths = store.packPaths(dir, packId)
  store.ensureDir(paths.root)
  store.writeJson(store.rootPaths(dir).active, { schema: 'fish-memory/active@1', active: packId, updatedAt: AT })
  store.writeJson(paths.pack, { schema: 'fish-memory/pack@1', id: packId, name: '空包', createdAt: AT, status: 'idle' })
  return { dir, paths, packId }
}

test('bootstrap：空包建三卡 v1、校验通过；重复 bootstrap 拒绝', () => {
  const { dir, paths, packId } = emptyPack()
  const engine = new FishMemory({ stateDir: dir, config: { cycleMs: 0 }, now: () => NOW })
  engine.load()
  assert.equal(engine.packId, packId)
  assert.equal(engine.cards.memory, null)
  assert.equal(engine.revise({ text: '我记下了', evidence: ['x'] }).reason, 'not-initialized')
  assert.equal(engine.evaluate().reason, 'not-initialized')

  const booted = engine.bootstrap({ personaText: PERSONA })
  assert.equal(booted.ok, true)
  assert.deepEqual(booted.versions, { memory: 1, persona: 1, character: 1 })
  assert.deepEqual(Object.keys(booted.cards), ['memory', 'persona', 'character'])
  for (const kind of ['memory', 'persona', 'character']) {
    assert.equal(engine.cards[kind].version, 1)
    assert.equal(engine.cards[kind].prev, null)
    assert.equal(store.readJson(paths.versions(kind)).length, 1)
  }
  assert.equal(engine.verify().ok, true)
  assert.equal(store.readText(paths.input).trim(), PERSONA.trim())
  assert.equal(engine.bootstrap({ personaText: PERSONA }).reason, 'already-sealed')
})

test('load：没有 active 指针时写入统一返回 no-pack，读接口给空结构', () => {
  const dir = tmp()
  const engine = new FishMemory({ stateDir: dir, config: { cycleMs: 0 }, now: () => NOW })
  engine.load()
  assert.equal(engine.paths, null)
  assert.equal(engine.promptText(), '')
  assert.equal(engine.ingestEvent({ text: '一句话' }).reason, 'no-pack')
  assert.equal(engine.evaluate().reason, 'no-pack')
  assert.equal(engine.revise({ text: '我记下了', evidence: ['x'] }).reason, 'no-pack')
  assert.equal(engine.status().initialized, false)
  assert.equal(engine.verify().ok, false)
})

test('promptText：分层标题与身份都进提示词，预算小就少给层', () => {
  const { engine } = setup()
  engine.ingestEvent({ source: 'user', text: '今天说了一句实话', isOwner: true })
  const prompt = engine.promptText()
  assert.ok(prompt.startsWith('【鱼的记忆 · 封存核心】'))
  assert.ok(prompt.includes('我是：岚岚，21 岁，大学生'))
  assert.ok(prompt.includes('L1 · 事实（常驻）'))
  assert.ok(prompt.includes('L2 · 近期 3 天'))
  assert.ok(prompt.includes('- [') && prompt.includes('今天说了一句实话'))

  const { dir } = setup()
  const tight = new FishMemory({ stateDir: dir, config: { cycleMs: 0, injectMaxChars: 80 }, now: () => NOW })
  tight.load()
  const shortPrompt = tight.promptText()
  assert.equal(shortPrompt.split('\n').length, 2, '80 字预算只够标题两行')
  assert.equal(shortPrompt.includes('我是：岚岚'), false)
  assert.equal(shortPrompt.includes('L1 · 事实'), false)
})

test('ingestEvent：写 events.jsonl、更新 lastEventAt；空文本与死档拒绝', () => {
  const { engine, dir, created } = setup()
  const result = engine.ingestEvent({ source: 'user', text: '今天说了一句实话', isOwner: true })
  assert.equal(result.ok, true)
  assert.match(result.event.id, /^evt_/)
  assert.equal(result.event.at, AT)
  assert.equal(result.event.isOwner, true)
  assert.equal(result.event.type, 'user')

  const paths = store.packPaths(dir, created.id)
  const rows = store.readJsonl(paths.events).rows
  assert.equal(rows.length, 1)
  assert.equal(rows[0].text, '今天说了一句实话')
  assert.equal(store.readJson(paths.state).lastEventAt, AT)
  assert.deepEqual(engine.ingestEvent({ text: '   ' }), { ok: false, reason: 'empty' })

  store.writeJson(paths.dead, { dead: true })
  const dead = new FishMemory({ stateDir: dir, config: { cycleMs: 0 }, now: () => NOW })
  dead.load()
  assert.equal(dead.dead.dead, true)
  assert.equal(dead.ingestEvent({ text: '一句话' }).reason, 'dead-file')
  assert.equal(dead.evaluate().reason, 'dead-file')
  assert.equal(dead.revise({ text: '我记下了', evidence: ['x'] }).reason, 'dead-file')
  assert.ok(dead.verify().ok === true, '死档是状态标记，不是链坏了')
})

test('observeSessionEvent：user/message 正文写进事件池与 L3 档案', () => {
  const { engine, dir, created } = setup()
  const event = {
    type: 'user/message',
    time: NOW,
    data: { role: 'user', content: [{ type: 'text', text: '今天我说了一句实话' }, { type: 'image' }, { type: 'text', text: '，还笑了一下' }] },
  }
  const result = engine.observeSessionEvent({ event, sessionId: 'sess-1' })
  assert.equal(result.ok, true)
  assert.equal(result.event.text, '今天我说了一句实话，还笑了一下')
  assert.equal(result.event.source, 'user')
  assert.equal(result.event.isOwner, true)

  const paths = store.packPaths(dir, created.id)
  const rows = store.readJsonl(paths.events).rows
  assert.equal(rows.length, 1)
  assert.equal(rows[0].text, '今天我说了一句实话，还笑了一下')

  const archiveFile = path.join(paths.root, 'archive', created.id, 'verbatim', '2023-11-14-sess-1.jsonl')
  const archiveRows = store.readJsonl(archiveFile).rows
  assert.equal(archiveRows.length, 1)
  assert.equal(archiveRows[0].role, 'user')
  assert.equal(archiveRows[0].sessionId, 'sess-1')
  assert.equal(archiveRows[0].text, '今天我说了一句实话，还笑了一下')
  assert.equal(archiveRows[0].at, AT)

  const recalled = engine.recallVerbatim({ query: '实话', limit: 5 })
  assert.equal(recalled.ok, true)
  assert.equal(recalled.hits.length, 1)
  assert.match(recalled.hits[0].file, /verbatim/)
})

test('observeSessionEvent：ignorable 事件与框架注入被跳过，事件池不涨、审计留 skipped', () => {
  const { engine, dir, created } = setup()
  const ok = engine.observeSessionEvent({
    event: { type: 'user/message', time: NOW, data: { content: [{ type: 'text', text: '一句正常的话' }] } },
    sessionId: 'sess-1',
  })
  assert.equal(ok.ok, true)
  const paths = store.packPaths(dir, created.id)
  assert.equal(store.readJsonl(paths.events).rows.length, 1)

  const ignorable = engine.observeSessionEvent({
    event: {
      type: 'user/message',
      time: NOW,
      ignorable: true,
      data: { content: [{ type: 'text', text: '这条不该进事件池' }] },
    },
    sessionId: 'sess-1',
  })
  const framework = engine.observeSessionEvent({
    event: {
      type: 'user/message',
      time: NOW,
      data: { content: [{ type: 'text', text: '<system-reminder>框架注入的一段话</system-reminder>' }] },
    },
    sessionId: 'sess-1',
  })
  assert.deepEqual(ignorable, { ok: false, reason: 'ignored' }, 'ignorable 事件应丢弃')
  assert.deepEqual(framework, { ok: false, reason: 'ignored' }, '框架注入文本应丢弃')

  assert.equal(store.readJsonl(paths.events).rows.length, 1, '被跳过的事件不能进池子')
  const skipped = engine.auditTail(50).filter((row) => row.skipped === true)
  assert.equal(skipped.length, 2)
  assert.ok(skipped.every((row) => row.action === 'user/message'))
})

test('evaluate：无事件 no-events；有事件开 running 工单；同事件复用', () => {
  const { engine } = setup()
  assert.deepEqual(engine.evaluate(), { ok: true, accepted: false, reason: 'no-events' })

  const event = engine.ingestEvent({ source: 'user', text: '一句真话', isOwner: true }).event
  const first = engine.evaluate()
  assert.equal(first.ok, true)
  assert.equal(first.accepted, true)
  assert.equal(first.ticket.status, 'running')
  assert.equal(first.ticket.assignment.executor, 'executor:fish-memory')
  assert.deepEqual(first.ticket.events, [event.id])
  assert.equal(first.ticket.mandate.strength, 'explicit')
  assert.equal(engine.tickets.length, 1)

  const again = engine.evaluate()
  assert.equal(again.reused, true)
  assert.equal(again.ticket.id, first.ticket.id)
  assert.equal(engine.tickets.length, 1)

  // 闸门的拒绝原因原样透传
  engine.updatePolicy({ enabled: false })
  assert.equal(engine.evaluate().reason, 'disabled')
  engine.updatePolicy({ enabled: true, distillMinEvents: 5 })
  assert.equal(engine.evaluate().reason, 'below-min')
  engine.updatePolicy({ enabled: true, distillMinEvents: 1 })
  assert.equal(engine.evaluate().accepted, true)
})

test('revise：四种拒绝原因（不以我开头 / 超长 / 无证据 / 未知证据）', () => {
  const { engine } = setup()
  const event = engine.ingestEvent({ source: 'user', text: '一句真话', isOwner: true }).event
  assert.deepEqual(engine.revise({ text: '今天记一句', evidence: [event.id] }), { ok: false, reason: 'not-first-person' })
  assert.deepEqual(engine.revise({ text: '我' + '很'.repeat(120), evidence: [event.id] }), { ok: false, reason: 'too-long' })
  assert.deepEqual(engine.revise({ text: '我记下了', evidence: [] }), { ok: false, reason: 'no-evidence' })
  const unknown = engine.revise({ text: '我记下了', evidence: ['nope'] })
  assert.equal(unknown.reason, 'unknown-evidence')
  assert.deepEqual(unknown.unknown, ['nope'])
  assert.deepEqual(engine.revise({ text: '   ', evidence: [event.id] }), { ok: false, reason: 'empty' })
})

test('revise：三卡各 +1、观察落 memories.jsonl、工单闭环、state 计数', () => {
  const { engine, dir, created } = setup()
  const event = engine.ingestEvent({ source: 'user', text: '今天说了一句实话', isOwner: true }).event
  const evaluated = engine.evaluate()
  assert.equal(evaluated.accepted, true)
  const result = engine.revise({ text: '我把今天这句实话记下了。', evidence: [event.id] })
  assert.equal(result.ok, true)
  assert.match(result.observationId, /^obs_/)
  assert.deepEqual(result.versions, { memory: 2, persona: 2, character: 2 })
  assert.equal(engine.cards.memory.version, 2)
  assert.equal(engine.chains.memory.length, 2)
  assert.equal(engine.cards.memory.prev, 'memory-v1')
  assert.equal(engine.cards.memory.prevHash, engine.chains.memory[0].seal.hash)

  const paths = store.packPaths(dir, created.id)
  const observation = store.readJsonl(paths.memories).rows[0]
  assert.equal(observation.id, result.observationId)
  assert.equal(observation.text, '我把今天这句实话记下了。')
  assert.deepEqual(observation.evidence, [event.id])
  assert.equal(observation.ticketId, evaluated.ticket.id, '观察应记下是哪个工单写回来的')
  const lastMemory = engine.cards.memory.payload.longTerm.at(-1)
  assert.equal(lastMemory.source, 'revise')
  assert.equal(lastMemory.text, '我把今天这句实话记下了。')
  assert.equal(engine.cards.memory.payload.totals.observations, 1)

  assert.equal(engine.tickets[0].status, 'closed', '写回后工单应当闭环')
  assert.equal(engine.tickets[0].result, 'ok')
  assert.equal(engine.tickets[0].endedAt, AT)
  assert.deepEqual(engine.tickets[0].report.versions, { memory: 2, persona: 2, character: 2 })
  const state = store.readJson(paths.state)
  assert.equal(state.cycles, 1)
  assert.equal(state.observationsToday, 1)
  assert.equal(state.pending, null)
  assert.equal(state.firstObservationAt, AT)
  assert.equal(engine.evaluate().reason, 'cooldown', '刚长过一轮应进入冷却')
  const prompt = engine.promptText()
  assert.ok(prompt.includes('L1 · 事实（常驻）'))
  assert.ok(prompt.includes('L0 · 线索'), '没进 L1/L2 的长期记忆应落到 L0 线索层')
  assert.ok(prompt.includes(`- ${lastMemory.id} `))
})

test('autoComplete：有 running 工单时补一条第一人称观察；没工单拒绝', () => {
  const { engine, dir, created } = setup()
  assert.deepEqual(engine.autoComplete(), { ok: false, reason: 'no-pending' })

  engine.ingestEvent({ source: 'user', text: '今天说了一句实话', isOwner: true })
  engine.evaluate()
  const completed = engine.autoComplete()
  assert.equal(completed.ok, true)
  assert.equal(completed.fallback, true)
  assert.deepEqual(completed.versions, { memory: 2, persona: 2, character: 2 })
  const observation = store.readJsonl(store.packPaths(dir, created.id).memories).rows[0]
  assert.ok(observation.text.startsWith('我'))
  assert.ok(observation.text.length <= 100)
  assert.deepEqual(engine.autoComplete(), { ok: false, reason: 'no-pending' })
})

test('rollbackCard：复制旧版 payload 成新头卡；版本不存在拒绝', () => {
  const { engine } = setup()
  const event = engine.ingestEvent({ source: 'user', text: '一句真话', isOwner: true }).event
  engine.revise({ text: '我记下了这句话。', evidence: [event.id] })
  const original = engine.cardAt('memory', 1).payload

  const rolled = engine.rollbackCard({ kind: 'memory', toVersion: 1, reason: '回去' })
  assert.equal(rolled.ok, true)
  assert.equal(rolled.version, 3)
  assert.deepEqual(engine.cards.memory.payload, original)
  assert.equal(engine.verify().ok, true)
  assert.deepEqual(engine.rollbackCard({ kind: 'memory', toVersion: 99 }), { ok: false, reason: 'version-not-found' })
})

test('verify：版本文件被篡改 → hash-mismatch，且 rollback 拒绝断链', () => {
  const { engine, dir, created } = setup()
  const event = engine.ingestEvent({ source: 'user', text: '一句真话', isOwner: true }).event
  engine.revise({ text: '我记下了这句话。', evidence: [event.id] })

  const paths = store.packPaths(dir, created.id)
  const versions = store.readJson(paths.versions('memory'))
  versions[0] = { ...versions[0], seal: { ...versions[0].seal, hash: `sha256:${'0'.repeat(64)}` } }
  store.writeJson(paths.versions('memory'), versions)

  const reloaded = new FishMemory({ stateDir: dir, config: { cycleMs: 0 }, now: () => NOW })
  reloaded.load()
  const verified = reloaded.verify()
  assert.equal(verified.ok, false)
  assert.equal(verified.chains.memory.reason, 'hash-mismatch')
  assert.equal(verified.chains.memory.version, 1)
  assert.equal(verified.chains.persona.ok, true)
  assert.equal(reloaded.rollbackCard({ kind: 'memory', toVersion: 1 }).reason, 'chain-broken')
})

test('status：结构完整，卡片 / 分层 / 循环 / 策略 / 审计都在', () => {
  const { engine } = setup()
  engine.ingestEvent({ source: 'user', text: '一句真话', isOwner: true })
  engine.evaluate()
  const status = engine.status()
  assert.equal(status.schema, 'fish-memory/status@2')
  assert.equal(status.mode, 'read-only')
  assert.equal(status.initialized, true)
  assert.equal(status.verified, true)
  assert.equal(status.persona.name, '岚岚')
  assert.equal(status.persona.age, '21')
  assert.equal(status.persona.role, '大学生')
  assert.equal(status.cards.memory.version, 1)
  assert.equal(status.cards.memory.sealed, true)
  assert.equal(status.cards.memory.versionCount, 1)
  assert.equal(status.cards.persona.version, 1)
  assert.equal(status.cards.character.version, 1)
  assert.match(status.cards.memory.hash, /^sha256:/)
  assert.equal(status.layers.L1, 4, '身份/价值/钉住的种子都应进 L1')
  assert.equal(status.layers.L2, 1)
  assert.equal(status.layers.L0, 0)
  assert.equal(status.cycle.tickets.running, 1)
  assert.equal(status.cycle.cycles, 0)
  assert.equal(status.policy.version, 1)
  assert.deepEqual(Object.keys(status.topics).sort(), ['top', 'total'])
  assert.equal(status.agents.configured, false)
  assert.equal(status.readFish.enabled, false)
  assert.equal(status.audit.ok, true)
  assert.equal(status.pageOrder, 49)
  assert.equal(status.memory.substrate.length, 6)
  assert.equal(status.memory.recent.length, 4)
})

test('importLegacyMemories：逐条导入旧记忆并封新版本；空记录不落盘', () => {
  const { engine } = setup()
  const imported = engine.importLegacyMemories({
    records: [
      { text: '旧记忆一', at: '2026-01-01T00:00:00.000Z', pinned: true },
      { text: '' },
    ],
  })
  assert.equal(imported.ok, true)
  assert.equal(imported.imported, 1)
  assert.equal(imported.version, 2)
  const added = engine.cards.memory.payload.longTerm.at(-1)
  assert.equal(added.text, '旧记忆一')
  assert.equal(added.source, 'legacy')
  assert.equal(added.pinned, true)
  assert.deepEqual(engine.importLegacyMemories({ records: [] }), { ok: true, imported: 0 })
})

test('tick：未到间隔跳过；force 立即跑一轮并给简报', () => {
  const { engine } = setup({ cycleMs: HOUR })
  engine.state.lastTickAt = AT
  const skipped = engine.tick()
  assert.equal(skipped.ok, true)
  assert.equal(skipped.skipped, true)
  assert.equal(skipped.nextAt, new Date(NOW + HOUR).toISOString())

  engine.state.lastTickAt = new Date(NOW - 2 * HOUR).toISOString()
  engine.ingestEvent({ source: 'user', text: '一句真话', isOwner: true })
  const ran = engine.tick({ force: true })
  assert.equal(ran.ok, true)
  assert.equal(ran.accepted, true)
  assert.equal(ran.ticket.status, 'running')
  assert.equal(ran.brief.ticketId, ran.ticket.id)
  assert.ok(ran.brief.memories.length >= 1)
  assert.ok(ran.brief.instruction.includes('我'))
  assert.equal(store.readJson(engine.paths.state).lastTickAt, AT)
})

