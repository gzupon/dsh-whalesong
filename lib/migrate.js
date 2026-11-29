/**
 * 鱼的记忆 · 旧数据迁移
 *
 * 只认「已知的几种历史布局」，扫出来给用户看，再由用户点导入。
 * 客户端只传 candidate id，**文件路径永远由服务端自己扫出来**——不接受外部路径。
 *
 * 能导入的：
 *   surfcore-port          旧「鱼的记忆」：persona.md + memory/memory-card.json
 *   surfcore-character     旧角色包（可能有多个）：<char>/persona.md + memory/memory-card.json
 *   self-core              旧「鲸的自传」：只认投影 md（self-pack.md / core.md），self.db 不解析
 * 不能导入的：
 *   只有 SQLite 库、没有可读 md 的情况 —— 只报「发现但导不了」，绝不猜。
 */
import fs from 'node:fs'
import path from 'node:path'
import { FishMemory } from './engine.js'
import { parsePersona } from './persona.js'
import { nowIso, readJson, readText } from './store.js'

/** 旧清晰度是字符串档位，这里只为兼容展示，不参与本插件衰减计算。 */
const LEGACY_CLARITY = { vivid: 100, clear: 80, fuzzy: 55, hazy: 30, dim: 12, faint: 0 }

function countRecords(file) {
  if (!file) return 0
  const data = readJson(file, null)
  const rows = Array.isArray(data?.records) ? data.records : []
  return rows.length
}

/** 旧记忆卡 records → 本插件的导入记录；旧 importance 是 0-100，这里折成 1-3。 */
export function mapLegacyRecords(file) {
  const data = readJson(file, null)
  const rows = Array.isArray(data?.records) ? data.records : []
  return rows
    .map((record, index) => {
      const importance = Number(record?.importance)
      return {
        id: String(record?.id ?? `r${index}`),
        text: String(record?.text ?? ''),
        title: String(record?.title ?? ''),
        at: record?.createdAt ?? record?.lastSeenAt ?? null,
        pinned: Boolean(record?.pinned || record?.anchor),
        importance: Number.isFinite(importance) ? Math.max(1, Math.min(3, Math.round(importance / 34))) : 1,
        kind: String(record?.kind ?? 'import'),
        legacyClarity: LEGACY_CLARITY[String(record?.clarity ?? '')] ?? null,
      }
    })
    .filter((record) => record.text.trim())
}

function firstExisting(files) {
  return files.find((file) => {
    try {
      return fs.statSync(file).isFile()
    } catch {
      return false
    }
  })
}

/** 目录体积，扫描时给个重量感（不递归太深）。 */
function dirBytes(dir) {
  let total = 0
  try {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      try {
        if (entry.isDirectory()) total += dirBytes(full)
        else total += fs.statSync(full).size
      } catch {
        /* 单条读不到就跳过 */
      }
    }
  } catch {
    return total
  }
  return total
}

function candidateOf(entry) {
  if (!entry.personaFile) return null
  const personaText = readText(entry.personaFile, '')
  return {
    id: entry.id,
    kind: entry.kind,
    label: entry.label,
    source: entry.source,
    personaFile: entry.personaFile,
    memoryFile: entry.memoryFile ?? null,
    personaChars: personaText.length,
    memoryCount: countRecords(entry.memoryFile),
    bytes: dirBytes(entry.source),
    importable: Boolean(personaText.trim()),
    note: entry.note ?? '',
  }
}

/**
 * 扫一遍已知的老布局。只读，不改任何东西。
 * @param {{dshHome: string, now?: number}} input
 */
