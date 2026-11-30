/**
 * 鱼的记忆 · 记忆分层（L0-INDEX / L1-FACTS / L2-EVENTS / L3-ARCHIVE）
 *
 * 目的只有一个：**别把整张记忆卡塞进上下文**。
 *
 *   L0-INDEX   一行一条线索（id + 一句话提示），负责「知道有这回事、去哪找」
 *   L1-FACTS   稳定事实：身份、价值底线、钉住的记忆 —— 短，常驻
 *   L2-EVENTS  近期事件（默认 3 天内），带话题标签 —— 中，近期常驻
 *   L3-ARCHIVE 逐字原文（lib/verbatim.js 落盘），**永不注入**，只有 recall 去捞
 *
 * 注入时的顺序是 L1 → L2 → L0 线索 → 热点 → 最近动作，各自有字数配额。
 */
import { clarityOf } from './memory-card.js'
import { isFishNoise } from './readfish.js'

export const LAYER_LABEL = {
  L0: 'L0-INDEX 线索',
  L1: 'L1-FACTS 事实',
  L2: 'L2-EVENTS 近期事件',
  L3: 'L3-ARCHIVE 逐字归档',
}

function clip(value, max) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim()
  return text.length <= max ? text : `${text.slice(0, Math.max(0, max - 1))}…`
}

function bigrams(value) {
  const text = String(value ?? '').toLowerCase().trim()
  if (!text) return []
  const out = new Set()
  for (const word of text.match(/[a-z0-9_]{2,}/g) ?? []) out.add(word)
  const cjk = text.replace(/[^\u4e00-\u9fa5]/g, '')
  for (let index = 0; index < cjk.length - 1; index += 1) out.add(cjk.slice(index, index + 2))
  return Array.from(out)
}

/** L1：稳定事实。 */
export function buildFacts(input) {
  const identity = input?.personaCard?.identity ?? {}
  const values = (input?.personaCard?.values ?? []).slice(0, 5)
  const boundaries = (input?.characterCard?.decisions ?? []).filter((row) => row.kind === '边界').slice(0, 3)
  const pinned = (input?.memory?.longTerm ?? []).filter((entry) => entry.pinned && !entry.archived).slice(0, 6)

  const facts = []
  if (identity.summary) facts.push({ id: 'fact-identity', text: `我是：${identity.summary}`, source: 'persona' })
  for (const row of values) facts.push({ id: `fact-value-${row.key ?? facts.length}`, text: clip(row.text, 90), source: 'value' })
  for (const row of boundaries) facts.push({ id: `fact-bound-${row.key ?? facts.length}`, text: clip(row.rule, 90), source: 'boundary' })
  for (const entry of pinned) facts.push({ id: entry.id, text: clip(entry.text, 90), source: 'pinned' })

  return facts.filter((fact) => fact.text && !/^我是：$/.test(fact.text))
}

/** L2：近期事件（默认 3 天）。 */
export function buildRecentEvents(input) {
  const now = Number(input?.now ?? Date.now())
  const days = Number(input?.recentEventDays ?? 3)
  const limit = Math.max(1, Number(input?.limit ?? 30))
  const since = now - days * 24 * 60 * 60 * 1000
  const rows = (input?.events ?? [])
    .filter((event) => {
      const at = Date.parse(event?.at ?? '')
      return Number.isFinite(at) && at >= since
    })
    // 大肥鱼的机器记账行（sched/browsed/seen/use）不进 L2：数据保留，只是不注入
    .filter((event) => !(event?.source === 'dsh-fish' && isFishNoise(event.text)))
    .slice(-limit)
    .map((event) => ({
      id: event.id,
      at: event.at,
      source: event.source ?? 'user',
      text: clip(event.text, 120),
      topics: Array.isArray(event.topics) ? event.topics.slice(0, 4) : [],
    }))
  return rows
}

