/**
 * 鱼的记忆 · AUDIT.log（审计流）
 *
 * Agent 的动作（用户说话、模型回话、调工具、回合起止）以及插件自己的关键动作，
 * 全都往这里追加一条。它解决三件事：
 *   1. **时间流逝感**：每条带时间，能看到「上一件事是多久前」。
 *   2. **强化近期关注**：把最近几条摊进提示词。
 *   3. **知道另一个自己做了什么**：带 session 字段，跨会话也看得见。
 *
 * 一行一条 JSON；文件超过 `maxBytes` 就换个名字，最多留 `keep` 份。
 */
import fs from 'node:fs'
import path from 'node:path'
import { chainAudit, tailHash, verifyAuditChain } from './auditchain.js'
import { readJsonl } from './store.js'

const DEFAULT_MAX_BYTES = 2 * 1024 * 1024
const KEEP = 5

function clip(value, max = 120) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim()
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`
}

export class AuditStream {
  constructor(options = {}) {
    this.file = path.resolve(String(options.file ?? 'AUDIT.log'))
    this.now = typeof options.now === 'function' ? options.now : () => Date.now()
    this.maxBytes = Number(options.maxBytes ?? DEFAULT_MAX_BYTES)
    this.keep = Number(options.keep ?? KEEP)
    fs.mkdirSync(path.dirname(this.file), { recursive: true })
  }

  append(input) {
    const base = {
      at: input.at ?? new Date(this.now()).toISOString(),
      kind: input.kind ?? 'agent',
      action: String(input.action ?? 'unknown'),
      session: input.session ? clip(input.session, 40) : null,
      tool: input.tool ? clip(input.tool, 40) : null,
      digest: clip(input.digest, 160),
      error: input.error ? clip(input.error, 120) : null,
      meta: input.meta ?? null,
    }
    // 审计链：每一条接上一条的 hash（旧行没有 hash 也能接，tailHash 会跳过）
    let record = base
    try {
      const stored = readJsonl(this.file)
      const rows = Array.isArray(stored) ? stored : stored?.rows ?? []
      record = chainAudit(base, tailHash(rows))
    } catch {
      /* 读不到旧审计就按链起点写 */
    }
    try {
      fs.appendFileSync(this.file, `${JSON.stringify(record)}\n`, 'utf8')
      this.#rotateIfNeeded()
    } catch {
      /* 审计写不进去不该打断主流程 */
    }
    return record
  }

  /** 校验整条审计链（旧数据不算坏）。 */
  verifyChain() {
    try {
      const stored = readJsonl(this.file)
      const rows = Array.isArray(stored) ? stored : stored?.rows ?? []
      return verifyAuditChain(rows)
    } catch (error) {
      return { ok: false, reason: String(error?.message ?? error), total: 0, chained: 0, legacy: 0, brokenAt: null }
    }
  }

  #rotateIfNeeded() {
    try {
      const size = fs.statSync(this.file).size
      if (size <= this.maxBytes) return
      const stamp = new Date(this.now()).toISOString().replace(/[:.]/g, '-')
      const rotated = `${this.file}.${stamp}`
      fs.renameSync(this.file, rotated)
      const dir = path.dirname(this.file)
      const base = path.basename(this.file)
      const olds = fs
        .readdirSync(dir)
        .filter((name) => name.startsWith(`${base}.`) && !name.endsWith('.tmp'))
        .map((name) => ({ name, at: fs.statSync(path.join(dir, name)).mtimeMs }))
        .sort((a, b) => b.at - a.at)
      for (const old of olds.slice(this.keep)) {
        try {
          fs.unlinkSync(path.join(dir, old.name))
        } catch {
          /* 忽略 */
        }
      }
    } catch {
      /* 轮转失败就继续写大文件 */
    }
  }

  read(limit = 40) {
    let text = ''
    try {
      text = fs.readFileSync(this.file, 'utf8')
    } catch {
      return []
    }
    const rows = []
    for (const line of text.split('\n')) {
      if (!line.trim()) continue
      try {
        rows.push(JSON.parse(line))
      } catch {
        /* 坏行跳过 */
      }
    }
    return rows.slice(-Math.max(1, limit))
  }

  /** 最近的若干条 + 每条「多久以前」。 */
  tail(limit = 20) {
    const rows = this.read(limit)
    const now = this.now()
    return rows.map((row) => {
      const at = Date.parse(row.at ?? '')
      return {
        ...row,
        agoMs: Number.isFinite(at) ? Math.max(0, now - at) : null,
        agoText: Number.isFinite(at) ? humanAgo(now - at) : '',
      }
    })
  }

  stats() {
    let bytes = 0
    try {
      bytes = fs.statSync(this.file).size
    } catch {
      bytes = 0
    }
    const rows = this.read(1)
    const last = rows[0] ?? null
    return { file: this.file, bytes, maxBytes: this.maxBytes, lastAt: last?.at ?? null, lastAction: last?.action ?? null }
  }
}

export function humanAgo(ms) {
  const value = Math.max(0, Number(ms) || 0)
  if (value < 60_000) return '刚刚'
  if (value < 3_600_000) return `${Math.floor(value / 60_000)} 分钟前`
  if (value < 86_400_000) return `${Math.floor(value / 3_600_000)} 小时前`
  return `${Math.floor(value / 86_400_000)} 天前`
}

/** 从一段内容里取纯文本；content 可能是字符串，也可能是 ContentBlock[]。 */
export function textOf(content, max = 160) {
  if (typeof content === 'string') return clip(content, max)
  if (!Array.isArray(content)) return ''
  const text = content
    .map((block) => (block && block.type === 'text' && typeof block.text === 'string' ? block.text : ''))
    .filter(Boolean)
    .join(' ')
  return clip(text, max)
}

/**
 * 从一条 SessionEvent 里尽力取出正文。
 * 用户消息在 `data.content`；助手消息可能在 `data.message.content`，也可能只在
 * 流式块 `data.stream[].texts` 里——这里按顺序兜底，取到就返回。
 */
export function eventText(event, max = 160) {
  if (!event || typeof event !== 'object') return ''
  const data = event.data ?? {}
  const direct = [data.content, data.text, data.message?.content, data.message?.text, data.blocks, data.message?.blocks]
  for (const candidate of direct) {
    const text = textOf(candidate, max)
    if (text) return text
  }
  const stream = Array.isArray(data.stream) ? data.stream : []
  const chunks = stream
    .filter((record) => record && record.type === 'text-chunks' && Array.isArray(record.texts))
    .flatMap((record) => record.texts)
  if (chunks.length > 0) return clip(chunks.join(''), max)
  return ''
}

/**
 * 把一条 session/event 翻成审计记录；不是「动作」的事件返回 null。
 * 这里只取摘要，不存全文（全文在 L3 逐字归档里）。
 */
export function describeSessionEvent(event) {
  if (!event || typeof event !== 'object') return null
  const data = event.data ?? {}
  const at = Number.isFinite(Number(event.time)) ? new Date(Number(event.time)).toISOString() : undefined
  switch (event.type) {
    case 'user/message':
      return { at, action: 'user', digest: eventText(event), kind: 'agent' }
    case 'assistant/message':
      return { at, action: 'assistant', digest: eventText(event), kind: 'agent' }
    case 'tool/call':
      return {
        at,
        action: 'tool',
        tool: String(data.name ?? ''),
        digest: `${String(data.name ?? '')} ${String(data.arguments ?? '').slice(0, 80)}`,
        kind: 'agent',
      }
    case 'tool/result':
      return {
        at,
        action: 'tool-result',
        digest: eventText(event, 100),
        error: data.error ? String(data.error.code ?? data.error.name ?? 'error') : null,
        kind: 'agent',
      }
    case 'turn/start':
      return { at, action: 'turn-start', digest: `turn ${data.turn ?? '?'}`, kind: 'agent' }
    case 'turn/end':
      return { at, action: 'turn-end', digest: `turn ${data.turn ?? '?'} · ${data.reason?.kind ?? ''}`, kind: 'agent' }
    default:
      return null
  }
}
