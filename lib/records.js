/**
 * 鲸歌 · 记忆记录契约（设计 v4.3 §5 / §10）
 *
 * 纯规则，不调模型：
 *   kind        identity / memory / event（层归属留到计划期）
 *   partition   core | subagent；subagent 永不进三卡、永不进 identity
 *   title       写入期规则生成，≤40 字，供索引线索
 *   scope       { profile, owner, conversation, timeline, sharePolicy }
 *   evidence    kind 属于固定枚举；confidence 由证据等级推导，不接受自报数字
 *   origin      来源类型与插件血缘
 *   trustTier   verified / user_asserted / model_generated / external_untrusted / unknown
 *   verifiedAt  最近一次证据核验通过的时间；没有核验就是 null（排序回退 validFrom）
 *
 * 旧卡（缺这些字段）只对白名单内的内部来源做兼容推导；来源不明一律 unknown，
 * 由资格过滤送进隔离区，不能洗成用户事实。
 */

export const RECORD_KINDS = Object.freeze(['identity', 'memory', 'event'])

export const EVIDENCE_KINDS = Object.freeze([
  'user_explicit',
  'user_implicit',
  'tool_verified',
  'human_curated',
  'model_inference',
  'external_source',
])

export const EVIDENCE_CONFIDENCE = Object.freeze({
  user_explicit: 0.9,
  human_curated: 0.9,
  tool_verified: 0.85,
  user_implicit: 0.6,
  external_source: 0.5,
  model_inference: 0.4,
})

const ORIGIN_BY_MATERIAL = Object.freeze({
  persona: 'human_curated',
  seed: 'human_curated',
  people: 'user_event',
  talk: 'user_event',
  diary: 'assistant_event',
  works: 'assistant_event',
  notes: 'assistant_event',
})

const ORIGIN_BY_EVENT = Object.freeze({
  seed: 'human_curated',
  heard: 'user_event',
  utterance: 'assistant_event',
  judgment: 'assistant_event',
  reflection: 'assistant_event',
  voice: 'user_event',
})

const EVIDENCE_BY_MATERIAL = Object.freeze({
  persona: 'human_curated',
  seed: 'human_curated',
  people: 'user_implicit',
  talk: 'user_implicit',
  diary: 'model_inference',
  works: 'model_inference',
  notes: 'model_inference',
})

const EVIDENCE_BY_EVENT = Object.freeze({
  seed: 'human_curated',
  heard: 'user_explicit',
  utterance: 'model_inference',
  judgment: 'model_inference',
  reflection: 'model_inference',
  voice: 'user_implicit',
})

const KIND_BY_MATERIAL = Object.freeze({
  persona: 'identity',
  seed: 'identity',
  people: 'memory',
  talk: 'memory',
  diary: 'memory',
  works: 'memory',
  notes: 'memory',
})

const EVENT_KINDS = new Set(Object.keys(ORIGIN_BY_EVENT))

// dsh-fish 里「群友/外客说的那一句」落成 voice。它不是主人的话，回读后也只能是
// 外部来源、子代理分区——S9/S12 要求 /say 回读仍标 subagent，不进 core。
const EXTERNAL_EVENT_TYPES = new Set(['voice'])

/** 标题：折叠空白，取第一句，最多 40 字。纯规则，不生成摘要。 */
export function titleOf(text, max = 40) {
  const plain = String(text ?? '').replace(/\s+/g, ' ').trim()
  if (!plain) return ''
  const first = plain.split(/[。！？!?；;\n]/)[0].trim() || plain
  return first.slice(0, max)
}

/** 多条独立证据：首条按等级，每条额外 +0.05，上限 0.95。 */
export function confidenceOf(evidenceKinds) {
  const kinds = (Array.isArray(evidenceKinds) ? evidenceKinds : []).filter((kind) => EVIDENCE_KINDS.includes(kind))
  if (kinds.length === 0) return null
  const base = Math.max(...kinds.map((kind) => EVIDENCE_CONFIDENCE[kind]))
  return Math.min(0.95, Number((base + (kinds.length - 1) * 0.05).toFixed(2)))
}

export function trustTierOf(originKind, evidenceKinds = []) {
  const kinds = evidenceKinds.filter((kind) => EVIDENCE_KINDS.includes(kind))
  if (kinds.includes('external_source')) return 'external_untrusted'
  if (kinds.includes('tool_verified') || kinds.includes('human_curated')) return 'verified'
  if (kinds.includes('user_explicit') || kinds.includes('user_implicit')) return 'user_asserted'
  if (kinds.includes('model_inference') || originKind === 'assistant_event') return 'model_generated'
  return 'unknown'
}

