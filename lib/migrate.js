/**
 * 旧数据扫描与导入（surfcore-port / surfcore 角色包 / self-core 投影 md）。
 *
 * 两条铁律：
 * 1. 只读：扫描阶段绝不在旧目录里写任何一个字节。
 * 2. 只认 id：客户端回传的是候选 id，路径永远由服务端重新扫描得到 ——
 *    否则「迁移」就变成了一个能读任意文件的接口。
 *
 * 导入是「新建一个包」，不动任何现有包；旧记忆卡的人设 → v1，旧 records → 追加成 v2。
 * SQLite（self.db）一律不解析：只导投影 md，导不出来就明说。
 */
import fs from 'node:fs'
import path from 'node:path'
import { nowIso, readJson, readText, appendJsonl, writeJson } from './store.js'
import { sealCard } from './seal.js'
import { parsePersona, personaUsable } from './persona.js'
import { appendLongTerm } from './cards.js'

const KIND_PORT = 'surfcore-port'
const KIND_CHARACTER = 'surfcore-character'
const KIND_SELF = 'self-core'

const SELF_SQLITE_NOTE = '只剩 SQLite 库，没有可读的 md —— 导不了，别猜'

function isFile(target) {
  try {
    return fs.statSync(target).isFile()
  } catch {
    return false
  }
}

function isDir(target) {
  try {
    return fs.statSync(target).isDirectory()
  } catch {
    return false
  }
}

function dirNames(dir) {
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort()
  } catch {
    return []
  }
}

/**
 * 在若干候选文件里挑人设：优先第一个「有内容」的（旧机器上 persona.md 可能是空壳，
 * 真正的内容在 persona.full.md 里）；都为空时保留第一个存在的文件，便于 note 里报路径。
 */
function pickPersona(files) {
  let firstEmpty = null
  for (const file of files) {
    if (!isFile(file)) continue
    const text = readText(file, '')
    if (text.trim()) return { file, text }
    if (!firstEmpty) firstEmpty = { file, text }
  }
  return firstEmpty ?? { file: null, text: '' }
}

/** 旧记忆卡：既可能是 `{ records: [...] }`，也可能直接是数组。 */
function recordRows(file) {
  if (!file || !isFile(file)) return []
  const data = readJson(file, null)
  if (Array.isArray(data)) return data
  if (data && Array.isArray(data.records)) return data.records
  return []
}

/** 旧 createdAt / at 折成 ISO；解析不了就返回 null（导入时再补当前时间）。 */
function isoAt(value) {
  if (value === null || value === undefined || value === '') return null
  if (typeof value === 'number' && Number.isFinite(value)) return nowIso(value)
  const ms = Date.parse(String(value))
  return Number.isFinite(ms) ? nowIso(ms) : null
}

/** 旧 importance 是 0-100，这里折成 1-3 三档；缺失按 2（和引擎导入的默认值一致）。 */
function foldImportance(value) {
  const num = Number(value)
  if (!Number.isFinite(num)) return 2
  return Math.max(1, Math.min(3, Math.round(num / 34) || 1))
}

/**
 * 把旧记忆卡映射成本插件的记忆字段。
 * `createdAt → at`（新旧记忆按同一套遗忘曲线老去）、`pinned/anchor → pinned`、
 * `importance 0-100 → 1-3`；`clarity` 只做展示，不参与计算，所以不带走。
 */
export function mapLegacyRecords(file) {
  const rows = []
  for (const raw of recordRows(file)) {
    if (!raw || typeof raw !== 'object') continue
    const text = String(raw.text ?? raw.title ?? '').trim()
    if (!text) continue
    rows.push({
      id: raw.id === null || raw.id === undefined ? null : String(raw.id),
      text,
      at: isoAt(raw.createdAt ?? raw.at ?? raw.created_at ?? null),
      pinned: Boolean(raw.pinned ?? raw.anchor ?? false),
      importance: foldImportance(raw.importance),
    })
  }
  return rows
}

// ---------------------------------------------------------------- 扫描

/** index.json 的形状历史上不统一：数组、`{characters:[...]}`、`{items:[...]}`、id→角色 的对象都认。 */
function indexRows(index) {
  if (Array.isArray(index)) return index
  if (!index || typeof index !== 'object') return []
  for (const key of ['characters', 'items', 'list']) {
    const value = index[key]
    if (Array.isArray(value)) return value
    if (value && typeof value === 'object') {
      return Object.entries(value).map(([id, row]) =>
        row && typeof row === 'object' ? { id, ...row } : { id, name: row },
      )
    }
  }
  return []
}

function characterName(id, current, index) {
  if (current && typeof current === 'object') {
    const currentId = current.id ?? current.key ?? current.dir ?? null
    if (String(currentId ?? '') === id && current.name) return String(current.name)
  }
  const rows = indexRows(index)
  const hit = rows.find((row) => row && String(row.id ?? row.key ?? row.dir ?? '') === id)
  return hit?.name ? String(hit.name) : null
}

