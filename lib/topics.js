/**
 * 鱼的记忆 · 热度话题（本地 ZSET 语义）
 *
 * 这台机器没有 Redis（`redis-server` 不在 PATH，6379 不通），也不想为此引入服务依赖，
 * 所以这里按 Redis ZSET 的语义自己实现一份：
 *
 *   ZADD / ZINCRBY / ZREVRANGE / ZREM / EXPIRE / TTL
 *
 * - score 是可加的权重；member 是话题名。
 * - 每个 member 有**独立的过期时间**（`expireAt`），过期就不再出现在榜单里，
 *   下次被 ZINCRBY 会重新续期——这就是「话题计数有独立的 expire」。
 * - 每个 member 还挂着一串**关联事件 id**（最多 20 条），用于「从话题联想回事件」。
 * - 整体落一个 JSON 文件，重启不丢。
 *
 * 语义细节（与 Redis 的差异）：
 *   - 没有多客户端并发；单进程写。
 *   - 没有 SCAN/事务/管道，只有这几个命令。
 *   - TTL 单位毫秒。
 */

import fs from 'node:fs'
import path from 'node:path'

/** 事务性/口水词：这些不该冒成话题。 */
const TRANSACTIONAL = new Set([
  '好的', '好', '收到', '谢谢', '谢了', '嗯', '哦', '行', '可以', 'ok', 'okay', 'yes', 'no',
  '明白', '了解', '知道', '继续', '执行', '完成', '完毕', '稍等', '在吗', '在不在', '测试',
  '一下', '现在', '然后', '这个', '那个', '什么', '怎么', '为什么', '是不是', '有没有',
  '帮我', '麻烦', '看看', '跑一下', '弄好', '好的吧', '嗯嗯', '哈哈', '嘿嘿', '收到收到',
])

/** 这些开头的不是话题（语法成分）。 */
const BAD_PREFIX = /^[的了吗呢吧啊是在和与就也都不会把被给我你他她它这那有个一要能对从到向以为]/

/** 功能字：一个片段里功能字太多，多半是「层决定了 / 定了上下」这种滑动窗口垃圾。 */
const FUNCTION_CHARS = new Set(
  '的了吗呢吧啊是吧是我你他她它这那有个一要能对从到向以为会很就也都把被给上下里时后前没不中再让'.split(''),
)

/** 以这些字收尾的片段不是名词性话题（决定了 / 老板说不 / 下测试看）。 */
const BAD_SUFFIX = /[的了吗呢吧啊是了不没上下来去看说想聊跑做弄给被把在对让再中也都就还又很太更最我你他她它这那个一有停走]$/

/** 中间夹这些字的多半是半句话（文有多大）。 */
const BAD_INTERIOR = /[有没]/

function functionRatio(gram) {
  let count = 0
  for (const char of gram) if (FUNCTION_CHARS.has(char)) count += 1
  return gram.length === 0 ? 1 : count / gram.length
}

function looksLikeNounPhrase(gram) {
  if (BAD_PREFIX.test(gram)) return false
  if (BAD_SUFFIX.test(gram)) return false
  if (BAD_INTERIOR.test(gram)) return false
  if (functionRatio(gram) >= 1 / 3) return false
  return true
}

/** 单字就直接丢。 */
const MIN_LEN = 2
const MAX_LEN = 6

