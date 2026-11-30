/**
 * 鱼的记忆 · 存储底座（S1）
 *
 * 为什么所有落盘都挤在这一个文件里：卡片封条、审计 hash 链、事件池之间
 * 靠「同一份字节」互相作证，只要有人自己写盘，换行、编码、备份策略就会
 * 各写一套，链就再也对不上。所以路径、序列化、哈希、追加、备份全部收口，
 * 上层只调用这里的函数。
 *
 * 纯 ESM、只用 node: 前缀内置模块；import 时不读盘、不产生副作用。
 */
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

/** 写进文件头的 schema 字符串；改这里等于改协议版本。 */
export const SCHEMAS = Object.freeze({
  state: 'fish-memory/state@1',
  card: 'fish-memory/card@1',
  pack: 'fish-memory/pack@1',
  policy: 'fish-memory/policy@1',
})

/** 包 id 会直接拼进路径，所以正则之外的输入一律 throw，而不是悄悄清洗。 */
const PACK_ID_RE = /^p-[a-z0-9]{4,32}$/
const CARD_KINDS = new Set(['memory', 'persona', 'character'])
const BACKUP_KEEP = 10

/** 同一进程里同一毫秒写两次同一个文件时，靠它给临时文件岔开名字。 */
let tmpSeq = 0

function stateDirOf(stateDir) {
  const given = String(stateDir ?? '').trim()
  if (given) return path.resolve(given)
  // 只在没传参数时兜底；正常运行由调用方显式传 stateDir。
  const home = process.env.DSH_HOME || process.env.HOME || process.env.USERPROFILE || '.'
  return path.join(home, 'fish-memory')
}

function assertPackId(packId) {
  const id = String(packId ?? '')
  if (!PACK_ID_RE.test(id)) throw new Error(`fish-memory: bad pack id "${id}"`)
  return id
}

function assertKind(kind) {
  const value = String(kind ?? '')
  if (!CARD_KINDS.has(value)) throw new Error(`fish-memory: bad card kind "${value}"`)
  return value
}

function assertPath(file) {
  const given = String(file ?? '').trim()
  if (!given) throw new Error('fish-memory: empty path')
  return given
}

/**
 * 时间统一在这里归一：调用方可以传毫秒数或 Date，落盘一律 ISO。
 * 不在这里默认 Date.now() 以外的「业务时间」，是为了让测试能把时间冻住。
 */
export function nowIso(now = Date.now()) {
  const date = now instanceof Date ? now : new Date(now)
  return date.toISOString()
}

function sortKeys(a, b) {
  return a < b ? -1 : a > b ? 1 : 0
}

/**
 * 规范化 JSON：对象键递归排序、零空白。
 * 封条 hash 必须只由内容决定，所以任何键序都算同一份内容。
 */
function normalizeJson(value) {
  if (value === null) return null
  if (value instanceof Date) return value.toISOString()
  if (Array.isArray(value)) {
    return value.map((item) => (item === undefined ? null : normalizeJson(item)))
  }
  const type = typeof value
  if (type === 'number') return Number.isFinite(value) ? value : null
  if (type === 'string' || type === 'boolean') return value
  if (type !== 'object') {
    // undefined / function / symbol：对象里会被 JSON.stringify 丢掉，数组里按 null。
    return undefined
  }
  const out = {}
  for (const key of Object.keys(value).sort(sortKeys)) {
    const normalized = normalizeJson(value[key])
    if (normalized !== undefined) out[key] = normalized
  }
  return out
}

export function canonicalJson(value) {
  const text = JSON.stringify(normalizeJson(value))
  return text === undefined ? 'null' : text
}

/** 返回带算法前缀的摘要，卡片和审计文件里都按这个格式比对。 */
export function sha256Hex(text) {
  const input = Buffer.isBuffer(text) ? text : String(text ?? '')
  return `sha256:${createHash('sha256').update(input, 'utf8').digest('hex')}`
}

export function packPaths(stateDir, packId) {
  const root = path.join(stateDirOf(stateDir), 'packs', assertPackId(packId))
  return {
    root,
    pack: path.join(root, 'pack.json'),
    input: path.join(root, 'persona.input.txt'),
    state: path.join(root, 'state.json'),
    policy: path.join(root, 'policy.json'),
    tickets: path.join(root, 'tickets.json'),
    cardsDir: path.join(root, 'cards'),
    card: (kind) => path.join(root, 'cards', `${assertKind(kind)}.json`),
    versions: (kind) => path.join(root, 'cards', `${assertKind(kind)}.versions.json`),
    events: path.join(root, 'events.jsonl'),
    memories: path.join(root, 'memories.jsonl'),
    audit: path.join(root, 'audit.jsonl'),
    auditLog: path.join(root, 'AUDIT.log'),
    topics: path.join(root, 'topics.json'),
    readFish: path.join(root, 'read-fish.json'),
    cognitions: path.join(root, 'cognitions.jsonl'),
    seals: path.join(root, 'seals.jsonl'),
    changes: path.join(root, 'change-requests.json'),
    dead: path.join(root, 'dead.json'),
    backups: path.join(root, 'backups'),
    archive: path.join(root, 'archive'),
  }
}

export function rootPaths(stateDir) {
  const root = stateDirOf(stateDir)
  return {
    root,
    active: path.join(root, 'active.json'),
    trash: path.join(root, '_trash'),
    packs: path.join(root, 'packs'),
  }
}

export function ensureDir(dir) {
  const given = String(dir ?? '').trim()
  if (!given) return
  fs.mkdirSync(path.resolve(given), { recursive: true })
}

