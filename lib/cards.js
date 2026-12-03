/**
 * DSH-WHALESONG · 三张卡
 *
 * 一个闭环、三张卡，payload 的形状就是需求里那张结构图：
 *
 *   记忆卡   [长期记忆] [遗忘曲线] [记忆事件] [人格基质]
 *   人格卡   [身份认知] [价值体系] [认知模式] [行为模式]
 *   性格卡   [性格特征] [情绪倾向] [交流习惯] [决策倾向]
 *
 * 这里只负责「把解析好的人 + 材料做成 payload」，不封存、不写盘。
 */
import { sha256Hex } from './store.js'

export const DECAY_TIERS = Object.freeze([
  { maxAgeDays: 7, clarity: 100, stage: '鲜明' },
  { maxAgeDays: 14, clarity: 80, stage: '清楚' },
  { maxAgeDays: 30, clarity: 55, stage: '发糊' },
  { maxAgeDays: 90, clarity: 30, stage: '记不清' },
  { maxAgeDays: 180, clarity: 12, stage: '只剩一点' },
  { maxAgeDays: null, clarity: 0, stage: '忘了' },
])

const DAY = 24 * 3600 * 1000

// 记录契约：来源 → 来源类型 / 置信度。新卡全量写，旧卡由 eligibility 兜底。
const ORIGIN_BY_SOURCE = Object.freeze({
  persona: 'human_curated',
  diary: 'assistant_event',
  works: 'assistant_event',
  notes: 'assistant_event',
  people: 'user_event',
  talk: 'user_event',
  seed: 'human_curated',
})
const CONFIDENCE_BY_SOURCE = Object.freeze({
  persona: 1,
  diary: 0.9,
  works: 0.8,
  notes: 0.8,
  people: 0.9,
  talk: 0.8,
  seed: 1,
})
const ORIGIN_BY_EVENT = Object.freeze({
  seed: 'human_curated',
  heard: 'user_event',
  utterance: 'assistant_event',
  judgment: 'assistant_event',
  reflection: 'assistant_event',
  voice: 'user_event',
})

function originOf(kind) {
  return { kind: kind ?? 'unknown', pluginId: null, artifactKind: null }
}

/** 记录契约字段：状态 / 范围 / 有效期 / 证据 / 来源 / 关系。 */
function recordFields({ source, key, at, text, event = false, type = '' } = {}) {
  const origin = event ? ORIGIN_BY_EVENT[type] ?? 'unknown' : ORIGIN_BY_SOURCE[source] ?? 'unknown'
  const confidence = event ? (type === 'heard' || type === 'utterance' ? 0.9 : 0.7) : CONFIDENCE_BY_SOURCE[source] ?? 0.7
  return {
    status: 'active',
    scope: { profile: 'default', conversation: null, owner: 'main' },
    validFrom: at ?? null,
    validUntil: null,
    confidence,
    evidence: [{ sourceId: event ? `fish:${key}` : `${source ?? 'unknown'}:${key ?? String(text ?? '').slice(0, 40)}`, kind: event ? 'event' : 'material', at: at ?? null }],
    origin: originOf(origin),
    relations: { supersedes: [], contradicts: [], derivedFrom: [] },
  }
}

export function clarityOf(at, now = Date.now(), pinned = false) {
  if (pinned) return { clarity: 100, stage: '鲜明' }
  const when = Date.parse(String(at ?? ''))
  if (!Number.isFinite(when)) return { clarity: 100, stage: '鲜明' }
  const ageDays = Math.max(0, (now - when) / DAY)
  const tier = DECAY_TIERS.find((row) => row.maxAgeDays === null || ageDays < row.maxAgeDays)
  return { clarity: tier?.clarity ?? 0, stage: tier?.stage ?? '忘了' }
}

function memoryId(source, text) {
  return `mem-${sha256Hex(`${source}:${text}`).slice(0, 10)}`
}

function atOf(dateText, fallback) {
  const when = Date.parse(String(dateText ?? ''))
  return Number.isFinite(when) ? new Date(when).toISOString() : fallback
}

function longTermRows(profile, materials, now) {
  const rows = []
  const push = (row) => {
    if (!row.text) return
    rows.push({
      id: memoryId(row.source, row.text),
      text: row.text,
      field: row.field,
      key: row.key ?? '',
      at: row.at,
      source: row.source,
      pinned: Boolean(row.pinned),
      archived: false,
      importance: row.importance ?? 3,
      ...recordFields({ source: row.source, key: row.key ?? '', at: row.at, text: row.text }),
      ...clarityOf(row.at, now, row.pinned),
    })
  }

  ;(profile.anchors ?? []).slice(0, 8).forEach((text, index) => {
    push({ text: text.slice(0, 300), field: 'identity', key: `anchor-${index + 1}`, at: now, source: 'persona', pinned: true, importance: 5 })
  })

  for (const entry of (materials.diary ?? []).slice(-30)) {
    push({ text: entry.text.slice(0, 300), field: 'experience', key: entry.date, at: atOf(entry.date, now), source: 'diary', importance: 4 })
  }
  for (const entry of (materials.works ?? []).slice(-14)) {
    push({ text: entry.text.slice(0, 200), field: 'work', key: entry.date, at: atOf(entry.date, now), source: 'works', importance: 3 })
  }
  for (const person of (materials.people ?? []).slice(0, 40)) {
    const text = `${person.name}${person.firstSeen ? `（第一次见：${person.firstSeen}）` : ''}`
    push({ text, field: 'relation', at: now, source: 'people', importance: 2 })
  }
  for (const note of (materials.notes ?? []).slice(-20)) {
    push({ text: note.text.slice(0, 160), field: 'note', at: now, source: 'notes', importance: 2 })
  }
  return rows
}

