/**
 * 鱼的记忆 · AGENTS.md 最高指令块
 *
 * 这个模块只碰 AGENTS.md 里被两个标记圈住的那一段：标记外一个字都不动，
 * 写前先留 .bak-<时间>，内容没变就不落盘（避免每次装配都改 mtime）。
 * 渲染侧遵守字数上限——超了从尾部砍：先砍「最近做过」，再砍「最近在琢磨」，
 * 最后砍「我在意」；「我是」要留到最后，真放不下才硬截断并注明。
 */
import { backupFile, nowIso, readText, writeText } from './store.js'

export const BEGIN = '<!-- fish-memory:begin 由「鱼的记忆」插件维护，手改会被覆盖 -->'
export const END = '<!-- fish-memory:end -->'

/** 块的标题：和文档（10 §13）里的小节名保持一致。 */
const HEADING = '## 最高指令（鱼的记忆）'

/** 硬截断时补在正文屁股后面的说明，让人一眼看出这段是被字数上限切的。 */
const TRUNCATED = '…（已按字数上限截断）'

/** 每条「最近做过」最多留这么多字：一条人话太长时截断，免得整段被预算一刀砍掉。 */
const RECENT_ITEM_CHARS = 80

/** 标记在文件里的宽容匹配：老版本没有中文提示、end 标记可能带空格，也要认。 */
const BEGIN_RE = /<!--\s*fish-memory:begin[^>]*-->/i
const END_RE = /<!--\s*fish-memory:end\s*-->/i

/**
 * 读回文件里当前的最高指令块（标记之间的内容，不含 BEGIN/END，首尾空白已去掉）。
 * 文件不在或没有标记块 → null；标记块是空的 → 空串。
 */
export function readBlock(file) {
  if (!file) return null
  const span = locateSpan(readText(file, ''))
  return span ? span.inner.trim() : null
}

/**
 * 渲染最高指令块。
 *
 * 参数里 identity/values/topics/recent 都宽容：
 * - identity 可以是字符串，也可以是 { name, age, role } / { text } / { summary }；
 * - values 取前 4 条；
 * - topics 取 { topic, score } 或字符串，分数写成 `话题(分)`；
 * - recent 取前 3 条，每条压成一行、超长截断。
 * 返回串不含 BEGIN（BEGIN 由 writeBlock 负责加在文件里），末尾带 END，长度不超过 maxChars。
 */
export function renderBlock({ identity = '', values = [], topics = [], recent = [], maxChars = 1200, now } = {}) {
  const updatedAt = nowIso(now)
  const footer = `<!-- 更新于 ${updatedAt} -->`
  // 尾部是固定成本：更新注释 + END，砍列表时不能动它
  const tail = `\n\n${footer}\n${END}`
  const budget = normalizeBudget(maxChars)

  const identityText = identityLine(identity)
  const valueText = joinItems(values, 4)
  const topicText = formatTopics(topics)
  const recentText = formatRecent(recent, 3)

  // 显示顺序：我是 → 我在意 → 最近在琢磨 → 最近做过（契约里的排列）
  const sections = [
    { key: 'values', label: '我在意', text: valueText },
    { key: 'topics', label: '最近在琢磨', text: topicText },
    { key: 'recent', label: '最近做过', text: recentText },
  ]
  // 砍的顺序按「从尾部开始」：先最近做过，再最近在琢磨，最后我在意
  const dropOrder = ['recent', 'topics', 'values']

  const build = (dropped) => {
    const bullets = []
    if (identityText) bullets.push(`- 我是：${identityText}`)
    for (const section of sections) {
      if (dropped.has(section.key)) continue
      if (section.text) bullets.push(`- ${section.label}：${section.text}`)
    }
    const lines = [HEADING]
    if (bullets.length) lines.push('', ...bullets)
    return lines.join('\n')
  }

  const dropped = new Set()
  let body = build(dropped)
  let text = body + tail
  for (const key of dropOrder) {
    if (text.length <= budget) break
    dropped.add(key)
    body = build(dropped)
    text = body + tail
  }

  // 所有列表都丢了还超：把正文硬截到预算内，补一句「已截断」；尾部标记尽量留完整
  if (text.length > budget) {
    const room = budget - tail.length - TRUNCATED.length
    if (room > 0) {
      text = cut(body, room) + TRUNCATED + tail
    } else {
      const minimal = `${TRUNCATED}${tail}`
      text = minimal.length <= budget ? minimal : cut(minimal, budget)
    }
  }
  return text
}

/**
 * 把一段最高指令写进文件：只替换 BEGIN..END 之间，标记外一字不动。
 *
 * block 允许是 renderBlock 的完整返回（末尾带 END），也允许是纯正文；
 * 两种写法都会先剥掉自己重复带的标记，最终文件里只有一对。
 * 内容与现有标记块完全一致时返回 changed:false，不备份也不落盘。
 * 文件不存在就新建；存在但没有标记块就在末尾追加一块。
 */
