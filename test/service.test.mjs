import test from 'node:test'
import assert from 'node:assert/strict'

import { PROTOCOL_VERSION, STORAGE_SCHEMA, SUPPORTED_PROTOCOLS, negotiateProtocol } from '../lib/protocol.js'
import { appendAudit, auditSummary, findIdempotent, readAudit } from '../lib/audit.js'
import { createEstimatorRegistry } from '../lib/estimator-registry.js'
import { fallbackEstimator } from '../lib/estimator.js'
import { tempDir, removeDir } from './helpers.mjs'

test('protocol：没带版本按当前；认识才放行；不认识整体拒', () => {
  assert.equal(negotiateProtocol(null).version, PROTOCOL_VERSION)
  assert.equal(negotiateProtocol('').ok, true)
  assert.equal(negotiateProtocol(PROTOCOL_VERSION).ok, true)
  const bad = negotiateProtocol('whalesong-memory/0.9')
  assert.equal(bad.ok, false)
  assert.equal(bad.reason, 'protocol_unsupported')
  assert.deepEqual(bad.supported, [...SUPPORTED_PROTOCOLS])
  assert.equal(STORAGE_SCHEMA.records, 'whalesong/records@3')
  assert.equal(STORAGE_SCHEMA.ingestCursor, 'whalesong/ingest-cursor@2')
  assert.equal(STORAGE_SCHEMA.servedPlan, 'whalesong/served-plan@2')
})

test('audit：追加、摘要、幂等键回放；不记正文', () => {
  const dir = tempDir('whale-audit-')
  try {
    appendAudit(dir, { action: 'build', revision: 1, actor: 'tester', summary: { versions: { memory: 1 } } })
    appendAudit(dir, { action: 'write', revision: 2, idempotencyKey: 'key-1', summary: { pendingId: 'pending-1' } })
    const rows = readAudit(dir)
    assert.equal(rows.length, 2)
    assert.equal(rows[1].idempotencyKey, 'key-1')
    assert.equal(JSON.stringify(rows).includes('正文'), false)
    const prior = findIdempotent(dir, 'key-1')
    assert.equal(prior.revision, 2)
    assert.equal(prior.summary.pendingId, 'pending-1')
    assert.equal(findIdempotent(dir, 'key-2'), null)
    const summary = auditSummary(dir)
    assert.equal(summary.entries, 2)
    assert.equal(summary.last.action, 'write')
    // 没带幂等键的行不会被当成回放
    assert.equal(findIdempotent(dir, null), null)
  } finally {
    removeDir(dir)
  }
})

test('estimator registry：按 modelId 解析；未知 model 回退并报 unknown_estimator', () => {
  const registry = createEstimatorRegistry({ fallback: fallbackEstimator() })
  const exact = { kind: 'host_estimate', version: 'qwen-1', exact: false, estimate: (text) => String(text ?? '').length }
  const dispose = registry.register('qwen-max', exact)
  assert.deepEqual(registry.modelIds(), ['qwen-max'])
  const hit = registry.resolve('qwen-max')
  assert.equal(hit.estimator, exact)
  assert.equal(hit.warning, null)
  const miss = registry.resolve('unknown-model')
  assert.equal(miss.warning, 'unknown_estimator')
  assert.equal(miss.estimator.kind, 'fallback_estimated')
  dispose()
  assert.deepEqual(registry.modelIds(), [])
  assert.equal(registry.resolve('qwen-max').warning, 'unknown_estimator')
})
