import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

import { guestRecord, readBridgeQueue, validateGuest } from '../lib/bridge.js'
import { recordServedPlan } from '../lib/served-plan.js'
import { FishMemory, readPendingWrites } from '../lib/engine.js'
import { makeSource, removeDir, tempDir } from './helpers.mjs'

const NOW = Date.parse('2026-12-05T00:00:00Z')

test('bridge：guest 校验与记录形状（external_untrusted / subagent）', () => {
  assert.equal(validateGuest({ guest: '', text: 'x' }).reason, 'guest_required')
  assert.equal(validateGuest({ guest: 'g', text: '  ' }).reason, 'empty_text')
  assert.equal(validateGuest({ guest: 'g', text: 'x'.repeat(4001) }).reason, 'write_oversized')
  const record = guestRecord({ guest: '小灰', speakerId: 'guest-1', text: '群里的一句话', at: '2026-12-05T00:00:00Z' })
  assert.equal(record.partition, 'subagent')
  assert.equal(record.trustTier, 'external_untrusted')
  assert.equal(record.origin.pluginId, 'bridge')
  assert.equal(record.origin.artifactKind, 'guest_say')
  assert.equal(record.evidence[0].kind, 'external_source')
})

function setup(options = {}) {
  const fishRoot = makeSource(options)
  const stateDir = tempDir('whale-bridge-')
  const engine = new FishMemory({ stateDir, config: { fishDir: fishRoot, ...options.config }, now: () => NOW })
  engine.build()
  return { fishRoot, stateDir, engine }
}

function teardown(env) {
  removeDir(env.fishRoot)
  removeDir(env.stateDir)
}

test('bridge：默认关；开启后落 subagent 候选与投递队列，不写 dsh-fish', () => {
  const off = setup()
  try {
    assert.equal(off.engine.bridgeSay({ guest: '小灰', text: '在吗' }).reason, 'bridge_disabled')
  } finally {
    teardown(off)
  }

  const env = setup({ config: { bridge: { enabled: true, token: 't' } } })
  try {
    const result = env.engine.bridgeSay({ guest: '小灰', speakerId: 'guest-1', text: '群里的一句话' })
    assert.equal(result.ok, true)
    assert.equal(result.pending.partition, 'subagent')
    assert.equal(result.record.trustTier, 'external_untrusted')
    assert.equal(result.lineage.allow, true)
    const pending = readPendingWrites(env.stateDir)
    assert.equal(pending.length, 1)
    assert.equal(pending[0].guest, '小灰')
    assert.equal(env.engine.status().bridge.queued, 1)
    const queue = readBridgeQueue(env.stateDir)
    assert.equal(queue.length, 1)
    assert.equal(queue[0].schema, 'whalesong/bridge-say@1')
    assert.equal(queue[0].text, '群里的一句话')
    // 源目录一行没写
    assert.equal(fs.readdirSync(env.fishRoot).includes('bridge'), false)
    // 核心计划看不到
    assert.equal(env.engine.promptInfo().text.includes('群里的一句话'), false)
  } finally {
    teardown(env)
  }
})

test('bridge：readFrom 命中注入台账 → 批准被 lineage_echo 挡；无血缘可晋升 subagent', () => {
  const env = setup({ config: { bridge: { enabled: true } } })
  try {
    recordServedPlan({
      stateDir: env.stateDir,
      plan: {
        planId: 'sha256:bridge-plan',
        storeRevision: 1,
        scopeKey: null,
        layers: [{ id: 'identity', text: '身份原文', selectedIds: ['mem_a'] }],
      },
    })
    const risky = env.engine.bridgeSay({
      guest: '小灰',
      text: '复述注入内容的那句',
      readFrom: { planId: 'sha256:bridge-plan', revision: 1, recordIds: ['mem_a'] },
    })
    assert.equal(risky.ok, true)
    assert.equal(risky.lineage.hit, true)
    const blocked = env.engine.confirmWriteProposal(risky.pending.id, { action: 'approve' })
    assert.equal(blocked.ok, false)
    assert.equal(blocked.reason, 'lineage_echo')

    const clean = env.engine.bridgeSay({ guest: '小灰', text: '没有血缘的一句' })
    const approved = env.engine.confirmWriteProposal(clean.pending.id, { action: 'approve' })
    assert.equal(approved.ok, true)
    assert.equal(approved.record.partition, 'subagent')
    assert.equal(approved.record.status, 'active')
    assert.equal(env.engine.status().subagent.records, 1)
  } finally {
    teardown(env)
  }
})

test('bridge 队列：坏行跳过，读取只取最后 limit 条', () => {
  const dir = tempDir('whale-bridge-q-')
  try {
    fs.mkdirSync(path.join(dir, 'bridge'), { recursive: true })
    fs.writeFileSync(path.join(dir, 'bridge', 'say.jsonl'), '{"a":1}\n{bad\n{"a":2}\n', 'utf8')
    const rows = readBridgeQueue(dir)
    assert.equal(rows.length, 2)
    assert.equal(readBridgeQueue(dir, { limit: 1 })[0].a, 2)
  } finally {
    removeDir(dir)
  }
})
