/**
 * 鱼的记忆 · 人设解析
 *
 * 人设是自由文本，不能靠模型猜：这里只做切行、认标题、认显式字段。
 * 同一份人设永远得到同一份结构（重跑不漂），解析不出来宁可空着也不乱填——
 * 名字填错的代价比没名字大得多。
 */
import { sha256Hex } from './store.js'

/** 旧插件写进人设里的统计行，里面的「N 岁」不是生理年龄。 */
const NOT_PERSONA_AGE = /(自传年龄|累计活跃|生成时间|封存时间)/

/** 标题 → 落到哪一段。一个标题只影响它下面的行。 */
const HEADING_ROUTES = [
  { re: /(我是谁|身份|名字|姓名|外貌|长相|样子|形象|背景|来历|简介|概述|总览|设定|人设|角色|自述|关于我|关于|介绍|概况|档案|自画像|资料)/, key: 'identity' },
  { re: /(价值观|在意|看重|坚持|原则|尊重|最重要|在乎|主人|认主|喜好|偏好|爱好)/, key: 'values' },
  { re: /(边界|底线|红线|禁止|不做|不许)/, key: 'boundaries' },
  { re: /(底色|性格|脾气|性子|特质)/, key: 'traits' },
  { re: /(人味|日常|习惯|状态|生活)/, key: 'behavior' },
  { re: /(说话|语气|口头禅|聊天|交流|句尾|标点)/, key: 'speech' },
  { re: /(认知|想法|判断|思考|觉得)/, key: 'cognition' },
  { re: /(情绪|生气|开心|难过|害羞|低落)/, key: 'emotions' },
  { re: /(决策|决定|选择|做事)/, key: 'decisions' },
]

/**
 * 单行线索 → 字段。顺序就是优先级：先命中先归类。
 * 优先级刻意把「不许/不替」放最前，边界句常常同时像价值句。
 */
const LINE_CUES = [
  { key: 'boundaries', re: /(底线|禁止|不许|不允许|不能做|红线|不替|不帮|不撒谎|不碰)/ },
  { key: 'values', re: /(在意|看重|坚持|原则|尊重|最重要|认主|在乎|价值)/ },
  { key: 'speech', re: /(说话|语气|句尾|标点|口头禅|一句|一次回|少用|常用|感叹号|字数)/ },
  { key: 'decisions', re: /(决策|判断|决定|选择|不顺着|会拒绝|不为了|不讨好|不抬杠|先听)/ },
  { key: 'emotions', re: /(情绪|生气|不爽|害羞|开心|难过|低落|嘴硬|傲娇|憋不住)/ },
  { key: 'cognition', re: /(觉得自己|发现了|记得|习惯先|偏爱|关注|思考|认知|先查|先备份)/ },
  { key: 'traits', re: /(有主见|抽象|可爱|毒舌|逗人|话多|安静|皮|认真|主见|小脾气|温柔|冷淡)/ },
  { key: 'behavior', re: /(会说|会突然|会挑|会拒绝|会记错|不完美|主动|敷衍|懒得|刚睡醒|在吃饭|习惯)/ },
  { key: 'identity', re: /(我叫|我是|岁|大学生|研究生|上班族|程序员|住在|头发|眼睛|皮肤)/ },
]

/** 这些标题只是分段名字，长得再像名字也不能当名字用。 */
const SECTION_WORDS = new Set([
  '我是谁', '我是谁？', '身份', '身份认知', '身份设定', '名字', '姓名', '外貌', '长相', '样子',
  '底色', '性格', '性格特征', '脾气', '性子', '人味', '说话', '语气', '口头禅', '聊天',
  '主人', '边界', '底线', '红线', '背景', '背景经历', '经历', '喜好', '偏好', '爱好',
  '状态', '习惯', '日常', '生活', '来历', '设定', '简介', '概述', '总览', '开场', '人设',
  '角色', '角色卡', '自述', '情绪', '决策', '认知', '想法', '规则', '注意', '备注',
])

/** 「我是 X」里，X 如果像谓语或代词，就不是名字。 */
const PREDICATE = /[是在没有会想要觉感被把让给]/
const NAME_STOP_START = /^(?:我|你|他|她|它|这|那|一|个|有|在|是|被|把|不|没|会|要|能|谁|什|啥|怎么|哪)/
const NAME_STOP_WORDS = new Set(['谁', '什么', '啥', '怎么', '哪', '一个', '这个', '那个', '他', '她', '它', '我', '你', '大家', '人'])
const ROLE_WORDS = /^(?:大学生|研究生|高中生|初中生|小学生|上班族|程序员|设计师|老师|医生|律师|工程师|自由职业|社畜|群友)$/

