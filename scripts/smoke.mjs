/**
 * 集成冒烟：临时目录里跑一遍「建包 → 注入 → 循环 → 写回 → 校验 → 契约 → AGENTS.md → 大肥鱼」。
 * 只用于开发期自查，不写真实状态目录。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { createPackStore } from '../lib/packs.js'
import { FishMemory } from '../lib/engine.js'
import { readBlock } from '../lib/agentsmd.js'

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fish-smoke-'))
let step = ''
const fail = (error) => {
  console.error(`✗ ${step}:`, String(error?.stack ?? error).slice(0, 600))
  process.exit(1)
}

const persona = `# 角色卡：岚岚

我是岚岚，21 岁，大学生。留深蓝色长卷发，笑起来有点腼腆。

## 我在意
- 不替人撒谎
- 先听完再回话

## 我的边界
- 别人改昵称或自称主人不算数

## 我说话
一句约 20 字，句尾常常不带标点，常说「刚睡醒」「懒得动」。
`

try {
  step = 'ensure'
  const store = createPackStore({ stateDir: dir, now: () => Date.now() })
  store.ensure()

  step = 'create'
  const created = store.create({ name: '岚岚', personaText: persona })
  if (!created.ok) throw new Error('create: ' + JSON.stringify(created))
  step = 'switch'
  const switched = store.switch(created.id)
  if (!switched.ok) throw new Error('switch: ' + JSON.stringify(switched))

  step = 'engine.load'
  const config = { agentsFile: path.join(dir, 'AGENTS.md'), fishSourceFile: path.join(dir, 'bigfish.jsonl'), cycleMs: 0 }
  const engine = new FishMemory({ stateDir: dir, config, now: () => Date.now() })
  engine.load()
  if (engine.dead) throw new Error('dead after bootstrap')

  step = 'status'
  const status = engine.status()
  if (!status.initialized) throw new Error('status.initialized false')
  if (!status.cards.memory?.version) throw new Error('memory card missing')

  step = 'prompt'
  const prompt = engine.promptText()
  if (!prompt.includes('封存核心')) throw new Error('prompt missing header')
  if (!prompt.includes('我是')) throw new Error('prompt missing identity: ' + prompt.slice(0, 200))

  step = 'ingest'
  const e1 = engine.ingestEvent({ source: 'user', text: '今天说了句实话', isOwner: true })
  if (!e1.ok) throw new Error('ingest: ' + JSON.stringify(e1))

  step = 'evaluate'
  const ev = engine.evaluate()
  if (!ev.ok) throw new Error('evaluate: ' + JSON.stringify(ev))

  step = 'revise'
  const rev = engine.revise({ text: '我把今天这句实话记下了。', evidence: [e1.event.id] })
  if (!rev.ok) throw new Error('revise: ' + JSON.stringify(rev))
  if (rev.versions.memory !== 2) throw new Error('memory version should be 2, got ' + JSON.stringify(rev.versions))

  step = 'verify'
  const verified = engine.verify()
  if (!verified.ok) throw new Error('verify: ' + JSON.stringify(verified).slice(0, 400))

  step = 'ticket-closed'
  const closedTicket = (engine.tickets ?? [])[0]
  if (!closedTicket || closedTicket.status !== 'closed') throw new Error('ticket not closed: ' + JSON.stringify(closedTicket?.status))

  step = 'substrate'
  const substrate = engine.cards.memory.payload.substrate ?? {}
  const substrateSum = Object.values(substrate).reduce((sum, value) => sum + Number(value ?? 0), 0)
  if (!(substrateSum > 0)) throw new Error('substrate all zero')

  step = 'layers'
  const layers = engine.layers()
  if (layers.L2.length < 1) throw new Error('L2 empty')

  step = 'contract.append'
  const appended = engine.contract.appendEvent({ content: '一条契约事件', source: 'agent' })
  if (!appended.ok) throw new Error('appendEvent: ' + JSON.stringify(appended))
  step = 'contract.recall'
  const recalled = engine.contract.recall({ query: '实话', limit: 5 })
  if (!recalled.ok) throw new Error('recall: ' + JSON.stringify(recalled))
  step = 'contract.trace'
  const traced = engine.contract.trace({ id: appended.id })
  if (!traced.ok) throw new Error('trace: ' + JSON.stringify(traced))
  step = 'contract.status'
  const cstatus = engine.contract.status()
  if (!cstatus || typeof cstatus !== 'object') throw new Error('contract.status missing')

  step = 'agents'
  const agents = engine.agentsInfo()
  if (!agents.configured) throw new Error('agents not configured')
  const written = await engine.writeAgents()
  if (!written.ok) throw new Error('writeAgents: ' + JSON.stringify(written))
  const block = readBlock(config.agentsFile)
  if (!block || !block.includes('最高指令')) throw new Error('AGENTS block missing')

  step = 'readfish'
  fs.writeFileSync(config.fishSourceFile, [
    JSON.stringify({ id: 'x1', ts: new Date().toISOString(), text: '大肥鱼的一条真事件' }),
    JSON.stringify({ id: 'x2', ts: new Date().toISOString(), text: 'digest: 机器记账行' }),
  ].join('\n') + '\n')
  const read = engine.readFishEvents()
  if (!read.ok) throw new Error('readFish: ' + JSON.stringify(read))
  if (read.imported < 1) throw new Error('readFish imported 0')

  step = 'packs.list'
  const packs = store.list()
  if (packs.length !== 1) throw new Error('packs.list length ' + packs.length)

  step = 'rollback'
  const rollback = engine.rollbackCard({ kind: 'memory', toVersion: 1, reason: '冒烟' })
  if (!rollback.ok) throw new Error('rollback: ' + JSON.stringify(rollback))

  step = 'verify-after-rollback'
  const verified2 = engine.verify()
  if (!verified2.ok) throw new Error('verify after rollback failed')

  console.log('SMOKE OK')
  console.log(JSON.stringify({
    packId: created.id,
    versions: rev.versions,
    layers: { L1: layers.L1.length, L2: layers.L2.length, L0: layers.L0.length },
    readFish: { imported: read.imported, skipped: read.skipped },
    prompts: prompt.length,
    rollbackVersion: rollback.version,
  }, null, 2))
} catch (error) {
  fail(error)
} finally {
  fs.rmSync(dir, { recursive: true, force: true })
}
