/**
 * 鱼的记忆 · 引擎
 *
 * 把五块拼起来：
 *   Source（事件） → Eval（gate + 接单） → Policy（版本化规则）
 *   → Ticket（授权凭证） → Executor（出观察、长卡片） → Report（审计）
 *
 * 数据只落 $DSH_HOME/fish-memory，卡片每版都封存；链一断就判死档，不再注入。
 */
import fs from 'node:fs'
import path from 'node:path'
import {
  appendJsonl,
  ensureDirs,
  nowIso,
  readJson,
  readJsonl,
  readText,
  sizeOf,
  writeJson,
  writeText,
  sha256Hex,
} from './store.js'
import { KIND_LABEL, KINDS, appendVersion, cardHash, deadRecord, sealCard, verifyChain } from './seal.js'
import { chainAudit, tailHash, verifyAuditChain } from './auditchain.js'
import { createTokenStore } from './token.js'
import { readCursor, readFishOnce, sourceInfo } from './readfish.js'
import { createContract } from './contract.js'
import { parsePersona, personaSummary, personaUsable } from './persona.js'
import {
  SUBSTRATE_DIMS,
  SUBSTRATE_LABEL,
  appendMemory,
  clarityOf,
  createMemoryCard,
  memoryStats,
  searchMemories,
  stageOf,
  topMemories,
} from './memory-card.js'
import { personaCardSummary, buildPersonaCard } from './persona-card.js'
import { characterCardSummary, buildCharacterCard } from './character-card.js'
import { createPolicy, gate, policyHash, bumpPolicy, diffPolicy } from './policy.js'
import {
  createTicket,
  endAssignment,
  endTicket,
  findTicketByEvents,
  lastAcceptedAt,
  observationsOnDay,
  reportAssignment,
  startAssignment,
  ticketStats,
} from './ticket.js'
import {
  buildBrief,
  checkEvidence,
  deterministicObservation,
  recentMemories,
  synthesizeCycle,
  validateObservation,
} from './executor.js'
import { AuditStream, describeSessionEvent, humanAgo } from './auditstream.js'
import { TopicZSet, extractTopics } from './topics.js'
import { VerbatimArchive } from './verbatim.js'
import { buildLayers, searchLayers } from './layers.js'
import { readBlock, renderBlock, writeBlock } from './agentsmd.js'

const SCHEMA_STATE = 'fish-memory/state@1'
const AUDIT_MAX_BYTES = 1024 * 1024
const AUDIT_KEEP = 5
const MAX_EVENTS_ON_CARD = 200
const DEFAULT_CONFIG = {
  cycleMs: 12 * 60 * 60 * 1000,
  distillMinEvents: 1,
  maxObservationsPerDay: 6,
  observationMaxChars: 100,
  recallTop: 12,
  injectMaxChars: 6000,
  decayIntervalDays: 7,
  archiveAfterDays: 30,
  acceptMode: 'auto',
  enabled: true,
  autoFallbackMs: 15 * 60 * 1000,
  maxPendingMs: 6 * 60 * 60 * 1000,
  quietFrom: null,
  quietTo: null,
  // —— 分层 / 回溯 / 话题 / 最高指令 ——
  recentEventDays: 3,
  indexLimit: 120,
  archiveRoot: '',
  archiveQuotaBytes: 120 * 1024 * 1024 * 1024,
  topicTtlMs: 7 * 24 * 60 * 60 * 1000,
  topicMax: 500,
  agentsFile: '',
  agentsMaxChars: 1200,
}

function emptyVersions() {
  return { memory: [], persona: [], character: [] }
}

/**
 * 写盘全是同步 fs 调用：Node 单线程下同一进程内不会交错，
 * 所以这里不需要排队，直接调用即可（保留调用形状，方便以后加锁）。
 */
const DIRECT = Object.freeze({ run: (fn) => fn() })

export class FishMemory {
  #topicsBackfilled = false

  constructor(options = {}) {
    this.config = { ...DEFAULT_CONFIG, ...(options.config ?? {}) }
    this.files = ensureDirs(options.stateDir)
    this.now = typeof options.now === 'function' ? options.now : () => Date.now()
    this.mutex = DIRECT
    // —— 审计流 / 热度话题 / 逐字归档：每个包各一份 ——
    const packId = path.basename(this.files.root)
    this.audit = new AuditStream({
      file: path.join(this.files.root, 'AUDIT.log'),
      now: this.now,
      maxBytes: Number(this.config.auditMaxBytes ?? AUDIT_MAX_BYTES),
      keep: Number(this.config.auditKeep ?? AUDIT_KEEP),
    })
    this.topics = new TopicZSet({
      file: path.join(this.files.root, 'topics.json'),
      now: this.now,
      ttlMs: Number(this.config.topicTtlMs ?? DEFAULT_CONFIG.topicTtlMs),
      maxMembers: Number(this.config.topicMax ?? DEFAULT_CONFIG.topicMax),
    })
    const archiveRoot = String(this.config.archiveRoot ?? '').trim()
    this.archive = new VerbatimArchive({
      root: archiveRoot || path.join(this.files.root, 'archive'),
      packId,
      now: this.now,
      quotaBytes: Number(this.config.archiveQuotaBytes ?? DEFAULT_CONFIG.archiveQuotaBytes),
    })
    // 兼容层契约（文档 1 §7 的六个接口）：只在本包目录内读写，写入必留审计
    this.contract = createContract({ engine: this })
    // 跨人格读取的 TTL 令牌（默认拒绝；进程重启即失效）
    this.tokens = createTokenStore({ now: this.now, ttlMinutes: Number(this.config.tokenTtlMinutes ?? 10) })
    this.versions = emptyVersions()
    this.state = null
    this.policy = null
    this.tickets = []
    this.dead = null
    this.profile = null
    this.loaded = false
    this.lastProblem = null
  }

  // ---- 读取 --------------------------------------------------------------

  load() {
    const at = this.now()
    this.state = readJson(this.files.state, null)
    this.policy = readJson(this.files.policy, null)
    this.tickets = readJson(this.files.tickets, []) ?? []
    this.dead = readJson(this.files.dead, null)
    this.versions = {
      memory: readJson(this.files.versions.memory, []) ?? [],
      persona: readJson(this.files.versions.persona, []) ?? [],
      character: readJson(this.files.versions.character, []) ?? [],
    }
    const problem = this.#findProblem()
    if (problem) {
      this.dead = deadRecord(problem, nowIso(at))
      writeJson(this.files.dead, this.dead, { backup: false })
      this.#audit({ action: 'verify', ok: false, problem })
    }
    const rawPersona = readText(this.files.input, '')
    if (rawPersona.trim()) this.profile = parsePersona(rawPersona, nowIso(at))
    // 老包升级上来时话题榜是空的：用已有事件补一次，不然要等用户再说话才热
    if (!this.#topicsBackfilled && this.topics.size() === 0) {
      this.#topicsBackfilled = true
      try {
        this.#backfillTopics()
      } catch {
        /* 补不出来就算了，不影响读 */
      }
    }
    this.loaded = true
    return this
  }

