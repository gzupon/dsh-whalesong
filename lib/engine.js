/**
 * DSH-FISH-MEMORY · 引擎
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
import { headOf, sealCard, verifyCard, verifyChain } from './seal.js'
import { loadMaterials, sourceOverview } from './dshfish.js'
import { SUBSTRATE_DIMS, SUBSTRATE_LABEL, parsePersona, personaSummary, personaUsable } from './persona.js'
import { buildCards, clarityOf } from './cards.js'
import { INDEX_SCHEMA, PREVIEW_MAX, buildIndex } from './index.js'

const KINDS = ['memory', 'persona', 'character']
const STATE_SCHEMA = 'dsh-fish-memory/state@2'
const STATUS_SCHEMA = 'dsh-fish-memory/status@2'
const PENDING_SCHEMA = 'dsh-fish-memory/pending@1'

function clampInt(value, min, max, fallback) {
  const number = Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.min(max, Math.max(min, Math.round(number)))
}

export class FishMemory {
  constructor({ stateDir, config = {}, now = Date.now } = {}) {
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
    if (!intent || intent.schema !== PENDING_SCHEMA) return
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
      sealed[kind] = sealCard({
        kind,
        version: prev ? prev.version + 1 : 1,
        createdAt: now,
        prev: prev ? prev.id ?? `${kind}-v${prev.version}` : undefined,
        prevHash: prev ? prev.seal?.hash : undefined,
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

  /** 四段结构在不在、多少条，给 fish_status 用。 */
  // ---------------------------------------------------------------- 分层

  /**
   * L0 索引：优先用 build 时写下的那份；版本对不上（或没有文件）就现场派生。
   * 只在内存里算，不写盘——写盘只发生在 build / 恢复。
   */
  #index() {
    const builtAt = this.state?.builtAt ?? null
    const fresh = (row) => Boolean(row) && row.schema === INDEX_SCHEMA && row.builtAt === builtAt
    if (fresh(this.indexFile)) return this.indexFile
    if (fresh(this.indexCache)) return this.indexCache
    const built = buildIndex({
      memory: this.cards.memory?.payload ?? {},
      persona: this.cards.persona?.payload ?? {},
      character: this.cards.character?.payload ?? {},
      builtAt,
      now: this.now(),
    })
    this.indexCache = built
    return built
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
              ? { version: head.version, hash: head.seal?.hash ?? null, sealed: head.sealed === true, versionCount: this.chains[kind].length }
              : null,
          ]
        }),
      ),
      verified: verified.ok,
      verify: verified.chains,
      sections: this.sections(),
      layers: this.#layers(),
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
    // head 是视图文件：存在但与链尾对不上、或自身封条不成立，也当场报出来（删掉不算，能按链重建）。
    for (const kind of KINDS) {
      if (!chains[kind].ok) continue
      const head = this.headFiles?.[kind]
      if (!head) continue
      const last = this.chains[kind].at(-1)
      const headOk = verifyCard(head).ok
      if (!headOk || !last || head?.seal?.hash !== last.seal?.hash) {
        chains[kind] = {
          ok: false,
          reason: 'head-mismatch',
          expected: last?.seal?.hash ?? null,
          actual: head?.seal?.hash ?? null,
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
    return { ok: true, total: hits.length, hits: hits.slice(0, max) }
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
    put('【DSH-FISH-MEMORY · 封存核心】')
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

    // L1 · 钉住的事实：给全文，最多 3 条（其余事实进 L0 索引）
    const pinned = (memory.longTerm ?? []).filter((row) => row.pinned).slice(0, 3)
    if (pinned.length > 0 && put('L1 · 钉住的事实', budget * 0.6)) {
      for (const fact of pinned) {
        if (!put(`- ${String(fact.text ?? '').slice(0, 120)}`, budget * 0.6)) break
      }
    }

    // L0 · 索引：id + 60 字预览，不带正文；和上面重复的钉住项跳过
    const index = this.#index()
    const shown = new Set(pinned.map((row) => String(row.id ?? '')))
    const indexCap = clampInt(this.config.injectIndexItems, 4, 24, 8)
    const indexRows = index.items.filter((row) => !shown.has(row.id)).slice(0, indexCap)
    if (indexRows.length > 0 && put(`L0 · 索引（${index.items.length} 条，只给线索；原文用 fish_recall）`, budget * 0.78)) {
      for (const row of indexRows) {
        if (!put(`- ${row.pinned ? '钉' : '索'} ${row.text}（${row.id}）`, budget * 0.78)) break
      }
    }

    // L2 · 近期事件：窗口内最近 12 条
    const recent = (memory.events ?? []).slice(-12).reverse()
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
