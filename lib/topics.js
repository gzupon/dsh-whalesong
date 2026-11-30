/**
 * 鱼的记忆 · 本地 ZSET 话题热度（S1）
 *
 * 这台机器没有 Redis，也不打算为几个话题装一个服务，所以按 Redis ZSET 的
 * 语义自己写一份：score 可累加、每个 member 独立过期（EXPIR E 语义）、
 * 取 TopN、可删、可查 TTL，整体落一个 topics.json。
 *
 * 抽取是确定性的启发式：中文按 2–8 字词块、ASCII 词（≥3）、#话题。
 * 不求分词准确，只求同一段文字每次得到同一批话题；事务性口水词（收到/好的…）
 * 一律不进榜，否则榜单会被「收到」「谢谢」占满。
 */
import path from 'node:path'

import { readJson, writeJson } from './store.js'

/** 事务性/口水词：这些不该冒成话题。 */
export const TRANSACTION_WORDS = Object.freeze([
  '收到', '好的', '谢谢', '嗯嗯', '在吗', '哈哈', '转发', '打卡',
  '好', '嗯', '哦', '行', '可以', 'ok', 'okay', 'yes', 'no',
  '明白', '了解', '知道', '继续', '稍等', '在不在', '测试', '一下',
  '现在', '然后', '这个', '那个', '什么', '怎么', '为什么', '是不是',
  '有没有', '帮我', '麻烦', '看看', '好的吧', '嘿嘿', '收到收到', '好的好的',
])

const TRANSACTION_SET = new Set(TRANSACTION_WORDS.map((word) => word.toLowerCase()))
// 抽取时只拿中文事务词去剪句子边缘；ASCII 词已经按整词过滤。
const TRANSACTION_CJK = TRANSACTION_WORDS.filter((word) => /[\u4e00-\u9fa5]/.test(word)).sort(
  (a, b) => b.length - a.length,
)
const TRANSACTION_ALL_SORTED = TRANSACTION_WORDS.slice().sort((a, b) => b.length - a.length)

/** 语法成分：以这些字开头/结尾的多半是半句话，不是话题。 */
const BAD_PREFIX = /^[的了吗呢吧啊是在和与就也都不会把被给我你他她它这那有个一要能对从到向以为]/
const BAD_SUFFIX = /[的了吗呢吧啊是了不没上下来去看说想聊跑做弄给被把在对让再中也都就还又很太更最我你他她它这那个一有停走]$/
const BAD_INTERIOR = /[有没]/
const FUNCTION_CHARS = new Set(
  '的了吗呢吧啊是吧是我你他她它这那有个一要能对从到向以为会很就也都把被给上下里时后前没不中再让'.split(''),
)
const MAX_TOPIC_CHARS = 8
const MIN_TOPIC_CHARS = 2

function functionRatio(text) {
  if (!text) return 1
  let count = 0
  for (const char of text) if (FUNCTION_CHARS.has(char)) count += 1
  return count / text.length
}

function normalizeTopic(value) {
  return String(value ?? '')
    .trim()
    .replace(/\s+/g, ' ')
    .slice(0, 32)
}

/** 整块都由事务词拼成（好的谢谢 / 收到收到）时也丢掉，别让它混成话题。 */
function composedOfTransactions(text) {
  const value = String(text ?? '').toLowerCase()
  if (!value) return false
  let index = 0
  let hits = 0
  while (index < value.length) {
    let matched = null
    for (const word of TRANSACTION_ALL_SORTED) {
      if (word && value.startsWith(word, index)) {
        matched = word
        break
      }
    }
    if (!matched) return false
    hits += 1
    index += matched.length
  }
  return hits > 0
}

/** 剪掉句子最外侧的「好的」「嗯嗯」这类口水词，再抽中间的内容。 */
function stripTransactionEdges(text) {
  let out = text
  let guard = 0
  while (guard < 12) {
    guard += 1
    let changed = false
    for (const word of TRANSACTION_CJK) {
      if (out.startsWith(word)) {
        out = out.slice(word.length)
        changed = true
        break
      }
    }
    if (changed) continue
    for (const word of TRANSACTION_CJK) {
      if (out.endsWith(word)) {
        out = out.slice(0, out.length - word.length)
        changed = true
        break
      }
    }
    if (!changed) break
  }
  return out
}

function looksLikeTopic(gram) {
  if (gram.length < MIN_TOPIC_CHARS || gram.length > MAX_TOPIC_CHARS) return false
  if (TRANSACTION_SET.has(gram.toLowerCase())) return false
  if (BAD_PREFIX.test(gram)) return false
  if (BAD_SUFFIX.test(gram)) return false
  if (BAD_INTERIOR.test(gram)) return false
  if (functionRatio(gram) >= 1 / 3) return false
  if (composedOfTransactions(gram)) return false
  return true
}