/** L0：线索索引（不含已在 L1/L2 里出现过的）。 */
export function buildIndex(input) {
  const now = Number(input?.now ?? Date.now())
  const limit = Math.max(1, Number(input?.limit ?? 120))
  const seen = new Set(input?.excludeIds ?? [])
  const rows = []
  for (const entry of input?.memory?.longTerm ?? []) {
    if (entry.archived) continue
    if (seen.has(entry.id)) continue
    rows.push({
      id: entry.id,
      kind: 'memory',
      hint: clip(entry.text, 60),
      at: entry.at,
      clarity: clarityOf(entry, now),
    })
  }
  rows.sort((a, b) => String(b.at).localeCompare(String(a.at)))
  const index = rows.slice(0, limit)
  for (const segment of input?.archiveSegments ?? []) {
    index.push({
      id: `arc-${segment.sessionId}-${segment.date}`,
      kind: 'archive',
      hint: `逐字：${segment.sessionId} · ${segment.date}（${segment.lines ?? 0} 行）`,
      at: segment.lastAt ?? segment.firstAt ?? null,
      clarity: null,
    })
  }
  return index
}

/**
 * 一次性把四层拼出来（L3 只给统计和段清单，不给正文）。
 * @returns {{L0: object[], L1: object[], L2: object[], L3: object, stats: object}}
 */
export function buildLayers(input) {
  const recentEventDays = Number(input?.recentEventDays ?? 3)
  const indexLimit = Number(input?.indexLimit ?? 120)
  const events = input?.events ?? []
  const memory = input?.memory ?? null

  const facts = buildFacts(input)
  const recent = buildRecentEvents({ events, now: input?.now, recentEventDays, limit: input?.recentLimit ?? 30 })
  const archiveSegments = input?.archive?.segments?.() ?? []
  const index = buildIndex({
    memory,
    now: input?.now,
    limit: indexLimit,
    excludeIds: facts.map((fact) => fact.id),
    archiveSegments,
  })

  const L3 = input?.archive
    ? input.archive.stats()
    : { dir: null, files: 0, lines: 0, bytes: 0, quotaBytes: 0, quotaRatio: 0, sessions: 0, oldestAt: null, newestAt: null }

  return {
    L0: index,
    L1: facts,
    L2: recent,
    L3,
    stats: {
      L0: { count: index.length, chars: index.reduce((sum, row) => sum + String(row.hint).length, 0) },
      L1: { count: facts.length, chars: facts.reduce((sum, row) => sum + String(row.text).length, 0) },
      L2: { count: recent.length, chars: recent.reduce((sum, row) => sum + String(row.text).length, 0), days: recentEventDays },
      L3: { files: L3.files, lines: L3.lines, bytes: L3.bytes, quotaRatio: L3.quotaRatio, sessions: L3.sessions },
      totalChars: index.reduce((sum, row) => sum + String(row.hint).length, 0)
        + facts.reduce((sum, row) => sum + String(row.text).length, 0)
        + recent.reduce((sum, row) => sum + String(row.text).length, 0),
    },
  }
}

/** 在 L0/L1/L2 里按字面检索（不碰 L3；L3 走 verbatim.search）。 */
export function searchLayers(layers, query, limit = 8) {
  const grams = bigrams(query)
  if (grams.length === 0) return { total: 0, hits: [] }
  const hits = []
  const push = (layer, id, text, at) => {
    let score = 0
    for (const gram of grams) if (text.includes(gram)) score += gram.length
    if (score > 0) hits.push({ layer, id, text, at: at ?? null, score })
  }
  for (const row of layers?.L1 ?? []) push('L1', row.id, row.text, null)
  for (const row of layers?.L2 ?? []) push('L2', row.id, row.text, row.at)
  for (const row of layers?.L0 ?? []) push('L0', row.id, row.hint, row.at)
  hits.sort((a, b) => b.score - a.score)
  return { total: hits.length, hits: hits.slice(0, Math.max(1, limit)) }
}
