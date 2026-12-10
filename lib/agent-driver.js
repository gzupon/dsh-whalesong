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

function toolOutput(value) {
  return [{ type: 'text', text: JSON.stringify(value, null, 2) }]
}

/** S18：child 同名包装；execute 不再复用宿主 R，而是强制 childScope。 */
function childToolDefinitions({ engine, request, readFrom }) {
  if (!engine || typeof engine.childRecall !== 'function' || typeof engine.childRecallById !== 'function'
    || typeof engine.childStatus !== 'function' || typeof engine.childWrite !== 'function') {
    throw new Error('child data plane is unavailable')
  }
  return [
    {
      name: 'fish_status',
      description: 'Child-safe status projection (S18). No eligibility/pending/subagent counts.',
      parameters: { type: 'object', properties: {}, required: [] },
      output: { schema: { type: 'object' }, render: (_args, value) => toolOutput(value) },
      execute: () => engine.childStatus(),
    },
    {
      name: 'fish_recall',
      description: 'Child-safe recall; egress-denied records are dropped (S18).',
      parameters: {
        type: 'object',
        properties: { query: { type: 'string' }, limit: { type: 'integer' } },
        required: ['query'],
      },
      output: { schema: { type: 'object' }, render: (_args, value) => toolOutput(value) },
      execute: (args) => engine.childRecall({ query: String(args?.query ?? ''), limit: args?.limit ?? 6, request }),
    },
    {
      name: 'memory_recall',
      description: 'Child-safe recall by id; denied/unauthorized ids all return not_found (S18).',
      parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
      output: { schema: { type: 'object' }, render: (_args, value) => toolOutput(value) },
      execute: (args) => engine.childRecallById(String(args?.id ?? ''), request),
    },
    {
      name: 'memory_write',
      description: 'Child write candidate; forced subagent partition and inherited readFrom (S18).',
      parameters: {
        type: 'object',
        properties: {
          text: { type: 'string' },
          kind: { type: 'string', enum: ['memory', 'event'] },
          evidenceHints: { type: 'array' },
        },
        required: ['text'],
      },
      output: { schema: { type: 'object' }, render: (_args, value) => toolOutput(value) },
      execute: (args) => engine.childWrite({
        text: String(args?.text ?? ''),
        kind: String(args?.kind ?? 'memory'),
        evidenceHints: Array.isArray(args?.evidenceHints) ? args.evidenceHints : [],
        request,
        readFrom,
      }),
    },
  ]
}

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
  engine = null,
  request = null,
  readFrom = null,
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
        if (typeof childCtx.tools.register !== 'function') {
          const shadow = new Error('child tools.register is unavailable')
          shadow.code = 'child_tool_shadow_unsupported'
          throw shadow
        }
        // S18：先注册同名包装，再 restrict；注册失败绝不退回裸 restrict。
        const childTools = childToolDefinitions({ engine, request, readFrom })
        for (const definition of childTools) {
          try {
            childCtx.tools.register(definition)
          } catch (error) {
            const shadow = new Error(`child tool shadow failed: ${definition.name}: ${String(error?.message ?? error)}`)
            shadow.code = 'child_tool_shadow_unsupported'
            throw shadow
          }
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
    if (error?.code === 'child_tool_shadow_unsupported') {
      return { ok: false, reason: 'child_tool_shadow_unsupported', detail: String(error?.message ?? error).slice(0, 500) }
    }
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
