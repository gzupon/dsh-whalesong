/**
 * 鱼的记忆 · 人设包仓库
 *
 * 一套人设 = 一个包 = 一个独立目录（cards / state / policy / tickets / 事件 / 记忆 / 审计 全在里面）。
 * 根目录只放两样东西：`packs/` 和 `active.json`（当前用哪套）。
 *
 * 隔离靠三件事，不靠自觉：
 *   1. 每个包的 FishMemory 用自己目录实例化，路径里没有跨包拼接；
 *   2. 包 id 必须过 `^p-[a-z0-9]{4,32}$`，带斜杠/点号一律拒；
 *   3. 注入、工具、检索、审计全部只调 active 那个实例——没有「顺便读一下别的包」的入口。
 */
import fs from 'node:fs'
import path from 'node:path'
import { FishMemory } from './engine.js'
import { nowIso, readJson, readText, sizeOf, writeJson, writeText, sha256Hex } from './store.js'

const PACK_ID_RE = /^p-[a-z0-9]{4,32}$/
const PACK_SCHEMA = 'fish-memory/pack@1'
const LEGACY_ID = 'p-legacy'

/** 老版本平铺在根目录的文件；迁移时整体搬进一个包。 */
const LEGACY_FILES = [
  'state.json',
  'policy.json',
  'tickets.json',
  'events.jsonl',
  'memories.jsonl',
  'audit.jsonl',
  'dead.json',
  'persona.input.txt',
]
const LEGACY_DIRS = ['cards', 'backups']

export function isValidPackId(id) {
  return typeof id === 'string' && PACK_ID_RE.test(id)
}

function newPackId(now) {
  const stamp = Number(now).toString(36)
  const salt = sha256Hex(`${now}:${Math.random()}`).slice(0, 4)
  return `p-${stamp}${salt}`
}

function sanitizeName(name, fallback) {
  const value = String(name ?? '').replace(/\s+/g, ' ').trim()
  return value ? value.slice(0, 40) : fallback
}

export class PackStore {
  constructor(root, now) {
    this.root = path.resolve(root)
    this.packsDir = path.join(this.root, 'packs')
    this.activeFile = path.join(this.root, 'active.json')
    this.trashDir = path.join(this.root, '_trash')
    this.now = typeof now === 'function' ? now : () => Date.now()
    this.migrated = null
  }

  ensure() {
    fs.mkdirSync(this.packsDir, { recursive: true })
    const migration = this.#migrateLegacy()
    return migration
  }

  dirOf(id) {
    if (!isValidPackId(id)) throw new Error(`非法人设包 id：${String(id)}`)
    return path.join(this.packsDir, id)
  }

  packFile(id) {
    return path.join(this.dirOf(id), 'pack.json')
  }

