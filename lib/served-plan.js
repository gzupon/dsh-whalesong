/**
 * 鲸歌 · served-plan 与 S13 注入区间（v4.3 §4 / §12 / §13.5.7）
 *
 * 每次成功下发计划只记指纹：planId / revision / scope / clientKind / egress
 * / 层 头4尾4 / 选中 recordIds。不记正文；每个 scope 各留最近 K=20 个计划。
 * S13（原文回声）与 S9（子代理血缘）共用这份台账，但不共用判定函数。
 */
import fs from 'node:fs'
import path from 'node:path'
import { ensureDir, sha256Hex, writeJson } from './store.js'
import { deleteIndexEntry, readIndexEntry, writeIndexEntry } from './index-store.js'
import { pruneJsonlFile, RETENTION_LIMITS } from './retention.js'

export const SERVED_PLAN_SCHEMA = 'whalesong/served-plan@2'
export const INJECTED_RING_SCHEMA = 'whalesong/injected-ring@2'
export const INJECTED_RING_K = 20

export function servedPlanPaths(stateDir) {
  const root = path.join(stateDir, 'served')
  return {
    root,
    plans: path.join(root, 'served-plan.jsonl'),
    ring: path.join(root, 'injected-ring.json'),
  }
}

/** 计划里的 selectedIds 带层前缀；血缘比对要的是记录本来的 id。 */
export function canonicalRecordId(id) {
  return String(id ?? '').replace(/^(identity|relevant|event|index|subagent):/, '')
}

/** 只存指纹：层、归一化长度、头4尾4、归一化内容哈希；正文永不落盘。 */
function fingerprint(text) {
  const plain = String(text ?? '')
  const normalized = plain.toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '')
  return {
    chars: plain.length,
    normChars: normalized.length,
    head4: plain.slice(0, 4),
    tail4: plain.slice(-4),
    hash: sha256Hex(normalized),
  }
}

export function planInjectedRanges(plan) {
  return (Array.isArray(plan?.layers) ? plan.layers : [])
    .filter((layer) => String(layer.text ?? '').length > 0)
    .map((layer) => ({
      layerId: String(layer.id ?? ''),
      ...fingerprint(layer.text),
    }))
}

export function planRecordIds(plan) {
  const rows = (Array.isArray(plan?.layers) ? plan.layers : []).flatMap((layer) => [...(layer.selectedIds ?? [])])
  return [...new Set(rows.map(canonicalRecordId).filter(Boolean))]
}

function readRingFile(stateDir) {
  const file = servedPlanPaths(stateDir).ring
  if (!fs.existsSync(file)) return { scopes: {}, legacy: [] }
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (data && typeof data.scopes === 'object' && data.scopes) {
      const scopes = {}
      for (const [key, rows] of Object.entries(data.scopes)) {
        scopes[key] = Array.isArray(rows) ? rows : []
      }
      return { scopes, legacy: [] }
    }
    // 0.28 的旧格式：{plans:[...]}，没有 scope；当作一个空 scope 读回来。
    return { scopes: {}, legacy: Array.isArray(data?.plans) ? data.plans : [] }
  } catch {
    return { scopes: {}, legacy: [] }
  }
}

function writeRingFile(stateDir, scopes) {
  const paths = servedPlanPaths(stateDir)
  ensureDir(paths.root)
  writeJson(paths.ring, {
    schema: INJECTED_RING_SCHEMA,
    k: INJECTED_RING_K,
    scopes,
  })
}

function scopeKeyFromPlan(plan) {
  const key = plan?.scopeKey
  return key == null || String(key) === '' ? '∅' : String(key)
}

