/**
 * DSH-WHALESONG · Host 入口
 *
 * 四件事：注册四个工具、挂一个提示段、把配置转成引擎、按候选前缀挂页面接口。
 * 没有定时器、不挂会话事件——建卡靠人喊一声。
 */
import path from 'node:path'

import { FishMemory } from './lib/engine.js?rev=76'
import { detectEstimator } from './lib/estimator.js?rev=76'
import { ROUTE_PREFIXES, createApiHandler } from './lib/api.js?rev=76'
import { requestFromSession, resolveRequest } from './lib/scope.js?rev=76'
import { conversationAllowed } from './lib/egress.js?rev=76'
import { createEstimatorRegistry } from './lib/estimator-registry.js?rev=76'
import { DIRECT_DRIVER, callDirectChat, directLlmConfig } from './lib/direct-llm.js?rev=76'
import { AGENT_DRIVER, runAgentLoopConsult } from './lib/agent-driver.js?rev=76'

export const name = 'dsh-whalesong'
export const inject = ['tools', 'systemPrompt']

export function apply(ctx, config = {}) {
  const stateDir = String(config.stateDir ?? '').trim() || defaultStateDir()
  const engines = new Map()
  const estimatorRegistry = createEstimatorRegistry()
  let estimator = null
  let estimatorAt = 0
  const estimatorFor = () => {
    const now = Date.now()
    // D7：首次探测后允许重探（宿主 tokenMeter 可能在启动后才就绪）。
    if (!estimator || now - estimatorAt > 60_000) {
      let tokenMeter = null
      try {
        tokenMeter = ctx.get?.('tokenMeter') ?? null
      } catch {
        tokenMeter = null
      }
      estimator = detectEstimator({ tokenMeter, safetyFactor: 0.4, messageBoundaries: 1 })
      estimatorAt = now
      // S2：宿主口径就注册到配置里点名的模型上；只有保守回退时不注册（未知仍要警告）。
      if (estimator && estimator.kind !== 'fallback_estimated') {
        const models = []
        if (config.subagent && config.subagent.model) models.push(String(config.subagent.model))
        if (Array.isArray(config.estimatorModels)) models.push(...config.estimatorModels.map(String))
        for (const modelId of new Set(models.map((row) => row.trim()).filter(Boolean))) {
          try {
            estimatorRegistry.register(modelId, estimator)
          } catch {
            /* 名称不合法就跳过，不阻断 */
          }
        }
      }
      for (const engine of engines.values()) engine.setEstimator?.(estimator)
    }
    return estimator
  }

  function engineFor() {
    const key = `${stateDir}::${String(config.fishDir ?? '')}`
    if (!engines.has(key)) {
      const engine = new FishMemory({ stateDir, config, estimator: estimatorFor(), estimators: estimatorRegistry })
      engine.load()
      engines.set(key, engine)
    }
    return engines.get(key)
  }

  const latestUserText = (session) => {
    try {
      const messages = session.deriveMessages()
      for (let index = messages.length - 1; index >= 0; index -= 1) {
        const message = messages[index]
        if (message?.role !== 'user') continue
        const text = (Array.isArray(message.content) ? message.content : [])
          .filter((block) => block && block.type === 'text')
          .map((block) => String(block.text ?? ''))
          .join('\n')
          .trim()
        if (text) return text.slice(0, 2000)
      }
    } catch {
      /* 取不到就当前任务为空 */
    }
    return ''
  }

  // 组装期是唯一能同时拿到 initiator/session/窗口的时机；拿不到就退回配置。
  const runtimeForAssembly = () => {
    try {
      const agent = ctx.get?.('agents')?.currentInitiator?.()
      if (!agent) return {}
      const session = ctx.get?.('sessions')?.get?.(agent.id)
      if (!session) return {}
      let contextWindow = null
      let pressureTokens = null
      try {
        const pressure = ctx.get?.('tokenMeter')?.contextPressure?.(session)
        contextWindow = Number.isFinite(Number(pressure?.contextWindow)) ? Number(pressure.contextWindow) : null
        pressureTokens = Number.isFinite(Number(pressure?.pressureTokens)) ? Number(pressure.pressureTokens) : null
      } catch {
        /* 没有窗口数据就按配置 */
      }
      // D12：注入路径必须携带 conversation；timeline 只认服务侧 principal 映射。
      const request = requestFromSession({ session, config })
      return { taskText: latestUserText(session), contextWindow, pressureTokens, request }
    } catch {
      return {}
    }
  }

  const currentSession = () => {
    try {
      const agent = ctx.get?.('agents')?.currentInitiator?.()
      return agent ? (ctx.get?.('sessions')?.get?.(agent.id) ?? null) : null
    } catch {
      return null
    }
  }

  // 工具调用与注入走同一套 R：conversation 是当前会话，timeline 由配置决定。
  const currentRequest = () => {
    try {
      return requestFromSession({ session: currentSession(), config })
    } catch {
      return resolveRequest({ request: {}, config })
    }
  }

  // ---------------------------------------------------------------- 提示段

  ctx.systemPrompt?.section?.({
    name: 'whalesong',
    order: 20,
    // 宿主只读 `text`；记忆正文里出现 `{{` 不能当模板解析。
    interpolate: false,
    text: () => {
      try {
        return engineFor().promptText(runtimeForAssembly())
      } catch {
        return ''
      }
    },
  })

  // 多会话工作台：动手前先读。只在配置打开时注册，默认不打扰。
  if (config.workboard && config.workboard.enabled === true) {
    ctx.systemPrompt?.section?.({
      name: 'workboard',
      order: 21,
      interpolate: false,
      text: () => {
        const command = String(config.workboard?.command ?? '').trim() || 'node scripts/workboard.mjs'
        return [
          '多会话工作台（动手前先读）',
          '这个工作区可能同时开着几条会话。改代码或版本号前：',
          `- 读：\`${command} read\``,
          `- 认领：\`${command} claim --title "…" --files a.js,b.js\``,
          `- 结束：\`${command} release --id … --status done\``,
          `- 版本号：\`${command} bump --to x.y.z\`（必须先 claim；绕过用 --force --reason）`,
          '不要手改 WORKBOARD.json；不要绕过 claim 改版本号。',
        ].join('\n')
      },
    })
  }

  // 本地推送：只给当前会话看它没看过的工台/摄入事件；不唤醒、不推正文。
  if (config.push && config.push.enabled === true) {
    ctx.systemPrompt?.section?.({
      name: 'push-events',
      order: 22,
      interpolate: false,
      text: () => {
        try {
          const session = currentSession()
          if (!session?.id) return ''
          return engineFor().renderPushSection(session.id)
        } catch {
          return ''
        }
      },
    })
  }

  // ---------------------------------------------------------------- 工具

  const CURRENT_TOOLS = Object.freeze(['fish_build', 'fish_recall', 'fish_status', 'fish_verify', 'memory_recall', 'memory_write', 'memory_confirm', 'memory_resolve', 'memory_review', 'memory_transcript_ingest', 'memory_transcript_sessions', 'memory_transcript_tail', 'memory_handoff', 'whale_consult'])

  // ctx.effect(fn) 会立刻执行 fn，把返回的清理函数挂到当前 fiber 上；卸载时才会真跑。
  function holdEffect(disposer) {
    if (typeof ctx.effect !== 'function') return
    try {
      ctx.effect(() => disposer)
    } catch {
      /* 拿不到 effect 就算了，至少这一次是干净的 */
    }
  }

  // tools.register 返回「精确的反注册函数」。以前没接住，重载一次就多一套僵尸工具；
  // 现在每个都交回给 fiber，卸载时一起消失。
  const tool = (definition) => {
    const dispose = ctx.tools.register(definition)
    if (typeof dispose === 'function') {
      holdEffect(() => {
        try {
          dispose()
        } catch {
          /* fiber 已经清过 */
        }
      })
    }
    return dispose
  }

  const json = (value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }]

  tool({
    name: 'fish_status',
    description:
      'Read DSH-WHALESONG state: whether the three cards exist, card versions, version-chain integrity, the four sections of each card, substrate values, source file inventory, L0–L3 layer counts (index / facts / events / archive), and eligibility kept/excluded reasons.',
    parameters: { type: 'object', properties: {}, required: [] },
    output: { schema: { type: 'object' }, render: (_args, value) => json(value) },
    execute: () => engineFor().status(),
  })

  tool({
    name: 'fish_build',
    description:
      'Build the three cards from dsh-fish data: memory (long-term memory / decay / events / substrate), persona (identity / values / cognition / behavior), character (traits / emotions / speech / decisions). Appends them to a version chain and derives the L0 index (id + preview pointers) for prompt assembly. Refuses when already built unless force=true (then appends a new version).',
    parameters: {
      type: 'object',
      properties: {
        force: { type: 'boolean', description: 'Rebuild even if cards exist; appends a new version.' },
      },
      required: [],
    },
    output: { schema: { type: 'object' }, render: (_args, value) => json(value) },
    execute: (args) => engineFor().build({ force: Boolean(args?.force) }),
  })

  tool({
    name: 'fish_verify',
    description: 'Check the version chain structure and report the first broken link. Read-only.',
    parameters: { type: 'object', properties: {}, required: [] },
    output: { schema: { type: 'object' }, render: (_args, value) => json(value) },
    execute: () => engineFor().verify(),
  })

  tool({
    name: 'fish_recall',
    description: 'Search the long-term memory and recent dsh-fish events by literal keywords (Chinese bigrams and ASCII words). Read-only.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'What to look for.' },
        limit: { type: 'integer', description: 'How many hits to return, 1-20. Defaults to 6.' },
      },
      required: ['query'],
    },
    output: { schema: { type: 'object' }, render: (_args, value) => json(value) },
    execute: (args) => engineFor().recall({ query: String(args?.query ?? ''), limit: Number(args?.limit ?? 6), request: currentRequest() }),
  })

  
