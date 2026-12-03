import test from 'node:test'
import assert from 'node:assert/strict'

import { cardHash, sealCard, verifyCard, verifyChain } from '../lib/seal.js'

function card(overrides = {}) {
  return sealCard({
    kind: 'memory',
    version: 1,
    createdAt: Date.parse('2026-12-01T00:00:00.000Z'),
    payload: { longTerm: [], substrate: { curiosity: 50 } },
    ...overrides,
  })
}

test('sealCard：v1 没有前驱，hash 是 sha256', () => {
  const sealed = card()
  assert.equal(sealed.prev, null)
  assert.equal(sealed.prevHash, null)
  assert.match(sealed.seal.hash, /^sha256:[a-f0-9]{64}$/)
  assert.equal(verifyCard(sealed).ok, true)
})

test('verifyCard：改名前的旧 schema 仍可验（hash 按卡上原值复算）', () => {
  const sealed = card()
  const legacy = JSON.parse(JSON.stringify(sealed))
  legacy.schema = 'fish-memory/card@1'
  legacy.payload.schema = 'dsh-fish-memory/payload@1'
  legacy.seal.hash = cardHash(legacy)
  assert.equal(verifyCard(legacy).ok, true)
})

test('verifyCard：改一个字节就 hash-mismatch', () => {
  const sealed = card()
  const tampered = JSON.parse(JSON.stringify(sealed))
  tampered.payload.substrate.curiosity = 99
  const result = verifyCard(tampered)
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'hash-mismatch')
})

test('verifyChain：v1 → v2 串得上', () => {
  const v1 = card()
  const v2 = card({ version: 2, prev: 'memory-v1', prevHash: v1.seal.hash })
  assert.equal(verifyChain('memory', [v1, v2]).ok, true)
})

test('verifyChain：prevHash 不指向前一版 → chain-broken', () => {
  const v1 = card()
  const v2 = card({ version: 2, prev: 'memory-v1', prevHash: 'sha256:' + '0'.repeat(64) })
  const result = verifyChain('memory', [v1, v2])
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'chain-broken')
  assert.equal(result.version, 2)
})

test('verifyChain：空链是 chain-empty', () => {
  assert.equal(verifyChain('memory', []).reason, 'chain-empty')
})

test('cardHash：同内容同 hash，封条不参与计算', () => {
  const a = card()
  const b = { ...a, seal: { ...a.seal, at: '2099-01-01T00:00:00.000Z' } }
  assert.equal(cardHash(a), cardHash(b))
})
