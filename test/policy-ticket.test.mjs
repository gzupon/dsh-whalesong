import assert from 'node:assert/strict'
import test from 'node:test'
import { bumpPolicy, createPolicy, diffPolicy, gate, policyHash } from '../lib/policy.js'
import {
  createTicket,
  endAssignment,
  endTicket,
  findTicketByEvents,
  observationsOnDay,
  reportAssignment,
  resumeTicket,
  startAssignment,
  stopTicket,
  ticketStats,
} from '../lib/ticket.js'

const AT = Date.now()

test('策略：有 hash，改一次版本 +1', () => {
  const policy = createPolicy({}, '2026-11-28T00:00:00.000Z')
  assert.equal(policy.version, 1)
  assert.equal(policy.hash.length, 64)
  const next = bumpPolicy(policy, { rules: { minEvents: 3 } }, '2026-11-28T01:00:00.000Z')
  assert.equal(next.version, 2)
  assert.equal(next.prevVersion, 1)
  assert.equal(next.rules.minEvents, 3)
  assert.notEqual(next.hash, policy.hash)
  assert.equal(policyHash(next), next.hash)
})

test('策略差异：能列出改了哪几个键', () => {
  const before = createPolicy({})
  const after = bumpPolicy(before, { rules: { cooldownMs: 1234 } })
  const diff = diffPolicy(before, after)
  assert.ok(diff.some((row) => row.key === 'rules.cooldownMs' && row.after === 1234))
})

test('gate：策略关了就不接单', () => {
  const policy = createPolicy({ enabled: false })
  const decision = gate(policy, { events: [{ id: 'e1', source: 'user' }], now: AT })
  assert.equal(decision.decision, 'ignore')
  assert.equal(decision.reason, 'policy-disabled')
})

test('gate：事件不够 / 配额满 / 冷却中都是 ignore', () => {
  const policy = createPolicy({ rules: { minEvents: 2 } })
  assert.equal(gate(policy, { events: [{ id: 'e1', source: 'user' }], now: AT }).reason, 'not-enough-events')

  const quota = createPolicy({ rules: { maxObservationsPerDay: 0 } })
  assert.equal(
    gate(quota, { events: [{ id: 'e1', source: 'user' }], observationsToday: 1, now: AT }).reason,
    'quota-reached',
  )

  const cooldown = createPolicy({ rules: { cooldownMs: 10000 } })
  assert.equal(
    gate(cooldown, { events: [{ id: 'e1', source: 'user' }], lastAcceptedAt: AT - 1000, now: AT }).reason,
    'cooldown',
  )
})

test('gate：安静时段给 unavailable，不是 ignore', () => {
  const policy = createPolicy({ rules: { quietHours: { from: '00:00', to: '23:59' } } })
  const decision = gate(policy, { events: [{ id: 'e1', source: 'user' }], now: AT })
  assert.equal(decision.decision, 'unavailable')
  assert.equal(decision.reason, 'quiet-hours')
})

test('gate：规则全过就接单，并给出 Mandate', () => {
  const policy = createPolicy({})
  const decision = gate(policy, {
    events: [{ id: 'e1', source: 'user', isOwner: true }],
    now: AT,
  })
  assert.equal(decision.decision, 'accept')
  assert.equal(decision.strength, 'explicit')
  assert.equal(decision.mandate.policyVersion, policy.version)
  assert.equal(decision.mandate.policyHash, policy.hash)
  assert.deepEqual(decision.mandate.evidenceEventIds, ['e1'])
  assert.ok(decision.checked.includes('quota'))
})

test('gate：来源不在白名单里不算事件', () => {
  const policy = createPolicy({ rules: { allowedSources: ['timer'], minEvents: 1 } })
  const decision = gate(policy, { events: [{ id: 'e1', source: 'user' }], now: AT })
  assert.equal(decision.reason, 'not-enough-events')
})

test('工单：开单 → 派工 → 回报 → 关单', () => {
  const mandate = { policyVersion: 1, policyHash: 'h', strength: 'explicit', evidenceEventIds: ['e1'] }
  let ticket = createTicket({ mandate, inputs: ['e1'], now: AT })
  assert.equal(ticket.state, 'open')
  assert.equal(ticket.assignment.state, 'pending')

  ticket = startAssignment(ticket, 'executor:test', AT + 1)
  assert.equal(ticket.assignment.state, 'running')

  ticket = reportAssignment(ticket, { state: 'ready', summary: '写了一条' }, AT + 2)
  assert.equal(ticket.report.state, 'ready')

  ticket = endTicket(endAssignment(ticket, AT + 3), 'executor', AT + 3)
  assert.equal(ticket.state, 'ended')
  assert.equal(ticket.endedBy, 'executor')
})

test('工单：人叫停之后不能自己恢复', () => {
  let ticket = createTicket({ mandate: {}, inputs: ['e1'], now: AT })
  ticket = stopTicket(ticket, 'person', AT + 1)
  assert.equal(ticket.state, 'ended')
  const resumed = resumeTicket(ticket, { policyVersion: 2 }, AT + 2)
  assert.equal(resumed.state, 'ended', '被叫停的单子不该被自动叫回来')
})

test('工单：没人叫停的结束单可以恢复', () => {
  let ticket = createTicket({ mandate: {}, inputs: ['e1'], now: AT })
  ticket = endTicket(ticket, 'executor', AT + 1)
  const resumed = resumeTicket(ticket, { policyVersion: 2 }, AT + 2)
  assert.equal(resumed.state, 'open')
  assert.equal(resumed.mandate.policyVersion, 2)
})

test('幂等：同一批事件只认一张单', () => {
  const a = createTicket({ mandate: {}, inputs: ['e1'], now: AT })
  const b = createTicket({ mandate: {}, inputs: ['e2'], now: AT })
  assert.equal(findTicketByEvents([a, b], ['e1'])?.id, a.id)
  assert.equal(findTicketByEvents([a, b], ['e9']), null)
})

test('统计：当天产出的观察数', () => {
  const ready = reportAssignment(createTicket({ mandate: {}, inputs: ['e1'], now: AT }), { state: 'ready' }, Date.now())
  const failed = reportAssignment(createTicket({ mandate: {}, inputs: ['e2'], now: AT }), { state: 'failed' }, Date.now())
  assert.equal(observationsOnDay([ready, failed], Date.now()), 1)
  const stats = ticketStats([ready, failed], Date.now())
  assert.equal(stats.total, 2)
  assert.equal(stats.failed, 1)
})
