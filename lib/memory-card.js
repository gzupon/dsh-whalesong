/**
 * 鱼的记忆 · 记忆卡
 *
 * 四块：长期记忆 longTerm、遗忘曲线 decay、记忆事件 events、人格基质 substrate。
 * 遗忘是「按年龄算清晰度」的确定性函数，不靠随机，可复算。
 */

export const SUBSTRATE_DIMS = ['curiosity', 'caution', 'warmth', 'independence', 'playfulness', 'persistence']

export const SUBSTRATE_LABEL = {
  curiosity: '好奇',
  caution: '戒备',
  warmth: '温软',
  independence: '主见',
  playfulness: '跳脱',
  persistence: '较真',
}

/** 清晰度档位：从新到旧依次降档。 */
export const CLARITY_TIERS = [
  { maxAgeDays: 7, clarity: 100, stage: '鲜明' },
  { maxAgeDays: 14, clarity: 80, stage: '清楚' },
  { maxAgeDays: 30, clarity: 55, stage: '发糊' },
  { maxAgeDays: 90, clarity: 30, stage: '记不清' },
  { maxAgeDays: 180, clarity: 12, stage: '只剩一点' },
  { maxAgeDays: Infinity, clarity: 0, stage: '忘了' },
]

const DAY_MS = 24 * 60 * 60 * 1000

function ageDays(entry, now) {
  const at = Date.parse(entry.at)
  if (!Number.isFinite(at)) return 0
  return Math.max(0, (now - at) / DAY_MS)
}

/** 一条记忆当下的清晰度：pinned 恒 100，其余按年龄档位。 */
export function clarityOf(entry, now = Date.now()) {
  if (entry.pinned) return 100
  const days = ageDays(entry, now)
  const tier = CLARITY_TIERS.find((item) => days < item.maxAgeDays) ?? CLARITY_TIERS[CLARITY_TIERS.length - 1]
  return tier.clarity
}

export function stageOf(clarity) {
  if (clarity >= 100) return '鲜明'
  if (clarity >= 80) return '清楚'
  if (clarity >= 55) return '发糊'
  if (clarity >= 30) return '记不清'
  if (clarity > 0) return '只剩一点'
  return '忘了'
}

/** 人设线索 → 六维基质的初值（50 起步，命中线索就偏一点）。 */
export function deriveSubstrate(profile) {
  const base = Object.fromEntries(SUBSTRATE_DIMS.map((dim) => [dim, 50]))
  const counts = profile?.counts ?? {}
  const bump = (dim, by) => {
    base[dim] = Math.max(0, Math.min(100, base[dim] + by))
  }
  bump('curiosity', (counts.cognition ?? 0) * 4)
  bump('caution', (counts.boundaries ?? 0) * 6)
  bump('warmth', (counts.values ?? 0) * 4)
  bump('independence', (counts.decisions ?? 0) * 3)
  bump('playfulness', (counts.traits ?? 0) * 3)
  bump('persistence', (counts.behavior ?? 0) * 2)
  return base
}

/** 记忆事件里出现的词往基质上推一点点，单项单次最多 ±3。 */
const SUBSTRATE_CUES = [
  { dim: 'curiosity', re: /(想弄明白|好奇|查|试了|发现|翻到|研究)/, by: 2 },
  { dim: 'caution', re: /(小心|风险|备份|别碰|边界|死档|校验)/, by: 2 },
  { dim: 'warmth', re: /(主人|谢谢|陪|关心|软|温柔|哄)/, by: 2 },
  { dim: 'independence', re: /(不同意|我觉得不对|拒绝|不顺着|自己的主意)/, by: 2 },
  { dim: 'playfulness', re: /(逗|笑死|梗|抽象|皮|胡说)/, by: 2 },
  { dim: 'persistence', re: /(还是没|继续|又试|较真|没放弃)/, by: 2 },
]

export function nudgeSubstrate(substrate, text) {
  const next = { ...substrate }
  for (const cue of SUBSTRATE_CUES) {
    if (!cue.re.test(text)) continue
    next[cue.dim] = Math.max(0, Math.min(100, (next[cue.dim] ?? 50) + cue.by))
  }
  return next
}

/** 人设 → 初始长期记忆：有多少线索就记多少条，标成 pinned=false、来源 persona。 */
function seedLongTerm(profile, now) {
  const rows = []
  let index = 0
  for (const [field, list] of Object.entries(profile?.sections ?? {})) {
    for (const item of list) {
      index += 1
      rows.push({
        id: `mem-seed-${index}`,
        text: item.text,
        field,
        key: item.key,
        at: now,
        source: 'persona',
        clarity: 100,
        pinned: index <= 3,
        archived: false,
        importance: index <= 3 ? 3 : 1,
      })
    }
  }
  return rows
}

/** 造第一版记忆卡正文。 */
export function createMemoryCard(profile, now, options = {}) {
  const { intervalDays = 7, archiveAfterDays = 30 } = options
  const longTerm = seedLongTerm(profile, now)
  return {
    personaHash: profile?.sourceHash ?? null,
    longTerm,
    decay: {
      lastRunAt: now,
      intervalDays,
      archiveAfterDays,
      tiers: CLARITY_TIERS.map((tier) => ({ maxAgeDays: tier.maxAgeDays, clarity: tier.clarity, stage: tier.stage })),
    },
    events: (profile?.sections?.identity ?? []).slice(0, 5).map((item, i) => ({
      id: `evt-seed-${i + 1}`,
      at: now,
      source: 'persona',
      kind: 'seed',
      text: item.text,
      weight: 1,
    })),
    substrate: deriveSubstrate(profile),
    totals: { memories: longTerm.length, events: 2, observations: 0 },
  }
}

