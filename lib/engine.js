/**
 * DSH-WHALESONG · 引擎
 *
 * 一个状态目录、一次建卡、三张卡。没有包、没有工单、没有定时器：
 * 什么时候建卡由人决定（fish_build），建完就封存，之后只读。
 *
 * 落盘布局：
 *   <stateDir>/state.json
 *   <stateDir>/cards/memory.json | persona.json | character.json       当前 head
 *   <stateDir>/cards/memory.versions.json | …                          整条链（sealed）
 */
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'

import { ensureDir, nowIso, readJson, sha256Hex, writeJson } from './store.js'
import { headOf, makeCard, verifyCard, verifyChain } from './seal.js'
import { loadMaterials, sourceOverview } from './dshfish.js'
import { SUBSTRATE_DIMS, SUBSTRATE_LABEL, parsePersona, personaSummary, personaUsable } from './persona.js'
import { buildCards, clarityOf } from './cards.js'
import { eligibilityFilter } from './eligibility.js'
import { estimatorMeta, fallbackEstimator } from './estimator.js'
import { RELEVANCE_THRESHOLD, relevanceScore } from './relevance.js'
import { confidenceOf, EVIDENCE_KINDS } from './records.js'
import { canEnterIdentity, trustFor } from './trust.js'
import { redactForEgress } from './egress.js'
import { validateWrite } from './write.js'
import { appendLedger, entriesFromCards, readCursor, readLedger, readRecords, replayLedger, writeCursor, writeRecords } from './ledger.js'
import { planIngest } from './ingest.js'
import { appendProposals, applyProposal, listProposals } from './commit.js'
import { ingestTranscripts as ingestTranscriptFiles } from './transcript-ingest.js'
import { readTranscriptTail } from './transcript-ingest.js'
import { injectedRanges } from './transcript.js'
import { readInjectedRanges, recordServedPlan, servedPlanStatus } from './served-plan.js'
import { applyLayerOverheads, buildFittedPlan, resolveBudget } from './plan.js'
import { freezePromptPlan, planIsFresh, planSummary } from './prompt-plan.js'
import { ACCESS_SCHEMA, INDEX_SCHEMA, PREVIEW_MAX, buildIndex, emptyAccess } from './index.js'

const KINDS = ['memory', 'persona', 'character']
const STATE_SCHEMA = 'dsh-whalesong/state@2'
const STATUS_SCHEMA = 'dsh-whalesong/status@2'
const PENDING_SCHEMA = 'dsh-whalesong/pending@1'
const LEGACY_ACCESS_SCHEMAS = new Set([ACCESS_SCHEMA, 'dsh-fish-memory/access@1', 'fish-memory/access@1'])
const LEGACY_PENDING_SCHEMAS = new Set([PENDING_SCHEMA, 'dsh-fish-memory/pending@1', 'fish-memory/pending@1'])

function clampInt(value, min, max, fallback) {
  const number = Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.min(max, Math.max(min, Math.round(number)))
}

function sanitizeOverview(overview = {}) {
  return {
    exists: overview.exists === true,
    diary: overview.diary ?? 0,
    works: overview.works ?? 0,
    files: (Array.isArray(overview.files) ? overview.files : []).map((row) => ({ name: row.name, exists: row.exists === true, bytes: Number(row.bytes) || 0 })),
  }
}

function clampNumber(value, min, max, fallback) {
  const number = Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.min(max, Math.max(min, number))
}

export class FishMemory {
  constructor({ stateDir, config = {}, now = Date.now, estimator = fallbackEstimator() } = {}) {
    this.stateDir = stateDir
    this.config = config ?? {}
    this.now = typeof now === 'function' ? now : () => now
    this.loaded = false
    this.state = null
    this.cards = { memory: null, persona: null, character: null }
    this.chains = { memory: [], persona: [], character: [] }
    this.headFiles = { memory: null, persona: null, character: null }
    this.indexFile = null
    this.indexCache = null
    this.access = null
    this.estimator = estimator ?? fallbackEstimator()
    this.planCache = null
    this.ledgerSummary = null
    this.ledgerRecords = null
    this.ingestSummary = null
  }

  // ---------------------------------------------------------------- 路径与读取

  paths() {
    const root = this.stateDir
    const cards = path.join(root, 'cards')
    return {
      root,
      cards,
      state: path.join(root, 'state.json'),
      pending: path.join(root, 'pending-build.json'),
      index: path.join(root, 'index.json'),
      access: path.join(root, 'access.json'),
      head: (kind) => path.join(cards, `${kind}.json`),
      versions: (kind) => path.join(cards, `${kind}.versions.json`),
    }
  }

