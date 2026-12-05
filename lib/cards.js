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
import { makeRecordFields } from './records.js'
import { SIZE_CAPS, splitAtomic } from './write.js'

export const DECAY_TIERS = Object.freeze([
  { maxAgeDays: 7, clarity: 100, stage: '鲜明' },
  { maxAgeDays: 14, clarity: 80, stage: '清楚' },
  { maxAgeDays: 30, clarity: 55, stage: '发糊' },
  { maxAgeDays: 90, clarity: 30, stage: '记不清' },
  { maxAgeDays: 180, clarity: 12, stage: '只剩一点' },
  { maxAgeDays: null, clarity: 0, stage: '忘了' },
])

const DAY = 24 * 3600 * 1000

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
    const base = makeRecordFields({ source: row.source, key: row.key ?? '', at: row.at, text: row.text })
    const cap = SIZE_CAPS[base.kind] ?? SIZE_CAPS.memory
    // C5：超过尺寸帽按句拆成完整句子，不 slice；单句超帽时留给 build 的写入契约拒收。
    const pieces = splitAtomic(row.text, cap)
    if (!pieces) return
    pieces.forEach((piece, index) => {
      const key = index === 0 ? String(row.key ?? '') : (String(row.key ?? '') ? `${row.key}#${index + 1}` : `part-${index + 1}`)
      const fields = makeRecordFields({ source: row.source, key, at: row.at, text: piece })
      rows.push({
        id: memoryId(row.source, piece),
        text: piece,
        field: row.field,
        key,
        at: row.at,
        source: row.source,
        pinned: Boolean(row.pinned),
        archived: false,
        importance: row.importance ?? 3,
        ...fields,
        ...clarityOf(row.at, now, row.pinned),
      })
    })
  }

  ;(profile.anchors ?? []).slice(0, 8).forEach((text, index) => {
    push({ text, field: 'identity', key: `anchor-${index + 1}`, at: now, source: 'persona', pinned: true, importance: 5 })
  })

  for (const entry of (materials.diary ?? []).slice(-30)) {
    push({ text: entry.text, field: 'experience', key: entry.date, at: atOf(entry.date, now), source: 'diary', importance: 4 })
  }
  for (const entry of (materials.works ?? []).slice(-14)) {
    push({ text: entry.text, field: 'work', key: entry.date, at: atOf(entry.date, now), source: 'works', importance: 3 })
  }
  for (const person of (materials.people ?? []).slice(0, 40)) {
    const text = `${person.name}${person.firstSeen ? `（第一次见：${person.firstSeen}）` : ''}`
    push({ text, field: 'relation', at: now, source: 'people', importance: 2 })
  }
  for (const note of (materials.notes ?? []).slice(-20)) {
    push({ text: note.text, field: 'note', at: now, source: 'notes', importance: 2 })
  }
  return rows
}

function eventRows(materials) {
  const rows = []
  for (const event of materials.events ?? []) {
    const text = String(event.text ?? '')
    const pieces = splitAtomic(text, SIZE_CAPS.event) ?? [text]
    pieces.forEach((piece, index) => {
      const id = index === 0 ? `fish:${event.id}` : `fish:${event.id}#part${index + 1}`
      rows.push({
        id,
        at: event.at,
        source: event.source,
        kind: event.type,
        text: piece,
        weight: event.type === 'utterance' ? 2 : 1,
        ...makeRecordFields({ source: event.source, key: event.id, at: event.at, text: piece, event: true, type: event.type }),
        type: event.type,
      })
    })
  }
  return rows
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
