/**
 * 鱼的记忆 · Host 半侧
 *
 * 多套人设 = 多个包。根目录只有 `packs/` 和 `active.json`；
 * 每个包自带 cards / state / policy / tickets / events / memories / audit，物理隔离。
 *
 * 注入、工具、检索、审计全部只认 active 那个包；页面上能做的事只有：
 * 建包、切包、废弃/恢复/删包（挪进 _trash），以及第一次建卡的载入人设。
 * **已封存的卡片永远不能改**——包管理不碰卡片内容。
 */
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'
import { FishMemory } from './lib/engine.js'
import { PackStore } from './lib/packs.js'
import { importLegacy, scanLegacy } from './lib/migrate.js'
import { eventText } from './lib/auditstream.js'
import { KIND_LABEL, KINDS } from './lib/seal.js'

export const name = 'fish-memory'
export const inject = ['tools', 'systemPrompt']

const SECTION_ORDER = 900
const MAX_PERSONA_CHARS = 200_000
const MAX_BODY_BYTES = 400_000

function textBlocks(text) {
  return [{ type: 'text', text: String(text ?? '') }]
}

/** 裸 JSON Schema：对象根 + required 数组（属性里不要塞 required: true）。 */
function params(properties, required = []) {
  return { type: 'object', properties, additionalProperties: false, ...(required.length ? { required } : {}) }
}

function dshHome() {
  const env = String(process.env.DSH_HOME ?? '').trim()
  return env || path.join(os.homedir(), '.dsh')
}

function stateDirOf(config) {
  const dir = String(config?.stateDir ?? '').trim()
  return dir || path.join(dshHome(), 'fish-memory')
}

/**
 * 事件提取器版本。改了提取逻辑就把这个号 +1，
 * 这样 fish_status 能看出宿主现在跑的是哪一版代码（排查“改了没生效”用）。
 *
 * v2 包含：只认 user/message、从 data.content 取 ContentBlock[]、
 * 过滤框架注入（<goal_round> / <system-reminder> / Current working directory …）、
 * 以及「真人话 + 框架尾巴」时从尾巴截断而不是整条丢。
 */
const EXTRACTOR_VERSION = 2

/**
 * 把 content 摊成纯文本：content 可能是字符串，也可能是 ContentBlock[]。
 * 只取 type === 'text' 的块，图片/工具调用一律跳过。
 */
function textOfContent(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map((block) => {
      if (typeof block === 'string') return block
      if (block && block.type === 'text' && typeof block.text === 'string') return block.text
      return ''
    })
    .filter(Boolean)
    .join('\n')
}

/** 这些是宿主/框架塞进来的伪用户消息，不是人说的话，不该进记忆。 */
const HARNESS_MARKERS = [
  '<goal_round>',
  '<system-reminder>',
  '<available_skills>',
  'Current working directory:',
  'You are an AI agent powered by',
  'The information below describes your current session',
]

/** 这些经常被追加在真人消息尾巴上，从它们开始截断，保留前面的人话。 */
const TRAILING_MARKERS = [
  '<system-reminder>',
  '<goal_round>',
  '<available_skills>',
  'Time sampled while preparing',
  'Elapsed since the preceding',
  'Browser time zone for this request',
  'Current working directory:',
]

function looksLikeHarnessText(text) {
  if (!text) return false
  return HARNESS_MARKERS.some((marker) => text.includes(marker))
}

/**
 * 真人消息里夹着框架尾巴时，从尾巴开始截断；截完还是空就丢掉。
 * 之所以不是整条丢：一句真话后面跟着一行 "Time sampled…" 时，整条丢会白丢一句真话。
 */
function sanitizeUserText(text) {
  let value = String(text ?? '')
  for (const marker of TRAILING_MARKERS) {
    const index = value.indexOf(marker)
    if (index >= 0) value = value.slice(0, index)
  }
  return value.replace(/\s+/g, ' ').trim()
}

/**
 * 从 session/event 里抠一句人类输入。
 *
 * 真实契约（cordis Inspect 查到的）：
 *   'session/event'(session, event: SessionEvent)
 *   SessionEvent = { type, seq, time, data, ignorable?, surfaceOp? }
 *   人类输入是 type === 'user/message'，data 是 UserMessage（content: ContentBlock[]）。
 * 抠不到、或看起来是框架注入的，一律返回 null（宁可不记，也别乱记）。
 */
function extractUserText(event) {
  if (!event || typeof event !== 'object') return null
  if (event.type !== 'user/message') return null
  if (event.ignorable) return null
  const data = event.data ?? {}
  const message = data.message ?? data
  const text = (
    textOfContent(message?.content) ||
    textOfContent(data.content) ||
    textOfContent(data.text) ||
    ''
  ).trim()
  if (!text) return null
  if (looksLikeHarnessText(text)) return null
  const clean = sanitizeUserText(text)
  if (!clean) return null
  return clean.slice(0, 500)
}

/** 没有任何包时的状态骨架，字段跟正常 status 对齐，页面不用分叉。 */
function emptyStatus(packs, config, stateDir) {
  return {
    schema: 'fish-memory/status@1',
    at: new Date().toISOString(),
    stateDir,
    mode: 'read-only',
    initialized: false,
    canSeed: packs.total === 0,
    dead: null,
    verified: true,
    chains: {
      memory: { ok: true, empty: true, count: 0 },
      persona: { ok: true, empty: true, count: 0 },
      character: { ok: true, empty: true, count: 0 },
    },
    persona: null,
    cards: { memory: null, persona: null, character: null },
    memory: null,
    cycle: {
      cycles: 0,
      lastTickAt: null,
      lastEventAt: null,
      lastObservationAt: null,
      pending: null,
      nextAt: null,
      intervalMs: Number(config.cycleMs ?? 12 * 60 * 60 * 1000),
    },
    policy: null,
    tickets: { total: 0, open: 0, ended: 0, endedToday: 0, pending: 0, running: 0, failed: 0 },
    events: { total: 0, badLines: 0 },
    layers: {
      stats: {
        L0: { count: 0, chars: 0 },
        L1: { count: 0, chars: 0 },
        L2: { count: 0, chars: 0, days: 0 },
        L3: { files: 0, lines: 0, bytes: 0, quotaRatio: 0, sessions: 0 },
        totalChars: 0,
      },
      facts: [],
      recent: [],
      index: [],
    },
    archive: { files: 0, lines: 0, bytes: 0, quotaBytes: 0, quotaRatio: 0, sessions: 0 },
    topics: { key: 'hot', size: 0, top: [] },
    actions: [],
    auditStream: { file: null, bytes: 0 },
    agents: { configured: false, file: null, chars: 0, exists: false, hasBlock: false },
    audit: [],
    pageOrder: Number(config.pageOrder ?? 49),
    pack: null,
    packs,
  }
}

