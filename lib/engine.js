/**
 * 单个人设包的引擎：装配所有模块，负责落盘与循环。
 *
 * 第二版重写：只依赖 lib/ 下的纯模块；不 import 任何旧文件。
 * 规格见 REWRITE.md 与 docs/01、docs/10。
 */
import fs from 'node:fs'
import path from 'node:path'

import {
  SCHEMAS,
  nowIso,
  readJson,
  readJsonl,
  readText,
  writeJson,
  writeText,
  appendJsonl,
  ensureDir,
  packPaths,
  rootPaths,
  listDir,
  dirSize,
  removeDir,
} from './store.js'
import { sealCard, verifyChain, deadRecord, headOf, cardHash } from './seal.js'
import { createAudit } from './audit.js'
import { createTopics, extractTopics } from './topics.js'
import { createArchive } from './verbatim.js'
import { parsePersona, personaUsable, personaSummary } from './persona.js'
import {
  SUBSTRATE_DIMS,
  SUBSTRATE_LABEL,
  clarityOf,
  makeMemoryCard,
  makePersonaCard,
  makeCharacterCard,
  appendLongTerm,
  applyDecay,
  pushEvent,
  bumpSubstrate,
  recentMemories,
  evolutionOf,
  summaryOf,
} from './cards.js'
import { createPolicy, gate } from './policy.js'
import {
  openTicket,
  startAssignment,
  reportAssignment,
  endAssignment,
  endTicket,
  ticketId,
  ticketStats,
} from './ticket.js'
import { createTokenStore } from './token.js'
import { createContract } from './contract.js'
import { readFishOnce, sourceInfo } from './readfish.js'
import { renderBlock, readBlock, writeBlock } from './agentsmd.js'

const KINDS = ['memory', 'persona', 'character']

export class FishMemory {
  constructor({ stateDir, config = {}, now = Date.now }) {
    this.stateDir = stateDir ?? defaultStateDir()
    this.config = config ?? {}
    this.now = typeof now === 'function' ? now : () => now
    this.dead = null
    this.state = null
    this.cards = { memory: null, persona: null, character: null }
    this.chains = { memory: [], persona: [], character: [] }
    this.paths = null
    this.loaded = false
  }

  // ---------------------------------------------------------------- 装配

  load() {
    if (this.loaded) return this
    this.loaded = true
    const stateDir = this.stateDir
    const root = rootPaths(stateDir)
    const active = readJson(root.active, null)
    const packId = active?.active
    if (!packId || !/^p-[a-z0-9]{4,32}$/.test(String(packId))) {
      this.paths = null
      return this
    }
    this.packId = packId
    this.paths = packPaths(stateDir, packId)
    this.pack = readJson(this.paths.pack, { id: packId, name: packId, status: 'idle' })
    this.dead = readJson(this.paths.dead, null)
    this.state = readJson(this.paths.state, null)
    for (const kind of KINDS) {
      this.chains[kind] = this.#readChain(kind)
      this.cards[kind] = headOf(this.chains[kind])
    }
    this.policy = readJson(this.paths.policy, null) ?? createPolicy(this.config, this.now())
    this.tickets = readJson(this.paths.tickets, [])
    this.audit = createAudit({
      dir: this.paths.root,
      now: this.now,
      maxBytes: Number(this.config.auditMaxBytes ?? 2 * 1024 * 1024),
      keep: Number(this.config.auditKeep ?? 5),
      enabled: this.config.auditHashChain !== false,
    })
    this.topics = createTopics({
      file: this.paths.topics,
      now: this.now,
      ttlMs: Number(this.config.topicTtlMs ?? 7 * 24 * 3600 * 1000),
      max: Number(this.config.topicMax ?? 40),
      maxPerEvent: Number(this.config.topicMaxPerEvent ?? 6),
    })
    this.topics.load()
    this.archive = createArchive({
      root: this.#archiveRoot(),
      quotaBytes: Number(this.config.archiveQuotaBytes ?? 120 * 1024 * 1024 * 1024),
      now: this.now,
    })
    this.tokens = createTokenStore({ now: this.now, ttlMinutes: Number(this.config.tokenTtlMinutes ?? 10) })
    this.contract = createContract({
      store: { readJsonl, appendJsonl, readJson, writeJson },
      paths: this.paths,
      audit: this.audit,
      now: this.now,
      tokenStore: this.tokens,
      filePath: {
        events: this.paths.events,
        memories: this.paths.memories,
        cognitions: this.paths.cognitions,
        seals: this.paths.seals,
        changes: this.paths.changes,
      },
      quota: {
        defaultQuota: Number(this.config.retrievalQuota ?? 6),
        maxChars: Number(this.config.retrievalMaxChars ?? 800),
        minScore: Number(this.config.retrievalMinScore ?? 0.15),
        halfLifeDays: Number(this.config.halfLifeDays ?? 30),
      },
    })
    return this
  }

