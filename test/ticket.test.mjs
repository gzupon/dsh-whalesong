/**
 * lib/ticket.js —— 工单状态机。
 * 状态只前进不回退：open → running → reported → closed；
 * 关掉的单子不再被重新打开（旧事件不能被重复消费）。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import {
  TICKET_STATUSES,
  endAssignment,
  endTicket,
  openTicket,
  reportAssignment,
  startAssignment,
  ticketId,
  ticketStats,
} from '../lib/ticket.js'

const NOW = 1700000000000
const AT = new Date(NOW).toISOString()

function open() {
  return openTicket({
    id: 'tkt-1',
    now: NOW,
    mandate: { policyVersion: 1, policyHash: 'sha256:x', strength: 'explicit', evidenceIds: ['e1'] },
    events: ['e1', 'e2'],
  })
}

function running() {
  return startAssignment(open(), 'executor:fish-memory', NOW)
}

function reported() {
  return reportAssignment(running(), { observationId: 'obs_1', versions: { memory: 2, persona: 2 } }, NOW)
}

test('openTicket：open 状态、mandate 保留、事件是拷贝', () => {
  const events = ['e1', 'e2']
  const ticket = openTicket({ now: NOW, mandate: { strength: 'inferred' }, events })
  assert.equal(ticket.status, 'open')
  assert.equal(ticket.at, AT)
  assert.equal(ticket.mandate.strength, 'inferred')
  assert.deepEqual(ticket.events, ['e1', 'e2'])
  assert.equal(ticket.assignment, null)
  assert.equal(ticket.report, null)
  assert.equal(ticket.endedAt, null)
  assert.equal(ticket.result, null)
  assert.match(ticket.id, /^tkt-\d{8}T\d{6}-[a-f0-9]{6}$/)
  events.push('e3')
  assert.deepEqual(ticket.events, ['e1', 'e2'], '工单不该被外部数组改到')

  const explicit = openTicket({ id: 'tkt-fixed', mandate: null, events: null, now: NOW })
  assert.equal(explicit.id, 'tkt-fixed')
  assert.deepEqual(explicit.mandate, {})
  assert.deepEqual(explicit.events, [])
})

test('startAssignment：open → running，记执行器与开始时间；其它状态不动', () => {
  const started = running()
  assert.equal(started.status, 'running')
  assert.deepEqual(started.assignment, { executor: 'executor:fish-memory', startedAt: AT })
  assert.equal(startAssignment(started, 'other', NOW), started, 'running 不能重新派工')
  assert.equal(startAssignment(reported(), 'other', NOW).status, 'reported')
  assert.equal(startAssignment(null, 'x', NOW), null)
})

test('reportAssignment：只有 running 能回报；版本号缺省补 null', () => {
  const result = reported()
  assert.equal(result.status, 'reported')
  assert.equal(result.report.at, AT)
  assert.equal(result.report.observationId, 'obs_1')
  assert.deepEqual(result.report.versions, { memory: 2, persona: 2, character: null })

  assert.equal(reportAssignment(open(), {}, NOW).status, 'open', 'open 不能直接回报')
  assert.equal(reportAssignment(result, {}, NOW), result, 'reported 不能重复回报')
  assert.deepEqual(reportAssignment(running(), {}, NOW).report.observationId, null)
})

test('endAssignment：running → reported；没给输出就保留原 report，其余状态不动', () => {
  const kept = endAssignment(reported(), null, NOW)
  assert.equal(kept.status, 'reported')
  assert.equal(kept.report.observationId, 'obs_1', '已经回报过就保留原来的 report')

  const replaced = endAssignment(running(), { observationId: 'obs_2', versions: {} }, NOW)
  assert.equal(replaced.status, 'reported')
  assert.equal(replaced.report.observationId, 'obs_2')
  assert.deepEqual(replaced.report.versions, { memory: null, persona: null, character: null })
  assert.equal(endAssignment(open(), null, NOW).status, 'open')
  assert.equal(endAssignment(null, {}, NOW), null)
})

test('endTicket：任何未关状态 → closed；已关不再改，result 先取传入再退回原值', () => {
  const closed = endTicket(running(), '这一轮记下了', NOW)
  assert.equal(closed.status, 'closed')
  assert.equal(closed.endedAt, AT)
  assert.equal(closed.result, '这一轮记下了')

  assert.equal(endTicket(open(), { result: '对象里的结果' }).result, '对象里的结果')
  assert.equal(endTicket(open(), { summary: '摘要也行' }).result, '摘要也行')
  assert.equal(endTicket(open(), null).result, null)

  const first = endTicket(running(), '第一次', NOW)
  const second = endTicket(first, '第二次', NOW)
  assert.equal(second, first, '已关单子原样返回，result 不被覆盖')
  assert.equal(endTicket(null, 'x'), null)
})

test('状态不回退：closed 上再派工/回报/结束派工都不动它', () => {
  const closed = endTicket(reported(), '收工', NOW)
  assert.equal(startAssignment(closed, 'executor', NOW), closed)
  assert.equal(reportAssignment(closed, { observationId: 'obs_2' }, NOW), closed)
  assert.equal(endAssignment(closed, { observationId: 'obs_3' }, NOW), closed)
})

test('ticketStats：按状态计数，未知状态不计入', () => {
  const rows = [open(), running(), reported(), endTicket(running(), 'done'), { status: 'weird' }, null]
  assert.deepEqual(ticketStats(rows), { open: 1, running: 1, reported: 1, closed: 1, total: 6 })
  assert.deepEqual(ticketStats(null), { open: 0, running: 0, reported: 0, closed: 0, total: 0 })
  assert.deepEqual(TICKET_STATUSES, ['open', 'running', 'reported', 'closed'])
})

test('ticketId：同一毫秒两张不撞，格式可排序', () => {
  const first = ticketId(NOW)
  const second = ticketId(NOW)
  assert.match(first, /^tkt-20231114T221320-[a-f0-9]{6}$/)
  assert.notEqual(first, second)
})
