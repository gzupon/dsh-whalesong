/**
 * L0 · 索引：只放「线索」，不放正文。
 *
 * 每条索引 = 一个指针（id + ≤60 字预览 + 标签 + 权重 + 来源路径）。
 * 索引由三张卡派生：卡是 L1/L2 的封存内容，索引只是它的投影；重算幂等，
 * 不进封存链，也不影响 verify。原文留在 L3（dsh-fish + versions 链），
 * 按需再取。
 */
import { clarityOf } from './cards.js'

export const INDEX_SCHEMA = 'dsh-fish-memory/index@1'
export const PREVIEW_MAX = 60

const STOP = new Set([
  '你是', '你的', '我们', '他们', '这个', '那个', '就是', '还是', '因为', '所以',
  '没有', '一个', '什么', '自己', '可以', '不是', '已经', '时候', '东西', '这样',
])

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

/**
 * 从三卡派生索引。纯函数：同样的输入、同样的 now，得到同一份索引。
 * `weight` 这一版只由「钉住 + 清晰度」决定；衰减与强化留给下一版。
 */
export function buildIndex({ memory = {}, persona = {}, character = {}, builtAt = null, now = Date.now() } = {}) {
  const items = []
  const add = (item) => {
    const text = preview(item.text)
    if (!text) return
    items.push({
      id: item.id,
      layer: 'L1',
      kind: item.kind,
      text,
      tags: keywords(item.text),
      weight: Number(Number(item.weight ?? 1).toFixed(2)),
      pinned: Boolean(item.pinned),
      source: item.source ?? null,
    })
  }

  const identity = persona.identity ?? {}
  if (identity.summary) {
    add({ id: 'ident:summary', kind: 'identity', text: identity.summary, weight: 1.6, pinned: true, source: { card: 'persona', path: 'identity.summary' } })
  }
  ;(persona.values ?? []).slice(0, 5).forEach((row, index) => {
    add({ id: `value:${index}`, kind: 'value', text: row.text, weight: 1.4, pinned: true, source: { card: 'persona', path: `values[${index}]` } })
  })
  ;(character.traits ?? []).slice(0, 8).forEach((row, index) => {
    add({
      id: `trait:${index}`,
      kind: 'trait',
      text: `${row.key ?? ''}${row.strength ? ` ${row.strength}` : ''}`,
      weight: 1.2,
      source: { card: 'character', path: `traits[${index}]` },
    })
  })

  for (const [index, row] of (memory.longTerm ?? []).entries()) {
    const { clarity } = clarityOf(row.at ?? null, now, Boolean(row.pinned))
    add({
      id: String(row.id ?? `mem:${index}`),
      kind: row.field ?? 'memory',
      text: row.text,
      weight: (row.pinned ? 1.5 : 1) + clarity / 200,
      pinned: Boolean(row.pinned),
      source: { card: 'memory', path: `longTerm[${index}]`, ref: row.source ?? null },
    })
  }

  items.sort((a, b) => b.weight - a.weight || (a.pinned === b.pinned ? 0 : a.pinned ? -1 : 1) || a.id.localeCompare(b.id))
  const events = memory.events ?? []
  return {
    schema: INDEX_SCHEMA,
    builtAt,
    previewChars: PREVIEW_MAX,
    counts: { items: items.length, pinned: items.filter((row) => row.pinned).length, events: events.length },
    items,
  }
}