/**
 * 只读扫描三种已知老布局。
 * @param {{ dshHome?: string, now?: number|Date }} [input]
 * @returns {Array<{id:string,kind:string,label:string,personaPath:string|null,memoryPath:string|null,note:string,importable:boolean,chars:number,memories:number}>}
 */
export function scanLegacy({ dshHome, now } = {}) {
  const home = String(dshHome ?? '').trim()
  if (!home) return []
  const base = path.resolve(home)
  const parsedAt = now === undefined ? Date.now() : now
  const candidates = []

  // 1) 旧「鱼的记忆」：单角色，人设 + 记忆卡
  const portDir = path.join(base, 'surfcore-port')
  if (isDir(portDir)) {
    const persona = pickPersona([path.join(portDir, 'persona.md'), path.join(portDir, 'persona.full.md')])
    const memoryFile = path.join(portDir, 'memory', 'memory-card.json')
    const hasMemory = isFile(memoryFile)
    const memories = hasMemory ? recordRows(memoryFile).length : 0
    const importable = persona.text.trim().length > 0
    candidates.push({
      id: KIND_PORT,
      kind: KIND_PORT,
      label: '旧「鱼的记忆」(surfcore-port)',
      personaPath: persona.file,
      memoryPath: hasMemory ? memoryFile : null,
      note: importable
        ? hasMemory
          ? `人设 + 旧记忆卡（${memories} 条）`
          : '只有人设，没有旧记忆卡'
        : '没有可读的 persona.md',
      importable,
      chars: persona.text.length,
      memories,
    })
  }

  // 2) 旧角色包：一个目录一套人设，名字优先取 current.json / index.json
  const charsDir = path.join(base, 'surfcore', 'characters')
  if (isDir(charsDir)) {
    const current = readJson(path.join(charsDir, 'current.json'), null)
    const index = readJson(path.join(charsDir, 'index.json'), null)
    for (const name of dirNames(charsDir)) {
      const roleDir = path.join(charsDir, name)
      const persona = pickPersona([
        path.join(roleDir, 'persona.md'),
        path.join(roleDir, 'persona.full.md'),
        path.join(roleDir, 'persona.tone.md'),
      ])
      const memoryFile = path.join(roleDir, 'memory', 'memory-card.json')
      const hasMemory = isFile(memoryFile)
      const memories = hasMemory ? recordRows(memoryFile).length : 0
      const importable = persona.text.trim().length > 0
      // 文件夹名是 id，人设里解析出的名字通常更像人名，两者都没有才退回目录名。
      let parsedName = ''
      if (persona.text.trim()) {
        try {
          parsedName = String(parsePersona(persona.text, parsedAt)?.name ?? '').trim()
        } catch {
          /* 解析失败就用 index/目录名 */
        }
      }
      const displayName = characterName(name, current, index) || parsedName || name
      candidates.push({
        id: `char-${name}`,
        kind: KIND_CHARACTER,
        label: `旧角色包 ${displayName}`,
        personaPath: persona.file,
        memoryPath: hasMemory ? memoryFile : null,
        note: importable
          ? hasMemory
            ? `一个角色包 = 一套人设，旧记忆卡 ${memories} 条一起导入`
            : '一个角色包 = 一套人设'
          : '没有可读的 persona.md',
        importable,
        chars: persona.text.length,
        memories,
      })
    }
  }

  // 3) 旧「鲸的自传」：只导投影 md；self.db（SQLite）不解析
  const selfDir = path.join(base, 'self')
  if (isDir(selfDir)) {
    const md = pickPersona([path.join(selfDir, 'self-pack.md'), path.join(selfDir, 'core.md')])
    const hasDb = fs.existsSync(path.join(selfDir, 'self.db'))
    const importable = md.text.trim().length > 0
    candidates.push({
      id: KIND_SELF,
      kind: KIND_SELF,
      label: '旧「鲸的自传」(self-core)',
      personaPath: md.file,
      memoryPath: null,
      note: importable
        ? '只导入投影 md；self.db（SQLite）不解析'
        : hasDb
          ? SELF_SQLITE_NOTE
          : '目录里没有可读内容',
      importable,
      chars: md.text.length,
      memories: 0,
    })
  }

  return candidates
}

// ---------------------------------------------------------------- 导入

/**
 * 旧记忆追加进记忆卡的 v2。失败返回 { ok:false }，由调用方决定降级，
 * 不让「记忆没并进去」把已经建好的包一起判死。
 */
