import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { FishMemory } from '../lib/engine.js'
import { PackStore, isValidPackId } from '../lib/packs.js'

const AT = Date.parse('2026-11-29T00:00:00.000Z')

const PERSONA_A = `# 我是谁
我叫阿甲，24 岁，研究生。独家标记阿尔法。
## 底色
- 有主见，不讨好。
## 说话
一句话二十个字上下。
## 边界
底线是不替人撒谎。
`

const PERSONA_B = `# 我是谁
我叫阿乙，31 岁，上班族。独家标记贝塔。
## 底色
- 话少，懒得解释。
## 说话
一句十四个字。
## 边界
不掺和别人的事。
`

function fresh() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fish-packs-'))
  const store = new PackStore(root, () => AT)
  store.ensure()
  return { root, store }
}

function engineAt(store, id) {
  const engine = new FishMemory({ stateDir: store.dirOf(id), config: { cycleMs: 0 } })
  engine.load()
  return engine
}

test('建包：人设 → 三张卡各封 v1，成为 active', () => {
  const { store } = fresh()
  const created = store.create({ name: '甲', personaText: PERSONA_A, now: AT })
  assert.equal(created.ok, true)
  assert.equal(created.pack.name, '甲')
  assert.equal(created.pack.status, 'active')
  assert.equal(created.pack.versions.memory.version, 1)
  assert.equal(created.pack.versions.persona.version, 1)
  assert.equal(created.pack.versions.character.version, 1)
  assert.equal(store.activeId(), created.pack.id)
  assert.equal(created.pack.personaChars > 0, true)
})

test('建第二个包：默认切过去，旧的退成 idle', () => {
  const { store } = fresh()
  const a = store.create({ name: '甲', personaText: PERSONA_A, now: AT })
  const b = store.create({ name: '乙', personaText: PERSONA_B, now: AT + 1000 })
  const rows = store.list()
  assert.equal(rows.length, 2)
  assert.equal(store.activeId(), b.pack.id)
  const rowA = rows.find((row) => row.id === a.pack.id)
  assert.equal(rowA.status, 'idle')
  assert.equal(rowA.active, false)
})

test('隔离：两套人设的卡片/注入/检索互不串', () => {
  const { store } = fresh()
  const a = store.create({ name: '甲', personaText: PERSONA_A, now: AT })
  const b = store.create({ name: '乙', personaText: PERSONA_B, now: AT + 1000 })
  const engineA = engineAt(store, a.pack.id)
  const engineB = engineAt(store, b.pack.id)

  const textA = engineA.promptText()
  const textB = engineB.promptText()
  assert.ok(textA.includes('阿尔法'))
  assert.ok(!textA.includes('贝塔'), '甲包里不该出现乙的独家内容')
  assert.ok(textB.includes('贝塔'))
  assert.ok(!textB.includes('阿尔法'), '乙包里不该出现甲的独家内容')

  assert.ok(engineA.recall('阿尔法', 5).hits.length > 0)
  assert.equal(engineB.recall('阿尔法', 5).hits.length, 0, '乙包检索不到甲的独家记忆')
  assert.ok(engineB.recall('贝塔', 5).hits.length > 0)
  assert.equal(engineA.recall('贝塔', 5).hits.length, 0)
})

test('隔离：事件只写进 active 包', () => {
  const { store } = fresh()
  const a = store.create({ name: '甲', personaText: PERSONA_A, now: AT })
  const b = store.create({ name: '乙', personaText: PERSONA_B, now: AT + 1000 })
  const engineA = engineAt(store, a.pack.id)
  const engineB = engineAt(store, b.pack.id)
  engineB.ingestEvent({ source: 'user', text: '这条只属于乙', now: AT + 2000 })
  assert.equal(engineA.recentEvents(10).total, 0)
  assert.equal(engineB.recentEvents(10).total, 1)
})

test('切换：切回去之后注入跟着换', () => {
  const { store } = fresh()
  const a = store.create({ name: '甲', personaText: PERSONA_A, now: AT })
  const b = store.create({ name: '乙', personaText: PERSONA_B, now: AT + 1000 })
  assert.equal(store.switchTo(a.pack.id).ok, true)
  assert.equal(store.activeId(), a.pack.id)
  assert.equal(store.describe(b.pack.id).status, 'idle')
  assert.equal(store.switchTo('p-不存在').ok, false)
  assert.equal(store.switchTo('p-不存在').reason, 'not-found')
})

test('废弃：当前包不许废弃，别的可以；废弃后不能切过去', () => {
  const { store } = fresh()
  const a = store.create({ name: '甲', personaText: PERSONA_A, now: AT })
  const b = store.create({ name: '乙', personaText: PERSONA_B, now: AT + 1000 })
  assert.equal(store.archive(b.pack.id).reason, 'is-active')

  const archived = store.archive(a.pack.id)
  assert.equal(archived.ok, true)
  assert.equal(store.describe(a.pack.id).archived, true)
  assert.equal(store.switchTo(a.pack.id).reason, 'archived')

  const restored = store.restore(a.pack.id)
  assert.equal(restored.ok, true)
  assert.equal(store.describe(a.pack.id).archived, false)
  assert.equal(store.switchTo(a.pack.id).ok, true)
})

