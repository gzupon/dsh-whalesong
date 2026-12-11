/**
 * 鲸歌 · 提案消费（设计 v4.2 §6/§7）
 *
 * build 只把 ingest 四态里需要裁定的条目写入 pending.jsonl；
 * confirm 才写 ledger（create/revise 激活，stale/supersede 改状态），reject 直接移除。
 * 仍不是完整 commit loop：没有 expectedRevision/幂等键/actor 审计。
 */
import fs from 'node:fs'
import { appendAudit } from './audit.js'
import { appendLedger, ledgerPaths, readLedger, replayLedger, writeRecords } from './ledger.js'
import { ensureDir, sha256Hex } from './store.js'

export const PENDING_SCHEMA = 'whalesong/pending@1'
const PROPOSAL_OPS = new Set(['propose_create', 'propose_revise', 'propose_stale'])

function proposalText(entry) {
  return String(entry?.record?.text ?? entry?.text ?? '').trim()
}

/**
 * 分级自动审批的白名单：只碰 ingest 新建的普通记录。
 * revise（会 supersede 旧记录）、stale（会改状态）、子代理写入、身份/核心分区都留给人工。
 * 来源为空说明这条提案没带上可核对的出处，宁可漏过也不自动确认。
 */
export function isAutoApprovable(entry) {
  if (!entry || typeof entry !== 'object') return false
  if (entry.op !== 'propose_create' || entry.state !== 'new') return false
  const record = entry.record
  if (!record || typeof record !== 'object') return false
  if (proposalText(entry) === '') return false
  if (String(record.kind ?? '') === 'identity') return false
  if (String(record.partition ?? '') === 'subagent') return false
  if (!String(record.source ?? '').trim()) return false
  if (record.status != null && String(record.status) !== 'candidate') return false
  return true
}

/**
 * 只保留能裁定的提案：
 * - 未知 op（历史坏数据，例如 propose_state）丢弃；
 * - create/revise 没有正文的丢弃；
 * - stale 本来就没有正文，但必须有目标 id，保留。
 */
function isUsableProposal(entry, { autoDiscardStale = false } = {}) {
  if (!entry || typeof entry !== 'object') return false
  if (!PROPOSAL_OPS.has(entry.op)) return false
  if (entry.op === 'propose_stale') {
    if (autoDiscardStale) return false
    return entry.id != null && String(entry.id).trim() !== ''
  }
  return proposalText(entry) !== ''
}

function pruneProposals(entries, options = {}) {
  return (Array.isArray(entries) ? entries : []).filter((entry) => isUsableProposal(entry, options))
}

function proposalIdOf(entry) {
  return sha256Hex(JSON.stringify({
    state: entry.state,
    op: entry.op,
    id: entry.id ?? null,
    oldId: entry.oldId ?? null,
    hash: entry.record?.contentHash ?? null,
    revision: entry.revision ?? 0,
  }))
}

export function readProposals(stateDir) {
  const file = ledgerPaths(stateDir).pending
  if (!fs.existsSync(file)) return []
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => {
    try { return JSON.parse(line) } catch { return null }
  }).filter(Boolean)
}

function writeProposals(stateDir, entries) {
  const file = ledgerPaths(stateDir).pending
  ensureDir(ledgerPaths(stateDir).root)
  fs.writeFileSync(file, entries.map((entry) => JSON.stringify(entry)).join('\n') + (entries.length ? '\n' : ''), 'utf8')
}

/** autoDiscardStale：不排队，直接把 missing 落成 ledger 里的 stale 状态（可逆、可查）。 */
function applyAutoStale(stateDir, entries, at = null) {
  const ids = [...new Set((Array.isArray(entries) ? entries : [])
    .map((entry) => (entry?.id == null ? '' : String(entry.id)))
    .filter(Boolean))]
  if (ids.length === 0) return 0
  const loaded = readLedger(stateDir)
  if (!loaded.ok) return 0
  const prior = replayLedger(loaded.entries)
  const byId = new Map(prior.map((record) => [String(record.id), record]))
  const revision = Math.max(0,
    ...loaded.entries.map((entry) => Number(entry.revision) || 0),
    ...prior.map((record) => Number(record.revision) || 0),
  ) + 1
  const rows = []
  for (const id of ids) {
    const record = byId.get(id)
    if (!record || record.status === 'stale' || record.status === 'retracted') continue
    rows.push({ schema: 'whalesong/ledger@1', op: 'status', id, status: 'stale', at, revision, actor: 'auto-ingest' })
  }
  if (rows.length === 0) return 0
  appendLedger(stateDir, rows)
  const after = readLedger(stateDir)
  const records = after.ok ? replayLedger(after.entries) : prior
  writeRecords(stateDir, records, revision)
  return rows.length
}

/** 只把需要裁定的提案写进 pending；seen 不入队，重复 proposalId 去重。
 *  autoApprove=true 时只返回新提案里的白名单候选，真正确认由 autoApproveProposals 执行
 *  （build 要先把整批卡片写进账本，再确认，避免同一批记录互相覆盖）。
 */
