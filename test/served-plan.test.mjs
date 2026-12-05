import test from 'node:test'
import assert from 'node:assert/strict'

import { readInjectedRanges, recordServedPlan, servedPlanPaths, servedPlanStatus } from '../lib/served-plan.js'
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
