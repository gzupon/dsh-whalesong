/**
 * 鱼的记忆 · 兼容层契约（文档 1 §7 的六个接口）
 *
 * 只在鱼的记忆内部实现，不改 dsh-fish 一行。
 * 全部接口都遵守：
 *   - 写入必留审计（带 hash 链）
 *   - 记录必带 content_hash、persona_id、source_event_ids
 *   - 只追加，不原地改写；封存/恢复是「追加一条操作」，不改旧记录
 *
 * 当前没有任何插件在调用这些接口（审查报告 §1.2 已确认 dsh-fish 零调用），
 * 它们提供给：未来的认知层、外部 Agent、以及 memory-map 之类的只读消费者。
 */
import fs from 'node:fs'
import path from 'node:path'
import { appendJsonl, canonicalJson, readJson, readJsonl, sha256Hex, writeJson } from './store.js'
import { chainAudit, tailHash } from './auditchain.js'
import { dedupeHits, resolveQuota, shapeRetrieval } from './quota.js'

export const COGNITION_KINDS = ['judgment', 'reflection', 'verification']
export const CONTRACT_VERSION = 'fish-memory/contract@1'

function id(prefix) {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
}

function clip(value, max) {
  const text = String(value ?? '').trim()
  return text.length <= max ? text : `${text.slice(0, Math.max(0, max - 1))}…`
}

function bigramScore(query, text) {
  const q = String(query ?? '').toLowerCase().replace(/[^\u4e00-\u9fa5a-z0-9]/g, '')
  const t = String(text ?? '').toLowerCase()
  if (!q) return 0
  let hit = 0
  let total = 0
  for (let index = 0; index < q.length - 1; index += 1) {
    const gram = q.slice(index, index + 2)
    total += 1
    if (t.includes(gram)) hit += 1
  }
  return total === 0 ? 0 : hit / total
}

