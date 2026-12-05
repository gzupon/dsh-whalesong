import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

import { appendLedger, contentHashOf, entriesFromCards, identityKeyOf, ledgerPaths, readCursor, readLedger, readRecords, replayLedger, writeCursor, writeRecords } from '../lib/ledger.js'
import { tempDir, removeDir } from './helpers.mjs'

test('ledger：追加、重放、identityKey 合并与旧 id 别名', () => {
  const dir = tempDir('ledger-')
  try {
    const base = { source: 'people', key: '林间', id: 'mem-old', text: '林间第一次见', status: 'active' }
    assert.equal(identityKeyOf(base), 'people:林间')
    appendLedger(dir, [{ schema: 'whalesong/ledger@1', op: 'upsert', at: '2026-12-01T00:00:00Z', record: { ...base, contentHash: contentHashOf(base.text) } }])
    appendLedger(dir, [{ schema: 'whalesong/ledger@1', op: 'upsert', at: '2026-12-02T00:00:00Z', record: { ...base, id: 'mem-new', text: '林间第二次见' } }])
    const loaded = readLedger(dir)
    assert.equal(loaded.ok, true)
    const records = replayLedger(loaded.entries)
    assert.equal(records.length, 1)
    assert.equal(records[0].id, 'mem-new')
    assert.equal(records[0].identityKey, 'people:林间')
    assert.deepEqual(records[0].aliases, ['mem-old'])
    assert.ok(records[0].contentHash)
  } finally {
    removeDir(dir)
  }
})

test('ledger：records.json / ingest-cursor.json 可写可读', () => {
  const dir = tempDir('ledger-')
  try {
    writeRecords(dir, [{ id: 'm1', text: '一条' }], 3)
    writeCursor(dir, { source: 'dsh-fish', at: '2026-12-04T00:00:00Z', files: [] })
    const records = readRecords(dir)
    assert.equal(records.revision, 3)
    assert.equal(records.count, 1)
    assert.equal(readCursor(dir).source, 'dsh-fish')
  } finally {
    removeDir(dir)
  }
})

test('ledger：cards 记录生成 upsert 条目', () => {
  const entries = entriesFromCards({
    memory: { payload: { longTerm: [{ id: 'mem-1', source: 'diary', key: 'd1', text: '日记' }], events: [{ id: 'fish:ev1', source: 'fish', text: '事件' }] } },
  }, { revision: 2 })
  assert.equal(entries.length, 2)
  assert.equal(entries[0].op, 'upsert')
  assert.equal(entries[0].record.identityKey, 'diary:d1')
  assert.ok(entries[0].record.contentHash)
})
