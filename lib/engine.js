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

import { ensureDir, nowIso, readJson, sha256Hex, writeJson } from './store.js'
import { headOf, makeCard, verifyCard, verifyChain } from './seal.js'
import { loadMaterials, sourceOverview } from './dshfish.js'
import { SUBSTRATE_DIMS, SUBSTRATE_LABEL, parsePersona, personaSummary, personaUsable } from './persona.js'
import { buildCards, clarityOf } from './cards.js'
import { eligibilityFilter } from './eligibility.js'
import { estimatorMeta, fallbackEstimator } from './estimator.js'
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
      return { ok: false, reason: 'no-source', source: materials.overview, hint: '在配置里把 fishDir 指到 dsh-fish 的状态目录' }
    }

    const profile = parsePersona(materials)
    const usable = personaUsable(profile)
    if (!usable.ok) {
      return { ok: false, reason: usable.reason, source: materials.overview, hint: '没读到人设：需要 events.jsonl 里的 seed，或 home/她的身份.md' }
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

    this.state = nextState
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
      source: materials.overview,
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
      stateDir: this.stateDir,
      fish: {
        root: fishDir,
        ...sourceOverview(fishDir),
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

  /** 给页面用的「下一轮真正会注入的原文」。跟 promptText() 同一份，不另算。 */
  promptInfo() {
    this.load()
    const initialized = this.initialized()
    const verified = initialized ? this.verify().ok : false
    const text = this.promptText()
    return {
      ok: true,
      initialized,
      verified,
      budget: clampInt(this.config.injectMaxChars, 800, 40000, 6000),
      length: text.length,
      lines: text ? text.split('\n').length : 0,
      emptyReason: text ? null : !initialized ? 'not-built' : !verified ? 'chain-broken' : 'empty',
      text,
    }
  }

  /** 原样读卡（给工具/测试；注入走 promptText）。 */
  readCards() {
    this.load()
    return { memory: this.cards.memory, persona: this.cards.persona, character: this.cards.character }
  }

  /** 字面检索：中文 bigram + ASCII 词；只翻长期记忆与近期事件，不翻索引文件。 */
  recall({ query = '', limit = 6 } = {}) {
    this.load()
    const words = tokenize(query)
    if (words.length === 0) return { ok: true, total: 0, hits: [] }
    const pool = []
    const longTerm = this.cards.memory?.payload?.longTerm ?? []
    for (const row of longTerm) pool.push({ id: row.id, text: row.text, source: row.source, at: row.at, pinned: Boolean(row.pinned) })
    for (const row of this.cards.memory?.payload?.events ?? []) pool.push({ id: row.id, text: row.text, source: `fish:${row.kind}`, at: row.at, pinned: false })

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
    const weights = new Map(this.#index().items.map((row) => [row.id, row.weight]))
    return {
      ok: true,
      total: hits.length,
      hits: top.map((row) => ({ ...row, weight: weights.get(row.id) ?? null })),
    }
  }

  // ---------------------------------------------------------------- 注入

  /**
   * 每轮注入。顺序：身份/价值 → 口癖 → L1 钉住事实 → L0 索引 → L2 近期 → 线索行。
   * 预算不够时按这个顺序砍：L2 事件 → L0 索引 → L1 事实 → 价值 → 口癖。
   * （SURFCORE 的坑 #70：新加的小节必须回答「谁先被砍」。）
   */
  promptText() {
    this.load()
    if (!this.initialized()) return ''
    // 手改过就不注入：封存链一断，这三张卡就不再代表「封存过的人格」。
    if (!this.verify().ok) return ''
    const budget = clampInt(this.config.injectMaxChars, 800, 40000, 6000)
    const memory = this.cards.memory?.payload ?? {}
    const persona = this.cards.persona?.payload ?? {}
    const character = this.cards.character?.payload ?? {}
    const lines = []
    let used = 0
    const put = (line, cap = budget) => {
      if (!line) return false
      if (used + line.length > cap) return false
      lines.push(line)
      used += line.length + 1
      return true
    }

    const versions = KINDS.map((kind) => this.cards[kind]?.version ?? 0)
    put('【DSH-WHALESONG · 记忆核心】')
    put(`（记忆 v${versions[0]} / 人格 v${versions[1]} / 性格 v${versions[2]}；只读，重建走 fish_build）`)
    const identity = persona.identity ?? {}
    const summary = identity.summary || [identity.age, identity.role].filter(Boolean).join('，')
    if (summary) put(`我是：${summary}`)
    const values = (persona.values ?? []).map((row) => String(row.text ?? '').slice(0, 100)).filter(Boolean)
    if (values.length > 0) put(`我在意：${values.slice(0, 3).join('；')}`)
    const traits = (character.traits ?? []).map((row) => `${row.key}${row.strength ? ` ${row.strength}` : ''}`)
    if (traits.length > 0) put(`我的性子：${traits.slice(0, 6).join('、')}`)
    const speech = character.speech ?? {}
    if (speech.sentenceLength) {
      const catchphrases = (speech.catchphrases ?? []).slice(0, 3)
      put(`我怎么说话：一句约 ${speech.sentenceLength} 字，${speech.punctuation || '句尾按人设来'}${catchphrases.length ? `，常说「${catchphrases.join('」「')}」` : ''}`)
    }

    // L1 · 钉住的事实：先过硬资格过滤，再给全文，最多 3 条
    const eligibleMemories = eligibilityFilter(memory.longTerm ?? [], { now: this.now() }).kept
    const pinned = eligibleMemories.filter((row) => row.pinned).slice(0, 3)
    if (pinned.length > 0 && put('L1 · 钉住的事实', budget * 0.6)) {
      for (const fact of pinned) {
        if (!put(`- ${String(fact.text ?? '').slice(0, 120)}`, budget * 0.6)) break
      }
    }

    // L0 · 索引：id + 60 字预览，不带正文；和上面重复的钉住项跳过
    const index = this.#index()
    const shown = new Set(pinned.map((row) => String(row.id ?? '')))
    const indexCap = clampInt(this.config.injectIndexItems, 4, 24, 8)
    const minWeight = clampNumber(this.config.injectMinWeight, 0, 3, 0)
    const eligible = index.items.filter((row) => !shown.has(row.id) && (row.pinned || row.weight >= minWeight))
    const indexRows = eligible.slice(0, indexCap)
    const belowMin = index.items.filter((row) => !row.pinned && row.weight < minWeight).length
    if (indexRows.length > 0 && put(`L0 · 索引（${index.items.length} 条${belowMin > 0 ? `，${belowMin} 条低于阈值 ${minWeight}` : ''}；只给线索，原文用 fish_recall）`, budget * 0.78)) {
      for (const row of indexRows) {
        if (!put(`- ${row.pinned ? '钉' : '索'} ${row.text}（${row.id}）`, budget * 0.78)) break
      }
    }

    // L2 · 近期事件：先过资格过滤，再取窗口内最近 12 条
    const recent = eligibilityFilter(memory.events ?? [], { now: this.now() }).kept.slice(-12).reverse()
    if (recent.length > 0 && put(`L2 · 近期（dsh-fish ${recent.length} 条）`, budget * 0.9)) {
      for (const row of recent) {
        const at = String(row.at ?? '').slice(5, 16).replace('T', ' ')
        if (!put(`- [${at}] ${String(row.text ?? '').replace(/\s+/g, ' ').slice(0, 120)}`, budget * 0.9)) break
      }
    }

    // L3 只报存在，不注入
    put('（L3 档案：原始记录与旧版本未注入；想不起原文用 fish_recall。）', budget)
    return lines.join('\n')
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
