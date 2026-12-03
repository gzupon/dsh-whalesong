import test from 'node:test'
import assert from 'node:assert/strict'

import { headOf, makeCard, verifyCard, verifyChain } from '../lib/seal.js'

function card(overrides = {}) {
  return makeCard({
    kind: 'memory',
    version: 1,
    createdAt: Date.parse('2026-12-01T00:00:00.000Z'),
    payload: { longTerm: [], substrate: { curiosity: 50 } },
    ...overrides,
  })
}

test('makeCard：v1 没有前驱，也不再带封条', () => {
  const row = card()
  assert.equal(row.schema, 'whalesong/card@2')
  assert.equal(row.prev, null)
  assert.equal('seal' in row, false)
  assert.equal('sealed' in row, false)
  assert.equal(verifyCard(row).ok, true)
})

test('verifyCard：旧版带封条的卡仍可读（封条字段忽略）', () => {
  const row = card()
  const legacy = { ...row, schema: 'fish-memory/card@1', sealed: true, seal: { algo: 'sha256', hash: 'sha256:' + '0'.repeat(64), at: row.createdAt } }
  assert.equal(verifyCard(legacy).ok, true)
})

test('verifyCard：删了封条就不再校验 payload（手改不再被发现）', () => {
  const row = card()
  const tampered = JSON.parse(JSON.stringify(row))
  tampered.payload.substrate.curiosity = 99
  assert.equal(verifyCard(tampered).ok, true)
})

test('verifyCard：结构不对仍然拒（缺字段 / v1 带前驱 / 版本非法）', () => {
  assert.equal(verifyCard({}).ok, false)
  const v1 = card()
  assert.equal(verifyCard({ ...v1, prev: 'memory-v0' }).ok, false)
  assert.equal(verifyCard({ ...v1, version: 0 }).ok, false)
  assert.equal(verifyCard({ ...v1, kind: 'other' }).ok, false)
})

test('verifyChain：v1 → v2 串得上', () => {
  const v1 = card()
  const v2 = card({ version: 2, prev: 'memory-v1' })
  assert.equal(verifyChain('memory', [v1, v2]).ok, true)
})

test('verifyChain：prev 指错 / 版本跳号 → chain-broken', () => {
  const v1 = card()
  const badPrev = card({ version: 2, prev: 'memory-v9' })
  const broken = verifyChain('memory', [v1, badPrev])
  assert.equal(broken.ok, false)
  assert.equal(broken.reason, 'chain-broken')
  assert.equal(broken.version, 2)

  const gap = card({ version: 3, prev: 'memory-v2' })
  const jump = verifyChain('memory', [v1, gap])
  assert.equal(jump.ok, false)
  assert.equal(jump.reason, 'chain-broken')
})

test('verifyChain：空链是 chain-empty', () => {
  assert.equal(verifyChain('memory', []).reason, 'chain-empty')
})

test('headOf：取链尾，空链没有 head', () => {
  assert.equal(headOf([]), null)
  const v1 = card()
  const v2 = card({ version: 2, prev: 'memory-v1' })
  assert.equal(headOf([v1, v2]).version, 2)
})
