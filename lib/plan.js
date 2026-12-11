/**
 * 鲸歌 · 提示计划原语（设计第 2 步，v4.3 §9/§10/§12）
 *
 * 这一步只做纯函数：
 *   budgetPlan(total, profile)  两套档位（core / subagent），层间不转借
 *   sortRecords(records)        稳定排序（分数 → 置信度 → verifiedAt → 稳定 ID）
 *   selectLayer(records)        按原子记录装入，不切成半句；超限写入原因码
 *   composePlan(...)            把层选择和配额拼成只读计划
 *   promptText(plan)            纯格式化，不读时钟/文件/配置
 *
 * 不做：宿主 estimator 检测（第 3 步）、计划哈希/冻结/过期（第 4 步）、
 * 运行时注入接线（第 4 步）、预览面板（第 5 步）。
 */
import { fallbackEstimator } from './estimator.js'

export const POLICY_VERSION = 'memory-prompt-v8'

export const DEFAULT_BUDGET_TOKENS = 5500
export const B_MIN = 1000
export const RESERVE_RATIO = 0.1

/**
 * 两套固定配额（§9）。core 是本地注入；subagent 多一层「子代理参考」，
 * 由 relevant/recent/index 各让出 4/2/2 个百分点换来，reserve 不变。
 * 切换档位必须递增 policyVersion。
 */
export const LAYER_PROFILES = Object.freeze({
  core: Object.freeze([
    { id: 'identity', header: '身份/价值核心', ratio: 0.22 },
    { id: 'relevant', header: '当前任务相关记忆', ratio: 0.38 },
    { id: 'recent', header: '近期事件', ratio: 0.2 },
    { id: 'index', header: '索引线索', ratio: 0.1 },
    { id: 'reserve', header: '', ratio: 0.1 },
  ]),
  subagent: Object.freeze([
    { id: 'identity', header: '身份/价值核心', ratio: 0.22 },
    { id: 'relevant', header: '当前任务相关记忆', ratio: 0.34 },
    { id: 'recent', header: '近期事件', ratio: 0.18 },
    { id: 'index', header: '索引线索', ratio: 0.08 },
    { id: 'subagent', header: '子代理参考（非她的自述）', ratio: 0.08 },
    { id: 'reserve', header: '', ratio: 0.1 },
  ]),
})

/** 兼容旧导出：默认 core 档。 */
export const LAYER_RATIOS = LAYER_PROFILES.core

export function layerRatios(profile = 'core') {
  return LAYER_PROFILES[profile] ?? LAYER_PROFILES.core
}

/** §17 原因码权威表的代码侧注册；测试保证与文档一致。 */
export const REASON_CODES = Object.freeze([
  // 资格
  'scope_mismatch',
  'not_yet_valid',
  'expired',
  'stale',
  'retracted',
  'superseded',
  'archived',
  'conflict_unresolved',
  'plugin_system_snapshot',
  'plugin_derived_summary',
  'plugin_diagnostic',
  'unknown_provenance',
  'subagent_core_forbidden',
  // 预算/装配
  'duplicate_of_selected',
  'budget_low_priority',
  'item_too_large',
  'empty_text',
  'budget_repair_exceeded',
  'estimator_failed',
  'host_budget_insufficient',
  'host_overhead_exceeds_reserve',
  // 计划
  'plan_stale',
  'plan_expired',
  'not-built',
  'chain-broken',
  // 写入/摄入
  'write_oversized',
  'duplicate_content',
  'content_echo',
  'identity_not_allowed',
  'invalid_share_policy',
  'private_in_group',
  'group_shared_in_private',
  'invalid_transition',
  'not_ready',
  'upstream_missing',
  'lineage_echo',
  'evidence_unverified',
  // 原文
  'transcript_disabled',
  'transcript_unsupported',
  'transcript_scope_mismatch',
  'transcript_not_owner',
  'transcript_tail_limited',
  'transcript_missing',
  'transcript_echo_suppressed',
  // 出境/子代理
  'egress_denied',
  'egress_disabled',
  'subagent_identity_forbidden',
  'bridge_disabled',
  'transcript_only',
  'transcript_egress_forbidden',
  // 服务/并发
  'revision_conflict',
  'idempotency_replay',
  'unauthorized_scope',
  'protocol_unsupported',
  'unknown_estimator',
  'service_locked',
  'ledger_corrupt',
  'commit_failed',
  'not_found',
])

/**
 * 把总预算按固定比例分到各层。用最大余数法取整，保证总和恰好等于 total。
 * 层间不转借；reserve 永远是最后一层，且不会被顺延。
 */
