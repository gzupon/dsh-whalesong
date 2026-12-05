/**
 * 鲸歌 · served-plan 与 S13 注入区间（v4.3 §13.5.7）
 *
 * 每次新计划只记指纹：planId / revision / 层、头4尾4、选中 id。
 * 不记正文；ring 按 K=20 保留最近计划。
 */
import fs from 'node:fs'
import path from 'node:path'
import { ensureDir, writeJson } from './store.js'

export const SERVED_PLAN_SCHEMA = 'whalesong/served-plan@2'
export const INJECTED_RING_SCHEMA = 'whalesong/injected-ring@1'
export const INJECTED_RING_K = 20

export function servedPlanPaths(stateDir) {
  const root = path.join(stateDir, 'served')
  return {
    root,
    plans: path.join(root, 'served-plan.jsonl'),
    ring: path.join(root, 'injected-ring.json'),
  }
}

export function planInjectedRanges(plan) {
  return (Array.isArray(plan?.layers) ? plan.layers : [])
    .filter((layer) => String(layer.text ?? '').length > 0)
    .map((layer) => ({
      layerId: String(layer.id ?? ''),
      chars: String(layer.text).length,
      head4: String(layer.text).slice(0, 4),
      tail4: String(layer.text).slice(-4),
    }))
}

function readRing(stateDir) {
  const file = servedPlanPaths(stateDir).ring
  if (!fs.existsSync(file)) return []
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'))
    return Array.isArray(data.plans) ? data.plans : []
  } catch {
    return []
  }
}

export function recordServedPlan({ stateDir, plan, at = null, clientId = 'local', egress = false } = {}) {
  if (!plan || !plan.planId) return { ok: false, reason: 'no-plan' }
  const paths = servedPlanPaths(stateDir)
  ensureDir(paths.root)
  const entry = {
    schema: SERVED_PLAN_SCHEMA,
    planId: String(plan.planId),
    storeRevision: Number(plan.storeRevision) || 0,
    at: at ?? new Date().toISOString(),
    clientId,
    egress: egress === true,
    injectedRanges: planInjectedRanges(plan),
    recordIds: (Array.isArray(plan.layers) ? plan.layers : []).flatMap((layer) => [...(layer.selectedIds ?? [])]),
  }
  fs.appendFileSync(paths.plans, JSON.stringify(entry) + '\n', 'utf8')
  const ring = readRing(stateDir)
  ring.push(entry)
  writeJson(paths.ring, { schema: INJECTED_RING_SCHEMA, k: INJECTED_RING_K, plans: ring.slice(-INJECTED_RING_K) })
  return { ok: true, entry, ring: Math.min(INJECTED_RING_K, ring.length) }
}

export function readInjectedRanges(stateDir, limit = INJECTED_RING_K) {
  const plans = readRing(stateDir).slice(-Math.max(1, Number(limit) || INJECTED_RING_K))
  return plans.flatMap((plan) => Array.isArray(plan.injectedRanges) ? plan.injectedRanges : [])
}

export function servedPlanStatus(stateDir) {
  const plans = readRing(stateDir)
  return { schema: INJECTED_RING_SCHEMA, k: INJECTED_RING_K, plans: plans.length, lastPlanId: plans.at(-1)?.planId ?? null }
}