  #readChain(kind) {
    const rows = readJson(this.paths.versions(kind), null)
    if (Array.isArray(rows) && rows.length > 0) return rows
    const single = readJson(this.paths.card(kind), null)
    return single ? [single] : []
  }

  #archiveRoot() {
    const root = String(this.config.archiveRoot ?? '').trim()
    if (root) return root
    return this.paths?.root ? path.join(this.paths.root, 'archive') : path.join(this.stateDir, 'archive')
  }

  // ---------------------------------------------------------------- 状态

  #persistState() {
    if (!this.paths) return
    writeJson(this.paths.state, { ...this.state, savedAt: nowIso(this.now()) })
  }

  #persistCard(kind) {
    const head = this.cards[kind]
    if (!head) return
    writeJson(this.paths.card(kind), head)
    writeJson(this.paths.versions(kind), this.chains[kind])
  }

  #persistPolicy() {
    if (this.paths) writeJson(this.paths.policy, this.policy)
  }

  #persistTickets() {
    if (this.paths) writeJson(this.paths.tickets, this.tickets)
  }

  #audit(record) {
    if (!this.audit) return null
    const row = this.audit.append({
      ...record,
      packId: this.packId ?? null,
      version: LATEST_AUDIT_VERSION,
    })
    return row
  }

  #appendSealed(kind, payload, action) {
    const prev = headOf(this.chains[kind])
    const card = sealCard({
      kind,
      version: (prev?.version ?? 0) + 1,
      prev: prev ? `${kind}-v${prev.version}` : null,
      prevHash: prev ? prev.seal.hash : null,
      payload,
      createdAt: nowIso(this.now()),
    })
    this.chains[kind] = [...this.chains[kind], card]
    this.cards[kind] = card
    this.#persistCard(kind)
    this.#audit({ action, ok: true, kind, version: card.version, hash: card.seal.hash })
    return card
  }

  // ---------------------------------------------------------------- 建卡

  bootstrap({ personaText } = {}) {
    this.load()
    if (!this.paths) return { ok: false, reason: 'no-pack' }
    if (this.cards.memory) return { ok: false, reason: 'already-sealed' }
    const text = String(personaText ?? readText(this.paths.input, '')).trim()
    if (!text) return { ok: false, reason: 'no-persona' }
    const profile = parsePersona(text, this.now())
    if (!personaUsable(profile)) return { ok: false, reason: 'persona-unusable' }

    writeText(this.paths.input, text)
    this.state = {
      schema: SCHEMAS.state,
      initializedAt: nowIso(this.now()),
      personaHash: profile.sourceHash,
      personaChars: profile.rawChars,
      cycles: 0,
      lastTickAt: null,
      lastEventAt: null,
      pending: null,
      firstObservationAt: null,
      lastObservationAt: null,
    }
    this.policy = createPolicy(this.config, this.now())
    this.tickets = []
    this.#persistState()
    this.#persistPolicy()
    this.#persistTickets()

    const memoryPayload = makeMemoryCard({ profile, now: this.now() })
    const memory = this.#appendSealed('memory', memoryPayload, 'bootstrap-memory')
    const personaPayload = makePersonaCard({ profile, card: memoryPayload, now: this.now() })
    this.#appendSealed('persona', personaPayload, 'bootstrap-persona')
    const characterPayload = makeCharacterCard({ profile, card: memoryPayload, now: this.now() })
    this.#appendSealed('character', characterPayload, 'bootstrap-character')

    this.#audit({ action: 'bootstrap', ok: true, personaHash: profile.sourceHash, chars: profile.rawChars })
    this.writeAgents().catch?.(() => {})
    return {
      ok: true,
      packId: this.packId,
      versions: { memory: 1, persona: 1, character: 1 },
      cards: { memory: headOf(this.chains.memory), persona: headOf(this.chains.persona), character: headOf(this.chains.character) },
    }
  }

  // ---------------------------------------------------------------- 事件

  ingestEvent({ source = 'user', text, isOwner = false, at, kind = 'chat', refs = [], confidence = 0.5 } = {}) {
    this.load()
    if (!this.paths) return { ok: false, reason: 'no-pack' }
    if (this.dead) return { ok: false, reason: 'dead-file' }
    const body = String(text ?? '').trim()
    if (!body) return { ok: false, reason: 'empty' }
    const when = nowIso(at ?? this.now())
    const day = dayIndex(when)
    const event = {
      id: `evt_${shortId()}`,
      at: when,
      day,
      stage: 0,
      type: source === 'user' ? 'user' : source,
      source,
      text: body.slice(0, 2000),
      refs: Array.isArray(refs) ? refs.slice(0, 8) : [],
      confidence,
      isOwner: Boolean(isOwner),
      kind,
    }
    appendJsonl(this.paths.events, event)
    this.state.lastEventAt = when
    this.#persistState()
    try {
      this.topics.bump([{ id: event.id, text: event.text, weight: source === 'user' ? 2 : 1 }])
    } catch {
      /* 话题失败不影响主流程 */
    }
    return { ok: true, event }
  }

  observeSessionEvent({ event, sessionId, userText, rawText } = {}) {
    this.load()
    if (!this.paths || !event) return { ok: false, reason: 'no-pack' }
    const type = String(event?.type ?? '')
    const role = type === 'user/message' ? 'user' : type === 'assistant/message' ? 'assistant' : null
    const text = role ? extractMessageText(event, role) : ''
    // ignorable 是 DSH 明确标注「这条不必进上下文」的标记：连事件池都不进
    if (!role || !text || event?.ignorable === true || isFrameworkText(text)) {
      this.#audit({
        action: type || 'session-event',
        ok: true,
        skipped: true,
        session: sessionId ?? null,
        digest: shortDigest(text || JSON.stringify(event?.data ?? {}).slice(0, 120)),
      })
      return { ok: false, reason: 'ignored' }
    }
    this.#audit({
      action: role === 'user' ? 'user' : 'assistant',
      ok: true,
      session: sessionId ?? null,
      digest: shortDigest(text),
      chars: text.length,
    })
    this.archive.append({ packId: this.packId, sessionId: sessionId ?? 'session', at: nowIso(event?.time ?? this.now()), role, text })
    return this.ingestEvent({
      source: role === 'user' ? 'user' : 'assistant',
      text,
      isOwner: role === 'user',
      at: event?.time ?? this.now(),
      kind: 'chat',
    })
  }

  recentEvents(limit = 30) {
    this.load()
    if (!this.paths) return []
    const { rows } = readJsonl(this.paths.events)
    return rows.slice(-limit).reverse()
  }

  // ---------------------------------------------------------------- 分层

  layers() {
    this.load()
    const now = this.now()
    const windowDays = Number(this.config.recentEventDays ?? 3)
    const recentEvents = this.recentEvents(500)
    const cutoff = now - windowDays * 24 * 3600 * 1000
    const L2 = recentEvents
      .filter((row) => Date.parse(row.at) >= cutoff)
      .filter((row) => !(row.source === 'dsh-fish' && isFishNoiseText(row.text)))
      .slice(0, 30)
      .map((row) => {
        const c = clarityOf(row.at, now)
        return { id: row.id, at: row.at, text: row.text, source: row.source, clarity: c.clarity, stage: c.stage, topics: shortTopics(row.text) }
      })
    const payload = this.cards.memory?.payload ?? { longTerm: [] }
    const L1 = (payload.longTerm ?? [])
      .filter((row) => (row.field === 'identity' || row.field === 'value' || row.pinned) && !row.archived)
      .slice(0, 6)
      .map((row) => ({ id: row.id, text: row.text, field: row.field, clarity: clarityOf(row.at, now).clarity, pinned: Boolean(row.pinned) }))
    const used = new Set([...L1.map((r) => r.id), ...L2.map((r) => r.id)])
    const L0 = (payload.longTerm ?? [])
      .filter((row) => !used.has(row.id))
      .sort((a, b) => (b.pinned === true) - (a.pinned === true))
      .slice(0, Number(this.config.indexLimit ?? 40))
      .map((row) => ({ id: row.id, hint: String(row.text ?? '').slice(0, 60), clarity: clarityOf(row.at, now).clarity }))
    return {
      now: nowIso(now),
      L1,
      L2,
      L0,
      stats: {
        L1: { count: L1.length },
        L2: { count: L2.length, days: windowDays },
        L0: { count: L0.length },
        L3: this.archive.stats(),
      },
    }
  }

  promptText() {
    this.load()
    if (!this.paths || !this.cards.memory) return ''
    const budget = Number(this.config.injectMaxChars ?? 6000)
    const layers = this.layers()
    const memory = this.cards.memory.payload
    const persona = this.cards.persona?.payload ?? {}
    const character = this.cards.character?.payload ?? {}
    const values = (persona.values ?? []).map((row) => row.text)
    const traits = (character.traits ?? []).map((row) => row.text)
    const speech = character.speech ?? {}

    const lines = []
    let used = 0
    const push = (line, cap = budget) => {
      if (!line) return false
      if (cap && used + line.length > cap) return false
      lines.push(line)
      used += line.length + 1
      return true
    }
    push('【鱼的记忆 · 封存核心】')
    push(`（记忆 v${this.cards.memory.version} / 人格 v${this.cards.persona?.version ?? 0} / 性格 v${this.cards.character?.version ?? 0}；分层只读，写入走 fish_revise，逐字走 fish_verbatim）`)
    if (persona.identity?.summary) push(`我是：${persona.identity.summary}`)
    if (traits.length > 0) push(`我的性子：${traits.slice(0, 4).join('；')}`)
    if (speech.sentenceLength) {
      push(`我怎么说话：一句约 ${speech.sentenceLength} 字，${speech.punctuation ?? '句尾常常不带标点'}${speech.catchphrases?.length ? `，常说「${speech.catchphrases.slice(0, 4).join('」「')}」` : ''}`)
    }
    if (layers.L1.length > 0) {
      push('L1 · 事实（常驻）', budget * 0.3)
      for (const fact of layers.L1) {
        if (!push(`- ${fact.text}`, budget * 0.3)) break
      }
    }
    if (layers.L2.length > 0) {
      push(`L2 · 近期 ${layers.stats.L2.days} 天（${layers.L2.length} 条）`, budget * 0.65)
      for (const row of layers.L2) {
        const topicText = row.topics?.length ? `（${row.topics.slice(0, 2).join('、')}）` : ''
        if (!push(`- [${String(row.at).slice(5, 16)}] ${row.text}${topicText}`, budget * 0.65)) break
      }
    }
    if (layers.L0.length > 0) {
      push('L0 · 线索（只给提示，要原文用 fish_recall / fish_verbatim）', budget * 0.85)
      for (const row of layers.L0) {
        if (!push(`- ${row.id} ${row.hint}`, budget * 0.85)) break
      }
    }
    const hot = this.topics.overview(8).top
    if (hot.length > 0) push(`热点：${hot.map((row) => `${row.topic}(${row.score})`).join('、')}`)
    const actions = this.#meaningfulActions(3)
    if (actions.length > 0) push(`最近动作：${actions.join('；')}`)
    return lines.join('\n')
  }

  #meaningfulActions(limit = 3) {
    const rows = this.auditTail(40)
    const out = []
    for (const row of rows.slice().reverse()) {
      if (row.skipped) continue
      if (!['user', 'assistant', 'revise', 'cycle', 'read-fish'].includes(String(row.action))) continue
      const text =
        row.action === 'user' ? '用户说 ' + row.digest
          : row.action === 'assistant' ? '我说 ' + row.digest
            : row.action === 'revise' ? '我写了一条观察'
              : row.action === 'read-fish' ? '读了一次大肥鱼'
                : '长了一轮'
      out.push(text)
      if (out.length >= limit) break
    }
    return out
  }

  // ---------------------------------------------------------------- 循环

  evaluate(options = {}) {
    this.load()
    if (!this.paths) return { ok: false, reason: 'no-pack' }
    if (this.dead) return { ok: false, reason: 'dead-file' }
    if (!this.cards.memory) return { ok: false, reason: 'not-initialized' }
    const now = this.now()
    const events = this.recentEvents(200).filter((row) => Date.parse(row.at) >= now - 24 * 3600 * 1000)
    // 日配额按自然日清零：只有同一天才算累计，跨天自动重置
    const today = new Date(now).toISOString().slice(0, 10)
    const observationsToday = this.state?.observationDate === today ? Number(this.state?.observationsToday ?? 0) : 0
    const decision = gate(this.policy, {
      now,
      events,
      lastTickAt: this.state?.lastTickAt ?? null,
      observationsToday,
    })
    if (!decision.accept) {
      this.#audit({ action: 'evaluate', ok: false, reason: decision.reason })
      return { ok: true, accepted: false, reason: decision.reason }
    }
    const existing = (this.tickets ?? []).find((t) => ['open', 'running'].includes(t.status) && sameIds(t.events, events.map((e) => e.id)))
    if (existing) return { ok: true, accepted: true, ticket: existing, reused: true }
    const ticket = openTicket({ id: ticketId(now), now, mandate: decision.mandate, events: events.map((e) => e.id) })
    this.tickets = [...(this.tickets ?? []), ticket]
    this.#persistTickets()
    this.#audit({ action: 'evaluate', ok: true, ticket: ticket.id, strength: decision.mandate.strength, events: ticket.events.length })
    if (this.config.acceptMode === 'manual') return { ok: true, accepted: true, ticket, manual: true }
    const running = startAssignment(ticket, 'executor:fish-memory', now)
    this.tickets = this.tickets.map((t) => (t.id === running.id ? running : t))
    this.state.pending = { ticketId: running.id, at: nowIso(now) }
    this.#persistTickets()
    this.#persistState()
    return { ok: true, accepted: true, ticket: running }
  }

  pendingBrief() {
    this.load()
    const ticket = (this.tickets ?? []).find((t) => t.status === 'running')
    if (!ticket) return null
    const events = (ticket.events ?? []).map((id) => this.recentEvents(500).find((row) => row.id === id)).filter(Boolean)
    const memory = this.cards.memory?.payload ?? { longTerm: [] }
    return {
      ticketId: ticket.id,
      at: ticket.at,
      mandate: ticket.mandate,
      events: events.map((row) => ({ id: row.id, at: row.at, text: String(row.text ?? '').slice(0, 160) })),
      memories: recentMemories(memory, 12, this.now()),
      persona: this.cards.persona?.payload ?? null,
      character: this.cards.character?.payload ?? null,
      instruction: '写一条第一人称观察（以「我」开头，≤100 字），带至少一条真实 evidence（上面 events 或 memories 的 id）。',
    }
  }

  revise({ text, evidence = [], ticketId } = {}) {
    this.load()
    if (!this.paths) return { ok: false, reason: 'no-pack' }
    if (this.dead) return { ok: false, reason: 'dead-file' }
    if (!this.cards.memory) return { ok: false, reason: 'not-initialized' }
    const body = String(text ?? '').trim()
    const maxChars = Number(this.config.observationMaxChars ?? 100)
    if (!body) return { ok: false, reason: 'empty' }
    if (!body.startsWith('我')) return { ok: false, reason: 'not-first-person' }
    if (body.length > maxChars) return { ok: false, reason: 'too-long' }
    const ids = new Set([
      ...this.recentEvents(1000).map((row) => row.id),
      ...((this.cards.memory?.payload?.longTerm ?? []).map((row) => row.id)),
    ])
    const unknown = (Array.isArray(evidence) ? evidence : []).filter((id) => !ids.has(id))
    if (unknown.length > 0) return { ok: false, reason: 'unknown-evidence', unknown }
    if (!Array.isArray(evidence) || evidence.length === 0) return { ok: false, reason: 'no-evidence' }

    const now = this.now()
    const ticket =
      (this.tickets ?? []).find((t) => (ticketId ? t.id === ticketId : t.status === 'running')) ?? null
    const observationId = `obs_${shortId()}`
    appendJsonl(this.paths.memories, {
      id: observationId,
      at: nowIso(now),
      text: body,
      evidence,
      ticketId: ticket?.id ?? null,
      versions: {},
    })

    const memoryPayload = applyDecay(this.cards.memory.payload, {
      now,
      intervalDays: Number(this.config.decayIntervalDays ?? 7),
      archiveAfterDays: Number(this.config.archiveAfterDays ?? 180),
    })
    const withNew = appendLongTerm(memoryPayload, { text: body, at: now, source: 'revise', evidence })
    // 观察同时推进基质与事件记录：否则六维永远停在建卡初始值
    const withEvent = pushEvent(withNew, { id: observationId, at: nowIso(now), source: 'revise', kind: 'observation', text: body, weight: 1 })
    const memory = this.#appendSealed('memory', bumpSubstrate(withEvent, body), 'revise-memory')

    const personaPayload = evolvePersona(this.cards.persona.payload, { text: body, evidence, now })
    const persona = this.#appendSealed('persona', personaPayload, 'revise-persona')
    const characterPayload = evolveCharacter(this.cards.character.payload, { text: body, now })
    const character = this.#appendSealed('character', characterPayload, 'revise-character')

    this.state.cycles = Number(this.state.cycles ?? 0) + 1
    this.state.pending = null
    this.state.lastTickAt = nowIso(now)
    this.state.firstObservationAt = this.state.firstObservationAt ?? nowIso(now)
    this.state.lastObservationAt = nowIso(now)
    const today = new Date(now).toISOString().slice(0, 10)
    this.state.observationsToday = Number(this.state?.observationDate === today ? this.state.observationsToday ?? 0 : 0) + 1
    this.state.observationDate = today
    this.#persistState()

    if (ticket) {
      const reported = reportAssignment({ ...ticket, status: 'running' }, { observationId, versions: { memory: memory.version, persona: persona.version, character: character.version } }, now)
      // 闭环：assignment 收尾 + 工单关闭，否则 evaluate 会一直复用同一批事件
      const endedAssignment = endAssignment(reported, { observationId }, now)
      const ended = endTicket(endedAssignment, 'ok', now)
      this.tickets = this.tickets.map((t) => (t.id === ended.id ? ended : t))
      this.#persistTickets()
    }
    this.#audit({ action: 'revise', ok: true, observationId, evidence: evidence.length })
    this.writeAgents().catch?.(() => {})
    return { ok: true, observationId, versions: { memory: memory.version, persona: persona.version, character: character.version } }
  }

  autoComplete() {
    const brief = this.pendingBrief()
    if (!brief) return { ok: false, reason: 'no-pending' }
    const first = brief.events?.[0]?.text ?? ''
    const text = `我把这段记下了：${String(first).slice(0, 40)}`.slice(0, Number(this.config.observationMaxChars ?? 100))
    const result = this.revise({ text: text.startsWith('我') ? text : `我记下了：${text.slice(0, 40)}`, evidence: [brief.events?.[0]?.id ?? brief.memories?.[0]?.id].filter(Boolean) })
    if (result.ok) return { ok: true, fallback: true, ...result }
    return result
  }

  tick(options = {}) {
    this.load()
    if (!this.paths) return { ok: false, reason: 'no-pack' }
    const now = this.now()
    const interval = Number(this.config.cycleMs ?? 12 * 3600 * 1000)
    const last = Date.parse(this.state?.lastTickAt ?? this.state?.initializedAt ?? '')
    if (!options.force && Number.isFinite(last) && now - last < interval) {
      return { ok: true, skipped: true, nextAt: nowIso(last + interval) }
    }
    const pending = this.state?.pending
    if (pending && now - Date.parse(pending.at) > Number(this.config.autoFallbackMs ?? 15 * 60 * 1000)) {
      const completed = this.autoComplete()
      if (completed.ok) return { ok: true, fallback: true, ...completed }
    }
    const evaluated = this.evaluate()
    if (evaluated.ok && evaluated.accepted && !evaluated.manual) {
      const brief = this.pendingBrief()
      this.state.lastTickAt = nowIso(now)
      this.#persistState()
      return { ok: true, accepted: true, ticket: evaluated.ticket, brief }
    }
    this.state.lastTickAt = nowIso(now)
    this.#persistState()
    return evaluated
  }

  // ---------------------------------------------------------------- 卡操作

  cardVersions(kind) {
    this.load()
    const rows = this.chains[kind] ?? []
    return rows.map((card) => ({ kind: card.kind, version: card.version, createdAt: card.createdAt, hash: card.seal?.hash ?? null }))
  }

  cardAt(kind, version) {
    this.load()
    return (this.chains[kind] ?? []).find((card) => card.version === Number(version)) ?? null
  }

  rollbackCard({ kind, toVersion, reason } = {}) {
    this.load()
    if (this.dead) return { ok: false, reason: 'dead-file' }
    const target = this.cardAt(kind, toVersion)
    if (!target) return { ok: false, reason: 'version-not-found' }
    const check = verifyChain(kind, this.chains[kind])
    if (!check.ok) return { ok: false, reason: 'chain-broken' }
    const card = this.#appendSealed(kind, target.payload, `rollback-${kind}`)
    this.#audit({ action: `rollback-${kind}`, ok: true, toVersion: Number(toVersion), version: card.version, reason: reason ?? null })
    return { ok: true, version: card.version }
  }

  applyChangeToCard({ kind, change, reason } = {}) {
    this.load()
    if (this.dead) return { ok: false, reason: 'dead-file' }
    const head = this.cards[kind]
    if (!head) return { ok: false, reason: 'no-card' }
    const payload = { ...head.payload, ...(change ?? {}) }
    const card = this.#appendSealed(kind, payload, `apply-${kind}`)
    this.#audit({ action: `apply-${kind}`, ok: true, version: card.version, reason: reason ?? null })
    return { ok: true, version: card.version }
  }

  updatePolicy(patch = {}) {
    this.load()
    this.policy = createPolicy({ ...this.config, ...(this.policy?.rules ?? {}), ...patch, version: Number(this.policy?.version ?? 0) + 1 }, this.now())
    this.#persistPolicy()
    return { ok: true, policy: this.policy }
  }

  importLegacyMemories({ records = [] } = {}) {
    this.load()
    if (!this.cards.memory) return { ok: false, reason: 'not-initialized' }
    let payload = this.cards.memory.payload
    let imported = 0
    for (const record of records) {
      const text = String(record?.text ?? record?.title ?? '').trim()
      if (!text) continue
      payload = appendLongTerm(payload, {
        text,
        at: record?.at ?? record?.createdAt ?? nowIso(this.now()),
        source: 'legacy',
        pinned: Boolean(record?.pinned ?? record?.anchor),
        importance: Number(record?.importance ?? 2),
      })
      imported += 1
    }
    if (imported === 0) return { ok: true, imported: 0 }
    const card = this.#appendSealed('memory', payload, 'import-legacy')
    this.#audit({ action: 'import-legacy', ok: true, imported, version: card.version })
    return { ok: true, imported, version: card.version }
  }

  // ---------------------------------------------------------------- 校验

  verify() {
    this.load()
    const chains = {}
    let ok = true
    for (const kind of KINDS) {
      const result = verifyChain(kind, this.chains[kind] ?? [])
      chains[kind] = result
      if (!result.ok) ok = false
    }
    const audit = this.audit?.verify?.() ?? { ok: false, reason: 'no-audit' }
    if (!audit.ok) ok = false
    return { ok, chains, audit, dead: this.dead ?? null, packId: this.packId ?? null }
  }

  // ---------------------------------------------------------------- AGENTS.md

  agentsFile() {
    return String(this.config.agentsFile ?? '').trim() || null
  }

  agentsInfo() {
    this.load()
    const file = this.agentsFile()
    if (!file) return { configured: false, file: null, exists: false, chars: 0, hasBlock: false, preview: '' }
    const block = readBlock(file)
    const layers = this.paths ? this.layers() : { L1: [] }
    const identity = (layers.L1 ?? []).find((fact) => fact.field === 'identity')?.text ?? ''
    return {
      configured: true,
      file,
      exists: fs.existsSync(file),
      hasBlock: Boolean(block),
      chars: block ? block.length : 0,
      preview: renderBlock({
        identity: identity.replace(/^我是[:：]?\s*/, ''),
        values: (layers.L1 ?? []).filter((fact) => fact.field === 'value').map((fact) => fact.text),
        topics: this.topics?.overview(5)?.top ?? [],
        recent: this.#meaningfulActions(3),
        maxChars: Number(this.config.agentsMaxChars ?? 1200),
        now: this.now(),
      }),
    }
  }

  async writeAgents(input = {}) {
    this.load()
    const file = String(input.file ?? this.agentsFile() ?? '').trim()
    if (!file) return { ok: false, reason: 'no-file' }
    const layers = this.paths ? this.layers() : { L1: [] }
    const identity = (layers.L1 ?? []).find((fact) => fact.field === 'identity')?.text ?? ''
    const block = renderBlock({
      identity: identity.replace(/^我是[:：]?\s*/, ''),
      values: (layers.L1 ?? []).filter((fact) => fact.field === 'value').map((fact) => fact.text),
      topics: this.topics?.overview(5)?.top ?? [],
      recent: this.#meaningfulActions(3),
      maxChars: Number(input.maxChars ?? this.config.agentsMaxChars ?? 1200),
      now: this.now(),
    })
    const result = writeBlock({ file, block, now: nowIso(this.now()) })
    if (result.ok) this.#audit({ action: 'agents', ok: true, changed: result.changed, chars: block.length })
    return result
  }

  // ---------------------------------------------------------------- 大肥鱼

  readFishStatus() {
    this.load()
    const file = String(this.config.fishSourceFile ?? '').trim()
    const cursorFile = this.paths?.readFish ?? null
    const cursor = cursorFile ? readJson(cursorFile, {}) : {}
    return {
      enabled: Boolean(file),
      file: file || null,
      source: file ? sourceInfo(file) : { exists: false, size: 0, modifiedAt: null },
      cursor,
      intervalMs: Number(this.config.fishReadIntervalMs ?? 15 * 60 * 1000),
      skipNoise: this.config.fishSkipNoise !== false,
    }
  }

  readFishEvents({ limit } = {}) {
    this.load()
    const file = String(this.config.fishSourceFile ?? '').trim()
    if (!file || !this.paths) return { ok: false, reason: 'source-missing' }
    const result = readFishOnce({
      file,
      cursorFile: this.paths.readFish,
      eventsPath: this.paths.events,
      now: this.now(),
      limit: Number(limit ?? this.config.fishReadLimit ?? 500),
      skipNoise: this.config.fishSkipNoise !== false,
    })
    if (result.ok) {
      this.#audit({ action: 'read-fish', ok: true, read: result.read, imported: result.imported, skipped: result.skipped })
    } else {
      this.#audit({ action: 'read-fish', ok: false, reason: result.reason })
    }
    return result
  }

  // ---------------------------------------------------------------- 检索

  recall({ query = '', limit = 10 } = {}) {
    this.load()
    const payload = this.cards.memory?.payload ?? { longTerm: [] }
    const rows = (payload.longTerm ?? []).filter((row) => !row.archived)
    const hits = rank(rows, query, nowIso(this.now())).slice(0, Math.max(1, Math.min(limit, Number(this.config.recallTop ?? 12))))
    return { ok: true, hits, total: hits.length }
  }

  recallVerbatim({ query = '', limit = 10 } = {}) {
    this.load()
    return { ok: true, hits: this.archive.search(query, { limit, packId: this.packId }) }
  }

  hotTopics(limit = 8) {
    this.load()
    return { ok: true, ...this.topics.overview(limit) }
  }

  auditTail(limit = 20) {
    this.load()
    return this.audit?.tail?.(limit) ?? []
  }

  auditChain() {
    this.load()
    return this.audit?.verify?.() ?? { ok: false, reason: 'no-audit' }
  }

  recordAudit(record) {
    return this.#audit(record)
  }

  persona() {
    this.load()
    if (!this.cards.persona) return { ok: true, summary: '', profile: null }
    return { ok: true, summary: this.cards.persona.payload?.identity?.summary ?? '', payload: this.cards.persona.payload }
  }

  // ---------------------------------------------------------------- 视图

  status() {
    this.load()
    const now = this.now()
    const memory = this.cards.memory?.payload ?? null
    const persona = this.cards.persona?.payload ?? null
    const character = this.cards.character?.payload ?? null
    const pending = this.state?.pending ?? null
    const layers = this.paths ? this.layers() : { stats: { L1: { count: 0 }, L2: { count: 0, days: 0 }, L0: { count: 0 }, L3: { files: 0, bytes: 0 } }, L1: [], L2: [], L0: [] }
    return {
      schema: 'fish-memory/status@2',
      mode: 'read-only',
      now: nowIso(now),
      packId: this.packId ?? null,
      pack: this.pack ? { id: this.pack.id, name: this.pack.name, status: this.pack.status ?? 'idle' } : null,
      persona: {
        summary: persona?.identity?.summary ?? '',
        name: persona?.identity?.name ?? '',
        age: persona?.identity?.age ?? '',
        role: persona?.identity?.role ?? '',
        chars: this.state?.personaChars ?? 0,
      },
      cards: {
        memory: this.#cardInfo('memory'),
        persona: this.#cardInfo('persona'),
        character: this.#cardInfo('character'),
      },
      verified: this.verify().ok,
      dead: this.dead ?? null,
      initialized: Boolean(memory),
      layers: {
        stats: layers.stats,
        L1: layers.L1.length,
        L2: layers.L2.length,
        L0: layers.L0.length,
      },
      cycle: {
        cycles: Number(this.state?.cycles ?? 0),
        lastTickAt: this.state?.lastTickAt ?? null,
        lastEventAt: this.state?.lastEventAt ?? null,
        pending: pending ? { ticketId: pending.ticketId, at: pending.at } : null,
        nextAt: nextTickAt(this.state, this.config, now),
        intervalMs: Number(this.config.cycleMs ?? 0),
        tickets: ticketStats(this.tickets ?? []),
      },
      policy: { version: this.policy?.version ?? 0, hash: this.policy?.hash ?? null, rules: this.policy?.rules ?? null },
      topics: this.topics?.overview(8) ?? { top: [], total: 0 },
      agents: this.agentsInfo(),
      readFish: this.readFishStatus(),
      audit: this.auditChain(),
      memory: memory
        ? {
            stats: memory.totals ?? { memories: 0, events: 0, observations: 0 },
            substrate: SUBSTRATE_DIMS.map((dim) => ({ dim, label: SUBSTRATE_LABEL[dim], value: Number(memory.substrate?.[dim] ?? 0) })),
            recent: recentMemories(memory, 10, now),
            events: (memory.events ?? []).slice(-10).reverse(),
            decay: memory.decay ?? null,
          }
        : null,
      pageOrder: Number(this.config.pageOrder ?? 49),
    }
  }

  #cardInfo(kind) {
    const card = this.cards[kind]
    return card ? { version: card.version, hash: card.seal?.hash ?? null, sealed: Boolean(card.sealed), versionCount: (this.chains[kind] ?? []).length } : null
  }
}

