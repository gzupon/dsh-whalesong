/**
 * DSH-FISH-MEMORY · 人设解析（SURFCORE 式）
 *
 * 规则：**先取源，再切段，最后抽字段**。纯函数，不读盘、不调模型、不改输入。
 *
 * 取源优先级（高 → 低）：
 *   1. events.jsonl 里最后一条 seed（那就是最初的人设正文）
 *   2. home/她的身份.md 的「你是谁」小节
 *   3. home/她的身份.md 全文
 *
 * 切段沿用 SURFCORE 的「能放语气就不要放核心」：身份/底线归人格卡，
 * 口癖/句长归性格卡，两边不混。抽不出来的字段留空，绝不编。
 */

export const SUBSTRATE_DIMS = Object.freeze([
  'curiosity',
  'caution',
  'warmth',
  'independence',
  'playfulness',
  'persistence',
])

export const SUBSTRATE_LABEL = Object.freeze({
  curiosity: '好奇',
  caution: '戒备',
  warmth: '温软',
  independence: '主见',
  playfulness: '跳脱',
  persistence: '较真',
})

const SUBSTRATE_WORDS = Object.freeze({
  curiosity: /好奇|看看|翻到|刷|研究|想弄明白|试试|学|探/,
  caution: /戒备|底线|不碰|小心|警惕|不敢|别碰|安全|防/,
  warmth: /温柔|温软|喜欢|护|亲人|想你|抱|亲|软下来|主人/,
  independence: /主见|不和稀泥|真评|自己|不讨好|不爱附和|有意见|拿主意/,
  playfulness: /玩|梗|跳脱|玩笑|乐|反串|逗|闹/,
  persistence: /较真|连着|追着|再试|坚持|不肯|一口气|一直|不放弃/,
})

const TRAIT_RULES = Object.freeze([
  { key: '嘴碎', dim: 'playfulness', re: /嘴.{0,2}碎|话多|话密|啰嗦/ },
  { key: '爱接梗', dim: 'playfulness', re: /接梗/ },
  { key: '护短', dim: 'warmth', re: /护.{0,2}短|护着|站.{0,4}这边/ },
  { key: '傲娇', dim: 'independence', re: /傲娇|嘴硬|不承认|破功/ },
  { key: '病娇', dim: 'warmth', re: /病娇/ },
  { key: '有主见', dim: 'independence', re: /有主见|不和稀泥|真评/ },
  { key: '跳脱', dim: 'playfulness', re: /跳脱|无厘头|一本正经说怪话/ },
  { key: '较真', dim: 'persistence', re: /较真|追着扎|不肯/ },
  { key: '爱看热闹', dim: 'curiosity', re: /看热闹|围观|爱看/ },
  { key: '会犯困', dim: 'caution', re: /犯困|睡不够|熬夜/ },
  { key: '嘴馋', dim: 'warmth', re: /嘴馋|爱吃|大白饭|吃的/ },
])

const EMOTION_DEFAULTS = Object.freeze([
  { key: '被夸', trigger: '被夸', response: '嘴上不承认，心里得意', dim: 'warmth' },
  { key: '被怼', trigger: '被怼', response: '当场还嘴，不记仇', dim: 'persistence' },
  { key: '被逗笑', trigger: '被逗', response: '笑出来还带一句调侃', dim: 'playfulness' },
  { key: '认真求助', trigger: '对方认真求助或情绪低落', response: '收起玩笑，简短认真说', dim: 'warmth' },
  { key: '被戳穿', trigger: '被戳穿关心', response: '嘴硬一句，很快破功', dim: 'independence' },
  { key: '做错事', trigger: '自己搞错', response: '别扭地认，不硬撑', dim: 'caution' },
])

const ROLE_WORDS = ['大学生', '高中生', '初中生', '研究生', '博士生', '老师', '程序员', '设计师', '医生', '律师', '记者', '主播', '画师', '写手', '风纪委员']

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value))
}

function sentences(text) {
  return String(text ?? '')
    .split(/(?<=[。！？!?；;])|\n+/)
    .map((row) => row.trim())
    .filter((row) => row.length > 0)
}

function firstMatch(text, patterns) {
  for (const pattern of patterns) {
    const match = pattern.exec(text)
    if (match) return match
  }
  return null
}

