/**
 * 鲸歌 · 多会话共享工作台（v4.5 S25）
 *
 * 同一个工作区里可能同时开着几条会话，它们共享文件却互不知道对方在改什么。
 * 工作台只做三件事：当前版本号、任务认领（claim/release）、冲突检测。
 *
 * 落盘：<workspace>/WORKBOARD.json，只追加/更新任务，不存正文。
 * 写入用「同目录锁 + 临时文件 + 改名」，两个会话同时写不会互相截断。
 */
import fs from 'node:fs'
import path from 'node:path'

import { nowIso } from './store.js'

export const WORKBOARD_SCHEMA = 'whalesong/workboard@1'
export const WORKBOARD_FILE = 'WORKBOARD.json'

export const TASK_STATUSES = Object.freeze(['claimed', 'done', 'released'])

const sleepSync = (ms) => {
  const buffer = new SharedArrayBuffer(4)
  Atomics.wait(new Int32Array(buffer), 0, 0, Math.max(0, Number(ms) || 0))
}

export function defaultBoardPath(cwd = process.cwd()) {
  return path.join(String(cwd ?? process.cwd()), WORKBOARD_FILE)
}

export function emptyBoard() {
  return { schema: WORKBOARD_SCHEMA, version: null, updatedAt: null, tasks: [] }
}

/** 坏档按空档处理；不抛。 */
export function readBoard(file) {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (!raw || typeof raw !== 'object') return emptyBoard()
    const tasks = Array.isArray(raw.tasks)
      ? raw.tasks
        .filter((row) => row && typeof row === 'object' && row.id && row.title)
        .map((row) => ({
          id: String(row.id),
          title: String(row.title),
          owner: String(row.owner ?? 'unknown'),
          files: Array.isArray(row.files) ? row.files.map(String) : [],
          status: TASK_STATUSES.includes(row.status) ? row.status : 'claimed',
          at: row.at == null ? null : String(row.at),
          closedAt: row.closedAt == null ? null : String(row.closedAt),
          note: row.note == null ? null : String(row.note),
        }))
      : []
    return {
      schema: WORKBOARD_SCHEMA,
      version: raw.version == null ? null : String(raw.version),
      updatedAt: raw.updatedAt == null ? null : String(raw.updatedAt),
      tasks,
    }
  } catch {
    return emptyBoard()
  }
}

/** 临时文件 + 改名；目录不存在就建。 */
export function writeBoard(file, board) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
  fs.writeFileSync(tmp, JSON.stringify({ ...board, schema: WORKBOARD_SCHEMA }, null, 2) + '\n', 'utf8')
  fs.renameSync(tmp, file)
  return { ok: true, file }
}

/** 同目录锁：O_EXCL + 陈旧回收；拿不到返回 workboard_locked，不阻塞太久。 */
function withBoardLock(file, fn, { ttlMs = 10_000, timeoutMs = 1_500 } = {}) {
  const lock = `${file}.lock`
  const start = Date.now()
  for (;;) {
    try {
      fs.mkdirSync(path.dirname(lock), { recursive: true })
      const fd = fs.openSync(lock, 'wx')
      try {
        fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, at: nowIso() }), 'utf8')
      } finally {
        fs.closeSync(fd)
      }
      break
    } catch (error) {
      if (error?.code !== 'EEXIST') return { ok: false, reason: 'workboard_lock_failed', detail: String(error?.message ?? error) }
      let stale = false
      try {
        stale = Date.now() - fs.statSync(lock).mtimeMs > ttlMs
      } catch {
        stale = true
      }
      if (stale) {
        try { fs.rmSync(lock, { force: true }) } catch { /* 别人先清了 */ }
        continue
      }
      if (Date.now() - start > timeoutMs) return { ok: false, reason: 'workboard_locked' }
      sleepSync(30)
    }
  }
  try {
    return { ok: true, value: fn() }
  } finally {
    try { fs.rmSync(lock, { force: true }) } catch { /* 已被清 */ }
  }
}

function normalizeFiles(files) {
  const rows = Array.isArray(files) ? files : (files == null ? [] : [files])
  return [...new Set(rows.map((row) => String(row ?? '').trim()).filter(Boolean))]
}

function filesOverlap(left, right) {
  if (left.includes('*') || right.includes('*')) return true
  return left.some((file) => right.includes(file))
}

