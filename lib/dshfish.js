/**
 * DSH-FISH-MEMORY · 数据源：只读 dsh-fish（大肥鱼）的状态目录。
 *
 * 这一层只做「把磁盘上的文件读成材料」，不判断、不改写、不生成卡片。
 * 全部读取都是尽力而为：文件缺了就是空数组，不抛错——第一次用的人
 * 可能只装了鱼、还没写日记。
 *
 * 读的东西（有就用，没有就空）：
 *   events.jsonl          事件流（seed / utterance / heard / voice；meta 是记账，不要）
 *   home/她的身份.md       身份档（## 小节，最长的那份人设）
 *   home/她认识的人.md     从事件流重算出来的人
 *   diary/*.md            她自己的日记
 *   out/*.md              她做过的事（看过什么、翻到过什么）
 *   talk-recent.json      最近的对话片段（me / her）
 *   notes.json            她给自己记的便条
 */
import fs from 'node:fs'
import path from 'node:path'

const EVENT_TYPES = new Set(['seed', 'utterance', 'heard', 'voice', 'judgment', 'reflection'])
const MAX_EVENT_TEXT = 4000
const MAX_DOC_TEXT = 20000

function readText(file) {
  try {
    return fs.readFileSync(file, 'utf8')
  } catch {
    return ''
  }
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return fallback
  }
}

function listMarkdown(dir) {
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith('.md'))
      .map((entry) => entry.name)
      .sort()
  } catch {
    return []
  }
}

/** `## 标题` 切小节；`# 一级标题` 当文档标题，不进小节。 */
export function parseSections(markdown) {
  const text = String(markdown ?? '')
  if (!text.trim()) return { title: '', sections: [] }
  const lines = text.split(/\r?\n/)
  let title = ''
  const sections = []
  let current = null
  for (const line of lines) {
    const h2 = /^\s*##\s+(.+?)\s*$/.exec(line)
    const h1 = /^\s*#\s+(.+?)\s*$/.exec(line)
    if (h2) {
      current = { title: h2[1].trim(), lines: [] }
      sections.push(current)
      continue
    }
    if (h1 && !title) {
      title = h1[1].trim()
      continue
    }
    if (current) current.lines.push(line)
  }
  return {
    title,
    sections: sections
      .map((section) => ({ title: section.title, text: section.lines.join('\n').trim() }))
      .filter((section) => section.text.length > 0),
  }
}

/** `## 名字` + `- 第一次见到：…` + `  - 日期「说过的话」` */
export function parsePeople(markdown) {
  const text = String(markdown ?? '')
  const people = []
  let current = null
  for (const raw of text.split(/\r?\n/)) {
    const head = /^\s*##\s+(.+?)\s*$/.exec(raw)
    if (head) {
      current = { name: head[1].trim(), firstSeen: '', quotes: [] }
      people.push(current)
      continue
    }
    if (!current) continue
    const first = /^\s*-\s*第一次(?:见到|说话|遇见)[：:]\s*(.+?)\s*$/.exec(raw)
    if (first) {
      current.firstSeen = first[1].trim()
      continue
    }
    const quote = /^\s*-\s*(.+?)\s*$/.exec(raw)
    if (quote) {
      const value = quote[1].trim()
      if (value && !value.startsWith('这个人说过的')) current.quotes.push(value.slice(0, 200))
    }
  }
  return people.filter((person) => person.name.length > 0)
}

/** 事件流：JSONL；meta/sched 之类不进材料，空正文不进。 */
export function parseEvents(text) {
  const rows = []
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const body = line.trim()
    if (!body) continue
    let row
    try {
      row = JSON.parse(body)
    } catch {
      continue
    }
    if (!row || typeof row !== 'object') continue
    const type = String(row.type ?? '')
    const content = String(row.text ?? '').trim()
    if (!content) continue
    if (!EVENT_TYPES.has(type)) continue
    rows.push({
      id: String(row.id ?? ''),
      at: String(row.ts ?? row.at ?? ''),
      type,
      source: String(row.source ?? ''),
      sessionId: String(row.sessionId ?? ''),
      text: content.slice(0, MAX_EVENT_TEXT),
    })
  }
  return rows
}

