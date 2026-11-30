/**
 * 人设包仓库：一套人设 = 一个包 = 一个完全独立的目录。
 *
 * 为什么要包这一层：注入、工具、检索、审计都只认 `active.json` 指向的那一个包，
 * 但磁盘上可以同时存在多套人设。它们之间不共享任何文件，删一个不影响另一个。
 *
 * 删包不真删：只把它挪进 `_trash/`，手滑还能捞回来 —— 这个插件的立场是
 * 「不可逆删除 = 事故」，所以连清回收站都得显式点名（或明确给保留期）。
 *
 * 所有写盘都走 store.js（原子写、坏文件兜底），这里只负责「该写哪些、写到哪」。
 */
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import {
  SCHEMAS,
  nowIso,
  packPaths,
  rootPaths,
  ensureDir,
  readJson,
  readText,
  writeJson,
  writeText,
  dirSize,
  removeDir,
} from './store.js'
import { sealCard } from './seal.js'
import { parsePersona, personaUsable } from './persona.js'
import { makeMemoryCard, makePersonaCard, makeCharacterCard } from './cards.js'
import { createPolicy } from './policy.js'

/** 包 id 只允许小写字母数字：拼路径前必须过这一关，杜绝 `..` / 大写 / 空串穿越。 */
export const PACK_ID_RE = /^p-[a-z0-9]{4,32}$/
/** 老单包布局迁移后固定落在这个 id 上（文档里的「一条没有梦想的咸鱼」就是它）。 */
export const LEGACY_PACK_ID = 'p-legacy'

const ACTIVE_SCHEMA = 'fish-memory/active@1'
const KINDS = ['memory', 'persona', 'character']
const ID_ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789'
const RESERVED_ROOT_NAMES = new Set(['packs', '_trash', 'active.json'])

export function isValidPackId(id) {
  return typeof id === 'string' && PACK_ID_RE.test(id)
}

/** 内部拼路径前调用：非法 id 直接 throw（契约要求，编程错误不能静默降级）。 */
function requirePackId(id) {
  if (!isValidPackId(id)) throw new Error(`fish-memory: 非法人设包 id: ${String(id)}`)
  return id
}

/** 时间统一折算成毫秒：调用方可能传 Date、毫秒数，或者（历史遗留）ISO 字符串。 */
function toMs(value) {
  if (value instanceof Date) return value.getTime()
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return Date.now()
}

function isDir(target) {
  try {
    return fs.statSync(target).isDirectory()
  } catch {
    return false
  }
}

/** 读一层目录名（不存在就返回空数组，不抛）。 */
function entryNames(dir) {
  try {
    return fs.readdirSync(dir)
  } catch {
    return []
  }
}

/** 只取子目录名：包/回收站条目都是目录，杂散文件不参与列表。 */
function dirNames(dir) {
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
  } catch {
    return []
  }
}

/** 删一个路径：目录交给 store 的 removeDir，文件直接用 rmSync。 */
function removePath(target) {
  let stat
  try {
    stat = fs.statSync(target)
  } catch {
    return false
  }
  if (stat.isDirectory()) {
    removeDir(target)
    return true
  }
  fs.rmSync(target, { force: true })
  return true
}

/**
 * 移动目录/文件。优先 rename（同盘瞬时完成）；跨盘或被占用时退回「复制 + 删源」。
 * 复制中途失败会清掉半截目标再抛，避免留下一个看起来像包、实际不完整的目标目录。
 */
function movePath(from, to) {
  try {
    fs.renameSync(from, to)
    return 'rename'
  } catch (renameError) {
    try {
      // 目标已存在时绝不能复制：cpSync 的「跳过」会让删源看起来像成功。
      if (fs.existsSync(to)) throw renameError
      const stat = fs.statSync(from)
      if (stat.isDirectory()) fs.cpSync(from, to, { recursive: true, force: false, errorOnExist: true })
      else fs.copyFileSync(from, to)
      removePath(from)
      return 'copy'
    } catch {
      try {
        fs.rmSync(to, { recursive: true, force: true })
      } catch {
        /* 清不干净也没别的办法了，把原始错误抛出去让调用方知道 */
      }
      throw renameError
    }
  }
}

/** 回收站条目名校验：必须是单层名字，且解析后的绝对路径仍落在 `_trash` 里面。 */
function safeTrashEntry(trashDir, entry) {
  const name = String(entry ?? '')
  if (!name || !name.trim() || name === '.' || name === '..') return null
  if (name.includes('\0') || name.includes('/') || name.includes('\\')) return null
  if (name !== path.basename(name)) return null
  const base = path.resolve(trashDir)
  const target = path.resolve(base, name)
  if (target === base) return null
  if (!target.startsWith(base + path.sep)) return null
  return name
}