/**
 * 遗忘曲线评估：重算每条记忆的清晰度；判定是否归档（只改标记，不删原文）。
 * @returns {{payload: object, changed: number, archived: number, forgotten: number}}
 */
export function applyDecay(payload, now = Date.now(), options = {}) {
  const archiveAfterDays = Number(options.archiveAfterDays ?? payload?.decay?.archiveAfterDays ?? 30)
  const intervalDays = Number(options.intervalDays ?? payload?.decay?.intervalDays ?? 7)
  const longTerm = (payload?.longTerm ?? []).map((entry) => {
    const clarity = clarityOf(entry, now)
    const days = ageDays(entry, now)
    const archived = entry.archived
      ? true
      : !entry.pinned && clarity <= 0 && days > archiveAfterDays
    return { ...entry, clarity, archived }
  })
  const archived = longTerm.filter((entry) => entry.archived).length
  const forgotten = longTerm.filter((entry) => entry.clarity <= 0).length
  const changedBefore = (payload?.longTerm ?? []).filter(
    (entry, index) => entry.clarity !== longTerm[index].clarity || entry.archived !== longTerm[index].archived,
  ).length
  return {
    payload: {
      ...payload,
      longTerm,
      decay: { ...(payload?.decay ?? {}), lastRunAt: new Date(now).toISOString(), intervalDays, archiveAfterDays },
    },
    changed: changedBefore,
    archived,
    forgotten,
  }
}

/** 追加一条记忆（观察落地用）：pinned 不参与衰减。 */
export function appendMemory(payload, input) {
  const entry = {
    id: input.id,
    text: input.text,
    field: 'observation',
    key: input.key ?? '观察',
    at: input.at,
    source: input.source ?? 'cycle',
    clarity: 100,
    pinned: Boolean(input.pinned),
    archived: false,
    importance: Number(input.importance ?? 2),
  }
  const longTerm = [...(payload?.longTerm ?? []), entry]
  return {
    payload: {
      ...payload,
      longTerm,
      substrate: nudgeSubstrate(payload?.substrate ?? {}, input.text),
      totals: {
        memories: longTerm.length,
        events: Number(payload?.totals?.events ?? 0),
        observations: Number(payload?.totals?.observations ?? 0) + 1,
      },
    },
    entry,
  }
}

/** 取「记忆卡前 N 条」：pinned 优先、清晰度高优先、归档不要。 */
export function topMemories(payload, limit = 12, now = Date.now()) {
  const rows = (payload?.longTerm ?? []).filter((entry) => !entry.archived)
  return rows
    .map((entry) => ({ ...entry, clarity: clarityOf(entry, now) }))
    .sort((a, b) => {
      if (Boolean(b.pinned) !== Boolean(a.pinned)) return b.pinned ? 1 : -1
      if (b.clarity !== a.clarity) return b.clarity - a.clarity
      return String(b.at).localeCompare(String(a.at))
    })
    .slice(0, Math.max(0, limit))
}

/** 字面检索：中文 bigram + ASCII 词，命中计分。 */
export function searchMemories(payload, query, limit = 5, now = Date.now()) {
  const q = String(query ?? '').toLowerCase().trim()
  if (!q) return []
  const grams = new Set()
  for (const word of q.match(/[a-z0-9_]{2,}/g) ?? []) grams.add(word)
  const cjk = q.replace(/[^\u4e00-\u9fa5]/g, '')
  for (let i = 0; i < cjk.length - 1; i += 1) grams.add(cjk.slice(i, i + 2))
  const dict = Array.from(grams)
  return (payload?.longTerm ?? [])
    .map((entry) => {
      const text = String(entry.text).toLowerCase()
      let score = 0
      for (const gram of dict) if (text.includes(gram)) score += gram.length
      return { entry, score }
    })
    .filter((hit) => hit.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, Math.max(1, limit))
    .map((hit) => ({ ...hit.entry, clarity: clarityOf(hit.entry, now), score: hit.score }))
}

export function memoryStats(payload, now = Date.now()) {
  const rows = payload?.longTerm ?? []
  const active = rows.filter((entry) => !entry.archived)
  const buckets = { 鲜明: 0, 清楚: 0, 发糊: 0, 记不清: 0, 只剩一点: 0, 忘了: 0 }
  for (const entry of active) buckets[stageOf(clarityOf(entry, now))] += 1
  return {
    memories: rows.length,
    active: active.length,
    archived: rows.length - active.length,
    pinned: rows.filter((entry) => entry.pinned).length,
    events: Number(payload?.totals?.events ?? payload?.events?.length ?? 0),
    observations: Number(payload?.totals?.observations ?? 0),
    buckets,
    chars: active.reduce((sum, entry) => sum + String(entry.text).length, 0),
    substrate: payload?.substrate ?? deriveSubstrate(null),
  }
}