function normalizeTopic(value) {
  return String(value ?? '')
    .toLowerCase()
    .replace(/[\s"'`，。！？、；：,.!?;:()（）\[\]【】<>《》…~-]+/g, '')
    .slice(0, 24)
}

export function isTransactionalTopic(topic) {
  const value = normalizeTopic(topic)
  if (!value) return true
  if (TRANSACTIONAL.has(value)) return true
  if (value.length <= 1) return true
  if (BAD_PREFIX.test(value)) return true
  if (/^\d+$/.test(value)) return true
  return false
}

/**
 * 从一段文字里抽话题（确定性，不调用模型）。
 *
 * 关键在「不重叠」：同一句话里「记忆分层 / 忆分层决 / 分层决定」是平移窗口，
 * 只能留最长最靠前的那一个。做法是先把每个汉字片段切成候选，按长度从长到短、
 * 位置从左到右贪心占位，占过的字不许再被更短的片段覆盖；再用功能字密度把
 * 「层决定了 / 定了上下」这类垃圾剔掉。两字词只在短句里或重复出现时才算。
 */
export function extractTopics(text, options = {}) {
  const max = Math.max(1, Number(options.max ?? 6))
  const source = String(text ?? '')
  if (!source.trim()) return []

  const counts = new Map()
  const bump = (gram) => {
    const key = normalizeTopic(gram)
    if (!key || key.length < MIN_LEN || key.length > MAX_LEN) return
    if (isTransactionalTopic(key)) return
    counts.set(key, (counts.get(key) ?? 0) + 1)
  }

  // ASCII 词直接算（不会和中文抢位置）
  for (const match of source.matchAll(/[A-Za-z][A-Za-z0-9_-]{2,20}/g)) bump(match[0])

  // 中文按「非汉字」切段，每段内部做不重叠的最长匹配
  for (const chunk of source.split(/[^\u4e00-\u9fa5]+/)) {
    if (chunk.length < MIN_LEN) continue
    const candidates = []
    for (let size = Math.min(4, chunk.length); size >= MIN_LEN; size -= 1) {
      for (let start = 0; start + size <= chunk.length; start += 1) {
        const gram = chunk.slice(start, start + size)
        if (isTransactionalTopic(gram)) continue
        if (!looksLikeNounPhrase(gram)) continue
        candidates.push({ gram, start, end: start + size, size })
      }
    }
    // 长的优先、靠前的优先
    candidates.sort((a, b) => b.size - a.size || a.start - b.start)
    const used = new Array(chunk.length).fill(false)
    for (const candidate of candidates) {
      let overlapped = false
      for (let index = candidate.start; index < candidate.end; index += 1) {
        if (used[index]) {
          overlapped = true
          break
        }
      }
      if (overlapped) continue
      const repeated = chunk.split(candidate.gram).length - 1 >= 2
      // 两字词在长句里只出现一次太碎，除非整段就短
      if (candidate.size === 2 && !repeated && chunk.length > 12) continue
      for (let index = candidate.start; index < candidate.end; index += 1) used[index] = true
      bump(candidate.gram)
    }
  }

  return Array.from(counts.entries())
    .map(([topic, count]) => ({ topic, score: count * 10 + topic.length }))
    .sort((a, b) => b.score - a.score || b.topic.length - a.topic.length)
    .slice(0, max)
    .map((row) => row.topic)
}

/**
 * 一个话题的 ZSET（单 key，语义同 Redis ZSET + 每 member 独立 TTL）。
 */
export class TopicZSet {
  constructor(options = {}) {
    this.key = String(options.key ?? 'hot')
    this.file = options.file ?? null
    this.now = typeof options.now === 'function' ? options.now : () => Date.now()
    this.defaultTtlMs = Number(options.ttlMs ?? 7 * 24 * 60 * 60 * 1000)
    this.maxMembers = Number(options.maxMembers ?? 500)
    this.members = new Map()
    this.updatedAt = null
    this.load()
  }

  load() {
    if (!this.file) return this
    try {
      const data = JSON.parse(requireRead(this.file))
      if (data && typeof data === 'object' && data.members) {
        for (const [member, meta] of Object.entries(data.members)) {
          this.members.set(member, {
            score: Number(meta.score ?? 0),
            expireAt: meta.expireAt === null || meta.expireAt === undefined ? null : Number(meta.expireAt),
            firstAt: meta.firstAt ?? null,
            lastAt: meta.lastAt ?? null,
            eventIds: Array.isArray(meta.eventIds) ? meta.eventIds.slice(-20) : [],
            hits: Number(meta.hits ?? 0),
          })
        }
      }
      this.updatedAt = data?.updatedAt ?? null
    } catch {
      this.members = new Map()
    }
    return this
  }

  #alive(meta, now = this.now()) {
    return !meta || meta.expireAt === null || meta.expireAt === undefined || meta.expireAt > now
  }

  /** 清掉过期 member；返回清掉的条数。 */
  prune(now = this.now()) {
    let removed = 0
    for (const [member, meta] of this.members) {
      if (!this.#alive(meta, now)) {
        this.members.delete(member)
        removed += 1
      }
    }
    if (removed > 0) this.persist()
    return removed
  }

  /** ZADD：不存在就建，存在就覆盖分数。 */
  zadd(member, score, meta = {}) {
    const key = normalizeTopic(member)
    if (!key) return this
    const now = this.now()
    const prev = this.members.get(key)
    const next = {
      score: Number(score ?? 0),
      expireAt: now + Number(meta.ttlMs ?? this.defaultTtlMs),
      firstAt: prev?.firstAt ?? new Date(now).toISOString(),
      lastAt: new Date(now).toISOString(),
      eventIds: prev?.eventIds ?? [],
      hits: prev?.hits ?? 0,
    }
    if (meta.eventId && !next.eventIds.includes(meta.eventId)) next.eventIds.push(meta.eventId)
    next.eventIds = next.eventIds.slice(-20)
    this.members.set(key, next)
    this.#enforceCap()
    this.persist()
    return this
  }

  /** ZINCRBY：加权重 + 续期 + 挂关联事件。 */
  zincrby(member, increment = 1, meta = {}) {
    const key = normalizeTopic(member)
    if (!key) return this
    const now = this.now()
    const prev = this.members.get(key)
    const alive = prev && this.#alive(prev, now)
    if (!alive) {
      return this.zadd(key, increment, meta)
    }
    const next = {
      score: Number(prev.score ?? 0) + Number(increment ?? 0),
      expireAt: now + Number(meta.ttlMs ?? this.defaultTtlMs),
      firstAt: prev.firstAt ?? new Date(now).toISOString(),
      lastAt: new Date(now).toISOString(),
      eventIds: prev.eventIds ?? [],
      hits: Number(prev.hits ?? 0),
    }
    if (meta.eventId && !next.eventIds.includes(meta.eventId)) next.eventIds.push(meta.eventId)
    next.eventIds = next.eventIds.slice(-20)
    this.members.set(key, next)
    this.#enforceCap()
    this.persist()
    return this
  }

  zrem(member) {
    this.members.delete(normalizeTopic(member))
    this.persist()
    return this
  }

  expire(member, ttlMs) {
    const key = normalizeTopic(member)
    const prev = this.members.get(key)
    if (!prev) return this
    prev.expireAt = this.now() + Number(ttlMs ?? this.defaultTtlMs)
    this.persist()
    return this
  }

  /** TTL：还剩多少毫秒；-1 = 永不过期；-2 = 不存在/已过期。 */
  ttl(member) {
    const prev = this.members.get(normalizeTopic(member))
    if (!prev) return -2
    if (prev.expireAt === null || prev.expireAt === undefined) return -1
    const left = prev.expireAt - this.now()
    return left > 0 ? left : -2
  }

  /** ZREVRANGE：按分数从高到低（同分按最近出现），过滤已过期的。 */
  zrevrange(start = 0, stop = 9) {
    const now = this.now()
    const rows = Array.from(this.members.entries())
      .filter(([, meta]) => this.#alive(meta, now))
      .map(([member, meta]) => ({
        topic: member,
        score: Number(meta.score ?? 0),
        hits: Number(meta.hits ?? 0),
        firstAt: meta.firstAt,
        lastAt: meta.lastAt,
        expireAt: meta.expireAt,
        ttlMs: meta.expireAt ? Math.max(0, meta.expireAt - now) : null,
        eventIds: (meta.eventIds ?? []).slice(),
      }))
      .sort((a, b) => (b.score === a.score ? String(b.lastAt).localeCompare(String(a.lastAt)) : b.score - a.score))
    const from = Math.max(0, Number(start ?? 0))
    const to = Number.isFinite(Number(stop)) ? Number(stop) : rows.length - 1
    return rows.slice(from, to + 1)
  }

  size() {
    this.prune()
    return this.members.size
  }

  #enforceCap() {
    if (this.members.size <= this.maxMembers) return
    const dropped = this.zrevrange(this.maxMembers, this.members.size)
      .filter((row) => row.score <= 1)
      .map((row) => row.topic)
    for (const topic of dropped) this.members.delete(topic)
    if (this.members.size > this.maxMembers) {
      const sorted = this.zrevrange(0, this.members.size - 1).map((row) => row.topic)
      for (const topic of sorted.slice(this.maxMembers)) this.members.delete(topic)
    }
  }

  persist() {
    if (!this.file) return
    this.updatedAt = new Date(this.now()).toISOString()
    const members = {}
    for (const [member, meta] of this.members) members[member] = meta
    requireWrite(this.file, `${JSON.stringify({ schema: 'fish-memory/topics@1', key: this.key, updatedAt: this.updatedAt, members }, null, 2)}\n`)
  }

  /** 给提示词/页面用的一屏。 */
  overview(limit = 8) {
    this.prune()
    const top = this.zrevrange(0, Math.max(0, limit - 1))
    return {
      key: this.key,
      size: this.members.size,
      updatedAt: this.updatedAt,
      top,
    }
  }
}

function requireRead(file) {
  return fs.readFileSync(file, 'utf8')
}

function requireWrite(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`
  fs.writeFileSync(tmp, text, 'utf8')
  fs.renameSync(tmp, file)
}
