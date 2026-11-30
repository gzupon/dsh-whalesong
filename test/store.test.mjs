/**
 * lib/store.js —— 落盘底座。
 * 只测「字节层面必须稳定」的东西：canonicalJson / sha256 / 路径 / 原子写 / 备份轮转。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  SCHEMAS,
  appendJsonl,
  canonicalJson,
  dirSize,
  listDir,
  nowIso,
  packPaths,
  readJson,
  readJsonl,
  readText,
  removeDir,
  rootPaths,
  sha256Hex,
  writeJson,
  writeText,
} from '../lib/store.js'

const dirs = []
function tmp(prefix = 'fish-store-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  dirs.push(dir)
  return dir
}
test.after(() => {
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true })
})

test('canonicalJson：递归排序键、零空白', () => {
  assert.equal(canonicalJson({ b: 1, a: { d: 2, c: [3, 2] } }), '{"a":{"c":[3,2],"d":2},"b":1}')
  assert.equal(canonicalJson({ a: 1, b: 2 }), canonicalJson({ b: 2, a: 1 }))
  assert.equal(canonicalJson('中'), '"中"')
})

test('canonicalJson：undefined 丢掉、数组补 null、Date 转 ISO', () => {
  assert.equal(canonicalJson({ z: undefined, a: 1 }), '{"a":1}')
  assert.equal(canonicalJson([undefined, 1]), '[null,1]')
  assert.equal(canonicalJson(new Date('2026-01-01T00:00:00.000Z')), '"2026-01-01T00:00:00.000Z"')
  assert.equal(canonicalJson(undefined), 'null')
})

test('sha256Hex：sha256: 前缀 + 64 位小写 hex', () => {
  const empty = sha256Hex('')
  assert.equal(empty, 'sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855')
  assert.match(empty, /^sha256:[a-f0-9]{64}$/)
  assert.notEqual(sha256Hex('a'), sha256Hex('b'))
})

test('nowIso：毫秒 / Date / ISO 字符串都归一成 ISO', () => {
  assert.equal(nowIso(0), '1970-01-01T00:00:00.000Z')
  assert.equal(nowIso(new Date('2026-05-06T07:08:09.000Z')), '2026-05-06T07:08:09.000Z')
  assert.equal(nowIso('2026-05-06T07:08:09.000Z'), '2026-05-06T07:08:09.000Z')
})

test('packPaths / rootPaths：完整布局，非法包 id 直接 throw', () => {
  const dir = tmp()
  const paths = packPaths(dir, 'p-abc123')
  assert.equal(paths.root, path.join(dir, 'packs', 'p-abc123'))
  for (const key of ['pack', 'input', 'state', 'policy', 'tickets', 'events', 'memories', 'audit', 'auditLog', 'topics', 'readFish', 'cognitions', 'seals', 'changes', 'dead', 'backups', 'archive', 'cardsDir']) {
    assert.equal(typeof paths[key], 'string', `缺少 ${key}`)
  }
  assert.equal(paths.card('memory'), path.join(paths.cardsDir, 'memory.json'))
  assert.equal(paths.versions('character'), path.join(paths.cardsDir, 'character.versions.json'))
  assert.equal(SCHEMAS.card, 'fish-memory/card@1')

  const root = rootPaths(dir)
  assert.equal(root.root, path.resolve(dir))
  assert.equal(root.active, path.join(dir, 'active.json'))
  assert.equal(root.packs, path.join(dir, 'packs'))
  assert.equal(root.trash, path.join(dir, '_trash'))

  for (const bad of ['', '../x', 'p-', 'p-ABCDEF', 'p-1', 'p_' + 'a'.repeat(4), 'p-abc/../x']) {
    assert.throws(() => packPaths(dir, bad), /bad pack id/, `应拒绝 ${JSON.stringify(bad)}`)
  }
  assert.throws(() => paths.card('nope'), /bad card kind/)
})

test('writeJson：原子写、覆盖可读、不残留临时文件', () => {
  const dir = tmp()
  const file = path.join(dir, 'nested', 'state.json')
  const first = writeJson(file, { a: 1 })
  const second = writeJson(file, { a: 2 })
  assert.deepEqual(first, { ok: true, file, bytes: first.bytes })
  assert.ok(first.bytes > 0 && second.bytes > 0)
  assert.deepEqual(readJson(file), { a: 2 })
  const names = fs.readdirSync(path.dirname(file))
  assert.deepEqual(names.filter((name) => name.includes('.tmp-')), [])
})

test('writeJson：backup=true 时轮转，同一文件只留 10 份', () => {
  const dir = tmp()
  const file = path.join(dir, 'state.json')
  for (let index = 0; index < 13; index += 1) {
    const result = writeJson(file, { index }, { backup: index > 0 })
    assert.equal(result.ok, true)
  }
  const backups = fs.readdirSync(dir).filter((name) => name.startsWith('state.json.bak-'))
  assert.equal(backups.length, 10)
})

test('appendJsonl / readJsonl：追加补换行、坏行只计数', () => {
  const dir = tmp()
  const file = path.join(dir, 'events.jsonl')
  const one = appendJsonl(file, { a: 1 })
  assert.equal(one.ok, true)
  assert.ok(one.bytes > 0)
  fs.appendFileSync(file, 'not-json\n{"broken":\n')
  appendJsonl(file, { a: 2 })
  const text = fs.readFileSync(file, 'utf8')
  assert.ok(text.endsWith('\n'), '追加后应该以换行收尾')
  const { rows, bad } = readJsonl(file)
  assert.deepEqual(rows, [{ a: 1 }, { a: 2 }])
  assert.equal(bad, 2)
  assert.equal(appendJsonl(file, undefined).ok, false)
})

test('readJson / readText / dirSize / listDir / removeDir：坏文件给兜底，删目录不留渣', () => {
  const dir = tmp()
  const broken = path.join(dir, 'broken.json')
  fs.writeFileSync(broken, '{ not json')
  assert.equal(readJson(broken, 'FALLBACK'), 'FALLBACK')
  assert.equal(readJson(path.join(dir, 'missing.json'), 'MISS'), 'MISS')
  assert.equal(readText(path.join(dir, 'missing.txt'), 'TXT'), 'TXT')
  assert.ok(readText(broken).includes('not json'))

  const sub = path.join(dir, 'sub')
  writeText(path.join(sub, 'a.txt'), '一二三')
  assert.ok(dirSize(sub) > 0)
  assert.deepEqual(listDir(sub), ['a.txt'])
  removeDir(sub)
  assert.equal(fs.existsSync(sub), false)
  assert.equal(listDir(sub).length, 0)
  assert.equal(writeText('', 'x').ok, false)
})