export function recordServedPlan({ stateDir, plan, at = null, clientId = 'local', egress = false } = {}) {
  if (!plan || !plan.planId) return { ok: false, reason: 'no-plan' }
  const paths = servedPlanPaths(stateDir)
  ensureDir(paths.root)
  const entry = {
    schema: SERVED_PLAN_SCHEMA,
    planId: String(plan.planId),
    storeRevision: Number(plan.storeRevision) || 0,
    scopeKey: plan.scopeKey ?? null,
    scope: plan.scope ?? null,
    clientKind: String(plan.clientKind ?? 'local'),
    egressProfile: String(plan.egressProfile ?? 'local'),
    at: at ?? new Date().toISOString(),
    clientId,
    egress: egress === true,
    injectedRanges: planInjectedRanges(plan),
    recordIds: planRecordIds(plan),
  }
  fs.appendFileSync(paths.plans, JSON.stringify(entry) + '\n', 'utf8')
  // D17：按 planId 落派生索引；失败不挡主流程，find 仍可回退全量扫。
  writeIndexEntry(stateDir, 'served-plan', entry.planId, entry)
  maybePruneServedPlans(stateDir)
  const { scopes, legacy } = readRingFile(stateDir)
  const key = scopeKeyFromPlan(plan)
  scopes[key] = [...(scopes[key] ?? []), entry].slice(-INJECTED_RING_K)
  if (legacy.length > 0 && !scopes['∅']) scopes['∅'] = legacy.slice(-INJECTED_RING_K)
  writeRingFile(stateDir, scopes)
  const count = Object.values(scopes).reduce((sum, rows) => sum + rows.length, 0)
  return { ok: true, entry, ring: count, scopeKey: key }
}

export function pruneServedPlans(stateDir, { now = Date.now() } = {}) {
  const paths = servedPlanPaths(stateDir)
  const result = pruneJsonlFile(paths.plans, { ...RETENTION_LIMITS.servedPlan, now })
  for (const row of result.removedRows) {
    if (row?.planId != null && String(row.planId) !== '') {
      deleteIndexEntry(stateDir, 'served-plan', String(row.planId))
    }
  }
  return result
}

function maybePruneServedPlans(stateDir) {
  try {
    const file = servedPlanPaths(stateDir).plans
    if (!fs.existsSync(file) || fs.statSync(file).size < 512 * 1024) return
    pruneServedPlans(stateDir)
  } catch {
    /* 裁剪失败不影响计划下发 */
  }
}

/** 某 scope 最近 limit 个计划；不传 scopeKey 就是全部 scope 合起来。 */
export function servedPlanEntries(stateDir, { scopeKey = null, limit = INJECTED_RING_K } = {}) {
  const { scopes, legacy } = readRingFile(stateDir)
  const rows = scopeKey == null
    ? [...legacy, ...Object.values(scopes).flat()]
    : [...(scopes[String(scopeKey)] ?? [])]
  return rows.slice(-Math.max(1, Number(limit) || INJECTED_RING_K))
}

export function readInjectedRanges(stateDir, { scopeKey = null, limit = INJECTED_RING_K } = {}) {
  return servedPlanEntries(stateDir, { scopeKey, limit }).flatMap((plan) =>
    Array.isArray(plan.injectedRanges) ? plan.injectedRanges : [],
  )
}

/** 按 planId 查台账：先读派生索引；未命中才回退 served-plan.jsonl 倒扫。 */
export function findServedPlan(stateDir, planId) {
  const wanted = String(planId ?? '')
  if (!wanted) return null
  const indexed = readIndexEntry(stateDir, 'served-plan', wanted)
  if (indexed && String(indexed.planId ?? '') === wanted) return indexed
  const file = servedPlanPaths(stateDir).plans
  if (!fs.existsSync(file)) return null
  const lines = fs.readFileSync(file, 'utf8').split('\n')
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    if (!lines[index].trim()) continue
    try {
      const entry = JSON.parse(lines[index])
      if (String(entry?.planId ?? '') === wanted) {
        // 旧台账没有索引：命中后补一份，下次走快路径。
        writeIndexEntry(stateDir, 'served-plan', wanted, entry)
        return entry
      }
    } catch {
      /* 坏行跳过 */
    }
  }
  return null
}

export function servedPlanStatus(stateDir) {
  const { scopes, legacy } = readRingFile(stateDir)
  const all = [...legacy]
  for (const rows of Object.values(scopes)) all.push(...rows)
  const last = all.at(-1) ?? null
  return {
    schema: INJECTED_RING_SCHEMA,
    k: INJECTED_RING_K,
    plans: all.length,
    scopes: Object.keys(scopes).length,
    lastPlanId: last?.planId ?? null,
  }
}
