import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'

import { appendLedger, contentHashOf, ledgerPaths, readLedger, readRecords } from '../lib/ledger.js'
import { appendProposals, applyProposal, autoApproveProposals, isAutoApprovable, listProposals } from '../lib/commit.js'
import { FishMemory } from '../lib/engine.js'
import { tempDir, removeDir } from './helpers.mjs'

const at = '2026-12-05T00:00:00Z'

test('proposals：create confirm 后入账为 active，reject 移除', () => {
  const dir = tempDir('commit-')
  try {
    appendProposals(dir, [{
      state: 'new', op: 'propose_create', at, revision: 1,
      record: { id: 'mem-new', identityKey: 'notes:n1', source: 'notes', key: 'n1', kind: 'memory', text: '买牛奶', contentHash: contentHashOf('买牛奶') },
    }])
    const pending = listProposals(dir)
    assert.equal(pending.length, 1)
    assert.equal(pending[0].proposalId.startsWith('sha256:'), true)
    const applied = applyProposal(dir, pending[0].proposalId, { action: 'confirm', at })
    assert.equal(applied.ok, true)
    const records = readRecords(dir)
    assert.equal(records.records[0].status, 'active')
    assert.equal(records.records[0].text, '买牛奶')
  } finally { removeDir(dir) }
})

test('proposals：revise confirm 写 superseded 状态；reject 不入账', () => {
  const dir = tempDir('commit-')
  try {
    appendLedger(dir, [{
      schema: 'whalesong/ledger@1', op: 'upsert', at, revision: 1,
      record: { id: 'mem-old', identityKey: 'people:林间', source: 'people', key: '林间', kind: 'memory', text: '旧内容', status: 'active', contentHash: contentHashOf('旧内容') },
    }])
    appendProposals(dir, [{
      state: 'changed', op: 'propose_revise', at, revision: 2, oldId: 'mem-old',
      record: { id: 'mem-new', identityKey: 'people:林间', source: 'people', key: '林间', kind: 'memory', text: '新内容', contentHash: contentHashOf('新内容'), relations: { supersedes: ['mem-old'] } },
    }])
    const proposal = listProposals(dir)[0]
    const applied = applyProposal(dir, proposal.proposalId, { action: 'confirm', at })
    assert.equal(applied.ok, true)
    const entries = readLedger(dir).entries
    assert.ok(entries.some((entry) => entry.op === 'status' && entry.status === 'superseded'))
    assert.equal(readRecords(dir).records[0].text, '新内容')

    appendProposals(dir, [{
      state: 'new', op: 'propose_create', at, revision: 3,
      record: { id: 'mem-bad', identityKey: 'notes:n2', source: 'notes', key: 'n2', kind: 'memory', text: '不要', contentHash: contentHashOf('不要') },
    }])
    const rejected = applyProposal(dir, listProposals(dir)[0].proposalId, { action: 'reject' })
    assert.equal(rejected.ok, true)
    assert.equal(listProposals(dir).length, 0)
  } finally { removeDir(dir) }
})

test('proposals：空 create/未知 op 自动清掉，propose_stale 保留', () => {
  const dir = tempDir('commit-empty-')
  try {
    const added = appendProposals(dir, [
      { state: 'missing', op: 'propose_stale', id: 'mem-old', at, revision: 1 },
      { state: 'new', op: 'propose_create', record: { id: 'mem-empty', text: '' } },
      { state: 'missing', op: 'propose_state', id: 'mem-x' },
    ])
    assert.equal(added.added, 1)
    let pending = listProposals(dir)
    assert.equal(pending.length, 1)
    assert.equal(pending[0].op, 'propose_stale')

    // 历史文件里已有坏行：拉列表时清掉并写回。
    const file = ledgerPaths(dir).pending
    fs.appendFileSync(file, JSON.stringify({ proposalId: 'sha256:bad', state: 'missing', op: 'propose_state' }) + '\n')
    pending = listProposals(dir)
    assert.equal(pending.length, 1)
    assert.equal(listProposals(dir).length, 1)
    const lines = fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean)
    assert.equal(lines.length, 1)
    assert.equal(JSON.parse(lines[0]).op, 'propose_stale')
  } finally { removeDir(dir) }
})

test('proposals：autoDiscardStale=true 才连 propose_stale 一起清', () => {
  const dir = tempDir('commit-stale-')
  try {
    appendProposals(dir, [{ state: 'missing', op: 'propose_stale', id: 'mem-old', at, revision: 1 }])
    assert.equal(listProposals(dir).length, 1)
    assert.equal(listProposals(dir, { autoDiscardStale: true }).length, 0)
    assert.equal(listProposals(dir).length, 0)

    appendProposals(dir, [{ state: 'missing', op: 'propose_stale', id: 'mem-old', at, revision: 2 }])
    const engine = new FishMemory({ stateDir: dir, config: { pending: { autoDiscardStale: true } } })
    assert.equal(engine.listProposals().proposals.length, 0)
  } finally { removeDir(dir) }
})

