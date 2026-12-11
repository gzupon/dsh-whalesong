import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

import { appendLedger, ledgerPaths, readLedger, replayLedger } from '../lib/ledger.js'
import {
  archiveLedger,
  findArchivedRecord,
  ledgerArchivePaths,
  ledgerArchiveStatus,
  readLedgerArchive,
} from '../lib/ledger-archive.js'
import { removeDir, tempDir } from './helpers.mjs'

const record = (id, text, extra = {}) => ({
  id,
  text,
  kind: 'memory',
  partition: 'core',
  status: 'active',
  at: '2026-12-10T00:00:00.000Z',
  ...extra,
})

test('ledger-archive：切 segment、物化 snapshot、保留原账本', () => {
  const dir = tempDir('ledger-archive-')
  try {
    appendLedger(dir, [
      { schema: 'whalesong/ledger@1', op: 'upsert', at: '2026-12-10T00:00:00Z', revision: 1, record: record('mem_a', '甲') },
      { schema: 'whalesong/ledger@1', op: 'upsert', at: '2026-12-10T01:00:00Z', revision: 2, record: record('mem_b', '乙', { aliases: ['mem_a'] }) },
      { schema: 'whalesong/ledger@1', op: 'status', at: '2026-12-10T02:00:00Z', revision: 3, id: 'mem_b', status: 'stale' },
    ])
    const before = fs.readFileSync(ledgerPaths(dir).ledger, 'utf8')
    const archived = archiveLedger(dir, { segmentSize: 2, now: Date.parse('2026-12-11T00:00:00Z') })
    assert.equal(archived.ok, true)
    assert.equal(archived.segments.length, 2)
    assert.equal(archived.entryCount, 3)
    assert.equal(archived.revision, 3)
    assert.equal(fs.readFileSync(ledgerPaths(dir).ledger, 'utf8'), before)

    const readBack = readLedgerArchive(dir)
    assert.equal(readBack.ok, true)
    assert.equal(readBack.entries.length, 3)
    assert.deepEqual(replayLedger(readBack.entries), replayLedger(readLedger(dir).entries))
    assert.equal(ledgerArchiveStatus(dir).segments, 2)
    assert.equal(ledgerArchiveStatus(dir).entryCount, 3)

    const snapshot = JSON.parse(fs.readFileSync(ledgerArchivePaths(dir).snapshot, 'utf8'))
    assert.equal(snapshot.records.length, 2)
    assert.equal(snapshot.records.find((row) => row.id === 'mem_b').status, 'stale')

    const latest = findArchivedRecord(dir, 'mem_b')
    assert.equal(latest.op, 'status')
    assert.equal(latest.revision, 3)
    assert.equal(latest.entry.status, 'stale')
    const viaAlias = findArchivedRecord(dir, 'mem_a')
    assert.equal(viaAlias.id, 'mem_b')
    assert.equal(viaAlias.op, 'status')

    // 索引查询不该依赖 snapshot：删掉它，按 id 仍能命中。
    fs.rmSync(ledgerArchivePaths(dir).snapshot)
    const withoutSnapshot = findArchivedRecord(dir, 'mem_b')
    assert.equal(withoutSnapshot.op, 'status')
    assert.equal(withoutSnapshot.entry.status, 'stale')
    assert.equal(ledgerArchiveStatus(dir).segments, 2)
  } finally { removeDir(dir) }
})

test('ledger-archive：空账本拒绝归档，不落半截', () => {
  const dir = tempDir('ledger-archive-empty-')
  try {
    const result = archiveLedger(dir)
    assert.equal(result.ok, false)
    assert.equal(result.reason, 'ledger_empty')
    assert.equal(fs.existsSync(ledgerArchivePaths(dir).manifest), false)
  } finally { removeDir(dir) }
})
