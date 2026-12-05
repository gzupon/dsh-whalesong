/**
 * 鲸歌 · 提示计划原语（设计第 2 步）
 *
 * 这一步只做纯函数：
 *   budgetPlan(total)      五层固定配额（22 / 38 / 20 / 10 / 10，层间不转借）
 *   sortRecords(records)   稳定排序（分数 → 置信度 → 更新时间 → 稳定 ID）
 *   selectLayer(records)   按原子记录装入，不切成半句；超限写入原因码
 *   composePlan(...)       把五层选择和配额拼成只读计划
 *   promptText(plan)       纯格式化，不读时钟/文件/配置
 *
 * 不做：宿主 estimator 检测（第 3 步）、计划哈希/冻结/过期（第 4 步）、
 * 运行时注入接线（第 4 步）、预览面板（第 5 步）。
 */
import { fallbackEstimator } from './estimator.js'

export const POLICY_VERSION = 'memory-prompt-v6'

export const DEFAULT_BUDGET_TOKENS = 5500
export const B_MIN = 1000
export const RESERVE_RATIO = 0.1

/** 五层固定配额；顺序就是拼装与最终输出顺序。 */
export const LAYER_RATIOS = Object.freeze([
  { id: 'identity', header: '身份/价值核心', ratio: 0.22 },
  { id: 'relevant', header: '当前任务相关记忆', ratio: 0.38 },
  { id: 'recent', header: '近期事件', ratio: 0.2 },
  { id: 'index', header: '索引线索', ratio: 0.1 },
  { id: 'reserve', header: '', ratio: 0.1 },
])

export const REASON_CODES = Object.freeze([
  'scope_mismatch',
  'retracted',
  'superseded',
  'expired',
  'stale',
  'archived',
  'not_yet_valid',
  'conflict_unresolved',
  'plugin_system_snapshot',
  'plugin_derived_summary',
  'plugin_diagnostic',
  'unknown_provenance',
  'budget_low_priority',
  'item_too_large',
  'empty_text',
  'plan_stale',
  'estimator_failed',
  'host_budget_insufficient',
  'host_overhead_exceeds_reserve',
])

/**
 * 把总预算按固定比例分到五层。用最大余数法取整，保证总和恰好等于 total。
 * 层间不转借；reserve 永远是最后一层，且不会被顺延。
 */
export function budgetPlan(totalTokens) {
  const total = Number(totalTokens)
  if (!Number.isInteger(total) || total <= 0) {
    throw new TypeError('budgetPlan: totalTokens must be a positive integer')
  }
  const raw = LAYER_RATIOS.map((layer) => ({ ...layer, exact: total * layer.ratio }))
  const layers = raw.map((layer) => ({ ...layer, allocatedTokens: Math.floor(layer.exact) }))
  let left = total - layers.reduce((sum, layer) => sum + layer.allocatedTokens, 0)
  const order = [...layers.keys()].sort((a, b) => {
    const fraction = (layers[b].exact % 1) - (layers[a].exact % 1)
    return fraction !== 0 ? fraction : a - b
  })
  for (const index of order) {
    if (left <= 0) break
    layers[index].allocatedTokens += 1
    left -= 1
  }
  return {
    policyVersion: POLICY_VERSION,
    totalTokens: total,
    layers: layers.map(({ id, header, ratio, allocatedTokens }) => ({ id, header, ratio, allocatedTokens })),
  }
}

/**
 * 解析宿主预算（设计 v2 §8）：
 *   B_config 配置上限；H 宿主可用窗口；W 非记忆开销；B_eff = min(B_config, H−W)。
 *   W 超过 reserve 份额 → host_overhead_exceeds_reserve；B_eff < B_min → host_budget_insufficient。
 * 没有 H 时按 B_config−W 处理（H 视为无穷）。
 */