  load() {
    if (this.loaded) return this
    this.loaded = true
    const paths = this.paths()
    // 上一次建卡可能写到一半就崩了；先把 pending 里的意图补齐再读。
    this.#recoverPending(paths)
    this.state = readJson(paths.state, null)
    this.indexFile = readJson(paths.index, null)
    const stored = readJson(paths.access, null)
    this.access = stored && LEGACY_ACCESS_SCHEMAS.has(stored.schema) ? stored : emptyAccess()
    const ledgerRecords = readRecords(this.stateDir)
    const ledgerCursor = readCursor(this.stateDir)
    this.ledgerSummary = ledgerRecords ? { schema: ledgerRecords.schema, revision: ledgerRecords.revision, count: ledgerRecords.count, cursor: ledgerCursor ? { ...ledgerCursor, source: 'dsh-fish', files: sanitizeOverview({ files: ledgerCursor.files }).files } : null } : null
    this.ledgerRecords = Array.isArray(ledgerRecords?.records) ? ledgerRecords.records : null
    this.ingestSummary = ledgerCursor?.counts ? { counts: ledgerCursor.counts, at: ledgerCursor.at ?? null } : null
    for (const kind of KINDS) {
      const rows = readJson(paths.versions(kind), null)
      const chain = Array.isArray(rows) ? rows : []
      this.chains[kind] = chain
      const headFile = readJson(paths.head(kind), null)
      this.headFiles[kind] = headFile
      this.cards[kind] = headOf(chain) ?? headFile
    }
    return this
  }

