import test from 'node:test'
import assert from 'node:assert/strict'

import { recordPushEvent, readPushEvents, renderPushSection, pushStatus } from '../lib/push.js'
import { tempDir, removeDir } from './helpers.mjs'

const NOW = Date.parse('2026-12-11T04:00:00.000Z')
const at = (offsetMs) => new Date(NOW + offsetMs).toISOString()

test('push：同 kind+key+分钟去重，读回顺序稳定', () => {
  const dir = tempDir('push-')
  try {
    assert.equal(recordPushEvent(dir, { kind: 'workboard', key: 'claim:a', summary: 'claim A', at: at(-1000) }).ok, true)
    const dup = recordPushEvent(dir, { kind: 'workboard', key: 'claim:a', summary: 'claim A again', at: at(-2000) })
    assert.equal(dup.ok, true)
    assert.equal(dup.duplicate, true)
    assert.equal(recordPushEvent(dir, { kind: 'workboard', key: 'bump:1.0.0', summary: 'bump 0.9.0 → 1.0.0', at: at(-900) }).ok, true)
    const rows = readPushEvents(dir)
    assert.equal(rows.length, 2)
    assert.equal(rows[0].key, 'claim:a')
    assert.equal(rows[1].key, 'bump:1.0.0')
    assert.equal(pushStatus(dir).count, 2)
  } finally { removeDir(dir) }
})

test('push：按会话游标取一次，第二次为空；会话之间互不抢', () => {
  const dir = tempDir('push-')
  try {
    recordPushEvent(dir, { kind: 'ingest', key: 'stale:1', summary: '上游缺失 3 条，已标 stale', at: at(-60_000) })
    recordPushEvent(dir, { kind: 'workboard', key: 'bump:1.1.0', summary: 'bump 1.0.0 → 1.1.0', at: at(-30_000) })
    recordPushEvent(dir, { kind: 'ingest', key: 'old:1', summary: '这条超出窗口，不该出现', at: at(-20 * 60_000) })

    const first = renderPushSection(dir, 's1', { now: NOW })
    assert.match(first, /最近动静/)
    assert.match(first, /上游缺失 3 条/)
    assert.match(first, /bump 1\.0\.0 → 1\.1\.0/)
    assert.equal(first.includes('超出窗口'), false)

    assert.equal(renderPushSection(dir, 's1', { now: NOW }), '')
    const other = renderPushSection(dir, 's2', { now: NOW })
    assert.match(other, /最近动静/)
  } finally { removeDir(dir) }
})

test('push：最多给 5 条，多的取最近', () => {
  const dir = tempDir('push-')
  try {
    for (let index = 0; index < 7; index += 1) {
      recordPushEvent(dir, { kind: 'workboard', key: `claim:${index}`, summary: `事件 ${index}`, at: at(-120_000 + index * 1000) })
    }
    const text = renderPushSection(dir, 's1', { now: NOW })
    assert.equal((text.match(/^- \[/gm) ?? []).length, 5)
    assert.equal(text.includes('事件 0'), false)
    assert.equal(text.includes('事件 6'), true)
  } finally { removeDir(dir) }
})