tool({
  name: 'memory_recall',
  description: 'Recall one memory or event by id (mem_… / evt_… or the card id). Returns original text, evidence, origin pointer and scope; missing or unauthorized ids all return not_found. Read-only.',
  parameters: {
    type: 'object',
    properties: {
      id: { type: 'string', description: 'Memory id (mem_…) or event id (evt_…).' },
    },
    required: ['id'],
  },
  output: { schema: { type: 'object' }, render: (_args, value) => json(value) },
  execute: (args) => engineFor().recallById(String(args?.id ?? ''), currentRequest()),
})


tool({
  name: 'memory_write',
  description: 'Validate a candidate memory/event against write policy: size caps, trust tier, duplicate fingerprint, content echo, private/group sharePolicy. Subagent writes (clientKind=subagent) land in the subagent partition only, with evidence hints verified against dsh-fish events or tx_ transcript pointers; lineage is recorded through readFrom. Dry-run by default; apply=true only appends it to the pending queue for human adjudication, never directly into cards.',
  parameters: {
    type: 'object',
    properties: {
      text: { type: 'string', description: 'Candidate text.' },
      kind: { type: 'string', enum: ['identity', 'memory', 'event'], description: 'Record kind. Defaults to memory.' },
      originKind: { type: 'string', enum: ['user_event', 'assistant_event', 'tool_result', 'human_curated'], description: 'Origin kind; trust tier is derived from this plus evidenceKind.' },
      evidenceKind: { type: 'string', enum: ['user_explicit', 'user_implicit', 'tool_verified', 'human_curated', 'model_inference', 'external_source'], description: 'Evidence kind; confidence/trust are derived, never self-reported.' },
      audience: { type: 'string', enum: ['private', 'group'], description: 'Current conversation audience.' },
      sharePolicy: { type: 'string', enum: ['owner_private', 'conversation_private', 'group_visible'] },
      conversation: { type: 'string', description: 'Conversation id; null for owner-wide.' },
      apply: { type: 'boolean', description: 'Append accepted candidate to the pending queue. Defaults to false.' },
      evidenceHints: {
        type: 'array',
        description: 'Hints only: sourceId of a dsh-fish event (fish:ev_…/evt_…) or tx_ transcript pointer; tx hints need textSha256. Unverified hints downgrade to model_inference.',
        items: {
          type: 'object',
          properties: {
            sourceId: { type: 'string' },
            textSha256: { type: 'string' },
            at: { type: 'string' },
          },
          required: ['sourceId'],
        },
      },
      readFrom: {
        type: 'object',
        description: 'Plan lineage: { planId, revision, recordIds }. Required for subagent writes to be adjudicated without lineage_echo.',
        properties: {
          planId: { type: 'string' },
          revision: { type: 'integer' },
          recordIds: { type: 'array', items: { type: 'string' } },
        },
      },
      consultId: { type: 'string', description: 'D15: inherit readFrom from this consultation, force subagent partition; caller readFrom is ignored.' },
      modelId: { type: 'string', description: 'Subagent model id (origin becomes subagent:<modelId>).' },
    },
    required: ['text'],
  },
  output: { schema: { type: 'object' }, render: (_args, value) => json(value) },
  execute: (args) => engineFor().writeCandidate({
    text: String(args?.text ?? ''),
    kind: args?.kind ?? 'memory',
    originKind: args?.originKind ?? 'user_event',
    evidenceKind: args?.evidenceKind ?? 'user_explicit',
    audience: args?.audience ?? 'private',
    sharePolicy: args?.sharePolicy ?? 'owner_private',
    conversation: args?.conversation ?? null,
    apply: args?.apply === true,
    evidenceHints: Array.isArray(args?.evidenceHints) ? args.evidenceHints : [],
    readFrom: args?.readFrom && typeof args.readFrom === 'object' ? args.readFrom : null,
    consultId: args?.consultId == null ? null : String(args.consultId),
    modelId: args?.modelId == null ? null : String(args.modelId),
    request: currentRequest(),
  }),
})


