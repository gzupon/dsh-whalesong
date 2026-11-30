/**
 * lib/migrate.js —— 旧数据扫描与导入。
 * 两条铁律：扫描只读；导入只认候选 id（路径由服务端扫描得到，客户端递不进来）。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { createPackStore } from '../lib/packs.js'
import { importLegacy, scanLegacy } from '../lib/migrate.js'
import { verifyChain } from '../lib/seal.js'
import * as store from '../lib/store.js'

const dirs = []
function tmp(prefix = 'fish-migrate-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  dirs.push(dir)
  return dir
}
test.after(() => {
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true })
})

const NOW = 1700000000000
const PERSONA = `# 角色卡：小鲸鱼

我是小鲸鱼，21 岁，大学生。

## 我在意
- 不替人撒谎
`
const EMPTY_PERSONA = '   \n'

function write(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, text)
}

function writeJson(file, value) {
  write(file, `${JSON.stringify(value, null, 2)}\n`)
}

const LEGACY_RECORDS = {
  records: [
    { id: 'r1', text: '旧记忆一', createdAt: '2026-01-01T00:00:00.000Z', pinned: true, importance: 90 },
    { id: 'r2', title: '旧记忆二', createdAt: '2026-02-02T00:00:00.000Z', importance: 10 },
    { id: 'r3', text: '   ' },
  ],
}

/** 旧「鱼的记忆」：persona.md 是空壳，正文在 persona.full.md。 */
function portHome() {
  const home = tmp()
  write(path.join(home, 'surfcore-port', 'persona.md'), EMPTY_PERSONA)
  write(path.join(home, 'surfcore-port', 'persona.full.md'), PERSONA)
  writeJson(path.join(home, 'surfcore-port', 'memory', 'memory-card.json'), LEGACY_RECORDS)
  return home
}

test('scanLegacy：surfcore-port 认 persona.full.md 回退、记忆条数与可导性', () => {
  const home = portHome()
  const candidates = scanLegacy({ dshHome: home })
  assert.equal(candidates.length, 1)
  const candidate = candidates[0]
  assert.equal(candidate.id, 'surfcore-port')
  assert.equal(candidate.kind, 'surfcore-port')
  assert.equal(candidate.importable, true)
  assert.equal(candidate.chars, PERSONA.length)
  // 预览按「记录条数」数（含空文本行）；真正导入时会过滤掉空文本，见下面的 import 用例
  assert.equal(candidate.memories, 3)
  assert.ok(candidate.personaPath.startsWith(path.resolve(home)), '扫描给出的路径必须在 dshHome 里')
  assert.match(candidate.personaPath, /persona\.full\.md$/)
  assert.equal(candidate.memoryPath, path.join(home, 'surfcore-port', 'memory', 'memory-card.json'))
  assert.ok(candidate.note.includes('旧记忆卡'))
  assert.equal(candidate.label, '旧「鱼的记忆」(surfcore-port)')
})

test('scanLegacy：surfcore-character 一个目录一套，名字优先 current.json / index.json', () => {
  const home = tmp()
  const chars = path.join(home, 'surfcore', 'characters')
  write(path.join(chars, 'alice', 'persona.md'), PERSONA)
  writeJson(path.join(chars, 'alice', 'memory', 'memory-card.json'), { records: [{ text: '爱丽丝的旧记忆' }] })
  write(path.join(chars, 'bob', 'persona.md'), EMPTY_PERSONA)
  write(path.join(chars, 'carol', 'persona.md'), PERSONA)
  writeJson(path.join(chars, 'dave', 'memory', 'memory-card.json'), { records: [{ text: '只有记忆没有人设' }] })
  writeJson(path.join(chars, 'current.json'), { id: 'alice', name: '爱丽丝' })
  writeJson(path.join(chars, 'index.json'), { characters: [{ id: 'carol', name: '卡罗' }] })

  const candidates = scanLegacy({ dshHome: home })
  assert.deepEqual(candidates.map((row) => row.id), ['char-alice', 'char-bob', 'char-carol', 'char-dave'])
  for (const candidate of candidates) assert.equal(candidate.kind, 'surfcore-character')

  const alice = candidates.find((row) => row.id === 'char-alice')
  assert.equal(alice.label, '旧角色包 爱丽丝', 'current.json 里的名字优先')
  assert.equal(alice.importable, true)
  assert.equal(alice.memories, 1)
  assert.ok(alice.note.includes('一起导入'))

  const carol = candidates.find((row) => row.id === 'char-carol')
  assert.equal(carol.label, '旧角色包 卡罗', 'index.json 里的名字兜底')
  assert.equal(carol.importable, true)

  const bob = candidates.find((row) => row.id === 'char-bob')
  assert.equal(bob.importable, false, '空壳 persona.md 不算可导')
  assert.equal(bob.chars, EMPTY_PERSONA.length, 'chars 是原文长度（空壳只有空白也算长度）')
  assert.match(bob.personaPath, /bob[\\/]persona\.md$/, '空文件仍会报出路径，方便 note 里说明')
  assert.match(bob.note, /没有可读的 persona\.md/)

  const dave = candidates.find((row) => row.id === 'char-dave')
  assert.equal(dave.importable, false)
  assert.equal(dave.personaPath, null, '连人设文件都没有时返回 null')
  assert.equal(dave.memories, 1)
})