export function budgetPlan(totalTokens, profile = 'core', layerCaps = null) {
  const total = Number(totalTokens)
  if (!Number.isInteger(total) || total <= 0) {
    throw new TypeError('budgetPlan: totalTokens must be a positive integer')
  }
  const ratios = layerRatios(profile)
  const raw = ratios.map((layer) => ({ ...layer, exact: total * layer.ratio }))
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
  // v8：每层可选上限（0 = 该层关闭）。只往下削，不往上借；reserve 不参与。
  const caps = layerCaps && typeof layerCaps === 'object' ? layerCaps : null
  const capped = layers.map((layer) => {
    if (!caps || layer.id === 'reserve') return { ...layer }
    const cap = caps[layer.id] == null ? null : Number(caps[layer.id])
    if (!Number.isInteger(cap) || cap < 0) return { ...layer }
    return { ...layer, allocatedTokens: Math.min(layer.allocatedTokens, cap) }
  })
  return {
    policyVersion: POLICY_VERSION,
    profile: LAYER_PROFILES[profile] ? profile : 'core',
    totalTokens: total,
    layers: capped.map(({ id, header, ratio, allocatedTokens }) => ({ id, header, ratio, allocatedTokens })),
    layerCaps: caps,
  }
}

/**
 * 解析宿主预算（设计 v2 §8）：
 *   B_config 配置上限；H 宿主可用窗口；W 非记忆开销；B_eff = min(B_config, H−W)。
 *   W 超过 reserve 份额 → host_overhead_exceeds_reserve；B_eff < B_min → host_budget_insufficient。
 * 没有 H 时按 B_config−W 处理（H 视为无穷）。
 */
export function resolveBudget({ budgetTokens = DEFAULT_BUDGET_TOKENS, hostWindow = null, overheadTokens = 0, overheadMeasured = true, profile = 'core', layerCaps = null } = {}) {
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
    budget: budgetPlan(effective, profile, layerCaps),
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
 * 稳定排序：分数高 → 置信度高 → verifiedAt 新 → 稳定 ID 小（§10）。
 * verifiedAt 为 null 时回退 validFrom；两处都没有就按 0 处理，不再读 updatedAt
 * 这类契约里不存在的键。不读时钟。
 */
export function compareRecords(a, b) {
  const scoreA = Number.isFinite(Number(a?.score)) ? Number(a.score) : 0
  const scoreB = Number.isFinite(Number(b?.score)) ? Number(b.score) : 0
  if (scoreA !== scoreB) return scoreB - scoreA

  const confidenceA = Number.isFinite(Number(a?.confidence)) ? Number(a.confidence) : 0
  const confidenceB = Number.isFinite(Number(b?.confidence)) ? Number(b.confidence) : 0
  if (confidenceA !== confidenceB) return confidenceB - confidenceA

  const timeA = timeOf(a?.verifiedAt ?? a?.validFrom) ?? 0
  const timeB = timeOf(b?.verifiedAt ?? b?.validFrom) ?? 0
  if (timeA !== timeB) return timeB - timeA

  return String(a?.id ?? '').localeCompare(String(b?.id ?? ''))
}

export function sortRecords(records) {
  return [...(Array.isArray(records) ? records : [])].sort(compareRecords)
}

/**
 * 保守回退估算：UTF-8 字节 × 0.40 向上取整（v7：CJK 友好）。
 * 中文一字三字节 ≈ 1.2 token/字；旧口径 ×1.10 会把中文超估约 3 倍。
 */
export function estimateConservative(text) {
  const bytes = Buffer.byteLength(String(text ?? ''), 'utf8')
  return Math.ceil(bytes * 0.4)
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
  const rows = Array.isArray(records) ? records : []
  // 空层不记开销：层头根本不输出，usedTokens 必须是 0（D5）。
  if (rows.length === 0) {
    return {
      text: '',
      selectedIds: [],
      dropped,
      candidateCount: 0,
      overheadTokens: overhead,
      allocatedTokens: allocated,
      usedTokens: 0,
      remainingTokens: allocated,
    }
  }
  if (overhead > allocated) {
    // v8：配额为 0（或被上限削到比层头还小）→ 整层关闭，不记开销、不算 used。
    for (const record of rows) {
      dropped.push({ id: String(record?.id ?? ''), reason: 'budget_low_priority' })
    }
    return {
      text: '',
      selectedIds: [],
      dropped,
      candidateCount: rows.length,
      overheadTokens: 0,
      allocatedTokens: allocated,
      usedTokens: 0,
      remainingTokens: allocated,
    }
  }
  for (const record of rows) {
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
    candidateCount: rows.length,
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
 * 固定顺序 identity → relevant → recent → index → subagent（§12）；
 * reserve 与空层不输出。
 */
export const LAYER_ORDER = Object.freeze(['identity', 'relevant', 'recent', 'index', 'subagent'])

const HEADER_BY_ID = Object.freeze(
  Object.fromEntries(
    [...LAYER_PROFILES.core, ...LAYER_PROFILES.subagent].map((layer) => [layer.id, layer.header]),
  ),
)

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