tool({
  name: 'memory_confirm',
  description: 'List or adjudicate pending proposals. action=list shows ingest proposals plus subagent write candidates (with lineage); confirm applies a create/revise/stale proposal into the ledger, or approves a pending-… write into the subagent partition (lineage_echo refuses); reject drops an ingest proposal or retracts a write candidate. Nothing is activated without confirm; the optional autoApprove setting only auto-confirms safe new creates with a source, never revise/stale/subagent writes.',
  parameters: {
    type: 'object',
    properties: {
      action: { type: 'string', enum: ['list', 'confirm', 'reject'], description: 'Defaults to list.' },
      proposalId: { type: 'string', description: 'Proposal id for confirm/reject (pending-… ids are subagent write candidates).' },
    },
    required: ['action'],
  },
  output: { schema: { type: 'object' }, render: (_args, value) => json(value) },
  execute: (args) => {
    const engine = engineFor()
    const action = String(args?.action ?? 'list')
    if (action === 'list') return engine.listProposals()
    const proposalId = String(args?.proposalId ?? '')
    if (proposalId.startsWith('pending-')) {
      return engine.confirmWriteProposal(proposalId, { action: action === 'reject' ? 'reject' : 'approve' })
    }
    return engine.confirmProposal(proposalId, { action })
  },
})

