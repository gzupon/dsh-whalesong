/**
 * 鱼的记忆 · 审计（S1）
 *
 * 两条链：
 *   audit.jsonl —— 插件动作（bootstrap / cycle / revise / contract / rollback…）
 *   AUDIT.log   —— 会话动作流（user / assistant / tool…，页面和提示词读它）
 *
 * 每条记录带 prev_hash 与 hash；hash 只排除 hash 自身，所以改一个字、
 * 删一行、插一行都能复算出来。旧数据没有 hash 的行按「链以前的遗留」跳过，
 * 不判失败——升级前的审计不能因为格式变旧就整份作废。
 *
 * 为什么不在这里读 $DSH_HOME：所有路径由调用方经 store 的 packPaths 传进来，
 * 测试用临时目录时不会碰到真实数据。
 */
import fs from 'node:fs'
import path from 'node:path'

import { appendJsonl, canonicalJson, nowIso, readJsonl, sha256Hex } from './store.js'

const AUDIT_FILE = 'audit.jsonl'
const LOG_FILE = 'AUDIT.log'
const DEFAULT_MAX_BYTES = 2 * 1024 * 1024
const DEFAULT_KEEP = 5

function clockOf(now) {
  if (typeof now === 'function') return now
  return () => (now === undefined ? Date.now() : now)
}

/** hash 覆盖除 hash 外的所有字段；prev_hash 也在里面，所以链能自证。 */
export function auditHash(record) {
  const body = {}
  for (const [key, value] of Object.entries(record ?? {})) {
    if (key === 'hash') continue
    body[key] = value
  }
  return sha256Hex(canonicalJson(body))
}

/** 给一条记录接上一条的 hash；不修改入参。 */
export function chainRecord(record, prevHash) {
  const body = { ...(record ?? {}), prev_hash: prevHash ?? null }
  return { ...body, hash: auditHash(body) }
}

function normalizeLine(line) {
  if (typeof line !== 'string') return line
  const trimmed = line.trim()
  if (!trimmed) return null
  try {
    return JSON.parse(trimmed)
  } catch {
    return undefined
  }
}

/**
 * 校验一串审计行（对象数组，或从文件直接切出来的字符串数组）。
 * 首个带 hash 的行是锚点：轮转/裁剪后它前面的历史可能不在了，
 * 所以不要求它的 prev_hash 必须为 null；从第二个 hash 行开始必须首尾相接。
 */
export function verifyAuditChain(lines) {
  const rows = Array.isArray(lines) ? lines : []
  let prevHash = null
  let chained = 0
  for (let index = 0; index < rows.length; index += 1) {
    const row = normalizeLine(rows[index])
    if (row === null) continue
    if (row === undefined || !row || typeof row !== 'object' || Array.isArray(row)) {
      return { ok: false, reason: 'chain-broken', index, total: rows.length }
    }
    if (!row.hash) {
      // 遗留行：只跳过，不影响链；它们通常排在带 hash 的行之前。
      continue
    }
    if (typeof row.hash !== 'string') {
      return { ok: false, reason: 'hash-mismatch', index, total: rows.length }
    }
    const expected = auditHash(row)
    if (expected !== row.hash) {
      return { ok: false, reason: 'hash-mismatch', index, total: rows.length }
    }
    if (chained > 0 && (row.prev_hash ?? null) !== prevHash) {
      return { ok: false, reason: 'chain-broken', index, total: rows.length }
    }
    prevHash = row.hash
    chained += 1
  }
  return { ok: true, total: rows.length }
}

/** 取最后一条带 hash 的行的 hash；没有就返回 null（链起点）。 */
export function tailHash(lines) {
  const rows = Array.isArray(lines) ? lines : []
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const row = normalizeLine(rows[index])
    if (row && typeof row === 'object' && typeof row.hash === 'string' && row.hash) {
      return row.hash
    }
  }
  return null
}

function humanAgo(ms) {
  const value = Math.max(0, Number(ms) || 0)
  if (value < 60_000) return '刚刚'
  if (value < 3_600_000) return `${Math.floor(value / 60_000)} 分钟前`
  if (value < 86_400_000) return `${Math.floor(value / 3_600_000)} 小时前`
  return `${Math.floor(value / 86_400_000)} 天前`
}

