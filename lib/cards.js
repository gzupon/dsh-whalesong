/**
 * 鱼的记忆 · 三张卡片的正文
 *
 * 这里只产出 payload（不含版本/封条，封存归 seal 模块）。
 * 所有判定都是确定性的：同一份人设、同一套记忆，重算一遍结果一模一样。
 * 卡片要能被逐字追溯，所以宁可少写一条，也不写没根据的话。
 */
import { randomBytes } from 'node:crypto'

export const SUBSTRATE_DIMS = ['curiosity', 'caution', 'warmth', 'independence', 'playfulness', 'persistence']

export const SUBSTRATE_LABEL = {
  curiosity: '好奇',
  caution: '戒备',
  warmth: '温软',
  independence: '主见',
  playfulness: '跳脱',
  persistence: '较真',
}

/** 清晰度档位（§2）：<7 天 100 / <14 天 80 / <30 天 55 / <90 天 30 / <180 天 12 / 其余 0。 */
export const DECAY_TIERS = [
  { maxAgeDays: 7, clarity: 100, stage: '鲜明' },
  { maxAgeDays: 14, clarity: 80, stage: '清楚' },
  { maxAgeDays: 30, clarity: 55, stage: '发糊' },
  { maxAgeDays: 90, clarity: 30, stage: '记不清' },
  { maxAgeDays: 180, clarity: 12, stage: '只剩一点' },
  { maxAgeDays: Infinity, clarity: 0, stage: '忘了' },
]

const DAY_MS = 24 * 60 * 60 * 1000

/** 基质初值：不取 50 是因为「全 50」等于没有性格；再按人设里的线索往上抬。 */
const SUBSTRATE_BASE = {
  curiosity: 50,
  caution: 46,
  warmth: 56,
  independence: 50,
  playfulness: 44,
  persistence: 50,
}

const SUBSTRATE_CUES = [
  { dim: 'curiosity', re: /(好奇|想弄明白|研究|探索|为什么|查资料)/, by: 4 },
  { dim: 'caution', re: /(小心|谨慎|备份|边界|底线|风险|危险|别碰)/, by: 4 },
  { dim: 'warmth', re: /(温柔|软|陪|抱|哄|关心|主人|在乎|谢谢|喜欢)/, by: 4 },
  { dim: 'independence', re: /(有主见|不讨好|拒绝|不同意|自己的主意|独立|不顺着)/, by: 4 },
  { dim: 'playfulness', re: /(逗|笑|梗|抽象|皮|胡说|玩)/, by: 4 },
  { dim: 'persistence', re: /(认真|较真|坚持|不放弃|耐心|继续)/, by: 4 },
]

/** 对话里出现这些词时，基质单次最多动 ±2。 */
const SUBSTRATE_BUMP_CUES = [
  { dim: 'curiosity', re: /(好奇|想弄明白|研究|探索|问为什么)/, by: 2 },
  { dim: 'curiosity', re: /(没兴趣|懒得|无所谓)/, by: -2 },
  { dim: 'caution', re: /(小心|谨慎|风险|备份|边界|别碰|危险)/, by: 2 },
  { dim: 'caution', re: /(冒险|莽|冲动)/, by: -2 },
  { dim: 'warmth', re: /(温柔|软|陪|抱|哄|关心|主人|谢谢|喜欢)/, by: 2 },
  { dim: 'warmth', re: /(冷淡|烦|滚|闭嘴)/, by: -2 },
  { dim: 'independence', re: /(有主见|不讨好|拒绝|不同意|自己的主意|独立)/, by: 2 },
  { dim: 'independence', re: /(顺从|讨好|随大流)/, by: -2 },
  { dim: 'playfulness', re: /(逗|笑|梗|抽象|皮|胡说|玩)/, by: 2 },
  { dim: 'playfulness', re: /(正经|严肃|无聊)/, by: -2 },
  { dim: 'persistence', re: /(认真|较真|坚持|不放弃|耐心|继续)/, by: 2 },
  { dim: 'persistence', re: /(放弃|算了|摆烂)/, by: -2 },
]

