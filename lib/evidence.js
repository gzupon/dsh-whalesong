/**
 * 鲸歌 · 证据回指核验（v4.3 §7 S10 / §13.5.6）
 *
 * evidenceHint 只是提示，不能自报等级：
 *   - 指向 dsh-fish 事件：核验 id 真实存在，按该记录自己的证据定级；
 *   - 指向 tx_ 原文：user 侧且 speaker=owner 且 hash 对得上才可升 user_asserted；
 *     assistant 侧只能证明「她说过」，不升；guest/group 侧是 external_untrusted；
 *   - 核验不到 / hash 不符 / echoed → evidence_unverified，降级成 model_inference。
 *
 * 纯函数：tx 指针与 fish 记录由调用方读好传进来，这里不碰盘。
 */

export const EVIDENCE_TIERS = Object.freeze(['verified', 'user_asserted', 'model_generated', 'external_untrusted', 'unknown'])

const KIND_BY_TIER = Object.freeze({
  verified: 'tool_verified',
  user_asserted: 'user_explicit',
  model_generated: 'model_inference',
  external_untrusted: 'external_source',
})

/** 把一条 fish 记录自己带的证据折算成能接受的最高等级。 */
export function tierOfFishRecord(record = {}) {
  const kinds = new Set((Array.isArray(record.evidence) ? record.evidence : []).map((row) => String(row?.kind ?? '')))
  if (kinds.has('external_source')) return 'external_untrusted'
  if (kinds.has('tool_verified') || kinds.has('human_curated')) return 'verified'
  if (kinds.has('user_explicit') || kinds.has('user_implicit')) return 'user_asserted'
  if (kinds.has('model_inference')) return 'model_generated'
  return 'unknown'
}

/**
 * @param {object} input
 * @param {object[]} [input.hints]       evidenceHint 列表
 * @param {Map<string,object>} [input.txIndex]  txId → 指针
 * @param {Map<string,object>} [input.fishIndex] id/别名 → fish 记录
 * @param {string} [input.owner]         原文里 user 侧的 speaker（默认 owner）
 * @returns {{verdicts: object[], verifiedAt: string|null, bestTier: string, independent: object[]}}
 */
export function verifyEvidenceHints({ hints = [], txIndex = new Map(), fishIndex = new Map(), owner = 'owner', at = null } = {}) {
  const verdicts = []
  let verifiedAt = null
  let bestRank = -1
  for (const raw of Array.isArray(hints) ? hints : []) {
    if (!raw || !raw.sourceId) continue
    const sourceId = String(raw.sourceId)
    const verdict = verifyOne({ hint: raw, sourceId, txIndex, fishIndex, owner, at })
    verdicts.push(verdict)
    if (verdict.tier !== 'unknown' && verdict.tier !== 'model_generated') {
      const stamp = verdict.at ?? at
      if (stamp && (verifiedAt === null || Date.parse(stamp) > Date.parse(verifiedAt))) verifiedAt = stamp
    }
    const rank = EVIDENCE_TIERS.indexOf(verdict.tier)
    if (rank >= 0 && (bestRank < 0 || rank < bestRank)) bestRank = rank
  }
  // independent：核验通过、且来源不在注入记录里（由调用方再用 plan.recordIds 过滤）。
  const independent = verdicts.filter((row) => row.ok === true)
  return {
    verdicts,
    verifiedAt,
    bestTier: bestRank >= 0 ? EVIDENCE_TIERS[bestRank] : 'unknown',
    independent,
  }
}

function verifyOne({ hint, sourceId, txIndex, fishIndex, owner, at }) {
  if (sourceId.startsWith('tx_')) {
    const pointer = txIndex.get(sourceId) ?? null
    if (!pointer) return reject(sourceId, 'evidence_unverified', at)
    if (pointer.echoed === true) return reject(sourceId, 'evidence_unverified', at)
    if (pointer.role === 'assistant') return { sourceId, ok: true, tier: 'model_generated', reason: null, at }
    if (pointer.role !== 'user') return reject(sourceId, 'evidence_unverified', at)
    const speaker = String(pointer.speakerId ?? pointer.speaker ?? '')
    if (speaker !== String(owner) && speaker !== 'owner') {
      return { sourceId, ok: true, tier: 'external_untrusted', reason: 'guest_speaker', at }
    }
    const expected = hint.textSha256 == null ? null : String(hint.textSha256)
    if (!expected || expected !== String(pointer.textSha256 ?? '')) {
      return reject(sourceId, 'evidence_unverified', at)
    }
    return { sourceId, ok: true, tier: 'user_asserted', reason: null, at }
  }

  const record = fishIndex.get(sourceId) ?? null
  if (!record) return reject(sourceId, 'evidence_unverified', at)
  const tier = tierOfFishRecord(record)
  if (tier === 'unknown') return reject(sourceId, 'evidence_unverified', at)
  return { sourceId, ok: true, tier, reason: tier === 'model_generated' ? 'assistant_side' : null, at }
}

function reject(sourceId, reason, at) {
  return { sourceId, ok: false, tier: 'unknown', reason, at }
}

/** 证据行：核验不到的降 model_inference，并保留 evidence_unverified 由调用方记原因。 */
export function evidenceRowOf(verdict, at) {
  const tier = verdict.ok === false ? 'model_generated' : verdict.tier
  const kind = KIND_BY_TIER[tier] ?? 'model_inference'
  return {
    sourceId: String(verdict.sourceId),
    kind,
    at: verdict.at ?? at ?? null,
    verified: verdict.ok === true,
    reason: verdict.reason ?? null,
  }
}

/** 独立新证据：核验通过、且 sourceId 不在该计划的 recordIds 里。 */
export function independentEvidence(verdicts, planRecordIds = []) {
  const blocked = new Set((Array.isArray(planRecordIds) ? planRecordIds : []).map(String))
  return (Array.isArray(verdicts) ? verdicts : []).filter((row) => row.ok === true && !blocked.has(String(row.sourceId)))
}
