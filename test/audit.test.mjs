import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'

import { appendAudit, auditPath, findIdempotent } from '../lib/audit.js'
import { tempDir, removeDir } from './helpers.mjs'

test('audit：幂等键派生索引命中后不读 jsonl', () => {
  const dir = tempDir('audit-index-')
  try {
    const appended = appendAudit(dir, {
      action: 'write',
      revision: 1,
      idempotencyKey: 'key-indexed',
      summary: { pendingId: 'pending-1' },
    })
    assert.equal(appended.ok, true)
    fs.rmSync(auditPath(dir), { force: true })
    const row = findIdempotent(dir, 'key-indexed')
    assert.equal(row.action, 'write')
    assert.equal(row.revision, 1)
    assert.equal(row.summary.pendingId, 'pending-1')
  } finally { removeDir(dir) }
})

test('audit：旧台账无索引时回退全量扫并补索引', () => {
  const dir = tempDir('audit-legacy-')
  try {
    fs.writeFileSync(auditPath(dir), JSON.stringify({
      schema: 'whalesong/audit@1',
      action: 'build',
      revision: 2,
      idempotencyKey: 'key-legacy',
      summary: { versions: { memory: 2 } },
    }) + '\n', 'utf8')
    const legacy = findIdempotent(dir, 'key-legacy')
    assert.equal(legacy.action, 'build')
    fs.rmSync(auditPath(dir), { force: true })
    assert.equal(findIdempotent(dir, 'key-legacy').revision, 2)
  } finally { removeDir(dir) }
})
