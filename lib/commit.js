/**
 * 鲸歌 · 提案消费（设计 v4.2 §6/§7）
 *
 * build 只把 ingest 四态里需要裁定的条目写入 pending.jsonl；
 * confirm 才写 ledger（create/revise 激活，stale/supersede 改状态），reject 直接移除。
 * 仍不是完整 commit loop：没有 expectedRevision/幂等键/actor 审计。
 */
import fs from 'node:fs'
import { appendLedger, ledgerPaths, readLedger, replayLedger, writeRecords } from './ledger.js'
import { ensureDir, sha256Hex } from './store.js'

export const PENDING_SCHEMA = 'whalesong/pending@1'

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

/** 只把需要裁定的提案写进 pending；seen 不入队，重复 proposalId 去重。 */
export function appendProposals(stateDir, entries) {
  const existing = readProposals(stateDir)
  const known = new Set(existing.map((entry) => entry.proposalId))
  const added = []
  for (const entry of Array.isArray(entries) ? entries : []) {
    if (!['propose_create', 'propose_revise', 'propose_stale'].includes(entry.op)) continue
    const proposalId = entry.proposalId ?? proposalIdOf(entry)
    if (known.has(proposalId)) continue
    known.add(proposalId)
    added.push({ schema: PENDING_SCHEMA, ...entry, proposalId })
  }
  if (added.length > 0) writeProposals(stateDir, [...existing, ...added])
  return { added: added.length, pending: existing.length + added.length }
}

export function listProposals(stateDir) {
  return readProposals(stateDir)
}

export function applyProposal(stateDir, proposalId, { action = 'confirm', actor = null, at = null } = {}) {
  const pending = readProposals(stateDir)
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