tool({
  name: 'memory_resolve',
  description: 'Resolve a conflict between memory records: the winner stays active, losers become superseded (or retracted), and both sides drop the contradicts link. Human action; writes ledger entries plus audit.',
  parameters: {
    type: 'object',
    properties: {
      winnerId: { type: 'string', description: 'Record id that wins.' },
      loserIds: { type: 'array', items: { type: 'string' }, description: 'Records that lose.' },
      decision: { type: 'string', enum: ['supersede', 'retract'], description: 'Loser end state. Defaults to supersede.' },
      expectedRevision: { type: 'integer' },
      idempotencyKey: { type: 'string' },
    },
    required: ['winnerId', 'loserIds'],
  },
  output: { schema: { type: 'object' }, render: (_args, value) => json(value) },
  execute: (args) => engineFor().resolveConflict({
    winnerId: String(args?.winnerId ?? ''),
    loserIds: Array.isArray(args?.loserIds) ? args.loserIds : [],
    decision: args?.decision === 'retract' ? 'retract' : 'supersede',
    expectedRevision: args?.expectedRevision ?? null,
    idempotencyKey: args?.idempotencyKey ?? null,
  }),
})

tool({
  name: 'memory_review',
  description: 'Lifecycle review (§15): mark active records older than their evidence review period as stale (user/human 180d, tool 90d, external 30d, model 14d). Never deletes; purge stays explicit.',
  parameters: {
    type: 'object',
    properties: {
      now: { type: 'integer', description: 'Optional epoch ms to review against.' },
      expectedRevision: { type: 'integer' },
      idempotencyKey: { type: 'string' },
    },
    required: [],
  },
  output: { schema: { type: 'object' }, render: (_args, value) => json(value) },
  execute: (args) => engineFor().reviewMemories({
    now: args?.now ?? null,
    expectedRevision: args?.expectedRevision ?? null,
    idempotencyKey: args?.idempotencyKey ?? null,
  }),
})

tool({
  name: 'memory_transcript_ingest',
  description: 'P2.5 read-only transcript pointer ingestion. Disabled unless config.transcript.enabled=true. Reads DSH session files, writes only tx pointers/hashes/cursors; no transcript text enters prompt.',
  parameters: { type: 'object', properties: {}, required: [] },
  output: { schema: { type: 'object' }, render: (_args, value) => json(value) },
  execute: () => engineFor().ingestTranscripts(),
})