  /** 用已有事件把话题榜补出来（只跑一次；返回补进去的条数）。 */
  #backfillTopics() {
    const { rows } = readJsonl(this.files.events)
    if (rows.length === 0) return 0
    const ttlMs = Number(this.config.topicTtlMs ?? DEFAULT_CONFIG.topicTtlMs)
    const max = Number(this.config.topicMaxPerEvent ?? 6)
    let added = 0
    for (const event of rows.slice(-300)) {
      const topics =
        Array.isArray(event?.topics) && event.topics.length > 0 ? event.topics : extractTopics(event?.text ?? '', { max })
      for (const topic of topics) {
        this.topics.zincrby(topic, event?.source === 'user' ? 2 : 1, { eventId: event?.id, ttlMs })
        added += 1
      }
    }
    if (added > 0) this.#audit({ action: 'topics-backfill', ok: true, events: Math.min(rows.length, 300), topics: added })
    return added
  }

  /** 校验三条链，返回第一条问题（或 null）。 */
  #findProblem() {
    for (const kind of KINDS) {
      const list = this.versions[kind] ?? []
      if (list.length === 0) continue
      const result = verifyChain(kind, list)
      if (!result.ok) {
        this.lastProblem = result
        return result
      }
    }
    return null
  }

  initialize() {
    return this.load()
  }

  // ---- 初始化闭环（只有一次） -------------------------------------------

  /**
   * 人设 → 记忆卡 → 人格卡 → 性格卡。只在还没有任何版本时允许跑。
   * 人设来源：config.personaSeed 或状态目录下的 persona.input.txt（读一次，记 hash）。
   */
  bootstrap(options = {}) {
    return this.mutex.run(() => {
      this.load()
      if (this.versions.memory.length > 0) {
        return { ok: false, reason: 'already-sealed', message: '记忆卡已经封存过，不能再拿人设重造。' }
      }
      const now = options.now ?? this.now()
      const raw = String(options.personaText ?? this.config.personaSeed ?? readText(this.files.input, '') ?? '')
      if (!raw.trim()) return { ok: false, reason: 'no-persona', message: '没有拿到人设文本。' }
      const profile = parsePersona(raw, nowIso(now))
      if (!personaUsable(profile)) return { ok: false, reason: 'persona-unusable', message: '人设没解析出任何线索。' }

      writeText(this.files.input, raw)
      const memoryPayload = createMemoryCard(profile, nowIso(now), {
        intervalDays: this.config.decayIntervalDays,
        archiveAfterDays: this.config.archiveAfterDays,
      })
      const memoryCard = sealCard({ kind: 'memory', version: 1, payload: memoryPayload, createdAt: nowIso(now) })

      const personaPayload = buildPersonaCard({
        profile,
        memory: memoryPayload,
        prev: null,
        memoryVersion: 1,
        observationIds: [],
      })
      const personaCard = sealCard({
        kind: 'persona',
        version: 1,
        payload: personaPayload,
        createdAt: nowIso(now),
      })
      const characterPayload = buildCharacterCard({
        profile,
        memory: memoryPayload,
        personaCard: personaPayload,
        prev: null,
        personaCardVersion: 1,
        observationIds: [],
      })
      const characterCard = sealCard({
        kind: 'character',
        version: 1,
        payload: characterPayload,
        createdAt: nowIso(now),
      })

      this.versions = {
        memory: [memoryCard],
        persona: [personaCard],
        character: [characterCard],
      }
      this.profile = profile
      this.policy = this.policy ?? createPolicy(this.#policyOverrides(), nowIso(now))
      this.state = {
        schema: SCHEMA_STATE,
        initializedAt: nowIso(now),
        personaHash: profile.sourceHash,
        personaChars: profile.rawChars,
        cycles: 0,
        lastTickAt: null,
        lastEventAt: null,
        pending: null,
        firstObservationAt: null,
        lastObservationAt: null,
      }
      this.dead = null
      this.#persistAll()
      this.#audit({
        action: 'bootstrap',
        ok: true,
        personaHash: profile.sourceHash,
        memoryHash: memoryCard.seal.hash,
        personaCardHash: personaCard.seal.hash,
        characterCardHash: characterCard.seal.hash,
      })
      // 最高指令：建卡后立刻把 AGENTS.md 那段写出来
      if (this.agentsFile()) {
        try {
          this.writeAgents({})
        } catch {
          /* 写不进去不影响建卡 */
        }
      }
      return {
        ok: true,
        persona: { summary: personaSummary(profile), hash: profile.sourceHash },
        cards: {
          memory: { version: 1, hash: memoryCard.seal.hash },
          persona: { version: 1, hash: personaCard.seal.hash },
          character: { version: 1, hash: characterCard.seal.hash },
        },
      }
    })
  }

  #policyOverrides() {
    const rules = {
      minEvents: Number(this.config.distillMinEvents ?? 1),
      maxObservationsPerDay: Number(this.config.maxObservationsPerDay ?? 6),
      observationMaxChars: Number(this.config.observationMaxChars ?? 100),
      quietHours: { from: this.config.quietFrom ?? null, to: this.config.quietTo ?? null },
    }
    return { enabled: this.config.enabled !== false, acceptMode: this.config.acceptMode ?? 'auto', rules }
  }

  /**
   * 回滚某类卡到历史版本（文档 1 §10 第 7 条）。
   *
   * 做法：不在原地改任何一张卡，而是在链尾追加一张**内容复制自目标版本**的新卡。
   * 历史版本一个字节不动，回滚本身就是一条新历史 + 一条审计。
   */
  rollbackCard(input = {}) {
    this.load()
    const kind = String(input?.kind ?? '')
    if (!KINDS.includes(kind)) return { ok: false, reason: 'bad-kind', allowed: KINDS }
    const chain = Array.isArray(this.versions[kind]) ? this.versions[kind] : []
    const check = verifyChain(kind, chain)
    if (!check.ok) return { ok: false, reason: 'chain-broken', detail: check }

    const toVersion = Number(input?.toVersion ?? 0)
    const target = chain.find((card) => card.version === toVersion)
    if (!target) return { ok: false, reason: 'no-such-version', toVersion, latest: chain.length }

    const head = chain[chain.length - 1]
    if (target.version === head.version) {
      return { ok: true, already: true, kind, version: head.version, hash: head.seal.hash }
    }

    const next = sealCard({
      kind,
      version: head.version + 1,
      payload: structuredClone(target.payload),
      createdAt: nowIso(this.now()),
      prevCard: head,
    })
    this.versions[kind] = appendVersion(chain, next)
    this.#persistKind(kind)
    this.#audit({
      kind: 'plugin',
      action: `rollback-${kind}`,
      detail: `v${head.version} → v${toVersion} 的内容，记为 v${next.version}`,
      reason: String(input?.reason ?? '').slice(0, 300),
      by: String(input?.by ?? 'user'),
    })
    this.recordAudit({
      action: `rollback-${kind}`,
      digest: `v${head.version} 回滚到 v${toVersion} 内容 → v${next.version}`,
    })
    return {
      ok: true,
      kind,
      fromVersion: head.version,
      toVersion,
      newVersion: next.version,
      hash: next.seal.hash,
      reason: String(input?.reason ?? '').slice(0, 300),
    }
  }

  /**
   * 把一条（已批准的）变更真正落到卡片上。
   * 做法与回滚一致：在链尾追加一张新卡，旧版本一个字节不动。
   * change 是浅合并：只覆盖/新增它提到的键。
   */
  applyChangeToCard(input = {}) {
    this.load()
    const kind = String(input?.kind ?? '')
    if (!KINDS.includes(kind)) return { ok: false, reason: 'bad-kind', allowed: KINDS }
    const change = input?.change
    if (!change || typeof change !== 'object' || Array.isArray(change)) return { ok: false, reason: 'bad-change' }
    const keys = Object.keys(change)
    if (keys.length === 0) return { ok: false, reason: 'empty-change' }
    const chain = Array.isArray(this.versions[kind]) ? this.versions[kind] : []
    const head = chain[chain.length - 1]
    if (!head) return { ok: false, reason: 'no-card' }

    const payload = structuredClone(head.payload)
    for (const key of keys) payload[key] = structuredClone(change[key])
    const next = sealCard({
      kind,
      version: head.version + 1,
      payload,
      createdAt: nowIso(this.now()),
      prevCard: head,
    })
    this.versions[kind] = appendVersion(chain, next)
    this.#persistKind(kind)
    this.#audit({
      kind: 'plugin',
      action: `apply-${kind}`,
      detail: `v${head.version} → v${next.version}，改了 ${keys.join(',')}`,
      reason: String(input?.reason ?? '').slice(0, 300),
      by: String(input?.by ?? 'user'),
    })
    this.recordAudit({ action: `apply-${kind}`, digest: `应用变更到 v${next.version}` })
    return { ok: true, kind, fromVersion: head.version, newVersion: next.version, hash: next.seal.hash, keys }
  }

  /** 读取大肥鱼：把 dsh-fish 的 events.jsonl 新行追加进本包事件流（只读源文件）。 */
  readFishEvents(input = {}) {
    const file = String(input?.file ?? this.config.fishSourceFile ?? '').trim()
    const result = readFishOnce({
      files: this.files,
      file,
      now: this.now(),
      limit: Number(input?.limit ?? this.config.fishReadLimit ?? 500),
      skipNoise: this.config.fishSkipNoise !== false,
    })
    if (result.ok) {
      this.#audit({
        kind: 'plugin',
        action: 'read-fish',
        detail: `读 ${result.read ?? 0} 条，入库 ${result.imported ?? 0} 条，跳过 ${result.skipped ?? 0} 条`,
        reason: file,
      })
      this.recordAudit({ action: 'read-fish', digest: `入库 ${result.imported ?? 0}` })
    }
    return { ...result, file }
  }

  /** 只读的读取状态（页面用）。 */
  readFishStatus() {
    const file = String(this.config.fishSourceFile ?? '').trim()
    return {
      file,
      enabled: Boolean(file),
      intervalMs: Number(this.config.fishReadIntervalMs ?? 900000),
      limit: Number(this.config.fishReadLimit ?? 500),
      cursor: readCursor(this.files),
      source: file ? sourceInfo(file) : { exists: false },
    }
  }

  // ---- 写盘 --------------------------------------------------------------

  #persistAll() {
    for (const kind of KINDS) {
      writeJson(this.files.versions[kind], this.versions[kind])
      const head = this.versions[kind][this.versions[kind].length - 1] ?? null
      writeJson(this.files.cards[kind], head)
    }
    writeJson(this.files.state, this.state)
    if (this.policy) writeJson(this.files.policy, this.policy)
    writeJson(this.files.tickets, this.tickets)
  }

  #persistKind(kind) {
    writeJson(this.files.versions[kind], this.versions[kind])
    const head = this.versions[kind][this.versions[kind].length - 1] ?? null
    writeJson(this.files.cards[kind], head)
  }

  #persistState() {
    writeJson(this.files.state, this.state)
    if (this.policy) writeJson(this.files.policy, this.policy)
    writeJson(this.files.tickets, this.tickets)
  }

  #audit(entry) {
    const base = { at: nowIso(this.now()), schema: 'fish-memory/audit@1', ...entry }
    let record = base
    try {
      // 审计 hash 链：接上一条的 hash；旧行没有 hash 也能接（tailHash 会跳过）
      const stored = readJsonl(this.files.audit)
      const rows = Array.isArray(stored) ? stored : stored?.rows ?? []
      record = chainAudit(base, tailHash(rows))
    } catch {
      /* 读不到旧审计就按链起点写 */
    }
    try {
      appendJsonl(this.files.audit, record)
      const size = sizeOf(this.files.audit)
      if (size > AUDIT_MAX_BYTES) this.#rotateAudit()
    } catch {
      /* 审计写不进去不影响主流程 */
    }
    return record
  }

  /** 校验 audit.jsonl 的 hash 链（旧行视为遗留，不判失败）。 */
  auditChain() {
    try {
      const stored = readJsonl(this.files.audit)
      const rows = Array.isArray(stored) ? stored : stored?.rows ?? []
      return verifyAuditChain(rows)
    } catch (error) {
      return { ok: false, reason: String(error?.message ?? error), total: 0, chained: 0, legacy: 0, brokenAt: null }
    }
  }

  #rotateAudit() {
    try {
      const stamp = nowIso(this.now()).replace(/[:.]/g, '-')
      fs.renameSync(this.files.audit, `${this.files.audit}.${stamp}`)
      const dir = this.files.root
      const olds = fs
        .readdirSync(dir)
        .filter((name) => name.startsWith('audit.jsonl.'))
        .map((name) => ({ name, at: fs.statSync(path.join(dir, name)).mtimeMs }))
        .sort((a, b) => b.at - a.at)
      for (const old of olds.slice(AUDIT_KEEP)) {
        try {
          fs.unlinkSync(path.join(dir, old.name))
        } catch {
          /* 忽略 */
        }
      }
    } catch {
      /* 轮转失败不阻塞 */
    }
  }

  // ---- Source：事件 ------------------------------------------------------

  /** 收一条事件。source ∈ user / session / timer / persona。 */
  ingestEvent(input) {
    const now = input?.now ?? this.now()
    const text = String(input?.text ?? '').replace(/\s+/g, ' ').trim().slice(0, 500)
    if (!text) return { ok: false, reason: 'empty' }
    const topics = extractTopics(text, { max: Number(this.config.topicMaxPerEvent ?? 6) })
    const event = {
      id: input.id ?? `evt-${sha256Hex(`${now}:${text}:${Math.random()}`).slice(0, 12)}`,
      at: nowIso(now),
      source: input.source ?? 'user',
      kind: input.kind ?? 'message',
      text,
      topics,
      isOwner: Boolean(input.isOwner),
      conversationKey: input.conversationKey ?? null,
    }
    try {
      appendJsonl(this.files.events, event)
    } catch {
      return { ok: false, reason: 'append-failed' }
    }
    // 事件抽象成话题：ZINCRBY + 独立续期 + 挂上这条事件（热度话题就靠这个长出来）
    for (const topic of topics) {
      this.topics.zincrby(topic, event.source === 'user' ? 2 : 1, {
        eventId: event.id,
        ttlMs: Number(this.config.topicTtlMs ?? DEFAULT_CONFIG.topicTtlMs),
      })
    }
    this.state.lastEventAt = event.at
    this.#persistState()
    this.#audit({ action: 'event', ok: true, source: event.source, kind: event.kind, eventId: event.id, topics })
    return { ok: true, event, topics }
  }

  // ---- 审计流 / 逐字归档 -------------------------------------------------

  /**
   * 吃一条 session/event：写审计、存逐字、必要时收成记忆事件。
   * index.js 只负责把事件递进来，剩下的判断都在这里。
   * @param {{event:object, sessionId?:string, userText?:string|null, rawText?:string|null}} input
   */
  observeSessionEvent(input) {
    const event = input?.event
    const sessionId = String(input?.sessionId ?? 'unknown')
    const seq = Number(event?.seq ?? 0)
    const record = describeSessionEvent(event)
    if (record) {
      this.audit.append({ ...record, session: sessionId })
    }

    // L3：把逐字原样留下来（用户 + 助手两侧都留），压缩/换会话之后还能捞回来
    const type = String(event?.type ?? '')
    if (type === 'user/message' || type === 'assistant/message') {
      const raw = String(input?.rawText ?? '').trim()
      if (raw) {
        const topics = extractTopics(raw, { max: Number(this.config.topicMaxPerEvent ?? 6) })
        this.archive.append({
          sessionId,
          seq,
          role: type === 'user/message' ? 'user' : 'assistant',
          text: raw,
          at: record?.at,
          topics,
        })
        // 助手自己说的话也算「聊到了什么」——话题榜两边都算，只是权重低一档
        if (type === 'assistant/message') {
          for (const topic of topics) {
            this.topics.zincrby(topic, 1, {
              eventId: `say-${sessionId}-${seq}`,
              ttlMs: Number(this.config.topicTtlMs ?? DEFAULT_CONFIG.topicTtlMs),
            })
          }
        }
      }
    }

    if (type !== 'user/message') return { ok: true, recorded: Boolean(record), ingested: false }
    const text = String(input?.userText ?? '').trim()
    if (!text) return { ok: true, recorded: Boolean(record), ingested: false }
    const ingested = this.ingestEvent({ source: 'user', kind: 'message', text, isOwner: true })
    return { ok: true, recorded: Boolean(record), ingested: Boolean(ingested?.ok), event: ingested?.event }
  }

  /** 页面/工具用：最近的动作，带「多久以前」。 */
  auditTail(limit = 20) {
    return this.audit.tail(Math.max(1, Math.min(200, Number(limit ?? 20))))
  }

  /** 直接写一条审计（插件自己的关键动作）。 */
  recordAudit(input) {
    return this.audit.append({ kind: 'plugin', ...input })
  }

  /** L3 回溯检索：返回逐字原文。 */
  recallVerbatim(query, limit = 8) {
    return this.archive.search(query, { limit })
  }

  // ---- 分层 --------------------------------------------------------------

  /** 把四层拼出来（L3 只给统计）。 */
  layers() {
    this.load()
    const memoryCard = this.versions.memory[this.versions.memory.length - 1] ?? null
    const personaCard = this.versions.persona[this.versions.persona.length - 1] ?? null
    const characterCard = this.versions.character[this.versions.character.length - 1] ?? null
    const { rows } = this.recentEvents(400)
    return buildLayers({
      memory: memoryCard?.payload ?? null,
      personaCard: personaCard?.payload ?? null,
      characterCard: characterCard?.payload ?? null,
      events: rows,
      archive: this.archive,
      now: this.now(),
      recentEventDays: Number(this.config.recentEventDays ?? 3),
      indexLimit: Number(this.config.indexLimit ?? 120),
    })
  }

  /** 在 L0/L1/L2 里检索（不碰 L3）。 */
  recallLayers(query, limit = 8) {
    return searchLayers(this.layers(), query, limit)
  }

  /** 热度话题榜单。 */
  hotTopics(limit = 8) {
    return this.topics.overview(Math.max(1, Math.min(50, Number(limit ?? 8))))
  }

  // ---- 最高指令（AGENTS.md）---------------------------------------------

  agentsFile() {
    const file = String(this.config.agentsFile ?? '').trim()
    return file || null
  }

  /** 挑出「值得一提」的最近动作：过滤掉工具结果那种机器串和系统注入。 */
  #meaningfulActions(limit = 3) {
    const allowed = new Set(['user', 'assistant', 'cycle', 'import', 'bootstrap'])
    const noisy = /^(<|\[)?(system-reminder|goal_round|available_skills)|Updated instructions|Current working directory/i
    return this.audit
      .tail(40)
      .filter((row) => allowed.has(row.action) && row.digest && !noisy.test(String(row.digest)))
      .map((row) => `${row.agoText}${row.action === 'assistant' ? '我说' : row.action === 'user' ? '用户说' : row.action} ${String(row.digest).slice(0, 40)}`)
      .slice(-limit)
  }

  /** 现在 AGENTS.md 里那段是什么样。 */
  agentsInfo() {
    const file = this.agentsFile()
    if (!file) return { configured: false, file: null, block: null, chars: 0 }
    const block = readBlock(file)
    const layers = this.layers()
    const topics = this.topics.overview(5)
    return {
      configured: true,
      file,
      exists: fs.existsSync(file),
      block,
      chars: block ? block.length : 0,
      preview: renderBlock({
        identity: layers.L1.find((fact) => fact.id === 'fact-identity')?.text.replace(/^我是：/, '') ?? '',
        values: layers.L1.filter((fact) => fact.source === 'value').map((fact) => fact.text),
        topics: topics.top,
        recent: this.#meaningfulActions(3),
        maxChars: Number(this.config.agentsMaxChars ?? 1200),
        now: this.now(),
      }),
    }
  }

  /** 给 status 用的一行摘要（不渲染预览，省一次计算）。 */
  agentsSummary() {
    const file = this.agentsFile()
    if (!file) return { configured: false, file: null, chars: 0, exists: false, hasBlock: false }
    const block = readBlock(file)
    return {
      configured: true,
      file,
      chars: block ? block.length : 0,
      exists: fs.existsSync(file),
      hasBlock: Boolean(block),
    }
  }

  /** 按当前一层事实 + 热点重写 AGENTS.md 里那段。 */
  writeAgents(input = {}) {
    const file = String(input.file ?? this.agentsFile() ?? '').trim()
    if (!file) return { ok: false, reason: 'no-file' }
    const layers = this.layers()
    const topics = this.topics.overview(5)
    const block = renderBlock({
      identity: layers.L1.find((fact) => fact.id === 'fact-identity')?.text.replace(/^我是：/, '') ?? '',
      values: layers.L1.filter((fact) => fact.source === 'value').map((fact) => fact.text),
      topics: topics.top,
      recent: this.#meaningfulActions(3),
      maxChars: Number(input.maxChars ?? this.config.agentsMaxChars ?? 1200),
      now: this.now(),
    })
    const result = writeBlock({ file, block, now: this.now() })
    if (result.ok) this.#audit({ action: 'agents', ok: true, changed: result.changed, chars: block.length, file })
    return result
  }

  /** 读最近事件（给简报用）。 */
  recentEvents(limit = 40) {
    const { rows, bad } = readJsonl(this.files.events)
    return { rows: rows.slice(-Math.max(1, limit)), bad, total: rows.length }
  }

  // ---- Eval：接单 --------------------------------------------------------

  /**
   * 一次评估：gate 通过就开单并派工。
   * @returns {{ok:boolean, decision:string, reason:string, ticketId?:string}}
   */
  evaluate(options = {}) {
    return this.mutex.run(() => {
      this.load()
      const now = options.now ?? this.now()
      if (this.versions.memory.length === 0) {
        return { ok: false, decision: 'unavailable', reason: 'not-initialized' }
      }
      if (this.dead) return { ok: false, decision: 'ignore', reason: 'dead-file' }
      const pending = this.state.pending
      if (pending) {
        const age = now - Date.parse(pending.at ?? '')
        if (Number.isFinite(age) && age < Number(this.config.maxPendingMs ?? 0)) {
          return { ok: false, decision: 'unavailable', reason: 'pending-exists', ticketId: pending.ticketId }
        }
        this.state.pending = null
      }

      const { rows } = this.recentEvents(200)
      const recent = rows.filter((event) => {
        const at = Date.parse(event.at)
        return Number.isFinite(at) && at >= (options.sinceAt ?? 0)
      })
      const decision = gate(this.policy ?? createPolicy(this.#policyOverrides()), {
        events: recent,
        now,
        observationsToday: observationsOnDay(this.tickets, now),
        lastAcceptedAt: lastAcceptedAt(this.tickets),
        source: recent[recent.length - 1]?.source ?? 'timer',
      })
      this.#audit({
        action: 'eval',
        ok: decision.decision === 'accept',
        decision: decision.decision,
        reason: decision.reason,
        checked: decision.checked,
      })
      if (decision.decision !== 'accept') {
        return { ok: false, decision: decision.decision, reason: decision.reason }
      }

      const eventIds = decision.mandate.evidenceEventIds ?? []
      const found = findTicketByEvents(this.tickets, eventIds)
      // 只有「还开着」的旧单能复用；已结束的旧单说明这是新活，必须新建单并登记进去。
      const reusable = found && found.state === 'open' ? found : null
      const ticket = reusable ?? createTicket({ mandate: decision.mandate, threadId: 'thread-main', inputs: eventIds, now })
      if (!reusable) this.tickets.push(ticket)
      const running = startAssignment(ticket, 'executor:fish-memory', now)
      const index = this.tickets.findIndex((item) => item.id === ticket.id)
      if (index < 0) {
        // 理论上不会发生；真发生了就补登记，绝不写 this.tickets[-1]
        this.tickets.push(running)
      } else {
        this.tickets[index] = running
      }

      const memory = this.versions.memory[this.versions.memory.length - 1].payload
      const personaPayload = this.versions.persona[this.versions.persona.length - 1]?.payload ?? null
      const characterPayload = this.versions.character[this.versions.character.length - 1]?.payload ?? null
      const brief = buildBrief({
        events: recent.slice(-12),
        memory,
        personaCard: personaPayload,
        characterCard: characterPayload,
        recallTop: this.config.recallTop,
        maxChars: this.config.observationMaxChars,
        now,
        quota: { observationsToday: observationsOnDay(this.tickets, now) },
      })
      this.state.pending = { ticketId: running.id, brief, at: nowIso(now) }
      const waitingIndex = this.tickets.findIndex((item) => item.id === running.id)
      if (waitingIndex >= 0) {
        this.tickets[waitingIndex] = reportAssignment(
          running,
          { state: 'waiting', summary: '简报已备好，等一条 ≤100 字观察。' },
          now,
        )
      }
      this.#persistState()
      return { ok: true, decision: 'accept', reason: decision.reason, ticketId: running.id, brief }
    })
  }

  /** 当前待写回的简报（没有就返回 null）。 */
  pendingBrief() {
    this.load()
    if (!this.state?.pending) return null
    return this.state.pending
  }

  // ---- Executor：写回 + 落地 --------------------------------------------

  /**
   * 模型写回一条观察，闭掉这一轮。
   * @param {object} input text / evidence / ticketId
   */
  revise(input) {
    return this.mutex.run(() => {
      this.load()
      if (this.dead) return { ok: false, reason: 'dead-file', message: '已判死档，拒绝任何写入。' }
      if (this.versions.memory.length === 0) return { ok: false, reason: 'not-initialized' }
      const now = this.now()
      const pending = this.state.pending
      const ticketId = input?.ticketId ?? pending?.ticketId ?? null
      const ticketIndex = this.tickets.findIndex((ticket) => ticket.id === ticketId)
      if (ticketIndex < 0) return { ok: false, reason: 'no-ticket', message: '找不到这张工单，先 fish_cycle 开一轮。' }

      const check = validateObservation(input?.text, { maxChars: this.config.observationMaxChars })
      if (!check.ok) {
        this.#audit({ action: 'revise', ok: false, reason: check.reason, chars: check.chars })
        return { ok: false, reason: check.reason, message: `观察不合格：${check.reason}（${check.chars}/${check.maxChars} 字）` }
      }

      const memoryPayload = this.versions.memory[this.versions.memory.length - 1].payload
      const known = new Set([
        ...(memoryPayload?.longTerm ?? []).map((entry) => entry.id),
        ...(memoryPayload?.events ?? []).map((entry) => entry.id),
        ...this.recentEvents(500).rows.map((entry) => entry.id),
      ])
      const requireEvidence = this.policy?.rules?.requireEvidence !== false
      const evidence = Array.isArray(input?.evidence) ? input.evidence : []
      const evidenceCheck = checkEvidence(evidence, known)
      if (requireEvidence && !evidenceCheck.ok) {
        const unknown = evidenceCheck.unknown.slice(0, 5).join(', ')
        return {
          ok: false,
          reason: 'evidence-required',
          message: unknown ? `evidence 里有不存在的 id：${unknown}` : '需要至少一条真实 evidence。',
        }
      }

      const result = this.#closeCycle({
        ticketIndex,
        text: check.text,
        evidence: evidenceCheck.ids,
        now,
        by: 'model',
      })
      return result
    })
  }

  /** 没有模型/模型没回：用简报兜一条，保证闭环。 */
  autoComplete(options = {}) {
    return this.mutex.run(() => {
      this.load()
      if (this.dead) return { ok: false, reason: 'dead-file' }
      const pending = this.state?.pending
      if (!pending) return { ok: false, reason: 'no-pending' }
      const now = options.now ?? this.now()
      const age = now - Date.parse(pending.at ?? '')
      if (!options.force && Number.isFinite(age) && age < Number(this.config.autoFallbackMs ?? 0)) {
        return { ok: false, reason: 'too-early', age }
      }
      const text = deterministicObservation(pending.brief, this.config.observationMaxChars)
      const evidence = (pending.brief?.memories ?? []).slice(0, 1).map((entry) => entry.id)
        .concat((pending.brief?.events ?? []).slice(-1).map((entry) => entry.id))
      const ticketIndex = this.tickets.findIndex((ticket) => ticket.id === pending.ticketId)
      if (ticketIndex < 0) return { ok: false, reason: 'no-ticket' }
      return this.#closeCycle({ ticketIndex, text, evidence: evidence.filter(Boolean), now, by: 'fallback' })
    })
  }

  /** 真正的落地：遗忘 → 追加记忆 → 长人格卡/性格卡 → 三条链各加一版。 */
  #closeCycle({ ticketIndex, text, evidence, now, by }) {
    const memoryCard = this.versions.memory[this.versions.memory.length - 1]
    const personaCard = this.versions.persona[this.versions.persona.length - 1]
    const characterCard = this.versions.character[this.versions.character.length - 1]
    const personaProfile = this.profile ?? parsePersona(readText(this.files.input, ''), nowIso(now))

    const pendingEvents = this.state?.pending
      ? (this.state.pending.brief?.events ?? [])
      : []
    const seededEvents = (memoryCard.payload?.events ?? []).slice()
    for (const event of pendingEvents) {
      if (!event?.id || seededEvents.some((item) => item.id === event.id)) continue
      seededEvents.push({
        id: event.id,
        at: event.at,
        source: event.source,
        kind: 'observed',
        text: event.text,
        weight: 1,
      })
    }
    const withEvents = {
      ...memoryCard.payload,
      events: seededEvents.slice(-MAX_EVENTS_ON_CARD),
    }

    const observationId = `obs-${sha256Hex(`${now}:${text}`).slice(0, 12)}`
    const synthesized = synthesizeCycle({
      memory: withEvents,
      personaProfile,
      personaPayload: personaCard?.payload ?? null,
      characterPayload: characterCard?.payload ?? null,
      observation: text,
      evidence,
      now,
      observationId,
      memoryVersion: memoryCard.version,
      personaVersion: personaCard?.version ?? 0,
      characterVersion: characterCard?.version ?? 0,
      options: {
        intervalDays: this.config.decayIntervalDays,
        archiveAfterDays: this.config.archiveAfterDays,
      },
    })

    const nextMemory = sealCard({
      kind: 'memory',
      version: synthesized.memoryVersion,
      payload: { ...synthesized.memory, events: synthesized.memory.events, totals: { ...synthesized.memory.totals, events: synthesized.memory.events.length } },
      createdAt: nowIso(now),
      prevCard: memoryCard,
    })
    const nextPersona = sealCard({
      kind: 'persona',
      version: synthesized.personaVersion,
      payload: synthesized.persona,
      createdAt: nowIso(now),
      prevCard: personaCard,
    })
    const nextCharacter = sealCard({
      kind: 'character',
      version: synthesized.characterVersion,
      payload: synthesized.character,
      createdAt: nowIso(now),
      prevCard: characterCard,
    })

    this.versions.memory = appendVersion(this.versions.memory, nextMemory)
    this.versions.persona = appendVersion(this.versions.persona, nextPersona)
    this.versions.character = appendVersion(this.versions.character, nextCharacter)

    const ticket = this.tickets[ticketIndex]
    const reported = reportAssignment(
      ticket,
      {
        state: 'ready',
        summary: `第 ${synthesized.memoryVersion} 版：${text}`,
        produced: {
          observationId,
          by,
          memoryVersion: nextMemory.version,
          personaVersion: nextPersona.version,
          characterVersion: nextCharacter.version,
          seal: {
            memory: nextMemory.seal.hash,
            persona: nextPersona.seal.hash,
            character: nextCharacter.seal.hash,
          },
          decay: synthesized.decay,
        },
      },
      now,
    )
    this.tickets[ticketIndex] = endTicket(endAssignment(reported, now), 'executor', now)

    this.state = {
      ...this.state,
      cycles: Number(this.state?.cycles ?? 0) + 1,
      pending: null,
      lastTickAt: nowIso(now),
      lastObservationAt: nowIso(now),
      firstObservationAt: this.state?.firstObservationAt ?? nowIso(now),
    }
    try {
      appendJsonl(this.files.memories, {
        id: observationId,
        at: nowIso(now),
        text,
        evidence,
        by,
        ticketId: ticket.id,
        versions: {
          memory: nextMemory.version,
          persona: nextPersona.version,
          character: nextCharacter.version,
        },
      })
    } catch {
      /* 全量流水写失败不阻塞封存 */
    }
    this.#persistAll()
    this.#audit({
      action: 'cycle',
      ok: true,
      by,
      ticketId: ticket.id,
      observationId,
      chars: text.length,
      versions: { memory: nextMemory.version, persona: nextPersona.version, character: nextCharacter.version },
      decay: synthesized.decay,
    })
    // 最高指令跟着循环更新（热点/最近动作都变了）
    if (this.agentsFile()) {
      try {
        this.writeAgents({})
      } catch {
        /* 写不进去不影响循环 */
      }
    }
    return {
      ok: true,
      observation: { id: observationId, text, chars: text.length },
      versions: { memory: nextMemory.version, persona: nextPersona.version, character: nextCharacter.version },
      seal: {
        memory: nextMemory.seal.hash,
        persona: nextPersona.seal.hash,
        character: nextCharacter.seal.hash,
      },
      evolution: {
        persona: synthesized.persona.evolution,
        character: synthesized.character.evolution,
      },
      decay: synthesized.decay,
    }
  }

  // ---- 迁移：把旧插件的记忆灌进来 ----------------------------------------

  /**
   * 把旧格式（surfcore 的 memory-card.json 之类）里的记忆灌进当前包，并封新版本。
   * 只追加，不覆盖已有卡片；旧记录统一标 source/field = 'legacy'。
   * @param {{records: Array<{id,text,title,at,pinned,importance,kind}>, now?: number, label?: string}} input
   */
  importLegacyMemories(input) {
    return this.mutex.run(() => {
      this.load()
      if (this.dead) return { ok: false, reason: 'dead-file', message: '已判死档，拒绝写入。' }
      const memoryCard = this.versions.memory[this.versions.memory.length - 1]
      if (!memoryCard) return { ok: false, reason: 'not-initialized' }
      const records = Array.isArray(input?.records) ? input.records.slice(0, 2000) : []
      if (records.length === 0) return { ok: false, reason: 'no-records' }

      const now = input.now ?? this.now()
      const before = memoryCard.payload ?? {}
      const obsBefore = Number(before.totals?.observations ?? 0)
      let payload = before
      let imported = 0
      const events = [...(before.events ?? [])]

      for (const record of records) {
        const text = String(record?.text ?? '').replace(/\s+/g, ' ').trim()
        if (!text) continue
        const title = String(record?.title ?? '').replace(/\s+/g, ' ').trim()
        const at = Number.isFinite(Date.parse(record?.at ?? '')) ? record.at : nowIso(now)
        const id = `legacy-${String(record?.id ?? sha256Hex(text).slice(0, 10)).slice(0, 40)}`
        const appended = appendMemory(payload, {
          id,
          text: title && !text.startsWith(title) ? `${title}：${text}` : text,
          at,
          source: 'legacy',
          pinned: Boolean(record?.pinned),
          importance: Number(record?.importance ?? 1),
        })
        payload = appended.payload
        imported += 1
        events.push({
          id: `evt-${id}`,
          at,
          source: 'legacy',
          kind: String(record?.kind ?? 'import'),
          text,
          weight: 1,
        })
      }
      if (imported === 0) return { ok: false, reason: 'no-records' }

      const longTerm = payload.longTerm.map((entry) =>
        entry.source === 'legacy' ? { ...entry, field: 'legacy', key: entry.key ?? '旧记忆' } : entry,
      )
      payload = {
        ...payload,
        longTerm,
        events: events.slice(-MAX_EVENTS_ON_CARD),
        totals: {
          memories: longTerm.length,
          events: Math.min(events.length, MAX_EVENTS_ON_CARD),
          observations: obsBefore,
        },
      }

      const personaCard = this.versions.persona[this.versions.persona.length - 1]
      const characterCard = this.versions.character[this.versions.character.length - 1]
      const personaProfile = this.profile ?? parsePersona(readText(this.files.input, ''), nowIso(now))
      const nextVersion = memoryCard.version + 1

      const nextMemory = sealCard({
        kind: 'memory',
        version: nextVersion,
        payload,
        createdAt: nowIso(now),
        prevCard: memoryCard,
      })
      const nextPersonaPayload = buildPersonaCard({
        profile: personaProfile,
        memory: payload,
        prev: personaCard?.payload ?? null,
        memoryVersion: nextVersion,
        observationIds: [],
      })
      const nextPersona = sealCard({
        kind: 'persona',
        version: (personaCard?.version ?? 0) + 1,
        payload: nextPersonaPayload,
        createdAt: nowIso(now),
        prevCard: personaCard ?? null,
      })
      const nextCharacterPayload = buildCharacterCard({
        profile: personaProfile,
        memory: payload,
        personaCard: nextPersonaPayload,
        prev: characterCard?.payload ?? null,
        personaCardVersion: nextPersona.version,
        observationIds: [],
      })
      const nextCharacter = sealCard({
        kind: 'character',
        version: (characterCard?.version ?? 0) + 1,
        payload: nextCharacterPayload,
        createdAt: nowIso(now),
        prevCard: characterCard ?? null,
      })

      this.versions.memory = appendVersion(this.versions.memory, nextMemory)
      this.versions.persona = appendVersion(this.versions.persona, nextPersona)
      this.versions.character = appendVersion(this.versions.character, nextCharacter)
      this.#persistAll()
      this.#audit({
        action: 'import',
        ok: true,
        imported,
        label: String(input?.label ?? '').slice(0, 60),
        versions: { memory: nextMemory.version, persona: nextPersona.version, character: nextCharacter.version },
      })
      return {
        ok: true,
        imported,
        versions: { memory: nextMemory.version, persona: nextPersona.version, character: nextCharacter.version },
      }
    })
  }

  // ---- 只读视图 ----------------------------------------------------------

  /** 完整性校验：三条链全过才算 ok。 */
  verify() {
    this.load()
    const chains = {}
    for (const kind of KINDS) {
      const list = this.versions[kind] ?? []
      chains[kind] = list.length === 0
        ? { ok: true, empty: true, count: 0 }
        : verifyChain(kind, list)
    }
    const ok = Object.values(chains).every((chain) => chain.ok)
    return { ok, checkedAt: nowIso(this.now()), chains, dead: this.dead }
  }

  /** 人设（只读）。 */
  persona() {
    this.load()
    if (!this.profile) return null
    return { ...this.profile, summary: personaSummary(this.profile) }
  }

  /** 检索长期记忆（只读）。 */
  recall(query, limit = 5) {
    this.load()
    const memory = this.versions.memory[this.versions.memory.length - 1]?.payload
    if (!memory) return { total: 0, hits: [] }
    const hits = searchMemories(memory, query, limit, this.now())
    return { total: hits.length, hits }
  }

  /**
   * 注入提示词的那一段。死档/没初始化都返回空。
   *
   * 分层注入（这是「减少加载到上下文」的落点）：
   *   L1 事实（≤30%）→ L2 近期事件（≤35%）→ L0 线索（≤20%）→ 热点 + 最近动作（≤15%）
   * L3 一个字的正文都不进上下文，要找得走 fish_verbatim。
   */
  promptText() {
    this.load()
    if (this.dead) return ''
    const memoryCard = this.versions.memory[this.versions.memory.length - 1]
    if (!memoryCard) return ''
    const personaCard = this.versions.persona[this.versions.persona.length - 1]
    const characterCard = this.versions.character[this.versions.character.length - 1]
    const budget = Number(this.config.injectMaxChars ?? 6000)
    const layers = this.layers()
    const topics = this.topics.overview(6)
    const identity = personaCard?.payload?.identity ?? {}
    const speech = characterCard?.payload?.speech ?? {}
    const traits = (characterCard?.payload?.traits ?? []).slice(0, 4).map((item) => item.text)

    const lines = []
    let used = 0
    const push = (line, cap) => {
      if (!line) return false
      if (cap && used + line.length > cap) return false
      lines.push(line)
      used += line.length + 1
      return true
    }

    push('【鱼的记忆 · 封存核心】')
    push(`（记忆 v${memoryCard.version} / 人格 v${personaCard?.version ?? 0} / 性格 v${characterCard?.version ?? 0}；分层只读，写入走 fish_revise，逐字走 fish_verbatim）`)
    if (identity.summary) push(`我是：${identity.summary}`)
    if (traits.length > 0) push(`我的性子：${traits.join('；')}`)
    if (speech.sentenceLength) {
      push(`我怎么说话：一句约 ${speech.sentenceLength} 字，${speech.punctuation}${speech.catchphrases?.length ? `，常说「${speech.catchphrases.slice(0, 4).join('」「')}」` : ''}`)
    }

    // L1 事实
    const l1 = layers.L1.filter((fact) => fact.id !== 'fact-identity').slice(0, 6)
    if (l1.length > 0) {
      push('L1 · 事实（常驻）', budget * 0.3)
      for (const fact of l1) {
        if (!push(`- ${fact.text}`, budget * 0.3)) break
      }
    }

    // L2 近期事件
    if (layers.L2.length > 0) {
      push(`L2 · 近期 ${layers.stats.L2.days} 天（${layers.L2.length} 条）`, budget * 0.65)
      for (const event of layers.L2.slice(-12)) {
        const topicText = event.topics?.length ? `（${event.topics.slice(0, 3).join('/')}）` : ''
        if (!push(`- [${String(event.at).slice(5, 16)}] ${event.text}${topicText}`, budget * 0.65)) break
      }
    }

    // L0 线索
    const l0 = layers.L0.filter((row) => row.kind === 'memory').slice(0, 15)
    if (l0.length > 0) {
      push('L0 · 线索（只给提示，要原文用 fish_recall / fish_verbatim）', budget * 0.85)
      for (const row of l0) {
        if (!push(`- ${row.id} ${row.hint}`, budget * 0.85)) break
      }
    }

    // 热点 + 最近动作（时间流逝感）
    if (topics.top.length > 0) {
      push(`热点：${topics.top.map((row) => `${row.topic}(${Math.round(row.score)})`).join('、')}`, budget)
    }
    const actions = this.#meaningfulActions(3)
    if (actions.length > 0) {
      push(`最近动作：${actions.join('；')}`, budget)
    }

    const text = lines.join('\n')
    return text.length <= budget ? text : `${text.slice(0, budget - 1)}…`
  }

  /** 页面总状态（只读，不含任何写入入口）。 */
  status() {
    this.load()
    const now = this.now()
    const layers = this.layers()
    const memoryCard = this.versions.memory[this.versions.memory.length - 1] ?? null
    const personaCard = this.versions.persona[this.versions.persona.length - 1] ?? null
    const characterCard = this.versions.character[this.versions.character.length - 1] ?? null
    const verify = this.verify()
    const eventLog = this.recentEvents(0)
    const memory = memoryCard?.payload ?? null
    const stats = memory ? memoryStats(memory, now) : null
    const pending = this.state?.pending ?? null
    const recentAudit = readJsonl(this.files.audit).rows.slice(-20).reverse()
    return {
      schema: 'fish-memory/status@1',
      at: nowIso(now),
      stateDir: this.files.root,
      mode: 'read-only',
      initialized: Boolean(memoryCard),
      // 只有还没封过记忆卡时才允许走一次「载入人设」；封完就永久 false。
      canSeed: !memoryCard,
      dead: this.dead,
      verified: verify.ok,
      chains: verify.chains,
      persona: this.profile
        ? { summary: personaSummary(this.profile), hash: this.profile.sourceHash, chars: this.profile.rawChars }
        : null,
      cards: {
        memory: memoryCard ? { version: memoryCard.version, hash: memoryCard.seal.hash, createdAt: memoryCard.createdAt } : null,
        persona: personaCard
          ? {
              version: personaCard.version,
              hash: personaCard.seal.hash,
              createdAt: personaCard.createdAt,
              summary: personaCardSummary(personaCard.payload),
              payload: personaCard.payload,
            }
          : null,
        character: characterCard
          ? {
              version: characterCard.version,
              hash: characterCard.seal.hash,
              createdAt: characterCard.createdAt,
              summary: characterCardSummary(characterCard.payload),
              payload: characterCard.payload,
            }
          : null,
      },
      memory: memory
        ? {
            stats,
            substrate: SUBSTRATE_DIMS.map((dim) => ({
              dim,
              label: SUBSTRATE_LABEL[dim],
              value: Number(memory.substrate?.[dim] ?? 0),
            })),
            recent: recentMemories(memory, 10, now),
            events: (memory.events ?? []).slice(-10).reverse(),
            decay: memory.decay ?? null,
          }
        : null,
      cycle: {
        cycles: Number(this.state?.cycles ?? 0),
        lastTickAt: this.state?.lastTickAt ?? null,
        lastEventAt: this.state?.lastEventAt ?? null,
        lastObservationAt: this.state?.lastObservationAt ?? null,
        pending: pending
          ? { ticketId: pending.ticketId, at: pending.at, events: pending.brief?.events?.length ?? 0 }
          : null,
        nextAt: this.#nextTickAt(now),
        intervalMs: Number(this.config.cycleMs ?? 0),
      },
      policy: this.policy
        ? { version: this.policy.version, hash: this.policy.hash ?? policyHash(this.policy), enabled: this.policy.enabled, acceptMode: this.policy.acceptMode, rules: this.policy.rules }
        : null,
      tickets: ticketStats(this.tickets, now),
      events: { total: eventLog.total, badLines: eventLog.bad },
      layers: {
        stats: layers.stats,
        facts: layers.L1.slice(0, 10),
        recent: layers.L2.slice(-12),
        index: layers.L0.slice(0, 20),
      },
      archive: layers.L3,
      topics: this.topics.overview(8),
      actions: this.auditTail(20),
      auditStream: this.audit.stats(),
      readFish: this.readFishStatus(),
      agents: this.agentsSummary(),
      audit: recentAudit,
      pageOrder: Number(this.config.pageOrder ?? 49),
    }
  }

  #nextTickAt(now) {
    const interval = Number(this.config.cycleMs ?? 0)
    if (interval <= 0) return null
    const last = Date.parse(this.state?.lastTickAt ?? this.state?.initializedAt ?? '')
    if (!Number.isFinite(last)) return null
    return nowIso(last + interval)
  }

  /** 策略更新（属于记忆角色侧的权限，不开放给页面）。 */
  updatePolicy(patch, now = this.now()) {
    return this.mutex.run(() => {
      this.load()
      if (this.dead) return { ok: false, reason: 'dead-file' }
      const before = this.policy ?? createPolicy(this.#policyOverrides(), nowIso(now))
      this.policy = bumpPolicy(before, patch, nowIso(now))
      this.#persistState()
      this.#audit({ action: 'policy', ok: true, version: this.policy.version, diff: diffPolicy(before, this.policy) })
      return { ok: true, policy: this.policy, diff: diffPolicy(before, this.policy) }
    })
  }

  /** 定时一跳：到点且事件够就评估，pending 太旧就用兜底闭一轮。 */
  tick(options = {}) {
    const now = options.now ?? this.now()
    const interval = Number(this.config.cycleMs ?? 0)
    const last = Date.parse(this.state?.lastTickAt ?? this.state?.initializedAt ?? '')
    const due = interval > 0 && (!Number.isFinite(last) || now - last >= interval)
    const result = { at: nowIso(now), due, evaluated: null, completed: null }
    const pending = this.pendingBrief()
    if (pending) {
      const age = now - Date.parse(pending.at ?? '')
      if (Number.isFinite(age) && age >= Number(this.config.autoFallbackMs ?? 0)) {
        result.completed = this.autoComplete({ now })
      }
      return result
    }
    if (!due && !options.force) return result
    const evaluation = this.evaluate({ now, sinceAt: last || 0 })
    result.evaluated = evaluation
    return result
  }

  /** 卡片版本清单（页面切换版本用，只读）。 */
  cardVersions(kind) {
    this.load()
    if (!KINDS.includes(kind)) return null
    return (this.versions[kind] ?? []).map((card) => ({
      kind,
      label: KIND_LABEL[kind],
      version: card.version,
      hash: card.seal?.hash ?? null,
      createdAt: card.createdAt,
      prevHash: card.prevHash ?? null,
      ok: Boolean(card.seal?.hash) && cardHash(card) === card.seal.hash,
    }))
  }

  /** 某一版卡片（只读）。 */
  cardAt(kind, version) {
    this.load()
    if (!KINDS.includes(kind)) return null
    const list = this.versions[kind] ?? []
    const card = version ? list.find((item) => item.version === Number(version)) : list[list.length - 1]
    return card ?? null
  }
}
