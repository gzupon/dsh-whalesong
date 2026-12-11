import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

import { appendAudit, auditPath, findIdempotent, pruneAudit, readAudit } from '../lib/audit.js'
import { findServedPlan, pruneServedPlans, recordServedPlan, servedPlanPaths } from '../lib/served-plan.js'
import { pruneJsonlFile } from '../lib/retention.js'
import { appendUsage, pruneUsage, readUsage } from '../lib/engine.js'
import { removeDir, tempDir } from './helpers.mjs'

const NOW = Date.parse('2026-12-11T00:00:00.000Z')
const OLD = '2025-01-01T00:00:00.000Z'
const RECENT = '2026-12-10T00:00:00.000Z'

test('retention：通用双帽按时间和行数裁，坏行保守保留', () => {
  const dir = tempDir('retention-')
  try {
    const file = path.join(dir, 'rows.jsonl')
    fs.writeFileSync(file, [
      JSON.stringify({ at: OLD, id: 'old' }),
      JSON.stringify({ at: RECENT, id: 'recent-1' }),
      JSON.stringify({ at: RECENT, id: 'recent-2' }),
      'not-json',
    ].join('\n') + '\n', 'utf8')
    const result = pruneJsonlFile(file, { days: 30, maxRows: 2, now: NOW })
    assert.equal(result.removed, 2)
    const kept = fs.readFileSync(file, 'utf8').trim().split('\n')
    assert.equal(kept.length, 2)
    assert.equal(kept.some((line) => line.includes('old')), false)
    assert.equal(kept.some((line) => line.includes('not-json')), true)
  } finally { removeDir(dir) }
})

test('retention：audit 90 天裁剪同步清幂等索引', () => {
  const dir = tempDir('retention-audit-')
  try {
    appendAudit(dir, { action: 'old', at: OLD, idempotencyKey: 'old-key', summary: { old: true } })
    appendAudit(dir, { action: 'new', at: RECENT, idempotencyKey: 'new-key', summary: { new: true } })
    assert.equal(readAudit(dir).length, 2)
    const result = pruneAudit(dir, { now: NOW })
    assert.equal(result.removed, 1)
    assert.equal(readAudit(dir).length, 1)
    assert.equal(findIdempotent(dir, 'old-key'), null)
    assert.equal(findIdempotent(dir, 'new-key').summary.new, true)
  } finally { removeDir(dir) }
})

test('retention：usage 365 天裁剪，旧行不参与状态', () => {
  const dir = tempDir('retention-usage-')
  try {
    appendUsage(dir, { schema: 'whalesong/usage@1', at: OLD, kind: 'old' })
    appendUsage(dir, { schema: 'whalesong/usage@1', at: RECENT, kind: 'new' })
    const result = pruneUsage(dir, { now: NOW })
    assert.equal(result.removed, 1)
    assert.deepEqual(readUsage(dir).map((row) => row.kind), ['new'])
  } finally { removeDir(dir) }
})

test('retention：served-plan 180 天裁剪并删 by-id 索引', () => {
  const dir = tempDir('retention-served-')
  try {
    const plan = (id, at) => ({
      planId: id,
      storeRevision: 1,
      at,
      layers: [{ id: 'identity', text: id }],
    })
    recordServedPlan({ stateDir: dir, plan: plan('sha256:old', OLD), at: OLD })
    recordServedPlan({ stateDir: dir, plan: plan('sha256:new', RECENT), at: RECENT })
    assert.equal(findServedPlan(dir, 'sha256:old').planId, 'sha256:old')
    const result = pruneServedPlans(dir, { now: NOW })
    assert.equal(result.removed, 1)
    assert.equal(findServedPlan(dir, 'sha256:old'), null)
    assert.equal(findServedPlan(dir, 'sha256:new').planId, 'sha256:new')
    assert.equal(fs.readFileSync(servedPlanPaths(dir).plans, 'utf8').includes('sha256:old'), false)
  } finally { removeDir(dir) }
})
