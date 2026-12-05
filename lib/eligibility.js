/**
 * 鲸歌 · 记忆记录与硬资格过滤（设计 v4.3 §5 / §10）
 *
 * 每条记忆先补齐契约字段，再做「能不能进提示」的硬门槛：
 *   scope（含 timeline）/ 状态 / 有效期 / 替代 / 冲突 / 来源 / 血缘 / 证据 / 分区
 * 这一步只看资格，不排序、不分配预算；权重再高也不能把不合格的记录拉回来。
 *
 * 纯函数：同样的 records / scope / now 得到同样的 kept / excluded。
 */
import { EVIDENCE_KINDS, legacyFields } from './records.js'
import { PARTITIONS } from './scope.js'

export const RECORD_STATUS = Object.freeze([
  'candidate',
  'active',
  'superseded',
  'retracted',
  'expired',
  'stale',
  'disputed',
  'archived',
])

export const ORIGIN_KINDS = Object.freeze([
  'user_event',
  'assistant_event',
  'tool_result',
  'human_curated',
  'plugin_system_snapshot',
  'plugin_derived_summary',
  'plugin_diagnostic',
  'unknown',
])


/** 能进入提示的来源；其余按来源原因码排除。 */
export const ALLOWED_ORIGINS = Object.freeze([
  'user_event',
  'assistant_event',
  'tool_result',
  'human_curated',
])

const BLOCKED_ORIGIN_REASON = Object.freeze({
  plugin_system_snapshot: 'plugin_system_snapshot',
  plugin_derived_summary: 'plugin_derived_summary',
  plugin_diagnostic: 'plugin_diagnostic',
  unknown: 'unknown_provenance',
})

/**
 * 老卡缺字段时的归一：只对白名单内的内部来源做兼容推导；
 * 枚举外来源保持 unknown + 空证据，交给资格过滤送进隔离区。
 */
export function normalizeRecord(record = {}) {
  const fallback = legacyFields(record)
  const relations = record.relations && typeof record.relations === 'object' ? record.relations : {}
  const given = Array.isArray(record.evidence) ? record.evidence : []
  // v2 之前的卡可能带 material/event 这类旧证据种类：不合法就按白名单重推。
  const evidenceOk = given.length > 0 && given.every((row) => row && EVIDENCE_KINDS.includes(row.kind))
  const evidence = evidenceOk ? given : fallback.evidence
  const confidence = evidenceOk && Number.isFinite(Number(record.confidence)) ? Number(record.confidence) : fallback.confidence
  const rawScope = record.scope && typeof record.scope === 'object' ? record.scope : fallback.scope
  // 显式的 null 不是通配：保持 null，让 scope 判定把它当「不匹配」处理。
  const scope = {
    profile: rawScope.profile ?? null,
    owner: rawScope.owner ?? null,
    conversation: rawScope.conversation ?? null,
    timeline: rawScope.timeline ?? null,
    sharePolicy: String(rawScope.sharePolicy ?? 'owner_private'),
  }
  const origin = record.origin && typeof record.origin === 'object' ? record.origin : fallback.origin
  return {
    id: String(record.id ?? ''),
    text: String(record.text ?? ''),
    kind: String(record.kind ?? fallback.kind ?? 'memory'),
    partition: PARTITIONS.includes(record.partition) ? record.partition : 'core',
    title: String(record.title ?? fallback.title ?? ''),
    field: record.field ?? null,
    at: record.at ?? null,
    source: record.source ?? null,
    status: RECORD_STATUS.includes(record.status) ? record.status : fallback.status,
    scope,
    validFrom: record.validFrom ?? fallback.validFrom ?? null,
    validUntil: record.validUntil ?? null,
    verifiedAt: record.verifiedAt ?? null,
    confidence,
    evidence,
    origin,
    egress: record.egress && typeof record.egress === 'object' ? record.egress : { allow: false, reason: 'default_deny' },
    readFrom: record.readFrom && typeof record.readFrom === 'object' ? record.readFrom : null,
    trustTier: String(record.trustTier ?? fallback.trustTier ?? 'unknown'),
    relations: {
      supersedes: Array.isArray(relations.supersedes) ? relations.supersedes.map(String) : [],
      contradicts: Array.isArray(relations.contradicts) ? relations.contradicts.map(String) : [],
      derivedFrom: Array.isArray(relations.derivedFrom) ? relations.derivedFrom.map(String) : [],
    },
    _raw: record,
  }
}

function timeOf(value) {
  const ms = Date.parse(String(value ?? ''))
  return Number.isFinite(ms) ? ms : null
}