export function writeBlock({ file, block, now = Date.now() } = {}) {
  if (!file) {
    return { ok: false, reason: 'no-file', message: '没有配置 AGENTS.md 路径（agentsFile 为空）' }
  }
  const body = normalizeBody(block)
  if (!body) {
    // 空块写进去等于把这节指令清空；宁可报错让调用方看一眼
    return { ok: false, reason: 'empty-block', message: '最高指令块内容为空，拒绝写入' }
  }

  const region = `${BEGIN}\n${body}\n${END}`
  const previous = readText(file, '')
  const span = locateSpan(previous)
  let next
  if (span) {
    next = previous.slice(0, span.start) + region + previous.slice(span.end)
  } else if (previous.trim()) {
    // 有正文但没有标记：不覆盖任何东西，只在文件末尾追加一块（下次起就能原地替换）
    next = `${previous.replace(/\s+$/, '')}\n\n${region}\n`
  } else {
    next = `${region}\n`
  }

  if (next === previous) {
    return { ok: true, changed: false, file, bytes: Buffer.byteLength(previous, 'utf8'), backup: null }
  }

  let backup = null
  try {
    // 备份只是保险，失败了不该挡住写块（文件不存在时本来就没有可备份的）
    backup = backupFile(file)
  } catch {
    backup = null
  }
  try {
    const written = writeText(file, next)
    if (written && written.ok === false) {
      return { ok: false, reason: 'write-failed', message: written.reason || '写入失败' }
    }
  } catch (error) {
    return { ok: false, reason: 'write-failed', message: messageOf(error) }
  }
  void now // 时间戳由 store 的备份命名负责；这里留着参数是为了调用方统一传 now
  return { ok: true, changed: true, file, bytes: Buffer.byteLength(next, 'utf8'), backup }
}

// ---------------------------------------------------------------- 内部小工具

/**
 * 给 writeBlock 的正文做规范化：统一换行、去掉首尾空白、剥掉自己带的 BEGIN/END。
 * 这样 renderBlock 的输出和「已经手工拼好的整块」都能直接喂进来。
 */
function normalizeBody(block) {
  if (typeof block !== 'string') return ''
  let text = block.replace(/\r\n/g, '\n').trim()
  if (text.startsWith(BEGIN)) text = text.slice(BEGIN.length).replace(/^\n/, '').trim()
  if (text.endsWith(END)) text = text.slice(0, -END.length).trim()
  return text
}

/** 定位标记块；先按契约原文找，找不到再用宽容正则认老标记。 */
function locateSpan(text) {
  if (!text) return null
  let start = text.indexOf(BEGIN)
  let openLength = BEGIN.length
  if (start < 0) {
    const match = BEGIN_RE.exec(text)
    if (!match) return null
    start = match.index
    openLength = match[0].length
  }
  const afterOpen = start + openLength
  let closeStart = text.indexOf(END, afterOpen)
  let closeLength = END.length
  if (closeStart < 0) {
    const match = END_RE.exec(text.slice(afterOpen))
    if (!match) return null
    closeStart = afterOpen + match.index
    closeLength = match[0].length
  }
  return {
    start,
    closeStart,
    end: closeStart + closeLength,
    inner: text.slice(afterOpen, closeStart),
  }
}

/** 字数上限：只认正数；0/NaN/Infinity 都当「不限」——默认值 1200 由参数负责。 */
function normalizeBudget(maxChars) {
  const value = Number(maxChars)
  if (!Number.isFinite(value) || value <= 0) return Infinity
  return Math.floor(value)
}

/** 安全截断：不把代理对（emoji）劈成两半。 */
function cut(text, max) {
  if (!(max > 0)) return ''
  if (text.length <= max) return text
  let end = max
  const code = text.charCodeAt(end - 1)
  if (code >= 0xd800 && code <= 0xdbff) end -= 1
  return text.slice(0, end)
}

/** 任意值压成一行：数组用「，」连，对象依次试 text/summary/name。 */
function oneLine(value) {
  if (value === undefined || value === null) return ''
  if (typeof value === 'string') return value.replace(/\s+/g, ' ').trim()
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  if (Array.isArray(value)) return value.map(oneLine).filter(Boolean).join('，')
  if (typeof value === 'object') {
    for (const key of ['text', 'summary', 'name']) {
      const text = oneLine(value[key])
      if (text) return text
    }
  }
  return ''
}

/** 「我是」：优先认 { name, age, role } 三段，其次才走通用压行。 */
function identityLine(identity) {
  if (identity && typeof identity === 'object' && !Array.isArray(identity)) {
    const parts = [oneLine(identity.name), oneLine(identity.age), oneLine(identity.role)].filter(Boolean)
    if (parts.length) return parts.join('，')
  }
  return oneLine(identity)
}

/** 取前 limit 条压成一行，用「；」连接（原文里的标点不动）。 */
function joinItems(values, limit) {
  const items = []
  for (const value of Array.isArray(values) ? values : []) {
    const text = oneLine(value)
    if (!text) continue
    items.push(text)
    if (items.length >= limit) break
  }
  return items.join('；')
}

/** 话题：`话题(分)`，分数最多一位小数；没分数就只写话题。 */
function formatTopics(topics) {
  const items = []
  for (const topic of Array.isArray(topics) ? topics : []) {
    if (typeof topic === 'string') {
      const text = oneLine(topic)
      if (text) items.push(text)
      continue
    }
    if (!topic || typeof topic !== 'object') continue
    const name = oneLine(topic.topic ?? topic.text ?? topic.key ?? '')
    if (!name) continue
    const score = Number(topic.score)
    items.push(Number.isFinite(score) ? `${name}(${Math.round(score * 10) / 10})` : name)
  }
  return items.join('；')
}

/** 最近做过：只取前 limit 条，每条压行并限长（限长的是单条，避免一条长文吃掉整段预算）。 */
function formatRecent(recent, limit) {
  const items = []
  for (const item of Array.isArray(recent) ? recent : []) {
    const text = oneLine(typeof item === 'string' ? item : item?.text ?? item?.content ?? '')
    if (!text) continue
    items.push(text.length > RECENT_ITEM_CHARS ? `${cut(text, RECENT_ITEM_CHARS)}…` : text)
    if (items.length >= limit) break
  }
  return items.join('；')
}

function messageOf(error) {
  return error && typeof error.message === 'string' ? error.message : String(error)
}
