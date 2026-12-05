/**
 * 鲸歌 · 血缘闸门（v4.3 §7 S9）
 *
 * 回路：读计划 → 输出 → 存回 → 再召回。拦法是 readFrom + served-plan：
 *   候选 readFrom.recordIds 与它引用的 served-plan.recordIds 交集非空
 *   → 默认拒晋升（lineage_echo）；
 *   除非有独立新证据（证据 sourceId 不在该 plan 的 recordIds 内且核验通过）。
 *
 * 与 S13 分工：S9 管子代理/桥回写，S13 管她自己的会话原文；共用台账，不共用判定。
 * 纯函数。
 */

/**
 * @param {object} input
 * @param {object|null} input.readFrom     { planId, revision, recordIds }
 * @param {object[]} [input.servedPlans]   served-plan 台账（含 planId/recordIds）
 * @param {object[]} [input.independent]   已核验的独立证据 [{ sourceId, ok }]
 */
export function lineageVerdict({ readFrom = null, servedPlans = [], independent = [] } = {}) {
  if (!readFrom || !readFrom.planId) {
    return { ok: true, hit: false, allow: true, reason: 'no_read_from', recordIds: [] }
  }
  const planId = String(readFrom.planId)
  const plan = (Array.isArray(servedPlans) ? servedPlans : []).find((entry) => String(entry?.planId ?? '') === planId) ?? null
  if (!plan) {
    // 查不到台账的计划：不按「命中」处理，但也不给独立证据；调用方按无血缘模型输出，
    // 信任仍然只是 model_generated（更低一级）。
    return { ok: true, hit: false, allow: true, reason: 'plan_unknown', planId, recordIds: [] }
  }
  const planRecordIds = new Set((Array.isArray(plan.recordIds) ? plan.recordIds : []).map(String))
  const claimed = (Array.isArray(readFrom.recordIds) ? readFrom.recordIds : []).map(String)
  const hit = claimed.filter((id) => planRecordIds.has(id))
  if (hit.length === 0) {
    return { ok: true, hit: false, allow: true, reason: null, planId, recordIds: [] }
  }
  const independentRows = (Array.isArray(independent) ? independent : []).filter(
    (row) => row && row.ok === true && row.sourceId && !planRecordIds.has(String(row.sourceId)),
  )
  if (independentRows.length > 0) {
    return {
      ok: true,
      hit: true,
      allow: true,
      reason: 'independent_evidence',
      planId,
      recordIds: hit,
      independent: independentRows.map((row) => String(row.sourceId)),
    }
  }
  return {
    ok: false,
    hit: true,
    allow: false,
    reason: 'lineage_echo',
    planId,
    recordIds: hit,
  }
}