export function apply(ctx, config = {}) {
  const stateDir = stateDirOf(config)
  const store = new PackStore(stateDir)
  let migration = null
  try {
    migration = store.ensure()
  } catch (error) {
    ctx.logger?.warn?.('fish-memory 初始化人设包仓库失败：%s', String(error?.message ?? error))
  }

  // 回收站保留策略：0 = 不自动清（默认，删了就一直留着）；>0 天则每次启动清一次旧的。
  try {
    const retentionDays = Number(config.trashRetentionDays ?? 0)
    if (retentionDays > 0) store.purgeTrash({ olderThanMs: retentionDays * 24 * 60 * 60 * 1000 })
  } catch (error) {
    ctx.logger?.warn?.('fish-memory 回收站清理失败：%s', String(error?.message ?? error))
  }

  /** 一个包一个引擎实例，按需建、按 id 缓存；绝不跨包复用。 */
  const engines = new Map()
  function engineOf(packId) {
    if (!packId) return null
    const cached = engines.get(packId)
    if (cached) return cached
    let engine = null
    try {
      engine = new FishMemory({ stateDir: store.dirOf(packId), config })
      engine.load()
    } catch {
      return null
    }
    engines.set(packId, engine)
    return engine
  }
  function activeEngine() {
    return engineOf(store.activeId())
  }

  // 第一次启动、配置里带了 personaSeed、又一个人设包都没有 → 直接建第一个包。
  try {
    const seed = String(config.personaSeed ?? '').trim()
    if (!activeEngine() && seed) {
      const created = store.create({ name: '默认人设', personaText: seed, activate: true, config })
      if (!created.ok) ctx.logger?.warn?.('fish-memory 用 personaSeed 建包失败：%s', created.reason)
    }
  } catch (error) {
    ctx.logger?.warn?.('fish-memory 建初始人设包异常：%s', String(error?.message ?? error))
  }

  function packNameOf(packId) {
    return store.readPack(packId)?.name ?? null
  }

  function statusPayload() {
    const overview = store.overview()
    const engine = activeEngine()
    if (!engine) return emptyStatus(overview, config, stateDir)
    const base = engine.status()
    const packId = overview.activeId
    return {
      ...base,
      canSeed: overview.total === 0,
      pack: packId ? { id: packId, name: packNameOf(packId) } : null,
      packs: overview,
    }
  }

  const disposers = []
  let timer = null

  // ---- 提示词注入（只读 active 包）--------------------------------------
  disposers.push(
    ctx.systemPrompt.section({
      name: 'fish-memory-core',
      order: SECTION_ORDER,
      text: () => {
        try {
          const engine = activeEngine()
          if (!engine) return ''
          const packId = store.activeId()
          const name = packNameOf(packId)
          const core = engine.promptText()
          if (!core) return ''
          return name ? `${core}\n（当前人设包：${name}）` : core
        } catch {
          return ''
        }
      },
    }),
  )

  // ---- 工具（全部作用在 active 包上）------------------------------------
  const noPack = () => {
    const overview = store.overview()
    return {
      ok: false,
      reason: 'no-pack',
      message: overview.total === 0 ? '还没有人设包：打开设置 → 鱼的记忆，载入一份人设。' : '当前没有激活的人设包。',
      packs: overview,
    }
  }

  disposers.push(
    ctx.tools.register({
      name: 'fish_status',
      description:
        'Read the sealed fish-memory state of the ACTIVE persona pack: card versions and sha256 seals, integrity verdict, cycle status, policy version, ticket stats, plus the list of all packs. Read-only.',
      parameters: params({}),
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (_args, value) => textBlocks(JSON.stringify(value, null, 2)),
      },
      execute: () => ({ ...statusPayload(), extractorVersion: EXTRACTOR_VERSION }),
    }),
  )

  disposers.push(
    ctx.tools.register({
      name: 'fish_verify',
      description:
        'Recompute every card hash chain of the ACTIVE pack and report the first broken link. Read-only: never rewrites a card.',
      parameters: params({}),
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (_args, value) => textBlocks(JSON.stringify(value, null, 2)),
      },
      execute: () => {
        const engine = activeEngine()
        if (!engine) return noPack()
        return engine.verify()
      },
    }),
  )

  disposers.push(
    ctx.tools.register({
      name: 'fish_recall',
      description:
        'Search the sealed long-term memory of the ACTIVE pack by literal keywords (Chinese bigrams and ASCII words). Read-only, never crosses packs.',
      parameters: params(
        {
          query: { type: 'string', description: 'What to look for.' },
          limit: { type: 'integer', description: 'How many memories to return, 1-20. Defaults to 5.' },
        },
        ['query'],
      ),
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (_args, value) =>
          textBlocks(
            value.hits?.length
              ? value.hits.map((hit) => `- [${hit.clarity}] ${hit.text}`).join('\n')
              : value.message ?? '没有匹配的记忆。',
          ),
      },
      execute: (args) => {
        const engine = activeEngine()
        if (!engine) return noPack()
        const limit = Number.isFinite(Number(args?.limit)) ? Math.min(20, Math.max(1, Number(args.limit))) : 5
        return engine.recall(String(args?.query ?? ''), limit)
      },
    }),
  )

  disposers.push(
    ctx.tools.register({
      name: 'fish_brief',
      description:
        'Read the pending cycle brief of the ACTIVE pack: recent events, the first N memories, the current persona card and character card. Read-only; returns null when no cycle is pending.',
      parameters: params({}),
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (_args, value) =>
          textBlocks(value ? JSON.stringify(value, null, 2) : '当前没有待写的循环，先调用 fish_cycle。'),
      },
      execute: () => {
        const engine = activeEngine()
        if (!engine) return noPack()
        return engine.pendingBrief()
      },
    }),
  )

  disposers.push(
    ctx.tools.register({
      name: 'fish_cycle',
      description:
        'Run one Source→Eval step for the ACTIVE pack: if the policy gate accepts, a Ticket is opened and a brief is prepared for you to write back with fish_revise.',
      parameters: params({
        force: { type: 'boolean', description: 'Ignore the 12-hour interval and evaluate now. Defaults to false.' },
      }),
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (_args, value) => textBlocks(JSON.stringify(value, null, 2)),
      },
      execute: (args) => {
        const engine = activeEngine()
        if (!engine) return noPack()
        return engine.tick({ force: args?.force === true })
      },
    }),
  )

  disposers.push(
    ctx.tools.register({
      name: 'fish_revise',
      description:
        'The only write path: append one first-person observation (≤100 chars) to the sealed memory card of the ACTIVE pack, then grow a new persona card and character card version. Requires evidence ids that exist.',
      parameters: params(
        {
          text: { type: 'string', description: 'One first-person observation, starting with 我, at most 100 characters.' },
          evidence: {
            type: 'array',
            items: { type: 'string' },
            description: 'Event ids or memory ids this observation rests on.',
          },
          ticketId: { type: 'string', description: 'Optional ticket id; defaults to the pending one.' },
        },
        ['text', 'evidence'],
      ),
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (_args, value) =>
          textBlocks(
            value?.ok
              ? `已封存第 ${value.versions.memory} 版记忆卡：${value.observation.text}`
              : `没写成：${value?.message ?? value?.reason ?? 'unknown'}`,
          ),
      },
      execute: (args, exec) => {
        // 记忆角色独占写入：只接受模型步里的调用，页面没有这条路径。
        if (!exec || !exec.agent) {
          return { ok: false, reason: 'role-required', message: '写入只对记忆角色开放。' }
        }
        const engine = activeEngine()
        if (!engine) return noPack()
        return engine.revise({
          text: args?.text,
          evidence: args?.evidence,
          ticketId: args?.ticketId,
        })
      },
    }),
  )

  disposers.push(
    ctx.tools.register({
      name: 'fish_verbatim',
      description:
        'Memory recall from historical sessions: search the L3-ARCHIVE verbatim transcripts (raw user and assistant text, not summaries). Use it when a detail was pushed out of context by compaction, a new session, or a cross-session boundary, and you need the exact words back.',
      parameters: params(
        {
          query: { type: 'string', description: 'What to look for; Chinese bigrams and ASCII words are matched.' },
          limit: { type: 'integer', description: 'How many verbatim hits to return, 1-50. Defaults to 8.' },
        },
        ['query'],
      ),
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (_args, value) =>
          textBlocks(
            value?.hits?.length
              ? value.hits
                  .map((hit) => `- [${String(hit.at).slice(0, 16)} · ${hit.role}] ${hit.text}`)
                  .join('\n\n')
              : '归档里没有命中（L3 只存逐字，摘要不进这里）。',
          ),
      },
      execute: (args) => {
        const engine = activeEngine()
        if (!engine) return noPack()
        const limit = Number.isFinite(Number(args?.limit)) ? Math.min(50, Math.max(1, Number(args.limit))) : 8
        return engine.recallVerbatim(String(args?.query ?? ''), limit)
      },
    }),
  )

  disposers.push(
    ctx.tools.register({
      name: 'fish_hot',
      description:
        'Read the hot-topic ZSET of the ACTIVE pack: topics ranked by score, each with its own remaining TTL and the event ids it points to. Transactional chatter is filtered out.',
      parameters: params({
        limit: { type: 'integer', description: 'How many topics, 1-50. Defaults to 8.' },
      }),
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (_args, value) =>
          textBlocks(
            value?.top?.length
              ? value.top
                  .map((row) => `- ${row.topic}(${Math.round(row.score)}) · ${row.eventIds.length} 条关联 · 还有 ${Math.round((row.ttlMs ?? 0) / 3600000)} 小时`)
                  .join('\n')
              : '还没有热起来的话题。',
          ),
      },
      execute: (args) => {
        const engine = activeEngine()
        if (!engine) return noPack()
        const limit = Number.isFinite(Number(args?.limit)) ? Math.min(50, Math.max(1, Number(args.limit))) : 8
        return engine.hotTopics(limit)
      },
    }),
  )

  disposers.push(
    ctx.tools.register({
      name: 'fish_audit',
      description:
        'Read the AUDIT.log stream of the ACTIVE pack: what this agent (and the other session) did recently, each entry with how long ago it happened.',
      parameters: params({
        limit: { type: 'integer', description: 'How many records, 1-200. Defaults to 20.' },
      }),
      output: {
        schema: {
          type: 'object',
          additionalProperties: true,
          properties: { actions: { type: 'array', items: { type: 'object', additionalProperties: true } } },
        },
        render: (_args, value) => {
          const rows = Array.isArray(value?.actions) ? value.actions : []
          return textBlocks(
            rows.length > 0
              ? rows.map((row) => `- ${row.agoText} ${row.action}${row.tool ? ` ${row.tool}` : ''} ${row.digest ?? ''}`.trim()).join('\n')
              : '审计流还是空的。',
          )
        },
      },
      execute: (args) => {
        const engine = activeEngine()
        if (!engine) return noPack()
        const limit = Number.isFinite(Number(args?.limit)) ? Math.min(200, Math.max(1, Number(args.limit))) : 20
        return { actions: engine.auditTail(limit) }
      },
    }),
  )

  // 读取大肥鱼：把 dsh-fish 的 events.jsonl 新行读进本包（只读源文件）
  disposers.push(
    ctx.tools.register({
      name: 'fish_read_fish',
      description:
        'Read new lines from the dsh-fish events file (configured as fishSourceFile) into the ACTIVE pack: byte-cursor incremental, deduped by id, append-only. The source file is never modified. Returns read/imported/skipped counts.',
      parameters: params({
        limit: { type: 'integer', description: 'Max new lines this run, 1-5000. Defaults to fishReadLimit.' },
      }),
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (_args, value) =>
          textBlocks(
            value?.ok
              ? `读了 ${value.read ?? 0} 条，入库 ${value.imported ?? 0} 条，跳过 ${value.skipped ?? 0} 条（累计 ${value.total ?? 0}）`
              : `没读成：${value?.reason ?? 'unknown'}${value?.file ? `（${value.file}）` : ''}`,
          ),
      },
      execute: (args) => {
        const engine = activeEngine()
        if (!engine) return noPack()
        return engine.readFishEvents({ limit: args?.limit })
      },
    }),
  )

  // 兼容层契约：文档 1 §7 的六个接口，一个工具入口（方法名 + 参数）
  disposers.push(
    ctx.tools.register({
      name: 'fish_contract',
      description:
        'Memory contract for the ACTIVE pack (additive, does not change existing tools). Methods: append_event (content/source), recall (query/limit, returns evidence + quota + dedupe stats), trace (id, walks source_event_ids back to origin), submit_cognition (kind judgment|reflection|verification + content + sourceEventIds + confidence), request_persona_change (registers a pending request; never auto-applies), list_persona_changes (state filter), decide_persona_change (approve/deny; status only), apply_persona_change (land an approved change as a NEW sealed card version; history untouched), cross_persona_request / cross_persona_confirm / cross_persona_read / cross_persona_list (TTL one-shot token for reading another persona; default deny), seal / restore (id + reason; seal hides from recall but stays traceable), rollback (cardKind + toVersion; appends a new head copying an old version). Every write appends a hash-chained audit record.',
      parameters: params(
        {
          method: {
            type: 'string',
            enum: [
              'append_event',
              'recall',
              'trace',
              'submit_cognition',
              'request_persona_change',
              'list_persona_changes',
              'decide_persona_change',
              'apply_persona_change',
              'cross_persona_request',
              'cross_persona_confirm',
              'cross_persona_read',
              'cross_persona_list',
              'seal',
              'restore',
              'rollback',
            ],
            description: 'Which contract method to call.',
          },
          content: { type: 'string', description: 'append_event / submit_cognition: the text.' },
          source: { type: 'string', description: 'append_event: who produced it (agent / dsh-fish / user / system).' },
          sessionId: { type: 'string', description: 'append_event: which session it came from.' },
          personaId: { type: 'string', description: 'Optional persona id; must match the active pack or the call is denied.' },
          query: { type: 'string', description: 'recall: what to look for.' },
          limit: { type: 'integer', description: 'recall: how many results at most.' },
          id: { type: 'string', description: 'trace / seal / restore: record id.' },
          kind: { type: 'string', enum: ['judgment', 'reflection', 'verification'], description: 'submit_cognition: cognition kind.' },
          sourceEventIds: { type: 'array', items: { type: 'string' }, description: 'submit_cognition: event ids this came from.' },
          confidence: { type: 'number', description: 'submit_cognition: 0-1.' },
          reason: { type: 'string', description: 'request_persona_change / seal / restore: why.' },
          target: { type: 'string', description: 'request_persona_change: which card (persona / character).' },
          change: { type: 'object', additionalProperties: true, description: 'request_persona_change: what to change.' },
          evidence: { type: 'array', items: { type: 'string' }, description: 'request_persona_change: supporting ids.' },
          cardKind: { type: 'string', enum: ['memory', 'persona', 'character'], description: 'rollback: which card chain.' },
          targetPersonaId: { type: 'string', description: 'cross_persona_request / cross_persona_read: the other persona pack id.' },
          requestId: { type: 'string', description: 'cross_persona_confirm: the pending request id.' },
          token: { type: 'string', description: 'cross_persona_read: the one-shot grant token.' },
          toVersion: { type: 'integer', description: 'rollback: restore content from this historical version (a new head version is appended).' },
          approve: { type: 'boolean', description: 'decide_persona_change: true = approve, false = deny. Defaults to true.' },
          note: { type: 'string', description: 'decide_persona_change: optional one-line note.' },
          state: { type: 'string', description: 'list_persona_changes: filter by state (pending / approved / denied).' },
        },
        ['method'],
      ),
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (_args, value) => textBlocks(JSON.stringify(value, null, 2)),
      },
      execute: (args) => {
        const engine = activeEngine()
        if (!engine) return noPack()
        const method = String(args?.method ?? '')
        const contract = engine.contract
        if (!contract) return { ok: false, reason: 'contract-unavailable' }
        if (method === 'append_event') {
          return contract.appendEvent({ content: args.content, source: args.source, sessionId: args.sessionId, personaId: args.personaId })
        }
        if (method === 'recall') return contract.recall({ query: args.query, limit: args.limit, personaId: args.personaId })
        if (method === 'trace') return contract.trace({ id: args.id })
        if (method === 'submit_cognition') {
          return contract.submitCognition({
            kind: args.kind,
            content: args.content,
            sourceEventIds: args.sourceEventIds,
            confidence: args.confidence,
            personaId: args.personaId,
          })
        }
        if (method === 'request_persona_change') {
          return contract.requestPersonaChange({
            target: args.target,
            change: args.change,
            reason: args.reason,
            evidence: args.evidence,
            personaId: args.personaId,
          })
        }
        if (method === 'seal') return contract.seal({ id: args.id, reason: args.reason })
        if (method === 'restore') return contract.restore({ id: args.id, reason: args.reason })
        if (method === 'list_persona_changes') return contract.listPersonaChanges({ state: args.state })
        if (method === 'decide_persona_change') {
          return contract.decidePersonaChange({
            id: args.id,
            approve: args.approve !== false,
            note: args.note,
            by: args.by,
            personaId: args.personaId,
          })
        }
        if (method === 'apply_persona_change') return contract.applyPersonaChange({ id: args.id, by: args.by, personaId: args.personaId })
        if (method === 'cross_persona_request') return contract.crossPersonaRequest({ targetPersonaId: args.targetPersonaId, reason: args.reason, memoryIds: args.sourceEventIds })
        if (method === 'cross_persona_confirm') {
          return contract.crossPersonaConfirm({ requestId: args.requestId ?? args.id, approve: args.approve !== false, by: args.by })
        }
        if (method === 'cross_persona_read') return contract.crossPersonaRead({ token: args.token, targetPersonaId: args.targetPersonaId })
        if (method === 'cross_persona_list') return contract.crossPersonaList()
        if (method === 'rollback') {
          return contract.rollback({ kind: args.cardKind, toVersion: args.toVersion, reason: args.reason, personaId: args.personaId })
        }
        return { ok: false, reason: 'unknown-method', method }
      },
    }),
  )

  // 契约分发：工具和 HTTP 共用同一份
  const contractCall = (args = {}) => {
    const engine = activeEngine()
    if (!engine) return noPack()
    const contract = engine.contract
    const method = String(args?.method ?? '')
    if (!contract) return { ok: false, reason: 'contract-unavailable' }
    if (method === 'append_event') {
      return contract.appendEvent({ content: args.content, source: args.source, sessionId: args.sessionId, personaId: args.personaId })
    }
    if (method === 'recall') return contract.recall({ query: args.query, limit: args.limit, personaId: args.personaId })
    if (method === 'trace') return contract.trace({ id: args.id })
    if (method === 'submit_cognition') {
      return contract.submitCognition({ kind: args.kind, content: args.content, sourceEventIds: args.sourceEventIds, confidence: args.confidence, personaId: args.personaId })
    }
    if (method === 'request_persona_change') {
      return contract.requestPersonaChange({ target: args.target, change: args.change, reason: args.reason, evidence: args.evidence, personaId: args.personaId })
    }
    if (method === 'seal') return contract.seal({ id: args.id, reason: args.reason })
    if (method === 'restore') return contract.restore({ id: args.id, reason: args.reason })
    if (method === 'list_persona_changes') return contract.listPersonaChanges({ state: args.state })
    if (method === 'decide_persona_change') {
      return contract.decidePersonaChange({ id: args.id, approve: args.approve !== false, note: args.note, by: args.by, personaId: args.personaId })
    }
    if (method === 'apply_persona_change') return contract.applyPersonaChange({ id: args.id, by: args.by, personaId: args.personaId })
    if (method === 'cross_persona_request') return contract.crossPersonaRequest({ targetPersonaId: args.targetPersonaId, reason: args.reason, memoryIds: args.sourceEventIds })
    if (method === 'cross_persona_confirm') {
      return contract.crossPersonaConfirm({ requestId: args.requestId ?? args.id, approve: args.approve !== false, by: args.by })
    }
    if (method === 'cross_persona_read') return contract.crossPersonaRead({ token: args.token, targetPersonaId: args.targetPersonaId })
    if (method === 'cross_persona_list') return contract.crossPersonaList()
    if (method === 'rollback') {
      return contract.rollback({ kind: args.cardKind, toVersion: args.toVersion, reason: args.reason, personaId: args.personaId })
    }
    return { ok: false, reason: 'unknown-method', method }
  }

  // ---- HTTP：只读接口 + 人设包管理 ---------------------------------------
  //
  // 注意：必须用 handler 路由，不能用 resource —— resource 在 HTTP 层只接
  // GET/HEAD，POST 会先被 webserver 挡成 405，根本到不了插件代码（实测踩过）。
  if (typeof ctx.inject === 'function') {
    ctx.inject(['webServer'], (webCtx) => {
      const send = (res, status, payload, extraHeaders = {}) => {
        const body = `${JSON.stringify(payload)}\n`
        res.writeHead(status, {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
          'content-length': Buffer.byteLength(body),
          ...extraHeaders,
        })
        res.end(body)
      }

      const readBody = (req, limit) =>
        new Promise((resolve, reject) => {
          let size = 0
          const chunks = []
          req.on('data', (chunk) => {
            size += chunk.length
            if (size > limit) {
              const error = new Error('too-large')
              error.code = 'too-large'
              reject(error)
              req.destroy()
              return
            }
            chunks.push(chunk)
          })
          req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
          req.on('error', reject)
        })

      /** 浏览器发 POST 会带 Origin；同源才放行（跨站表单/fetch 进不来）。 */
      const sameOrigin = (req) => {
        const origin = req.headers?.origin
        if (!origin) return true
        try {
          return new URL(origin).host === String(req.headers?.host ?? '')
        } catch {
          return false
        }
      }

      /** 统一处理写请求：方法、同源、JSON、体积。返回 {ok, body} 或已经回包。 */
      const readJsonBody = async (req, res) => {
        if (!sameOrigin(req)) {
          send(res, 403, { ok: false, error: 'cross-origin' })
          return { ok: false }
        }
        try {
          const raw = await readBody(req, MAX_BODY_BYTES)
          let body = null
          try {
            body = JSON.parse(raw)
          } catch {
            send(res, 400, { ok: false, error: 'bad-json' })
            return { ok: false }
          }
          return { ok: true, body: body ?? {} }
        } catch (error) {
          if (error?.code === 'too-large') {
            send(res, 413, { ok: false, error: 'too-large' })
            return { ok: false }
          }
          send(res, 500, { ok: false, error: String(error?.message ?? error) })
          return { ok: false }
        }
      }

      const handleWrite = async (pathname, req, res) => {
        const method = String(req.method ?? 'GET').toUpperCase()
        if (method !== 'POST') {
          return send(res, 405, { ok: false, error: 'method-not-allowed' }, { allow: 'POST' })
        }

        // 第一次建卡：一个人设包都没有时才收
        if (pathname === '/fish/api/seed') {
          const overview = store.overview()
          if (overview.total > 0) {
            return send(res, 409, { ok: false, error: 'already-seeded', message: '已经有人设包了，去「人设包」里新建或切换。' })
          }
          const parsed = await readJsonBody(req, res)
          if (!parsed.ok) return undefined
          const personaText = String(parsed.body.personaText ?? '')
          if (!personaText.trim()) return send(res, 400, { ok: false, error: 'empty-persona' })
          if (personaText.length > MAX_PERSONA_CHARS) return send(res, 413, { ok: false, error: 'too-large' })
          const created = store.create({
            name: parsed.body.name ?? '默认人设',
            personaText,
            activate: true,
            config,
          })
          if (!created.ok) {
            const status = created.reason === 'already-sealed' ? 409 : 400
            return send(res, status, { ok: false, error: created.reason, message: created.message })
          }
          return send(res, 200, { ...created, packs: store.overview() })
        }

        // 新建一个人设包（人设 → 三张卡 → 封存）
        if (pathname === '/fish/api/packs') {
          const parsed = await readJsonBody(req, res)
          if (!parsed.ok) return undefined
          const personaText = String(parsed.body.personaText ?? '')
          if (!personaText.trim()) return send(res, 400, { ok: false, error: 'empty-persona' })
          if (personaText.length > MAX_PERSONA_CHARS) return send(res, 413, { ok: false, error: 'too-large' })
          const created = store.create({
            name: parsed.body.name,
            personaText,
            activate: parsed.body.activate !== false,
            config,
          })
          if (!created.ok) return send(res, 400, { ok: false, error: created.reason, message: created.message })
          return send(res, 200, { ...created, packs: store.overview() })
        }

        if (pathname === '/fish/api/packs/switch') {
          const parsed = await readJsonBody(req, res)
          if (!parsed.ok) return undefined
          const result = store.switchTo(String(parsed.body.id ?? ''))
          if (!result.ok) {
            const status = result.reason === 'not-found' ? 404 : 409
            return send(res, status, { ...result, packs: store.overview() })
          }
          return send(res, 200, { ...result, packs: store.overview() })
        }

        if (pathname === '/fish/api/packs/archive') {
          const parsed = await readJsonBody(req, res)
          if (!parsed.ok) return undefined
          const result = store.archive(String(parsed.body.id ?? ''))
          if (!result.ok) {
            const status = result.reason === 'not-found' ? 404 : 409
            return send(res, status, { ...result, packs: store.overview() })
          }
          return send(res, 200, { ...result, packs: store.overview() })
        }

        if (pathname === '/fish/api/packs/restore') {
          const parsed = await readJsonBody(req, res)
          if (!parsed.ok) return undefined
          const result = store.restore(String(parsed.body.id ?? ''))
          if (!result.ok) return send(res, 404, { ...result, packs: store.overview() })
          return send(res, 200, { ...result, packs: store.overview() })
        }

        if (pathname === '/fish/api/packs/rename') {
          const parsed = await readJsonBody(req, res)
          if (!parsed.ok) return undefined
          const result = store.rename(String(parsed.body.id ?? ''), parsed.body.name)
          if (!result.ok) return send(res, 404, { ...result, packs: store.overview() })
          return send(res, 200, { ...result, packs: store.overview() })
        }

        if (pathname === '/fish/api/packs/delete') {
          const parsed = await readJsonBody(req, res)
          if (!parsed.ok) return undefined
          const result = store.remove(String(parsed.body.id ?? ''))
          if (!result.ok) {
            const status = result.reason === 'not-found' ? 404 : 409
            return send(res, status, { ...result, packs: store.overview() })
          }
          return send(res, 200, { ...result, packs: store.overview() })
        }

        // 清空回收站：entry 指定一条，否则清全部；olderThanDays 只清老的
        if (pathname === '/fish/api/trash/purge') {
          const parsed = await readJsonBody(req, res)
          if (!parsed.ok) return undefined
          const days = Number(parsed.body.olderThanDays ?? 0)
          const result = store.purgeTrash({
            entry: parsed.body.entry === undefined || parsed.body.entry === null ? undefined : String(parsed.body.entry),
            olderThanMs: Number.isFinite(days) && days > 0 ? days * 24 * 60 * 60 * 1000 : 0,
          })
          if (!result.ok) return send(res, 400, { ok: false, ...result, trash: store.trashOverview() })
          return send(res, 200, { ...result, trash: store.trashOverview() })
        }

        // 导入一套旧数据：只收 id，路径由服务端自己重新扫出来
        if (pathname === '/fish/api/migrate') {
          const parsed = await readJsonBody(req, res)
          if (!parsed.ok) return undefined
          const id = String(parsed.body.id ?? '')
          const scan = scanLegacy({ dshHome: dshHome() })
          const candidate = scan.candidates.find((item) => item.id === id)
          if (!candidate) {
            return send(res, 404, { ok: false, error: 'candidate-not-found', candidates: scan.candidates })
          }
          if (!candidate.importable) {
            return send(res, 400, { ok: false, error: 'not-importable', note: candidate.note })
          }
          const result = importLegacy({
            store,
            candidate,
            config,
            now: Date.now(),
            activate: parsed.body.activate !== false,
          })
          if (!result.ok) return send(res, 400, { ok: false, ...result })
          return send(res, 200, { ...result, packs: store.overview() })
        }

        // 重写 AGENTS.md 里的最高指令块
        if (pathname === '/fish/api/agents/rebuild') {
          const parsed = await readJsonBody(req, res)
          if (!parsed.ok) return undefined
          const engine = activeEngine()
          if (!engine) return send(res, 409, { ok: false, error: 'no-pack' })
          const maxChars = Number(parsed.body.maxChars ?? config.agentsMaxChars ?? 1200)
          const result = engine.writeAgents({ maxChars })
          const status = result.ok ? 200 : result.reason === 'no-file' ? 409 : 400
          return send(res, status, { ...result, agents: engine.agentsInfo() })
        }

        // 兼容层契约：{method, ...params}
        if (pathname === '/fish/api/contract') {
          const parsed = await readJsonBody(req, res)
          if (!parsed.ok) return undefined
          return send(res, 200, contractCall(parsed.body))
        }

        // 人格变更申请：批准 / 拒绝（只改状态，不自动改卡）
        if (pathname === '/fish/api/contract/changes/decide') {
          const parsed = await readJsonBody(req, res)
          if (!parsed.ok) return undefined
          return send(
            res,
            200,
            contractCall({
              method: 'decide_persona_change',
              id: parsed.body.id,
              approve: parsed.body.approve !== false,
              note: parsed.body.note,
            }),
          )
        }

        // 把已批准的变更真正落到卡片
        if (pathname === '/fish/api/contract/apply') {
          const parsed = await readJsonBody(req, res)
          if (!parsed.ok) return undefined
          return send(res, 200, contractCall({ method: 'apply_persona_change', id: parsed.body.id, by: parsed.body.by }))
        }

        // 跨人格令牌：确认或拒绝
        if (pathname === '/fish/api/contract/cross-persona/confirm') {
          const parsed = await readJsonBody(req, res)
          if (!parsed.ok) return undefined
          return send(
            res,
            200,
            contractCall({
              method: 'cross_persona_confirm',
              requestId: parsed.body.requestId,
              approve: parsed.body.approve !== false,
              by: parsed.body.by,
            }),
          )
        }

        // 读取大肥鱼：立刻读一次
        if (pathname === '/fish/api/read-fish') {
          const parsed = await readJsonBody(req, res)
          if (!parsed.ok) return undefined
          const engine = activeEngine()
          if (!engine) return send(res, 409, { ok: false, error: 'no-pack' })
          return send(res, 200, engine.readFishEvents({ limit: parsed.body.limit }))
        }

        return send(res, 404, { ok: false, error: 'not-found' })
      }

      const handleRead = (pathname, url, res) => {
        try {
          // 这两条不需要 active 包
          if (pathname === '/fish/api/trash') return send(res, 200, store.trashOverview())
          if (pathname === '/fish/api/migrate/scan') return send(res, 200, scanLegacy({ dshHome: dshHome() }))

          const engine = activeEngine()
          if (pathname === '/fish/api/status') return send(res, 200, statusPayload())
          if (pathname === '/fish/api/read-fish') {
            if (!engine) return send(res, 200, { enabled: false, file: null, source: { exists: false }, cursor: null })
            return send(res, 200, engine.readFishStatus())
          }
          if (pathname === '/fish/api/contract/cross-persona') {
            if (!engine) return send(res, 200, { ok: true, pending: [], tokens: [] })
            return send(res, 200, engine.contract.crossPersonaList())
          }
          if (pathname === '/fish/api/contract/changes') {
            if (!engine) return send(res, 200, { ok: true, total: 0, pending: 0, items: [] })
            return send(res, 200, engine.contract.listPersonaChanges({ state: url.searchParams.get('state') ?? '' }))
          }
          if (pathname === '/fish/api/contract/status') {
            if (!engine) return send(res, 200, noPack())
            const contract = engine.contract
            return send(res, 200, {
              ok: true,
              version: contract.version,
              packId: contract.packId,
              methods: ['append_event', 'recall', 'trace', 'submit_cognition', 'request_persona_change', 'seal', 'restore', 'rollback'],
              files: contract.files,
            })
          }
          if (pathname === '/fish/api/packs') return send(res, 200, store.overview())
          if (!engine) {
            if (pathname === '/fish/api/cards') {
              return send(res, 200, { kinds: KINDS.map((kind) => ({ kind, label: KIND_LABEL[kind], versions: [] })) })
            }
            if (pathname === '/fish/api/verify') return send(res, 200, { ok: true, empty: true, chains: {}, dead: null })
            if (pathname === '/fish/api/recall') return send(res, 200, { total: 0, hits: [] })
            if (pathname === '/fish/api/verbatim') return send(res, 200, { total: 0, hits: [] })
            if (pathname === '/fish/api/topics') return send(res, 200, { key: 'hot', size: 0, top: [] })
            if (pathname === '/fish/api/audit') return send(res, 200, [])
            if (pathname === '/fish/api/layers') {
              return send(res, 200, { L0: [], L1: [], L2: [], L3: {}, stats: { L0: { count: 0 }, L1: { count: 0 }, L2: { count: 0 }, L3: {}, totalChars: 0 } })
            }
            if (pathname === '/fish/api/agents') {
              return send(res, 200, { configured: false, file: null, block: null, chars: 0 })
            }
            if (pathname === '/fish/api/card') return send(res, 404, { ok: false, error: 'not-found' })
            return send(res, 200, noPack())
          }
          if (pathname === '/fish/api/layers') return send(res, 200, engine.layers())
          if (pathname === '/fish/api/verbatim') {
            return send(res, 200, engine.recallVerbatim(url.searchParams.get('q') ?? '', Number(url.searchParams.get('limit') ?? 8)))
          }
          if (pathname === '/fish/api/topics') {
            return send(res, 200, engine.hotTopics(Number(url.searchParams.get('limit') ?? 8)))
          }
          if (pathname === '/fish/api/audit') {
            return send(res, 200, engine.auditTail(Number(url.searchParams.get('limit') ?? 20)))
          }
          if (pathname === '/fish/api/agents') return send(res, 200, engine.agentsInfo())
          if (pathname === '/fish/api/recall') return send(res, 200, engine.recallLayers(url.searchParams.get('q') ?? '', Number(url.searchParams.get('limit') ?? 8)))
          if (pathname === '/fish/api/cards') {
            const kind = url.searchParams.get('kind')
            const payload = kind
              ? { kind, label: KIND_LABEL[kind] ?? kind, versions: engine.cardVersions(kind) ?? [] }
              : { kinds: KINDS.map((item) => ({ kind: item, label: KIND_LABEL[item], versions: engine.cardVersions(item) ?? [] })) }
            return send(res, 200, payload)
          }
          if (pathname === '/fish/api/card') {
            const card = engine.cardAt(url.searchParams.get('kind') ?? 'memory', url.searchParams.get('version'))
            if (!card) return send(res, 404, { ok: false, error: 'not-found' })
            return send(res, 200, card)
          }
          if (pathname === '/fish/api/recall') {
            return send(res, 200, engine.recall(url.searchParams.get('q') ?? '', Number(url.searchParams.get('limit') ?? 5)))
          }
          if (pathname === '/fish/api/verify') return send(res, 200, engine.verify())
          return send(res, 404, { ok: false, error: 'not-found' })
        } catch (error) {
          return send(res, 500, { ok: false, error: String(error?.message ?? error) })
        }
      }

      const handle = async (req, res) => {
        const url = new URL(req.url ?? '/', 'http://127.0.0.1')
        const method = String(req.method ?? 'GET').toUpperCase()
        const isWritePath =
          url.pathname === '/fish/api/seed' ||
          url.pathname === '/fish/api/packs' ||
          url.pathname.startsWith('/fish/api/packs/') ||
          url.pathname === '/fish/api/trash/purge' ||
          url.pathname === '/fish/api/migrate' ||
          url.pathname === '/fish/api/agents/rebuild' ||
          url.pathname === '/fish/api/contract' ||
          url.pathname === '/fish/api/contract/changes/decide' ||
          url.pathname === '/fish/api/contract/apply' ||
          url.pathname === '/fish/api/read-fish' ||
          url.pathname === '/fish/api/contract/cross-persona/confirm'

        if (isWritePath) {
          if (method === 'GET' || method === 'HEAD') {
            // GET /packs 是只读清单；其余写路径的 GET 一律 405
            if (url.pathname === '/fish/api/packs') return handleRead(url.pathname, url, res)
            return send(res, 405, { ok: false, error: 'method-not-allowed' }, { allow: 'POST' })
          }
          try {
            return await handleWrite(url.pathname, req, res)
          } catch (error) {
            return send(res, 500, { ok: false, error: String(error?.message ?? error) })
          }
        }

        if (method !== 'GET' && method !== 'HEAD') {
          return send(res, 405, { ok: false, error: 'read-only', message: '这个页面只读，不提供写入接口。' }, { allow: 'GET, HEAD' })
        }
        return handleRead(url.pathname, url, res)
      }

      webCtx.effect(
        () => webCtx.webServer.register({ kind: 'prefix', path: '/fish/api', handler: handle }),
        'fish-memory: settings api',
      )
    })
  }

  // ---- Source：会话输入（审计流 / 逐字归档 / 记忆事件，只进 active 包）----
  if (typeof ctx.on === 'function') {
    try {
      const off = ctx.on('session/event', (session, event) => {
        try {
          const engine = activeEngine()
          if (!engine) return
          const sessionId = String(session?.id ?? 'unknown')
          const type = String(event?.type ?? '')
          let userText = null
          let rawText = null
          // ignorable 的事件（宿主自己标了「可忽略」）连审计都不进
          if (event?.ignorable) return
          if (type === 'user/message') {
            const text = eventText(event, 8000)
            if (text.trim() && !looksLikeHarnessText(text)) {
              rawText = sanitizeUserText(text).slice(0, 8000)
              userText = rawText.slice(0, 500)
            }
          } else if (type === 'assistant/message') {
            const text = eventText(event, 8000)
            if (text.trim()) rawText = text.slice(0, 8000)
          }
          engine.observeSessionEvent({ event, sessionId, userText, rawText })
        } catch {
          /* 收事件失败不影响对话 */
        }
      })
      if (typeof off === 'function') disposers.push(off)
    } catch {
      /* 老版本没有 session/event */
    }
  }

  // ---- 定时：每 cycleMs 跳 active 包 -----------------------------------
  const interval = Number(config.cycleMs ?? 12 * 60 * 60 * 1000)
  if (interval > 0) {
    timer = setInterval(() => {
      try {
        activeEngine()?.tick({})
      } catch {
        /* 定时失败下一跳再试 */
      }
    }, Math.max(60_000, interval))
    timer.unref?.()
  }

  // ---- 定时：每 fishReadIntervalMs 读一次大肥鱼 -------------------------
  const fishInterval = Number(config.fishReadIntervalMs ?? 15 * 60 * 1000)
  if (fishInterval > 0 && String(config.fishSourceFile ?? '').trim()) {
    const fishTimer = setInterval(() => {
      try {
        activeEngine()?.readFishEvents({})
      } catch {
        /* 读失败下一跳再试 */
      }
    }, Math.max(60_000, fishInterval))
    fishTimer.unref?.()
    disposers.push(() => clearInterval(fishTimer))
  }

  if (migration) ctx.logger?.info?.('fish-memory 老数据已迁移到人设包 %s', migration.id)

  return () => {
    if (timer) clearInterval(timer)
    timer = null
    engines.clear()
    for (const dispose of disposers) {
      try {
        dispose?.()
      } catch {
        /* 卸载失败不阻塞其它清理 */
      }
    }
  }
}
