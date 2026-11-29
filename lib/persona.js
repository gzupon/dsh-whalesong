/**
 * 鱼的记忆 · 人设解析
 *
 * 纯确定性：只做切行、认标题、按词表归类。不调模型、不联网，
 * 同一份输入永远得到同一份结构化结果（可测）。
 */
import { sha256Hex } from './store.js'

/** 标题 → 目标字段。一个标题只影响它下面的行。 */
const HEADING_ROUTES = [
  { re: /(我是谁|身份|外貌|长相|名字|背景|来历)/, to: 'identity' },
  { re: /(底色|性格|脾气|性子)/, to: 'traits' },
  { re: /(人味|日常|状态|习惯)/, to: 'behavior' },
  { re: /(说话|语气|口头禅|聊天)/, to: 'speech' },
  { re: /(主人|对我最重要|在乎)/, to: 'values' },
  { re: /(边界|底线|禁止|红线)/, to: 'boundaries' },
  { re: /(喜欢|偏好|爱好|爱看|爱吃)/, to: 'cognition' },
]

/** 单行线索 → 字段。顺序即优先级，先命中先归类。 */
const LINE_CUES = [
  { to: 'boundaries', re: /(底线|禁止|不许|不允许|不能|别做|红线|不替|不帮)/ },
  { to: 'values', re: /(价值观|在意|看重|坚持|原则|尊重|最重要|认主|底线)/ },
  { to: 'speech', re: /(说话|语气|句尾|标点|口头禅|字数|一次回|@ 人|错字|简称)/ },
  { to: 'decisions', re: /(决策|判断|决定|选择|不顺着|会拒绝|不为了|不讨好|不抬杠|先听)/ },
  { to: 'emotions', re: /(情绪|生气|不爽|害羞|开心|难过|低落|嘴硬|傲娇|憋不住|冷一会儿)/ },
  { to: 'cognition', re: /(觉得自己|发现自己|记得|习惯先|偏爱|关注|思考|认知|先查|先备份)/ },
  { to: 'traits', re: /(有性子|抽象|可爱|毒舌|逗人|话多|安静|皮|碎|认真|主见|小脾气)/ },
  { to: 'behavior', re: /(会说|会突然|会挑|会拒绝|会记错|不完美|主动|敷衍|懒得|刚睡醒|在吃饭)/ },
  { to: 'identity', re: /(我叫|我是|岁|大学生|群友|住在|头|发|眼睛|皮肤|包|玩偶)/ },
]

const STOPWORDS = new Set([
  '的', '了', '是', '我', '他', '她', '它', '和', '与', '在', '有', '就', '也', '都', '不', '很',
  '会', '把', '被', '这', '那', '一个', '什么', '不是', '而且', '但是', '因为', '所以', '如果',
])

