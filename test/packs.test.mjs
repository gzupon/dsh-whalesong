/**
 * lib/packs.js —— 人设包仓库。
 * 一个包一个目录；删包只进回收站；清回收站必须显式点名或给保留期（路径穿越一律拒）。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { createPackStore, isValidPackId } from '../lib/packs.js'
import * as store from '../lib/store.js'

const dirs = []
function tmp(prefix = 'fish-packs-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  dirs.push(dir)
  return dir
}
test.after(() => {
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true })
})

const NOW = 1700000000000
const PERSONA = `# 角色卡：岚岚

我是岚岚，21 岁，大学生。

## 我在意
- 不替人撒谎
- 先听完再回话

## 我说话
一句约 20 字，句尾常常不带标点，常说「刚睡醒」。
`
const THIN = '## 说话\n一句约 20 字'

function setup() {
  const dir = tmp()
  const packs = createPackStore({ stateDir: dir, now: () => NOW })
  packs.ensure()
  return { dir, packs }
}

test('create：一次建好三卡 v1 + 状态文件，第一个包自动生效', () => {
  const { dir, packs } = setup()
  const created = packs.create({ name: '岚岚', personaText: PERSONA })
  assert.equal(created.ok, true)
  assert.match(created.id, /^p-[a-z0-9]{4,32}$/)
  assert.equal(packs.activeId(), created.id, '第一个包应该自动成为当前包')

  const paths = store.packPaths(dir, created.id)
  for (const kind of ['memory', 'persona', 'character']) {
    assert.equal(created.cards[kind].version, 1)
    assert.equal(created.cards[kind].prev, null)
    assert.equal(created.cards[kind].sealed, true)
    assert.equal(store.readJson(paths.card(kind)).seal.hash, created.cards[kind].seal.hash)
    assert.deepEqual(store.readJson(paths.versions(kind)).map((card) => card.version), [1])
  }
  assert.equal(store.readText(paths.input), PERSONA)
  const meta = store.readJson(paths.pack)
  assert.equal(meta.name, '岚岚')
  assert.equal(meta.status, 'idle')
  assert.match(meta.personaHash, /^sha256:[a-f0-9]{64}$/)
  assert.equal(store.readJson(paths.state).cycles, 0)
  assert.equal(store.readJson(paths.policy).schema, 'fish-memory/policy@1')
  assert.deepEqual(store.readJson(paths.tickets), [])
})

test('create：空人设 / 解析不出身份价值 → persona-unusable', () => {
  const { packs } = setup()
  assert.deepEqual(packs.create({ personaText: '   ' }), { ok: false, reason: 'persona-unusable' })
  assert.deepEqual(packs.create({ personaText: THIN }), { ok: false, reason: 'persona-unusable' })
  assert.deepEqual(packs.create({}), { ok: false, reason: 'persona-unusable' })
})

test('list：字段齐全，版本号跟当前卡头一致', () => {
  const { packs } = setup()
  const first = packs.create({ name: '甲', personaText: PERSONA })
  const second = packs.create({ personaText: PERSONA })
  const rows = packs.list()
  assert.equal(rows.length, 2)
  const row = rows.find((item) => item.id === first.id)
  assert.equal(row.name, '甲')
  assert.equal(row.status, 'idle')
  assert.match(row.createdAt, /^\d{4}-\d{2}-\d{2}T/)
  assert.match(row.personaHash, /^sha256:/)
  assert.equal(row.chars, PERSONA.length)
  assert.equal(row.versions, 1)
  assert.ok(rows.some((item) => item.id === second.id))
  assert.equal(packs.activeId(), first.id, '建第二个包不该抢走 active')
})

test('switch / activeId：只切合法且未归档的包', () => {
  const { packs } = setup()
  const first = packs.create({ name: '甲', personaText: PERSONA })
  const second = packs.create({ name: '乙', personaText: PERSONA })
  assert.deepEqual(packs.switch('bad-id'), { ok: false, reason: 'bad-id' })
  assert.deepEqual(packs.switch('p-nope1'), { ok: false, reason: 'not-found' })
  assert.deepEqual(packs.switch(second.id), { ok: true, active: second.id })
  assert.equal(packs.activeId(), second.id)
  assert.equal(packs.switch(first.id).ok, true)
  assert.equal(packs.activeId(), first.id)
})

test('archive / restore：当前包不能归档；归档后不能切；恢复后可切', () => {
  const { packs } = setup()
  const first = packs.create({ name: '甲', personaText: PERSONA })
  const second = packs.create({ name: '乙', personaText: PERSONA })

  assert.deepEqual(packs.archive(first.id), { ok: false, reason: 'is-active' })
  assert.deepEqual(packs.archive(second.id), { ok: true })
  assert.equal(packs.list().find((item) => item.id === second.id).status, 'archived')
  assert.deepEqual(packs.switch(second.id), { ok: false, reason: 'archived' })
  assert.deepEqual(packs.archive(second.id), { ok: true }, '重复归档幂等')

  assert.deepEqual(packs.restore(second.id), { ok: true })
  assert.equal(packs.list().find((item) => item.id === second.id).status, 'idle')
  assert.equal(packs.switch(second.id).ok, true)
})

test('rename：空名字拒绝，改名只动 pack.json', () => {
  const { packs } = setup()
  const created = packs.create({ name: '甲', personaText: PERSONA })
  assert.deepEqual(packs.rename(created.id, '   '), { ok: false, reason: 'empty-name' })
  assert.deepEqual(packs.rename('p-nope1', '新名字'), { ok: false, reason: 'not-found' })
  assert.deepEqual(packs.rename(created.id, '新名字'), { ok: true, name: '新名字' })
  assert.equal(packs.list()[0].name, '新名字')
  assert.equal(packs.activeId(), created.id, '改名不影响 active')
})

test('remove / trashOverview：当前包不能删；非当前包挪进 _trash，概览有体积与时间', () => {
  const { dir, packs } = setup()
  const first = packs.create({ name: '甲', personaText: PERSONA })
  const second = packs.create({ name: '乙', personaText: PERSONA })
  const paths = store.packPaths(dir, second.id)
  assert.deepEqual(packs.remove(first.id), { ok: false, reason: 'is-active' })
  assert.deepEqual(packs.remove('p-nope1'), { ok: false, reason: 'not-found' })

  const removed = packs.remove(second.id)
  assert.equal(removed.ok, true)
  assert.match(removed.entry, new RegExp(`^${second.id}-`))
  assert.equal(fs.existsSync(paths.root), false, '原目录应该已经挪走')
  assert.equal(fs.existsSync(path.join(dir, '_trash', removed.entry)), true)
  assert.deepEqual(packs.list().map((item) => item.id), [first.id])

  const overview = packs.trashOverview()
  assert.equal(overview.count, 1)
  assert.ok(overview.bytes > 0)
  assert.equal(overview.entries.length, 1)
  assert.equal(overview.oldest, overview.newest)
  assert.match(overview.entries[0].at, /^\d{4}-\d{2}-\d{2}T/)
})

test('purgeTrash：路径穿越/多层名字一律拒绝', () => {
  const { packs } = setup()
  for (const entry of ['../evil', 'a/b', 'a\\b', '..', '.', '', '\\..\\x']) {
    assert.deepEqual(packs.purgeTrash({ entry }), { ok: false, reason: 'bad-entry' }, `应拒绝 ${JSON.stringify(entry)}`)
  }
  assert.deepEqual(packs.purgeTrash({ entry: 'nope-123' }), { ok: false, reason: 'bad-entry' })
})

test('purgeTrash：单条点名删除；保留期内的条目不动；不传参才全清', () => {
  const { dir, packs } = setup()
  packs.create({ name: '甲', personaText: PERSONA })
  const second = packs.create({ name: '乙', personaText: PERSONA })
  const third = packs.create({ name: '丙', personaText: PERSONA })
  const removedSecond = packs.remove(second.id)
  const removedThird = packs.remove(third.id)

  const kept = packs.purgeTrash({ olderThanMs: 60 * 60 * 1000 })
  assert.deepEqual(kept, { ok: true, removed: 0, freed: 0 }, '刚进回收站的条目不该被保留期清掉')
  assert.equal(packs.trashOverview().count, 2)

  const single = packs.purgeTrash({ entry: removedSecond.entry })
  assert.equal(single.ok, true)
  assert.equal(single.removed, 1)
  assert.ok(single.freed > 0)
  assert.equal(fs.existsSync(path.join(dir, '_trash', removedSecond.entry)), false)
  assert.equal(fs.existsSync(path.join(dir, '_trash', removedThird.entry)), true)

  const all = packs.purgeTrash({})
  assert.equal(all.ok, true)
  assert.equal(all.removed, 1)
  assert.deepEqual(packs.trashOverview().entries, [])
  assert.deepEqual(packs.purgeTrash({}), { ok: true, removed: 0, freed: 0 })
})

test('paths / ensure：非法 id 直接 throw；重复 ensure 幂等', () => {
  const { dir, packs } = setup()
  assert.equal(isValidPackId('p-abc123'), true)
  assert.equal(isValidPackId('P-abc123'), false)
  for (const bad of ['P-abc123', 'p-1', '../x', '']) {
    assert.throws(() => packs.paths(bad), /非法人设包 id/)
  }
  assert.equal(packs.paths('p-abc123').root, path.join(dir, 'packs', 'p-abc123'))
  assert.deepEqual(packs.ensure(), { migrated: false })
  for (const sub of ['packs', '_trash']) {
    assert.equal(fs.existsSync(path.join(dir, sub)), true)
  }
})
