/**
 * 鱼的记忆 · 工单（Ticket / Assignment / Report）
 *
 * 只有 Eval 能开单；单子自己管自己的状态，不跟着执行器走。
 * 同一个 Trigger 被接两次也只出一张单（幂等）。
 */

let sequence = 0

function nextId(prefix, now) {
  sequence += 1
  const stamp = new Date(now).toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)
  return `${prefix}-${stamp}-${String(sequence).padStart(3, '0')}`
}

export const TICKET_STATES = ['open', 'ended']
export const ASSIGNMENT_STATES = ['pending', 'running', 'ended']
export const REPORT_STATES = ['progress', 'waiting', 'ready', 'blocked', 'failed', 'dropped']

/**
 * Eval 接单 → 建 Ticket。
 * @param {object} input mandate / threadId / inputs（事件 id 列表）/ now
 */
export function createTicket(input) {
  const now = input.now ?? Date.now()
  return {
    id: nextId('tkt', now),
    schema: 'fish-memory/ticket@1',
    threadId: input.threadId ?? 'thread-default',
    state: 'open',
    createdAt: new Date(now).toISOString(),
    endedAt: null,
    endedBy: null,
    mandate: {
      policyVersion: input.mandate?.policyVersion ?? null,
      policyHash: input.mandate?.policyHash ?? null,
      scope: input.mandate?.scope ?? 'observation',
      strength: input.mandate?.strength ?? 'inferred',
      rules: input.mandate?.rules ?? [],
      evidenceEventIds: input.mandate?.evidenceEventIds ?? [],
      grantedAt: input.mandate?.grantedAt ?? new Date(now).toISOString(),
    },
    inputs: (input.inputs ?? []).map((eventId) => ({ kind: 'trigger', id: eventId })),
    assignment: { executorId: null, state: 'pending', startedAt: null, endedAt: null },
    report: null,
    stops: [],
  }
}

/** 派工：把单子交给一个执行器实例。 */
export function startAssignment(ticket, executorId, now = Date.now()) {
  return {
    ...ticket,
    assignment: {
      ...ticket.assignment,
      executorId,
      state: 'running',
      startedAt: new Date(now).toISOString(),
      endedAt: null,
    },
  }
}

/** 执行器回报：progress / waiting / ready / blocked / failed / dropped。 */
export function reportAssignment(ticket, report, now = Date.now()) {
  const state = REPORT_STATES.includes(report?.state) ? report.state : 'progress'
  return {
    ...ticket,
    report: {
      state,
      at: new Date(now).toISOString(),
      summary: String(report?.summary ?? '').slice(0, 200),
      produced: report?.produced ?? null,
      error: report?.error ?? null,
    },
  }
}

/** 执行结束：assignment 归一，Ticket 由执行器侧收口（本人不能停自己）。 */
export function endAssignment(ticket, now = Date.now()) {
  return {
    ...ticket,
    assignment: { ...ticket.assignment, state: 'ended', endedAt: new Date(now).toISOString() },
  }
}

/** 关单：只有执行器的终报才能关。 */
export function endTicket(ticket, by = 'executor', now = Date.now()) {
  return {
    ...ticket,
    state: 'ended',
    endedAt: new Date(now).toISOString(),
    endedBy: by,
  }
}

/** 人叫停：只记一次停下，之后同一 Thread 的消息不再唤醒这张单。 */
export function stopTicket(ticket, by = 'person', now = Date.now()) {
  return {
    ...ticket,
    state: 'ended',
    endedAt: new Date(now).toISOString(),
    endedBy: by,
    stops: [...(ticket.stops ?? []), { at: new Date(now).toISOString(), by }],
  }
}

/** 恢复：结束的单子可以接着干，但授权要按当前策略重新核一遍。 */
export function resumeTicket(ticket, mandate, now = Date.now()) {
  if (ticket.state !== 'ended') return ticket
  if ((ticket.stops ?? []).some((stop) => stop.by === 'person')) return ticket
  return {
    ...ticket,
    state: 'open',
    endedAt: null,
    endedBy: null,
    mandate: { ...ticket.mandate, ...(mandate ?? {}) },
    assignment: { ...ticket.assignment, state: 'pending', startedAt: null, endedAt: null },
    resumedAt: new Date(now).toISOString(),
  }
}

/** 幂等：同一批事件已经有单子就复用。 */
export function findTicketByEvents(tickets, eventIds) {
  const wanted = new Set((eventIds ?? []).filter(Boolean))
  if (wanted.size === 0) return null
  return (
    (tickets ?? []).find((ticket) =>
      (ticket.inputs ?? []).some((input) => wanted.has(input.id)),
    ) ?? null
  )
}

export function openTickets(tickets) {
  return (tickets ?? []).filter((ticket) => ticket.state === 'open')
}

export function ticketStats(tickets, now = Date.now()) {
  const rows = tickets ?? []
  const dayAgo = now - 24 * 60 * 60 * 1000
  return {
    total: rows.length,
    open: rows.filter((ticket) => ticket.state === 'open').length,
    ended: rows.filter((ticket) => ticket.state === 'ended').length,
    endedToday: rows.filter((ticket) => ticket.endedAt && Date.parse(ticket.endedAt) >= dayAgo).length,
    pending: rows.filter((ticket) => ticket.assignment?.state === 'pending').length,
    running: rows.filter((ticket) => ticket.assignment?.state === 'running').length,
    failed: rows.filter((ticket) => ticket.report?.state === 'failed').length,
  }
}

/** 已产出观察的条数（按天的配额用）。 */
export function observationsOnDay(tickets, now = Date.now()) {
  const dayStart = new Date(now)
  dayStart.setHours(0, 0, 0, 0)
  const since = dayStart.getTime()
  return (tickets ?? []).filter((ticket) => {
    if (ticket.report?.state !== 'ready') return false
    const at = Date.parse(ticket.report?.at ?? '')
    return Number.isFinite(at) && at >= since
  }).length
}

export function lastAcceptedAt(tickets) {
  const times = (tickets ?? [])
    .map((ticket) => Date.parse(ticket.mandate?.grantedAt ?? ''))
    .filter((value) => Number.isFinite(value))
  return times.length > 0 ? Math.max(...times) : 0
}
