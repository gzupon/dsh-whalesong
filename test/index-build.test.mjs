import test from 'node:test'
import assert from 'node:assert/strict'

import { INDEX_SCHEMA, PREVIEW_MAX, buildIndex, preview } from '../lib/index.js'

const NOW = Date.parse('2026-12-02T00:00:00.000Z')

function fixture() {
  return {
    memory: {
      longTerm: [
        { id: 'mem-a', text: 'x'.repeat(200), pinned: false, at: '2026-11-30T00:00:00.000Z', field: 'fact', source: 'seed' },
        { id: 'mem-b', text: '喜欢海', pinned: true, at: '2026-11-01T00:00:00.000Z', field: 'preference', source: 'diary' },
      ],
      events: [
        { id: 'fish:e1', kind: 'heard', source: 'fish', at: '2026-12-01T00:00:00.000Z', text: '事件一' },
        { id: 'fish:e2', kind: 'heard', source: 'fish', at: '2026-12-01T00:00:00.000Z', text: '事件二' },
      ],
    },
    persona: { identity: { summary: '21 岁，大学生' }, values: [{ text: '护短' }, { text: '有主见' }] },
    character: { traits: [{ key: '嘴碎', strength: 68 }] },
    builtAt: '2026-12-02T00:00:00.000Z',
    now: NOW,
  }
}

test('buildIndex：每条只留预览 + 指针，带标签和权重', () => {
  const index = buildIndex(fixture())
  assert.equal(index.schema, INDEX_SCHEMA)
  assert.equal(index.counts.events, 2)
  assert.equal(index.items.every((row) => row.text.length <= PREVIEW_MAX), true)
  const mem = index.items.find((row) => row.id === 'mem-a')
  assert.equal(mem.text.length, PREVIEW_MAX)
  assert.equal(mem.source.card, 'memory')
  assert.equal(mem.source.ref, 'seed')
  assert.ok(mem.tags.length > 0)
  assert.ok(mem.weight > 0)
})

test('buildIndex：确定性与钉住优先', () => {
  const first = buildIndex(fixture())
  const second = buildIndex(fixture())
  assert.equal(JSON.stringify(first), JSON.stringify(second))
  assert.equal(first.items[0].pinned, true)
})

test('preview：折空白、截断', () => {
  assert.equal(preview('  a\n\n b  ', 10), 'a b')
  assert.equal(preview('字'.repeat(80)).length, PREVIEW_MAX)
})

test('权重：命中加分、越久越衰减、钉住有加成', () => {
  const now = NOW
  const base = buildIndex(fixture())
  const plain = base.items.find((row) => row.id === 'mem-a')
  const pinned = base.items.find((row) => row.id === 'mem-b')
  assert.ok(pinned.weight > plain.weight)

  const recent = buildIndex({
    ...fixture(),
    access: { schema: 'dsh-whalesong/access@1', items: { 'mem-a': { hits: 4, last: '2026-12-02T00:00:00.000Z' } } },
    weights: { halfLifeDays: 30, reinforceGain: 0.25, pinnedBoost: 0.5 },
  }).items.find((row) => row.id === 'mem-a')
  assert.ok(recent.weight > plain.weight)
  assert.equal(recent.hits, 4)

  const stale = buildIndex({
    ...fixture(),
    access: { schema: 'dsh-whalesong/access@1', items: { 'mem-a': { hits: 4, last: '2026-09-01T00:00:00.000Z' } } },
    weights: { halfLifeDays: 30, reinforceGain: 0.25, pinnedBoost: 0.5 },
  }).items.find((row) => row.id === 'mem-a')
  assert.ok(stale.weight < recent.weight)
  assert.ok(stale.weight > plain.weight - 0.001)
})