/** 契约层：读写都在当前包目录内，跨包一律拒绝。 */
export function createContract(host) {
  const engine = host?.engine
  if (!engine) throw new Error('contract needs engine')
  const now = () => (typeof engine.now === 'function' ? engine.now() : Date.now())
  const root = engine.files.root
  const packId = path.basename(root)
  const files = {
    events: engine.files.events,
    memories: engine.files.memories,
    cognitions: path.join(root, 'cognitions.jsonl'),
    seals: path.join(root, 'seals.jsonl'),
    requests: path.join(root, 'change-requests.json'),
  }

  /** store.readJsonl 返回 { rows, bad }；这里统一取数组。 */
  const rowsOf = (file) => {
    const result = readJsonl(file)
    if (Array.isArray(result)) return result
    return Array.isArray(result?.rows) ? result.rows : []
  }

  function audit(action, payload) {
    try {
      const prev = tailHash(rowsOf(path.join(root, 'audit.jsonl')))
      const record = chainAudit(
        { at: new Date(now()).toISOString(), kind: 'plugin', action, digest: clip(payload?.digest ?? action, 160), meta: payload?.meta ?? null },
        prev,
      )
      appendJsonl(path.join(root, 'audit.jsonl'), record)
      return record
    } catch {
      return null
    }
  }

  /** 包隔离：只允许当前包；给了别的包一律拒绝。 */
  function checkPersona(personaId) {
    const wanted = String(personaId ?? '').trim()
    if (!wanted) return { ok: true, personaId: packId }
    if (wanted !== packId) return { ok: false, reason: 'cross-persona-denied', personaId: packId, asked: wanted }
    return { ok: true, personaId: packId }
  }

  function sealOps() {
    return rowsOf(files.seals)
  }

  /** 用 seal/restore 操作折叠出当前状态。 */
  function statusOf(recordId) {
    let status = 'active'
    for (const op of sealOps()) {
      if (op.record_id !== recordId) continue
      if (op.op === 'seal') status = 'sealed'
      if (op.op === 'restore') status = 'active'
    }
    return status
  }

  // 1. append_event -------------------------------------------------------
  function appendEvent(input = {}) {
    const persona = checkPersona(input.personaId)
    if (!persona.ok) return { ok: false, ...persona }
    const content = String(input.content ?? '')
    if (!content.trim()) return { ok: false, reason: 'empty-content' }
    const at = String(input.eventAt ?? new Date(now()).toISOString())
    const record = {
      id: id('ev'),
      persona_id: persona.personaId,
      session_id: String(input.sessionId ?? ''),
      layer: 'L0',
      type: 'event',
      content,
      content_hash: sha256Hex(content),
      source_event_ids: [],
      created_at: new Date(now()).toISOString(),
      event_at: at,
      source: String(input.source ?? 'agent'),
      status: 'active',
    }
    appendJsonl(files.events, record)
    audit('memory.append_event', { digest: `ev ${record.id}`, meta: { id: record.id, hash: record.content_hash } })
    return { ok: true, contract: CONTRACT_VERSION, record }
  }

  // 2. recall -------------------------------------------------------------
  function recall(input = {}) {
    const persona = checkPersona(input.personaId)
    if (!persona.ok) return { ok: false, ...persona }
    const quota = resolveQuota(engine.config ?? {}, { limit: input.limit })
    const query = String(input.query ?? '')

    const events = rowsOf(files.events)
    const cognitions = rowsOf(files.cognitions)
    const memories = rowsOf(files.memories)

    const hits = []
    for (const row of events) {
      const score = bigramScore(query, row.content)
      if (score <= 0) continue
      hits.push({
        id: row.id,
        text: row.content,
        score,
        at: row.event_at ?? row.created_at,
        status: statusOf(row.id),
        source_event_ids: [row.id],
        layer: 'L0',
      })
    }
    for (const row of cognitions) {
      const score = bigramScore(query, row.content)
      if (score <= 0) continue
      hits.push({
        id: row.id,
        text: row.content,
        score,
        at: row.created_at,
        status: statusOf(row.id) === 'active' ? row.status : statusOf(row.id),
        source_event_ids: row.source_event_ids ?? [],
        layer: 'L2',
        kind: row.kind,
      })
    }
    for (const row of memories) {
      const score = bigramScore(query, row.text)
      if (score <= 0) continue
      hits.push({
        id: row.id,
        text: row.text,
        score,
        at: row.at ?? null,
        status: statusOf(row.id),
        source_event_ids: row.source_event_ids ?? [],
        layer: 'L1',
      })
    }

    hits.sort((a, b) => b.score - a.score)
    // 去重（同内容只留最高分）+ 命中上限，避免把几千行原样倒出来
    const maxHits = Math.max(1, Number(engine.config?.retrievalMaxHits ?? 200))
    const tidied = dedupeHits(hits, maxHits)
    // 封存的不再日常返回（但可以 trace 回来）
    const visible = tidied.hits.filter((hit) => hit.status !== 'sealed')
    const shaped = shapeRetrieval({ query, hits: visible, pool: tidied.unique, quota })
    audit('memory.recall', { digest: `q=${clip(query, 40)} hits=${shaped.quota_used}` })
    return {
      ok: true,
      contract: CONTRACT_VERSION,
      persona_id: persona.personaId,
      ...shaped,
      deduped: tidied.dropped,
      capped_out: tidied.capped,
      max_hits: maxHits,
    }
  }

  // 3. trace --------------------------------------------------------------
  function trace(input = {}) {
    const recordId = String(input.id ?? input.recordId ?? '').trim()
    if (!recordId) return { ok: false, reason: 'need-id' }
    const events = rowsOf(files.events)
    const cognitions = rowsOf(files.cognitions)
    const memories = rowsOf(files.memories)

    const cognition = cognitions.find((row) => row.id === recordId)
    const event = events.find((row) => row.id === recordId)
    const memory = memories.find((row) => row.id === recordId)
    const found = cognition ?? event ?? memory
    if (!found) return { ok: false, reason: 'not-found', id: recordId }

    const sources = Array.isArray(found.source_event_ids) ? found.source_event_ids : []
    const chain = sources
      .map((sourceId) => events.find((row) => row.id === sourceId) ?? null)
      .filter(Boolean)
      .map((row) => ({ id: row.id, at: row.event_at ?? row.created_at, content: clip(row.content, 400), verified: row.content_hash === sha256Hex(row.content) }))

    audit('memory.trace', { digest: `trace ${recordId}` })
    return {
      ok: true,
      contract: CONTRACT_VERSION,
      record: {
        id: found.id,
        layer: found.layer,
        kind: found.kind ?? found.type ?? null,
        content: found.content ?? found.text ?? '',
        status: statusOf(found.id) === 'active' ? found.status ?? 'active' : statusOf(found.id),
        content_hash: found.content_hash ?? null,
        content_hash_ok: found.content_hash ? found.content_hash === sha256Hex(found.content ?? found.text ?? '') : null,
        source_event_ids: sources,
      },
      chain,
      reachable_to_origin: sources.length > 0 && chain.length === sources.length,
    }
  }

  // 4. submit_cognition ---------------------------------------------------
  function submitCognition(input = {}) {
    const persona = checkPersona(input.personaId)
    if (!persona.ok) return { ok: false, ...persona }
    const kind = String(input.kind ?? '').trim()
    if (!COGNITION_KINDS.includes(kind)) {
      return { ok: false, reason: 'bad-kind', allowed: COGNITION_KINDS }
    }
    const content = String(input.content ?? '').trim()
    if (!content) return { ok: false, reason: 'empty-content' }

    const sources = (Array.isArray(input.sourceEventIds) ? input.sourceEventIds : []).map(String).filter(Boolean)
    const events = rowsOf(files.events)
    const known = new Set(events.map((row) => row.id))
    const unknown = sources.filter((sourceId) => !known.has(sourceId))
    if (unknown.length > 0) return { ok: false, reason: 'unknown-source-event', unknown }

    const record = {
      id: id('cg'),
      persona_id: persona.personaId,
      layer: 'L2',
      kind,
      content,
      content_hash: sha256Hex(content),
      source_event_ids: sources,
      confidence: Math.max(0, Math.min(1, Number(input.confidence ?? 0.5))),
      // 无来源 → 不可信，但允许写（认知层可以说「我觉得」）
      status: sources.length === 0 ? 'unverified' : 'active',
      created_at: new Date(now()).toISOString(),
    }
    appendJsonl(files.cognitions, record)
    audit('memory.submit_cognition', { digest: `${kind} ${record.id} src=${sources.length}` })
    return { ok: true, contract: CONTRACT_VERSION, record }
  }

  // 5. request_persona_change --------------------------------------------
  function requestPersonaChange(input = {}) {
    const persona = checkPersona(input.personaId)
    if (!persona.ok) return { ok: false, ...persona }
    const target = String(input.target ?? '').trim()
    if (!target) return { ok: false, reason: 'need-target' }
    const requests = readJson(files.requests, { schema: 'fish-memory/change-requests@1', items: [] })
    const record = {
      id: id('cr'),
      persona_id: persona.personaId,
      target,
      change: input.change ?? null,
      reason: clip(input.reason ?? '', 400),
      evidence: (Array.isArray(input.evidence) ? input.evidence : []).map(String).slice(0, 20),
      requested_by: String(input.requestedBy ?? 'agent'),
      state: 'pending',
      created_at: new Date(now()).toISOString(),
    }
    requests.items = [...(requests.items ?? []), record]
    writeJson(files.requests, requests, { now: now() })
    audit('memory.request_persona_change', { digest: `cr ${record.id} -> ${target}` })
    // 只登记，绝不自动改人格卡
    return { ok: true, contract: CONTRACT_VERSION, request: record, applied: false }
  }

  // 6. seal / restore -----------------------------------------------------
  function seal(input = {}) {
    return sealOrRestore('seal', input)
  }
  function restore(input = {}) {
    return sealOrRestore('restore', input)
  }

  function sealOrRestore(op, input) {
    const recordId = String(input.id ?? input.recordId ?? '').trim()
    if (!recordId) return { ok: false, reason: 'need-id' }
    const known = [
      ...rowsOf(files.events),
      ...rowsOf(files.cognitions),
      ...rowsOf(files.memories),
    ].some((row) => row.id === recordId)
    if (!known) return { ok: false, reason: 'not-found', id: recordId }
    const current = statusOf(recordId)
    if (op === 'seal' && current === 'sealed') return { ok: true, already: true, status: 'sealed', id: recordId }
    if (op === 'restore' && current === 'active') return { ok: true, already: true, status: 'active', id: recordId }

    const record = {
      id: id(op === 'seal' ? 'sl' : 'rs'),
      record_id: recordId,
      op,
      reason: clip(input.reason ?? '', 300),
      at: new Date(now()).toISOString(),
      content_hash: sha256Hex(canonicalJson({ recordId, op, reason: input.reason ?? '' })),
    }
    appendJsonl(files.seals, record)
    audit(`memory.${op}`, { digest: `${op} ${recordId}` })
    return { ok: true, contract: CONTRACT_VERSION, op, id: recordId, status: op === 'seal' ? 'sealed' : 'active', operation: record }
  }

  // 7. rollback（文档 1 §10 第 7 条：人格卡/性格卡可版本回滚，带审计） ----
  function rollback(input = {}) {
    const persona = checkPersona(input.personaId)
    if (!persona.ok) return { ok: false, ...persona }
    if (typeof engine.rollbackCard !== 'function') return { ok: false, reason: 'unsupported' }
    const result = engine.rollbackCard({
      kind: input.kind ?? input.cardKind,
      toVersion: input.toVersion,
      reason: input.reason,
      by: input.by ?? 'dsh-fish',
    })
    if (result.ok) audit('memory.rollback', { digest: `${result.kind} → v${result.newVersion}` })
    return result
  }

  // 8. 变更申请的查看与审批（只改状态，不自动改卡） -------------------------
  function listPersonaChanges(input = {}) {
    const stored = readJson(files.requests, { schema: 'fish-memory/change-requests@1', items: [] })
    const items = Array.isArray(stored?.items) ? stored.items : []
    const state = String(input?.state ?? '').trim()
    const filtered = state ? items.filter((row) => row.state === state) : items
    return {
      ok: true,
      total: items.length,
      pending: items.filter((row) => row.state === 'pending').length,
      items: filtered.slice(-50),
      note: '批准只改状态并留审计；要不要真的改人格卡，仍然由人决定（本插件不自动改卡）。',
    }
  }

  function decidePersonaChange(input = {}) {
    const persona = checkPersona(input.personaId)
    if (!persona.ok) return { ok: false, ...persona }
    const id = String(input?.id ?? input?.requestId ?? '').trim()
    if (!id) return { ok: false, reason: 'need-request-id' }
    const stored = readJson(files.requests, { schema: 'fish-memory/change-requests@1', items: [] })
    const items = Array.isArray(stored?.items) ? stored.items : []
    const index = items.findIndex((row) => row.id === id)
    if (index < 0) return { ok: false, reason: 'not-found', id }
    const current = items[index]
    if (current.state !== 'pending') return { ok: false, reason: 'already-decided', state: current.state, id }

    const approve = input?.approve !== false
    const decided = {
      ...current,
      state: approve ? 'approved' : 'denied',
      decided_by: String(input?.by ?? 'user'),
      decided_at: new Date(now()).toISOString(),
      note: clip(input?.note ?? '', 200),
      // 明确写死：批准 ≠ 自动改卡
      applied: false,
    }
    const next = items.slice()
    next[index] = decided
    writeJson(files.requests, { ...stored, items: next }, { now: now() })
    audit(`memory.${approve ? 'approve' : 'reject'}_persona_change`, { digest: `cr ${id} ${decided.state}` })
    return {
      ok: true,
      request: decided,
      applied: false,
      note: approve
        ? '已批准。人格卡不会自动改——需要人工用 rollback 或后续的 apply 接口落地。'
        : '已拒绝。原申请保留在记录里，没有删除。',
    }
  }

  // 9. 把（已批准的）变更真正落到卡片上 -------------------------------------
  function applyPersonaChange(input = {}) {
    const persona = checkPersona(input.personaId)
    if (!persona.ok) return { ok: false, ...persona }
    const id = String(input?.id ?? input?.requestId ?? '').trim()
    if (!id) return { ok: false, reason: 'need-request-id' }
    const stored = readJson(files.requests, { schema: 'fish-memory/change-requests@1', items: [] })
    const items = Array.isArray(stored?.items) ? stored.items : []
    const index = items.findIndex((row) => row.id === id)
    if (index < 0) return { ok: false, reason: 'not-found', id }
    const request = items[index]
    if (request.state === 'applied') return { ok: false, reason: 'already-applied', id }
    if (request.state !== 'approved') return { ok: false, reason: 'not-approved', state: request.state, id }
    if (!request.change || typeof request.change !== 'object') {
      return { ok: false, reason: 'change-empty', note: '这条申请没带 change 内容，没有东西可落地。' }
    }
    if (typeof engine.applyChangeToCard !== 'function') return { ok: false, reason: 'unsupported' }
    const kind = request.target === 'character' ? 'character' : 'persona'
    const applied = engine.applyChangeToCard({
      kind,
      change: request.change,
      reason: request.reason,
      by: String(input?.by ?? 'user'),
    })
    if (!applied.ok) return applied

    const updated = {
      ...request,
      state: 'applied',
      applied: true,
      applied_at: new Date(now()).toISOString(),
      applied_version: applied.newVersion,
      applied_hash: applied.hash,
    }
    const next = items.slice()
    next[index] = updated
    writeJson(files.requests, { ...stored, items: next }, { now: now() })
    audit('memory.apply_persona_change', { digest: `cr ${id} → ${kind} v${applied.newVersion}` })
    return { ok: true, request: updated, applied: true, card: applied }
  }

  // 10. 跨人格读取的令牌（默认拒绝；确认动作由人来做） ------------------------
  function crossPersonaRequest(input = {}) {
    if (typeof engine.tokens?.request !== 'function') return { ok: false, reason: 'unsupported' }
    const target = String(input?.targetPersonaId ?? input?.target ?? '').trim()
    const result = engine.tokens.request({
      personaId: packId,
      targetPersonaId: target,
      reason: input?.reason,
      memoryIds: input?.memoryIds,
    })
    if (result.ok && result.state === 'pending') {
      audit('memory.cross_persona_request', { digest: `→ ${target}` })
    }
    return { ok: result.ok, from: packId, target, ...result }
  }

  function crossPersonaConfirm(input = {}) {
    if (typeof engine.tokens?.confirm !== 'function') return { ok: false, reason: 'unsupported' }
    const result = engine.tokens.confirm(String(input?.requestId ?? input?.id ?? ''), {
      approve: input?.approve !== false,
      by: String(input?.by ?? 'user'),
    })
    if (result.ok) audit(`memory.cross_persona_${result.state}`, { digest: `req ${result.requestId ?? ''}` })
    return result
  }

  function crossPersonaList() {
    if (typeof engine.tokens?.list !== 'function') return { ok: false, reason: 'unsupported', pending: [], tokens: [] }
    return { ok: true, ...engine.tokens.list() }
  }

  function crossPersonaRead(input = {}) {
    if (typeof engine.tokens?.consume !== 'function') return { ok: false, reason: 'unsupported' }
    const target = String(input?.targetPersonaId ?? '').trim()
    const checked = engine.tokens.consume(input?.token, { targetPersonaId: target })
    if (!checked.ok) return checked
    audit('memory.cross_persona_read', { digest: `读 ${target}` })
    return { ...checked, target, note: '令牌已一次性用掉；跨包内容请用别的方式传（本插件不代读别人的包）。' }
  }

  return {
    version: CONTRACT_VERSION,
    packId,
    files,
    statusOf,
    appendEvent,
    recall,
    trace,
    submitCognition,
    requestPersonaChange,
    listPersonaChanges,
    decidePersonaChange,
    applyPersonaChange,
    crossPersonaRequest,
    crossPersonaConfirm,
    crossPersonaList,
    crossPersonaRead,
    seal,
    restore,
    rollback,
  }
}
