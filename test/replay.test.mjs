import test from 'node:test'
import assert from 'node:assert/strict'

import { FishMemory } from '../lib/engine.js'
import { writeRecords } from '../lib/ledger.js'
import { makeSource, removeDir, tempDir } from './helpers.mjs'

const NOW = Date.parse('2026-12-05T00:00:00Z')

function record(id, text, at = '2026-12-01T00:00:00.000Z') {
  return {
    id,
    text,
    kind: 'memory',
    partition: 'core',
    status: 'active',
    scope: { profile: 'default', owner: 'main', conversation: null, timeline: null, sharePolicy: 'owner_private' },
    validFrom: at,
    validUntil: null,
    verifiedAt: at,
    confidence: 0.9,
    evidence: [{ sourceId: `seed:${id}`, kind: 'human_curated', at }],
    origin: { kind: 'human_curated', pluginId: null, artifactKind: null },
    egress: { allow: false, reason: 'default_deny' },
    relations: { supersedes: [], contradicts: [], derivedFrom: [] },
    readFrom: null,
    trustTier: 'verified',
  }
}

function seedDir(rows) {
  const fishRoot = makeSource()
  const stateDir = tempDir('whale-replay-')
  const engine = new FishMemory({ stateDir, config: { fishDir: fishRoot }, now: () => NOW })
  engine.build()
  // 直接指定物化记录顺序；revision 取大值避免 load 时按账本重放。
  writeRecords(stateDir, rows, 999)
  return { fishRoot, stateDir }
}

test('回放：同一状态重复 project，同 planId、同 injectedText', () => {
  const env = seedDir([record('mem_a', '林间第一次见'), record('mem_b', '香菜不吃')])
  try {
    const results = []
    for (let run = 0; run < 5; run += 1) {
      const engine = new FishMemory({ stateDir: env.stateDir, config: { fishDir: env.fishRoot }, now: () => NOW })
      results.push(engine.project({ taskText: '林间' }))
    }
    assert.equal(new Set(results.map((row) => row.planId)).size, 1)
    assert.equal(new Set(results.map((row) => row.text)).size, 1)
    for (const row of results) assert.equal(row.ok, true)
  } finally {
    removeDir(env.fishRoot)
    removeDir(env.stateDir)
  }
})

test('回放：记录插入顺序不同，planId 与文本仍一致（排序是稳定的）', () => {
  const rows = [record('mem_a', '林间第一次见'), record('mem_b', '香菜不吃'), record('mem_c', '晚上打游戏')]
  const one = seedDir(rows)
  const two = seedDir([...rows].reverse())
  try {
    const first = new FishMemory({ stateDir: one.stateDir, config: { fishDir: one.fishRoot }, now: () => NOW })
      .project({ taskText: '林间 香菜' })
    const second = new FishMemory({ stateDir: two.stateDir, config: { fishDir: two.fishRoot }, now: () => NOW })
      .project({ taskText: '林间 香菜' })
    assert.equal(first.planId, second.planId)
    assert.equal(first.text, second.text)
    assert.equal(first.plan.status, second.plan.status)
  } finally {
    removeDir(one.fishRoot)
    removeDir(one.stateDir)
    removeDir(two.fishRoot)
    removeDir(two.stateDir)
  }
})

test('属性：随机任务文本下计划不超层配额、重放稳定', () => {
  const env = seedDir(Array.from({ length: 40 }, (_, index) => record(`mem_${index}`, `第 ${index} 条：林间、香菜、游戏、视频里的一件小事`, `2026-12-0${(index % 5) + 1}T00:00:00.000Z`)))
  try {
    const words = ['林间', '香菜', '游戏', '视频', '晚安', '今天天气', '帮我看看', '她认识的人', '']
    for (const word of words) {
      const engine = new FishMemory({ stateDir: env.stateDir, config: { fishDir: env.fishRoot }, now: () => NOW })
      const first = engine.project({ taskText: word, contextWindow: 4000 })
      const second = engine.project({ taskText: word, contextWindow: 4000 })
      assert.equal(first.planId, second.planId, word)
      assert.equal(first.text, second.text, word)
      for (const layer of first.plan.layers) {
        assert.ok(layer.usedTokens <= layer.allocatedTokens, `${word}:${layer.id}`)
      }
      const injected = first.plan.layers.filter((layer) => layer.id !== 'reserve')
      const total = injected.reduce((sum, layer) => sum + layer.usedTokens, 0)
      assert.ok(total <= first.plan.budget.effectiveTokens, word)
    }
  } finally {
    removeDir(env.fishRoot)
    removeDir(env.stateDir)
  }
})

test('性能回放：20 次冷 project 在宽松上限内完成', () => {
  const env = seedDir(Array.from({ length: 120 }, (_, index) => record(`mem_${index}`, `第 ${index} 条记忆正文，用来压一压装配路径`)))
  try {
    const started = Date.now()
    for (let run = 0; run < 20; run += 1) {
      const engine = new FishMemory({ stateDir: env.stateDir, config: { fishDir: env.fishRoot }, now: () => NOW })
      const result = engine.project({ taskText: '林间' })
      assert.equal(result.ok, true)
    }
    const elapsed = Date.now() - started
    assert.ok(elapsed < 10_000, `20 次冷 project 用了 ${elapsed}ms`)
  } finally {
    removeDir(env.fishRoot)
    removeDir(env.stateDir)
  }
})
