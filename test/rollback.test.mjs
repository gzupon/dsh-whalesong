import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { FishMemory } from '../lib/engine.js'
import { appendVersion, sealCard, verifyChain } from '../lib/seal.js'
import { writeJson, readJsonl } from '../lib/store.js'

const SAMPLE = `# 岚岚
我叫岚岚，21 岁，大学生。
## 自传
自传年龄：第 1 岁
`
const NOW = new Date('2026-11-29T12:00:00Z').toISOString()

function make() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fish-rollback-'))
  const engine = new FishMemory({ stateDir: dir, config: { cycleMs: 0, personaSeed: SAMPLE } })
  engine.bootstrap()
  return { dir, engine }
}

/** 在磁盘上给某类卡造一条 v2（模拟「她长过一版」）。 */
function growOneVersion(engine, kind = 'persona') {
  const v1 = engine.versions[kind][0]
  const payload = structuredClone(v1.payload)
  if (kind === 'persona') {
    payload.identity = { ...(payload.identity ?? {}), summary: '一条改过口的咸鱼，大学生' }
  } else if (kind === 'character') {
    payload.tone = { ...(payload.tone ?? {}), summary: '改过的语气' }
  } else {
    payload.longTerm = [...(payload.longTerm ?? []), { id: 'mem-v2', text: '第二条记忆', at: NOW, clarity: 100, pinned: false, archived: false }]
  }
  const v2 = sealCard({ kind, version: 2, payload, createdAt: NOW, prevCard: v1 })
  engine.versions[kind] = appendVersion(engine.versions[kind], v2)
  writeJson(engine.files.versions[kind], engine.versions[kind])
  writeJson(engine.files.cards[kind], v2)
  return { v1, v2 }
}

test('回滚：链尾追加一张「内容来自旧版本」的新卡，历史不动', () => {
  const { engine } = make()
  const { v1, v2 } = growOneVersion(engine, 'persona')

  const result = engine.rollbackCard({ kind: 'persona', toVersion: 1, reason: '改口了，退回去' })
  assert.equal(result.ok, true)
  assert.equal(result.fromVersion, 2)
  assert.equal(result.toVersion, 1)
  assert.equal(result.newVersion, 3)

  // 重新从磁盘读：三张卡都在，v2 一个字没改
  const chain = engine.versions.persona
  assert.equal(chain.length, 3)
  assert.equal(chain[1].seal.hash, v2.seal.hash, 'v2 必须原封不动')
  assert.equal(chain[0].payload.identity.summary, v1.payload.identity.summary)
  assert.equal(chain[2].payload.identity.summary, v1.payload.identity.summary, 'v3 内容回到 v1')
  assert.equal(verifyChain('persona', chain).ok, true, '追加之后链仍然自洽')
})

test('回滚：写一条审计（可被 hash 链校验）', () => {
  const { dir, engine } = make()
  growOneVersion(engine, 'character')
  engine.rollbackCard({ kind: 'character', toVersion: 1, reason: '语气不对' })

  const auditFile = path.join(dir, 'audit.jsonl')
  const stored = readJsonl(auditFile)
  const rows = Array.isArray(stored) ? stored : stored.rows ?? []
  assert.ok(rows.some((row) => row.action === 'rollback-character'), '审计里要有这次回滚')
  assert.equal(engine.auditChain().ok, true, '审计 hash 链必须完整')
})

test('回滚：目标版本不存在 / 已经是最新 / 链坏了 都要拒绝', () => {
  const { dir, engine } = make()
  growOneVersion(engine, 'memory')

  assert.equal(engine.rollbackCard({ kind: 'memory', toVersion: 99 }).reason, 'no-such-version')
  assert.equal(engine.rollbackCard({ kind: 'persona', toVersion: 1 }).already, true, '只有 v1 时回滚到 v1 = 无事发生')
  assert.equal(engine.rollbackCard({ kind: '瞎写' }).reason, 'bad-kind')

  // 手动把链弄坏：改掉 v2 的 payload（不动 seal）→ 复算不过
  const chain = JSON.parse(fs.readFileSync(path.join(dir, 'cards', 'memory.versions.json'), 'utf8'))
  chain[1].payload.longTerm = []
  fs.writeFileSync(path.join(dir, 'cards', 'memory.versions.json'), JSON.stringify(chain, null, 2), 'utf8')
  assert.equal(engine.rollbackCard({ kind: 'memory', toVersion: 1 }).reason, 'chain-broken')
})

test('回滚后状态里还是最新版本号', () => {
  const { engine } = make()
  growOneVersion(engine, 'persona')
  engine.rollbackCard({ kind: 'persona', toVersion: 1 })
  const status = engine.status()
  assert.equal(status.cards.persona.version, 3)
  assert.equal(status.chains.persona.count, 3)
  assert.equal(status.verified, true)
})
