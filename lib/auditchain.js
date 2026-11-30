/**
 * 鱼的记忆 · 审计 Hash 链
 *
 * 目标：任何一条审计被改、被删、被插入，复算都能发现。
 *
 * 规则：
 *   - 每条审计带 `prev_hash`（上一条的 hash，第一条为 null）与 `hash`
 *   - `hash = sha256(canonicalJson({ schema, prev_hash, ...record }))`
 *   - **兼容旧数据**：没有 `hash` 的旧行原样保留，视为「链以前的遗留」，
 *     校验时跳过，不判失败；链从第一条带 hash 的行开始。
 */
import { canonicalJson, sha256Hex } from './store.js'

export const AUDIT_SCHEMA = 'fish-memory/audit@1'

/** 参与计算的内容：整条记录（含时间、动作、理由），不含 hash 自身。 */
export function auditableBody(record) {
  const body = {}
  for (const key of Object.keys(record ?? {}).sort()) {
    if (key === 'hash' || key === 'prev_hash') continue
    body[key] = record[key]
  }
  return body
}

export function auditHash(record, prevHash = null) {
  return sha256Hex(
    canonicalJson({
      schema: AUDIT_SCHEMA,
      prev_hash: prevHash ?? null,
      ...auditableBody(record),
    }),
  )
}

/** 给一条新审计补上 prev_hash / hash（不修改入参）。 */
export function chainAudit(record, prevHash = null) {
  const prev = prevHash ?? null
  return { ...record, prev_hash: prev, hash: auditHash(record, prev) }
}

/**
 * 校验一串审计行（对象数组）。
 * @returns {{ok:boolean, total:number, chained:number, legacy:number, brokenAt:number|null, reason:string|null}}
 */
export function verifyAuditChain(lines) {
  const rows = Array.isArray(lines) ? lines : []
  let prevHash = null
  let chained = 0
  let legacy = 0

  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index]
    if (!row || typeof row !== 'object') {
      return { ok: false, total: rows.length, chained, legacy, brokenAt: index, reason: 'bad-record' }
    }
    if (!row.hash) {
      // 旧数据：链还没开始，或者中间混进一条手写行 —— 都按遗留处理，不判失败
      legacy += 1
      continue
    }
    const expected = auditHash(row, row.prev_hash ?? null)
    if (expected !== row.hash) {
      return { ok: false, total: rows.length, chained, legacy, brokenAt: index, reason: 'hash-mismatch' }
    }
    if (chained > 0 && (row.prev_hash ?? null) !== prevHash) {
      return { ok: false, total: rows.length, chained, legacy, brokenAt: index, reason: 'chain-broken' }
    }
    prevHash = row.hash
    chained += 1
  }

  return { ok: true, total: rows.length, chained, legacy, brokenAt: null, reason: null }
}

/** 取最后一条带 hash 的行，给下一条当 prev_hash。 */
export function tailHash(lines) {
  const rows = Array.isArray(lines) ? lines : []
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const row = rows[index]
    if (row && typeof row === 'object' && row.hash) return row.hash
  }
  return null
}
