import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { createContract } from '../lib/contract.js'
import { FishMemory } from '../lib/engine.js'
import { verifyAuditChain } from '../lib/auditchain.js'
import { readJson, readJsonl, sha256Hex } from '../lib/store.js'

function make() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fish-contract-'))
  const engine = {
    files: {
      root,
      events: path.join(root, 'events.jsonl'),
      memories: path.join(root, 'memories.jsonl'),
    },
    config: { retrievalQuota: 5, retrievalMaxChars: 200 },
    now: () => new Date('2026-11-29T12:00:00Z').getTime(),
  }
  const contract = createContract({ engine })
  const auditRows = () => {
    const result = readJsonl(path.join(root, 'audit.jsonl'))
    return Array.isArray(result) ? result : result.rows ?? []
  }
  return { root, engine, contract, auditRows }
}

test('append_event：写入带 content_hash，并留下审计', () => {
  const { contract, auditRows } = make()
  const result = contract.appendEvent({ content: '今天在码头聊了记忆分层', source: 'agent' })
  assert.equal(result.ok, true)
  assert.equal(result.record.persona_id, contract.packId)
  assert.equal(result.record.content_hash, sha256Hex('今天在码头聊了记忆分层'))
  assert.equal(result.record.layer, 'L0')
  assert.equal(result.record.source_event_ids.length, 0)
  assert.equal(auditRows().length, 1)
  assert.ok(auditRows()[0].hash)
})

test('包隔离：写别人的人格一律拒绝', () => {
  const { contract } = make()
  const result = contract.appendEvent({ content: 'x', personaId: 'p-别人' })
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'cross-persona-denied')
  assert.equal(contract.recall({ query: 'x', personaId: 'p-别人' }).reason, 'cross-persona-denied')
})

test('recall：返回证据 + 配额 + 来源', () => {
  const { contract } = make()
  contract.appendEvent({ content: '记忆分层要按预算注入上下文' })
  contract.appendEvent({ content: '和记忆无关的一句话' })
  const result = contract.recall({ query: '记忆分层', limit: 3 })
  assert.equal(result.ok, true)
  assert.ok(result.evidence.length >= 1)
  assert.equal(result.quota_limit, 3)
  assert.ok(result.quota_used <= 3)
  const hit = result.evidence[0]
  assert.ok(hit.source_event_ids.length >= 1)
  assert.equal(hit.unverified, false)
  assert.match(result.reason, /命中/)
})

test('submit_cognition：有来源才能算可信，无来源标 unverified', () => {
  const { contract } = make()
  const event = contract.appendEvent({ content: '老板说讨厌被追问' }).record

  const verified = contract.submitCognition({
    kind: 'judgment',
    content: '老板可能不喜欢被反复确认',
    sourceEventIds: [event.id],
    confidence: 0.6,
  })
  assert.equal(verified.ok, true)
  assert.equal(verified.record.status, 'active')
  assert.equal(verified.record.layer, 'L2')

  const guess = contract.submitCognition({ kind: 'reflection', content: '也许他就是累了' })
  assert.equal(guess.ok, true)
  assert.equal(guess.record.status, 'unverified')

  const bad = contract.submitCognition({ kind: '瞎猜', content: 'x' })
  assert.equal(bad.ok, false)
  assert.equal(bad.reason, 'bad-kind')

  const unknown = contract.submitCognition({ kind: 'judgment', content: 'x', sourceEventIds: ['ev-不存在'] })
  assert.equal(unknown.ok, false)
  assert.equal(unknown.reason, 'unknown-source-event')
})

test('trace：能顺着 source_event_ids 回到原事件', () => {
  const { contract } = make()
  const event = contract.appendEvent({ content: '他说他周一没空' }).record
  const cognition = contract.submitCognition({
    kind: 'verification',
    content: '确认：周一他确实不在',
    sourceEventIds: [event.id],
  }).record

  const traced = contract.trace({ id: cognition.id })
  assert.equal(traced.ok, true)
  assert.equal(traced.record.content_hash_ok, true)
  assert.equal(traced.chain.length, 1)
  assert.equal(traced.chain[0].id, event.id)
  assert.equal(traced.chain[0].verified, true)
  assert.equal(traced.reachable_to_origin, true)
})

test('request_persona_change：只登记，不自动改人格', () => {
  const { contract, root } = make()
  const result = contract.requestPersonaChange({
    target: 'persona',
    change: { 边界: '不再追问私事' },
    reason: '被反复纠正',
    evidence: ['ev-1'],
  })
  assert.equal(result.ok, true)
  assert.equal(result.applied, false)
  assert.equal(result.request.state, 'pending')
  const stored = readJson(path.join(root, 'change-requests.json'))
  assert.equal(stored.items.length, 1)
})

test('seal / restore：封存后日常检索不返回，但仍可 trace 回来', () => {
  const { contract } = make()
  const event = contract.appendEvent({ content: '一段会被封存的旧记忆' }).record
  assert.equal(contract.seal({ id: event.id, reason: '过时了' }).status, 'sealed')

  const recall = contract.recall({ query: '旧记忆' })
  assert.equal(recall.evidence.some((row) => row.id === event.id), false, '封存的不该再出现在日常检索里')

  const traced = contract.trace({ id: event.id })
  assert.equal(traced.ok, true, '但 trace 必须还能找到')
  assert.equal(traced.record.status, 'sealed')

  assert.equal(contract.restore({ id: event.id, reason: '又想起来了' }).status, 'active')
  assert.equal(contract.recall({ query: '旧记忆' }).evidence.some((row) => row.id === event.id), true)
})