export function resolveBudget({ budgetTokens = DEFAULT_BUDGET_TOKENS, hostWindow = null, overheadTokens = 0, overheadMeasured = true } = {}) {
  const config = Number(budgetTokens)
  if (!Number.isInteger(config) || config <= 0) throw new TypeError('resolveBudget: budgetTokens must be a positive integer')
  const overhead = Number(overheadTokens)
  if (!Number.isFinite(overhead) || overhead < 0) throw new TypeError('resolveBudget: overheadTokens must be a non-negative number')
  const base = { policyVersion: POLICY_VERSION, configTokens: config, overheadTokens: overhead, minTokens: B_MIN }
  const window = hostWindow == null ? null : Number(hostWindow)
  if (window !== null && (!Number.isFinite(window) || window <= 0)) {
    throw new TypeError('resolveBudget: hostWindow must be a positive number')
  }
  const effective = window === null ? config - (overheadMeasured ? overhead : 0) : Math.min(config, window - (overheadMeasured ? overhead : 0))
  const reserveTokens = Math.floor(effective * RESERVE_RATIO)
  base.reserveTokens = reserveTokens
  if (!overheadMeasured && overhead > reserveTokens) {
    return { ok: false, reason: 'host_overhead_exceeds_reserve', ...base, effectiveTokens: null, hostWindow: null }
  }
  if (effective < B_MIN) {
    return { ok: false, reason: 'host_budget_insufficient', ...base, effectiveTokens: effective, hostWindow: window }
  }
  return {
    ok: true,
    ...base,
    effectiveTokens: effective,
    hostWindow: window,
    budget: budgetPlan(effective),
  }
}

/**
 * 把层头 + 换行/分隔符开销写进每层配额。
 * 提示段每层输出 header + '\n' + text，层间再补 '\n\n'；这里按 header+3 个换行保守计入。
 */
export function applyLayerOverheads(budget, estimator) {
  if (!budget || !Array.isArray(budget.layers)) throw new TypeError('applyLayerOverheads: budget is required')
  const estimate = estimator && typeof estimator.estimate === 'function' ? estimator : { estimate: estimateConservative }
  return {
    ...budget,
    layers: budget.layers.map((layer) => {
      if (layer.id === 'reserve') return { ...layer, overheadTokens: 0 }
      const header = String(layer.header ?? '')
      let measured = 0
      try {
        measured = Number(estimate.estimate(`${header}\n`))
      } catch {
        measured = 0
      }
      const overhead = measured + 2
      return { ...layer, overheadTokens: Number.isFinite(overhead) && overhead >= 0 ? Math.ceil(overhead) : 0 }
    }),
  }
}

function timeOf(value) {
  const ms = Date.parse(String(value ?? ''))
  return Number.isFinite(ms) ? ms : null
}

/**
 * 稳定排序：分数高 → 置信度高 → 更新时间新 → 稳定 ID 小。
 * 这里只做 tie-break；任务相关性打分留给后续步骤，score 由调用方给。
 * 不读时钟：所有时间比较都基于记录里的字段。
 */
export function compareRecords(a, b) {
  const scoreA = Number.isFinite(Number(a?.score)) ? Number(a.score) : 0
  const scoreB = Number.isFinite(Number(b?.score)) ? Number(b.score) : 0
  if (scoreA !== scoreB) return scoreB - scoreA

  const confidenceA = Number.isFinite(Number(a?.confidence)) ? Number(a.confidence) : 0
  const confidenceB = Number.isFinite(Number(b?.confidence)) ? Number(b.confidence) : 0
  if (confidenceA !== confidenceB) return confidenceB - confidenceA

  const timeA = timeOf(a?.updatedAt ?? a?.validFrom ?? a?.at) ?? 0
  const timeB = timeOf(b?.updatedAt ?? b?.validFrom ?? b?.at) ?? 0
  if (timeA !== timeB) return timeB - timeA

  return String(a?.id ?? '').localeCompare(String(b?.id ?? ''))
}