function cleanLine(line) {
  return line
    .replace(/^\s*[-*+]\s+/, '')
    .replace(/^\s*\d+[.)、]\s+/, '')
    .replace(/^\s*>\s*/, '')
    .replace(/\*\*/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

function isHeading(line) {
  return /^\s*#{1,6}\s+/.test(line)
}

/** 常见小节标题，长得再像名字也不能当名字用。 */
const SECTION_WORDS = new Set([
  '我是谁', '我是谁？', '身份', '身份认知', '外貌', '长相', '底色', '人味', '说话', '语气',
  '主人', '边界', '底线', '红线', '性格', '性格特征', '背景', '背景经历', '喜好', '偏好',
  '状态', '习惯', '日常', '来历', '设定', '简介', '概述', '总览', '开场', '人设', '角色',
])

/**
 * 从标题里猜名字：老卡片的标题常常就是名字。
 *   「# 角色卡：小鲸鱼」       → 小鲸鱼
 *   「# 岚岚的前半生（封存）」  → 岚岚
 *   「# 阿叉」                 → 阿叉
 *   「# 我是谁」               → （空，这是小节标题）
 * 猜不到就返回空串（宁可不填，也别填错）。
 */
export function nameFromHeading(heading) {
  const text = String(heading ?? '')
    .replace(/^#+\s*/, '')
    .trim()
  if (!text) return ''
  const card = /角色卡[：:]\s*([^\s，。、；：:,;]{1,16})/.exec(text)
  if (card) return card[1]
  const possessive = /^(.{1,12}?)的(?:前半生|后半生|自述|档案|人设|角色卡|故事)/.exec(text)
  if (possessive) return possessive[1]
  if (SECTION_WORDS.has(text)) return ''
  if (!/^[\u4e00-\u9fa5A-Za-z0-9]{2,8}$/.test(text)) return ''
  if (/^(我|你|他|她|它|这|那|一|有|在|是|被|把|不|会|要|能)/.test(text)) return ''
  return text
}

/**
 * 从人设里读「自传年龄」：旧 self-core 的投影里会是「自传年龄：第 3 岁」。
 * 这跟人设里的生理年龄（「我叫岚岚，21 岁」）是两回事，别混。
 */
export function parseGrowthAge(raw) {
  const match = /自传年龄[：:]?\s*第?\s*(\d{1,3})\s*岁/.exec(String(raw ?? ''))
  if (!match) return null
  const value = Number(match[1])
  return Number.isFinite(value) && value >= 0 ? value : null
}

/** 这些行里出现的「N 岁」不是人设年龄，是旧插件自己的统计字段。 */
const NOT_PERSONA_AGE = /(自传年龄|累计活跃|生成时间|封存时间)/

function headingText(line) {
  return cleanLine(line.replace(/^\s*#{1,6}\s+/, ''))
}

/** 短标签：取前 12 个字，去标点，作为卡片里的 key（不稳定也无妨，展示用）。 */
function labelOf(text) {
  const head = text.split(/[，。；！？：、,.!?;:]/)[0] ?? text
  return head.slice(0, 12) || text.slice(0, 12)
}

function keywordsOf(text) {
  const hits = []
  const latin = text.match(/[A-Za-z][A-Za-z0-9_]{1,20}/g) ?? []
  for (const word of latin) hits.push(word.toLowerCase())
  const cjk = text.match(/[\u4e00-\u9fa5]{2,4}/g) ?? []
  for (const word of cjk) {
    if (STOPWORDS.has(word)) continue
    hits.push(word)
  }
  return Array.from(new Set(hits)).slice(0, 12)
}

function push(bucket, key, text, extra = {}) {
  bucket[key].push({ key: labelOf(text), text, ...extra })
}

/**
 * 解析人设文本。
 * @param {string} raw 用户输入的人设原文
 * @param {string} now ISO 时间
 */
/**
 * 「标签：」独占一行、值在下一行的人设很多（旧角色卡就是这种）。
 * 这里把这种两行合成一行，否则会生成一堆只有标签的空记忆，
 * 而且真名字/年龄永远抽不出来（比如「你的名字：\n岚岚」）。
 */
export function mergeLabelLines(lines) {
  const out = []
  for (let index = 0; index < lines.length; index += 1) {
    const rawLine = lines[index]
    if (!rawLine.trim() || isHeading(rawLine)) {
      out.push(rawLine)
      continue
    }
    const line = cleanLine(rawLine)
    const label = /^([^：:]{1,16})[：:]\s*$/.exec(line)
    if (!label) {
      out.push(rawLine)
      continue
    }
    let next = index + 1
    while (next < lines.length && !lines[next].trim()) next += 1
    if (next >= lines.length || isHeading(lines[next])) {
      out.push(rawLine)
      continue
    }
    out.push(`${label[1]}：${cleanLine(lines[next])}`)
    index = next
  }
  return out
}

export function parsePersona(raw, now) {
  const text = String(raw ?? '')
  const buckets = {
    identity: [],
    values: [],
    cognition: [],
    behavior: [],
    traits: [],
    speech: [],
    emotions: [],
    decisions: [],
    boundaries: [],
  }
  const lines = mergeLabelLines(text.split(/\r?\n/))
  let route = null
  let name = ''
  let age = ''
  let role = ''

  for (const rawLine of lines) {
    if (!rawLine.trim()) continue
    if (isHeading(rawLine)) {
      const heading = headingText(rawLine)
      if (!name && !age) {
        const guessed = nameFromHeading(heading)
        if (guessed) name = guessed
      }
      route = HEADING_ROUTES.find((entry) => entry.re.test(heading))?.to ?? null
      continue
    }
    const line = cleanLine(rawLine)
    if (!line) continue

    // 1) 「你的名字：岚岚」「你的年龄：21」这种显式字段最可信
    const kvName = /名字[：:]\s*([\u4e00-\u9fa5A-Za-z0-9]{1,16})/.exec(line)
    if (kvName && !name) name = kvName[1]
    const kvAge = /年龄[：:]\s*(\d{1,3})/.exec(line)
    if (kvAge && !age) age = kvAge[1]
    // 职业/身份写明了就用写明的，不要求命中关键词表
    if (!role) {
      const kvRole = /(?:职业|身份)[：:]\s*([\u4e00-\u9fa5A-Za-z0-9]{1,12})/.exec(line)
      if (kvRole) role = kvRole[1]
    }

    // 2) 「我叫 X」；「我是 X」只认短且不像谓语的（别把「我是一条没有梦想的咸鱼」当名字）
    if (!name) {
      const said = /我(?:叫|的名字是)\s*([\u4e00-\u9fa5A-Za-z0-9]{1,12})/.exec(line)
      if (said) name = said[1]
      else {
        const pred = /我是\s*([\u4e00-\u9fa5A-Za-z0-9]{1,6})/.exec(line)
        if (pred && !/^(一|个|那|这|我|你|他|她|它|谁|什|不|没|群|普)/.test(pred[1])) name = pred[1]
      }
    }
    const ageHit = /(\d{1,3})\s*岁/.exec(line)
    if (ageHit && !age && !NOT_PERSONA_AGE.test(line)) age = ageHit[1]
    if (!role) {
      const roleHit = /(大学生|研究生|高中生|上班族|程序员|设计师|群友|社畜|自由职业)/.exec(line)
      if (roleHit) role = roleHit[1]
    }

    const cue = LINE_CUES.find((entry) => entry.re.test(line))
    const target = cue?.to ?? route ?? 'identity'
    push(buckets, target, line)
    // 一行同时落到标题段和线索段，让卡片更厚一点；去重在 buildPersonaCard 里做。
    if (cue && route && cue.to !== route) push(buckets, route, line)
  }

  // 人设里的「说话」段没有明确线索时，给交流习惯兜底。
  if (buckets.speech.length === 0 && buckets.behavior.length > 0) {
    buckets.speech.push({
      key: '默认语气',
      text: '按人设底色说话，不额外加客服腔。',
    })
  }

  const keywordPool = new Set()
  for (const list of Object.values(buckets)) {
    for (const item of list) for (const word of keywordsOf(item.text)) keywordPool.add(word)
  }

  const counts = Object.fromEntries(Object.entries(buckets).map(([key, list]) => [key, list.length]))

  return {
    schema: 'fish-memory/persona@1',
    raw: text,
    rawChars: text.length,
    sourceHash: sha256Hex(text),
    parsedAt: now,
    name,
    age,
    // 旧插件的「自传年龄」（每累计活跃 12 小时 +1），用来接着长，不是人设生理年龄
    growthAge: parseGrowthAge(text),
    role,
    counts,
    keywords: Array.from(keywordPool).slice(0, 40),
    sections: buckets,
  }
}

/** 人设是否够格生成卡片：要有内容、且至少命中一个字段。 */
export function personaUsable(profile) {
  if (!profile || typeof profile !== 'object') return false
  const total = Object.values(profile.counts ?? {}).reduce((sum, n) => sum + Number(n || 0), 0)
  return Boolean(profile.raw && profile.raw.trim()) && total > 0
}

/** 一句话摘要，给页面和提示词用。 */
export function personaSummary(profile) {
  if (!profile) return ''
  const bits = []
  if (profile.name) bits.push(`名字：${profile.name}`)
  if (profile.age) bits.push(`年龄：${profile.age}`)
  if (profile.role) bits.push(`身份：${profile.role}`)
  if (bits.length === 0) bits.push(`人设 ${profile.rawChars} 字，${Object.values(profile.counts ?? {}).reduce((a, b) => a + b, 0)} 条线索`)
  return bits.join(' · ')
}