/** 认领一个任务；文件与别的会话的 active 任务重叠就拒。 */
export function claimTask(file, { title, files = [], owner = 'unknown', note = null, now = Date.now() } = {}) {
  const wantedTitle = String(title ?? '').trim()
  if (!wantedTitle) return { ok: false, reason: 'title_required' }
  const wantedFiles = normalizeFiles(files)
  const claimed = withBoardLock(file, () => {
    const board = readBoard(file)
    const active = board.tasks.filter((task) => task.status === 'claimed')
    const conflict = active.find((task) => task.owner !== String(owner) && filesOverlap(task.files, wantedFiles))
    if (conflict) {
      return { ok: false, reason: 'workboard_conflict', conflict }
    }
    const task = {
      id: `wb-${Number(now).toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      title: wantedTitle,
      owner: String(owner),
      files: wantedFiles,
      status: 'claimed',
      at: nowIso(now),
      closedAt: null,
      note: note == null ? null : String(note),
    }
    board.tasks.push(task)
    board.updatedAt = nowIso(now)
    writeBoard(file, board)
    return { ok: true, task, version: board.version }
  })
  return claimed.ok ? claimed.value : claimed
}

/** 结束任务：done（做完）或 released（放手）。只允许 owner 或空 owner 关闭。 */
export function releaseTask(file, { id, owner = null, status = 'done', note = null, now = Date.now() } = {}) {
  const wantedId = String(id ?? '').trim()
  if (!wantedId) return { ok: false, reason: 'id_required' }
  if (!TASK_STATUSES.includes(status) || status === 'claimed') return { ok: false, reason: 'bad_status' }
  const closed = withBoardLock(file, () => {
    const board = readBoard(file)
    const task = board.tasks.find((row) => row.id === wantedId)
    if (!task) return { ok: false, reason: 'not_found' }
    if (owner != null && task.owner !== String(owner)) return { ok: false, reason: 'workboard_owner_mismatch' }
    task.status = status
    task.closedAt = nowIso(now)
    if (note != null) task.note = String(note)
    board.updatedAt = nowIso(now)
    writeBoard(file, board)
    return { ok: true, task }
  })
  return closed.ok ? closed.value : closed
}

function parseVersion(value) {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:[-+](.+))?$/.exec(String(value ?? ''))
  if (!match) return null
  return { parts: [Number(match[1]), Number(match[2]), Number(match[3])], pre: match[4] ?? null }
}

/** semver 比较：a>b 返回 1，等于 0，小于 -1；无法解析返回 0。 */
function compareVersions(left, right) {
  const a = parseVersion(left)
  const b = parseVersion(right)
  if (!a || !b) return 0
  for (let index = 0; index < 3; index += 1) {
    if (a.parts[index] !== b.parts[index]) return a.parts[index] > b.parts[index] ? 1 : -1
  }
  if (a.pre === b.pre) return 0
  if (a.pre === null) return 1
  if (b.pre === null) return -1
  return a.pre > b.pre ? 1 : -1
}

/**
 * 更新当前版本号；只改版本，不碰任务。
 * gate：默认要求 owner 有 active claim；`--force --reason` 是唯一的绕过口。
 */
export function bumpVersion(file, { to, owner = null, force = false, reason = null, now = Date.now() } = {}) {
  const version = String(to ?? '').trim()
  if (!/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(version)) return { ok: false, reason: 'bad_version' }
  const bumped = withBoardLock(file, () => {
    const board = readBoard(file)
    const previous = board.version
    if (previous != null && compareVersions(version, previous) <= 0) {
      return { ok: false, reason: 'version_not_increasing', previous, attempted: version }
    }
    const ownerId = owner == null || String(owner).trim() === '' ? null : String(owner).trim()
    if (force === true) {
      if (!String(reason ?? '').trim()) return { ok: false, reason: 'workboard_reason_required', detail: 'force bump 必须给 --reason' }
    } else {
      if (!ownerId) return { ok: false, reason: 'workboard_claim_required', detail: 'bump 前先 claim，或用 --force --reason' }
      const active = board.tasks.filter((task) => task.status === 'claimed' && task.owner === ownerId)
      if (active.length === 0) {
        return {
          ok: false,
          reason: 'workboard_claim_required',
          owner: ownerId,
          active: board.tasks.filter((task) => task.status === 'claimed'),
          detail: '当前 owner 没有 active claim；先 claim，或用 --force --reason',
        }
      }
    }
    board.version = version
    board.updatedAt = nowIso(now)
    if (force === true) {
      board.tasks.push({
        id: `wb-${Number(now).toString(36)}-bump`,
        title: `bump ${previous ?? '?'} → ${version} (force)`,
        owner: ownerId ?? 'unknown',
        files: [],
        status: 'done',
        at: nowIso(now),
        closedAt: nowIso(now),
        note: String(reason).trim(),
      })
    }
    writeBoard(file, board)
    return {
      ok: true,
      version,
      previous,
      owner: ownerId,
      forced: force === true,
      active: board.tasks.filter((task) => task.status === 'claimed'),
    }
  })
  return bumped.ok ? bumped.value : bumped
}

/** 只读摘要：版本 + 进行中的认领。 */
export function boardStatus(file) {
  const board = readBoard(file)
  return {
    ok: true,
    schema: WORKBOARD_SCHEMA,
    version: board.version,
    updatedAt: board.updatedAt,
    active: board.tasks.filter((task) => task.status === 'claimed'),
    tasks: board.tasks.length,
  }
}