export function sortRecords(records) {
  return [...(Array.isArray(records) ? records : [])].sort(compareRecords)
}

/**
 * 保守回退估算：UTF-8 字节 × 1.10 向上取整。只用于第 2 步把预算跑起来；
 * 第 3 步会接宿主 estimator，并把这里明确标成 estimated。
 */
export function estimateConservative(text) {
  const bytes = Buffer.byteLength(String(text ?? ''), 'utf8')
  return Math.ceil(bytes * 1.1)
}

/**
 * 按原子边界把记录装入一层：
 * - 记录文本整条放入或整条不放，绝不从句子中间截断；
 * - 一条本身超过整层配额 → item_too_large；
 * - 剩余预算放不下这条 → budget_low_priority；
 * - 空文本 → empty_text。
 * records 需要先经过 sortRecords（这里不隐式排序，保持调用方可解释）。
 */
export function selectLayer(records, { allocatedTokens, overheadTokens = 0, estimate = estimateConservative } = {}) {
  const allocated = Number(allocatedTokens)
  if (!Number.isInteger(allocated) || allocated < 0) {
    throw new TypeError('selectLayer: allocatedTokens must be a non-negative integer')
  }
  const overhead = Math.ceil(Number(overheadTokens) || 0)
  if (!Number.isFinite(overhead) || overhead < 0) {
    throw new TypeError('selectLayer: overheadTokens must be a non-negative number')
  }
  let usedTokens = overhead
  const available = Math.max(0, allocated - overhead)
  const selected = []
  const dropped = []
  if (overhead > allocated) {
    for (const record of Array.isArray(records) ? records : []) {
      dropped.push({ id: String(record?.id ?? ''), reason: 'item_too_large' })
    }
    return {
      text: '',
      selectedIds: [],
      dropped,
      candidateCount: Array.isArray(records) ? records.length : 0,
      overheadTokens: overhead,
      allocatedTokens: allocated,
      usedTokens,
      remainingTokens: 0,
    }
  }
  for (const record of Array.isArray(records) ? records : []) {
    const id = String(record?.id ?? '')
    const text = String(record?.text ?? '')
    if (!text.trim()) {
      dropped.push({ id, reason: 'empty_text' })
      continue
    }
    const tokens = Number(estimate(text))
    if (!Number.isFinite(tokens) || tokens < 0) {
      dropped.push({ id, reason: 'item_too_large' })
      continue
    }
    if (tokens > available) {
      dropped.push({ id, reason: 'item_too_large' })
      continue
    }
    if (usedTokens + tokens > allocated) {
      dropped.push({ id, reason: 'budget_low_priority' })
      continue
    }
    usedTokens += tokens
    selected.push({ id, text, tokens })
  }
  return {
    text: selected.map((row) => row.text).join('\n'),
    selectedIds: selected.map((row) => row.id),
    dropped,
    candidateCount: Array.isArray(records) ? records.length : 0,
    overheadTokens: overhead,
    allocatedTokens: allocated,
    usedTokens,
    remainingTokens: Math.max(0, allocated - usedTokens),
  }
}

/**
 * 拼一个只读计划。第 2 步不冻结、不算哈希、不校验；只保证：
 * - 层顺序固定；
 * - reserve 不计入注入文本；
 * - injectedText 与 promptText(plan) 是同一份。
 */