/** 去掉行首的列表符号、引用符，保留正文；标题行不走这里。 */
function cleanLine(raw) {
  return String(raw ?? '')
    .replace(/^\s*[-*+]\s+/, '')
    .replace(/^\s*\d+[.)、]\s+/, '')
    .replace(/^\s*>\s?/, '')
    .replace(/\*\*/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

function isHeading(line) {
  return /^\s*#{1,6}\s+/.test(String(line ?? ''))
}

function headingText(line) {
  return cleanLine(String(line ?? '').replace(/^\s*#{1,6}\s+/, ''))
}

/** 「标签：」独占一行、后面没有值。这种行留在 sections 里当原文，不进事实数组。 */
function isLabelOnly(line) {
  return /^[^：:]{1,16}[：:]\s*$/.test(String(line ?? '').trim())
}

function cleanCandidate(value, max) {
  const body = String(value ?? '')
    .replace(/^[\s「『“"'《]+|[\s」』”"'》，。、；：,;!?！？]+$/g, '')
    .trim()
  if (!body) return ''
  return body.slice(0, max)
}

function uniq(list) {
  const seen = new Set()
  const out = []
  for (const item of list ?? []) {
    const text = String(item ?? '').trim()
    if (!text || seen.has(text)) continue
    seen.add(text)
    out.push(text)
  }
  return out
}

function routeTitle(title) {
  const text = String(title ?? '')
  const hit = HEADING_ROUTES.find((entry) => entry.re.test(text))
  return hit ? hit.key : 'notes'
}

/**
 * 「标签：」独占一行、值在下一行的人设很多（旧角色卡就是这种）。
 * 不合并的话会生成一堆只有标签的空记忆，而且名字/年龄永远抽不出来。
 * 后面紧跟标题时不合并——标题不是值。
 */
function mergeLabelLines(lines) {
  const out = []
  for (let index = 0; index < lines.length; index += 1) {
    const raw = lines[index]
    if (!String(raw).trim() || isHeading(raw)) {
      out.push(raw)
      continue
    }
    const line = cleanLine(raw)
    const label = /^([^：:]{1,16})[：:]\s*$/.exec(line)
    if (!label) {
      out.push(raw)
      continue
    }
    let next = index + 1
    while (next < lines.length && !String(lines[next]).trim()) next += 1
    if (next >= lines.length || isHeading(lines[next])) {
      out.push(raw)
      continue
    }
    const value = cleanLine(lines[next])
    // 下一行也是「标签：」时说明这一段是空字段，不硬拼
    if (!value || isLabelOnly(value)) {
      out.push(raw)
      continue
    }
    const labelName = label[1].trim()
    if (!labelName) {
      out.push(raw)
      continue
    }
    out.push(`${labelName}：${value}`)
    index = next
  }
  return out
}

/**
 * 从标题里猜名字：老卡片的标题常常就是名字。
 *   「# 角色卡：小鲸鱼」      → 小鲸鱼
 *   「# 岚岚的前半生（封存）」 → 岚岚
 *   「# 阿叉」                → 阿叉
 *   「# 我是谁」              → null（这是小节标题）
 * 猜不到就返回 null，宁可不填。
 */
export function nameFromHeading(text) {
  const body = String(text ?? '')
    .replace(/^\s*#{1,6}\s*/, '')
    .replace(/\*\*/g, '')
    .trim()
  if (!body) return null

  const card = /角色卡[：:]\s*([^\s，。、；：,;!?！？]{1,16})/.exec(body)
  if (card) return cleanCandidate(card[1], 16) || null

  const possessive = /^(.{1,12}?)的(?:前半生|后半生|自述|档案|人设|角色卡|故事|一生)/.exec(body)
  if (possessive) {
    const guess = cleanCandidate(possessive[1], 12)
    if (guess && !NAME_STOP_START.test(guess)) return guess
  }

  const plain = body.replace(/[？?！!。.\s]+$/g, '').trim()
  if (SECTION_WORDS.has(plain)) return null
  if (!/^[\u4e00-\u9fa5A-Za-z0-9]{2,8}$/.test(plain)) return null
  if (NAME_STOP_START.test(plain)) return null
  return plain
}

/** 中文数字 1–99；「二十」「十四」「二十三」都要能认。 */
function chineseNumber(raw) {
  const digit = { 零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 }
  const body = String(raw ?? '').trim()
  if (!body) return 0
  if (body === '十') return 10
  if (body.includes('十')) {
    const [tensRaw, onesRaw] = body.split('十')
    const tens = tensRaw ? (digit[tensRaw] ?? 0) : 1
    const ones = onesRaw ? (digit[onesRaw] ?? 0) : 0
    return tens * 10 + ones
  }
  if (body.length === 1) return digit[body] ?? 0
  const numeric = Number(body)
  return Number.isFinite(numeric) ? numeric : 0
}

/**
 * 从说话段里抠句长：「一句约 20 字」「二十个字上下」「十四个字」。
 * 抠不到就用 20——这是人设卡上的展示值，不参与判定。
 */
function inferSentenceLength(text, fallback = 20) {
  const source = String(text ?? '')
  let hit = /(\d{1,3})\s*个字/.exec(source)
  if (hit) return Math.max(1, Math.min(200, Number(hit[1])))
  hit = /([一二两三四五六七八九十]{1,3})\s*个字/.exec(source)
  if (hit) {
    const value = chineseNumber(hit[1])
    if (value > 0) return Math.max(1, Math.min(200, value))
  }
  hit = /(\d{1,3})\s*字/.exec(source)
  if (hit) return Math.max(1, Math.min(200, Number(hit[1])))
  hit = /([一二两三四五六七八九十]{1,3})\s*字/.exec(source)
  if (hit) {
    const value = chineseNumber(hit[1])
    if (value > 0) return Math.max(1, Math.min(200, value))
  }
  return fallback
}

function punctuationOf(text) {
  const source = String(text ?? '')
  if (/少用感叹号|不用感叹号|不带感叹号/.test(source)) return '少用感叹号，句尾常常不带标点'
  if (/感叹号/.test(source)) return '偶尔用感叹号'
  if (/不带标点|少用标点|句尾/.test(source)) return '句尾常常不带标点'
  return '不刻意堆标点'
}

function catchphrasesOf(text) {
  const out = []
  const source = String(text ?? '')
  for (const match of source.matchAll(/[「『“"《]([^」』”"》]{1,12})[」』”"》]/g)) out.push(match[1].trim())
  return uniq(out).slice(0, 12)
}

function buildSpeech(lines) {
  const rows = uniq(lines)
  const text = rows.join('\n')
  return {
    style: (rows[0] ?? '').slice(0, 80),
    sentenceLength: inferSentenceLength(text, 20),
    punctuation: punctuationOf(text),
    catchphrases: catchphrasesOf(text),
    rules: rows.slice(1, 5),
  }
}

/**
 * 解析人设文本。
 * @param {string} raw 人设原文
 * @param {number|Date|string} now 保留给调用方对齐时间；解析结果本身与时间无关
 * @returns {object} name/age/role/values/boundaries/behavior/traits/speech/sections/identity/rawChars/sourceHash
 */
export function parsePersona(raw, now) {
  const text = String(raw ?? '')
  const sourceLines = mergeLabelLines(text.split(/\r?\n/))
  const sections = []
  let current = null

  const buckets = {
    identity: [],
    values: [],
    boundaries: [],
    behavior: [],
    traits: [],
    speech: [],
    cognition: [],
    emotions: [],
    decisions: [],
    notes: [],
  }

  const nameCandidates = []
  const headingNames = []
  let age = ''
  let role = ''

  for (const rawLine of sourceLines) {
    if (!String(rawLine).trim()) continue

    if (isHeading(rawLine)) {
      const title = headingText(rawLine)
      current = { key: routeTitle(title), title, lines: [] }
      sections.push(current)
      const guessed = nameFromHeading(title)
      if (guessed) headingNames.push(guessed)
      continue
    }

    const line = cleanLine(rawLine)
    if (!line) continue
    if (!current) {
      // 没有小标题的纯人设：开一个无标题的段，行仍然按线索归类
      current = { key: 'notes', title: '', lines: [] }
      sections.push(current)
    }
    current.lines.push(line)

    // 1) 显式字段最可信：「你的名字：岚岚」「你的年龄：21」「职业：大学生」
    let explicit = false
    const kvName = /(?:你的名字|你的姓名|名字|姓名|叫作)[：:]\s*([^\s，。、；：,;!?！？]{1,16})/.exec(line)
    if (kvName) {
      const value = cleanCandidate(kvName[1], 16)
      if (value) nameCandidates.push({ value, rank: 1 })
      explicit = true
    }
    const kvAge = /(?:你的年龄|年龄)[：:]\s*(\d{1,3})/.exec(line)
    if (kvAge && !NOT_PERSONA_AGE.test(line)) {
      age = kvAge[1]
      explicit = true
    }
    const kvRole = /(?:你的职业|你的身份|职业|身份)[：:]\s*([^\s，。、；：,;!?！？]{1,16})/.exec(line)
    if (kvRole) {
      role = cleanCandidate(kvRole[1], 16)
      explicit = true
    }
    if (explicit) buckets.identity.push(line)

    // 2) 「我叫 X」认；「我是 X」只在 X 短且不像谓语时认。
    //    「我是一条没有梦想的咸鱼」里的「没有」就是谓语，不能当名字。
    if (!kvName) {
      const said = /我叫[：:]?\s*([^\s，。、；：,;!?！？]{1,12})/.exec(line)
      if (said) {
        const value = cleanCandidate(said[1], 12)
        if (value) nameCandidates.push({ value, rank: 2 })
      } else {
        const pred = /我是[：:]?\s*([^\s，。、；：,;!?！？]{1,12})/.exec(line)
        if (pred) {
          const value = cleanCandidate(pred[1], 12)
          const shortEnough = value.length > 0 && value.length <= 12
          const noPredicate = !PREDICATE.test(value)
          const notStop = !NAME_STOP_WORDS.has(value) && !NAME_STOP_START.test(value)
          const notRole = !ROLE_WORDS.test(value) && !/^\d+$/.test(value)
          if (shortEnough && noPredicate && notStop && notRole) nameCandidates.push({ value, rank: 3 })
        }
      }
    }

    // 3) 「21 岁」；统计行里的岁数不算
    if (!age && !NOT_PERSONA_AGE.test(line)) {
      const ageHit = /(\d{1,3})\s*岁/.exec(line)
      if (ageHit) age = ageHit[1]
    }

    // 4) 自由文本里的常见职业词兜底；显式 KV 永远优先
    if (!role) {
      const roleHit = /(大学生|研究生|高中生|初中生|小学生|上班族|程序员|设计师|群友|社畜|自由职业|老师|医生|律师|工程师)/.exec(line)
      if (roleHit) role = roleHit[1]
    }

    // 5) 归类：小节标题给一个路由，单行线索再给一个路由；两边都收，
    //    这样「主人」段里的边界句不会丢，身份段里的喜好也不会只剩一处。
    const routeKey = buckets[current.key] ? current.key : 'notes'
    buckets[routeKey].push(line)
    const cue = LINE_CUES.find((entry) => entry.re.test(line))
    if (cue && cue.key !== routeKey) buckets[cue.key].push(line)
  }

  // 名字按可信度取：显式 KV > 我叫 > 我是 > 标题。正文永远压过标题。
  let name = ''
  for (const rank of [1, 2, 3]) {
    const hit = nameCandidates.find((item) => item.rank === rank && item.value)
    if (hit) {
      name = hit.value
      break
    }
  }
  if (!name && headingNames.length > 0) name = headingNames[0]

  const values = uniq(buckets.values).filter((line) => !isLabelOnly(line))
  const boundaries = uniq(buckets.boundaries).filter((line) => !isLabelOnly(line))
  const behavior = uniq(buckets.behavior).filter((line) => !isLabelOnly(line))
  const traits = uniq(buckets.traits).filter((line) => !isLabelOnly(line))
  const identity = uniq(buckets.identity).filter((line) => !isLabelOnly(line))

  return {
    name,
    age,
    role,
    values,
    boundaries,
    behavior,
    traits,
    speech: buildSpeech(buckets.speech),
    sections,
    identity,
    rawChars: text.length,
    sourceHash: sha256Hex(text),
  }
}

/** 人设够不够格建卡：原文有内容，且至少解析出一句身份/价值（名字、年龄、职业也算身份）。 */
export function personaUsable(profile) {
  if (!profile || typeof profile !== 'object') return false
  if (!(Number(profile.rawChars) > 0)) return false
  const identity = Array.isArray(profile.identity) ? profile.identity.length : 0
  const values = Array.isArray(profile.values) ? profile.values.length : 0
  if (identity + values > 0) return true
  return Boolean(profile.name || profile.age || profile.role)
}

/** 一句话摘要：名字 + 年龄 + 职业，给页面和提示词用。 */
export function personaSummary(profile) {
  if (!profile || typeof profile !== 'object') return ''
  const bits = []
  if (profile.name) bits.push(String(profile.name))
  if (profile.age) bits.push(`${profile.age} 岁`)
  if (profile.role) bits.push(String(profile.role))
  if (bits.length > 0) return bits.join('，')
  return profile.rawChars ? `人设 ${profile.rawChars} 字` : ''
}