function isNoiseTopic(topic) {
  const value = String(topic ?? '').trim().toLowerCase()
  if (!value) return true
  if (TRANSACTION_SET.has(value)) return true
  if (/^[\d\s\p{P}\p{S}]+$/u.test(value)) return true
  return false
}

function occurrences(text, gram) {
  if (!gram) return 0
  return text.split(gram).length - 1
}

/**
 * 从一段文字抽话题（同一段内按 key 去重）。
 * 返回 [{ topic, score }]，score 这里就等于传入的 weight；累加交给 bump。
 */
export function extractTopics(text, weight = 1) {
  const source = String(text ?? '')
  if (!source.trim()) return []
  const amount = Number(weight)
  const score = Number.isFinite(amount) ? amount : 1
  const found = new Map()

  const add = (value) => {
    const topic = normalizeTopic(value)
    if (!topic || isNoiseTopic(topic)) return
    const key = topic.toLowerCase()
    if (found.has(key)) return
    found.set(key, { topic, score })
  }

  // #话题 先抽，再把它的字面位置挖掉，免得同一段又被当成普通中文词抽一次。
  let rest = source
  for (const match of source.matchAll(/#([\u4e00-\u9fa5A-Za-z0-9_]{1,30})/g)) {
    const tag = match[1]
    if (!isNoiseTopic(tag)) add(`#${tag}`)
  }
  rest = rest.replace(/#[\u4e00-\u9fa5A-Za-z0-9_]{1,30}/g, ' ')

  // ASCII 词：≥3 个字符，统一小写，避免 Redis / redis 分裂。
  for (const match of rest.matchAll(/[A-Za-z][A-Za-z0-9_-]{2,}/g)) {
    add(match[0].toLowerCase())
  }

  // 中文：按非汉字切段，段内按「长的优先、靠前的优先」贪心占位，保证不重叠。
  for (const chunk of rest.match(/[\u4e00-\u9fa5]+/g) ?? []) {
    const run = stripTransactionEdges(chunk)
    if (run.length < MIN_TOPIC_CHARS) continue
    const candidates = []
    const maxSize = Math.min(MAX_TOPIC_CHARS, run.length)
    for (let size = maxSize; size >= MIN_TOPIC_CHARS; size -= 1) {
      for (let start = 0; start + size <= run.length; start += 1) {
        const gram = run.slice(start, start + size)
        if (!looksLikeTopic(gram)) continue
        candidates.push({ gram, start, size })
      }
    }
    candidates.sort((a, b) => b.size - a.size || a.start - b.start)
    const used = new Array(run.length).fill(false)
    for (const candidate of candidates) {
      let overlapped = false
      for (let index = candidate.start; index < candidate.start + candidate.size; index += 1) {
        if (used[index]) {
          overlapped = true
          break
        }
      }
      if (overlapped) continue
      // 两字词夹在长句里多半是滑动窗口垃圾，除非它重复出现。
      if (
        candidate.size === MIN_TOPIC_CHARS &&
        run.length > 12 &&
        occurrences(run, candidate.gram) < 2
      ) {
        continue
      }
      for (let index = candidate.start; index < candidate.start + candidate.size; index += 1) {
        used[index] = true
      }
      add(candidate.gram)
    }
  }

  return Array.from(found.values())
}

const DEFAULT_TTL_MS = 7 * 24 * 3600 * 1000
const DEFAULT_MAX = 40
const DEFAULT_MAX_PER_EVENT = 6

/**
 * 建一个话题 ZSET。`file` 为 null 时只在内存里活；
 * `now` 可以是函数（测试/引擎常用），也可以直接给毫秒数或 Date。
 */
export function createTopics({
  file = null,
  now,
  ttlMs = DEFAULT_TTL_MS,
  max = DEFAULT_MAX,
  maxPerEvent = DEFAULT_MAX_PER_EVENT,
} = {}) {
  const clock = typeof now === 'function' ? now : () => (now === undefined ? Date.now() : now)
  const ttl = Number.isFinite(Number(ttlMs)) && Number(ttlMs) > 0 ? Number(ttlMs) : DEFAULT_TTL_MS
  const cap = Number.isFinite(Number(max)) && Number(max) > 0 ? Math.trunc(Number(max)) : DEFAULT_MAX
  const perEvent =
    Number.isFinite(Number(maxPerEvent)) && Number(maxPerEvent) > 0
      ? Math.trunc(Number(maxPerEvent))
      : DEFAULT_MAX_PER_EVENT
  const filePath = file === null || file === undefined ? null : path.resolve(String(file))

  const members = new Map()
  let loaded = false

  function moment() {
    const value = Number(clock())
    return Number.isFinite(value) ? value : Date.now()
  }

  function alive(meta, at) {
    return Boolean(meta) && Number(meta.expireAt) > at
  }

  function load() {
    if (!filePath) {
      loaded = true
      return
    }
    const data = readJson(filePath, null)
    members.clear()
    const stored = data && typeof data === 'object' ? data.members : null
    if (stored && typeof stored === 'object' && !Array.isArray(stored)) {
      for (const [topic, meta] of Object.entries(stored)) {
        const name = normalizeTopic(topic)
        if (!name || !meta || typeof meta !== 'object') continue
        const score = Number(meta.score)
        const expireAt = Number(meta.expireAt)
        const events = Array.isArray(meta.events) ? meta.events.map((id) => String(id)) : []
        members.set(name, {
          score: Number.isFinite(score) ? score : 0,
          expireAt: Number.isFinite(expireAt) ? expireAt : moment() + ttl,
          events: events.slice(-perEvent),
        })
      }
    }
    loaded = true
  }

  function save() {
    if (!filePath) return
    const out = {}
    for (const [topic, meta] of members) {
      out[topic] = {
        score: meta.score,
        expireAt: meta.expireAt,
        events: meta.events.slice(),
      }
    }
    writeJson(filePath, { members: out })
  }

  function pruneExpired(at) {
    for (const [topic, meta] of [...members]) {
      if (!alive(meta, at)) members.delete(topic)
    }
  }

  function enforceCap() {
    if (members.size <= cap) return
    const ranked = [...members.entries()].sort((a, b) => {
      if (b[1].score !== a[1].score) return b[1].score - a[1].score
      if (b[1].expireAt !== a[1].expireAt) return b[1].expireAt - a[1].expireAt
      return a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0
    })
    for (const [topic] of ranked.slice(cap)) members.delete(topic)
  }

  function bump(events) {
    if (!loaded) load()
    const list = Array.isArray(events) ? events : events === undefined || events === null ? [] : [events]
    if (list.length === 0) return
    const at = moment()
    pruneExpired(at)
    for (const event of list) {
      if (!event || typeof event !== 'object') continue
      const text = String(event.text ?? '')
      if (!text.trim()) continue
      const rawWeight = Number(event.weight)
      const weight = Number.isFinite(rawWeight) ? rawWeight : 1
      const eventId = event.id === undefined || event.id === null ? null : String(event.id)
      for (const item of extractTopics(text, weight)) {
        const topic = normalizeTopic(item.topic)
        if (!topic) continue
        let meta = members.get(topic)
        if (!alive(meta, at)) {
          meta = { score: 0, expireAt: at + ttl, events: [] }
          members.set(topic, meta)
        }
        meta.score = Number(meta.score ?? 0) + Number(item.score ?? weight)
        meta.expireAt = at + ttl
        if (eventId) {
          if (!meta.events.includes(eventId)) meta.events.push(eventId)
          if (meta.events.length > perEvent) meta.events.splice(0, meta.events.length - perEvent)
        }
      }
    }
    enforceCap()
    save()
  }

  function top(n = 10) {
    if (!loaded) load()
    const at = moment()
    const limit = Number.isFinite(Number(n)) ? Math.max(0, Math.trunc(Number(n))) : 10
    const rows = []
    for (const [topic, meta] of members) {
      if (!alive(meta, at)) continue
      rows.push({ topic, score: Number(meta.score ?? 0), expireAt: Number(meta.expireAt) })
    }
    rows.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score
      if (b.expireAt !== a.expireAt) return b.expireAt - a.expireAt
      return a.topic < b.topic ? -1 : a.topic > b.topic ? 1 : 0
    })
    return rows.slice(0, limit)
  }

  function overview(n = 8) {
    if (!loaded) load()
    const at = moment()
    let total = 0
    for (const meta of members.values()) if (alive(meta, at)) total += 1
    return { top: top(n).map(({ topic, score }) => ({ topic, score })), total }
  }

  function remove(topic) {
    if (!loaded) load()
    const name = normalizeTopic(topic)
    if (!name) return
    if (members.delete(name)) return save()
    const lower = name.toLowerCase()
    for (const key of members.keys()) {
      if (key.toLowerCase() === lower) {
        members.delete(key)
        return save()
      }
    }
  }

  function ttlOf(topic) {
    if (!loaded) load()
    const name = normalizeTopic(topic)
    if (!name) return 0
    let meta = members.get(name)
    if (!meta) {
      const lower = name.toLowerCase()
      for (const [key, value] of members) {
        if (key.toLowerCase() === lower) {
          meta = value
          break
        }
      }
    }
    if (!meta) return 0
    return Math.max(0, Number(meta.expireAt) - moment())
  }

  return { bump, top, overview, remove, ttl: ttlOf, save, load }
}