export function composePlan({ budget, selections = {} } = {}) {
  if (!budget || !Array.isArray(budget.layers)) {
    throw new TypeError('composePlan: budget is required')
  }
  const layers = budget.layers.map((layer) => {
    const picked = selections[layer.id]
    if (!picked) {
      return {
        ...layer,
        text: '',
        selectedIds: [],
        dropped: [],
        candidateCount: 0,
        overheadTokens: 0,
        usedTokens: 0,
        remainingTokens: layer.allocatedTokens,
      }
    }
    return {
      ...layer,
      text: String(picked.text ?? ''),
      selectedIds: [...(picked.selectedIds ?? [])],
      dropped: [...(picked.dropped ?? [])],
      candidateCount: Number(picked.candidateCount ?? 0),
      overheadTokens: Number(picked.overheadTokens ?? 0),
      usedTokens: Number(picked.usedTokens ?? 0),
      remainingTokens: Number(picked.remainingTokens ?? layer.allocatedTokens),
    }
  })
  const plan = {
    policyVersion: budget.policyVersion ?? POLICY_VERSION,
    budgetTokens: budget.totalTokens,
    layers,
    injectedText: '',
  }
  plan.injectedText = promptText(plan)
  return plan
}

/**
 * 整串复测 + 修复循环（设计 v2 §11 第 2 条）。
 *
 * 先按层配额选好完整记录，再对 promptText(plan) 整串计量；超过四层配额和时，
 * 按全局保留优先级逆序丢完整记录并重组：index → recent → relevant → identity。
 * identity 层有候选却一条都放不下 → host_budget_insufficient；不允许静默截断。
 *
 * 第 2 步的 selectLayer 不计层头/分隔符；这里用整串复测兜住这部分开销，
 * 第 2 步补丁 B 会把层头开销前移到选层阶段。
 */
