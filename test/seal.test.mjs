import assert from 'node:assert/strict'
import test from 'node:test'
import { canonicalJson, sha256Hex } from '../lib/store.js'
import {
  appendVersion,
  cardHash,
  deadRecord,
  sealCard,
  verifyCard,
  verifyChain,
} from '../lib/seal.js'

const AT = '2026-11-28T00:00:00.000Z'

test('canonicalJson 稳定：键序不同也同字节', () => {
  const a = canonicalJson({ b: 2, a: [1, { d: 4, c: 3 }] })
  const b = canonicalJson({ a: [1, { c: 3, d: 4 }], b: 2 })
  assert.equal(a, b)
  assert.equal(sha256Hex('x'), sha256Hex('x'))
})

test('封存：正文一改，复算立刻对不上', () => {
  const card = sealCard({ kind: 'memory', version: 1, payload: { hello: '鲸' }, createdAt: AT })
  assert.equal(card.sealed, true)
  assert.deepEqual(verifyCard(card), { ok: true, reason: 'ok', expected: card.seal.hash, actual: card.seal.hash })

  const tampered = { ...card, payload: { hello: '被人手改了' } }
  const check = verifyCard(tampered)
  assert.equal(check.ok, false)
  assert.equal(check.reason, 'hash-mismatch')
  assert.equal(check.expected, card.seal.hash)
  assert.notEqual(check.actual, card.seal.hash)
})

test('封条本身被改也算坏', () => {
  const card = sealCard({ kind: 'persona', version: 1, payload: { a: 1 }, createdAt: AT })
  const forged = { ...card, seal: { ...card.seal, hash: sha256Hex('伪造') } }
  assert.equal(verifyCard(forged).ok, false)
})

test('链：版本连续 + prev/prevHash 指向上一版', () => {
  const v1 = sealCard({ kind: 'character', version: 1, payload: { n: 1 }, createdAt: AT })
  const v2 = sealCard({ kind: 'character', version: 2, payload: { n: 2 }, createdAt: AT, prevCard: v1 })
  const v3 = sealCard({ kind: 'character', version: 3, payload: { n: 3 }, createdAt: AT, prevCard: v2 })
  const chain = appendVersion(appendVersion(appendVersion([], v1), v2), v3)
  const result = verifyChain('character', chain)
  assert.equal(result.ok, true)
  assert.equal(result.count, 3)
  assert.equal(result.head, v3.seal.hash)
  assert.equal(v2.prevHash, v1.seal.hash)
})

test('链断掉要指出哪一版、期望值和实际值', () => {
  const v1 = sealCard({ kind: 'memory', version: 1, payload: { n: 1 }, createdAt: AT })
  const v2 = sealCard({ kind: 'memory', version: 2, payload: { n: 2 }, createdAt: AT, prevCard: v1 })
  const broken = [v1, { ...v2, prevHash: sha256Hex('不是上一版') }]
  const result = verifyChain('memory', broken)
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'chain-break')
  assert.equal(result.version, 2)
  assert.equal(result.expected, v1.seal.hash)
})

test('版本跳号也算坏', () => {
  const v1 = sealCard({ kind: 'memory', version: 1, payload: {}, createdAt: AT })
  const v3 = sealCard({ kind: 'memory', version: 3, payload: {}, createdAt: AT, prevCard: v1 })
  const result = verifyChain('memory', [v1, v3])
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'version-gap')
  assert.equal(result.expected, 2)
})

test('死档记录只记元数据，带结论', () => {
  const record = deadRecord({ kind: 'memory', version: 2, reason: 'hash-mismatch', expected: 'a', actual: 'b' }, AT)
  assert.equal(record.verdict, '死档')
  assert.equal(record.expected, 'a')
  assert.equal(record.actual, 'b')
  assert.ok(record.note.includes('不覆盖'))
})

test('cardHash 不含 seal 自身', () => {
  const card = sealCard({ kind: 'memory', version: 1, payload: { a: 1 }, createdAt: AT })
  const moved = { ...card, seal: { ...card.seal, at: '2030-01-01T00:00:00.000Z' } }
  assert.equal(cardHash(moved), card.seal.hash)
})