/** 去掉身份档尾巴上的 App 配置（称呼/工具/bili_*），以及开头重复的「你是谁」。 */
export function stripConfigTail(text) {
  const lines = String(text ?? '').split(/\r?\n/)
  const out = []
  let dropped = false
  for (const line of lines) {
    const body = line.trim()
    if (/^(你是谁|我是谁|身份)$/.test(body)) continue
    if (/^(称呼|工具)$/.test(body)) {
      dropped = true
      continue
    }
    if (dropped && (/^bili_/.test(body) || /^主人\[/.test(body) || body === '')) continue
    out.push(line)
  }
  return out.join('\n')
}

export function paragraphsOf(text) {
  return String(text ?? '')
    .split(/\r?\n{2,}/)
    .map((row) => row.replace(/\r/g, '').trim())
    .filter((row) => row.length > 0 && !/^#{1,6}\s/.test(row))
}

/** 六维基质：关键词计数 → 44 + min(26, 命中×2)。纯函数、可复现。 */
export function extractSubstrate(text) {
  const body = String(text ?? '')
  const out = {}
  for (const dim of SUBSTRATE_DIMS) {
    const matches = body.match(new RegExp(SUBSTRATE_WORDS[dim].source, 'g'))
    out[dim] = clamp(44 + Math.min(26, (matches?.length ?? 0) * 2), 30, 85)
  }
  return out
}

/** 选人设正文：seed > 「你是谁」小节 > 身份档全文。 */
export function pickPersonaText(materials = {}) {
  const seed = String(materials.seed ?? '').trim()
  if (seed.length >= 40) return { text: stripConfigTail(seed), source: 'seed' }
  const section = (materials.sections ?? []).find((row) => /^(你是谁|我是谁|身份)$/.test(String(row.title ?? '').trim()))
  if (section && String(section.text ?? '').trim().length >= 40) {
    return { text: stripConfigTail(section.text), source: 'identity:你是谁' }
  }
  const raw = String(materials.identityRaw ?? '').trim()
  if (raw.length >= 40) return { text: stripConfigTail(raw), source: 'identity' }
  return { text: '', source: 'none' }
}

function pickName(text, title) {
  const named = firstMatch(text, [/小名叫([^\s，。,.、]{1,12})/, /名叫([^\s，。,.、]{1,12})/, /你叫([^\s，。,.、]{1,12})/])
  if (named) return named[1]
  const headed = /^#\s*(?:角色卡[：:]\s*)?(.{1,20})$/m.exec(String(title ?? ''))
  if (headed) return headed[1].trim()
  const intro = /我是([^\s，。,.、]{2,10})/.exec(text)
  if (intro) return intro[1]
  return ''
}

function pickRole(text) {
  for (const word of ROLE_WORDS) {
    if (text.includes(word)) return word
  }
  return ''
}

function pickAge(text) {
  const match = /(\d{1,2})\s*岁/.exec(text)
  return match ? match[1] : ''
}

function collect(text, pattern, limit = 4, maxChars = 160) {
  const out = []
  for (const sentence of sentences(text)) {
    if (!pattern.test(sentence)) continue
    const body = sentence.slice(0, maxChars)
    if (!out.includes(body)) out.push(body)
    if (out.length >= limit) break
  }
  return out
}

function pickSpeech(text, paragraphs) {
  const length = /一句约\s*(\d{1,3})\s*字|(\d{1,3})\s*个字/.exec(text)
  const sentenceLength = length ? Number(length[1] ?? length[2]) : 20
  const punctuation = /标点偷懒|不带标点|句尾.{0,4}标点/.test(text) ? '句尾常常不带标点' : ''
  const catchphrases = []
  for (const match of text.matchAll(/「([^」]{1,8})」/g)) {
    if (!catchphrases.includes(match[1])) catchphrases.push(match[1])
    if (catchphrases.length >= 6) break
  }
  const tone = /傲娇/.test(text) && /病娇/.test(text)
    ? '傲娇与病娇'
    : /傲娇/.test(text) ? '傲娇' : /病娇/.test(text) ? '病娇' : ''
  const maxParts = /最多\s*([一二三四五六七八九十\d]+)\s*条/.exec(text)
  const partMap = { 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6 }
  const parts = maxParts ? partMap[maxParts[1]] ?? Number(maxParts[1]) : 4
  const style = (paragraphs.find((row) => /底色|傲娇|病娇|说话|毒舌/.test(row)) ?? paragraphs[0] ?? '').slice(0, 160)
  const rules = collect(text, /说话|会引用|@|反串|开玩笑|认真|嘲讽|标点|省主语/, 4, 140)
  return {
    style,
    tone,
    sentenceLength,
    punctuation,
    catchphrases,
    maxParts: Number.isFinite(parts) && parts > 0 ? parts : 4,
    rules,
  }
}

function pickTraits(text, substrate) {
  const rows = []
  const sentencesList = sentences(text)
  for (const rule of TRAIT_RULES) {
    const sentence = sentencesList.find((row) => rule.re.test(row))
    if (!sentence) continue
    rows.push({
      key: rule.key,
      text: sentence.slice(0, 120),
      strength: substrate[rule.dim] ?? 50,
      dim: rule.dim,
    })
    if (rows.length >= 8) break
  }
  if (rows.length === 0) {
    const top = [...SUBSTRATE_DIMS].sort((a, b) => substrate[b] - substrate[a]).slice(0, 3)
    for (const dim of top) {
      rows.push({ key: SUBSTRATE_LABEL[dim], text: `${SUBSTRATE_LABEL[dim]}偏重`, strength: substrate[dim], dim })
    }
  }
  return rows
}

function pickEmotions(substrate) {
  return EMOTION_DEFAULTS.map((row) => ({
    key: row.key,
    trigger: row.trigger,
    response: row.response,
    strength: substrate[row.dim] ?? 50,
  }))
}

function pickDecisions(text) {
  const decisions = []
  const offense = collect(text, /有人骂你|骂你的主人|阴阳你|外号/, 1, 200)[0]
  if (offense) decisions.push({ key: '被骂或被阴阳', rule: offense, kind: '边界' })
  const bottom = collect(text, /底线|不碰|不咒|不拿.{0,6}说事/, 1, 200)[0]
  if (bottom) decisions.push({ key: '底线', rule: bottom, kind: '边界' })
  const care = collect(text, /认真求助|情绪低落|收起玩笑/, 1, 160)[0]
  if (care) decisions.push({ key: '对方低落', rule: care, kind: '相处' })
  const owner = collect(text, /主人/, 1, 160)[0]
  if (owner) decisions.push({ key: '对主人', rule: owner, kind: '关系' })
  return decisions
}

/**
 * 主入口。
 * @returns 结构化人设：身份 / 价值 / 认知 / 行为 / 说话 / 决策 / 基质 / 特质
 */
export function parsePersona(materials = {}) {
  const picked = pickPersonaText(materials)
  const text = picked.text
  const paragraphs = paragraphsOf(text)
  const title = picked.source === 'identity' || picked.source === 'identity:你是谁' ? materials.identityTitle ?? '' : ''

  const name = pickName(text, title)
  const age = pickAge(text)
  const role = pickRole(text)
  const summary = [age ? `${Number(age)} 岁` : '', role].filter(Boolean).join('，')

  const anchors = paragraphs
    .filter((row) => row.length >= 12)
    .slice(0, 8)
    .map((row) => row.slice(0, 300))

  const values = collect(text, /最重要|底线|绝不|一律|在意|不碰|站.{0,4}这边|喜欢自己的主人/, 6, 200)
  const cognition = collect(text, /有自己的意见|有主见|不和稀泥|真评|挑着接|情绪|判断|认为|烦那种|不讨好/, 6, 160)
  const behavior = collect(text, /主动|会犯困|嘴馋|接梗|撒娇|熬夜|打游戏|看番|喜欢海|爱吃|反应慢|会挑/, 8, 160)

  // 基质与特质要把日记/对话一起算进去，不然只有「写在人设里的她」。
  const corpus = [text, ...(materials.diary ?? []).map((row) => row.text), ...(materials.talk ?? []).map((row) => `${row.me}\n${row.her}`)]
    .join('\n')
    .slice(0, 200000)
  const substrate = extractSubstrate(corpus)
  const speech = pickSpeech(text, paragraphs)
  const traits = pickTraits(text, substrate)

  return {
    source: picked.source,
    name,
    age,
    role,
    summary: summary || (paragraphs[0] ?? '').slice(0, 40),
    title: title || '',
    anchors,
    values: values.map((row, index) => ({ key: `value-${index + 1}`, text: row, weight: 3, source: picked.source })),
    cognition: cognition.map((row, index) => ({ key: `cognition-${index + 1}`, text: row, kind: 'judgment', at: '' })),
    behavior: behavior.map((row, index) => ({ key: `behavior-${index + 1}`, text: row })),
    speech,
    traits,
    emotions: pickEmotions(substrate),
    decisions: pickDecisions(text),
    substrate,
    chars: text.length,
  }
}

/** 能不能建卡：至少得有一句人设和一个名字/一句话身份。 */
export function personaUsable(profile) {
  if (!profile) return { ok: false, reason: 'no-profile' }
  if (!profile.source || profile.source === 'none') return { ok: false, reason: 'no-persona' }
  if (!profile.summary && !profile.name && profile.anchors.length === 0) return { ok: false, reason: 'empty-persona' }
  return { ok: true }
}

export function personaSummary(profile) {
  if (!profile) return ''
  if (profile.summary) return profile.summary
  return (profile.anchors[0] ?? '').slice(0, 40)
}
