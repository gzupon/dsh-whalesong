/**
 * 鲸歌 · 任务相关性打分（设计 v2 §9.3）
 *
 * 纯词法，不调模型：中文 bigram + ASCII 词；分数 = 命中词数 / 查询词数。
 * θ=0.30 以下不进 relevant 层。任务文本缺失时 relevant 保持为空。
 */

const CJK = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/
const ASCII = /[a-z0-9_]+/gi

export function tokenizeTask(text) {
  const value = String(text ?? '').toLowerCase()
  const tokens = new Set()
  for (const word of value.match(ASCII) ?? []) {
    if (word.length >= 2) tokens.add(word)
  }
  const cjk = [...value].filter((char) => CJK.test(char))
  if (cjk.length === 1) tokens.add(cjk[0])
  for (let i = 0; i + 1 < cjk.length; i += 1) tokens.add(cjk[i] + cjk[i + 1])
  return tokens
}

export function relevanceScore(text, taskText) {
  const query = tokenizeTask(taskText)
  if (query.size === 0) return 0
  const content = tokenizeTask(text)
  const raw = String(text ?? '').toLowerCase()
  let matched = 0
  for (const token of query) {
    if (content.has(token) || (token.length === 1 && raw.includes(token))) matched += 1
  }
  return matched / Math.max(1, Math.min(query.size, content.size))
}

export const RELEVANCE_THRESHOLD = 0.3