export function appendProposals(stateDir, entries, { autoDiscardStale = false, autoApprove = false } = {}) {
  const list = Array.isArray(entries) ? entries : []
  const raw = readProposals(stateDir)
  const existing = pruneProposals(raw, { autoDiscardStale })
  const known = new Set(existing.map((entry) => entry.proposalId))
  const added = []
  const autoStaleEntries = []
  let staled = 0
  for (const entry of list) {
    if (!['propose_create', 'propose_revise', 'propose_stale'].includes(entry.op)) continue
    // autoDiscardStale 不再「静默丢掉」missing：提案不排队，但状态要落进账本。
    if (autoDiscardStale && entry.op === 'propose_stale') {
      autoStaleEntries.push(entry)
      continue
    }
    if (!isUsableProposal({ ...entry, proposalId: entry.proposalId ?? proposalIdOf(entry) }, { autoDiscardStale })) continue
    const proposalId = entry.proposalId ?? proposalIdOf(entry)
    if (known.has(proposalId)) continue
    known.add(proposalId)
    added.push({ schema: PENDING_SCHEMA, ...entry, proposalId })
  }
  if (autoStaleEntries.length > 0) {
    staled = applyAutoStale(stateDir, autoStaleEntries, autoStaleEntries[0]?.at ?? null)
  }
  if (added.length > 0 || existing.length !== raw.length) writeProposals(stateDir, [...existing, ...added])
  const autoCandidates = autoApprove
    ? added.filter((entry) => isAutoApprovable(entry)).map((entry) => entry.proposalId)
    : []
  return { added: added.length, pending: existing.length + added.length, staled, autoCandidates }
}

/** 逐个确认白名单提案；失败只记录，不阻断 build。 */
export function autoApproveProposals(stateDir, proposalIds, { actor = 'auto-ingest', at = null, autoDiscardStale = false } = {}) {
  const results = []
  for (const proposalId of Array.isArray(proposalIds) ? proposalIds : []) {
    const result = applyProposal(stateDir, proposalId, { action: 'confirm', actor, at, autoDiscardStale })
    if (result.ok) {
      appendAudit(stateDir, {
        action: 'pending-auto-approve',
        actor,
        at,
        summary: { proposalId, op: 'propose_create', revision: result.revision },
      })
    }
    results.push({ proposalId, ok: result.ok === true, reason: result.reason ?? null })
  }
  return results
}

export function listProposals(stateDir, { autoDiscardStale = false } = {}) {
  const raw = readProposals(stateDir)
  const clean = pruneProposals(raw, { autoDiscardStale })
  // 页面一拉列表就把历史坏/空提案清掉；不写回的话每次都会重新出现。
  if (clean.length !== raw.length) writeProposals(stateDir, clean)
  return clean
}

export function applyProposal(stateDir, proposalId, { action = 'confirm', actor = null, at = null, autoDiscardStale = false } = {}) {
  const pending = listProposals(stateDir, { autoDiscardStale })
  const proposal = pending.find((entry) => entry.proposalId === proposalId)
  if (!proposal) return { ok: false, reason: 'not_found' }
  if (action === 'reject') {
    writeProposals(stateDir, pending.filter((entry) => entry.proposalId !== proposalId))
    return { ok: true, action: 'reject', proposalId }
  }
  if (action !== 'confirm') return { ok: false, reason: 'invalid_action' }

  const loaded = readLedger(stateDir)
  if (!loaded.ok) return { ok: false, reason: 'ledger_corrupt' }
  const prior = replayLedger(loaded.entries)
  const revision = Math.max(Number(proposal.revision) || 0, ...loaded.entries.map((entry) => Number(entry.revision) || 0), ...prior.map((row) => Number(row.revision) || 0)) + 1
  const entries = []
  if (proposal.op === 'propose_revise' && proposal.oldId) {
    entries.push({ schema: 'whalesong/ledger@1', op: 'status', id: proposal.oldId, status: 'superseded', at, revision, actor })
  }
  if (proposal.op === 'propose_stale' && proposal.id) {
    entries.push({ schema: 'whalesong/ledger@1', op: 'status', id: proposal.id, status: 'stale', at, revision, actor })
  }
  if (proposal.op === 'propose_create' || proposal.op === 'propose_revise') {
    entries.push({
      schema: 'whalesong/ledger@1',
      op: 'upsert',
      at,
      revision,
      actor,
      record: { ...proposal.record, status: 'active', updatedAt: at ?? proposal.record.updatedAt ?? null, revision },
    })
  }
  appendLedger(stateDir, entries)
  const after = readLedger(stateDir)
  const records = after.ok ? replayLedger(after.entries) : prior
  writeRecords(stateDir, records, revision)
  writeProposals(stateDir, pending.filter((entry) => entry.proposalId !== proposalId))
  return {
    ok: true,
    action: 'confirm',
    proposalId,
    revision,
    records,
    pending: pending.length - 1,
    record: entries.find((entry) => entry.op === 'upsert')?.record ?? null,
  }
}
