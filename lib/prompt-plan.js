/**
 * 鲸歌 · 冻结的 PromptPlan（设计 v2 §11，第 4 步）
 *
 * 计划一旦生成就深冻结：预览和注入必须拿同一份对象；
 * planId 是输入（policyVersion / storeRevision / estimator / 预算 / 层选择 / 时间）
 * 的规范化 sha256，不把 planId 当内容哈希用。
 * expiresAt = min(now+120s, 选中记录最早的 validUntil)。
 */
import { canonicalJson, sha256Hex } from './store.js'

export const PLAN_SCHEMA = 'dsh-whalesong/prompt-plan@1'
export const PLAN_TTL_MS = 120_000

function deepFreeze(value) {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value
  for (const key of Object.keys(value)) deepFreeze(value[key])
  return Object.freeze(value)
}

/**
 * @param {object} input
 * @param {object} input.plan        composePlan/buildFittedPlan 的结果
 * @param {number} input.revision    storeRevision
 * @param {object} input.estimator   estimator meta
 * @param {number} input.now         epoch ms
 * @param {'ready'|'warning'|'failed'} input.status
 * @param {object} input.budget      解析后的预算信息
 * @param {object} input.validation  { status, checks, reasonCodes }
 * @param {string[]} [input.validUntil] 选中记录的有效期
 */
export function freezePromptPlan({
  plan,
  revision = 0,
  estimator = {},
  now = Date.now(),
  status = 'warning',
  budget = {},
  validation = { status: 'warning', checks: [], reasonCodes: [] },
  validUntil = [],
} = {}) {
  const createdAt = new Date(now).toISOString()
  const times = (Array.isArray(validUntil) ? validUntil : [])
    .map((value) => Date.parse(String(value ?? '')))
    .filter((value) => Number.isFinite(value))
  const earliestValidUntil = times.length > 0 ? Math.min(...times) : null
  const expiresAt = new Date(earliestValidUntil === null ? now + PLAN_TTL_MS : Math.min(now + PLAN_TTL_MS, earliestValidUntil)).toISOString()
  const layers = (Array.isArray(plan?.layers) ? plan.layers : []).map((layer) => ({
    id: String(layer.id ?? ''),
    allocatedTokens: Number(layer.allocatedTokens ?? 0),
    overheadTokens: Number(layer.overheadTokens ?? 0),
    usedTokens: Number(layer.usedTokens ?? 0),
    remainingTokens: Number(layer.remainingTokens ?? 0),
    selectedIds: [...(layer.selectedIds ?? [])],
    dropped: (layer.dropped ?? []).map((row) => ({ id: String(row.id ?? ''), reason: String(row.reason ?? '') })),
    text: String(layer.text ?? ''),
  }))
  const injectedText = status === 'failed' ? '' : String(plan?.injectedText ?? '')
  const planBase = {
    schema: PLAN_SCHEMA,
    policyVersion: String(plan?.policyVersion ?? 'memory-prompt-v6'),
    storeRevision: Number(revision),
    estimator: { ...estimator },
    budget: { ...budget },
    createdAt,
    expiresAt,
    status,
    validation: {
      status: String(validation?.status ?? status),
      checks: [...(validation?.checks ?? [])],
      reasonCodes: [...(validation?.reasonCodes ?? [])],
    },
    layers,
    injectedText,
  }
  const planId = `${sha256Hex(canonicalJson({
    schema: PLAN_SCHEMA,
    policyVersion: planBase.policyVersion,
    storeRevision: planBase.storeRevision,
    estimator: planBase.estimator,
    budget: planBase.budget,
    createdAt,
    expiresAt,
    layers: layers.map((layer) => ({
      id: layer.id,
      allocatedTokens: layer.allocatedTokens,
      overheadTokens: layer.overheadTokens,
      usedTokens: layer.usedTokens,
      selectedIds: layer.selectedIds,
      dropped: layer.dropped,
    })),
    injectedText,
    status,
    validation: planBase.validation,
  }))}`
  return deepFreeze({ ...planBase, planId })
}

/** 同一 storeRevision 且未过期才复用；否则重建。 */
export function planIsFresh(plan, { revision, now = Date.now() } = {}) {
  if (!plan || typeof plan !== 'object') return false
  if (Number(plan.storeRevision) !== Number(revision)) return false
  const expires = Date.parse(String(plan.expiresAt ?? ''))
  return Number.isFinite(expires) && expires > Number(now)
}

/** 给 status/promptInfo/页面用的摘要，不暴露整份正文。 */
export function planSummary(plan) {
  if (!plan) return null
  return {
    planId: plan.planId,
    status: plan.status,
    policyVersion: plan.policyVersion,
    storeRevision: plan.storeRevision,
    createdAt: plan.createdAt,
    expiresAt: plan.expiresAt,
    estimator: plan.estimator,
    budget: plan.budget,
    validation: plan.validation,
    layers: plan.layers.map((layer) => ({
      id: layer.id,
      allocatedTokens: layer.allocatedTokens,
      overheadTokens: layer.overheadTokens,
      usedTokens: layer.usedTokens,
      remainingTokens: layer.remainingTokens,
      selectedCount: layer.selectedIds.length,
      droppedCount: layer.dropped.length,
    })),
  }
}