tool({
  name: 'memory_transcript_sessions',
  description: 'List DSH sessions visible in the current timeline (metadata only; no text, no paths, no cwd). Host tool only: not available to subagents or MCP. timeline=null returns only the current session.',
  parameters: {
    type: 'object',
    properties: {
      timeline: { type: 'string', description: 'Optional timeline override; defaults to the current request timeline.' },
      limit: { type: 'integer', description: 'Max sessions, 1-100. Defaults to 20.' },
    },
    required: [],
  },
  output: { schema: { type: 'object' }, render: (_args, value) => json(value) },
  execute: (args) => {
    const request = currentRequest()
    if (request.clientKind !== 'local') return { ok: false, reason: 'transcript_egress_forbidden' }
    return engineFor().transcriptSessions({
      timeline: args?.timeline ?? null,
      currentSessionId: request.conversation,
      limit: args?.limit ?? 20,
      request,
    })
  },
})

tool({
  name: 'memory_transcript_tail',
  description: 'Read a bounded tail of DSH session text in the current timeline (host tool only; never MCP, never subagents). Defaults exclude the current session, use the current timeline, and double-cap count/chars. Not for egress.',
  parameters: {
    type: 'object',
    properties: {
      sessionId: { type: 'string' },
      timeline: { type: 'string' },
      since: { type: 'string' },
      until: { type: 'string' },
      limit: { type: 'integer' },
      maxChars: { type: 'integer' },
      includeEcho: { type: 'boolean' },
      includeAssistant: { type: 'boolean' },
      speaker: { type: 'string' },
    },
    required: [],
  },
  output: { schema: { type: 'object' }, render: (_args, value) => json(value) },
  execute: (args) => {
    const request = currentRequest()
    if (request.clientKind !== 'local') return { ok: false, reason: 'transcript_egress_forbidden' }
    return engineFor().tailTranscript({
      sessionId: args?.sessionId ?? null,
      timeline: args?.timeline ?? null,
      excludeSessionId: request.conversation,
      request,
      limit: args?.limit ?? 20,
      maxChars: args?.maxChars ?? 4000,
      includeEcho: args?.includeEcho === true,
      includeAssistant: args?.includeAssistant !== false,
      since: args?.since ?? null,
      until: args?.until ?? null,
      speaker: args?.speaker ?? null,
    })
  },
})

tool({
  name: 'memory_handoff',
  description: 'Write one short handoff note (<=400 estimated tokens) for the current timeline so another session can pick up. Not raw transcript, not subagent, never identity, egress denied. Host tool only; not MCP, not for subagents.',
  parameters: {
    type: 'object',
    properties: {
      text: { type: 'string', description: 'Summary to carry across sessions; <=400 estimated tokens.' },
      timeline: { type: 'string', description: 'Optional timeline override; defaults to the current request timeline.' },
    },
    required: ['text'],
  },
  output: { schema: { type: 'object' }, render: (_args, value) => json(value) },
  execute: (args) => {
    const request = currentRequest()
    if (request.clientKind !== 'local') return { ok: false, reason: 'transcript_egress_forbidden' }
    return engineFor().writeHandoff({
      text: String(args?.text ?? ''),
      timeline: args?.timeline ?? null,
      request,
      keepDays: config.handoff?.keepDays ?? 30,
    })
  },
})