export function buildFittedPlan({ budget, candidates = {}, estimator } = {}) {
  if (!budget || !Array.isArray(budget.layers)) throw new TypeError('buildFittedPlan: budget is required')
  const measure = estimator && typeof estimator.estimate === 'function' ? estimator : fallbackEstimator()
  const injectLayers = budget.layers.filter((layer) => layer.id !== 'reserve')
  const allowedTokens = injectLayers.reduce((sum, layer) => sum + layer.allocatedTokens, 0)
  const queues = {}
  for (const layer of injectLayers) queues[layer.id] = sortRecords(candidates[layer.id] ?? [])
  const dropped = []
  const dropOrder = ['index', 'recent', 'relevant', 'identity']

  const compose = () => {
    const selections = {}
    const emptyIdentity = queues.identity.length > 0 && selectLayer(queues.identity, { allocatedTokens: budget.layers.find((l) => l.id === 'identity').allocatedTokens, overheadTokens: budget.layers.find((l) => l.id === 'identity').overheadTokens ?? 0, estimate: measure.estimate }).selectedIds.length === 0
    for (const layer of injectLayers) {
      selections[layer.id] = selectLayer(queues[layer.id], { allocatedTokens: layer.allocatedTokens, overheadTokens: layer.overheadTokens ?? 0, estimate: measure.estimate })
    }
    return { selections, plan: composePlan({ budget, selections }), emptyIdentity }
  }

  let state = null
  let attempts = 1
  try {
    state = compose()
  } catch {
    return {
      ok: false,
      reason: 'estimator_failed',
      plan: null,
      validation: { status: 'failed', checks: ['estimator_failed'], reasonCodes: ['estimator_failed'] },
      attempts,
      measuredTokens: null,
      allowedTokens,
      dropped,
      estimator: estimatorMetaOf(measure),
    }
  }
  while (true) {
    let tokens = null
    try {
      const full = promptText(state.plan)
      tokens = Number(measure.measure ? measure.measure(full) : measure.estimate(full))
    } catch {
      return {
        ok: false,
        reason: 'estimator_failed',
        plan: state.plan,
        validation: { status: 'failed', checks: ['estimator_failed'], reasonCodes: ['estimator_failed'] },
        attempts,
        measuredTokens: null,
        allowedTokens,
        dropped,
        estimator: estimatorMetaOf(measure),
      }
    }
    if (state.emptyIdentity) {
      return {
        ok: false,
        reason: 'host_budget_insufficient',
        plan: state.plan,
        validation: { status: 'failed', checks: ['identity_empty'], reasonCodes: ['host_budget_insufficient'] },
        attempts,
        measuredTokens: Number.isFinite(tokens) ? tokens : null,
        allowedTokens,
        dropped,
        estimator: estimatorMetaOf(measure),
      }
    }
    const hard = queues.identity.filter((row) => row.hardBoundary === true).map((row) => String(row.id))
    const picked = new Set(state.selections.identity?.selectedIds ?? [])
    if (hard.some((id) => !picked.has(id))) {
      return {
        ok: false,
        reason: 'host_budget_insufficient',
        plan: state.plan,
        validation: { status: 'failed', checks: ['hard_boundary_missing'], reasonCodes: ['host_budget_insufficient'] },
        attempts,
        measuredTokens: null,
        allowedTokens,
        dropped,
        estimator: estimatorMetaOf(measure),
      }
    }
    if (Number.isFinite(tokens) && tokens <= allowedTokens) {
      const exact = measure.exact === true
      return {
        ok: true,
        plan: state.plan,
        validation: {
          status: exact ? 'passed' : 'warning',
          checks: ['full_text_within_allocations', exact ? 'exact_estimator' : 'estimated_only'],
          reasonCodes: [],
        },
        attempts,
        measuredTokens: tokens,
        allowedTokens,
        dropped,
        estimator: estimatorMetaOf(measure),
      }
    }
    const layerId = dropOrder.find((id) => (state.selections[id]?.selectedIds.length ?? 0) > 0)
    if (!layerId) {
      return {
        ok: false,
        reason: 'budget_repair_exceeded',
        plan: state.plan,
        validation: { status: 'failed', checks: ['full_text_over_budget'], reasonCodes: ['budget_low_priority', 'host_budget_insufficient'] },
        attempts,
        measuredTokens: Number.isFinite(tokens) ? tokens : null,
        allowedTokens,
        dropped,
        estimator: estimatorMetaOf(measure),
      }
    }
    const queue = queues[layerId]
    const selected = new Set(state.selections[layerId].selectedIds)
    const index = [...queue].reverse().findIndex((row) => selected.has(String(row.id)) && !(row.hardBoundary === true))
    if (index < 0) break
    const removeAt = queue.length - 1 - index
    const [removed] = queue.splice(removeAt, 1)
    dropped.push({ id: String(removed?.id ?? ''), layer: layerId, reason: 'budget_low_priority' })
    state = compose()
    attempts += 1
    if (attempts > 500) break
  }
  return {
    ok: false,
    reason: 'budget_repair_exceeded',
    plan: state.plan,
    validation: { status: 'failed', checks: ['budget_repair_exceeded'], reasonCodes: ['budget_low_priority'] },
    attempts,
    measuredTokens: null,
    allowedTokens,
    dropped,
    estimator: estimatorMetaOf(measure),
  }
}

function estimatorMetaOf(estimator) {
  return {
    kind: estimator.kind ?? 'unknown',
    exact: estimator.exact === true,
    version: estimator.version ?? null,
  }
}

/**
 * 纯格式化：只读 plan.layers，不做过滤、排序、裁剪、计量或日志。
 * 固定顺序 identity → relevant → recent → index；reserve 与空层不输出。
 */
export const LAYER_ORDER = Object.freeze(['identity', 'relevant', 'recent', 'index'])

const HEADER_BY_ID = Object.freeze(Object.fromEntries(LAYER_RATIOS.map((layer) => [layer.id, layer.header])))

/**
 * 纯格式化：常量层序与常量表头，不信任 plan.layers 的数组顺序/header。
 * reserve 与空层不输出；不读时钟/文件/配置。
 */
export function promptText(plan) {
  const byId = new Map((Array.isArray(plan?.layers) ? plan.layers : []).map((layer) => [layer?.id, layer]))
  return LAYER_ORDER.map((id) => {
    const text = String(byId.get(id)?.text ?? '')
    if (!text) return ''
    return `${HEADER_BY_ID[id]}\n${text}`
  })
    .filter(Boolean)
    .join('\n\n')
}
