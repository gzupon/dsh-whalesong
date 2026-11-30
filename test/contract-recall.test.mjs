/**
 * lib/contract.js（上半）—— 事件、检索、溯源、认知。
 * 检索只给带来源的证据；溯源必须真的走回 events.jsonl 的原事件。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import * as store from '../lib/store.js'
import { CONTRACT_VERSION, COGNITION_KINDS, createContract } from '../lib/contract.js'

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

function setup(quota = { defaultQuota: 3, maxChars: 100 }) {
  const stateDir = tmp()
  const paths = store.packPaths(stateDir, 'p-test1')
  store.ensureDir(paths.root)
  const auditRows = []
  let now = 1700000000000
  const contract = createContract({
    store,
    paths,
    now: () => now,
    audit: { append: (row) => auditRows.push(row) },
    quota,
  })
  return {
    stateDir,
    paths,
    contract,
    auditRows,
    at: () => now,
    advance(ms) {
      now += ms
    },
    memory(row) {
      store.appendJsonl(paths.memories, { at: AT, ...row })
    },
  }
}

test('常量：契约版本与认知种类', () => {
  assert.equal(CONTRACT_VERSION, 'fish-memory/contract@1')
  assert.deepEqual(COGNITION_KINDS, ['judgment', 'reflection', 'verification'])
})

test('appendEvent：追加一行事件、算 content_hash、失败原因明确', () => {
  const { contract, paths, auditRows } = setup()
  const result = contract.appendEvent({ content: '今天说了一句实话', source: 'agent' })
  assert.equal(result.ok, true)
  assert.match(result.id, /^evt_[a-f0-9]{10}$/)
  assert.match(result.content_hash, /^sha256:[a-f0-9]{64}$/)
  const { rows } = store.readJsonl(paths.events)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].id, result.id)
  assert.equal(rows[0].content, '今天说了一句实话')
  assert.equal(rows[0].source, 'agent')
  assert.equal(rows[0].type, 'event')
  assert.equal(rows[0].layer, 'L0')
  assert.deepEqual(rows[0].source_event_ids, [])
  assert.equal(rows[0].content_hash, result.content_hash)

  const defaulted = contract.appendEvent({ content: '第二句' })
  assert.equal(store.readJsonl(paths.events).rows[1].source, 'contract')
  assert.equal(defaulted.ok, true)
  assert.deepEqual(contract.appendEvent({ content: '  ' }), { ok: false, reason: 'empty-content' })
  assert.equal(auditRows.filter((row) => row.action === 'contract-append_event').length, 3)
})

test('recall：命中记忆与认知，带来源与 verified，按分排序', () => {
  const { contract, memory } = setup()
  const event = contract.appendEvent({ content: '今天说了一句实话' })
  const text = '今天说了一句实话，我记着'
  memory({ id: 'mem_a', text, source_event_ids: [event.id], content_hash: store.sha256Hex(text) })
  contract.submitCognition({ kind: 'reflection', content: '实话这件事值得记', sourceEventIds: [event.id] })

  const result = contract.recall({ query: '实话', limit: 10 })
  assert.equal(result.ok, true)
  assert.equal(result.quota_used, 2)
  assert.equal(result.quota_limit, 10)
  for (const hit of result.evidence) {
    assert.deepEqual(hit.source_event_ids, [event.id])
    assert.equal(hit.verified, true)
    assert.equal(hit.score, 1, '整句命中且带来源，分数应为满分')
    assert.match(hit.content_hash, /^sha256:[a-f0-9]{64}$/)
  }
  assert.equal(result.evidence.filter((hit) => hit.id.startsWith('cog_')).length, 1)
  assert.equal(result.evidence.filter((hit) => hit.id.startsWith('mem_')).length, 1)
})

test('recall：无来源条目降权一半并标 unverified', () => {
  const { contract, memory } = setup()
  memory({ id: 'mem_c', text: '没有来源的一句' })
  const result = contract.recall({ query: '没有来源', limit: 10 })
  assert.equal(result.evidence.length, 1)
  assert.equal(result.evidence[0].verified, false)
  assert.equal(result.evidence[0].score, 0.5)
  assert.ok(result.reason.includes('unverified'))
})

test('recall：同 content_hash 去重、超配额截断、maxChars 截断', () => {
  const { contract, memory } = setup()
  const event = contract.appendEvent({ content: '一句实话' })
  memory({ id: 'mem_a', text: '同一句话', source_event_ids: [event.id] })
  memory({ id: 'mem_b', text: '同一句话', source_event_ids: [event.id] })

  const deduped = contract.recall({ query: '同一句话', limit: 10 })
  assert.equal(deduped.evidence.length, 1)
  assert.equal(deduped.deduped, 1)

  for (const index of [1, 2, 3]) memory({ id: `mem_q${index}`, text: `记忆第 ${index} 号` })
  const capped = contract.recall({ query: '记忆', limit: 2 })
  assert.equal(capped.evidence.length, 2)
  assert.equal(capped.quota_limit, 2)
  assert.equal(capped.capped_out, 1)

  const long = '长记忆'.repeat(60)
  memory({ id: 'mem_long', text: long, source_event_ids: [event.id] })
  const clipped = contract.recall({ query: '长记忆', limit: 1 })
  assert.equal(clipped.evidence[0].content.length, 100)
  assert.ok(clipped.evidence[0].content.endsWith('…'))
})

test('trace：事件是原点、记忆回源；来源缺失 reachable=false；不存在 not-found', () => {
  const { contract, memory } = setup()
  const event = contract.appendEvent({ content: '今天说了一句实话' })

  const origin = contract.trace({ id: event.id })
  assert.equal(origin.ok, true)
  assert.equal(origin.origin.kind, 'event')
  assert.equal(origin.origin.content_hash_ok, true)
  assert.equal(origin.reachable_to_origin, true)
  assert.deepEqual(origin.chain, [])

  const text = '今天说了一句实话，我记着'
  memory({ id: 'mem_a', text, source_event_ids: [event.id], content_hash: store.sha256Hex(text) })
  const traced = contract.trace({ id: 'mem_a' })
  assert.equal(traced.ok, true)
  assert.equal(traced.origin.kind, 'memory')
  assert.equal(traced.origin.content_hash_ok, true)
  assert.equal(traced.reachable_to_origin, true)
  assert.equal(traced.chain.length, 1)
  assert.equal(traced.chain[0].kind, 'event')
  assert.equal(traced.chain[0].id, event.id)
  assert.equal(traced.chain[0].content_hash_ok, true)

  memory({ id: 'mem_e', text: '飘着的记忆', source_event_ids: ['evt_missing'] })
  const broken = contract.trace({ id: 'mem_e' })
  assert.equal(broken.ok, true)
  assert.equal(broken.reachable_to_origin, false)
  assert.equal(broken.chain[0].missing, true)
  assert.equal(broken.chain[0].verified, false)
  assert.equal(broken.origin.content_hash_ok, null)

  assert.deepEqual(contract.trace({ id: 'nope' }), { ok: false, reason: 'not-found', id: 'nope' })
  assert.deepEqual(contract.trace({}), { ok: false, reason: 'need-id' })
})

test('submitCognition：种类/空内容/未知来源/有来源与无来源的状态', () => {
  const { contract, paths } = setup()
  const event = contract.appendEvent({ content: '一句实话' })

  assert.deepEqual(contract.submitCognition({ kind: 'nope', content: 'x' }), {
    ok: false,
    reason: 'bad-kind',
    allowed: [...COGNITION_KINDS],
  })
  assert.deepEqual(contract.submitCognition({ kind: 'judgment', content: '  ' }), { ok: false, reason: 'empty-content' })

  const unknown = contract.submitCognition({ kind: 'judgment', content: '一个想法', sourceEventIds: ['evt_missing'] })
  assert.equal(unknown.ok, false)
  assert.equal(unknown.reason, 'unknown-source')
  assert.deepEqual(unknown.unknown, ['evt_missing'])

  const active = contract.submitCognition({ kind: 'judgment', content: '有来源的想法', sourceEventIds: [event.id], confidence: 2 })
  assert.equal(active.ok, true)
  assert.equal(active.status, 'active')
  const unverified = contract.submitCognition({ kind: 'reflection', content: '没来源的想法' })
  assert.equal(unverified.status, 'unverified')
  const rows = store.readJsonl(paths.cognitions).rows
  assert.equal(rows.length, 2)
  assert.equal(rows.find((row) => row.id === active.id).confidence, 1, 'confidence 夹在 0–1')
  assert.equal(rows.find((row) => row.id === unverified.id).source_event_ids.length, 0)
})