/** talk-recent.json → [{at, me, her}]，两种桶都收。 */
export function parseTalk(raw) {
  const buckets = raw && typeof raw === 'object' ? raw.buckets ?? raw : {}
  const samples = []
  for (const key of Object.keys(buckets ?? {})) {
    const list = Array.isArray(buckets[key]) ? buckets[key] : []
    for (const row of list) {
      if (!row || typeof row !== 'object') continue
      const me = String(row.me ?? '').trim()
      const her = String(row.her ?? '').trim()
      if (!me && !her) continue
      samples.push({ bucket: key, at: String(row.at ?? ''), me: me.slice(0, 2000), her: her.slice(0, 4000) })
    }
  }
  return samples
}

function readDiary(root) {
  return listMarkdown(path.join(root, 'diary')).map((name) => ({
    date: name.replace(/\.md$/i, ''),
    text: readText(path.join(root, 'diary', name)).slice(0, MAX_DOC_TEXT),
  }))
}

function readWorks(root) {
  return listMarkdown(path.join(root, 'out')).map((name) => ({
    date: name.replace(/\.md$/i, ''),
    text: readText(path.join(root, 'out', name)).slice(0, MAX_DOC_TEXT),
  }))
}

function readNotes(root) {
  const rows = readJson(path.join(root, 'notes.json'), [])
  if (!Array.isArray(rows)) return []
  return rows
    .map((row) => ({ id: String(row?.id ?? ''), text: String(row?.text ?? '').trim(), status: String(row?.status ?? '') }))
    .filter((row) => row.text.length > 0)
}

/** 一眼看清「哪几个文件在、多大」；给 status 和不装源时的报错用。 */
export function sourceOverview(root) {
  const dir = String(root ?? '').trim()
  const exists = dir.length > 0 && fs.existsSync(dir)
  const files = [
    ['events', path.join(dir, 'events.jsonl')],
    ['identity', path.join(dir, 'home', '她的身份.md')],
    ['people', path.join(dir, 'home', '她认识的人.md')],
    ['talk', path.join(dir, 'talk-recent.json')],
    ['notes', path.join(dir, 'notes.json')],
  ].map(([name, file]) => {
    let size = 0
    let ok = false
    try {
      const stat = fs.statSync(file)
      ok = stat.isFile()
      size = ok ? stat.size : 0
    } catch {
      /* 缺文件不是错 */
    }
    return { name, file, exists: ok, bytes: size }
  })
  return {
    root: dir,
    exists,
    files,
    diary: listMarkdown(path.join(dir, 'diary')).length,
    works: listMarkdown(path.join(dir, 'out')).length,
  }
}

/**
 * 读成一份材料包。
 * 返回的 seed 是「最初的人设正文」——人设解析的第一优先级。
 */
export function loadMaterials({ root, maxEvents = 500 } = {}) {
  const dir = String(root ?? '').trim()
  const overview = sourceOverview(dir)
  if (!overview.exists) {
    return { ok: false, reason: 'no-source', root: dir, overview, counts: {}, events: [], diary: [], works: [], people: [], talk: [], notes: [], sections: [], seed: '' }
  }

  const events = parseEvents(readText(path.join(dir, 'events.jsonl')))
  const identityRaw = readText(path.join(dir, 'home', '她的身份.md'))
  const identity = parseSections(identityRaw)
  const people = parsePeople(readText(path.join(dir, 'home', '她认识的人.md')))
  const diary = readDiary(dir)
  const works = readWorks(dir)
  const talk = parseTalk(readJson(path.join(dir, 'talk-recent.json'), {}))
  const notes = readNotes(dir)
  const seeds = events.filter((event) => event.type === 'seed')
  const seed = seeds.length > 0 ? seeds[seeds.length - 1].text : ''

  const kept = events.filter((event) => event.type !== 'seed')
  const limited = kept.length > maxEvents ? kept.slice(kept.length - maxEvents) : kept

  return {
    ok: true,
    root: dir,
    overview,
    seed,
    events: limited,
    sections: identity.sections,
    identityTitle: identity.title,
    identityRaw: identityRaw.slice(0, MAX_DOC_TEXT),
    people,
    diary,
    works,
    talk,
    notes,
    counts: {
      events: kept.length,
      usedEvents: limited.length,
      diary: diary.length,
      works: works.length,
      people: people.length,
      talk: talk.length,
      notes: notes.length,
      sections: identity.sections.length,
      seedChars: seed.length,
      identityChars: identityRaw.length,
    },
  }
}

export const SOURCE_FILES = Object.freeze({
  events: 'events.jsonl',
  identity: 'home/她的身份.md',
  people: 'home/她认识的人.md',
  diary: 'diary/*.md',
  works: 'out/*.md',
  talk: 'talk-recent.json',
  notes: 'notes.json',
})
