/**
 * lib/seal.js —— 三张卡片的封条与版本链。
 * 封条是「不可改」的唯一依据，所以这里的重点全在：改哪一处、报哪个错。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import * as store from '../lib/store.js'
import {
  cardHash,
  deadRecord,
  headOf,
  loadChain,
  sealCard,
  sealableBody,
  verifyCard,
  verifyChain,
} from '../lib/seal.js'

const dirs = []
function tmp(prefix = 'fish-seal-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  dirs.push(dir)
  return dir
}
test.after(() => {
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true })
})

const AT = '2026-01-01T00:00:00.000Z'

/** 一条三卡链（payload 简单到能一眼看出改动）。 */
function chain(kind = 'memory', count = 3) {
  const versions = []
  let prev = null
  for (let version = 1; version <= count; version += 1) {
    const card = sealCard({
      kind,
      version,
      prev: prev ? `${kind}-v${prev.version}` : null,
      prevHash: prev ? prev.seal.hash : null,
      payload: { step: version },
      createdAt: AT,
    })
    versions.push(card)
    prev = card
  }
  return versions
}

test('sealCard：v1 的 prev/prevHash 必为 null；v2+ 按 kind-vN 推出，hash 只算 7 个字段', () => {
  const card = sealCard({ kind: 'memory', version: 1, payload: { a: 1 }, createdAt: AT })
  assert.equal(card.schema, 'fish-memory/card@1')
  assert.equal(card.prev, null)
  assert.equal(card.prevHash, null)
  assert.equal(card.sealed, true)
  assert.equal(card.seal.algo, 'sha256')
  assert.equal(card.seal.at, AT)
  assert.match(card.seal.hash, /^sha256:[a-f0-9]{64}$/)
  assert.equal(cardHash(card), card.seal.hash)

  const first = sealCard({ kind: 'persona', version: 1, payload: { a: 1 }, createdAt: AT })
  const second = sealCard({ kind: 'persona', version: 2, prevHash: first.seal.hash, payload: { a: 2 }, createdAt: AT })
  assert.equal(second.prev, 'persona-v1')
  assert.equal(second.prevHash, first.seal.hash)
  // 封条本身不进 hash：改 sealed/seal 不影响复算
  assert.equal(cardHash({ ...second, sealed: false, seal: null }), cardHash(second))
  assert.deepEqual(Object.keys(sealableBody(second)), ['schema', 'kind', 'version', 'createdAt', 'prev', 'prevHash', 'payload'])
})

test('verifyCard：正常卡通过；结构/封条坏了报 bad-seal；payload 被改报 hash-mismatch', () => {
  const [v1] = chain('memory', 1)
  assert.deepEqual(verifyCard(v1), { ok: true })
  assert.equal(verifyCard(null).reason, 'bad-seal')
  assert.equal(verifyCard({ ...v1, schema: 'other' }).reason, 'bad-seal')
  assert.equal(verifyCard({ ...v1, prev: 'memory-v0' }).reason, 'bad-seal')
  assert.equal(verifyCard({ ...v1, sealed: false }).reason, 'bad-seal')
  assert.equal(verifyCard({ ...v1, seal: null }).reason, 'bad-seal')

  const tampered = verifyCard({ ...v1, payload: { step: 999 } })
  assert.equal(tampered.ok, false)
  assert.equal(tampered.reason, 'hash-mismatch')
  assert.equal(tampered.expected, v1.seal.hash)
  assert.notEqual(tampered.actual, v1.seal.hash)
})

test('verifyChain：三卡连续通过', () => {
  const versions = chain('character', 3)
  assert.deepEqual(verifyChain('character', versions), { ok: true })
  assert.equal(headOf(versions).version, 3)
})

test('verifyChain：中间一版 payload 被改 → hash-mismatch + 版本号', () => {
  const versions = chain('memory', 3)
  versions[1] = { ...versions[1], payload: { step: 999 } }
  const result = verifyChain('memory', versions)
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'hash-mismatch')
  assert.equal(result.version, 2)
  assert.equal(result.expected, versions[1].seal.hash)
})

test('verifyChain：prev 被改 → chain-broken（不是 hash-mismatch）', () => {
  const versions = chain('memory', 3)
  versions[1] = { ...versions[1], prev: 'memory-v3' }
  const result = verifyChain('memory', versions)
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'chain-broken')
  assert.equal(result.version, 2)
  assert.equal(result.expected, 'memory-v1')
  assert.equal(result.actual, 'memory-v3')
})

test('verifyChain：prevHash 被改 → chain-broken，expected 是上一版 hash', () => {
  const versions = chain('memory', 2)
  versions[1] = { ...versions[1], prevHash: null }
  const result = verifyChain('memory', versions)
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'chain-broken')
  assert.equal(result.version, 2)
  assert.equal(result.expected, versions[0].seal.hash)
  assert.equal(result.actual, null)
})

test('verifyChain：空链 chain-empty；首版 prev 非空 chain-broken；sealed=false bad-seal', () => {
  assert.equal(verifyChain('memory', []).reason, 'chain-empty')
  assert.equal(verifyChain('memory', null).reason, 'chain-empty')
  const [v1] = chain('memory', 1)
  assert.equal(verifyChain('memory', [{ ...v1, prev: 'memory-v0' }]).reason, 'chain-broken')
  assert.equal(verifyChain('memory', [{ ...v1, version: 2, prevHash: v1.seal.hash }]).reason, 'chain-broken')
  assert.equal(verifyChain('memory', [{ ...v1, sealed: false }]).reason, 'bad-seal')
})

test('loadChain / headOf / deadRecord：读版本文件、空链没有 head、死档只记元数据', () => {
  const dir = tmp()
  const paths = store.packPaths(dir, 'p-abc123')
  assert.deepEqual(loadChain(store, paths, 'memory'), [])

  const versions = chain('memory', 2)
  store.writeJson(paths.versions('memory'), versions)
  assert.equal(loadChain(store, paths, 'memory').length, 2)
  assert.deepEqual(loadChain(store, paths, 'persona'), [])
  assert.equal(headOf(versions).version, 2)
  assert.equal(headOf([]), null)

  const dead = deadRecord({ kind: 'memory', version: 2, reason: 'hash-mismatch', expected: 'a', actual: 'b', now: 1700000000000 })
  assert.equal(dead.dead, true)
  assert.equal(dead.verdict, '死档')
  assert.equal(dead.version, 2)
  assert.equal(dead.at, '2023-11-14T22:13:20.000Z')
})
