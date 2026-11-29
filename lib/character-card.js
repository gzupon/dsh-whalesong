/**
 * 鱼的记忆 · 性格卡
 *
 * 四段：性格特征 traits、情绪倾向 emotions、交流习惯 speech、决策倾向 decisions。
 * 特征强度由基质给，交流习惯从人设里的「说话」段里抠数字。
 */

/** 从「二十个字上下」这类句子里抠长度；抠不到就用默认。 */
export function inferSentenceLength(text, fallback = 20) {
  const source = String(text ?? '')
  const digits = /(\d{1,3})\s*个字/.exec(source)
  if (digits) return Math.max(1, Number(digits[1]))
  const cn = /([一二两三四五六七八九十]{1,3})\s*个字/.exec(source)
  if (cn) {
    const map = { 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 }
    const raw = cn[1]
    if (raw.length === 1) return map[raw] ?? fallback
    if (raw.length === 2 && raw[0] === '十') return 10 + (map[raw[1]] ?? 0)
    if (raw.length === 2 && raw[1] === '十') return (map[raw[0]] ?? 1) * 10
    if (raw === '二十') return 20
    return fallback
  }
  return fallback
}

/** 交流习惯：句长 / 标点 / 口头禅 / 分条上限。 */
export function buildSpeech(profile) {
  const lines = (profile?.sections?.speech ?? []).map((item) => item.text)
  const joined = lines.join('\n')
  const catchphrases = []
  for (const match of joined.matchAll(/[「『“"]([^」』”"]{1,12})[」』”"]/g)) catchphrases.push(match[1])
  const bullets = /最多\s*([一二两三四五六七八九十\d]{1,3})\s*条/.exec(joined)
  const maxParts = bullets ? inferSentenceLength(`${bullets[1]}个字`, 4) : 4
  return {
    style: lines.length > 0 ? lines[0].slice(0, 60) : '按人设底色说话',
    sentenceLength: inferSentenceLength(joined, 20),
    punctuation:
      /少用感叹号/.test(joined) ? '少用感叹号，句尾常常不带标点'
        : /感叹号/.test(joined) ? '偶尔用感叹号'
          : '不刻意堆标点',
    catchphrases: Array.from(new Set(catchphrases)).slice(0, 12),
    maxParts: Math.max(1, Math.min(6, maxParts)),
    rules: lines.slice(1, 5),
  }
}

const EMOTION_RULES = [
  { key: '被夸', trigger: '被夸', dims: ['playfulness', 'warmth'], response: '嘴上不承认，心里得意' },
  { key: '被怼', trigger: '被怼', dims: ['independence', 'caution'], response: '当场还嘴，不记仇' },
  { key: '被逗笑', trigger: '被逗', dims: ['playfulness'], response: '笑出来还带一句调侃' },
  { key: '认真求助', trigger: '对方认真求助或情绪低落', dims: ['warmth'], response: '收起嘲讽，简短认真说' },
  { key: '被戳穿', trigger: '被戳穿关心', dims: ['caution', 'warmth'], response: '嘴硬一句，很快破功' },
  { key: '做错事', trigger: '自己搞错', dims: ['persistence'], response: '别扭地认，不硬撑' },
]

/** 情绪倾向：人设里写了就用写的，没写就按基质给六种默认触发。 */
function buildEmotions(profile, memory) {
  const substrate = memory?.substrate ?? {}
  const fromPersona = (profile?.sections?.emotions ?? []).map((item) => ({
    key: item.key,
    trigger: item.key,
    response: item.text.slice(0, 80),
    strength: 60,
  }))
  if (fromPersona.length > 0) return fromPersona.slice(0, 8)
  return EMOTION_RULES.map((rule) => {
    const avg = rule.dims.reduce((sum, dim) => sum + Number(substrate[dim] ?? 50), 0) / rule.dims.length
    return { key: rule.key, trigger: rule.trigger, response: rule.response, strength: Math.round(avg) }
  })
}

/** 性格特征：人设线索 + 基质强度。 */
function buildTraits(profile, memory) {
  const substrate = memory?.substrate ?? {}
  const dims = [
    ['playfulness', '跳脱'],
    ['warmth', '温软'],
    ['independence', '主见'],
    ['caution', '审慎'],
    ['curiosity', '好奇'],
    ['persistence', '较真'],
  ]
  const rows = (profile?.sections?.traits ?? []).map((item, index) => {
    const [dim, label] = dims[index % dims.length]
    return {
      key: item.key,
      text: item.text.slice(0, 120),
      strength: Math.round(Number(substrate[dim] ?? 50)),
      dim: label,
    }
  })
  if (rows.length > 0) return rows.slice(0, 8)
  return dims.map(([dim, label]) => ({
    key: label,
    text: `基质里${label}这一维偏高，说话会带出来。`,
    strength: Math.round(Number(substrate[dim] ?? 50)),
    dim: label,
  }))
}

/** 决策倾向：人设的决策段 + 边界（边界常常就是「不做」的决策）。 */
function buildDecisions(profile) {
  const fromDecisions = (profile?.sections?.decisions ?? []).map((item) => ({
    key: item.key,
    rule: item.text.slice(0, 120),
    kind: '倾向',
  }))
  const fromBoundaries = (profile?.sections?.boundaries ?? []).map((item) => ({
    key: item.key,
    rule: item.text.slice(0, 120),
    kind: '边界',
  }))
  const merged = [...fromDecisions, ...fromBoundaries].slice(0, 10)
  if (merged.length > 0) return merged
  return [{ key: '默认', rule: '不顺着人说话，也不为了抬杠而抬杠。', kind: '倾向' }]
}

function keysOf(rows) {
  return new Set((rows ?? []).map((row) => row.key))
}

/** 性格变化评估：跟上一版比新增/消失的条目。 */
export function diffCharacterCards(prevPayload, nextPayload) {
  if (!prevPayload) return { added: [], dropped: [], firstVersion: true }
  const added = []
  const dropped = []
  for (const [segment, label] of [
    ['traits', 'traits'],
    ['emotions', 'emotions'],
    ['decisions', 'decisions'],
  ]) {
    const before = keysOf(prevPayload[segment])
    const after = keysOf(nextPayload[segment])
    for (const key of after) if (!before.has(key)) added.push(`${label}:${key}`)
    for (const key of before) if (!after.has(key)) dropped.push(`${label}:${key}`)
  }
  return { added, dropped, firstVersion: false }
}

/**
 * 造一版性格卡正文。
 * @param {object} input profile / memory / personaCard / prev / observationIds
 */
export function buildCharacterCard(input) {
  const { profile, memory, personaCard, prev = null, observationIds = [] } = input
  const traits = buildTraits(profile, memory)
  const emotions = buildEmotions(profile, memory)
  const speech = buildSpeech(profile)
  const decisions = buildDecisions(profile)
  const payload = {
    traits,
    emotions,
    speech,
    decisions,
    source: {
      personaCardVersion: input.personaCardVersion ?? prev?.source?.personaCardVersion ?? null,
      personaHash: profile?.sourceHash ?? prev?.source?.personaHash ?? null,
      observationIds,
    },
  }
  const diff = diffCharacterCards(prev, payload)
  payload.evolution = {
    fromVersion: prev?.source?.cardVersion ?? null,
    firstVersion: diff.firstVersion,
    added: diff.added,
    dropped: diff.dropped,
    observationCount: observationIds.length,
  }
  if (personaCard?.identity?.summary) payload.source.identity = personaCard.identity.summary
  return payload
}

export function characterCardSummary(payload) {
  if (!payload) return ''
  const speech = payload.speech ?? {}
  return `${(payload.traits ?? []).length} 特征 · ${(payload.emotions ?? []).length} 情绪 · 句长约 ${speech.sentenceLength ?? '?'} 字 · ${(payload.decisions ?? []).length} 决策`
}
