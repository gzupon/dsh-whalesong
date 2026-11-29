/**
 * 鱼的记忆 · 人格卡
 *
 * 四段：身份认知 identity、价值体系 values、认知模式 cognition、行为模式 behavior。
 * 由人设解析 + 记忆卡基质共同长出来；每一版都跟上一版比差异（人格变化评估）。
 */

function uniqueByKey(rows) {
  const seen = new Map()
  for (const row of rows) {
    if (!row || !row.text) continue
    const key = row.key ?? row.text.slice(0, 12)
    if (!seen.has(key)) seen.set(key, { key, text: row.text, weight: row.weight ?? 1 })
  }
  return Array.from(seen.values())
}

function toRows(list, weightFrom = () => 1) {
  return (list ?? []).map((item) => ({
    key: item.key ?? String(item.text).slice(0, 12),
    text: item.text,
    weight: weightFrom(item),
  }))
}

function anchorsOf(profile, memory) {
  const rows = []
  if (profile?.name) rows.push({ key: '名字', text: profile.name })
  if (profile?.age) rows.push({ key: '年龄', text: `${profile.age} 岁` })
  if (profile?.role) rows.push({ key: '身份', text: profile.role })
  const pinned = (memory?.longTerm ?? []).filter((entry) => entry.pinned).slice(0, 3)
  for (const entry of pinned) rows.push({ key: entry.key ?? '钉住', text: entry.text })
  return rows
}

/** 身份认知：谁、多大、干什么、被哪几条钉住的事实撑着。 */
function buildIdentity(profile, memory) {
  const summaryBits = []
  if (profile?.name) summaryBits.push(profile.name)
  if (profile?.age) summaryBits.push(`${profile.age} 岁`)
  if (profile?.role) summaryBits.push(profile.role)
  const summary = summaryBits.length > 0 ? summaryBits.join('，') : `人设 ${profile?.rawChars ?? 0} 字`
  return {
    name: profile?.name ?? '',
    age: profile?.age ?? '',
    role: profile?.role ?? '',
    summary,
    anchors: anchorsOf(profile, memory),
  }
}

/** 价值体系：越靠前的线索权重越高；基质里的 warm 值抬权重。 */
function buildValues(profile, memory) {
  const warmth = Number(memory?.substrate?.warmth ?? 50) / 100
  const rows = uniqueByKey(
    toRows(profile?.sections?.values, () => Number((1 + warmth).toFixed(2))),
  )
  return rows.slice(0, 8)
}

/** 认知模式：怎么想事。基质 curiosity 越高，条目权重越高。 */
function buildCognition(profile, memory) {
  const curiosity = Number(memory?.substrate?.curiosity ?? 50) / 100
  const fromPersona = uniqueByKey(toRows(profile?.sections?.cognition, () => Number((1 + curiosity).toFixed(2))))
  const fromMemory = (memory?.longTerm ?? [])
    .filter((entry) => !entry.archived && entry.field === 'observation')
    .slice(-3)
    .map((entry) => ({ key: '观察', text: entry.text, weight: 0.6 }))
  return [...fromPersona, ...fromMemory].slice(0, 10)
}

/** 行为模式：平时会怎么做。 */
function buildBehavior(profile, memory) {
  const independence = Number(memory?.substrate?.independence ?? 50) / 100
  return uniqueByKey(toRows(profile?.sections?.behavior, () => Number((1 + independence).toFixed(2)))).slice(0, 10)
}

function keySet(rows) {
  return new Set((rows ?? []).map((row) => row.key))
}

/** 人格变化评估：跟上一版比，多了什么、少了什么。 */
export function diffPersonaCards(prevPayload, nextPayload) {
  if (!prevPayload) return { added: [], dropped: [], changed: [], firstVersion: true }
  const added = []
  const dropped = []
  const changed = []
  for (const segment of ['values', 'cognition', 'behavior']) {
    const before = keySet(prevPayload[segment])
    const after = keySet(nextPayload[segment])
    for (const key of after) if (!before.has(key)) added.push(`${segment}:${key}`)
    for (const key of before) if (!after.has(key)) dropped.push(`${segment}:${key}`)
  }
  const prevAnchors = keySet(prevPayload.identity?.anchors)
  for (const key of keySet(nextPayload.identity?.anchors)) if (!prevAnchors.has(key)) added.push(`identity:${key}`)
  return { added, dropped, changed, firstVersion: false }
}

/**
 * 造一版人格卡正文。
 * @param {object} input profile（人设解析结果）/ memory（记忆卡正文）/ prev（上一版正文）/ observationIds
 */
export function buildPersonaCard(input) {
  const { profile, memory, prev = null, observationIds = [] } = input
  const identity = buildIdentity(profile, memory)
  const values = buildValues(profile, memory)
  const cognition = buildCognition(profile, memory)
  const behavior = buildBehavior(profile, memory)
  const payload = { identity, values, cognition, behavior, source: {} }
  const diff = diffPersonaCards(prev, payload)
  payload.source = {
    personaHash: profile?.sourceHash ?? prev?.source?.personaHash ?? null,
    memoryVersion: input.memoryVersion ?? prev?.source?.memoryVersion ?? null,
    observationIds,
  }
  payload.evolution = {
    fromVersion: prev?.source?.cardVersion ?? null,
    firstVersion: diff.firstVersion,
    added: diff.added,
    dropped: diff.dropped,
    observationCount: observationIds.length,
  }
  return payload
}

/** 页面/提示词用的一句话摘要。 */
export function personaCardSummary(payload) {
  if (!payload) return ''
  const { identity, values, cognition, behavior } = payload
  const has = [values, cognition, behavior].map((rows) => (rows ?? []).length)
  return `${identity?.summary ?? '未命名'}｜价值 ${has[0]} · 认知 ${has[1]} · 行为 ${has[2]}`
}