const DIM_CUES = [
  { dim: 'curiosity', re: /(好奇|爱问|研究|探索|想弄明白)/ },
  { dim: 'caution', re: /(小心|谨慎|戒备|防备|边界|审慎)/ },
  { dim: 'warmth', re: /(温柔|软|暖|哄|关心|陪|体贴)/ },
  { dim: 'independence', re: /(主见|独立|拒绝|不讨好|自己拿主意|不顺着)/ },
  { dim: 'playfulness', re: /(逗|皮|跳脱|梗|笑|抽象|好玩)/ },
  { dim: 'persistence', re: /(认真|较真|坚持|耐心|不放弃|死磕)/ },
]

const DEFAULT_EMOTIONS = [
  { key: '被夸', trigger: '被夸', dims: ['playfulness', 'warmth'], response: '嘴上不承认，心里得意' },
  { key: '被怼', trigger: '被怼', dims: ['independence', 'caution'], response: '当场还嘴，不记仇' },
  { key: '被逗笑', trigger: '被逗', dims: ['playfulness'], response: '笑出来还带一句调侃' },
  { key: '认真求助', trigger: '对方认真求助或情绪低落', dims: ['warmth'], response: '收起玩笑，简短认真说' },
  { key: '被戳穿', trigger: '被戳穿关心', dims: ['caution', 'warmth'], response: '嘴硬一句，很快破功' },
  { key: '做错事', trigger: '自己搞错', dims: ['persistence'], response: '别扭地认，不硬撑' },
]

// ------------------------------------------------------------------ 小工具

function toMs(value) {
  if (value instanceof Date) return value.getTime()
  if (typeof value === 'number') return Number.isFinite(value) ? value : NaN
  if (typeof value === 'string') {
    const parsed = Date.parse(value)
    return Number.isFinite(parsed) ? parsed : NaN
  }
  return NaN
}

function isoOf(now = Date.now()) {
  const ms = toMs(now)
  return new Date(Number.isFinite(ms) ? ms : Date.now()).toISOString()
}

function ageDaysOf(at, now = Date.now()) {
  const atMs = toMs(at)
  const nowMs = toMs(now)
  if (!Number.isFinite(atMs) || !Number.isFinite(nowMs)) return 0
  return Math.max(0, (nowMs - atMs) / DAY_MS)
}

function finiteNumber(value, fallback) {
  const num = Number(value)
  return Number.isFinite(num) ? num : fallback
}

function positiveNumber(value, fallback) {
  const num = Number(value)
  return Number.isFinite(num) && num > 0 ? num : fallback
}

function clampInt(value, min, max, fallback = min) {
  const num = Number(value)
  if (!Number.isFinite(num)) return fallback
  return Math.max(min, Math.min(max, Math.round(num)))
}

