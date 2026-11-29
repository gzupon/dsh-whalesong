/**
 * 鱼的记忆 · 执行器
 *
 * 一轮循环只做一件事：把「事件 + 记忆前 N 条 + 人格卡 + 性格卡」摊成简报，
 * 拿回一条 ≤100 字的第一人称观察，然后落地：遗忘 → 追加记忆 → 长新人格卡/性格卡 → 回流基质。
 *
 * 观察文字有两个来源：宿主模型（默认）或确定性兜底（无模型/测试）。
 * 两条路走同一套落地代码，保证「没模型也能闭环」。
 */
import { appendMemory, applyDecay, clarityOf, topMemories } from './memory-card.js'
import { buildPersonaCard } from './persona-card.js'
import { buildCharacterCard } from './character-card.js'

/** 观察文字的下限/上限与清洗。 */
export function validateObservation(text, options = {}) {
  const maxChars = Number(options.maxChars ?? 100)
  const cleaned = String(text ?? '')
    .replace(/\s+/g, ' ')
    .trim()
  if (!cleaned) return { ok: false, reason: 'empty', text: '', chars: 0, maxChars }
  if (cleaned.length > maxChars) {
    return { ok: false, reason: 'too-long', text: cleaned.slice(0, maxChars), chars: cleaned.length, maxChars }
  }
  if (!/^我/.test(cleaned)) {
    return { ok: false, reason: 'not-first-person', text: cleaned, chars: cleaned.length, maxChars }
  }
  return { ok: true, reason: 'ok', text: cleaned, chars: cleaned.length, maxChars }
}

function clip(text, max) {
  const value = String(text ?? '')
  return value.length <= max ? value : `${value.slice(0, Math.max(0, max - 1))}…`
}

/**
 * 摊简报：给模型读的那一屏。
 * @param {object} input events / memory / personaCard / characterCard / recallTop / maxChars
 */
export function buildBrief(input) {
  const now = input.now ?? Date.now()
  const recallTop = Math.max(1, Number(input.recallTop ?? 12))
  const memoryRows = topMemories(input.memory, recallTop, now).map((entry) => ({
    id: entry.id,
    text: clip(entry.text, 120),
    clarity: entry.clarity,
    stage: entry.stage ?? '',
    pinned: Boolean(entry.pinned),
    at: entry.at,
  }))
  const events = (input.events ?? []).slice(-12).map((event) => ({
    id: event.id,
    at: event.at,
    source: event.source,
    text: clip(event.text, 120),
  }))
  const chars = Number(input.maxChars ?? 100)
  return {
    at: new Date(now).toISOString(),
    instruction: [
      '读下面这份简报，写一条第一人称观察，只写一条。',
      `要求：以「我」开头，不超过 ${chars} 字；写感受或变化，不要复述原文；不编造简报里没有的事。`,
      '写回用 fish_revise，evidence 填你依据的事件 id 或记忆 id。',
    ].join('\n'),
    events,
    memories: memoryRows,
    personaCard: input.personaCard ?? null,
    characterCard: input.characterCard ?? null,
    substrate: input.memory?.substrate ?? null,
    quota: input.quota ?? null,
  }
}

/** 没有模型时的兜底观察：只用简报里的东西，不编。 */
export function deterministicObservation(brief, maxChars = 100) {
  const memory = brief?.memories?.[0]
  const second = brief?.memories?.[1]
  const event = brief?.events?.[brief.events.length - 1]
  const subject = memory?.text ?? event?.text ?? '这一天'
  const tail = second?.text ? `还想起${clip(second.text, 18)}` : '先记着'
  const text = `我把${clip(subject, 34)}记牢了，${tail}。`
  return clip(text, maxChars)
}

/** 证据校验：只认真的存在的事件 id / 记忆 id。 */
export function checkEvidence(evidence, known) {
  const ids = (evidence ?? []).map((item) => (typeof item === 'string' ? item : item?.id)).filter(Boolean)
  const unknown = ids.filter((id) => !known.has(id))
  return { ok: ids.length > 0 && unknown.length === 0, ids, unknown }
}

/**
 * 落地一轮：遗忘 → 追加记忆 → 出新人格卡/性格卡正文。
 * 纯函数：不落盘，落盘交给调用方（方便测）。
 */
export function synthesizeCycle(input) {
  const {
    memory,
    personaProfile,
    personaPayload,
    characterPayload,
    observation,
    evidence = [],
    now = Date.now(),
    observationId,
    options = {},
  } = input

  const decay = applyDecay(memory, now, {
    intervalDays: options.intervalDays,
    archiveAfterDays: options.archiveAfterDays,
  })
  const appended = appendMemory(decay.payload, {
    id: observationId,
    text: observation,
    at: new Date(now).toISOString(),
    source: 'cycle',
    importance: 2,
  })

  const memoryVersion = Number(input.memoryVersion ?? 0) + 1
  const nextPersonaPayload = buildPersonaCard({
    profile: personaProfile,
    memory: appended.payload,
    prev: personaPayload ?? null,
    memoryVersion,
    observationIds: evidence,
  })
  const nextCharacterPayload = buildCharacterCard({
    profile: personaProfile,
    memory: appended.payload,
    personaCard: nextPersonaPayload,
    prev: characterPayload ?? null,
    personaCardVersion: Number(input.personaVersion ?? 0) + 1,
    observationIds: evidence,
  })

  return {
    memory: appended.payload,
    entry: appended.entry,
    persona: nextPersonaPayload,
    character: nextCharacterPayload,
    decay: { changed: decay.changed, archived: decay.archived, forgotten: decay.forgotten },
    memoryVersion,
    personaVersion: Number(input.personaVersion ?? 0) + 1,
    characterVersion: Number(input.characterVersion ?? 0) + 1,
  }
}

/** 页面上的「最近记得」：带清晰度的一屏。 */
export function recentMemories(memory, limit = 8, now = Date.now()) {
  return topMemories(memory, limit, now).map((entry) => ({
    id: entry.id,
    text: entry.text,
    clarity: clarityOf(entry, now),
    pinned: Boolean(entry.pinned),
    at: entry.at,
  }))
}
