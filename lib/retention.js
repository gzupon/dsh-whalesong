/**
 * 鲸歌 · 账本保留期（D17 补充）
 *
 * 只裁诊断类账本：audit / usage / served-plan 台账。
 * ledger 永不调用这里；它是真相，不是缓存。
 *
 * 双帽：先按时间，再按行数；两者都满足才留。
 * 时间戳缺失/坏行的记录保守保留，不因为解析失败被误删。
 */
import fs from 'node:fs'

export const RETENTION_LIMITS = Object.freeze({
  audit: Object.freeze({ days: 90, maxRows: 20_000 }),
  usage: Object.freeze({ days: 365, maxRows: 20_000 }),
  servedPlan: Object.freeze({ days: 180, maxRows: 5_000 }),
})

function stampOf(row) {
  if (!row || typeof row !== 'object') return null
  const raw = row.at ?? row.createdAt ?? row.updatedAt ?? null
  const value = Date.parse(String(raw ?? ''))
  return Number.isFinite(value) ? value : null
}

/**
 * 就地裁一个 jsonl。返回被删的行（供调用方清派生索引）。
 * 文件不存在/没有可删项时不写盘。
 */
export function pruneJsonlFile(file, { maxRows, days, now = Date.now() } = {}) {
  const cap = Math.max(1, Number(maxRows) || 0)
  const ageMs = Math.max(0, Number(days) || 0) * 24 * 3600 * 1000
  const nowMs = Number(now)
  if (!fs.existsSync(file)) return { removed: 0, removedRows: [], kept: 0, changed: false }
  let raw = ''
  try {
    raw = fs.readFileSync(file, 'utf8')
  } catch {
    return { removed: 0, removedRows: [], kept: 0, changed: false }
  }
  const lines = raw.split('\n')
  const rows = []
  for (const line of lines) {
    if (!line.trim()) continue
    let row = null
    try {
      row = JSON.parse(line)
    } catch {
      row = null
    }
    rows.push({ line, row, stamp: stampOf(row) })
  }
  const cutoff = nowMs - ageMs
  let kept = rows.filter((item) => item.stamp == null || item.stamp >= cutoff)
  if (kept.length > cap) kept = kept.slice(-cap)
  const keepSet = new Set(kept.map((item) => item.line))
  const removedRows = rows.filter((item) => !keepSet.has(item.line)).map((item) => item.row).filter(Boolean)
  if (removedRows.length === 0) return { removed: 0, removedRows: [], kept: rows.length, changed: false }
  const next = kept.map((item) => item.line).join('\n') + (kept.length ? '\n' : '')
  fs.writeFileSync(file, next, 'utf8')
  return { removed: removedRows.length, removedRows, kept: kept.length, changed: true }
}