test('人格变更申请：列出 → 批准只改状态，不自动改卡', () => {
  const { contract } = make()
  const created = contract.requestPersonaChange({ target: 'persona', reason: '被纠正过' })
  assert.equal(created.ok, true)

  const listed = contract.listPersonaChanges({ state: 'pending' })
  assert.equal(listed.pending, 1)
  assert.equal(listed.items[0].id, created.request.id)

  const approved = contract.decidePersonaChange({ id: created.request.id, approve: true, note: '同意' })
  assert.equal(approved.ok, true)
  assert.equal(approved.request.state, 'approved')
  assert.equal(approved.applied, false)
  assert.match(approved.note, /不会自动改/)

  const again = contract.decidePersonaChange({ id: created.request.id, approve: false })
  assert.equal(again.ok, false)
  assert.equal(again.reason, 'already-decided')

  const missing = contract.decidePersonaChange({ id: 'cr-不存在' })
  assert.equal(missing.ok, false)
  assert.equal(missing.reason, 'not-found')
})

test('人格变更申请：拒绝也保留原记录', () => {
  const { contract } = make()
  const created = contract.requestPersonaChange({ target: 'character', reason: '语气不对' })
  const denied = contract.decidePersonaChange({ id: created.request.id, approve: false })
  assert.equal(denied.request.state, 'denied')
  const all = contract.listPersonaChanges({})
  assert.equal(all.total, 1)
  assert.equal(all.items[0].state, 'denied')
})

/** 真引擎（有 tokens 和 applyChangeToCard）。 */
function real() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fish-contract-real-'))
  const engine = new FishMemory({
    stateDir: dir,
    config: { cycleMs: 0, personaSeed: '# 岚岚\n我叫岚岚，21 岁，大学生。\n' },
  })
  engine.bootstrap()
  return { dir, engine, contract: createContract({ engine }) }
}

test('apply：批准之后能把变更真正落到卡片（追加新版本，历史不动）', () => {
  const { contract, engine } = real()
  const before = engine.status().cards
  const created = contract.requestPersonaChange({ target: 'persona', change: { notes: '新加的一段' }, reason: '想加' })

  const early = contract.applyPersonaChange({ id: created.request.id })
  assert.equal(early.ok, false)
  assert.equal(early.reason, 'not-approved', '没批准不能落地')

  contract.decidePersonaChange({ id: created.request.id, approve: true })
  const applied = contract.applyPersonaChange({ id: created.request.id })
  assert.equal(applied.ok, true)
  assert.equal(applied.applied, true)
  assert.equal(applied.request.state, 'applied')
  assert.equal(applied.card.kind, 'persona')
  assert.ok(applied.card.newVersion > 0)

  const after = engine.status()
  assert.ok(after.cards.persona.version > 0)
  assert.equal(after.verified, true, '落地之后卡片链仍然自洽')

  const again = contract.applyPersonaChange({ id: created.request.id })
  assert.equal(again.ok, false)
  assert.equal(again.reason, 'already-applied')
})

test('跨人格令牌：申请 → 确认 → 一次性读取；默认拒绝', () => {
  const { contract } = real()
  const none = contract.crossPersonaRead({ token: '瞎写' })
  assert.equal(none.ok, false)
  assert.equal(none.reason, 'no-token')

  const requested = contract.crossPersonaRequest({ targetPersonaId: 'p-另一个', reason: '看过往' })
  assert.equal(requested.ok, true)
  assert.equal(requested.state, 'pending')

  const list = contract.crossPersonaList()
  assert.equal(list.pending.length, 1)

  const confirmed = contract.crossPersonaConfirm({ requestId: requested.requestId, approve: true })
  assert.equal(confirmed.ok, true)
  assert.ok(confirmed.token)

  const read = contract.crossPersonaRead({ token: confirmed.token, targetPersonaId: 'p-另一个' })
  assert.equal(read.ok, true)
  assert.equal(read.consumed, true)

  const reused = contract.crossPersonaRead({ token: confirmed.token, targetPersonaId: 'p-另一个' })
  assert.equal(reused.ok, false)
  assert.equal(reused.reason, 'no-token', '一次性用完就废')
})

test('审计链：多次操作之后仍然完整，改一条立刻断', () => {
  const { contract, root, auditRows } = make()
  contract.appendEvent({ content: '一' })
  contract.appendEvent({ content: '二' })
  contract.submitCognition({ kind: 'judgment', content: '三', sourceEventIds: [] })
  contract.requestPersonaChange({ target: 'character', reason: 'r' })

  const rows = auditRows()
  assert.equal(verifyAuditChain(rows).ok, true)
  assert.ok(rows.length >= 4)

  const tampered = rows.map((row) => ({ ...row }))
  tampered[1].action = '被改了'
  assert.equal(verifyAuditChain(tampered).ok, false)
  assert.equal(tampered.length, auditRows().length)
})
