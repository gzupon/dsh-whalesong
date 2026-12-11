import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'

import { findServedPlan, readInjectedRanges, recordServedPlan, servedPlanPaths, servedPlanStatus } from '../lib/served-plan.js'
import { tempDir, removeDir } from './helpers.mjs'

const plan = (id, text) => ({
  planId: id,
  storeRevision: 3,
  layers: [{ id: 'identity', text, selectedIds: ['mem_1'] }],
})

test('served-plan：只记指纹和 recordIds，不记正文', () => {
  const dir = tempDir('served-')
  try {
    const result = recordServedPlan({ stateDir: dir, plan: plan('sha256:aaa', '主人不吃香菜'), at: '2026-12-05T00:00:00Z' })
    assert.equal(result.ok, true)
    const ranges = readInjectedRanges(dir)
    assert.equal(ranges.length, 1)
    assert.equal(ranges[0].head4, '主人不吃')
    assert.equal(ranges[0].tail4, '不吃香菜')
    assert.equal(JSON.stringify(ranges).includes('主人不吃香菜'), false)
    assert.equal(servedPlanStatus(dir).lastPlanId, 'sha256:aaa')
  } finally { removeDir(dir) }
})

test('served-plan：ring 最多 K=20', () => {
  const dir = tempDir('served-')
  try {
    for (let index = 0; index < 25; index += 1) {
      recordServedPlan({ stateDir: dir, plan: plan(`sha256:${index}`, `第 ${index} 条注入文本`), at: '2026-12-05T00:00:00Z' })
    }
    assert.equal(servedPlanStatus(dir).plans, 20)
    assert.equal(servedPlanStatus(dir).lastPlanId, 'sha256:24')
    assert.equal(readInjectedRanges(dir).length, 20)
  } finally { removeDir(dir) }
})

test('served-plan：planId 派生索引命中后不读 jsonl；旧台账回退并补索引', () => {
  const dir = tempDir('served-index-')
  try {
    const result = recordServedPlan({ stateDir: dir, plan: plan('sha256:indexed', '索引命中'), at: '2026-12-05T00:00:00Z' })
    assert.equal(result.ok, true)
    fs.rmSync(servedPlanPaths(dir).plans, { force: true })
    const indexed = findServedPlan(dir, 'sha256:indexed')
    assert.equal(indexed.planId, 'sha256:indexed')
    assert.equal(indexed.injectedRanges[0].head4, '索引命中')

    fs.writeFileSync(servedPlanPaths(dir).plans, JSON.stringify({
      schema: 'whalesong/served-plan@2',
      planId: 'sha256:legacy',
      injectedRanges: [{ layerId: 'identity', head4: '旧记录', tail4: '记录' }],
      recordIds: [],
    }) + '\n', 'utf8')
    const legacy = findServedPlan(dir, 'sha256:legacy')
    assert.equal(legacy.planId, 'sha256:legacy')
    fs.rmSync(servedPlanPaths(dir).plans, { force: true })
    assert.equal(findServedPlan(dir, 'sha256:legacy').planId, 'sha256:legacy')
  } finally { removeDir(dir) }
})