function evidenceKindForMaterial(source) {
  return EVIDENCE_BY_MATERIAL[source] ?? null
}

function evidenceKindForEvent(type) {
  return EVIDENCE_BY_EVENT[type] ?? null
}

/**
 * 新记录的契约字段。来源不在白名单时返回 origin=unknown、evidence=[]，
 * 由资格过滤淘汰。
 */
export function makeRecordFields({ source = '', key = '', at = null, text = '', event = false, type = '' } = {}) {
  const external = event === true && EXTERNAL_EVENT_TYPES.has(String(type))
  const originKind = external
    ? 'user_event'
    : event
      ? ORIGIN_BY_EVENT[type] ?? 'unknown'
      : ORIGIN_BY_MATERIAL[source] ?? 'unknown'
  const evidenceKind = external ? 'external_source' : event ? evidenceKindForEvent(type) : evidenceKindForMaterial(source)
  const evidence = evidenceKind
    ? [{ sourceId: event ? `fish:${key}` : `${source || 'unknown'}:${key || String(text).slice(0, 40)}`, kind: evidenceKind, at }]
    : []
  return {
    kind: event ? 'event' : KIND_BY_MATERIAL[source] ?? 'memory',
    partition: external ? 'subagent' : 'core',
    hardBoundary: !event && source === 'persona',
    title: titleOf(text),
    status: 'active',
    scope: { profile: 'default', owner: 'main', conversation: null, timeline: null, sharePolicy: 'owner_private' },
    validFrom: at ?? null,
    validUntil: null,
    verifiedAt: null,
    confidence: confidenceOf(evidence.map((row) => row.kind)),
    evidence,
    origin: external
      ? { kind: originKind, pluginId: 'dsh-fish:voice', artifactKind: 'guest_voice' }
      : { kind: originKind, pluginId: null, artifactKind: null },
    egress: { allow: false, reason: 'default_deny' },
    relations: { supersedes: [], contradicts: [], derivedFrom: [] },
    readFrom: null,
    trustTier: trustTierOf(originKind, evidence.map((row) => row.kind)),
  }
}

function legacyIsEvent(record) {
  return EVENT_KINDS.has(String(record?.kind ?? '')) && String(record?.id ?? '').startsWith('fish:')
}

/**
 * 旧卡缺字段时的推导：
 * - 白名单内来源 → 按同一张表补 kind/origin/evidence/confidence/trustTier；
 * - 枚举外来源 → origin unknown + evidence []，进入隔离，不默认 active/user_event。
 */
export function legacyFields(record = {}) {
  const event = legacyIsEvent(record)
  const type = event ? String(record.kind) : ''
  const source = String(record.source ?? '')
  const external = event && EXTERNAL_EVENT_TYPES.has(type)
  const originKind = external
    ? 'user_event'
    : event
      ? ORIGIN_BY_EVENT[type] ?? 'unknown'
      : ORIGIN_BY_MATERIAL[source] ?? 'unknown'
  const evidenceKind = external ? 'external_source' : event ? evidenceKindForEvent(type) : evidenceKindForMaterial(source)
  const evidence = evidenceKind
    ? [{ sourceId: event ? `fish:${String(record.id).replace(/^fish:/, '')}` : source, kind: evidenceKind, at: record.at ?? null }]
    : []
  return {
    kind: event ? 'event' : KIND_BY_MATERIAL[source] ?? 'memory',
    partition: external ? 'subagent' : 'core',
    hardBoundary: !event && source === 'persona',
    title: titleOf(record.text),
    status: 'active',
    scope: { profile: 'default', owner: 'main', conversation: null, timeline: null, sharePolicy: 'owner_private' },
    validFrom: record.at ?? null,
    validUntil: null,
    verifiedAt: null,
    confidence: confidenceOf(evidence.map((row) => row.kind)),
    evidence,
    origin: external
      ? { kind: originKind, pluginId: 'dsh-fish:voice', artifactKind: 'guest_voice' }
      : { kind: originKind, pluginId: null, artifactKind: null },
    egress: { allow: false, reason: 'default_deny' },
    relations: { supersedes: [], contradicts: [], derivedFrom: [] },
    readFrom: null,
    trustTier: trustTierOf(originKind, evidence.map((row) => row.kind)),
  }
}