// ------------------------------------------------------------------ 纯函数

const LATEST_AUDIT_VERSION = 1

function defaultStateDir() {
  // DSH_HOME 未设置时，状态目录在 ~/.dsh/fish-memory（不是 ~/fish-memory）
  const home = process.env.DSH_HOME || path.join(process.env.HOME || process.env.USERPROFILE || '.', '.dsh')
  return path.join(home, 'fish-memory')
}

function shortId() {
  return Math.random().toString(36).slice(2, 8) + Date.now().toString(36).slice(-4)
}

function shortDigest(text) {
  const body = String(text ?? '').replace(/\s+/g, ' ').trim()
  return body.length > 40 ? `${body.slice(0, 40)}…` : body
}

function dayIndex(iso) {
  const start = Date.parse('2026-01-01T00:00:00.000Z')
  const at = Date.parse(iso)
  if (!Number.isFinite(at)) return 1
  return Math.max(1, Math.floor((at - start) / (24 * 3600 * 1000)) + 1)
}

function shortTopics(text) {
  try {
    return extractTopics(text, 1).slice(0, 2).map((row) => row.topic)
  } catch {
    return []
  }
}

function isFishNoiseText(text) {
  return /^(sched|browsed|browse[a-z-]*|seen|use|meta|timer|digest|look(ed)?|judged|mat)\s*[:：]/i.test(String(text ?? '').trim())
}