function uniqStrings(list) {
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

function labelOf(text, max = 12) {
  const body = String(text ?? '').trim()
  if (!body) return ''
  const head = body.split(/[，。；！？：、,.!?;:]/)[0] ?? body
  return (head.trim() || body).slice(0, max)
}

function isLabelOnly(text) {
  return /^[^：:]{1,16}[：:]\s*$/.test(String(text ?? '').trim())
}

function textOf(value) {
  if (typeof value === 'string') return value
  if (value && typeof value.text === 'string') return value.text
  return String(value ?? '')
}

function sectionLines(profile, key) {
  const out = []
  for (const section of Array.isArray(profile?.sections) ? profile.sections : []) {
    if (section?.key !== key) continue
    for (const line of Array.isArray(section.lines) ? section.lines : []) out.push(String(line))
  }
  return out
}

/** 顶层数组优先；手工拼的 profile 没有数组时退回 sections，保证卡片仍有内容。 */
function linesOf(profile, field) {
  const direct = profile?.[field]
  if (Array.isArray(direct) && direct.length > 0) return direct.map(textOf).filter(Boolean)
  return sectionLines(profile, field)
}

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

function inferLength(text, fallback = 20) {
  const source = String(text ?? '')
  if (!source) return fallback
  let hit = /(\d{1,3})\s*个字/.exec(source)
  if (hit) return clampInt(hit[1], 1, 200, fallback)
  hit = /([一二两三四五六七八九十]{1,3})\s*个字/.exec(source)
  if (hit) {
    const value = chineseNumber(hit[1])
    if (value > 0) return clampInt(value, 1, 200, fallback)
  }
  hit = /(\d{1,3})\s*字/.exec(source)
  if (hit) return clampInt(hit[1], 1, 200, fallback)
  hit = /([一二两三四五六七八九十]{1,3})\s*字/.exec(source)
  if (hit) {
    const value = chineseNumber(hit[1])
    if (value > 0) return clampInt(value, 1, 200, fallback)
  }
  return fallback
}

function parseMaxParts(text, fallback = 4) {
  const hit = /最多\s*([一二两三四五六七八九十\d]{1,3})\s*条/.exec(String(text ?? ''))
  if (!hit) return fallback
  const raw = hit[1]
  const value = /\d/.test(raw) ? Number(raw) : chineseNumber(raw)
  return clampInt(value, 1, 6, fallback)
}

function catchphrasesFrom(text) {
  const out = []
  for (const match of String(text ?? '').matchAll(/[「『“"《]([^」』”"》]{1,12})[」』”"》]/g)) out.push(match[1].trim())
  return uniqStrings(out).slice(0, 12)
}

function punctuationFrom(text) {
  const source = String(text ?? '')
  if (/少用感叹号|不用感叹号|不带感叹号/.test(source)) return '少用感叹号，句尾常常不带标点'
  if (/感叹号/.test(source)) return '偶尔用感叹号'
  if (/不带标点|少用标点|句尾/.test(source)) return '句尾常常不带标点'
  return '不刻意堆标点'
}

function dimOf(text) {
  const hit = DIM_CUES.find((entry) => entry.re.test(String(text ?? '')))
  return hit ? hit.dim : null
}

function collectProfileText(profile) {
  const parts = []
  for (const field of ['identity', 'values', 'boundaries', 'behavior', 'traits']) parts.push(...linesOf(profile, field))
  if (profile?.name) parts.push(String(profile.name))
  if (profile?.role) parts.push(String(profile.role))
  for (const section of Array.isArray(profile?.sections) ? profile.sections : []) {
    for (const line of Array.isArray(section.lines) ? section.lines : []) parts.push(String(line))
  }
  return parts.join('\n')
}

/** 人设线索 → 六维初值。人设写得越像某一种性格，那一维的起点越高。 */
function substrateOf(profile) {
  const out = { ...SUBSTRATE_BASE }
  const text = collectProfileText(profile)
  for (const cue of SUBSTRATE_CUES) {
    if (!cue.re.test(text)) continue
    out[cue.dim] = (out[cue.dim] ?? 50) + cue.by
  }
  out.warmth += Math.min(8, linesOf(profile, 'values').length * 2)
  out.caution += Math.min(9, linesOf(profile, 'boundaries').length * 3)
  out.persistence += Math.min(6, linesOf(profile, 'behavior').length * 2)
  for (const dim of SUBSTRATE_DIMS) out[dim] = clampInt(out[dim], 0, 100, 50)
  return out
}

// ------------------------------------------------------------------ 封存卡参数识别

function cardPayload(card) {
  if (!card || typeof card !== 'object') return null
  if (card.payload && typeof card.payload === 'object') return card.payload
  return card
}

function cardVersion(card) {
  const version = Number(card?.version)
  return Number.isInteger(version) && version > 0 ? version : null
}

/** 引擎建卡时给 persona/character 传的是记忆卡 payload——基质和种子从它来。 */
function memorySource(card) {
  const payload = cardPayload(card)
  if (!payload || typeof payload !== 'object') return null
  if (Array.isArray(payload.longTerm) || payload.substrate) return payload
  return null
}

function previousPayload(card, kind) {
  const payload = cardPayload(card)
  if (!payload || typeof payload !== 'object') return null
  if (Array.isArray(payload.longTerm) || payload.substrate) return null
  if (kind === 'persona' && (payload.identity || Array.isArray(payload.values) || Array.isArray(payload.cognition))) {
    return { payload, version: cardVersion(card) }
  }
  if (kind === 'character' && (Array.isArray(payload.traits) || payload.speech || Array.isArray(payload.decisions))) {
    return { payload, version: cardVersion(card) }
  }
  return null
}

function withTotals(payload, memory) {
  return memory?.totals ? { ...payload, totals: memory.totals } : payload
}

function evolutionFor(prev, next, memory) {
  const diff = evolutionOf(prev?.payload ?? null, withTotals(next, memory))
  return {
    fromVersion: prev ? (prev.version ?? diff.fromVersion) : null,
    firstVersion: prev ? finiteNumber(prev.payload?.evolution?.firstVersion, prev.version ?? 1) : 1,
    added: diff.added,
    dropped: diff.dropped,
    observationCount: diff.observationCount,
  }
}

// ------------------------------------------------------------------ 记忆卡

/** 初始长期记忆：身份/价值/边界先钉住，至少 3 条、最多 6 条。 */
function seedMemories(profile, at) {
  const rows = []
  const seen = new Set()
  const add = (text, field) => {
    const body = String(text ?? '').trim()
    if (!body || seen.has(body) || isLabelOnly(body)) return
    seen.add(body)
    rows.push({ text: body, field })
  }

  for (const line of linesOf(profile, 'identity')) add(line, 'identity')
  for (const line of linesOf(profile, 'values')) add(line, 'value')
  for (const line of linesOf(profile, 'boundaries')) add(line, 'boundary')
  for (const line of linesOf(profile, 'behavior')) add(line, 'behavior')
  for (const line of linesOf(profile, 'traits')) add(line, 'trait')

  // 人设太薄时补身份摘要，不硬编无关内容
  const summaryBits = []
  if (profile?.name) summaryBits.push(`我叫${profile.name}`)
  if (profile?.age) summaryBits.push(`我今年${profile.age}岁`)
  if (profile?.role) summaryBits.push(`我是${profile.role}`)
  if (summaryBits.length > 0) add(summaryBits.join('，'), 'identity')

  const fillers = [
    `这份人设还在写，先记住它写的 ${finiteNumber(profile?.rawChars, 0)} 个字。`,
    '我还没把全部的性子写出来，先按现在这条活着。',
    '以后经历的事会慢慢把这张卡填满。',
    `人设里还写着 ${linesOf(profile, 'values').length} 条在意的事。`,
    `人设里还写着 ${linesOf(profile, 'boundaries').length} 条不做的事。`,
  ]
  let fillIndex = 0
  while (rows.length < 3 && fillIndex < fillers.length) {
    add(fillers[fillIndex], 'identity')
    fillIndex += 1
  }

  return rows.slice(0, 6).map((row, index) => ({
    id: `mem-seed-${index + 1}`,
    text: row.text,
    field: row.field,
    key: labelOf(row.text),
    at,
    source: 'persona',
    clarity: 100,
    stage: '鲜明',
    pinned: index < 4,
    archived: false,
    importance: index < 4 ? 3 : 2,
  }))
}

export function makeMemoryCard({ profile, now } = {}) {
  const at = isoOf(now ?? Date.now())
  const longTerm = seedMemories(profile, at)
  return {
    longTerm,
    decay: {
      lastRunAt: at,
      intervalDays: 7,
      archiveAfterDays: 30,
      tiers: DECAY_TIERS.map((tier) => ({ maxAgeDays: tier.maxAgeDays, clarity: tier.clarity, stage: tier.stage })),
    },
    events: [],
    substrate: substrateOf(profile),
    totals: { memories: longTerm.length, events: 0, observations: 0 },
  }
}

// ------------------------------------------------------------------ 人格卡

export function makePersonaCard({ profile, card, now } = {}) {
  const when = now ?? Date.now()
  const createdAt = isoOf(when)
  const memory = memorySource(card)
  const prev = previousPayload(card, 'persona')

  const name = String(profile?.name ?? '')
  const age = profile?.age == null ? '' : String(profile.age)
  const role = String(profile?.role ?? '')
  const summary = [name, age ? `${age} 岁` : '', role].filter(Boolean).join('，') || `人设 ${finiteNumber(profile?.rawChars, 0)} 字`

  // 价值观：位置越靠前越重；人设里没写时退回记忆卡里的价值条目
  const valueTexts = linesOf(profile, 'values')
  const valueFallback = (memory?.longTerm ?? []).filter((row) => row?.field === 'value' && !row?.archived).map((row) => row.text)
  const values = []
  const valueKeys = new Set()
  for (const text of uniqStrings(valueTexts.length > 0 ? valueTexts : valueFallback).slice(0, 12)) {
    const key = labelOf(text)
    if (!key || valueKeys.has(key)) continue
    valueKeys.add(key)
    const index = values.length
    values.push({ key, text, weight: index < 3 ? 3 : index < 6 ? 2 : 1, source: 'persona' })
  }

  // 认知：人设里的「想法」段 + 记忆卡里的观察；都没有时用身份事实当最初判断
  const cognition = []
  const cognitionKeys = new Set()
  const addCognition = (text, kind, at) => {
    const body = String(text ?? '').trim()
    if (!body) return
    const key = labelOf(body)
    if (!key || cognitionKeys.has(key)) return
    cognitionKeys.add(key)
    cognition.push({ key, text: body, kind, at })
  }
  for (const line of sectionLines(profile, 'cognition')) addCognition(line, 'judgment', createdAt)
  const observations = (memory?.longTerm ?? []).filter((row) => !row?.archived && (row?.source === 'revise' || row?.field === 'observation')).slice(-5)
  for (const row of observations) addCognition(row.text, 'reflection', isoOf(row.at ?? when))
  if (cognition.length === 0) {
    for (const line of linesOf(profile, 'identity').slice(0, 3)) addCognition(line, 'judgment', createdAt)
  }

  // 行为：平时会怎么做
  const behavior = []
  const behaviorKeys = new Set()
  for (const text of uniqStrings(linesOf(profile, 'behavior')).slice(0, 12)) {
    const key = labelOf(text)
    if (!key || behaviorKeys.has(key)) continue
    behaviorKeys.add(key)
    behavior.push({ key, text })
  }

  // 身份锚点：名字/年龄/职业 + 身份段前几条 + 记忆卡里钉住的事实
  const anchors = []
  const addAnchor = (text) => {
    const body = String(text ?? '').trim()
    if (!body || anchors.includes(body)) return
    anchors.push(body)
  }
  if (name) addAnchor(`我的名字是${name}`)
  if (age) addAnchor(`我今年${age}岁`)
  if (role) addAnchor(`我是${role}`)
  for (const line of linesOf(profile, 'identity').slice(0, 4)) addAnchor(line)
  for (const row of (memory?.longTerm ?? []).filter((item) => item?.pinned && (item?.field === 'identity' || item?.field === 'value')).slice(0, 3)) addAnchor(row.text)

  const body = {
    identity: {
      name,
      age,
      role,
      summary,
      anchors: anchors.slice(0, 8),
    },
    values,
    cognition,
    behavior,
    source: {
      personaHash: profile?.sourceHash ?? prev?.payload?.source?.personaHash ?? null,
      chars: finiteNumber(profile?.rawChars, 0),
      createdAt,
    },
  }

  return { ...body, evolution: evolutionFor(prev, body, memory) }
}

// ------------------------------------------------------------------ 性格卡

export function makeCharacterCard({ profile, card, now } = {}) {
  const when = now ?? Date.now()
  const createdAt = isoOf(when)
  const memory = memorySource(card)
  const prev = previousPayload(card, 'character')
  const sub = memory?.substrate ?? substrateOf(profile)

  const traits = []
  const traitKeys = new Set()
  const pushTrait = (text, dim, strength) => {
    const body = String(text ?? '').trim()
    if (!body) return
    let key = labelOf(body)
    if (!key) return
    if (traitKeys.has(key)) key = `${key}-${traits.length + 1}`
    traitKeys.add(key)
    traits.push({ key, text: body.slice(0, 120), strength: clampInt(strength, 0, 100, 50), dim })
  }
  const traitTexts = uniqStrings(linesOf(profile, 'traits')).slice(0, 8)
  traitTexts.forEach((text, index) => {
    const dim = dimOf(text) ?? SUBSTRATE_DIMS[index % SUBSTRATE_DIMS.length]
    pushTrait(text, dim, sub[dim])
  })
  if (traits.length === 0) {
    for (const dim of SUBSTRATE_DIMS) {
      pushTrait(`基质里${SUBSTRATE_LABEL[dim]}这一维是 ${sub[dim]}，说话会带出来。`, dim, sub[dim])
    }
  }

  // 情绪：人设里写了就用写的；没写就按基质给六种默认触发
  const emotions = []
  const emotionLines = uniqStrings(sectionLines(profile, 'emotions')).slice(0, 8)
  if (emotionLines.length > 0) {
    emotionLines.forEach((text, index) => {
      emotions.push({
        key: labelOf(text),
        trigger: labelOf(text),
        response: text.slice(0, 80),
        strength: clampInt(55 + (index % 3) * 5, 0, 100, 60),
      })
    })
  } else {
    for (const rule of DEFAULT_EMOTIONS) {
      const dims = rule.dims.map((dim) => finiteNumber(sub[dim], 50))
      const average = dims.reduce((sum, value) => sum + value, 0) / dims.length
      emotions.push({ key: rule.key, trigger: rule.trigger, response: rule.response, strength: clampInt(Math.round(average), 0, 100, 50) })
    }
  }

  // 说话习惯：优先用解析结果，缺的字段从原文里现补
  const speechLines = uniqStrings(sectionLines(profile, 'speech'))
  const baseSpeech = profile?.speech && typeof profile.speech === 'object' ? profile.speech : {}
  const speechText = [baseSpeech.style ?? '', ...(Array.isArray(baseSpeech.rules) ? baseSpeech.rules : []), ...speechLines].join('\n')
  const speech = {
    style: String(baseSpeech.style ?? '').trim().slice(0, 80) || String(speechLines[0] ?? '').slice(0, 80) || '按人设底色说话',
    sentenceLength: inferLength(speechText, clampInt(baseSpeech.sentenceLength, 1, 200, 20)),
    punctuation: String(baseSpeech.punctuation ?? '').trim() || punctuationFrom(speechText),
    catchphrases: uniqStrings(Array.isArray(baseSpeech.catchphrases) ? baseSpeech.catchphrases : catchphrasesFrom(speechText)).slice(0, 12),
    maxParts: parseMaxParts([speechText, ...linesOf(profile, 'behavior')].join('\n'), 4),
    rules: Array.isArray(baseSpeech.rules) && baseSpeech.rules.length > 0 ? baseSpeech.rules.slice(0, 6) : speechLines.slice(1, 5),
  }

  // 决策倾向：人设写的「决定」+ 边界（边界常常就是「不做」的决策）
  const decisions = []
  const decisionKeys = new Set()
  const pushDecision = (text, kind) => {
    const body = String(text ?? '').trim()
    if (!body) return
    let key = labelOf(body)
    if (!key) return
    if (decisionKeys.has(key)) key = `${key}-${decisions.length + 1}`
    decisionKeys.add(key)
    decisions.push({ key, rule: body.slice(0, 120), kind })
  }
  for (const line of uniqStrings(sectionLines(profile, 'decisions')).slice(0, 6)) pushDecision(line, '倾向')
  for (const line of uniqStrings(linesOf(profile, 'boundaries')).slice(0, 6)) pushDecision(line, '边界')
  if (decisions.length === 0) pushDecision('不顺着人说话，也不为了抬杠而抬杠。', '倾向')

  const body = {
    traits: traits.slice(0, 8),
    emotions: emotions.slice(0, 8),
    speech,
    decisions: decisions.slice(0, 10),
    source: {
      personaHash: profile?.sourceHash ?? prev?.payload?.source?.personaHash ?? null,
      createdAt,
    },
  }

  return { ...body, evolution: evolutionFor(prev, body, memory) }
}

// ------------------------------------------------------------------ 记忆卡维护

export function appendLongTerm(payload, { text, at, source = 'revise', field, key, pinned = false, importance } = {}) {
  const body = String(text ?? '').trim()
  if (!body) return payload ?? {}
  const entry = {
    id: `mem-${randomBytes(4).toString('hex')}`,
    text: body,
    field: String(field ?? 'observation'),
    key: String(key ?? labelOf(body)),
    at: isoOf(at ?? Date.now()),
    source: String(source),
    clarity: 100,
    stage: '鲜明',
    pinned: Boolean(pinned),
    archived: false,
    importance: clampInt(importance, 1, 3, 2),
  }
  const longTerm = [...(Array.isArray(payload?.longTerm) ? payload.longTerm : []), entry]
  const observations = Number(payload?.totals?.observations ?? 0) + (source === 'revise' ? 1 : 0)
  return {
    ...(payload ?? {}),
    longTerm,
    totals: {
      memories: longTerm.length,
      events: finiteNumber(payload?.totals?.events, Array.isArray(payload?.events) ? payload.events.length : 0),
      observations,
    },
  }
}

export function applyDecay(payload, { now = Date.now(), intervalDays, archiveAfterDays } = {}) {
  const when = toMs(now)
  const base = payload ?? {}
  const oldDecay = base.decay ?? {}
  const interval = positiveNumber(intervalDays, positiveNumber(oldDecay.intervalDays, 7))
  const archive = positiveNumber(archiveAfterDays, positiveNumber(oldDecay.archiveAfterDays, 30))
  const longTerm = (Array.isArray(base.longTerm) ? base.longTerm : []).map((entry) => {
    const pinned = Boolean(entry?.pinned)
    const ageDays = ageDaysOf(entry?.at, when)
    const level = clarityOf(entry?.at, when, pinned)
    const archived = pinned ? false : Boolean(entry?.archived) || ageDays > archive
    return { ...entry, clarity: level.clarity, stage: level.stage, archived }
  })
  return {
    ...base,
    longTerm,
    decay: {
      ...oldDecay,
      lastRunAt: isoOf(when),
      intervalDays: interval,
      archiveAfterDays: archive,
      tiers: DECAY_TIERS.map((tier) => ({ maxAgeDays: tier.maxAgeDays, clarity: tier.clarity, stage: tier.stage })),
    },
  }
}

export function pushEvent(payload, event = {}) {
  const base = payload ?? {}
  const row = {
    id: String(event?.id ?? `evt-${randomBytes(4).toString('hex')}`),
    at: isoOf(event?.at ?? Date.now()),
    source: String(event?.source ?? 'system'),
    kind: String(event?.kind ?? 'chat'),
    text: String(event?.text ?? '').slice(0, 2000),
    weight: positiveNumber(event?.weight, 1),
  }
  const events = [...(Array.isArray(base.events) ? base.events : []), row]
  return {
    ...base,
    events,
    totals: {
      memories: finiteNumber(base?.totals?.memories, Array.isArray(base.longTerm) ? base.longTerm.length : 0),
      events: events.length,
      observations: finiteNumber(base?.totals?.observations, 0),
    },
  }
}

/** 对话里的线索推基质：一维单次最多 ±2，夹在 0–100。 */
export function bumpSubstrate(payload, text) {
  const source = String(text ?? '')
  const base = { ...SUBSTRATE_BASE, ...(payload?.substrate ?? {}) }
  for (const dim of SUBSTRATE_DIMS) base[dim] = clampInt(base[dim], 0, 100, 50)
  const delta = Object.fromEntries(SUBSTRATE_DIMS.map((dim) => [dim, 0]))
  for (const cue of SUBSTRATE_BUMP_CUES) {
    if (!cue.re.test(source)) continue
    delta[cue.dim] += cue.by
  }
  for (const dim of SUBSTRATE_DIMS) {
    const move = Math.max(-2, Math.min(2, delta[dim]))
    if (move === 0) continue
    base[dim] = clampInt(base[dim] + move, 0, 100, 50)
  }
  return { ...(payload ?? {}), substrate: base }
}

/** 简报用：钉住的、清楚的排前面；归档的不再出现。 */
export function recentMemories(payload, limit = 12, now = Date.now()) {
  const rows = (Array.isArray(payload?.longTerm) ? payload.longTerm : []).filter((entry) => !entry?.archived)
  return rows
    .map((entry) => {
      const level = clarityOf(entry?.at, now, Boolean(entry?.pinned))
      return {
        id: entry?.id ?? null,
        text: String(entry?.text ?? ''),
        clarity: level.clarity,
        stage: level.stage,
        pinned: Boolean(entry?.pinned),
        at: entry?.at ?? null,
      }
    })
    .sort((a, b) => {
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1
      if (b.clarity !== a.clarity) return b.clarity - a.clarity
      return String(b.at).localeCompare(String(a.at))
    })
    .slice(0, Math.max(0, Number(limit) || 0))
}

// ------------------------------------------------------------------ 演化与摘要

const EVOLUTION_SEGMENTS = ['values', 'cognition', 'behavior', 'traits', 'emotions', 'decisions']

function keysOf(payload) {
  const keys = []
  for (const segment of EVOLUTION_SEGMENTS) {
    const rows = Array.isArray(payload?.[segment]) ? payload[segment] : []
    for (const row of rows) {
      const key = String(row?.key ?? labelOf(row?.text ?? row?.rule ?? row?.response ?? ''))
      if (key) keys.push(key)
    }
  }
  return uniqStrings(keys)
}

/** 跟上一版比 key 集合：多了什么、少了什么。 */
export function evolutionOf(prevPayload, nextPayload) {
  const prev = prevPayload ?? null
  const next = nextPayload ?? {}
  const beforeKeys = keysOf(prev)
  const afterKeys = keysOf(next)
  const before = new Set(beforeKeys)
  const after = new Set(afterKeys)
  const version = Number(prev?.version)
  const observationCount = Number(next?.totals?.observations ?? 0)
  return {
    fromVersion: prev ? (Number.isInteger(version) && version > 0 ? version : null) : null,
    firstVersion: prev ? finiteNumber(prev?.evolution?.firstVersion, 1) : 1,
    added: afterKeys.filter((key) => !before.has(key)),
    dropped: beforeKeys.filter((key) => !after.has(key)),
    observationCount: Number.isFinite(observationCount) ? observationCount : 0,
  }
}

function detectKind(payload) {
  if (Array.isArray(payload?.longTerm) || payload?.substrate) return 'memory'
  if (payload?.identity) return 'persona'
  if (Array.isArray(payload?.traits) || payload?.speech) return 'character'
  return ''
}

export function summaryOf(payload, kind) {
  if (!payload || typeof payload !== 'object') return ''
  const cardKind = ['memory', 'persona', 'character'].includes(kind) ? kind : detectKind(payload)
  if (cardKind === 'memory') {
    const rows = Array.isArray(payload.longTerm) ? payload.longTerm : []
    const pinned = rows.filter((row) => row?.pinned).length
    const archived = rows.filter((row) => row?.archived).length
    const events = finiteNumber(payload?.totals?.events, Array.isArray(payload.events) ? payload.events.length : 0)
    return `记忆卡：${rows.length} 条记忆（钉住 ${pinned}，归档 ${archived}），${events} 条事件`
  }
  if (cardKind === 'persona') {
    const summary = String(payload?.identity?.summary ?? '').trim()
    return `${summary || '人格卡'}｜价值 ${(payload.values ?? []).length} · 认知 ${(payload.cognition ?? []).length} · 行为 ${(payload.behavior ?? []).length}`
  }
  if (cardKind === 'character') {
    const sentenceLength = finiteNumber(payload?.speech?.sentenceLength, 0)
    return `性格卡：${(payload.traits ?? []).length} 条特征 · ${(payload.emotions ?? []).length} 种情绪 · 一句约 ${sentenceLength} 字`
  }
  return ''
}

/** 一条记忆当下的清晰度：pinned 恒 100，其余按年龄档位。 */
export function clarityOf(at, now = Date.now(), pinned = false) {
  const ageDays = ageDaysOf(at, now)
  if (pinned) return { clarity: 100, stage: '鲜明', ageDays }
  const tier = DECAY_TIERS.find((item) => ageDays < item.maxAgeDays) ?? DECAY_TIERS[DECAY_TIERS.length - 1]
  return { clarity: tier.clarity, stage: tier.stage, ageDays }
}
