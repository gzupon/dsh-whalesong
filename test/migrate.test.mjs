import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { FishMemory } from '../lib/engine.js'
import { PackStore } from '../lib/packs.js'
import { importLegacy, mapLegacyRecords, scanLegacy } from '../lib/migrate.js'

const AT = Date.parse('2026-11-29T00:00:00.000Z')

const PERSONA_PORT = `# 角色卡：小鲸鱼
你是一只住在码头的小鲸鱼。说话短，先接梗再解释。
主人叫「老板」，只在被叫到时开口。
`

const PERSONA_CHAR_A = `# 岚岚
我叫岚岚，21 岁，大学生。喜欢海洋。
## 底色
- 有主见，不讨好。
`

const PERSONA_CHAR_B = `# 阿叉
我叫阿叉，40 岁，程序员。话少。
`

function legacyRecords(prefix, count) {
  return {
    version: 1,
    records: Array.from({ length: count }, (_, index) => ({
      id: `${prefix}-${index + 1}`,
      title: `${prefix} 第 ${index + 1} 条`,
      text: `这是 ${prefix} 的第 ${index + 1} 条旧记忆`,
      kind: 'event',
      importance: index === 0 ? 100 : 40,
      pinned: index === 0,
      anchor: index === 0,
      clarity: 'vivid',
      createdAt: new Date(AT - index * 86400000).toISOString(),
    })),
  }
}

/** 造一个带各种老布局的 DSH_HOME。 */
function fakeHome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fish-home-'))
  const port = path.join(home, 'surfcore-port')
  fs.mkdirSync(path.join(port, 'memory'), { recursive: true })
  fs.writeFileSync(path.join(port, 'persona.md'), PERSONA_PORT)
  fs.writeFileSync(path.join(port, 'memory', 'memory-card.json'), JSON.stringify(legacyRecords('port', 3)))

  const chars = path.join(home, 'surfcore', 'characters')
  for (const [id, persona, count] of [
    ['char-a', PERSONA_CHAR_A, 2],
    ['char-b', PERSONA_CHAR_B, 0],
  ]) {
    const dir = path.join(chars, id)
    fs.mkdirSync(path.join(dir, 'memory'), { recursive: true })
    fs.writeFileSync(path.join(dir, 'persona.md'), persona)
    if (count > 0) {
      fs.writeFileSync(path.join(dir, 'memory', 'memory-card.json'), JSON.stringify(legacyRecords(id, count)))
    }
  }
  fs.writeFileSync(path.join(chars, 'current.json'), JSON.stringify({ id: 'char-a', name: '岚岚' }))

  // self：只有 SQLite，没有可读 md
  const self = path.join(home, 'self')
  fs.mkdirSync(self, { recursive: true })
  fs.writeFileSync(path.join(self, 'self.db'), Buffer.from('not-a-real-sqlite'))

  return home
}

function freshStore() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fish-mstore-'))
  const store = new PackStore(root, () => AT)
  store.ensure()
  return store
}

test('扫描：认出三种老布局，SQLite-only 的标成不可导入', () => {
  const dshHome = fakeHome()
  const scan = scanLegacy({ dshHome, now: AT })
  const byKind = (kind) => scan.candidates.filter((candidate) => candidate.kind === kind)

  const port = byKind('surfcore-port')
  assert.equal(port.length, 1)
  assert.equal(port[0].importable, true)
  assert.equal(port[0].memoryCount, 3)
  assert.ok(port[0].personaChars > 0)

  const chars = byKind('surfcore-character')
  assert.equal(chars.length, 2)
  assert.ok(chars.some((candidate) => candidate.label.includes('岚岚')), 'current.json 里的名字要认出来')
  assert.equal(chars.find((candidate) => candidate.id === 'surfcore:char-a').memoryCount, 2)
  assert.equal(chars.find((candidate) => candidate.id === 'surfcore:char-b').memoryCount, 0)

  const self = byKind('self-core')
  assert.equal(self.length, 1)
  assert.equal(self[0].importable, false)
  assert.ok(self[0].note.includes('SQLite'))

  assert.equal(scan.importable, 3)
})