function sameIds(a = [], b = []) {
  if (!a.length || !b.length) return false
  const setA = new Set(a)
  return b.every((id) => setA.has(id))
}

function nextTickAt(state, config, now) {
  const interval = Number(config.cycleMs ?? 0)
  if (interval <= 0) return null
  const last = Date.parse(state?.lastTickAt ?? state?.initializedAt ?? '')
  if (!Number.isFinite(last)) return null
  return nowIso(last + interval)
}

function extractMessageText(event, role) {
  const data = event?.data ?? {}
  const blocks = Array.isArray(data.content) ? data.content : []
  const fromData = blocks.filter((block) => block?.type === 'text' && typeof block.text === 'string').map((block) => block.text).join('')
  if (fromData.trim()) return tidyUserText(fromData)
  if (role === 'assistant') {
    const message = Array.isArray(data.message?.content) ? data.message.content : []
    const fromMessage = message.filter((block) => block?.type === 'text' && typeof block.text === 'string').map((block) => block.text).join('')
    if (fromMessage.trim()) return fromMessage.trim()
    const stream = Array.isArray(data.stream) ? data.stream : []
    const fromStream = stream.map((step) => (Array.isArray(step?.texts) ? step.texts.join('') : '')).join('')
    if (fromStream.trim()) return fromStream.trim()
  }
  return ''
}

