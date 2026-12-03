/**
 * L0 · 索引：只放「线索」，不放正文。
 *
 * 每条索引 = 一个指针（id + ≤60 字预览 + 标签 + 权重 + 来源路径）。
 * 索引由三张卡派生：卡是 L1/L2 的封存内容，索引只是它的投影；重算幂等，
 * 不进封存链，也不影响 verify。原文留在 L3（dsh-fish + versions 链），
 * 按需再取。
 *
 * 权重是运行态，不封存：
 *   weight = 基数（钉住有加成）+ 清晰度/500 + 强化增益 × 命中次数 × 半衰
 * 强化来自 fish_recall 的命中（记在 access.json）；半衰只看「上次命中」到现在的天数。
 * 遗忘 = 权重掉下去、排到后面、低于阈值就不注入；条目本身不删。
 */
import { clarityOf } from './cards.js'
import { eligibilityFilter } from './eligibility.js'

export const INDEX_SCHEMA = 'dsh-whalesong/index@1'
export const ACCESS_SCHEMA = 'dsh-whalesong/access@1'
export const PREVIEW_MAX = 60

export const WEIGHT_DEFAULTS = Object.freeze({
  halfLifeDays: 30,
  reinforceGain: 0.25,
  pinnedBoost: 0.5,
})

const DAY = 24 * 3600 * 1000

const STOP = new Set([
  '你是', '你的', '我们', '他们', '这个', '那个', '就是', '还是', '因为', '所以',
  '没有', '一个', '什么', '自己', '可以', '不是', '已经', '时候', '东西', '这样',
])

function clamp(value, min, max, fallback) {
  const number = Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.min(max, Math.max(min, number))
}

function keywords(text, max = 3) {
  const raw = String(text ?? '').toLowerCase()
  const counts = new Map()
  for (const word of raw.match(/[a-z0-9_]{2,}/g) ?? []) counts.set(word, (counts.get(word) ?? 0) + 1)
  for (const run of raw.match(/[\u4e00-\u9fff]+/g) ?? []) {
    for (let index = 0; index + 2 <= run.length; index += 1) {
      const gram = run.slice(index, index + 2)
      if (STOP.has(gram)) continue
      counts.set(gram, (counts.get(gram) ?? 0) + 1)
    }
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, max)
    .map(([word]) => word)
}

export function preview(text, max = PREVIEW_MAX) {
  return String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, max)
}

export function emptyAccess() {
  return { schema: ACCESS_SCHEMA, items: {}, updatedAt: null }
}

export function decayFactor(ageDays, halfLifeDays) {
  const half = clamp(halfLifeDays, 1, 365, WEIGHT_DEFAULTS.halfLifeDays)
  if (!Number.isFinite(ageDays) || ageDays <= 0) return 1
  return Math.pow(0.5, ageDays / half)
}

/** 一条记忆的当前权重。纯函数：给定 access、now、weights，结果确定。 */
export function weightOf({ pinned = false, clarity = 0, hits = 0, lastAccess = null, at = null, now = Date.now(), weights = {} } = {}) {
  const gain = clamp(weights.reinforceGain, 0, 2, WEIGHT_DEFAULTS.reinforceGain)
  const boost = clamp(weights.pinnedBoost, 0, 3, WEIGHT_DEFAULTS.pinnedBoost)
  const half = clamp(weights.halfLifeDays, 1, 365, WEIGHT_DEFAULTS.halfLifeDays)
  const base = pinned ? 1 + boost : 1
  const freshness = clamp(clarity, 0, 100) / 500
  const last = Date.parse(String(lastAccess ?? at ?? ''))
  const ageDays = Number.isFinite(last) ? Math.max(0, (now - last) / DAY) : 0
  const reinforced = clamp(hits, 0, 50, 0) * gain * decayFactor(ageDays, half)
  return Number((base + freshness + reinforced).toFixed(3))
}

/**
 * 从三卡派生索引。纯函数：同样的输入、同样的 now/access/weights，得到同一份索引。
 * 每条带 hits / lastAccess，方便页面显示「为什么它靠前」。
 */
export function buildIndex({
  memory = {},
  persona = {},
  character = {},
  builtAt = null,
  now = Date.now(),
  access = null,
  weights = {},
} = {}) {
  const touches = access && typeof access === 'object' && access.items && typeof access.items === 'object' ? access.items : {}
  const items = []
  const add = (item) => {
    const text = preview(item.text)
    if (!text) return
    const touch = touches[item.id] ?? {}
    const hits = clamp(touch.hits, 0, 50, 0)
    const lastAccess = touch.last ?? null
    items.push({
      id: item.id,
      layer: 'L1',
      kind: item.kind,
      text,
      tags: keywords(item.text),
      weight: weightOf({
        pinned: Boolean(item.pinned),
        clarity: item.clarity,
        hits,
        lastAccess: lastAccess ?? item.at ?? null,
        at: item.at ?? null,
        now,
        weights,
      }),
      hits,
      lastAccess,
      pinned: Boolean(item.pinned),
      source: item.source ?? null,
    })
  }

  const identity = persona.identity ?? {}
  if (identity.summary) {
    add({ id: 'ident:summary', kind: 'identity', text: identity.summary, pinned: true, clarity: 100, source: { card: 'persona', path: 'identity.summary' } })
  }
  ;(persona.values ?? []).slice(0, 5).forEach((row, index) => {
    add({ id: `value:${index}`, kind: 'value', text: row.text, pinned: true, clarity: 100, source: { card: 'persona', path: `values[${index}]` } })
  })
  ;(character.traits ?? []).slice(0, 8).forEach((row, index) => {
    add({
      id: `trait:${index}`,
      kind: 'trait',
      text: `${row.key ?? ''}${row.strength ? ` ${row.strength}` : ''}`,
      clarity: Number(row.strength ?? 50),
      source: { card: 'character', path: `traits[${index}]` },
    })
  })

  const longTerm = memory.longTerm ?? []
  const eligibleIds = new Set(eligibilityFilter(longTerm, { now }).kept.map((row) => String(row.id ?? '')))
  for (const [index, row] of longTerm.entries()) {
    if (!eligibleIds.has(String(row.id ?? ''))) continue
    const { clarity } = clarityOf(row.at ?? null, now, Boolean(row.pinned))
    add({
      id: String(row.id ?? `mem:${index}`),
      kind: row.field ?? 'memory',
      text: row.text,
      clarity,
      pinned: Boolean(row.pinned),
      at: row.at ?? null,
      source: { card: 'memory', path: `longTerm[${index}]`, ref: row.source ?? null },
    })
  }

  items.sort((a, b) => b.weight - a.weight || (a.pinned === b.pinned ? 0 : a.pinned ? -1 : 1) || a.id.localeCompare(b.id))
  const events = memory.events ?? []
  const eligibleEvents = eligibilityFilter(events, { now }).kept
  const hits = items.reduce((sum, row) => sum + row.hits, 0)
  return {
    schema: INDEX_SCHEMA,
    builtAt,
    previewChars: PREVIEW_MAX,
    counts: {
      items: items.length,
      pinned: items.filter((row) => row.pinned).length,
      events: eligibleEvents.length,
      eventsTotal: events.length,
      hits,
      touched: Object.keys(touches).length,
    },
    items,
  }
}
