/**
 * lib/contract.js（下半）—— 人格变更、跨人格、封存/恢复、回滚、状态。
 * 规则：只登记不自动改卡；批准 ≠ 落地；跨人格只给一次性票据的 recall 结果。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import * as store from '../lib/store.js'
import { createContract } from '../lib/contract.js'

const dirs = []
function tmp(prefix = 'fish-contract-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  dirs.push(dir)
  return dir
}
test.after(() => {
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true })
})

const AT = '2026-01-01T00:00:00.000Z'

function setup() {
  const stateDir = tmp()
  const paths = store.packPaths(stateDir, 'p-test1')
  const other = store.packPaths(stateDir, 'p-other1')
  store.ensureDir(paths.root)
  store.ensureDir(other.root)
  const auditRows = []
  const contract = createContract({
    store,
    paths,
    now: () => 1700000000000,
    audit: { append: (row) => auditRows.push(row) },
    quota: { defaultQuota: 5, maxChars: 200 },
  })
  return { stateDir, paths, other, contract, auditRows }
}

test('requestPersonaChange：目标必填且合法，申请只登记不改卡', () => {
  const { contract } = setup()
  assert.deepEqual(contract.requestPersonaChange({}), { ok: false, reason: 'need-target' })
  assert.deepEqual(contract.requestPersonaChange({ target: 'nope' }), {
    ok: false,
    reason: 'bad-target',
    allowed: ['memory', 'persona', 'character'],
  })

  const created = contract.requestPersonaChange({
    target: 'persona',
    change: { values: [{ key: 'k', text: '新价值' }] },
    evidence: ['evt_1'],
    reason: '因为',
  })
  assert.equal(created.ok, true)
  assert.equal(created.state, 'pending')
  const listed = contract.listPersonaChanges()
  assert.equal(listed.ok, true)
  assert.equal(listed.total, 1)
  assert.equal(listed.pending, 1)
  assert.equal(listed.items[0].id, created.id)
  assert.equal(listed.items[0].target, 'persona')
  assert.deepEqual(listed.items[0].evidence, ['evt_1'])
  assert.equal(listed.items[0].applied_version, null)
  assert.deepEqual(contract.listPersonaChanges('approved').items, [])
})

test('decidePersonaChange：批准/拒绝各一次，重复决定报 already-decided', () => {
  const { contract } = setup()
  assert.deepEqual(contract.decidePersonaChange('cr_missing', true), {
    ok: false,
    reason: 'not-found',
    id: 'cr_missing',
  })
  assert.deepEqual(contract.decidePersonaChange('', true), { ok: false, reason: 'need-id' })

  const approved = contract.requestPersonaChange({ target: 'persona', change: { a: 1 } })
  assert.deepEqual(contract.decidePersonaChange(approved.id, true, '可以'), {
    ok: true,
    id: approved.id,
    state: 'approved',
  })
  assert.equal(contract.decidePersonaChange(approved.id, false).reason, 'already-decided')

  const denied = contract.requestPersonaChange({ target: 'character', change: { b: 2 } })
  assert.deepEqual(contract.decidePersonaChange({ id: denied.id, approve: false }), {
    ok: true,
    id: denied.id,
    state: 'denied',
  })
  assert.equal(contract.listPersonaChanges('denied').items.length, 1)
  assert.equal(contract.listPersonaChanges('approved').items.length, 1)
})

test('applyPersonaChange：未批准不落地；落地回调给版本号；落地后状态 applied', () => {
  const { contract } = setup()
  const denied = contract.requestPersonaChange({ target: 'persona', change: { a: 1 } })
  contract.decidePersonaChange(denied.id, false)
  assert.equal(contract.applyPersonaChange({ id: denied.id }, { applyCard: () => ({ ok: true, version: 9 }) }).reason, 'not-approved')

  const approved = contract.requestPersonaChange({ target: 'character', change: { traits: [] } })
  contract.decidePersonaChange(approved.id, true)
  assert.equal(contract.applyPersonaChange({ id: approved.id }).reason, 'unsupported', '没有落地回调就拒绝')

  const empty = contract.requestPersonaChange({ target: 'memory', change: {} })
  contract.decidePersonaChange(empty.id, true)
  assert.equal(contract.applyPersonaChange({ id: empty.id }, { applyCard: () => ({ ok: true, version: 1 }) }).reason, 'change-empty')

  let received = null
  const applied = contract.applyPersonaChange(
    { id: approved.id },
    { applyCard: (payload) => { received = payload; return { ok: true, version: 7 } } },
  )
  assert.deepEqual(applied, { ok: true, id: approved.id, version: 7 })
  assert.equal(received.kind, 'character')
  assert.deepEqual(received.change, { traits: [] })
  const item = contract.listPersonaChanges('applied').items[0]
  assert.equal(item.applied, true)
  assert.equal(item.applied_version, 7)
  assert.equal(contract.applyPersonaChange({ id: approved.id }, { applyCard: () => ({ ok: true, version: 8 }) }).reason, 'already-applied')

  const failing = contract.requestPersonaChange({ target: 'memory', change: { x: 1 } })
  contract.decidePersonaChange(failing.id, true)
  assert.equal(contract.applyPersonaChange({ id: failing.id }, { applyCard: () => ({ ok: false, reason: 'chain-broken' }) }).reason, 'chain-broken')
})

test('跨人格：申请 → 确认 → 令牌；读只返回目标包的 recall 结果，令牌一次性', () => {
  const { contract, other } = setup()
  assert.deepEqual(contract.crossPersonaRequest({}), { ok: false, reason: 'need-target' })
  assert.deepEqual(contract.crossPersonaRequest({ targetPersonaId: 'p-test1' }), { ok: false, reason: 'same-persona' })

  store.appendJsonl(other.memories, {
    id: 'm_x',
    at: AT,
    text: '另一个我藏着量子计算的秘密',
    source_event_ids: ['evt_other'],
  })
  const requested = contract.crossPersonaRequest({ targetPersonaId: 'p-other1', reason: '想看看' })
  assert.equal(requested.ok, true)
  assert.equal(requested.state, 'pending')
  const listed = contract.crossPersonaList()
  assert.equal(listed.pending.length, 1)
  assert.equal(listed.pending[0].to, 'p-other1')

  const confirmed = contract.crossPersonaConfirm(requested.id, true)
  assert.equal(confirmed.ok, true)
  assert.match(confirmed.token, /^tok_/)
  assert.equal(typeof confirmed.expiresAt, 'number')
  assert.equal(contract.crossPersonaConfirm(requested.id, true).reason, 'already-handled')
  assert.equal(contract.crossPersonaList().pending.length, 0, '已批准的不再算 pending')

  assert.deepEqual(
    contract.crossPersonaRead({ targetPersonaId: 'p-third1', token: confirmed.token }),
    { ok: false, reason: 'token-invalid' },
  )

  const read = contract.crossPersonaRead({ targetPersonaId: 'p-other1', token: confirmed.token, query: '量子计算' })
  assert.equal(read.ok, true)
  assert.equal(read.consumed, true)
  assert.equal(read.data.personaId, 'p-other1')
  assert.deepEqual(read.data.evidence.map((hit) => hit.id), ['m_x'])
  assert.equal(read.data.evidence[0].verified, true)
  const keys = Object.keys(read.data)
  assert.equal(keys.includes('longTerm'), false, '跨包不该带卡片正文')
  assert.equal(keys.includes('identity'), false)

  assert.deepEqual(
    contract.crossPersonaRead({ targetPersonaId: 'p-other1', token: confirmed.token, query: '量子计算' }),
    { ok: false, reason: 'token-invalid' },
    '令牌一次性',
  )

  const denied = contract.crossPersonaRequest({ targetPersonaId: 'p-other1' })
  assert.deepEqual(contract.crossPersonaConfirm({ id: denied.id, approve: false }), { ok: true, state: 'denied' })
})

test('seal / restore：封存后 recall 不可见，恢复后重新可见', () => {
  const { contract, paths } = setup()
  const event = contract.appendEvent({ content: '一句实话' })
  store.appendJsonl(paths.memories, { id: 'mem_a', at: AT, text: '一句实话的记忆', source_event_ids: [event.id] })

  assert.equal(contract.recall({ query: '实话' }).quota_used, 1)
  assert.deepEqual(contract.seal({ id: 'mem_a', reason: '不想被翻' }), { ok: true, id: 'mem_a', status: 'sealed' })
  assert.equal(contract.recall({ query: '实话' }).quota_used, 0)
  assert.equal(contract.trace({ id: 'mem_a' }).origin.status, 'sealed')
  assert.deepEqual(contract.seal({ id: 'mem_a' }), { ok: true, id: 'mem_a', status: 'sealed', already: true })

  assert.deepEqual(contract.restore({ id: 'mem_a' }), { ok: true, id: 'mem_a', status: 'active' })
  assert.equal(contract.recall({ query: '实话' }).quota_used, 1)
  assert.deepEqual(contract.restore({ id: 'mem_a' }), { ok: true, id: 'mem_a', status: 'active', already: true })
  assert.equal(contract.seal({ id: 'nope' }).reason, 'not-found')
  assert.equal(contract.restore({}).reason, 'need-id')
})

test('rollback：参数校验、回调落地、失败透传', () => {
  const { contract } = setup()
  assert.equal(contract.rollback({}, { rollbackCard: () => ({ ok: true, version: 2 }) }).reason, 'need-kind')
  assert.deepEqual(contract.rollback({ cardKind: 'nope', toVersion: 1 }, { rollbackCard: () => ({ ok: true }) }), {
    ok: false,
    reason: 'bad-kind',
    allowed: ['memory', 'persona', 'character'],
  })
  assert.equal(contract.rollback({ cardKind: 'memory', toVersion: 0 }, { rollbackCard: () => ({ ok: true }) }).reason, 'bad-version')
  assert.equal(contract.rollback({ cardKind: 'memory', toVersion: 1 }).reason, 'unsupported')

  let received = null
  const ok = contract.rollback(
    { cardKind: 'memory', toVersion: 1, reason: '回去' },
    { rollbackCard: (payload) => { received = payload; return { ok: true, version: 11 } } },
  )
  assert.deepEqual(ok, { ok: true, version: 11 })
  assert.deepEqual(received, { kind: 'memory', toVersion: 1, reason: '回去' })
  assert.equal(contract.rollback({ cardKind: 'memory', toVersion: 1 }, { rollbackCard: () => ({ ok: false, reason: 'chain-broken' }) }).reason, 'chain-broken')
})

test('status：计数与审计健康度', () => {
  const { contract } = setup()
  const event = contract.appendEvent({ content: '一句实话' })
  contract.submitCognition({ kind: 'judgment', content: '一个想法', sourceEventIds: [event.id] })
  contract.requestPersonaChange({ target: 'persona', change: { a: 1 } })
  contract.crossPersonaRequest({ targetPersonaId: 'p-other1' })
  const status = contract.status()
  assert.equal(status.ok, true)
  assert.equal(status.schema, 'fish-memory/contract@1')
  assert.equal(status.events, 1)
  assert.equal(status.cognitions, 1)
  assert.equal(status.seals, 0)
  assert.equal(status.pendingChanges, 1)
  assert.equal(status.pendingCross, 1)
  assert.equal(status.auditOk, true)
  assert.equal(contract.packId, 'p-test1')
})