function eventRows(materials) {
  return (materials.events ?? []).map((event) => ({
    id: `fish:${event.id}`,
    at: event.at,
    source: event.source,
    kind: event.type,
    text: String(event.text ?? '').slice(0, 1000),
    weight: event.type === 'utterance' ? 2 : 1,
    ...recordFields({ source: event.source, key: event.id, at: event.at, text: event.text, event: true, type: event.type }),
  }))
}

/** 记忆卡：长期记忆 + 遗忘曲线 + 记忆事件 + 人格基质 */
export function makeMemoryCard({ profile = {}, materials = {}, now = Date.now(), decay = {} } = {}) {
  const longTerm = longTermRows(profile, materials, now)
  const events = eventRows(materials)
  return {
    schema: 'dsh-whalesong/payload@1',
    section: 'memory',
    longTerm,
    decay: {
      lastRunAt: new Date(now).toISOString(),
      intervalDays: Number(decay.intervalDays ?? 7),
      archiveAfterDays: Number(decay.archiveAfterDays ?? 180),
      tiers: DECAY_TIERS,
    },
    events,
    substrate: { ...(profile.substrate ?? {}) },
    totals: {
      memories: longTerm.length,
      events: events.length,
      people: materials.people?.length ?? 0,
      diary: materials.diary?.length ?? 0,
      works: materials.works?.length ?? 0,
    },
  }
}

/** 人格卡：身份认知 + 价值体系 + 认知模式 + 行为模式 */
export function makePersonaCard({ profile = {}, materials = {}, now = Date.now() } = {}) {
  const identity = {
    name: profile.name ?? '',
    age: profile.age ?? '',
    role: profile.role ?? '',
    summary: profile.summary ?? '',
    anchors: (profile.anchors ?? []).slice(0, 8),
  }
  const values = (profile.values ?? []).map((row) => ({ key: row.key, text: row.text, weight: row.weight ?? 3, source: row.source ?? profile.source ?? '' }))
  const cognition = (profile.cognition ?? []).map((row) => ({ key: row.key, text: row.text, kind: row.kind ?? 'judgment', at: row.at ?? '' }))
  const behavior = (profile.behavior ?? []).map((row) => ({ key: row.key, text: row.text }))
  return {
    schema: 'dsh-whalesong/payload@1',
    section: 'persona',
    identity,
    values,
    cognition,
    behavior,
    source: {
      fishRoot: materials.root ?? '',
      personaSource: profile.source ?? 'none',
      chars: profile.chars ?? 0,
      builtAt: new Date(now).toISOString(),
    },
    evolution: {
      fromVersion: null,
      firstVersion: 1,
      added: [...values.map((row) => row.key), ...cognition.map((row) => row.key), ...behavior.map((row) => row.key)],
      dropped: [],
      observationCount: materials.diary?.length ?? 0,
    },
  }
}

/** 性格卡：性格特征 + 情绪倾向 + 交流习惯 + 决策倾向 */
export function makeCharacterCard({ profile = {}, materials = {}, now = Date.now() } = {}) {
  const traits = (profile.traits ?? []).map((row) => ({ key: row.key, text: row.text, strength: row.strength ?? 50, dim: row.dim ?? '' }))
  const emotions = (profile.emotions ?? []).map((row) => ({ key: row.key, trigger: row.trigger, response: row.response, strength: row.strength ?? 50 }))
  const speech = {
    style: profile.speech?.style ?? '',
    sentenceLength: Number(profile.speech?.sentenceLength ?? 20),
    punctuation: profile.speech?.punctuation ?? '',
    catchphrases: (profile.speech?.catchphrases ?? []).slice(0, 6),
    maxParts: Number(profile.speech?.maxParts ?? 4),
    rules: (profile.speech?.rules ?? []).slice(0, 6),
  }
  const decisions = (profile.decisions ?? []).map((row) => ({ key: row.key, rule: row.rule, kind: row.kind ?? '边界' }))
  return {
    schema: 'dsh-whalesong/payload@1',
    section: 'character',
    traits,
    emotions,
    speech,
    decisions,
    source: {
      fishRoot: materials.root ?? '',
      personaSource: profile.source ?? 'none',
      builtAt: new Date(now).toISOString(),
    },
    evolution: {
      fromVersion: null,
      firstVersion: 1,
      added: [...traits.map((row) => row.key), ...decisions.map((row) => row.key)],
      dropped: [],
      observationCount: materials.talk?.length ?? 0,
    },
  }
}

/** 一次生三张。 */
export function buildCards({ profile, materials, now = Date.now(), config = {} } = {}) {
  const decay = {
    intervalDays: config.decayIntervalDays,
    archiveAfterDays: config.archiveAfterDays,
  }
  return {
    memory: makeMemoryCard({ profile, materials, now, decay }),
    persona: makePersonaCard({ profile, materials, now }),
    character: makeCharacterCard({ profile, materials, now }),
  }
}