  /** 老布局（卡片直接躺在根目录）→ 包 `p-legacy`。只在根上有卡片、且 packs 为空时跑。 */
  #migrateLegacy() {
    const hasLegacy = fs.existsSync(path.join(this.root, 'cards', 'memory.versions.json'))
    if (!hasLegacy) return null
    const existing = fs.readdirSync(this.packsDir).filter((name) => PACK_ID_RE.test(name))
    if (existing.length > 0) return null
    const target = path.join(this.packsDir, LEGACY_ID)
    fs.mkdirSync(target, { recursive: true })
    const moved = []
    for (const name of LEGACY_FILES) {
      const from = path.join(this.root, name)
      if (!fs.existsSync(from)) continue
      fs.renameSync(from, path.join(target, name))
      moved.push(name)
    }
    for (const name of LEGACY_DIRS) {
      const from = path.join(this.root, name)
      if (!fs.existsSync(from)) continue
      fs.renameSync(from, path.join(target, name))
      moved.push(`${name}/`)
    }
    // 顺带把 .bak-* 一起带走，别留在根目录变成孤儿
    for (const name of fs.readdirSync(this.root)) {
      if (!name.includes('.bak-')) continue
      try {
        fs.renameSync(path.join(this.root, name), path.join(target, name))
        moved.push(name)
      } catch {
        /* 单个文件搬不动就算了 */
      }
    }
    const at = nowIso(this.now())
    writeJson(this.packFile(LEGACY_ID), {
      schema: PACK_SCHEMA,
      id: LEGACY_ID,
      name: '迁移过来的人设',
      createdAt: at,
      status: 'idle',
      personaHash: readJson(path.join(target, 'state.json'), {})?.personaHash ?? null,
      note: '从单包布局自动迁移',
    })
    this.#setActive(LEGACY_ID)
    this.migrated = { id: LEGACY_ID, moved, at }
    return this.migrated
  }

  #setActive(id) {
    writeJson(this.activeFile, { schema: 'fish-memory/active@1', activePackId: id, updatedAt: nowIso(this.now()) })
  }

  activeId() {
    const pointer = readJson(this.activeFile, null)
    const id = pointer?.activePackId ?? null
    if (id && isValidPackId(id) && fs.existsSync(this.dirOf(id))) return id
    // 指针丢了/指向已删的包：退回到第一个没被废弃的包
    const fallback = this.list().find((pack) => pack.status !== 'archived') ?? null
    if (fallback) {
      this.#setActive(fallback.id)
      return fallback.id
    }
    return null
  }

  readPack(id) {
    if (!isValidPackId(id)) return null
    const meta = readJson(this.packFile(id), null)
    if (!meta) return null
    return meta
  }

  /** 一个包的概览：状态 + 三张卡的当前版本（只读）。 */
  describe(id, activeId = this.activeId()) {
    const meta = this.readPack(id)
    if (!meta) return null
    const dir = this.dirOf(id)
    const versions = {}
    for (const kind of ['memory', 'persona', 'character']) {
      const list = readJson(path.join(dir, 'cards', `${kind}.versions.json`), []) ?? []
      const head = list[list.length - 1] ?? null
      versions[kind] = head
        ? { version: head.version, hash: head.seal?.hash ?? null, createdAt: head.createdAt }
        : null
    }
    const persona = readText(path.join(dir, 'persona.input.txt'), '')
    return {
      id,
      name: meta.name,
      status: meta.status === 'archived' ? 'archived' : id === activeId ? 'active' : 'idle',
      active: id === activeId,
      archived: meta.status === 'archived',
      createdAt: meta.createdAt ?? null,
      archivedAt: meta.archivedAt ?? null,
      personaChars: persona.length,
      personaHash: meta.personaHash ?? null,
      versions,
    }
  }

  list() {
    let names = []
    try {
      names = fs.readdirSync(this.packsDir).filter((name) => PACK_ID_RE.test(name))
    } catch {
      return []
    }
    const activeId = readJson(this.activeFile, null)?.activePackId ?? null
    const rows = names
      .map((id) => this.describe(id, activeId))
      .filter(Boolean)
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
    return rows
  }

  /** 建一个新包并立刻建卡（人设 → 记忆卡 → 人格卡 → 性格卡）。 */
  create(input) {
    const now = input?.now ?? this.now()
    const personaText = String(input?.personaText ?? '')
    if (!personaText.trim()) return { ok: false, reason: 'empty-persona' }
    const existing = this.list()
    const fallbackName = `人设 ${existing.length + 1}`
    const name = sanitizeName(input?.name, fallbackName)
    let id = newPackId(now)
    let guard = 0
    while (fs.existsSync(this.dirOf(id)) && guard < 10) {
      id = newPackId(now + guard)
      guard += 1
    }
    const dir = this.dirOf(id)
    fs.mkdirSync(dir, { recursive: true })
    const engine = new FishMemory({ stateDir: dir, config: { ...(input?.config ?? {}) } })
    const boot = engine.bootstrap({ personaText, now })
    if (!boot.ok) {
      try {
        fs.rmSync(dir, { recursive: true, force: true })
      } catch {
        /* 清不掉就留着，已经被 active 排除在外 */
      }
      return boot
    }
    writeJson(this.packFile(id), {
      schema: PACK_SCHEMA,
      id,
      name,
      createdAt: nowIso(now),
      status: 'idle',
      personaHash: boot.persona?.hash ?? null,
    })
    if (input?.activate !== false) this.#setActive(id)
    return { ok: true, pack: this.describe(id), cards: boot.cards, persona: boot.persona }
  }

  switchTo(id) {
    const meta = this.readPack(id)
    if (!meta) return { ok: false, reason: 'not-found' }
    if (meta.status === 'archived') return { ok: false, reason: 'archived' }
    this.#setActive(id)
    return { ok: true, pack: this.describe(id) }
  }

  archive(id) {
    const meta = this.readPack(id)
    if (!meta) return { ok: false, reason: 'not-found' }
    if (id === this.activeId()) return { ok: false, reason: 'is-active' }
    const next = { ...meta, status: 'archived', archivedAt: nowIso(this.now()) }
    writeJson(this.packFile(id), next)
    return { ok: true, pack: this.describe(id) }
  }

  restore(id) {
    const meta = this.readPack(id)
    if (!meta) return { ok: false, reason: 'not-found' }
    const next = { ...meta, status: 'idle', archivedAt: null }
    writeJson(this.packFile(id), next)
    return { ok: true, pack: this.describe(id) }
  }

  rename(id, name) {
    const meta = this.readPack(id)
    if (!meta) return { ok: false, reason: 'not-found' }
    const next = { ...meta, name: sanitizeName(name, meta.name) }
    writeJson(this.packFile(id), next)
    return { ok: true, pack: this.describe(id) }
  }

  /** 删包：整目录挪进 `_trash/`（不真删，手滑还能捞回来）；当前包不许删。 */
  remove(id) {
    const meta = this.readPack(id)
    if (!meta) return { ok: false, reason: 'not-found' }
    if (id === this.activeId()) return { ok: false, reason: 'is-active' }
    const stamp = nowIso(this.now()).replace(/[:.]/g, '-')
    fs.mkdirSync(this.trashDir, { recursive: true })
    const dest = path.join(this.trashDir, `${id}-${stamp}`)
    try {
      fs.renameSync(this.dirOf(id), dest)
    } catch (error) {
      return { ok: false, reason: 'move-failed', message: String(error?.message ?? error) }
    }
    return { ok: true, movedTo: dest }
  }

  /** 给页面的一段总览。 */
  overview() {
    const packs = this.list()
    const activeId = this.activeId()
    return {
      activeId,
      total: packs.length,
      usable: packs.filter((pack) => !pack.archived).length,
      archived: packs.filter((pack) => pack.archived).length,
      packs,
      migrated: this.migrated,
      trashDir: this.trashDir,
    }
  }

  // ---- 回收站 ------------------------------------------------------------

  /** 回收站里有什么、多大、最早最晚。只读。 */
  trashOverview() {
    const empty = { dir: this.trashDir, count: 0, bytes: 0, entries: [], oldestAt: null, newestAt: null }
    let names = []
    try {
      names = fs.readdirSync(this.trashDir, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
    } catch {
      return empty
    }
    const entries = names
      .map((name) => {
        const dir = path.join(this.trashDir, name)
        let bytes = 0
        let at = null
        try {
          at = fs.statSync(dir).mtimeMs
        } catch {
          at = null
        }
        bytes = sizeOf(dir)
        return { name, bytes, at: at ? nowIso(at) : null }
      })
      .filter((entry) => entry.at !== null)
      .sort((a, b) => String(b.at).localeCompare(String(a.at)))
    const times = entries.map((entry) => entry.at).filter(Boolean)
    return {
      dir: this.trashDir,
      count: entries.length,
      bytes: entries.reduce((sum, entry) => sum + entry.bytes, 0),
      entries,
      oldestAt: times.length > 0 ? times[times.length - 1] : null,
      newestAt: times.length > 0 ? times[0] : null,
    }
  }

  /** 一个回收站条目名是否安全（只允许单层目录名）。 */
  #safeTrashEntry(name) {
    const value = String(name ?? '')
    if (!value || value.includes('/') || value.includes('\\') || value.includes('..')) return null
    const target = path.resolve(this.trashDir, value)
    const root = path.resolve(this.trashDir)
    if (target !== path.join(root, value) || !target.startsWith(`${root}${path.sep}`)) return null
    return target
  }

  /**
   * 清空回收站。
   * @param {{entry?: string, olderThanMs?: number, now?: number}} input
   *   entry      只删这一条（名字，不带路径）
   *   olderThanMs 只删比这更早的（0/省略 = 全删）
   * @returns {{ok:boolean, removed:number, bytes:number, kept:number, reason?:string}}
   */
  purgeTrash(input = {}) {
    const now = input.now ?? this.now()
    const olderThanMs = Number(input.olderThanMs ?? 0)
    const cutoff = olderThanMs > 0 ? now - olderThanMs : 0

    if (input.entry !== undefined && input.entry !== null) {
      const target = this.#safeTrashEntry(input.entry)
      if (!target) return { ok: false, reason: 'bad-entry' }
      if (!fs.existsSync(target)) return { ok: false, reason: 'not-found' }
      const bytes = sizeOf(target)
      try {
        fs.rmSync(target, { recursive: true, force: true })
      } catch (error) {
        return { ok: false, reason: 'remove-failed', message: String(error?.message ?? error) }
      }
      return { ok: true, removed: 1, bytes, kept: this.trashOverview().count }
    }

    let removed = 0
    let bytes = 0
    let names = []
    try {
      names = fs.readdirSync(this.trashDir, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
    } catch {
      return { ok: true, removed: 0, bytes: 0, kept: 0 }
    }
    for (const name of names) {
      const target = this.#safeTrashEntry(name)
      if (!target) continue
      if (cutoff > 0) {
        let at = 0
        try {
          at = fs.statSync(target).mtimeMs
        } catch {
          continue
        }
        if (at > cutoff) continue
      }
      const size = sizeOf(target)
      try {
        fs.rmSync(target, { recursive: true, force: true })
        removed += 1
        bytes += size
      } catch {
        /* 删不掉的留着，下次再试 */
      }
    }
    return { ok: true, removed, bytes, kept: this.trashOverview().count }
  }
}

export { PACK_SCHEMA, LEGACY_ID }
