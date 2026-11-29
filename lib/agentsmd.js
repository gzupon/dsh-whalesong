/**
 * 鱼的记忆 · 最高指令（写进 AGENTS.md）
 *
 * 上下文里事务性记录一多，人就「不像人」了。所以把最重要的那几行
 * （我是谁、我在意什么、最近在琢磨什么）钉进 AGENTS.md——
 * DSH 每个会话都会读它，于是这部分记忆在上下文里保持一个固定比例。
 *
 * 规矩：
 *   - 只动标记之间那段，标记外的内容一个字不碰；
 *   - 写之前先备份（`.bak-<时间>`）；
 *   - 字数受 `maxChars` 限制，超了按优先级砍（身份 → 在意 → 话题 → 最近动作）；
 *   - 没有标记时追加到文件末尾，而不是重写整个文件。
 */
import fs from 'node:fs'
import path from 'node:path'

export const BEGIN = '<!-- fish-memory:begin 由「鱼的记忆」插件维护，手改会被覆盖 -->'
export const END = '<!-- fish-memory:end -->'

function nowStamp(now) {
  return new Date(now).toISOString().replace(/[:.]/g, '-')
}

function clipOne(value, max) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim()
  return text.length <= max ? text : `${text.slice(0, Math.max(0, max - 1))}…`
}

/**
 * 渲染最高指令块。
 * @param {object} input identity / values / topics / recent / age / now / maxChars
 */
export function renderBlock(input) {
  const maxChars = Math.max(200, Number(input?.maxChars ?? 1200))
  const lines = []
  const identity = String(input?.identity ?? '').trim()
  const values = (input?.values ?? []).map((value) => clipOne(value, 46)).filter(Boolean)
  const topics = (input?.topics ?? [])
    .map((topic) => (typeof topic === 'string' ? { topic, score: null } : topic))
    .filter((topic) => topic?.topic)
  const recent = (input?.recent ?? []).map((row) => clipOne(row, 40)).filter(Boolean)
  const age = Number(input?.age)

  const head = ['## 最高指令（鱼的记忆）', '']
  if (Number.isFinite(age) && age > 0) head.push(`- 现在第 ${age} 岁；这套记忆是活的，会随循环长。`)
  if (identity) head.push(`- 我是：${identity}`)
  const body = []
  if (values.length > 0) body.push(`- 我在意：${values.slice(0, 4).join('；')}`)
  if (topics.length > 0) {
    body.push(
      `- 最近在琢磨：${topics
        .slice(0, 5)
        .map((topic) => (topic.score === null ? topic.topic : `${topic.topic}(${Math.round(topic.score)})`))
        .join('、')}`,
    )
  }
  if (recent.length > 0) body.push(`- 最近做过：${recent.slice(0, 3).join(' / ')}`)

  const footer = ['', `<!-- 更新于 ${new Date(input?.now ?? Date.now()).toISOString()} -->`, END]
  const assemble = (parts) => [BEGIN, ...head, ...parts, ...footer].join('\n')

  // 超字数就从尾部一路砍：先砍「最近做过」→ 再砍「最近在琢磨」→ 再砍「我在意」
  const optional = body.slice()
  let block = assemble(optional)
  while (block.length > maxChars && optional.length > 0) {
    optional.pop()
    block = assemble(optional)
  }
  if (block.length > maxChars) {
    // 还是超：把身份那几行也压一压
    const compact = [...head]
    block = [BEGIN, ...compact, ...footer].join('\n')
    if (block.length > maxChars) block = block.slice(0, Math.max(0, maxChars - 40)) + '\n…（已按字数上限截断）\n' + END
  }
  return block
}

/** 读文件里现有的块（没有就是 null）。 */
export function readBlock(file) {
  try {
    const text = fs.readFileSync(file, 'utf8')
    const start = text.indexOf(BEGIN)
    if (start < 0) return null
    const end = text.indexOf(END, start)
    if (end < 0) return null
    return text.slice(start, end + END.length)
  } catch {
    return null
  }
}

/**
 * 把块写进 AGENTS.md（只替换标记之间，别的原样保留）。
 * @returns {{ok:boolean, changed:boolean, file:string, bytes:number, backup:string|null, reason?:string}}
 */
export function writeBlock(input) {
  const file = input?.file ? path.resolve(String(input.file)) : null
  if (!file) return { ok: false, changed: false, file: null, bytes: 0, backup: null, reason: 'no-file' }
  const block = String(input?.block ?? '')
  if (!block.trim()) return { ok: false, changed: false, file, bytes: 0, backup: null, reason: 'empty-block' }

  let text = ''
  let exists = false
  try {
    text = fs.readFileSync(file, 'utf8')
    exists = true
  } catch {
    text = ''
  }

  let next
  const start = text.indexOf(BEGIN)
  if (start >= 0) {
    const end = text.indexOf(END, start)
    if (end < 0) {
      // 只有开始标记：从开始标记一路替换到文件尾
      next = `${text.slice(0, start)}${block}\n`
    } else {
      next = `${text.slice(0, start)}${block}${text.slice(end + END.length)}`
    }
  } else {
    next = text.trimEnd() ? `${text.trimEnd()}\n\n${block}\n` : `${block}\n`
  }

  if (next === text) return { ok: true, changed: false, file, bytes: Buffer.byteLength(block), backup: null }

  let backup = null
  if (exists) {
    backup = `${file}.bak-${nowStamp(input?.now ?? Date.now())}`
    try {
      fs.copyFileSync(file, backup)
    } catch {
      backup = null
    }
  }
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const tmp = `${file}.tmp-${process.pid}-${Date.now()}`
    fs.writeFileSync(tmp, next, 'utf8')
    fs.renameSync(tmp, file)
  } catch (error) {
    return { ok: false, changed: false, file, bytes: 0, backup, reason: String(error?.message ?? error) }
  }
  return { ok: true, changed: true, file, bytes: Buffer.byteLength(block), backup }
}