test('扫描：什么都没有时是空清单，不报错', () => {
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'fish-home-empty-'))
  const scan = scanLegacy({ dshHome: empty, now: AT })
  assert.deepEqual(scan.candidates, [])
  assert.equal(scan.importable, 0)
})

test('旧记录映射：importance 折成 1-3，pinned/anchor 都算钉住', () => {
  const home = fakeHome()
  const rows = mapLegacyRecords(path.join(home, 'surfcore-port', 'memory', 'memory-card.json'))
  assert.equal(rows.length, 3)
  assert.equal(rows[0].importance, 3)
  assert.equal(rows[0].pinned, true)
  assert.equal(rows[1].importance, 1)
  assert.equal(rows[0].text.includes('第 1 条'), true)
})

test('导入：人设进新包，旧记忆灌成第 2 版且链可验', () => {
  const home = fakeHome()
  const store = freshStore()
  const scan = scanLegacy({ dshHome: home, now: AT })
  const candidate = scan.candidates.find((item) => item.id === 'surfcore-port')

  const result = importLegacy({ store, candidate, config: { cycleMs: 0 }, now: AT })
  assert.equal(result.ok, true)
  assert.equal(result.imported, 3)
  assert.equal(result.versions.memory, 2, '人设建 v1，旧记忆追加成 v2')
  assert.equal(store.activeId(), result.pack.id)

  const engine = new FishMemory({ stateDir: store.dirOf(result.pack.id), config: { cycleMs: 0 } })
  engine.load()
  assert.equal(engine.verify().ok, true)
  const status = engine.status()
  assert.equal(status.persona.summary.includes('小鲸鱼'), true)
  assert.ok(status.memory.stats.memories >= 3)
  const legacyRows = engine.versions.memory[1].payload.longTerm.filter((entry) => entry.field === 'legacy')
  assert.equal(legacyRows.length, 3)
  assert.ok(status.audit.some((row) => row.action === 'import'))
})

test('导入：没记忆卡的角色包也能导（只有 v1）', () => {
  const home = fakeHome()
  const store = freshStore()
  const scan = scanLegacy({ dshHome: home, now: AT })
  const candidate = scan.candidates.find((item) => item.id === 'surfcore:char-b')
  const result = importLegacy({ store, candidate, config: { cycleMs: 0 }, now: AT })
  assert.equal(result.ok, true)
  assert.equal(result.imported, 0)
  assert.equal(result.versions.memory, 1)
})

test('导入：不可导入的候选一律拒，且不建包', () => {
  const home = fakeHome()
  const store = freshStore()
  const scan = scanLegacy({ dshHome: home, now: AT })
  const candidate = scan.candidates.find((item) => item.id === 'self-core')
  const result = importLegacy({ store, candidate, config: { cycleMs: 0 }, now: AT })
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'not-importable')
  assert.equal(store.list().length, 0)
})

test('导入：多个老角色包能各自成包，互不干扰', () => {
  const home = fakeHome()
  const store = freshStore()
  const scan = scanLegacy({ dshHome: home, now: AT })
  const a = importLegacy({ store, candidate: scan.candidates.find((c) => c.id === 'surfcore:char-a'), config: { cycleMs: 0 }, now: AT })
  const b = importLegacy({ store, candidate: scan.candidates.find((c) => c.id === 'surfcore:char-b'), config: { cycleMs: 0 }, now: AT })
  assert.equal(a.ok && b.ok, true)
  assert.equal(store.list().length, 2)
  assert.notEqual(a.pack.id, b.pack.id)

  const engineA = new FishMemory({ stateDir: store.dirOf(a.pack.id), config: { cycleMs: 0 } })
  const engineB = new FishMemory({ stateDir: store.dirOf(b.pack.id), config: { cycleMs: 0 } })
  engineA.load()
  engineB.load()
  assert.ok(engineA.promptText().includes('岚岚'))
  assert.ok(!engineA.promptText().includes('阿叉'), 'A 包不该混进 B 包的人设')
  assert.ok(engineB.promptText().includes('阿叉'))
  assert.ok(!engineB.promptText().includes('岚岚'))
})
