/**
 * 鲸歌 · 冻结的 PromptPlan（设计 v4.3 §12，第 4 步）
 *
 * 计划一旦生成就深冻结：预览和注入必须拿同一份对象。
 *
 * planId 只由「输入」决定：
 *   schema · policyVersion · storeRevision · scope · clientKind · egressProfile
 *   · estimatorId · budgetConfig · 层选择 · injectedText 的内容哈希
 * 时间（createdAt / expiresAt）只写在计划外层，不参与哈希——同一内容输入
 * 必须得到同一个 planId（D13）。scope 覆盖 profile/owner/conversation/
 * timeline/sharePolicy；漏掉它会让两份不同可见性的计划撞 id。
 *
 * expiresAt = min(now + 120s, 选中记录最早的 validUntil)；
 * 若该 validUntil 已经过去，计划立即 plan_expired，不给负有效期。
 */
import { canonicalJson, sha256Hex } from './store.js'

export const PLAN_SCHEMA = 'dsh-whalesong/prompt-plan@2'
export const PLAN_TTL_MS = 120_000

function deepFreeze(value) {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value
  for (const key of Object.keys(value)) deepFreeze(value[key])
  return Object.freeze(value)
}

function estimatorIdOf(estimator = {}) {
  const kind = String(estimator.kind ?? 'unknown')
  const version = estimator.version == null ? '' : String(estimator.version)
  return version ? `${kind}/${version}` : kind
}

function budgetConfigOf(budget = {}) {
  return {
    configTokens: Number(budget.configTokens ?? 0),
    effectiveTokens: Number(budget.effectiveTokens ?? 0),
    overheadTokens: Number(budget.overheadTokens ?? 0),
    reserveTokens: Number(budget.reserveTokens ?? 0),
  }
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
 * @param {object} [input.scope]     请求范围（profile/owner/conversation/timeline/sharePolicy）
 * @param {string} [input.clientKind]
 * @param {string} [input.egressProfile]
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
  scope = null,
  clientKind = 'local',
  egressProfile = 'local',
} = {}) {
  const createdAt = new Date(now).toISOString()
  const times = (Array.isArray(validUntil) ? validUntil : [])
    .map((value) => Date.parse(String(value ?? '')))
    .filter((value) => Number.isFinite(value))
  const earliestValidUntil = times.length > 0 ? Math.min(...times) : null
  const expiredAlready = earliestValidUntil !== null && earliestValidUntil <= Number(now)
  const expiresAt = new Date(
    expiredAlready
      ? Number(now)
      : earliestValidUntil === null
        ? Number(now) + PLAN_TTL_MS
        : Math.min(Number(now) + PLAN_TTL_MS, earliestValidUntil),
  ).toISOString()

  let finalStatus = status
  let finalValidation = {
    status: String(validation?.status ?? status),
    checks: [...(validation?.checks ?? [])],
    reasonCodes: [...(validation?.reasonCodes ?? [])],
  }
  if (expiredAlready) {
    // 不得静默：计划当场失效，注入文本清空，原因码写 plan_expired。
    finalStatus = 'failed'
    finalValidation = {
      status: 'failed',
      checks: [...finalValidation.checks, 'valid_until_passed'],
      reasonCodes: [...new Set([...finalValidation.reasonCodes, 'plan_expired'])],
    }
  }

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
  const injectedText = finalStatus === 'failed' ? '' : String(plan?.injectedText ?? '')

  const scopeValue = scope && typeof scope === 'object' ? { ...scope } : null
  const scopeKey = scopeValue ? canonicalJson(scopeValue) : null
  const estimatorId = estimatorIdOf(estimator)
  const budgetConfig = budgetConfigOf(budget)
  const planBase = {
    schema: PLAN_SCHEMA,
    policyVersion: String(plan?.policyVersion ?? 'memory-prompt-v6'),
    storeRevision: Number(revision),
    scope: scopeValue,
    scopeKey,
    clientKind: String(clientKind ?? 'local'),
    egressProfile: String(egressProfile ?? 'local'),
    estimatorId,
    estimator: { ...estimator },
    budgetConfig,
    budget: { ...budget },
    createdAt,
    expiresAt,
    status: finalStatus,
    validation: finalValidation,
    layers,
    injectedText,
  }
  const planId = `${sha256Hex(canonicalJson({
    schema: PLAN_SCHEMA,
    policyVersion: planBase.policyVersion,
    storeRevision: planBase.storeRevision,
    scope: planBase.scope,
    clientKind: planBase.clientKind,
    egressProfile: planBase.egressProfile,
    estimatorId,
    budgetConfig,
    layers: layers.map((layer) => ({
      id: layer.id,
      allocatedTokens: layer.allocatedTokens,
      overheadTokens: layer.overheadTokens,
      usedTokens: layer.usedTokens,
      selectedIds: layer.selectedIds,
    })),
    injectedTextHash: sha256Hex(injectedText),
  }))}`
  return deepFreeze({ ...planBase, planId })
}

/**
 * 计划还能不能用：revision、scope、客户端档、出境档、有效期。
 * 失效必须给原因（plan_stale / plan_expired），不静默重建（D6）。
 */
export function planFreshness(plan, { revision, now = Date.now(), scopeKey = null, clientKind = null, egressProfile = null } = {}) {
  if (!plan || typeof plan !== 'object') return { fresh: false, reason: 'plan_stale' }
  if (Number(plan.storeRevision) !== Number(revision)) return { fresh: false, reason: 'plan_stale' }
  if (scopeKey != null && String(plan.scopeKey ?? '') !== String(scopeKey)) return { fresh: false, reason: 'plan_stale' }
  if (clientKind != null && String(plan.clientKind ?? 'local') !== String(clientKind)) return { fresh: false, reason: 'plan_stale' }
  if (egressProfile != null && String(plan.egressProfile ?? 'local') !== String(egressProfile)) return { fresh: false, reason: 'plan_stale' }
  const expires = Date.parse(String(plan.expiresAt ?? ''))
  if (!Number.isFinite(expires)) return { fresh: false, reason: 'plan_stale' }
  if (expires <= Number(now)) return { fresh: false, reason: 'plan_expired' }
  return { fresh: true, reason: null }
}

/** 兼容旧调用：只要布尔。 */
export function planIsFresh(plan, options = {}) {
  return planFreshness(plan, options).fresh
}

/** 给 status/promptInfo/页面用的摘要，不暴露整份正文。 */
export function planSummary(plan) {
  if (!plan) return null
  return {
    planId: plan.planId,
    status: plan.status,
    policyVersion: plan.policyVersion,
    storeRevision: plan.storeRevision,
    scope: plan.scope,
    clientKind: plan.clientKind,
    egressProfile: plan.egressProfile,
    estimatorId: plan.estimatorId,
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
