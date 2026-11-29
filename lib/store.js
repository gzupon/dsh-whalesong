/**
 * 鱼的记忆 · 落盘层
 *
 * 只做四件事：定位路径、原子写、落盘前备份、JSONL 追加/容错读。
 * 不联网、不 spawn、不碰状态目录以外的任何路径。
 */
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

export const SCHEMA = 'fish-memory@1'

/** 插件状态目录下的固定布局。 */
export function layout(stateDir) {
  const root = path.resolve(stateDir)
  return {
    root,
    input: path.join(root, 'persona.input.txt'),
    cards: {
      memory: path.join(root, 'cards', 'memory.json'),
      persona: path.join(root, 'cards', 'persona.json'),
      character: path.join(root, 'cards', 'character.json'),
    },
    versions: {
      memory: path.join(root, 'cards', 'memory.versions.json'),
      persona: path.join(root, 'cards', 'persona.versions.json'),
      character: path.join(root, 'cards', 'character.versions.json'),
    },
    state: path.join(root, 'state.json'),
    events: path.join(root, 'events.jsonl'),
    memories: path.join(root, 'memories.jsonl'),
    audit: path.join(root, 'audit.jsonl'),
    dead: path.join(root, 'dead.json'),
    policy: path.join(root, 'policy.json'),
    tickets: path.join(root, 'tickets.json'),
    backups: path.join(root, 'backups'),
  }
}

export function ensureDirs(dir) {
  const files = layout(dir)
  for (const p of [files.root, path.dirname(files.cards.memory), files.backups]) {
    fs.mkdirSync(p, { recursive: true })
  }
  return files
}

export function nowIso(now = Date.now()) {
  return new Date(now).toISOString()
}

export function readText(file, fallback = '') {
  try {
    return fs.readFileSync(file, 'utf8')
  } catch {
    return fallback
  }
}

export function writeText(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`
  fs.writeFileSync(tmp, text, 'utf8')
  fs.renameSync(tmp, file)
}

export function readJson(file, fallback = null) {
  const text = readText(file, '')
  if (!text.trim()) return fallback
  try {
    return JSON.parse(text)
  } catch {
    return fallback
  }
}

/** 落盘前备份：同一文件最多留 keep 份 `.bak-<时间>`。 */
export function backupFile(file, keep = 10, now = Date.now()) {
  if (!fs.existsSync(file)) return null
  const stamp = nowIso(now).replace(/[:.]/g, '-')
  const dest = `${file}.bak-${stamp}`
  try {
    fs.copyFileSync(file, dest)
  } catch {
    return null
  }
  const dir = path.dirname(file)
  const base = path.basename(file)
  let olds = []
  try {
    olds = fs
      .readdirSync(dir)
      .filter((name) => name.startsWith(`${base}.bak-`))
      .map((name) => ({ name, at: fs.statSync(path.join(dir, name)).mtimeMs }))
      .sort((a, b) => b.at - a.at)
  } catch {
    return dest
  }
  for (const old of olds.slice(Math.max(1, keep))) {
    try {
      fs.unlinkSync(path.join(dir, old.name))
    } catch {
      /* 备份清理失败不影响主流程 */
    }
  }
  return dest
}

/** 原子写 JSON：先备份、再写临时文件、最后改名。 */
export function writeJson(file, value, options = {}) {
  const { keep = 10, now = Date.now() } = options
  if (options.backup !== false) backupFile(file, keep, now)
  writeText(file, `${JSON.stringify(value, null, 2)}\n`)
  return value
}

export function appendJsonl(file, record) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.appendFileSync(file, `${JSON.stringify(record)}\n`, 'utf8')
}

/** 逐行读 JSONL；坏行计数但不抛错（宽容读，坏行不改写原文）。 */
export function readJsonl(file) {
  const text = readText(file, '')
  const rows = []
  let bad = 0
  for (const line of text.split('\n')) {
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

/** 进程内串行链：同一个状态目录的写操作排队，避免并发覆盖。 */
export class Mutex {
  #chain = Promise.resolve()

  run(fn) {
    const next = this.#chain.then(fn, fn)
    this.#chain = next.then(
      () => undefined,
      () => undefined,
    )
    return next
  }
}

export function sha256Hex(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

/** 规范化 JSON：键排序、去空白，保证同一份数据只有一种字节形态。 */
export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null'
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  const keys = Object.keys(value).sort()
  const body = keys
    .filter((key) => value[key] !== undefined)
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
    .join(',')
  return `{${body}}`
}

/** 文件或目录的体积统计，供状态页展示。 */
export function sizeOf(target) {
  try {
    const stat = fs.statSync(target)
    if (!stat.isDirectory()) return stat.size
    let total = 0
    for (const entry of fs.readdirSync(target, { withFileTypes: true })) {
      total += sizeOf(path.join(target, entry.name))
    }
    return total
  } catch {
    return 0
  }
}