function scopeMismatch(record, request) {
  if (!request || !record.scope) return false
  const scope = record.scope
  if (request.profile != null && String(scope.profile ?? '') !== String(request.profile)) return true
  if (request.owner != null && String(scope.owner ?? '') !== String(request.owner)) return true
  const audience = request.audience === 'group' ? 'group' : 'private'
  const conversation = request.conversation ?? null
  const recordConversation = scope.conversation ?? null
  const recordTimeline = scope.timeline == null ? null : String(scope.timeline)
  const requestTimeline = request.timeline == null ? null : String(request.timeline)
  const policy = String(scope.sharePolicy ?? 'owner_private')
  if (recordConversation != null) {
    if (conversation == null || String(recordConversation) !== String(conversation)) return true
    // 会话级记录只能 conversation_private；别的一律视为非法范围。
    if (policy !== 'conversation_private') return true
    // 记录若绑了 timeline，就不许被另一条 timeline 的会话读走。
    if (recordTimeline != null && recordTimeline !== requestTimeline) return true
    return false
  }
  // 跨会话共享必须显式绑定同一个 timeline；request 缺 timeline 就是不可达。
  if (recordTimeline != null) {
    if (requestTimeline == null || recordTimeline !== requestTimeline) return true
  }
  if (policy === 'conversation_private') return true
  if (policy === 'owner_private') return audience !== 'private'
  if (policy === 'group_visible') return false
  return true
}

/**
 * 收集替代与冲突关系。只在候选集合内生效：
 * - A.relations.supersedes 含 B → B 被替代；
 * - A/B 任一方 contradictions 指向对方 → 双方都算冲突。
 * 冲突未裁定前双方都不进（这是硬门槛，不是低分）。
 */
function relationMaps(records) {
  const ids = new Set(records.map((row) => row.id))
  const superseded = new Set()
  const conflicted = new Set()
  for (const row of records) {
    for (const id of row.relations.supersedes) if (ids.has(id)) superseded.add(id)
    for (const id of row.relations.contradicts) {
      if (!ids.has(id)) continue
      conflicted.add(row.id)
      conflicted.add(id)
    }
  }
  return { superseded, conflicted }
}

function originReason(kind) {
  if (ALLOWED_ORIGINS.includes(kind)) return null
  return BLOCKED_ORIGIN_REASON[kind] ?? 'unknown_provenance'
}

/** 血缘里只要有一个被禁来源，整条都拒；断掉的血缘按 unknown 处理。 */
function lineageReason(record, byId, seen = new Set()) {
  if (seen.has(record.id)) return 'unknown_provenance'
  seen.add(record.id)
  for (const parentId of record.relations.derivedFrom) {
    const parent = byId.get(parentId)
    if (!parent) return 'unknown_provenance'
    const blocked = originReason(parent.origin?.kind)
    if (blocked) return blocked
    const nested = lineageReason(parent, byId, seen)
    if (nested) return nested
  }
  return null
}

/**
 * 硬资格过滤。返回：
 *   kept: 合格记录（保持输入顺序）
 *   excluded: [{ id, reason }]
 *   byReason: { reason: count }
 *
 * 检查顺序：scope → 分区 → 来源/血缘 → status → 有效期 → 替代/冲突 → 证据。
 * 原因码与设计文档 §17 一致。
 *
 * @param {object[]} records
 * @param {object} [options]
 * @param {object|null} [options.scope]   请求范围 R（含 conversation / timeline）
 * @param {number} [options.now]
 * @param {'core'|'subagent'} [options.profile]  投影档；core 里 subagent 记录一律不可见
 */
export function eligibilityFilter(records, { scope = null, now = Date.now(), profile = 'core' } = {}) {
  const rows = (Array.isArray(records) ? records : []).map(normalizeRecord)
  const byId = new Map(rows.map((row) => [row.id, row]))
  const { superseded, conflicted } = relationMaps(rows)
  const kept = []
  const excluded = []
  const byReason = {}

  const drop = (row, reason) => {
    excluded.push({ id: row.id, reason })
    byReason[reason] = (byReason[reason] ?? 0) + 1
  }

  for (const row of rows) {
    if (scopeMismatch(row, scope)) {
      drop(row, 'scope_mismatch')
      continue
    }
    // S12：子代理分区不能出现在任何 core 计划里，更进不了 identity。
    if (row.partition === 'subagent' && profile !== 'subagent') {
      drop(row, 'subagent_core_forbidden')
      continue
    }
    const blockedOrigin = originReason(row.origin?.kind)
    if (blockedOrigin) {
      drop(row, blockedOrigin)
      continue
    }
    const blockedLineage = lineageReason(row, byId)
    if (blockedLineage) {
      drop(row, blockedLineage)
      continue
    }
    if (row.status !== 'active') {
      // candidate 尚未确认 → not_ready；disputed 未裁定 → conflict_unresolved。
      const reason = row.status === 'disputed'
        ? 'conflict_unresolved'
        : row.status === 'candidate'
          ? 'not_ready'
          : row.status
      drop(row, reason)
      continue
    }
    const until = timeOf(row.validUntil)
    if (until !== null && until < Number(now)) {
      drop(row, 'expired')
      continue
    }
    const from = timeOf(row.validFrom)
    if (from !== null && from > Number(now)) {
      drop(row, 'not_yet_valid')
      continue
    }
    if (superseded.has(row.id)) {
      drop(row, 'superseded')
      continue
    }
    if (conflicted.has(row.id)) {
      drop(row, 'conflict_unresolved')
      continue
    }
    if (!Array.isArray(row.evidence) || row.evidence.length === 0) {
      drop(row, 'unknown_provenance')
      continue
    }
    kept.push(row._raw)
  }

  return { kept, excluded, byReason }
}