test('scanLegacy：self-core 只认投影 md；只剩 self.db 时 importable:false', () => {
  const mdHome = tmp()
  write(path.join(mdHome, 'self', 'self-pack.md'), PERSONA)
  const [withMd] = scanLegacy({ dshHome: mdHome })
  assert.equal(withMd.id, 'self-core')
  assert.equal(withMd.kind, 'self-core')
  assert.equal(withMd.importable, true)
  assert.equal(withMd.memoryPath, null)
  assert.equal(withMd.memories, 0)
  assert.ok(withMd.note.includes('self.db'))

  const dbHome = tmp()
  write(path.join(dbHome, 'self', 'self.db'), 'SQLite format 3\u0000binary-ish')
  const [withDb] = scanLegacy({ dshHome: dbHome })
  assert.equal(withDb.importable, false)
  assert.equal(withDb.personaPath, null)
  assert.equal(withDb.chars, 0)
  assert.match(withDb.note, /SQLite/)
  assert.match(withDb.note, /导不了/)
})

test('importLegacy：只认候选 id，路径样 id 找不到；不可导/缺文件/no-store 各自拒绝', () => {
  const home = portHome()
  const candidates = scanLegacy({ dshHome: home })
  const stateDir = tmp()
  const packStore = createPackStore({ stateDir, now: () => NOW })
  packStore.ensure()

  assert.deepEqual(importLegacy({ candidateId: 'nope', candidates, store: packStore }), { ok: false, reason: 'candidate-not-found' })
  assert.deepEqual(
    importLegacy({ candidateId: candidates[0].personaPath, candidates, store: packStore }),
    { ok: false, reason: 'candidate-not-found' },
    '把文件路径当 id 递进来也必须找不到（不认外部路径）',
  )
  assert.deepEqual(importLegacy({ candidateId: '/etc/passwd', candidates, store: packStore }), { ok: false, reason: 'candidate-not-found' })
  assert.deepEqual(importLegacy({ candidateId: 'surfcore-port', candidates }), { ok: false, reason: 'no-store' })
  assert.equal(packStore.list().length, 0, '失败的导入不该留下包')

  const dbHome = tmp()
  write(path.join(dbHome, 'self', 'self.db'), 'SQLite format 3\u0000')
  const [selfCandidate] = scanLegacy({ dshHome: dbHome })
  assert.deepEqual(importLegacy({ candidateId: 'self-core', candidates: [selfCandidate], store: packStore }), {
    ok: false,
    reason: 'not-importable',
  })

  // 扫描后文件被删：导入必须重新读盘，报 persona-missing 而不是硬导一个空人设
  const staleHome = portHome()
  const stale = scanLegacy({ dshHome: staleHome })
  fs.rmSync(path.join(staleHome, 'surfcore-port', 'persona.full.md'))
  assert.deepEqual(importLegacy({ candidateId: 'surfcore-port', candidates: stale, store: packStore }), {
    ok: false,
    reason: 'persona-missing',
  })
})

test('importLegacy：导入后包存在、记忆卡 v2 链可 verify、旧记忆落卡', () => {
  const home = portHome()
  const candidates = scanLegacy({ dshHome: home })
  const stateDir = tmp()
  const packStore = createPackStore({ stateDir, now: () => NOW })
  packStore.ensure()

  const result = importLegacy({ candidateId: 'surfcore-port', candidates, store: packStore, now: NOW })
  assert.equal(result.ok, true)
  assert.match(result.packId, /^p-[a-z0-9]{4,32}$/)
  assert.equal(result.name, '小鲸鱼', '包名优先取人设里解析出的名字')
  assert.equal(result.imported, 2)
  assert.equal(result.version, 2)
  assert.equal(packStore.activeId(), result.packId, '第一个包应自动生效')

  const paths = packStore.paths(result.packId)
  assert.equal(fs.existsSync(paths.pack), true)
  assert.equal(store.readText(paths.input), PERSONA)
  assert.equal(store.readJson(paths.pack).name, '小鲸鱼')

  const versions = store.readJson(paths.versions('memory'))
  assert.deepEqual(versions.map((card) => card.version), [1, 2])
  assert.deepEqual(verifyChain('memory', versions), { ok: true })
  const head = store.readJson(paths.card('memory'))
  assert.equal(head.version, 2)
  assert.equal(head.prev, 'memory-v1')
  assert.equal(head.prevHash, versions[0].seal.hash)
  assert.match(head.seal.hash, /^sha256:[a-f0-9]{64}$/)

  const rows = head.payload.longTerm
  const first = rows.find((row) => row.text === '旧记忆一')
  const second = rows.find((row) => row.text === '旧记忆二')
  assert.equal(first.source, 'legacy')
  assert.equal(first.pinned, true)
  assert.equal(first.importance, 3, '旧 importance 90 应折成 3')
  assert.equal(first.at, '2026-01-01T00:00:00.000Z')
  assert.equal(second.pinned, false)
  assert.equal(second.importance, 1, '旧 importance 10 应折成 1')
  assert.equal(rows.some((row) => !row.text.trim()), false)
})
