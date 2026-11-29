/**
 * 鱼的记忆 · 封存（SEALED）
 *
 * 一张卡片 = 正文 + 封条。正文规范化后算 sha256，封条只记 hash，不参与计算。
 * 卡片之间用 prev / prevHash 串成链；任何一处被改，复算立刻对不上 → 死档。
 */
import { canonicalJson, sha256Hex } from './store.js'

export const CARD_SCHEMA = 'fish-memory/card@1'
export const KINDS = ['memory', 'persona', 'character']
export const KIND_LABEL = { memory: '记忆卡', persona: '人格卡', character: '性格卡' }

/** 参与 hash 的正文（不含 seal 自身）。 */
export function sealableBody(card) {
  return {
    schema: card.schema,
    kind: card.kind,
    version: card.version,
    createdAt: card.createdAt,
    prev: card.prev ?? null,
    prevHash: card.prevHash ?? null,
    payload: card.payload,
  }
}

export function cardHash(card) {
  return sha256Hex(canonicalJson(sealableBody(card)))
}

/**
 * 造一张封存卡。
 * @param {object} input kind / version / payload / createdAt / prevCard
 */
export function sealCard(input) {
  const prevCard = input.prevCard ?? null
  const body = {
    schema: CARD_SCHEMA,
    kind: input.kind,
    version: input.version,
    createdAt: input.createdAt,
    prev: prevCard ? `${prevCard.kind}-v${prevCard.version}` : null,
    prevHash: prevCard?.seal?.hash ?? null,
    payload: input.payload,
  }
  const hash = cardHash(body)
  return {
    ...body,
    id: `${input.kind}-v${input.version}`,
    sealed: true,
    seal: { algo: 'sha256', hash, at: input.createdAt },
  }
}

/** 复算一张卡：封条在不在、hash 对不对。 */
export function verifyCard(card) {
  if (!card || typeof card !== 'object') {
    return { ok: false, reason: 'missing-card', expected: null, actual: null }
  }
  if (!card.seal || !card.seal.hash) {
    return { ok: false, reason: 'unsealed', expected: null, actual: null }
  }
  const actual = cardHash(card)
  if (actual !== card.seal.hash) {
    return { ok: false, reason: 'hash-mismatch', expected: card.seal.hash, actual }
  }
  if (card.schema !== CARD_SCHEMA) {
    return { ok: false, reason: 'schema-mismatch', expected: CARD_SCHEMA, actual: card.schema }
  }
  return { ok: true, reason: 'ok', expected: card.seal.hash, actual }
}

/**
 * 复算整条链：版本从 1 连续、每张的 prev/prevHash 指向前一张、每张自洽。
 * 返回第一条出问题的记录（含期望值/实际值），没问题就是 { ok: true }。
 */
export function verifyChain(kind, versions) {
  if (!Array.isArray(versions) || versions.length === 0) {
    return { ok: false, reason: 'empty-chain', kind, version: null }
  }
  let prev = null
  for (let index = 0; index < versions.length; index += 1) {
    const card = versions[index]
    const expectedVersion = index + 1
    if (card.version !== expectedVersion) {
      return {
        ok: false,
        kind,
        version: card.version ?? null,
        reason: 'version-gap',
        expected: expectedVersion,
        actual: card.version ?? null,
      }
    }
    if (prev === null) {
      if (card.prev !== null || card.prevHash !== null) {
        return {
          ok: false,
          kind,
          version: card.version,
          reason: 'genesis-has-prev',
          expected: null,
          actual: card.prev,
        }
      }
    } else if (card.prev !== `${prev.kind}-v${prev.version}` || card.prevHash !== prev.seal.hash) {
      return {
        ok: false,
        kind,
        version: card.version,
        reason: 'chain-break',
        expected: prev.seal.hash,
        actual: card.prevHash ?? null,
      }
    }
    const check = verifyCard(card)
    if (!check.ok) {
      return {
        ok: false,
        kind,
        version: card.version,
        reason: check.reason,
        expected: check.expected,
        actual: check.actual,
      }
    }
    prev = card
  }
  return { ok: true, kind, head: versions[versions.length - 1].seal.hash, count: versions.length }
}

/** 追加一版：旧版本整份留着，新版本接着链尾。 */
export function appendVersion(versions, card) {
  const list = Array.isArray(versions) ? versions.slice() : []
  list.push(card)
  return list
}

/** 死档标记：只记元数据，不动原始卡片文件。 */
export function deadRecord(problem, now) {
  return {
    schema: 'fish-memory/dead@1',
    at: now,
    kind: problem.kind ?? null,
    version: problem.version ?? null,
    reason: problem.reason,
    expected: problem.expected ?? null,
    actual: problem.actual ?? null,
    verdict: '死档',
    note: '该版本已被判为死档，不再注入提示词，也不覆盖原文件。',
  }
}