/**
 * 一个包一个审计写入器。`dir` 是包根目录（里面同时有 audit.jsonl 和 AUDIT.log）。
 * append 两份都写：审计链要的是「同一串动作在两边都留痕」。
 */
export function createAudit({ dir, now, maxBytes = DEFAULT_MAX_BYTES, keep = DEFAULT_KEEP, enabled = true } = {}) {
  const baseDir = path.resolve(String(dir ?? '.'))
  const auditFile = path.join(baseDir, AUDIT_FILE)
  const logFile = path.join(baseDir, LOG_FILE)
  const clock = clockOf(now)
  const max = Number.isFinite(Number(maxBytes)) ? Math.max(0, Number(maxBytes)) : DEFAULT_MAX_BYTES
  const keepCount = Number.isFinite(Number(keep)) ? Math.max(1, Math.trunc(Number(keep))) : DEFAULT_KEEP

  function rowsOf(file) {
    try {
      return readJsonl(file).rows
    } catch {
      return []
    }
  }

  function rotateFile(file) {
    try {
      if (!fs.existsSync(file)) return
      if (fs.statSync(file).size <= max) return
    } catch {
      return
    }
    try {
      // 先扔掉最旧的一份，再整体后移，最后当前文件变成 .1。
      try {
        fs.rmSync(`${file}.${keepCount}`, { force: true })
      } catch {
        /* 不存在就算了 */
      }
      for (let index = keepCount - 1; index >= 1; index -= 1) {
        const from = `${file}.${index}`
        if (!fs.existsSync(from)) continue
        fs.renameSync(from, `${file}.${index + 1}`)
      }
      fs.renameSync(file, `${file}.1`)
    } catch {
      /* 轮转失败就继续写大文件；审计不能因为改名失败而丢记录 */
    }
  }

  function rotateIfNeeded() {
    rotateFile(logFile)
    rotateFile(auditFile)
  }

  function append(record) {
    const input = record && typeof record === 'object' ? record : {}
    const rawAt = input.at
    const at =
      rawAt === undefined || rawAt === null
        ? nowIso(clock())
        : typeof rawAt === 'string'
          ? rawAt
          : nowIso(rawAt)
    const base = { ...input, at }

    let logRecord = base
    let auditRecord = base
    if (enabled) {
      // 两个文件各自接自己的链尾。正常情况下两边内容一样、链一样；
      // 从旧版本迁移过来时两边可能不同，各接各的才不会人为制造断点。
      logRecord = chainRecord(base, tailHash(rowsOf(logFile)))
      auditRecord = chainRecord(base, tailHash(rowsOf(auditFile)))
    }
    appendJsonl(auditFile, auditRecord)
    appendJsonl(logFile, logRecord)
    rotateIfNeeded()
    return logRecord
  }

  function read(limit = 40) {
    const count = Number.isFinite(Number(limit)) ? Math.max(0, Math.trunc(Number(limit))) : 40
    if (count === 0) return []
    return rowsOf(logFile).slice(-count)
  }

  function tail(limit = 20) {
    const nowMs = Number(clock())
    return read(limit).map((row) => {
      const at = Date.parse(row?.at ?? '')
      const elapsed = Number.isFinite(at) ? Math.max(0, nowMs - at) : null
      return {
        ...row,
        agoMs: elapsed,
        agoText: elapsed === null ? '' : humanAgo(elapsed),
      }
    })
  }

  function verifyFile(file) {
    try {
      return verifyAuditChain(rowsOf(file))
    } catch {
      return { ok: false, reason: 'chain-broken', total: 0 }
    }
  }

  function verify() {
    const audit = verifyFile(auditFile)
    const log = verifyFile(logFile)
    return { ok: audit.ok && log.ok, audit, log }
  }

  function chainState() {
    const log = verifyFile(logFile)
    return { ok: log.ok, total: log.total }
  }

  return { append, tail, read, verify, rotateIfNeeded, chainState }
}