const FRAMEWORK_MARKERS = ['<goal_round>', '<system-reminder>', '<available_skills>', 'Current working directory:', 'You are an AI agent powered by']

function isFrameworkText(text) {
  const body = String(text ?? '').trim()
  if (!body) return true
  return FRAMEWORK_MARKERS.some((marker) => body.includes(marker))
}

function tidyUserText(text) {
  let body = String(text ?? '').trim()
  if (isFrameworkText(body)) return ''
  const tail = ['Time sampled while preparing', 'The runtime context names', 'Approval prompts are disabled']
  for (const marker of tail) {
    const index = body.indexOf(marker)
    if (index > 0) body = body.slice(0, index).trim()
  }
  return body
}

function evolvePersona(prev, { text, evidence, now }) {
  if (!prev) return prev
  const values = [...(prev.values ?? [])]
  const key = text.replace(/\s+/g, '').slice(0, 12)
  if (!values.some((row) => row.key === key)) {
    values.push({ key, text, weight: 1, source: 'revise' })
  }
  const cognition = [...(prev.cognition ?? []), { key, text, kind: 'reflection', at: nowIso(now) }]
  const behavior = [...(prev.behavior ?? [])]
  if (behavior.length < 24) behavior.push({ key, text: text.slice(0, 24) })
  return {
    ...prev,
    values: values.slice(-24),
    cognition: cognition.slice(-40),
    behavior: behavior.slice(-24),
    evolution: {
      fromVersion: prev.evolution?.firstVersion ?? 1,
      firstVersion: prev.evolution?.firstVersion ?? 1,
      added: [...(prev.evolution?.added ?? []), key].slice(-20),
      dropped: prev.evolution?.dropped ?? [],
      observationCount: Number(prev?.evolution?.observationCount ?? 0) + 1,
    },
  }
}

