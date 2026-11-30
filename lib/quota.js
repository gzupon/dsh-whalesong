/**
 * 鱼的记忆 · 检索配额与证据结构
 *
 * 文档 1 要求：检索必须带配额、证据、来源，不能返回「无来源总结」。
 * 这里只做纯计算：给多少条、多少字、每条带哪些证据字段。
 */

export const QUOTA_DEFAULTS = {
  defaultQuota: 6,
  maxChars: 800,
  halfLifeDays: 30,
  minScore: 0.15,
}

export function resolveQuota(config = {}, request = {}) {
  const asked = Number(request?.limit ?? 0)
  const limit = Math.max(
    1,
    Math.min(50, Number.isFinite(asked) && asked > 0 ? asked : Number(config.retrievalQuota ?? QUOTA_DEFAULTS.defaultQuota)),
  )
  const maxChars = Math.max(
    60,
    Math.min(8000, Number(config.retrievalMaxChars ?? QUOTA_DEFAULTS.maxChars)),
  )
  return {
    limit,
    maxChars,
    halfLifeDays: Math.max(1, Number(config.halfLifeDays ?? QUOTA_DEFAULTS.halfLifeDays)),
    minScore: Number(config.retrievalMinScore ?? QUOTA_DEFAULTS.minScore),
    configured: {
      quota: Number(config.retrievalQuota ?? QUOTA_DEFAULTS.defaultQuota),
      maxChars: Number(config.retrievalMaxChars ?? QUOTA_DEFAULTS.maxChars),
    },
  }
}

export function clipText(value, maxChars) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim()
  const max = Math.max(1, Number(maxChars ?? QUOTA_DEFAULTS.maxChars))
  return text.length <= max ? text : `${text.slice(0, Math.max(0, max - 1))}…`
}

/**
 * 把命中整理成「带证据」的检索结果。
 * @param {object} input query / hits[{id,text,score,source_event_ids,status,at}] / quota / pool
 */
/**
 * 证据去重 + 命中数上限。
 *
 * 同一条内容（content_hash 相同，或没 hash 时按归一化文本）只留分数最高的那条；
 * 再按分数截到 maxHits 条，避免读了几千行之后全部塞进结果。
 */
export function dedupeHits(hits, maxHits = 200) {
  const rows = Array.isArray(hits) ? hits : []
  const best = new Map()
  let dropped = 0
  for (const hit of rows) {
    const key =
      String(hit?.content_hash ?? '').trim() ||
      String(hit?.text ?? '').replace(/\s+/g, ' ').trim().slice(0, 200)
    const score = Number(hit?.score ?? 0)
    const seen = best.get(key)
    if (seen === undefined) {
      best.set(key, hit)
    } else if (Number(seen?.score ?? 0) < score) {
      best.set(key, hit)
      dropped += 1
    } else {
      dropped += 1
    }
  }
  const sorted = Array.from(best.values()).sort((a, b) => Number(b?.score ?? 0) - Number(a?.score ?? 0))
  const limit = Math.max(1, Number(maxHits ?? 200))
  const capped = sorted.slice(0, limit)
  return { hits: capped, dropped, capped: sorted.length - capped.length, unique: sorted.length, scanned: rows.length }
}

export function shapeRetrieval(input) {
  const quota = input?.quota ?? resolveQuota({}, {})
  const hits = Array.isArray(input?.hits) ? input.hits : []
  const pool = Number(input?.pool ?? hits.length)
  const picked = hits
    .filter((hit) => Number(hit?.score ?? 1) >= quota.minScore)
    .slice(0, quota.limit)

  const evidence = picked.map((hit) => {
    const sources = Array.isArray(hit.source_event_ids) ? hit.source_event_ids.filter(Boolean) : []
    return {
      id: String(hit.id ?? ''),
      text: clipText(hit.text, quota.maxChars),
      score: Number(hit.score ?? 0),
      at: hit.at ?? null,
      status: hit.status ?? 'active',
      source_event_ids: sources,
      // 没有来源 → 不可信：检索时标注并降权（这里降 50%）
      unverified: sources.length === 0,
      weight: sources.length === 0 ? Number(hit.score ?? 0) * 0.5 : Number(hit.score ?? 0),
    }
  })

  const verified = evidence.filter((row) => !row.unverified).length
  return {
    query: String(input?.query ?? ''),
    quota_used: evidence.length,
    quota_limit: quota.limit,
    max_chars: quota.maxChars,
    pool_size: pool,
    verified,
    unverified: evidence.length - verified,
    evidence,
    reason: evidence.length === 0
      ? '没有够格的证据（分数低于门槛或没有命中）'
      : `命中 ${evidence.length} 条（其中 ${evidence.length - verified} 条无来源，已标 unverified 并降权）`,
  }
}