  /**
   * 建卡写一半崩了：`pending-build.json` 里存着整份意图（chains + state）。
   * 下次载入先按意图把 versions / head / state 补齐，再删标记。
   * 写入都是幂等的，重复恢复不会凭空多出版本。
   */
  #recoverPending(paths = this.paths()) {
    let intent = null
    try {
      intent = readJson(paths.pending, null)
    } catch {
      return
    }
    if (!intent || !LEGACY_PENDING_SCHEMAS.has(intent.schema)) return
    try {
      const chainMap = intent.chains ?? {}
      for (const kind of KINDS) {
        const chain = Array.isArray(chainMap[kind]) ? chainMap[kind] : []
        if (chain.length === 0) continue
        writeJson(paths.versions(kind), chain)
        const head = headOf(chain)
        if (head) writeJson(paths.head(kind), head)
      }
      if (intent.state && typeof intent.state === 'object') writeJson(paths.state, intent.state)
      if (intent.index && typeof intent.index === 'object') writeJson(paths.index, intent.index)
      fs.rmSync(paths.pending, { force: true })
    } catch {
      /* 恢复失败就把标记留着，下次载入再试 */
    }
  }

  reload() {
    this.loaded = false
    return this.load()
  }

  initialized() {
    return KINDS.every((kind) => Boolean(this.cards[kind]))
  }

  // ---------------------------------------------------------------- 建卡

  /**
   * 读 dsh-fish → 解析人设 → 三卡 → 封存。
   * 已经建过卡时默认拒绝（要重建就 force，会往链尾追加新版本）。
   */
  build({ force = false } = {}) {
    this.load()
    const now = this.now()
    const fishDir = String(this.config.fishDir ?? '').trim()
    const materials = loadMaterials({ root: fishDir, maxEvents: clampInt(this.config.maxEvents, 50, 5000, 500) })
    if (!materials.ok) {
      return { ok: false, reason: 'no-source', source: sanitizeOverview(materials.overview), hint: '在配置里把 fishDir 指到 dsh-fish 的状态目录' }
    }

    const profile = parsePersona(materials)
    const usable = personaUsable(profile)
    if (!usable.ok) {
      return { ok: false, reason: usable.reason, source: sanitizeOverview(materials.overview), hint: '没读到人设：需要 events.jsonl 里的 seed，或 home/她的身份.md' }
    }

    const previous = {}
    for (const kind of KINDS) previous[kind] = headOf(this.chains[kind])
    const built = KINDS.some((kind) => Boolean(previous[kind]))
    if (built && !force) {
      return {
        ok: false,
        reason: 'already-built',
        hint: '已经建过卡；要重建请用 force=true，会在链尾追加新版本',
        versions: this.#versions(),
      }
    }

    const payloads = buildCards({ profile, materials, now, config: this.config })
    const sealed = {}
    for (const kind of KINDS) {
      const prev = previous[kind]
      sealed[kind] = makeCard({
        kind,
        version: prev ? prev.version + 1 : 1,
        createdAt: now,
        prev: prev ? prev.id ?? `${kind}-v${prev.version}` : undefined,
        payload: payloads[kind],
      })
      this.chains[kind] = [...this.chains[kind], sealed[kind]]
      this.cards[kind] = sealed[kind]
    }

    const paths = this.paths()
    ensureDir(paths.cards)
    const nextState = {
      schema: STATE_SCHEMA,
      fishDir: materials.root,
      builtAt: nowIso(now),
      persona: {
        source: profile.source,
        name: profile.name,
        age: profile.age,
        role: profile.role,
        summary: personaSummary(profile),
        chars: profile.chars,
        hash: sha256Hex(JSON.stringify(profile)),
      },
      counts: materials.counts,
      versions: this.#versions(),
      revision: (Number(this.state?.revision) || 0) + 1,
    }

    // L0 索引：从刚封好的三卡派生，只是投影，不进链。
    const index = buildIndex({
      memory: payloads.memory,
      persona: payloads.persona,
      character: payloads.character,
      builtAt: nextState.builtAt,
      now,
      access: this.#access(),
      weights: this.#weights(),
    })

    // 1) 先把整份意图落成一个原子文件；中途崩了，下次载入能照它补齐。
    const intent = { schema: PENDING_SCHEMA, at: nowIso(now), chains: {}, state: nextState, index }
    for (const kind of KINDS) intent.chains[kind] = this.chains[kind]
    const marked = writeJson(paths.pending, intent)
    if (marked && marked.ok === false) {
      return { ok: false, reason: 'write-failed', where: 'pending', message: String(marked.message ?? '') }
    }

    // 2) 顺序：versions → head → state → index。单文件都是原子替换，崩在中间最多留下 pending。
    const writes = []
    for (const kind of KINDS) {
      writes.push(writeJson(paths.versions(kind), this.chains[kind]))
      writes.push(writeJson(paths.head(kind), sealed[kind]))
      this.headFiles[kind] = sealed[kind]
    }
    writes.push(writeJson(paths.state, nextState))
    writes.push(writeJson(paths.index, index))
    const failed = writes.find((row) => row && row.ok === false)
    if (failed) {
      return {
        ok: false,
        reason: 'write-failed',
        where: 'cards',
        message: String(failed.message ?? ''),
        hint: 'pending-build.json 已留，下次载入会补齐',
      }
    }

    // S7 影子账本：只追加，不改三卡读路径；S8 identityKey 合并与旧 id 别名在重放时保留。
    try {
      const revision = Number(nextState.revision) || 0
      const incomingEntries = entriesFromCards({ memory: { payload: payloads.memory } }, { revision, at: nextState.builtAt })
      const incoming = incomingEntries.map((entry) => entry.record)
      const ingest = planIngest({ incoming, existing: this.ledgerRecords ?? [], now: nextState.builtAt, revision })
      this.ingestSummary = { counts: ingest.counts, at: nextState.builtAt }
      appendProposals(this.stateDir, ingest.entries)
      const entries = incomingEntries
      appendLedger(this.stateDir, entries)
      const replay = readLedger(this.stateDir)
      const records = replay.ok ? replayLedger(replay.entries) : []
      writeRecords(this.stateDir, records, revision)
      this.ledgerRecords = records
      writeCursor(this.stateDir, { source: 'dsh-fish', at: nextState.builtAt, files: sanitizeOverview(materials.overview).files, lastEventId: payloads.memory.events?.at(-1)?.id ?? null, counts: ingest.counts })
      this.ledgerSummary = { schema: 'whalesong/records@1', revision, count: records.length }
    } catch (error) {
      // 账本失败不阻断建卡；S7 完整切换读路径前先保留诊断。
      this.ledgerSummary = { error: String(error?.message ?? error) }
    }

    this.state = nextState
    this.planCache = null
    this.indexFile = index
    this.indexCache = index
    try {
      fs.rmSync(paths.pending, { force: true })
    } catch {
      /* 删不掉也无妨：下次载入会按同一份意图重放一遍 */
    }

    return {
      ok: true,
      built: true,
      versions: this.#versions(),
      persona: this.state.persona,
      counts: materials.counts,
      index: index.counts,
      source: sanitizeOverview(materials.overview),
    }
  }

  #versions() {
    const out = {}
    for (const kind of KINDS) {
      const head = this.cards[kind]
      out[kind] = head ? head.version : 0
    }
    return out
  }

  // ---------------------------------------------------------------- 只读视图

  // ---------------------------------------------------------------- 分层

  #access() {
    if (!this.access || !LEGACY_ACCESS_SCHEMAS.has(this.access.schema) || typeof this.access.items !== 'object') {
      this.access = emptyAccess()
    }
    return this.access
  }

  #weights() {
    return {
      halfLifeDays: clampInt(this.config.weightHalfLifeDays, 1, 365, 30),
      reinforceGain: clampNumber(this.config.reinforceGain, 0, 2, 0.25),
      pinnedBoost: clampNumber(this.config.pinnedBoost, 0, 3, 0.5),
    }
  }

  /** 把一次 recall 的命中记进 access.json；只有命中才加分，没命中的自然半衰。 */
  #touch(ids, at) {
    if (ids.length === 0) return
    const ledger = this.#access()
    ledger.schema = ACCESS_SCHEMA
    for (const id of ids) {
      const row = ledger.items[id] ?? { hits: 0, first: at }
      row.hits = Math.min(50, Number(row.hits ?? 0) + 1)
      row.last = at
      ledger.items[id] = row
    }
    ledger.updatedAt = at
    writeJson(this.paths().access, ledger)
  }

  /**
   * L0 索引：每次都按当前 cards + access 现算，weight 才能随时间和命中变化。
   * 35 条的量级，不值得缓存；index.json 只是 build 时的快照，供外部查看。
   */
  #index() {
    return buildIndex({
      memory: this.cards.memory?.payload ?? {},
      persona: this.cards.persona?.payload ?? {},
      character: this.cards.character?.payload ?? {},
      builtAt: this.state?.builtAt ?? null,
      now: this.now(),
      access: this.#access(),
      weights: this.#weights(),
    })
  }

  /** 四层各自有多少东西——给 status 和页面用，不暴露正文。 */
  #layers() {
    const index = this.#index()
    const memory = this.cards.memory?.payload ?? {}
    const events = memory.events ?? []
    const counts = this.state?.counts ?? {}
    const versions = KINDS.reduce((sum, kind) => sum + (this.chains[kind]?.length ?? 0), 0)
    return {
      L0: {
        name: 'INDEX',
        items: index.counts?.items ?? index.items.length,
        pinned: index.counts?.pinned ?? 0,
        previewChars: index.previewChars ?? PREVIEW_MAX,
        builtAt: index.builtAt ?? null,
      },
      L1: {
        name: 'FACTS',
        longTerm: (memory.longTerm ?? []).length,
        values: (this.cards.persona?.payload?.values ?? []).length,
        traits: (this.cards.character?.payload?.traits ?? []).length,
      },
      L2: {
        name: 'EVENTS',
        window: events.length,
        cap: clampInt(this.config.maxEvents, 50, 5000, 500),
      },
      L3: {
        name: 'ARCHIVE',
        rawEvents: counts.events ?? null,
        versions,
        source: this.state?.fishDir ?? String(this.config.fishDir ?? ''),
      },
    }
  }

  /** 权重/强化/遗忘的摘要——给 status 与页面看，不暴露整条索引。 */
  #weightStatus() {
    const index = this.#index()
    const weights = this.#weights()
    const minWeight = clampNumber(this.config.injectMinWeight, 0, 3, 0)
    return {
      config: { ...weights, minWeight },
      items: index.items.length,
      hits: index.counts.hits,
      touched: index.counts.touched,
      belowMin: index.items.filter((row) => !row.pinned && row.weight < minWeight).length,
      top: index.items.slice(0, 5).map((row) => ({
        id: row.id,
        weight: row.weight,
        hits: row.hits,
        lastAccess: row.lastAccess,
        text: row.text,
        pinned: row.pinned,
      })),
    }
  }

  /** 硬资格过滤摘要：不进提示的记录和原因码。 */
  #eligibility() {
    const memory = this.cards.memory?.payload ?? {}
    const now = this.now()
    const memories = eligibilityFilter(memory.longTerm ?? [], { now })
    const events = eligibilityFilter(memory.events ?? [], { now })
    return {
      memory: { kept: memories.kept.length, excluded: memories.excluded.length, byReason: memories.byReason },
      events: { kept: events.kept.length, excluded: events.excluded.length, byReason: events.byReason },
    }
  }

  sections() {
    this.load()
    const memory = this.cards.memory?.payload ?? {}
    const persona = this.cards.persona?.payload ?? {}
    const character = this.cards.character?.payload ?? {}
    return {
      memory: {
        longTerm: memory.longTerm?.length ?? 0,
        decay: memory.decay ? 'ok' : 'missing',
        events: memory.events?.length ?? 0,
        substrate: memory.substrate ? 'ok' : 'missing',
      },
      persona: {
        identity: persona.identity ? 'ok' : 'missing',
        values: persona.values?.length ?? 0,
        cognition: persona.cognition?.length ?? 0,
        behavior: persona.behavior?.length ?? 0,
      },
      character: {
        traits: character.traits?.length ?? 0,
        emotions: character.emotions?.length ?? 0,
        speech: character.speech ? 'ok' : 'missing',
        decisions: character.decisions?.length ?? 0,
      },
    }
  }

  status() {
    this.load()
    const verified = this.verify()
    const fishDir = String(this.config.fishDir ?? '').trim() || this.state?.fishDir || ''
    const substrate = this.cards.memory?.payload?.substrate ?? {}
    return {
      ok: true,
      schema: STATUS_SCHEMA,
      initialized: this.initialized(),
      stateDir: redactForEgress(this.stateDir),
      fish: {
        root: 'dsh-fish',
        ...sanitizeOverview(sourceOverview(fishDir)),
      },
      cards: Object.fromEntries(
        KINDS.map((kind) => {
          const head = this.cards[kind]
          return [
            kind,
            head
              ? { version: head.version, hash: null, sealed: false, versionCount: this.chains[kind].length }
              : null,
          ]
        }),
      ),
      verified: verified.ok,
      verify: verified.chains,
      sections: this.sections(),
      eligibility: this.#eligibility(),
      estimator: estimatorMeta(this.estimator),
      egress: { optIn: this.config.egressOptIn === true, policy: 'default_deny', version: 'whalesong-egress/1' },
      plan: planSummary(this.planCache?.plan ?? null),
      ledger: this.ledgerSummary,
      ingest: this.ingestSummary,
      proposals: listProposals(this.stateDir).length,
      servedPlan: servedPlanStatus(this.stateDir),
      layers: this.#layers(),
      weights: this.#weightStatus(),
      substrate: SUBSTRATE_DIMS.map((dim) => ({ dim, label: SUBSTRATE_LABEL[dim], value: substrate[dim] ?? null })),
      persona: this.state?.persona ?? null,
      counts: this.state?.counts ?? null,
      builtAt: this.state?.builtAt ?? null,
    }
  }

  verify() {
    this.load()
    const chains = {}
    let ok = true
    for (const kind of KINDS) {
      const result =
        this.chains[kind].length > 0 ? verifyChain(kind, this.chains[kind]) : { ok: false, reason: 'chain-empty' }
      chains[kind] = result
      if (!result.ok) ok = false
    }
    // head 是视图文件：存在但与链尾版本/内容对不上，也当场报出来（删掉不算，能按链重建）。
    for (const kind of KINDS) {
      if (!chains[kind].ok) continue
      const head = this.headFiles?.[kind]
      if (!head) continue
      const last = this.chains[kind].at(-1)
      const headOk = verifyCard(head).ok
      const samePayload = Boolean(last) && JSON.stringify(head?.payload) === JSON.stringify(last?.payload)
      if (!headOk || !last || head.version !== last.version || !samePayload) {
        chains[kind] = {
          ok: false,
          reason: 'head-mismatch',
          expected: last?.version ?? null,
          actual: head?.version ?? null,
        }
        ok = false
      }
    }
    return { ok, chains }
  }

  listProposals() {
    this.load()
    return { ok: true, proposals: listProposals(this.stateDir) }
  }

  confirmProposal(proposalId, { action = 'confirm' } = {}) {
    this.load()
    const result = applyProposal(this.stateDir, String(proposalId ?? ''), { action, at: nowIso(this.now()) })
    if (result.ok) {
      this.ledgerRecords = result.records ?? this.ledgerRecords
      this.ledgerSummary = { schema: 'whalesong/records@1', revision: result.revision, count: this.ledgerRecords?.length ?? 0 }
      this.planCache = null
    }
    return result
  }

  /** v4.3 §13.5.5：按需 tail；只在 transcript.enabled=true 时开放，本地 owner。 */
  tailTranscript({ sessionId, timeline = null, limit = 20, maxChars = 4000, includeEcho = false, clientKind = 'local' } = {}) {
    this.load()
    if (this.config.transcript?.enabled !== true) return { ok: false, reason: 'transcript_disabled' }
    const root = String(this.config.transcript?.sessionsRoot ?? '').trim() || path.join(os.homedir(), '.dsh', 'sessions')
    return readTranscriptTail({
      sessionsRoot: root,
      stateDir: this.stateDir,
      sessionId: String(sessionId ?? ''),
      timeline,
      limit,
      maxChars,
      includeEcho,
      clientKind,
      at: nowIso(this.now()),
    })
  }

  /** v4.3 P2.5：只读影子摄入；默认关闭，只有 transcript.enabled=true 才跑。 */
  ingestTranscripts({ echoRanges = null } = {}) {
    this.load()
    if (this.config.transcript?.enabled !== true) return { ok: false, reason: 'transcript_disabled' }
    const root = String(this.config.transcript?.sessionsRoot ?? '').trim() || path.join(os.homedir(), '.dsh', 'sessions')
    const persisted = readInjectedRanges(this.stateDir)
    const plan = this.currentPlan()
    const ranges = Array.isArray(echoRanges) && echoRanges.length > 0
      ? echoRanges
      : (persisted.length > 0 ? persisted : (plan?.layers ?? []).filter((layer) => layer.text).map((layer) => injectedRanges(layer.text, layer.id)))
    return ingestTranscriptFiles({
      sessionsRoot: root,
      stateDir: this.stateDir,
      echoRanges: ranges,
      includeAssistant: this.config.transcript?.includeAssistant !== false,
      limitSessions: clampInt(this.config.transcript?.limitSessions, 1, 500, 50),
      now: nowIso(this.now()),
    })
  }

  /** 只读暴露当前冻结计划；页面/测试用它验证预览与注入同源。 */
  currentPlan(runtime = {}) {
    this.load()
    if (!this.initialized()) return null
    if (!this.verify().ok) return null
    return this.#currentPlan(runtime)
  }

  /** 给页面用的「下一轮真正会注入的原文」。与 promptText() 共用同一份缓存计划。 */
  promptInfo(runtime = {}) {
    this.load()
    const initialized = this.initialized()
    const verified = initialized ? this.verify().ok : false
    let plan = null
    if (initialized && verified) plan = this.#currentPlan(runtime)
    const text = plan && plan.status !== 'failed' ? plan.injectedText : ''
    return {
      ok: true,
      initialized,
      verified,
      budget: plan?.budget?.effectiveTokens ?? clampInt(this.config.promptBudgetTokens, 1000, 40000, 5500),
      length: text.length,
      lines: text ? text.split('\n').length : 0,
      emptyReason: text
        ? null
        : !initialized
          ? 'not-built'
          : !verified
            ? 'chain-broken'
            : plan?.status === 'failed'
              ? plan.validation.reasonCodes[0] ?? 'plan-failed'
              : 'empty',
      text,
      estimator: estimatorMeta(this.estimator),
      plan: planSummary(plan),
    }
  }

  /** 原样读卡（给工具/测试；注入走 promptText）。 */
  readCards() {
    this.load()
    return { memory: this.cards.memory, persona: this.cards.persona, character: this.cards.character }
  }

  /**
   * 写入入口（设计 v2 §5/§6）：默认只校验；apply=true 只进 pending 队列，不直接改卡。
   */
  writeCandidate({ text = '', kind = 'memory', originKind = 'user_event', evidenceKind = 'user_explicit', audience = 'private', sharePolicy = 'owner_private', conversation = null, apply = false } = {}) {
    this.load()
    if (!this.initialized() || !this.verify().ok) return { ok: false, status: 'rejected', reason: 'not_ready' }
    const memory = this.cards.memory?.payload ?? {}
    const existing = [...(memory.longTerm ?? []), ...(memory.events ?? [])]
    const scope = { profile: 'default', owner: 'main', conversation: conversation ?? null, sharePolicy }
    const evidence = [{ sourceId: 'memory_write:' + kind, kind: EVIDENCE_KINDS.includes(evidenceKind) ? evidenceKind : 'user_implicit', at: nowIso() }]
    const record = { kind, text, scope, evidence, confidence: confidenceOf(evidence.map((row) => row.kind)), origin: { kind: originKind, pluginId: null, artifactKind: null } }
    record.trustTier = trustFor(originKind, evidence.map((row) => row.kind))
    const recentInjected = this.planCache?.plan?.injectedText ? [this.planCache.plan.injectedText] : []
    const result = validateWrite({
      record,
      existing,
      recentInjected,
      request: { audience, conversation },
    })
    if (!result.ok || !apply) return result
    const dir = path.join(this.stateDir, 'pending')
    ensureDir(dir)
    const id = 'pending-' + sha256Hex(result.fingerprint).replace(/^sha256:/, '').slice(0, 16)
    const entry = { id, createdAt: nowIso(), status: 'candidate', ...result.record, text: result.record.text }
    fs.appendFileSync(path.join(dir, 'pending.jsonl'), JSON.stringify(entry) + '\n', 'utf8')
    return { ...result, pending: { id, status: 'candidate' } }
  }

  /**
   * 按 id 回查原文（设计 v2 §13）。accepts mem_… / evt_… 及卡内原始 id。
   * 越权/不存在统一 not_found，不泄漏存在性；只回当前合格记录。
   */
  recallById(id) {
    this.load()
    if (!this.initialized() || !this.verify().ok) return { ok: false, reason: 'not_found' }
    const wanted = String(id ?? '').trim()
    if (!wanted) return { ok: false, reason: 'not_found' }
    const memory = this.#memoryRows()
    const request = { profile: 'default', owner: 'main', conversation: null, audience: 'private' }
    const memories = eligibilityFilter(memory.longTerm, { now: this.now(), scope: request }).kept
    const events = eligibilityFilter(memory.events, { now: this.now(), scope: request }).kept
    const rows = [...memories, ...events]
    for (const row of rows) {
      const recordId = String(row.id ?? '')
      const aliases = new Set([recordId])
      if (recordId.startsWith('mem-')) aliases.add('mem_' + recordId.slice(4))
      if (recordId.startsWith('fish:ev_')) aliases.add('evt_' + recordId.slice(8))
      else if (recordId.startsWith('fish:')) aliases.add('evt_' + recordId.slice(5))
      if (recordId.startsWith('ev_')) aliases.add('evt_' + recordId)
      if (!aliases.has(wanted)) continue
      const scope = row.scope && typeof row.scope === 'object' ? row.scope : null

      return {
        ok: true,
        found: true,
        id: recordId,
        kind: row.kind ?? null,
        title: row.title ?? null,
        text: String(row.text ?? ''),
        at: row.at ?? null,
        confidence: row.confidence ?? null,
        trustTier: row.trustTier ?? null,
        evidence: Array.isArray(row.evidence) ? row.evidence : [],
        origin: row.origin ?? null,
        scope,
        validFrom: row.validFrom ?? null,
        validUntil: row.validUntil ?? null,
        relations: row.relations ?? null,
        resultOrigin: 'tool_result',
      }
    }
    return { ok: false, reason: 'not_found' }
  }

  /** 字面检索：中文 bigram + ASCII 词；只翻长期记忆与近期事件，不翻索引文件。 */
  recall({ query = '', limit = 6, request = null } = {}) {
    this.load()
    const words = tokenize(query)
    if (words.length === 0) return { ok: true, total: 0, hits: [] }
    const scope = request ?? { profile: 'default', owner: 'main', conversation: null, audience: 'private' }
    const memory = this.#memoryRows()
    const eligible = eligibilityFilter([...memory.longTerm, ...memory.events], { now: this.now(), scope }).kept
    const pool = eligible.map((row) => ({ id: row.id, text: row.text, source: row.source, at: row.at, pinned: Boolean(row.pinned) }))

    const hits = []
    for (const row of pool) {
      const text = String(row.text ?? '')
      let score = 0
      for (const word of words) {
        let index = text.indexOf(word)
        while (index >= 0) {
          score += word.length >= 2 && /[\u4e00-\u9fff]/.test(word) ? 1 : 2
          index = text.indexOf(word, index + word.length)
        }
      }
      if (score <= 0) continue
      hits.push({ ...row, text: text.slice(0, 240), score })
    }
    hits.sort((a, b) => b.score - a.score || (a.pinned === b.pinned ? 0 : a.pinned ? -1 : 1))
    const max = clampInt(limit, 1, 20, 6)
    const top = hits.slice(0, max)
    // 命中即强化：写进 access.json，下一轮索引权重就高一点（事件 id 也记，留给以后）。
    this.#touch(top.map((row) => row.id), nowIso(this.now()))
    this.planCache = null
    const weights = new Map(this.#index().items.map((row) => [row.id, row.weight]))
    return {
      ok: true,
      total: hits.length,
      hits: top.map((row) => ({ ...row, weight: weights.get(row.id) ?? null })),
    }
  }

  // ---------------------------------------------------------------- 注入

  #revision() {
    const direct = Number(this.state?.revision)
    if (Number.isFinite(direct) && direct > 0) return direct
    return Number(this.state?.versions?.memory) || 0
  }

  #memoryRows() {
    if (Array.isArray(this.ledgerRecords) && this.ledgerRecords.length > 0) {
      return {
        longTerm: this.ledgerRecords.filter((row) => row.kind !== 'event'),
        events: this.ledgerRecords.filter((row) => row.kind === 'event'),
      }
    }
    const memory = this.cards.memory?.payload ?? {}
    return { longTerm: memory.longTerm ?? [], events: memory.events ?? [] }
  }

  #planCandidates(memory, persona, character, eligibleMemories, eligibleEvents, taskText = '') {
    const identity = eligibleMemories
      .filter((row) => row.kind === 'identity' && canEnterIdentity(row))
      .map((row) => ({
        id: 'identity:' + row.id,
        text: String(row.text ?? ''),
        at: row.at ?? null,
        updatedAt: row.updatedAt ?? row.at ?? null,
        confidence: Number(row.confidence) || 0,
        score: row.hardBoundary ? 100 : 0,
        validUntil: row.validUntil ?? null,
      }))

    const relevant = []
    const relevantIds = new Set()
    if (taskText) {
      for (const row of eligibleMemories.filter((item) => item.kind === 'memory')) {
        const score = relevanceScore(String(row.text ?? '') + ' ' + String(row.title ?? ''), taskText)
        if (score < RELEVANCE_THRESHOLD) continue
        relevant.push({ id: 'relevant:' + row.id, text: String(row.text ?? ''), at: row.at ?? null, updatedAt: row.at ?? null, confidence: Number(row.confidence) || 0.5, score, validUntil: row.validUntil ?? null })
        relevantIds.add(row.id)
      }
    }

    const stampOf = (value) => {
      const date = new Date(value)
      if (!Number.isNaN(date.getTime())) return date.toISOString().slice(5, 16).replace('T', ' ')
      return String(value ?? '').slice(5, 16).replace('T', ' ')
    }
    const dateOf = (value) => {
      const date = new Date(value)
      if (!Number.isNaN(date.getTime())) return date.toISOString().slice(0, 10)
      return String(value ?? '').slice(0, 10)
    }
    const recent = eligibleEvents
      .slice()
      .sort((a, b) => (Date.parse(String(b.at ?? '')) || 0) - (Date.parse(String(a.at ?? '')) || 0))
      .slice(0, 12)
      .map((row) => ({
      id: 'event:' + row.id,
      text: '- [' + stampOf(row.at) + '] ' + String(row.text ?? '').replace(/\s+/g, ' ').slice(0, 160),
      at: row.at ?? null,
      updatedAt: row.at ?? null,
      confidence: 0.5,
      score: taskText ? relevanceScore(String(row.text ?? ''), taskText) : 0,
      validUntil: row.validUntil ?? null,
    }))

    const index = eligibleMemories.filter((row) => row.kind !== 'identity').map((row) => {
      const date = dateOf(row.at)
      const title = row.title || String(row.text ?? '').slice(0, 40)
      return {
        id: 'index:' + row.id,
        text: '[' + row.id + '] ' + title + (date ? '（' + date + '，' + (row.kind ?? 'memory') + '）' : ''),
        at: row.at ?? null,
        updatedAt: row.at ?? null,
        confidence: Number.isFinite(Number(row.confidence)) ? Number(row.confidence) : 0.5,
        score: 0,
        validUntil: row.validUntil ?? null,
      }
    })
    if (index.length > 0) {
      index.push({ id: 'index:hint', text: '（原文用 fish_recall；L3 档案不注入）', at: null, updatedAt: null, confidence: 1, score: -1, validUntil: null })
    }
    return { identity, relevant, recent, index }
  }

  #buildPlan(now, runtime = {}) {
    const revision = this.#revision()
    const estimator = estimatorMeta(this.estimator)
    const failed = (reasonCodes, checks, budgetInfo) => {
      return freezePromptPlan({
        plan: { policyVersion: 'memory-prompt-v6', layers: [], injectedText: '' },
        revision,
        estimator,
        now,
        status: 'failed',
        budget: budgetInfo,
        validation: { status: 'failed', checks, reasonCodes },
      })
    }
    this.load()
    if (!this.initialized()) return failed(['not-built'], ['not_initialized'], {})
    if (!this.verify().ok) return failed(['chain-broken'], ['verify_failed'], {})

    const memoryRows = this.#memoryRows()
    const persona = this.cards.persona?.payload ?? {}
    const character = this.cards.character?.payload ?? {}
    const request = { profile: 'default', owner: 'main', conversation: runtime.conversation ?? null, audience: runtime.audience === 'group' ? 'group' : 'private' }
    const eligibleMemories = eligibilityFilter(memoryRows.longTerm, { now, scope: request }).kept
    const eligibleEvents = eligibilityFilter(memoryRows.events, { now, scope: request }).kept
    const taskText = String(runtime.taskText ?? '').slice(0, 2000)
    const measuredWindow = Number(runtime.contextWindow)
    const pressure = Number(runtime.pressureTokens)
    const configuredWindow = this.config.hostContextWindow == null ? null : Number(this.config.hostContextWindow)
    let hostWindow = Number.isFinite(measuredWindow) && measuredWindow > 0 ? measuredWindow : configuredWindow
    if (hostWindow != null && Number.isFinite(pressure) && pressure > 0) hostWindow = Math.max(0, hostWindow - pressure)
    const resolved = resolveBudget({
      budgetTokens: this.config.promptBudgetTokens,
      hostWindow,
      overheadTokens: this.config.hostOverheadTokens ?? 0,
    })
    const budgetInfo = {
      configTokens: resolved.configTokens,
      effectiveTokens: resolved.effectiveTokens,
      overheadTokens: resolved.overheadTokens,
      reserveTokens: resolved.reserveTokens,
      minTokens: resolved.minTokens,
      hostWindow: resolved.hostWindow,
    }
    if (!resolved.ok) return failed([resolved.reason], ['budget_resolve_failed'], budgetInfo)

    const budget = applyLayerOverheads(resolved.budget, this.estimator)
    const candidates = this.#planCandidates(memoryRows, persona, character, eligibleMemories, eligibleEvents, taskText)
    let fitted = buildFittedPlan({ budget, candidates, estimator: this.estimator })
    const selectedRelevant = new Set((fitted.plan?.layers ?? []).find((layer) => layer.id === 'relevant')?.selectedIds ?? [])
    if (selectedRelevant.size > 0 && Array.isArray(candidates.index)) {
      const blocked = new Set([...selectedRelevant].map((id) => String(id).replace(/^relevant:/, '')))
      candidates.index = candidates.index.filter((row) => !blocked.has(String(row.id).replace(/^index:/, '')))
      fitted = buildFittedPlan({ budget, candidates, estimator: this.estimator })
    }
    const fullPlan = fitted.plan ?? { policyVersion: 'memory-prompt-v6', layers: [], injectedText: '' }
    const known = new Map()
    for (const rows of Object.values(candidates)) {
      for (const row of rows) known.set(row.id, row)
    }
    const validUntil = []
    for (const layer of fullPlan.layers) {
      for (const id of layer.selectedIds) {
        const row = known.get(id)
        if (row && row.validUntil) validUntil.push(row.validUntil)
      }
    }
    const status = fitted.ok ? (fitted.validation.status === 'passed' ? 'ready' : 'warning') : 'failed'
    return freezePromptPlan({
      plan: fullPlan,
      revision,
      estimator,
      now,
      status,
      budget: budgetInfo,
      validation: fitted.validation,
      validUntil,
    })
  }

  #currentPlan(runtime = {}) {
    this.load()
    const revision = this.#revision()
    const now = this.now()
    const runtimeKey = JSON.stringify({ taskText: String(runtime.taskText ?? ''), contextWindow: runtime.contextWindow ?? null, pressureTokens: runtime.pressureTokens ?? null })
    const explicit = runtime && (runtime.taskText !== undefined || runtime.contextWindow != null || runtime.pressureTokens != null)
    // 无参预览优先复用最后一份运行时计划，避免预览与注入不是同一份。
    if (!explicit && this.planCache && planIsFresh(this.planCache.plan, { revision, now })) return this.planCache.plan
    if (this.planCache && this.planCache.runtimeKey === runtimeKey && planIsFresh(this.planCache.plan, { revision, now })) return this.planCache.plan
    const plan = this.#buildPlan(now, runtime)
    if (plan.status !== 'failed') recordServedPlan({ stateDir: this.stateDir, plan, at: nowIso(now), clientId: 'local' })
    this.planCache = { plan, runtimeKey }
    return plan
  }

  promptText(runtime = {}) {
    this.load()
    if (!this.initialized()) return ''
    if (!this.verify().ok) return ''
    const plan = this.#currentPlan(runtime)
    return plan.status === 'failed' ? '' : plan.injectedText
  }
}

/** 中文按二字切、ASCII 词按整词；查询里的标点不参与。 */
export function tokenize(query) {
  const text = String(query ?? '').toLowerCase()
  const words = new Set()
  for (const match of text.matchAll(/[a-z0-9_]{2,}/g)) words.add(match[0])
  for (const run of text.match(/[\u4e00-\u9fff]+/g) ?? []) {
    for (let index = 0; index + 2 <= run.length; index += 1) words.add(run.slice(index, index + 2))
  }
  return [...words]
}

export { clarityOf }
