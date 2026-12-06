/**
 * 鲸歌 · direct-driver（agent-loop，可选）
 *
 * 用 `ctx.agents.create({ setup })` 起一个真子 Agent：
 *   - setup 里把出境计划注册成 child 的 systemPrompt section（不是 user 消息）；
 *   - 工具面 restrict 到只读 + memory_write；
 *   - `followup(task)` 驱动一轮，`whenIdle()` 等结束，从 session 事件取最后一条
 *     assistant 文本与 usage，然后 dispose。
 *
 * 这不是 `ctx.subagents.startActivation`：容量、目录、取消、清理由本驱动自己负责。
 * 只做一次性咨询，不保留 child 供后续 send_message。
 */
import { randomUUID } from 'node:crypto'

export const AGENT_DRIVER = 'agent-loop'
export const AGENT_DRIVER_ALLOWED_TOOLS = Object.freeze([
  'fish_status',
  'fish_recall',
  'memory_recall',
  'memory_write',
])

function textOfBlocks(content) {
  if (!Array.isArray(content)) return ''
  return content
    .filter((block) => block && String(block.type ?? '') === 'text')
    .map((block) => String(block.text ?? ''))
    .join('')
}

function collectSession(session) {
  const events = typeof session?.snapshotEvents === 'function' ? session.snapshotEvents() : []
  let output = ''
  let stopReason = null
  let promptTokens = 0
  let completionTokens = 0
  let totalTokens = 0
  for (const event of events) {
    if (event?.type === 'assistant/message') {
      const text = textOfBlocks(event.data?.message?.content)
      if (text.trim()) output = text
      const usage = event.data?.usage
      if (usage && typeof usage === 'object') {
        promptTokens += Number(usage.inputTokens) || 0
        completionTokens += Number(usage.outputTokens) || 0
        totalTokens += Number(usage.totalTokens) || (Number(usage.inputTokens) || 0) + (Number(usage.outputTokens) || 0)
      }
    }
    if (event?.type === 'turn/end') stopReason = event.data?.reason?.kind ?? null
  }
  return {
    output,
    stopReason,
    usage: totalTokens > 0 || promptTokens > 0 || completionTokens > 0
      ? { promptTokens, completionTokens, totalTokens }
      : null,
  }
}

/**
 * 起一个 agent-loop 子代理跑一轮咨询。
 * @param {object} options
 * @returns {Promise<{ok:true, childId:string, output:string, usage:object|null, stopReason:string|null} | {ok:false, reason:string, detail?:string}>}
 */
export async function runAgentLoopConsult({
  ctx,
  planText = '',
  task = '',
  parent = null,
  provider = '',
  model = '',
  reasoningEffort = '',
  cwd = '',
  timeoutMs = 120000,
  signal = null,
} = {}) {
  const agents = (() => {
    try {
      return ctx?.get?.('agents') ?? null
    } catch {
      return null
    }
  })()
  if (!agents || typeof agents.create !== 'function') return { ok: false, reason: 'agent_loop_unavailable', detail: 'ctx.agents.create is unavailable' }
  if (!parent?.id) return { ok: false, reason: 'agent_loop_unavailable', detail: 'no initiating agent' }
  if (!String(provider ?? '').trim()) return { ok: false, reason: 'agent_loop_unavailable', detail: 'config.subagent.llmProvider is required' }
  if (!String(model ?? '').trim()) return { ok: false, reason: 'agent_loop_unavailable', detail: 'config.subagent.model is required' }

  const childId = randomUUID()
  const controller = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    // create 已经完成时 cancel；未完成时 create 的 signal 会中止。
    try {
      child?.cancel?.({ kind: 'parent' })
    } catch {
      /* 还没拿到 agent */
    }
    controller.abort()
  }, Math.max(5000, Math.min(600000, Number(timeoutMs) || 120000)))
  const onAbort = () => {
    try {
      child?.cancel?.({ kind: 'parent' })
    } catch {
      /* 还没拿到 agent */
    }
    controller.abort()
  }
  signal?.addEventListener?.('abort', onAbort, { once: true })

  let child = null
  let handle = null
  try {
    handle = await agents.create({
      sessionId: childId,
      meta: {
        parentSession: parent.id,
        origin: 'subagent',
        delegationDepth: Number(parent?.session?.header?.delegationDepth ?? 0) + 1,
        ...(cwd ? { cwd: String(cwd) } : {}),
      },
      agentOptions: {
        provider: String(provider),
        model: String(model),
        ...(reasoningEffort ? { reasoningEffort: String(reasoningEffort) } : {}),
      },
      signal: controller.signal,
      setup: (childCtx) => {
        if (typeof childCtx?.systemPrompt?.section !== 'function') {
          throw new Error('child systemPrompt is unavailable')
        }
        childCtx.systemPrompt.section({
          name: 'whale.consult.plan',
          order: 100,
          interpolate: false,
          text: String(planText ?? ''),
        })
        if (typeof childCtx?.tools?.restrict !== 'function') {
          throw new Error('child tools.restrict is unavailable')
        }
        childCtx.tools.restrict({ allow: [...AGENT_DRIVER_ALLOWED_TOOLS] })
      },
    })
    child = handle?.agent ?? null
    if (!child || typeof child.followup !== 'function' || typeof child.whenIdle !== 'function') {
      return { ok: false, reason: 'agent_loop_unavailable', detail: 'agent followup/whenIdle is unavailable' }
    }
    child.followup(Object.freeze({
      id: `msg-${randomUUID()}`,
      role: 'user',
      content: Object.freeze([{ type: 'text', text: String(task ?? '') }]),
      source: Object.freeze({ kind: 'user' }),
    }))
    await child.whenIdle()
    if (timedOut) return { ok: false, reason: 'agent_loop_timeout' }
    if (signal?.aborted) return { ok: false, reason: 'agent_loop_cancelled' }
    const collected = collectSession(child.session)
    return {
      ok: true,
      childId,
      output: collected.output,
      usage: collected.usage,
      stopReason: collected.stopReason,
    }
  } catch (error) {
    if (timedOut) return { ok: false, reason: 'agent_loop_timeout' }
    if (signal?.aborted) return { ok: false, reason: 'agent_loop_cancelled' }
    return { ok: false, reason: 'agent_loop_unavailable', detail: String(error?.message ?? error).slice(0, 500) }
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener?.('abort', onAbort)
    try {
      await handle?.dispose?.()
    } catch {
      /* 清理失败不覆盖结果 */
    }
  }
}
