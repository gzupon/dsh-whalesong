/**
 * 鱼的记忆 · 工单状态机
 *
 * 一张工单就是一轮成长：开单（open）→ 派工（running）→ 写回（reported）→ 关单（closed）。
 * 状态只前进不回退；关掉的单子不会再被打开，免得旧事件被重复消费。
 */
import { randomBytes } from 'node:crypto'

export const TICKET_STATUSES = ['open', 'running', 'reported', 'closed']

function toMs(value) {
  if (value instanceof Date) return value.getTime()
  if (typeof value === 'number') return Number.isFinite(value) ? value : NaN
  if (typeof value === 'string') {
    const parsed = Date.parse(value)
    return Number.isFinite(parsed) ? parsed : NaN
  }
  return NaN
}

function isoOf(now = Date.now()) {
  const ms = toMs(now)
  return new Date(Number.isFinite(ms) ? ms : Date.now()).toISOString()
}

/** 单号：时间戳 + 随机后缀。同一个毫秒连开两张也不会撞。 */
export function ticketId(now = Date.now()) {
  const ms = toMs(now)
  const iso = new Date(Number.isFinite(ms) ? ms : Date.now()).toISOString()
  const stamp = `${iso.slice(0, 10).replace(/-/g, '')}T${iso.slice(11, 19).replace(/:/g, '')}`
  return `tkt-${stamp}-${randomBytes(3).toString('hex')}`
}

function reportOf(output, now) {
  const versions = output?.versions && typeof output.versions === 'object' ? output.versions : {}
  return {
    at: isoOf(now),
    observationId: output?.observationId != null ? String(output.observationId) : null,
    versions: {
      memory: versions.memory ?? null,
      persona: versions.persona ?? null,
      character: versions.character ?? null,
    },
  }
}

function resultText(result) {
  if (result == null) return null
  if (typeof result === 'string') return result
  if (typeof result === 'number' || typeof result === 'boolean') return String(result)
  if (typeof result === 'object') {
    if (typeof result.result === 'string') return result.result
    if (typeof result.summary === 'string') return result.summary
  }
  return null
}

/** Eval 接单 → 开一张工单。 */
export function openTicket({ id, now, mandate, events } = {}) {
  const when = now ?? Date.now()
  return {
    id: id != null && id !== '' ? String(id) : ticketId(when),
    at: isoOf(when),
    status: 'open',
    mandate: mandate && typeof mandate === 'object' ? mandate : {},
    events: Array.isArray(events) ? events.slice() : [],
    assignment: null,
    report: null,
    endedAt: null,
    result: null,
  }
}

/** 派工：open → running。别的状态一律不动。 */
export function startAssignment(ticket, executor, now = Date.now()) {
  if (!ticket || ticket.status !== 'open') return ticket
  return {
    ...ticket,
    status: 'running',
    assignment: { executor: executor ?? null, startedAt: isoOf(now) },
  }
}

/** 执行器回报：running → reported。 */
export function reportAssignment(ticket, output, now = Date.now()) {
  if (!ticket || ticket.status !== 'running') return ticket
  return { ...ticket, status: 'reported', report: reportOf(output, now) }
}

/** 结束派工：running → reported；已经回报过就保留原来的 report，不重复改时间。 */
export function endAssignment(ticket, output, now = Date.now()) {
  if (!ticket || ticket.status !== 'running') return ticket
  if (output && typeof output === 'object') {
    return { ...ticket, status: 'reported', report: reportOf(output, now) }
  }
  return { ...ticket, status: 'reported', report: ticket.report ?? reportOf(null, now) }
}

/** 关单：任何未关状态 → closed；result 是给审计看的一句话。 */
export function endTicket(ticket, result, now = Date.now()) {
  if (!ticket || ticket.status === 'closed') return ticket
  return {
    ...ticket,
    status: 'closed',
    endedAt: ticket.endedAt ?? isoOf(now),
    result: resultText(result) ?? ticket.result ?? null,
  }
}

/** 给状态页看：各状态各几张。 */
export function ticketStats(tickets) {
  const rows = Array.isArray(tickets) ? tickets : []
  const stats = { open: 0, running: 0, reported: 0, closed: 0, total: rows.length }
  for (const ticket of rows) {
    const status = String(ticket?.status ?? '')
    if (TICKET_STATUSES.includes(status)) stats[status] += 1
  }
  return stats
}