function appendLegacyToCard({ store, packId, records, now }) {
  try {
    const paths = store.paths(packId)
    const head = readJson(paths.card('memory'), null)
    if (!head || !head.payload || !head.seal?.hash) return { ok: false, reason: 'no-head' }
    const headVersion = Number(head.version) || 1

    const fallbackAt = nowIso(now)
    let payload = head.payload
    for (const record of records) {
      const oldIds = new Set((payload.longTerm ?? []).map((row) => row?.id))
      payload = appendLongTerm(payload, {
        text: record.text,
        at: record.at ?? fallbackAt,
        source: 'legacy',
        pinned: record.pinned,
        importance: record.importance,
        evidence: record.id ? [record.id] : [],
      })
      // appendLongTerm 的契约参数里没有 pinned/importance；这里按旧数据的映射再兜一次，
      // 保证「钉住的旧记忆还是钉住、重要度还是三档」不依赖卡片模块是否透传。
      const rows = Array.isArray(payload.longTerm) ? payload.longTerm : []
      const added = rows.find((row) => row && !oldIds.has(row.id))
      if (added) {
        added.pinned = Boolean(added.pinned || record.pinned)
        // record.importance 在 mapLegacyRecords 里已经折成 1-3，这里只夹一次，不能再折。
        const importance = Number(record.importance)
        added.importance = Number.isFinite(importance) ? Math.max(1, Math.min(3, Math.round(importance))) : 2
      }
    }

    const version = headVersion + 1
    const card = sealCard({
      kind: 'memory',
      version,
      prev: `memory-v${headVersion}`,
      prevHash: head.seal.hash,
      payload,
      createdAt: fallbackAt,
    })

    const rows = readJson(paths.versions('memory'), [])
    const versions = Array.isArray(rows) ? rows.slice() : []
    if (!versions.some((row) => Number(row?.version) === headVersion)) versions.push(head)
    versions.push(card)
    versions.sort((a, b) => Number(a?.version) - Number(b?.version))
    writeJson(paths.versions('memory'), versions)
    writeJson(paths.card('memory'), card)
    return { ok: true, version }
  } catch (error) {
    return { ok: false, reason: 'append-failed', message: String(error?.message ?? error) }
  }
}

/** 降级路径：旧记忆只落 memories.jsonl，仍然可查，只是不在记忆卡里。 */
function writeLegacyRows({ store, packId, records, now }) {
  try {
    const paths = store.paths(packId)
    const fallbackAt = nowIso(now)
    for (const record of records) {
      appendJsonl(paths.memories, {
        at: record.at ?? fallbackAt,
        text: record.text,
        source: 'legacy',
        pinned: record.pinned,
        importance: record.importance,
        legacyId: record.id ?? null,
      })
    }
    return true
  } catch {
    return false
  }
}

/**
 * 把一个候选导成新的人设包。
 * `candidateId` 只用来在 `candidates` 里找对象；路径一律取候选里的（由 scanLegacy 生成）。
 * @param {{ candidateId?: string, candidates?: object[], store?: object, engine?: object, now?: number|Date }} [input]
 */
export function importLegacy({ candidateId, candidates, store, now } = {}) {
  const id = String(candidateId ?? '')
  const list = Array.isArray(candidates) ? candidates : []
  const candidate = list.find((row) => row && String(row.id) === id) ?? null
  if (!candidate) return { ok: false, reason: 'candidate-not-found' }
  if (!candidate.importable) return { ok: false, reason: 'not-importable' }
  if (!store || typeof store.create !== 'function') return { ok: false, reason: 'no-store' }

  const personaPath = String(candidate.personaPath ?? '')
  if (!personaPath || !isFile(personaPath)) return { ok: false, reason: 'persona-missing' }
  // 重新读一遍文件：候选可能是上一次扫描留下的快照，导入必须用磁盘上的现状。
  const personaText = readText(personaPath, '')
  if (!personaText.trim()) return { ok: false, reason: 'empty-persona' }

  const importedAt = now === undefined ? Date.now() : now
  // 包名优先用人设里解析出的名字（「小鲸鱼」比「旧(surfcore-port)」有用）。
  let profile = null
  try {
    profile = parsePersona(personaText, importedAt)
  } catch {
    profile = null
  }
  const name =
    (profile && personaUsable(profile) ? String(profile.name ?? '').trim() : '') ||
    String(candidate.label ?? '').trim() ||
    '旧人设'

  const created = store.create({ name, personaText })
  if (!created?.ok) return created ?? { ok: false, reason: 'create-failed' }

  let imported = 0
  let version = 1
  let degraded = false
  const memoryPath = String(candidate.memoryPath ?? '')
  if (memoryPath && isFile(memoryPath)) {
    const records = mapLegacyRecords(memoryPath)
    imported = records.length
    if (imported > 0) {
      const result = appendLegacyToCard({ store, packId: created.id, records, now: importedAt })
      if (result.ok) {
        version = result.version
      } else {
        degraded = true
        writeLegacyRows({ store, packId: created.id, records, now: importedAt })
      }
    }
  }

  const result = { ok: true, packId: created.id, imported, version, name }
  if (degraded) {
    // 建包成功，但旧记忆没并进卡片：直说，不假装完整。
    result.importable = false
    result.note = '人设已建包；旧记忆没并进记忆卡，只写到 memories.jsonl'
  }
  return result
}