export function readText(file, fallback = '') {
  try {
    const given = String(file ?? '').trim()
    if (!given) return fallback
    return fs.readFileSync(path.resolve(given), 'utf8')
  } catch {
    return fallback
  }
}

/** 坏文件不抛，交给调用方决定「要不要重来」；这是状态文件，不是配置入口。 */
export function readJson(file, fallback = null) {
  const text = readText(file, '')
  if (!text.trim()) return fallback
  try {
    return JSON.parse(text)
  } catch {
    return fallback
  }
}

/**
 * 逐行读 JSONL；坏行计数但不返回。
 * 审计/事件文件是 append-only 的，一行坏了不该让整份历史都读不出来。
 */
export function readJsonl(file) {
  const text = readText(file, '')
  const rows = []
  let bad = 0
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed) continue
    try {
      rows.push(JSON.parse(trimmed))
    } catch {
      bad += 1
    }
  }
  return { rows, bad }
}

/** 文件名里的时间戳：冒号和毫秒点都换成短横线，Windows 下也能当文件名。 */
function backupStamp() {
  return nowIso().replace(/[:.]/g, '-')
}

/** 同一份文件只留最新 10 份备份；按文件名排序（时间戳本身可排序）。 */
function pruneBackups(target) {
  const dir = path.dirname(target)
  const prefix = `${path.basename(target)}.bak-`
  let names = []
  try {
    names = fs.readdirSync(dir).filter((name) => name.startsWith(prefix)).sort(sortKeys)
  } catch {
    return
  }
  while (names.length > BACKUP_KEEP) {
    const name = names.shift()
    try {
      fs.unlinkSync(path.join(dir, name))
    } catch {
      /* 删不掉就下次再说，不能因为清理备份影响主写入 */
    }
  }
}

export function backupFile(file) {
  const given = String(file ?? '').trim()
  if (!given) return null
  const target = path.resolve(given)
  try {
    if (!fs.statSync(target).isFile()) return null
  } catch {
    return null
  }
  try {
    const base = `${target}.bak-${backupStamp()}`
    let backup = base
    let index = 1
    while (fs.existsSync(backup)) {
      backup = `${base}-${index}`
      index += 1
    }
    fs.copyFileSync(target, backup)
    pruneBackups(target)
    return backup
  } catch {
    return null
  }
}

/**
 * 原子写：先写同目录临时文件，再 rename 覆盖。
 * rename 在同一分区是原子的，进程中途挂掉最多留下一个 .tmp，不会留下半个 JSON。
 */
export function writeText(file, text, opts = {}) {
  const given = String(file ?? '').trim()
  if (!given) return { ok: false, reason: 'bad-path' }
  const target = path.resolve(given)
  const body = String(text ?? '')
  try {
    ensureDir(path.dirname(target))
    if (opts && opts.backup) backupFile(target)
    const tmp = `${target}.tmp-${process.pid}-${tmpSeq}`
    tmpSeq += 1
    fs.writeFileSync(tmp, body, 'utf8')
    try {
      fs.renameSync(tmp, target)
    } catch (error) {
      try {
        fs.unlinkSync(tmp)
      } catch {
        /* 临时文件清不掉也不该盖住真正的错误 */
      }
      throw error
    }
    return { ok: true, file: given, bytes: Buffer.byteLength(body, 'utf8') }
  } catch (error) {
    return { ok: false, reason: 'write-failed', message: String(error?.message ?? error) }
  }
}

export function writeJson(file, value, opts = {}) {
  if (value === undefined) {
    // JSON.stringify(undefined) 会产出 "undefined"，那种文件以后谁也读不回来。
    throw new TypeError('fish-memory: writeJson needs a JSON value')
  }
  const text = `${JSON.stringify(value, null, 2)}\n`
  return writeText(file, text, opts)
}

/** 追加一行；末尾一定有换行，读侧才能安全地按行切。 */
export function appendJsonl(file, value) {
  const given = String(file ?? '').trim()
  if (!given) return { ok: false, reason: 'bad-path' }
  let line
  try {
    const text = JSON.stringify(value)
    if (text === undefined) return { ok: false, reason: 'bad-record' }
    line = `${text}\n`
  } catch (error) {
    return { ok: false, reason: 'bad-record', message: String(error?.message ?? error) }
  }
  try {
    const target = path.resolve(given)
    ensureDir(path.dirname(target))
    fs.appendFileSync(target, line, 'utf8')
    return { ok: true, file: given, bytes: Buffer.byteLength(line, 'utf8') }
  } catch (error) {
    return { ok: false, reason: 'write-failed', message: String(error?.message ?? error) }
  }
}

export function removeDir(dir) {
  const given = String(dir ?? '').trim()
  if (!given) return
  try {
    fs.rmSync(path.resolve(given), { recursive: true, force: true })
  } catch {
    /* 删不掉（被占用/权限）不该让调用方崩；回收站语义本来就是「尽力」 */
  }
}

export function dirSize(dir) {
  const given = String(dir ?? '').trim()
  if (!given) return 0
  return measure(path.resolve(given))
}

function measure(target) {
  let stat
  try {
    stat = fs.lstatSync(target)
  } catch {
    return 0
  }
  if (!stat.isDirectory()) return stat.size
  let total = 0
  let entries = []
  try {
    entries = fs.readdirSync(target, { withFileTypes: true })
  } catch {
    return total
  }
  for (const entry of entries) {
    total += measure(path.join(target, entry.name))
  }
  return total
}

export function listDir(dir) {
  const given = String(dir ?? '').trim()
  if (!given) return []
  try {
    return fs.readdirSync(path.resolve(given)).sort(sortKeys)
  } catch {
    return []
  }
}