const consultDefinition = {
  name: 'whale_consult',
  description: 'Subagent consultation (v4.3 §14). Disabled unless config.subagent.enabled and config.egressOptIn are both true. Freezes an egress PromptPlan for the task and runs one consultation round. driver=host starts one host subagent through ctx.subagents.startActivation; driver=agent-loop creates a real child Agent via ctx.agents.create and puts the plan in its systemPrompt (tool face restricted to fish_status/fish_recall/memory_recall/memory_write); driver=openai-http calls a configured OpenAI-compatible /chat/completions directly (plan as system message, no tools). Every round records the L3 raw transcript and token usage; memory_write stays dry-run for candidates adjudicated later.',
  parameters: {
    type: 'object',
    properties: {
      task: { type: 'string', description: 'What the subagent should do. Required.' },
      taskOrigin: { type: 'string', enum: ['user_turn', 'agent_composed'], description: 'Default agent_composed; user_turn derives the latest user message from the current session.' },
      model: { type: 'string', description: 'Override model id; defaults to config.subagent.model.' },
    },
    required: ['task'],
  },
  output: { schema: { type: 'object' }, render: (_args, value) => json(value) },
  execute: async (args) => {
    const subagentConfig = config.subagent && typeof config.subagent === 'object' ? config.subagent : {}
    if (subagentConfig.enabled !== true) return { ok: false, reason: 'subagent_disabled' }
    if (config.egressOptIn !== true) return { ok: false, reason: 'egress_disabled' }
    const driver = String(subagentConfig.driver ?? 'agent-loop')
    const policy = String(subagentConfig.replyPolicy ?? 'draft')
    const replyPolicy = ['draft', 'relay', 'silent'].includes(policy) ? policy : 'draft'
    const failOpen = subagentConfig.failOpen !== false
    const maxRelayChars = numberIn(subagentConfig.maxRelayChars, 1, 20000, 4000)
    const consultId = 'consult-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8)
    const taskOrigin = String(args?.taskOrigin ?? 'agent_composed') === 'user_turn' ? 'user_turn' : 'agent_composed'
    const consultMeta = { consultId, replyPolicy, failOpen, maxRelayChars, taskOrigin }
    const outputMeta = (output = '') => ({
      ...consultMeta,
      relayAllowed: replyPolicy === 'relay' && String(output ?? '').length <= maxRelayChars,
      relayOversized: replyPolicy === 'relay' && String(output ?? '').length > maxRelayChars,
    })
    let task = String(args?.task ?? '').trim()
    if (taskOrigin === 'user_turn') {
      task = String(latestUserText(currentSession()) ?? '').trim()
      if (!task) return { ok: false, reason: 'egress_denied', detail: 'task_origin_empty', ...consultMeta }
    }
    if (!task) return { ok: false, reason: 'empty_task' }
    const maxTaskChars = numberIn(subagentConfig.maxTaskChars, 1, 200000, 8000)
    if (task.length > maxTaskChars) return { ok: false, reason: 'task_too_large', chars: task.length, maxTaskChars, ...consultMeta }
    const consultRequest = currentRequest()
    if (!conversationAllowed({ request: consultRequest, allowedConversations: subagentConfig.allowedConversations })) {
      return { ok: false, reason: 'consult_scope_private', ...consultMeta }
    }
    const model = String(args?.model ?? subagentConfig.model ?? '').trim()
    // 宿主路径的 provider 是前置条件，先于建计划判；直连与 direct-driver 不需要 provider。
    if (driver !== DIRECT_DRIVER && driver !== AGENT_DRIVER) {
      const earlyProvider = String(subagentConfig.provider ?? '').trim()
      if (!earlyProvider) return { ok: false, reason: 'subagent_unavailable', detail: 'config.subagent.provider is required' }
      // §14：host 子代理默认必须锁在受限预设上；不配就是继承父级全工具。
      if (subagentConfig.requireAgentPreset !== false && !String(subagentConfig.agentPreset ?? '').trim()) {
        return {
          ok: false,
          reason: 'subagent_unavailable',
          detail: 'config.subagent.agentPreset is required for driver=host (or use driver=agent-loop)',
        }
      }
      if (subagentConfig.hostToolScopeAck !== true) {
        return { ok: false, reason: 'host_tool_scope_unverified', ...consultMeta }
      }
    }
    const engine = engineFor()
    if (taskOrigin === 'agent_composed') {
      const check = typeof engine.assertConsultTask === 'function'
        ? engine.assertConsultTask({ task, taskOrigin, request: currentRequest() })
        : (typeof engine.checkTaskAgainstTailRing === 'function'
          ? engine.checkTaskAgainstTailRing({ task, request: currentRequest() })
          : { ok: true })
      if (check.ok === false) return { ...check, ...consultMeta }
    }
    const plan = engine.project({ request: { clientKind: 'subagent' }, taskText: task, model })
    if (!plan.ok) {
      return { ok: false, reason: plan.reasonCodes?.[0] ?? 'plan_stale', planId: plan.planId ?? null, ...consultMeta }
    }
    const recordIds = [...new Set((plan.plan?.layers ?? []).flatMap((layer) => layer.selectedIds ?? [])
      .map((id) => String(id).replace(/^(identity|relevant|event|index|subagent):/, '')))]
    const readFrom = { planId: plan.planId, revision: plan.plan?.storeRevision ?? null, recordIds }
    const planChars = String(plan.text ?? '').length
    const planRecords = recordIds.length
    if (String(plan.text ?? '').trim() === '' && (String(subagentConfig.emptyPlanPolicy ?? 'fail') !== 'allow' || taskOrigin === 'user_turn')) {
      return { ok: false, reason: 'egress_disabled', detail: 'plan_empty', ...consultMeta }
    }
    const visible = (value) => replyPolicy === 'silent' ? null : value

    // direct-driver：真子 Agent，计划进 systemPrompt，工具面收窄；自己负责 dispose。
    if (driver === AGENT_DRIVER) {
      let parent = null
      try {
        parent = ctx.get?.('agents')?.currentInitiator?.() ?? null
      } catch {
        parent = null
      }
      if (!parent) return { ok: false, reason: 'not_ready' }
      const llmProvider = String(subagentConfig.llmProvider ?? '').trim()
      const result = await runAgentLoopConsult({
        ctx,
        planText: plan.text,
        task,
        parent,
        provider: llmProvider,
        model,
        reasoningEffort: String(subagentConfig.reasoningEffort ?? ''),
        cwd: String(subagentConfig.cwd ?? ''),
        timeoutMs: numberIn(subagentConfig.timeoutMs, 5000, 600000, 120000),
        engine,
        request: currentRequest(),
        readFrom,
      })
      if (result.ok === true) {
        engine.recordConsultRound({
          childId: result.childId,
          consultId, planId: plan.planId,
          model,
          tokens: result.usage?.totalTokens ?? null,
          readFrom,
          transport: AGENT_DRIVER,
          usage: result.usage,
          status: result.stopReason ?? 'ok',
        })
        return {
          ok: true,
          mode: AGENT_DRIVER,
          childId: result.childId,
          ...consultMeta,
          planId: plan.planId,
          planChars,
          planRecords,
          model,
          stopReason: result.stopReason,
          output: visible(result.output),
          usage: result.usage,
          ...outputMeta(result.output),
        }
      }
      engine.recordConsultRound({
        consultId, planId: plan.planId,
        model,
        readFrom,
        transport: AGENT_DRIVER,
        status: result.reason,
      })
      return { ok: false, reason: result.reason, ...consultMeta, ...(result.detail ? { detail: result.detail } : {}) }
    }

    // 2026-12-06 起可选直连 OpenAI-compatible 端点；默认关，仍受 egressOptIn 闸门。
    if (driver === DIRECT_DRIVER) {
      const endpoint = directLlmConfig(subagentConfig, { model })
      if (endpoint.ok !== true) {
        return { ok: false, reason: endpoint.reason, ...consultMeta, ...(endpoint.detail ? { detail: endpoint.detail } : {}) }
      }
      const call = await callDirectChat({
        endpoint,
        system: plan.text,
        user: task,
        model: endpoint.model,
        fetchImpl: globalThis.fetch,
      })
      if (call.ok === true) {
        engine.recordConsultRound({
          consultId, planId: plan.planId,
          model: call.model,
          tokens: call.usage?.totalTokens ?? null,
          readFrom,
          transport: DIRECT_DRIVER,
          endpoint: endpoint.host,
          usage: call.usage,
          status: 'ok',
        })
        return {
          ok: true,
          mode: DIRECT_DRIVER,
          ...consultMeta,
          planId: plan.planId,
          planChars,
          planRecords,
          model: call.model,
          transport: DIRECT_DRIVER,
          output: visible(call.output),
          usage: call.usage,
          ...outputMeta(call.output),
        }
      }
      engine.recordConsultRound({
        consultId, planId: plan.planId,
        model: endpoint.model,
        readFrom,
        transport: DIRECT_DRIVER,
        endpoint: endpoint.host,
        status: call.reason,
      })
      return {
        ok: false,
        reason: call.reason,
        ...consultMeta,
        ...(call.status == null ? {} : { status: call.status }),
        ...(call.detail ? { detail: call.detail } : {}),
      }
    }

    const provider = String(subagentConfig.provider ?? '').trim()
    if (!provider) return { ok: false, reason: 'subagent_unavailable', detail: 'config.subagent.provider is required' }
    let parent = null
    try {
      parent = ctx.get?.('agents')?.currentInitiator?.() ?? null
    } catch {
      parent = null
    }
    if (!parent) return { ok: false, reason: 'not_ready' }
    const subagents = (() => {
      try {
        return ctx.get?.('subagents') ?? null
      } catch {
        return null
      }
    })()
    if (!subagents || typeof subagents.startActivation !== 'function') {
      return { ok: false, reason: 'subagent_unavailable', detail: 'ctx.subagents.startActivation is unavailable' }
    }
    const prompt = `【鲸歌 · 出境投影计划】\n${plan.text}\n\n【任务】\n${task}`
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), numberIn(subagentConfig.timeoutMs, 5000, 600000, 120000))
    const maxDepth = Number(subagentConfig.maxDepth)
    const agentOptions = {
      ...(model ? { model } : {}),
      ...(subagentConfig.reasoningEffort ? { reasoningEffort: String(subagentConfig.reasoningEffort) } : {}),
    }
    try {
      const activation = await subagents.startActivation({
        provider,
        label: 'whale-consult',
        ...(subagentConfig.name ? { name: String(subagentConfig.name) } : {}),
        ...(subagentConfig.agentPreset ? { agentPreset: String(subagentConfig.agentPreset) } : {}),
        ...(Number.isInteger(maxDepth) && maxDepth > 0 ? { maxDepth } : {}),
        ...(subagentConfig.cwd ? { cwd: String(subagentConfig.cwd) } : {}),
        parent,
        prompt: [{ type: 'text', text: prompt }],
        signal: controller.signal,
        delivery: 'parent',
        ...(Object.keys(agentOptions).length > 0 ? { agentOptions } : {}),
      })
      const result = await activation.result
      const output = (Array.isArray(result?.output) ? result.output : [])
        .filter((block) => block && block.type === 'text')
        .map((block) => String(block.text ?? ''))
        .join('\n')
      engine.recordConsultRound({
        childId: activation?.childId ?? null,
        consultId, planId: plan.planId,
        model: model || null,
        readFrom,
        transport: 'subagent',
        status: result?.stopReason ?? null,
      })
      return {
        ok: true,
        childId: activation?.childId ?? null,
        ...consultMeta,
        planId: plan.planId,
        planChars,
        planRecords,
        stopReason: result?.stopReason ?? null,
        output: visible(output),
        structured: result?.structured ?? null,
        ...outputMeta(output),
      }
    } catch (error) {
      // §19：失败轮也要钉 planId/readFrom；只记状态，不记错误正文。
      try {
        engine.recordConsultRound({
          consultId, planId: plan.planId,
          model: model || null,
          readFrom,
          transport: 'subagent',
          status: controller.signal.aborted ? 'aborted' : 'error',
        })
      } catch {
        /* 转写失败不覆盖宿主错误 */
      }
      return { ok: false, reason: 'subagent_unavailable', ...consultMeta, message: String(error?.message ?? error) }
    } finally {
      clearTimeout(timer)
    }
  },
}
tool(consultDefinition)