/**
 * 建包仓库。
 * @param {{ stateDir?: string, now?: number|Date|(() => number|Date) }} [options]
 */
export function createPackStore({ stateDir, now } = {}) {
  const dir = String(stateDir ?? '').trim()
  if (!dir) throw new Error('fish-memory: createPackStore 需要 stateDir')

  const root = rootPaths(dir)
  const clock = typeof now === 'function' ? now : () => now
  const currentMs = () => toMs(clock())
  const at = () => nowIso(currentMs())
  const pathsOf = (id) => packPaths(dir, requirePackId(id))

  // ---------------------------------------------------------------- 内部小工具

  function pointerId() {
    const pointer = readJson(root.active, null)
    const id = pointer?.active ?? pointer?.activePackId ?? null
    return isValidPackId(id) ? id : null
  }

  function setActive(id) {
    ensureDir(root.root)
    writeJson(root.active, { schema: ACTIVE_SCHEMA, active: id, updatedAt: at() })
  }

  function packExists(id) {
    if (!isValidPackId(id)) return false
    try {
      return fs.existsSync(pathsOf(id).pack)
    } catch {
      return false
    }
  }

  function packMeta(id) {
    if (!isValidPackId(id)) return null
    const meta = readJson(pathsOf(id).pack, null)
    if (!meta || typeof meta !== 'object') return null
    return { ...meta, id: isValidPackId(meta.id) ? meta.id : id }
  }

  function statusOf(id) {
    return packMeta(id)?.status === 'archived' ? 'archived' : 'idle'
  }

  /** 当前包：指针丢了/指向空处都返回 null；读接口不顺手改指针。 */
  function activeId() {
    const id = pointerId()
    if (!id) return null
    return packExists(id) ? id : null
  }

  /** 每张卡取最新版本号：优先记忆卡（它才是记忆版本的主线）。 */
  function lastVersion(p) {
    for (const kind of KINDS) {
      const rows = readJson(p.versions(kind), null)
      if (Array.isArray(rows) && rows.length > 0) {
        const last = rows[rows.length - 1]
        const version = Number(last?.version)
        if (Number.isFinite(version)) return version
        return rows.length
      }
    }
    return 0
  }

  function generateId() {
    for (let attempt = 0; attempt < 32; attempt += 1) {
      const bytes = crypto.randomBytes(10)
      let suffix = ''
      for (const byte of bytes) suffix += ID_ALPHABET[byte % ID_ALPHABET.length]
      const id = `p-${suffix}`
      // 生成器本身只吐合法字符；真不合法说明代码被改坏了，按契约 throw。
      if (!PACK_ID_RE.test(id)) throw new Error(`fish-memory: 生成了非法人设包 id: ${id}`)
      if (!fs.existsSync(pathsOf(id).root)) return id
    }
    throw new Error('fish-memory: 人设包 id 连续冲突，放弃创建')
  }

  // ---------------------------------------------------------------- 老布局接管

  function adoptLegacy() {
    const flatCards = path.join(root.root, 'cards')
    const flatState = path.join(root.root, 'state.json')
    if (!isDir(flatCards) || !fs.existsSync(flatState)) return { ok: false, reason: 'no-legacy-layout' }

    const target = pathsOf(LEGACY_PACK_ID)
    ensureDir(root.packs)
    ensureDir(target.root)
    const moved = []
    // 根目录上除仓库/回收站/指针以外的都搬走。已存在同名目标的一律跳过：
    // 已封存的卡片不能被这次搬运覆盖，宁可在根目录留个孤儿。
    for (const name of entryNames(root.root)) {
      if (RESERVED_ROOT_NAMES.has(name)) continue
      const from = path.join(root.root, name)
      const to = path.join(target.root, name)
      if (fs.existsSync(to)) continue
      try {
        movePath(from, to)
        moved.push(name)
      } catch {
        /* 单个文件搬不动不该阻塞整个迁移，下一轮启动还能再试 */
      }
    }

    if (!fs.existsSync(target.pack)) {
      // 包名尽量从旧 persona.input.txt 里解析（旧根目录通常没有 pack.json）。
      let legacyName = '迁移过来的人设'
      try {
        const inputText = readText(target.input, '')
        if (inputText.trim()) {
          const profile = parsePersona(inputText, currentMs())
          const parsedName = String(profile?.name ?? '').trim()
          if (parsedName) legacyName = parsedName
        }
      } catch {
        /* 解析个人名失败不值得让迁移失败 */
      }
      writeJson(target.pack, {
        schema: SCHEMAS.pack,
        id: LEGACY_PACK_ID,
        name: legacyName,
        createdAt: at(),
        status: 'idle',
        personaHash: readJson(target.state, null)?.personaHash ?? null,
      })
    }

    setActive(LEGACY_PACK_ID)
    return { ok: true, from: root.root, moved }
  }

  // ---------------------------------------------------------------- 建包

  function create({ name, personaText } = {}) {
    const raw = String(personaText ?? '')
    const text = raw.trim()
    if (!text) return { ok: false, reason: 'persona-unusable' }

    const parsedAt = currentMs()
    const profile = parsePersona(text, parsedAt)
    if (!personaUsable(profile)) return { ok: false, reason: 'persona-unusable' }

    const createdAt = nowIso(parsedAt)
    const memoryPayload = makeMemoryCard({ profile, now: parsedAt })
    const personaPayload = makePersonaCard({ profile, card: memoryPayload, now: parsedAt })
    const characterPayload = makeCharacterCard({ profile, card: memoryPayload, now: parsedAt })
    const cards = {
      memory: sealCard({ kind: 'memory', version: 1, prev: null, prevHash: null, payload: memoryPayload, createdAt }),
      persona: sealCard({ kind: 'persona', version: 1, prev: null, prevHash: null, payload: personaPayload, createdAt }),
      character: sealCard({ kind: 'character', version: 1, prev: null, prevHash: null, payload: characterPayload, createdAt }),
    }

    const id = generateId()
    const p = pathsOf(id)
    ensureDir(p.root)
    ensureDir(p.cardsDir)
    ensureDir(p.backups)
    ensureDir(p.archive)
    for (const kind of KINDS) {
      writeJson(p.card(kind), cards[kind])
      writeJson(p.versions(kind), [cards[kind]])
    }

    // 原始人设逐字留档：以后想重新解析，不能只靠卡片里的投影。
    writeText(p.input, raw)

    const personaHash = profile.sourceHash ?? null
    const packName = String(name ?? '').trim() || String(profile.name ?? '').trim() || '未命名人设'
    writeJson(p.pack, { schema: SCHEMAS.pack, id, name: packName, createdAt, status: 'idle', personaHash })
    writeJson(p.state, {
      schema: SCHEMAS.state,
      initializedAt: createdAt,
      personaHash,
      personaChars: Number.isFinite(profile.rawChars) ? profile.rawChars : text.length,
      cycles: 0,
      lastTickAt: null,
      lastEventAt: null,
      pending: null,
      firstObservationAt: null,
      lastObservationAt: null,
    })
    writeJson(p.policy, createPolicy({}, parsedAt))
    writeJson(p.tickets, [])

    // 第一个包直接生效，否则建完包还得再点一次「切换」。
    if (!activeId()) setActive(id)
    return { ok: true, id, cards }
  }

  function switchTo(id) {
    if (!isValidPackId(id)) return { ok: false, reason: 'bad-id' }
    if (!packExists(id)) return { ok: false, reason: 'not-found' }
    if (statusOf(id) === 'archived') return { ok: false, reason: 'archived' }
    setActive(id)
    return { ok: true, active: id }
  }

  function archive(id) {
    if (!isValidPackId(id)) return { ok: false, reason: 'bad-id' }
    if (!packExists(id)) return { ok: false, reason: 'not-found' }
    if (activeId() === id) return { ok: false, reason: 'is-active' }
    const meta = packMeta(id)
    if (meta.status === 'archived') return { ok: true }
    writeJson(pathsOf(id).pack, { ...meta, status: 'archived' })
    return { ok: true }
  }

  function restore(id) {
    if (!isValidPackId(id)) return { ok: false, reason: 'bad-id' }
    if (!packExists(id)) return { ok: false, reason: 'not-found' }
    const meta = packMeta(id)
    if (meta.status !== 'archived') return { ok: true }
    writeJson(pathsOf(id).pack, { ...meta, status: 'idle' })
    return { ok: true }
  }

  function rename(id, name) {
    if (!isValidPackId(id)) return { ok: false, reason: 'bad-id' }
    if (!packExists(id)) return { ok: false, reason: 'not-found' }
    const next = String(name ?? '').trim()
    if (!next) return { ok: false, reason: 'empty-name' }
    writeJson(pathsOf(id).pack, { ...packMeta(id), name: next })
    return { ok: true, name: next }
  }

  function remove(id) {
    if (!isValidPackId(id)) return { ok: false, reason: 'bad-id' }
    if (!packExists(id)) return { ok: false, reason: 'not-found' }
    if (activeId() === id) return { ok: false, reason: 'is-active' }

    ensureDir(root.trash)
    const base = `${id}-${at().replace(/:/g, '')}`
    let entry = base
    let sequence = 1
    while (fs.existsSync(path.join(root.trash, entry))) {
      sequence += 1
      entry = `${base}-${sequence}`
    }
    const target = path.join(root.trash, entry)
    try {
      movePath(pathsOf(id).root, target)
    } catch (error) {
      return { ok: false, reason: 'trash-failed', message: String(error?.message ?? error) }
    }
    // 把目录 mtime 拨到「刚进回收站」：回收站保留期和清理都按这个时间算。
    try {
      const removedAt = new Date(currentMs())
      fs.utimesSync(target, removedAt, removedAt)
    } catch {
      /* 改不动时间就退回原始 mtime，不影响功能 */
    }
    return { ok: true, entry }
  }

  function trashOverview() {
    const entries = []
    for (const name of entryNames(root.trash)) {
      const full = path.join(root.trash, name)
      let stat
      try {
        stat = fs.statSync(full)
      } catch {
        continue
      }
      const size = stat.isDirectory() ? dirSize(full) : stat.size
      entries.push({ name, size, at: new Date(stat.mtimeMs).toISOString() })
    }
    entries.sort((a, b) => String(b.at).localeCompare(String(a.at)))
    let bytes = 0
    for (const entry of entries) bytes += entry.size
    const dates = entries.map((entry) => entry.at).sort()
    return {
      count: entries.length,
      bytes,
      oldest: dates.length > 0 ? dates[0] : null,
      newest: dates.length > 0 ? dates[dates.length - 1] : null,
      entries,
    }
  }

  /**
   * 清回收站：点名单条，或按保留期清更早的；不传参 = 全清（调用方必须显式走到这里）。
   * `entry` 只当单层名字用，解析后越出 `_trash` 一律拒 —— 不给路径穿越留口子。
   */
  function purgeTrash({ entry, olderThanMs } = {}) {
    if (!fs.existsSync(root.trash)) return { ok: true, removed: 0, freed: 0 }

    let names
    const hasEntry = entry !== undefined && entry !== null && String(entry).trim() !== ''
    const single = hasEntry
    if (entry !== undefined && entry !== null && !hasEntry) return { ok: false, reason: 'bad-entry' }
    if (single) {
      const safe = safeTrashEntry(root.trash, entry)
      if (!safe) return { ok: false, reason: 'bad-entry' }
      names = [safe]
    } else {
      names = entryNames(root.trash)
    }

    const older = Number(olderThanMs ?? 0)
    const cutoff = Number.isFinite(older) && older > 0 ? currentMs() - older : null
    let removed = 0
    let freed = 0
    for (const name of names) {
      const full = path.join(root.trash, name)
      let stat
      try {
        stat = fs.statSync(full)
      } catch {
        if (single) return { ok: false, reason: 'bad-entry' }
        continue
      }
      // 保留期：只删「进站时间」早于截止线的；新进站的一律不动。
      if (cutoff !== null && stat.mtimeMs >= cutoff) continue
      const size = stat.isDirectory() ? dirSize(full) : stat.size
      try {
        removePath(full)
      } catch (error) {
        if (single) return { ok: false, reason: 'remove-failed', message: String(error?.message ?? error) }
        continue
      }
      removed += 1
      freed += size
    }
    return { ok: true, removed, freed }
  }

  return {
    /** 启动时跑一次：只有「没有 active.json + 根目录还是老单包布局」才搬，搬完幂等。 */
    ensure() {
      ensureDir(root.root)
      ensureDir(root.packs)
      ensureDir(root.trash)
      if (fs.existsSync(root.active)) return { migrated: false }
      if (!isDir(path.join(root.root, 'cards')) || !fs.existsSync(path.join(root.root, 'state.json'))) {
        return { migrated: false }
      }
      const result = adoptLegacy()
      return { migrated: Boolean(result?.ok) }
    },

    activeId,

    list() {
      const rows = []
      for (const id of dirNames(root.packs)) {
        if (!isValidPackId(id)) continue
        const meta = packMeta(id)
        if (!meta) continue
        const p = pathsOf(id)
        rows.push({
          id,
          name: String(meta.name ?? id),
          status: meta.status === 'archived' ? 'archived' : 'idle',
          createdAt: meta.createdAt ?? null,
          personaHash: meta.personaHash ?? null,
          chars: readText(p.input, '').length,
          versions: lastVersion(p),
        })
      }
      rows.sort((a, b) => String(a.createdAt ?? '').localeCompare(String(b.createdAt ?? '')) || a.id.localeCompare(b.id))
      return rows
    },

    create,
    switch: switchTo,
    archive,
    restore,
    rename,
    remove,
    trashOverview,
    purgeTrash,
    adoptLegacy,

    /** 对外也给一份路径表（拼路径前会校验 id；非法 id 抛）。 */
    paths(id) {
      return pathsOf(id)
    },
  }
}