function evolveCharacter(prev, { text, now }) {
  if (!prev) return prev
  // 克隆每个 trait：历史卡链里的 payload 不能被原地改（旧版本要永远可回看）
  const traits = (prev.traits ?? []).map((row) => ({ ...row }))
  const emotions = [...(prev.emotions ?? [])]
  const dim = text.match(/[？?]/) ? 'curiosity' : /[！!]/.test(text) ? 'playfulness' : 'warmth'
  const hit = traits.find((row) => row.dim === dim)
  if (hit) hit.strength = Math.min(100, Number(hit.strength ?? 50) + 2)
  if (emotions.length < 16) emotions.push({ key: `${dim}-${traits.length}`, trigger: '对话里的一句', response: text.slice(0, 20), strength: 40 })
  return {
    ...prev,
    traits,
    emotions: emotions.slice(-16),
    evolution: {
      fromVersion: prev.evolution?.firstVersion ?? 1,
      firstVersion: prev.evolution?.firstVersion ?? 1,
      added: [...(prev.evolution?.added ?? []), dim].slice(-20),
      dropped: prev.evolution?.dropped ?? [],
      observationCount: Number(prev?.evolution?.observationCount ?? 0) + 1,
    },
  }
}

function rank(rows, query, at) {
  const words = String(query ?? '')
    .toLowerCase()
    .split(/[\s,，。;；:：]+/)
    .filter(Boolean)
  const scored = rows.map((row) => {
    const text = String(row?.text ?? '')
    let score = 0
    for (const word of words) {
      if (word && text.toLowerCase().includes(word)) score += 1
    }
    const ageDays = Math.max(0, (Date.parse(at) - Date.parse(row?.at ?? '')) / (24 * 3600 * 1000))
    const recency = 1 / (1 + ageDays / 30)
    return { ...row, score: score + recency }
  })
  return scored.sort((a, b) => b.score - a.score)
}