export function scanLegacy(input) {
  const dshHome = path.resolve(String(input?.dshHome ?? ''))
  const now = input?.now ?? Date.now()
  const candidates = []
  const scanned = []

  // 1) 旧「鱼的记忆」(surfcore-port)：单角色
  const portDir = path.join(dshHome, 'surfcore-port')
  scanned.push(portDir)
  if (fs.existsSync(portDir)) {
    const personaFile = firstExisting([path.join(portDir, 'persona.md'), path.join(portDir, 'persona.full.md')])
    const memoryFile = path.join(portDir, 'memory', 'memory-card.json')
    const candidate = candidateOf({
      id: 'surfcore-port',
      kind: 'surfcore-port',
      label: '旧「鱼的记忆」(surfcore-port)',
      source: portDir,
      personaFile,
      memoryFile: fs.existsSync(memoryFile) ? memoryFile : null,
      note: '人设 + 旧记忆卡一起导入',
    })
    if (candidate) candidates.push(candidate)
  }

  // 2) 旧角色包(surfcore/characters)：一个目录一套人设
  const charsDir = path.join(dshHome, 'surfcore', 'characters')
  scanned.push(charsDir)
  if (fs.existsSync(charsDir)) {
    const index = readJson(path.join(charsDir, 'index.json'), null)
    const current = readJson(path.join(charsDir, 'current.json'), null)
    const nameOf = (id) => {
      if (current?.id === id && current?.name) return current.name
      const rows = Array.isArray(index?.characters) ? index.characters : Array.isArray(index?.items) ? index.items : []
      return rows.find((row) => row?.id === id)?.name ?? null
    }
    let entries = []
    try {
      entries = fs.readdirSync(charsDir, { withFileTypes: true }).filter((entry) => entry.isDirectory())
    } catch {
      entries = []
    }
    for (const entry of entries) {
      const dir = path.join(charsDir, entry.name)
      const personaFile = firstExisting([
        path.join(dir, 'persona.md'),
        path.join(dir, 'persona.full.md'),
        path.join(dir, 'persona.tone.md'),
      ])
      const memoryFile = path.join(dir, 'memory', 'memory-card.json')
      const candidate = candidateOf({
        id: `surfcore:${entry.name}`,
        kind: 'surfcore-character',
        label: `旧角色包 ${nameOf(entry.name) ?? entry.name}`,
        source: dir,
        personaFile,
        memoryFile: fs.existsSync(memoryFile) ? memoryFile : null,
        note: '一个角色包 = 一套人设',
      })
      if (candidate) candidates.push(candidate)
    }
  }

  // 3) 旧「鲸的自传」(self-core)：只认投影 md，SQLite 不解析
  const selfDir = path.join(dshHome, 'self')
  scanned.push(selfDir)
  if (fs.existsSync(selfDir)) {
    const md = firstExisting([path.join(selfDir, 'self-pack.md'), path.join(selfDir, 'core.md')])
    const hasDb = fs.existsSync(path.join(selfDir, 'self.db'))
    candidates.push({
      id: 'self-core',
      kind: 'self-core',
      label: '旧「鲸的自传」(self-core)',
      source: selfDir,
      personaFile: md ?? null,
      memoryFile: null,
      personaChars: md ? readText(md, '').length : 0,
      memoryCount: 0,
      bytes: dirBytes(selfDir),
      importable: Boolean(md) && readText(md, '').trim().length > 0,
      note: md
        ? '只导入投影 md；self.db（SQLite）不解析'
        : hasDb
          ? '只剩 SQLite 库，没有可读的 md —— 导不了，别猜'
          : '目录里没有可读内容',
    })
  }

  return {
    at: nowIso(now),
    dshHome,
    scanned,
    candidates,
    importable: candidates.filter((candidate) => candidate.importable).length,
  }
}

/**
 * 把一个候选导成新的人设包。人设 md → 新包；旧记忆卡 → 追加进这个包。
 * @param {{store: object, candidate: object, config?: object, now?: number, activate?: boolean}} input
 */
export function importLegacy(input) {
  const { store, candidate, config = {}, now = Date.now(), activate = true } = input
  if (!candidate || !candidate.importable || !candidate.personaFile) {
    return { ok: false, reason: 'not-importable' }
  }
  const personaText = readText(candidate.personaFile, '')
  if (!personaText.trim()) return { ok: false, reason: 'empty-persona' }

  // 包名优先用人设里解析出来的名字（「小鲸鱼」比「旧(surfcore-port)」有用），解析不出来才用标签。
  const profile = parsePersona(personaText, nowIso(now))
  const fallbackLabel = String(candidate.label ?? '旧人设')
    .replace(/^旧角色包\s*/, '')
    .replace(/^旧/, '')
    .slice(0, 40)
  const name = (profile.name || fallbackLabel || '旧人设').slice(0, 40)

  const created = store.create({ name, personaText, activate, config, now })
  if (!created.ok) return created

  let imported = 0
  let versions = {
    memory: created.cards?.memory?.version ?? 1,
    persona: created.cards?.persona?.version ?? 1,
    character: created.cards?.character?.version ?? 1,
  }
  if (candidate.memoryFile) {
    const records = mapLegacyRecords(candidate.memoryFile)
    if (records.length > 0) {
      const engine = new FishMemory({ stateDir: store.dirOf(created.pack.id), config })
      const result = engine.importLegacyMemories({ records, label: candidate.id, now })
      if (result.ok) {
        imported = result.imported
        versions = result.versions
      }
    }
  }
  return {
    ok: true,
    pack: store.describe(created.pack.id),
    imported,
    versions,
    cards: created.cards,
  }
}