// 历次热载留下的老 fish_* 工具（audit / brief / contract / cycle / hot / ping /
  // read_fish / revise / verbatim）：注册时没接销毁器，进程里清不掉。用 restrict
  // 把它们从可见工具集里挡掉；每个名字单独挡，某个不认识时不会连累其它。
  function pruneStaleFishTools() {
    const api = ctx.tools
    if (!api || typeof api.definitions !== 'function' || typeof api.restrict !== 'function') return
    let names = []
    try {
      names = api
        .definitions()
        .map((row) => String(row?.name ?? ''))
        .filter((name) => name.startsWith('fish_') && !CURRENT_TOOLS.includes(name))
    } catch {
      return
    }
    for (const name of names) {
      try {
        const lift = api.restrict({ deny: [name] })
        if (typeof lift === 'function') {
          holdEffect(() => {
            try {
              lift()
            } catch {
              /* fiber 已经清过 */
            }
          })
        }
      } catch {
        /* 这个 scope 里不认识这个名字，跳过 */
      }
    }
  }

  pruneStaleFishTools()

  // ---------------------------------------------------------------- 页面接口
  //
  // 宿主热载会重新跑入口，但 ESM 缓存按 URL 记账（见 host.js 的 rev）。
  // 老实例可能还占着旧前缀，register 撞名会抛；所以按 ROUTE_PREFIXES 依次试，
  // 页面按同一张表 + 响应里的 `api` 版本号认注册到的是哪一个。

  const released = []

  ctx.inject?.(['webServer'], (webCtx) => {
    const server = webCtx?.webServer ?? webCtx
    if (!server?.register) return
    for (const prefix of ROUTE_PREFIXES) {
      try {
        const dispose = server.register({
          kind: 'prefix',
          path: prefix,
          handler: createApiHandler({
            engineFor,
            prefix,
            config,
            consult: (input) => consultDefinition.execute(input, {}),
          }),
        })
        if (typeof dispose !== 'function') return
        if (typeof ctx.effect === 'function') {
          ctx.effect(() => () => {
            try {
              dispose()
            } catch {
              /* 卸载时已经没了 */
            }
          })
        } else {
          released.push(dispose)
        }
        return
      } catch {
        /* 这个前缀被老实例占着，试下一个 */
      }
    }
  })

  return () => {
    for (const dispose of released.splice(0)) {
      try {
        dispose()
      } catch {
        /* 忽略 */
      }
    }
    engines.clear()
  }
}

function numberIn(value, min, max, fallback) {
  const number = Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.min(max, Math.max(min, Math.round(number)))
}

function defaultStateDir() {
  const home = process.env.DSH_HOME || path.join(process.env.HOME || process.env.USERPROFILE || '.', '.dsh')
  return path.join(home, 'whalesong')
}