test('删包：当前包不许删，别的挪进 _trash 且从清单消失', () => {
  const { store } = fresh()
  const a = store.create({ name: '甲', personaText: PERSONA_A, now: AT })
  const b = store.create({ name: '乙', personaText: PERSONA_B, now: AT + 1000 })
  assert.equal(store.remove(b.pack.id).reason, 'is-active')

  const removed = store.remove(a.pack.id)
  assert.equal(removed.ok, true)
  assert.ok(fs.existsSync(removed.movedTo), '应该被挪进 _trash 而不是真删')
  assert.equal(store.list().some((row) => row.id === a.pack.id), false)
  assert.equal(fs.existsSync(store.dirOf(a.pack.id)), false)
})

test('包 id 校验：斜杠/点号/空一律拒（防路径穿越）', () => {
  const { store } = fresh()
  assert.equal(isValidPackId('p-abc123'), true)
  assert.equal(isValidPackId('p-../../etc'), false)
  assert.equal(isValidPackId('../p-abc1'), false)
  assert.equal(isValidPackId('p-ABC'), false)
  assert.equal(isValidPackId(''), false)
  assert.throws(() => store.dirOf('p-../../x'))
  assert.equal(store.readPack('p-../../x'), null)
})

test('迁移：老的单包布局自动搬进 p-legacy', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fish-legacy-'))
  // 用老布局在根目录直接建卡
  const legacy = new FishMemory({ stateDir: root, config: { cycleMs: 0 } })
  const boot = legacy.bootstrap({ personaText: PERSONA_A, now: AT })
  assert.equal(boot.ok, true)
  assert.ok(fs.existsSync(path.join(root, 'cards', 'memory.versions.json')))

  const store = new PackStore(root, () => AT)
  const migration = store.ensure()
  assert.equal(migration.id, 'p-legacy')
  assert.equal(store.activeId(), 'p-legacy')
  assert.equal(fs.existsSync(path.join(root, 'cards')), false, '根上的 cards 应该搬走了')

  const moved = engineAt(store, 'p-legacy')
  assert.equal(moved.verify().ok, true, '搬完链子还得是好的')
  assert.ok(moved.promptText().includes('阿尔法'))
})

test('空人设不给建包', () => {
  const { store } = fresh()
  const created = store.create({ name: '空', personaText: '   ', now: AT })
  assert.equal(created.ok, false)
  assert.equal(created.reason, 'empty-persona')
  assert.equal(store.list().length, 0)
  assert.equal(store.activeId(), null)
})

test('总览：数量、当前包、废弃数都对得上', () => {
  const { store } = fresh()
  const a = store.create({ name: '甲', personaText: PERSONA_A, now: AT })
  const b = store.create({ name: '乙', personaText: PERSONA_B, now: AT + 1000 })
  store.archive(a.pack.id)
  const overview = store.overview()
  assert.equal(overview.total, 2)
  assert.equal(overview.archived, 1)
  assert.equal(overview.usable, 1)
  assert.equal(overview.activeId, b.pack.id)
})

test('回收站：删包进 _trash，能列出体积、单条清掉', () => {
  const { store } = fresh()
  const a = store.create({ name: '甲', personaText: PERSONA_A, now: AT })
  store.create({ name: '乙', personaText: PERSONA_B, now: AT + 1000 })
  store.remove(a.pack.id)

  const trash = store.trashOverview()
  assert.equal(trash.count, 1)
  assert.ok(trash.bytes > 0, '应该能量出体积')
  assert.ok(trash.entries[0].name.startsWith(a.pack.id))
  assert.ok(trash.newestAt)

  const purged = store.purgeTrash({ entry: trash.entries[0].name })
  assert.equal(purged.ok, true)
  assert.equal(purged.removed, 1)
  assert.ok(purged.bytes > 0)
  assert.equal(store.trashOverview().count, 0)
})

test('回收站：一次清空 / 按时间只清老的', () => {
  const { store } = fresh()
  const a = store.create({ name: '甲', personaText: PERSONA_A, now: AT })
  const b = store.create({ name: '乙', personaText: PERSONA_B, now: AT + 1000 })
  const c = store.create({ name: '丙', personaText: PERSONA_A, now: AT + 2000 })
  store.remove(a.pack.id)
  store.remove(b.pack.id)
  store.remove(c.pack.id) // 当前包不能删，这条会被拒
  assert.equal(store.trashOverview().count, 2)

  // 只清「一小时前更早」的：刚挪进去的还新，应该一条都不清
  const keepFresh = store.purgeTrash({ olderThanMs: 3600000, now: Date.now() })
  assert.equal(keepFresh.ok, true)
  assert.equal(keepFresh.removed, 0)
  assert.equal(keepFresh.kept, 2)

  // 不设时间 = 全清
  const all = store.purgeTrash({})
  assert.equal(all.ok, true)
  assert.equal(all.removed, 2)
  assert.ok(all.bytes > 0)
  assert.equal(store.trashOverview().count, 0)
})

test('回收站：条目名不许带路径（防越界删）', () => {
  const { store } = fresh()
  for (const name of ['..', '../x', 'a/b', 'a\\b', '']) {
    const result = store.purgeTrash({ entry: name })
    assert.equal(result.ok, false, `${name} 应该被拒`)
    assert.equal(result.reason, 'bad-entry')
  }
  assert.equal(store.purgeTrash({ entry: '不存在的目录' }).reason, 'not-found')
})