test('proposals：autoApprove 只挑安全 create，revise/stale/无来源/身份都不碰', () => {
  const dir = tempDir('commit-autoapprove-')
  try {
    const good = {
      state: 'new', op: 'propose_create', at, revision: 1,
      record: { id: 'mem-good', identityKey: 'works:p1', source: 'works', key: 'p1', kind: 'memory', text: '可自动', status: 'candidate', contentHash: contentHashOf('可自动') },
    }
    const noSource = {
      state: 'new', op: 'propose_create', at, revision: 1,
      record: { id: 'mem-nosrc', identityKey: 'works:p2', key: 'p2', kind: 'memory', text: '没来源', status: 'candidate', contentHash: contentHashOf('没来源') },
    }
    const identity = {
      state: 'new', op: 'propose_create', at, revision: 1,
      record: { id: 'mem-id', identityKey: 'identity:p3', source: 'works', key: 'p3', kind: 'identity', text: '身份', status: 'candidate', contentHash: contentHashOf('身份') },
    }
    const revise = {
      state: 'changed', op: 'propose_revise', at, revision: 2, oldId: 'mem-old',
      record: { id: 'mem-rev', identityKey: 'works:p4', source: 'works', key: 'p4', kind: 'memory', text: '改旧', status: 'candidate', contentHash: contentHashOf('改旧') },
    }
    const stale = { state: 'missing', op: 'propose_stale', id: 'mem-old', at, revision: 2 }
    const result = appendProposals(dir, [good, noSource, identity, revise, stale], { autoApprove: true })
    assert.equal(result.added, 5)
    assert.equal(result.autoCandidates.length, 1)
    const goodId = listProposals(dir).find((row) => row.record.id === 'mem-good').proposalId
    assert.deepEqual(result.autoCandidates, [goodId])
    assert.equal(isAutoApprovable(revise), false)
    assert.equal(isAutoApprovable(stale), false)
    assert.equal(isAutoApprovable(identity), false)

    const applied = autoApproveProposals(dir, result.autoCandidates, { at })
    assert.equal(applied[0].ok, true)
    assert.equal(listProposals(dir).length, 4)
    assert.equal(readRecords(dir).records.find((row) => row.id === 'mem-good').status, 'active')
  } finally { removeDir(dir) }
})

test('settings：autoApprove 可单独开，非法值拒绝', () => {
  const dir = tempDir('commit-autoapprove-setting-')
  try {
    const engine = new FishMemory({ stateDir: dir, config: {} })
    assert.equal(engine.pendingSettings().autoApprove, false)
    assert.equal(engine.setPendingSettings({ autoApprove: true }).ok, true)
    assert.equal(engine.pendingSettings().autoApprove, true)
    assert.equal(engine.pendingSettings().autoDiscardStale, false)
    assert.equal(engine.setPendingSettings({ autoApprove: 'yes' }).reason, 'invalid_setting')
  } finally { removeDir(dir) }
})

test('settings：页面开关优先于配置，invalid 拒绝', () => {
  const dir = tempDir('commit-settings-')
  try {
    appendProposals(dir, [{ state: 'missing', op: 'propose_stale', id: 'mem-old', at, revision: 1 }])
    const engine = new FishMemory({ stateDir: dir, config: { pending: { autoDiscardStale: false } } })
    assert.equal(engine.pendingSettings().autoDiscardStale, false)
    assert.equal(engine.pendingSettings().source, 'config')
    const on = engine.setPendingSettings({ autoDiscardStale: true })
    assert.equal(on.ok, true)
    assert.equal(engine.pendingSettings().autoDiscardStale, true)
    assert.equal(engine.pendingSettings().source, 'runtime')
    assert.equal(engine.listProposals().proposals.length, 0)
    assert.equal(engine.setPendingSettings({ autoDiscardStale: 'yes' }).reason, 'invalid_setting')
  } finally { removeDir(dir) }
})

test('proposals：autoDiscardStale 不再静默丢 missing，直接落成 stale；retracted 不碰', () => {
  const dir = tempDir('commit-autostale-')
  try {
    appendLedger(dir, [
      { schema: 'whalesong/ledger@1', op: 'upsert', at, revision: 1, record: { id: 'mem-gone', identityKey: 'works:d1', source: 'works', key: 'd1', kind: 'memory', text: '旧快照', status: 'active', contentHash: contentHashOf('旧快照') } },
      { schema: 'whalesong/ledger@1', op: 'upsert', at, revision: 1, record: { id: 'mem-dead', identityKey: 'works:d2', source: 'works', key: 'd2', kind: 'memory', text: '已撤回', status: 'retracted', contentHash: contentHashOf('已撤回') } },
    ])
    const result = appendProposals(dir, [
      { state: 'missing', op: 'propose_stale', id: 'mem-gone', at, revision: 2 },
      { state: 'missing', op: 'propose_stale', id: 'mem-dead', at, revision: 2 },
    ], { autoDiscardStale: true })
    assert.equal(result.staled, 1)
    assert.equal(result.added, 0)
    assert.equal(listProposals(dir).length, 0)
    const records = readRecords(dir).records
    assert.equal(records.find((row) => row.id === 'mem-gone').status, 'stale')
    assert.equal(records.find((row) => row.id === 'mem-dead').status, 'retracted')
  } finally { removeDir(dir) }
})
