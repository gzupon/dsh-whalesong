/**
 * 鱼的记忆 · 契约层（第二版）
 *
 * 契约层是「外部 Agent / 认知层」和记忆库之间的门口：
 *   - 写事件、写认知、登记人格变更，都只追加，不改旧记录；
 *   - 检索只返回带来源的证据，不返回没有出处的「总结」；
 *   - 溯源顺 source_event_ids 回到 events.jsonl 的原事件；
 *   - 人格变更只登记，批准和落地分成两步，落卡交给调用方传进来的回调；
 *   - 跨人格读取只有一次性票据，读到的也只是对方的 recall 结果，不是卡片原文。
 *
 * 数据文件路径全部由调用方传入（packPaths 或 filePath），本模块不自己决定状态目录；
 * 写盘优先走传入的 store，只有没给 store 时才退回到 node:fs（便于单模块自测）。
 * 时间是传入的现在时：now 可以是毫秒数、Date 或返回毫秒数的函数。
 */
import fs from 'node:fs'
import path from 'node:path'
import { createHash, randomBytes } from 'node:crypto'

import { createTokenStore } from './token.js'

export const CONTRACT_VERSION = 'fish-memory/contract@1'
export const COGNITION_KINDS = Object.freeze(['judgment', 'reflection', 'verification'])

const PACK_ID_RE = /^p-[a-z0-9]{4,32}$/
const CHANGE_SCHEMA = 'fish-memory/change-requests@1'
const QUOTA_DEFAULTS = Object.freeze({ defaultQuota: 6, maxChars: 800, minScore: 0.15, halfLifeDays: 30 })
const CARD_KINDS = Object.freeze(['memory', 'persona', 'character'])
const MAX_TRACE_CHAIN = 64

// ---------------------------------------------------------------- 纯工具

function toMs(value, fallback = Date.now()) {
  if (value instanceof Date) return value.getTime()
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return fallback
}

function hashText(text) {
  return `sha256:${createHash('sha256').update(String(text ?? ''), 'utf8').digest('hex')}`
}

/** 旧数据里可能存的是不带前缀的 hex；比对时两种都接受，别因为格式把链判死。 */
function hashMatches(stored, computed) {
  const left = String(stored ?? '').trim()
  const right = String(computed ?? '').trim()
  if (!left || !right) return false
  if (left === right) return true
  return left.replace(/^sha256:/i, '') === right.replace(/^sha256:/i, '')
}

function clipText(value, maxChars) {
  const text = String(value ?? '').trim()
  const max = Math.max(1, Number(maxChars) || QUOTA_DEFAULTS.maxChars)
  return text.length <= max ? text : `${text.slice(0, Math.max(0, max - 1))}…`
}

/** 证据正文不 trim：content_hash 是按原文算的，展示时改一个空格就对不上了。 */
function clipRaw(value, maxChars) {
  const text = String(value ?? '')
  const max = Math.max(1, Number(maxChars) || QUOTA_DEFAULTS.maxChars)
  return text.length <= max ? text : `${text.slice(0, Math.max(0, max - 1))}…`
}

function newId(prefix) {
  return `${prefix}_${randomBytes(5).toString('hex')}`
}

/** readJsonl 新接口返回 { rows, bad }，旧接口返回数组；这里统一成数组再遍历。 */
function rowsOf(value) {
  if (Array.isArray(value)) return value
  if (value && Array.isArray(value.rows)) return value.rows
  if (value && Array.isArray(value.items)) return value.items
  return []
}

/** 来源既可能是数组，也可能是单个字符串；缺字段时返回空数组，绝不当成「有来源」。 */
function normalizeSources(value) {
  if (Array.isArray(value)) {
    return value.map((item) => String(item ?? '').trim()).filter(Boolean).slice(0, 50)
  }
  if (typeof value === 'string' && value.trim()) return [value.trim()]
  return []
}

function sourcesOf(row) {
  if (!row || typeof row !== 'object') return []
  return normalizeSources(row.source_event_ids ?? row.sourceEventIds ?? row.evidence ?? row.sources)
}

function contentOf(row) {
  if (!row || typeof row !== 'object') return ''
  return String(row.content ?? row.text ?? '')
}

function versionOf(result) {
  const value = result?.version ?? result?.newVersion ?? result?.card?.version ?? null
  const number = Number(value)
  return Number.isFinite(number) ? number : null
}

function pathSource(value) {
  if (typeof value === 'function') {
    try {
      return value() ?? {}
    } catch {
      return {}
    }
  }
  return value && typeof value === 'object' ? value : {}
}

function firstFile(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return path.resolve(value)
  }
  return null
}

function resolveQuota(quota, askedLimit) {
  const config = quota && typeof quota === 'object' ? quota : {}
  const configured = Number(config.defaultQuota ?? config.retrievalQuota ?? QUOTA_DEFAULTS.defaultQuota)
  const asked = Number(askedLimit)
  let limit = Number.isFinite(asked) && asked > 0 ? Math.floor(asked) : Math.floor(configured)
  if (!Number.isFinite(limit) || limit < 1) limit = QUOTA_DEFAULTS.defaultQuota
  limit = Math.min(50, limit)
  const rawMaxChars = Number(config.maxChars ?? config.retrievalMaxChars ?? QUOTA_DEFAULTS.maxChars)
  const maxChars = Number.isFinite(rawMaxChars)
    ? Math.max(20, Math.min(8000, rawMaxChars))
    : QUOTA_DEFAULTS.maxChars
  const rawMinScore = Number(config.minScore ?? config.retrievalMinScore ?? QUOTA_DEFAULTS.minScore)
  const minScore = Number.isFinite(rawMinScore) ? Math.max(0, Math.min(1, rawMinScore)) : QUOTA_DEFAULTS.minScore
  const rawHalfLife = Number(config.halfLifeDays ?? QUOTA_DEFAULTS.halfLifeDays)
  const halfLifeDays = Number.isFinite(rawHalfLife) && rawHalfLife > 0 ? rawHalfLife : QUOTA_DEFAULTS.halfLifeDays
  // halfLifeDays 保留在配额里给调用方参考；字面检索分数不按时间衰减，
  // 否则同一句话的分数会随「现在」漂移，证据之间没法比较。
  return { limit, maxChars, minScore, halfLifeDays }
}

/** 查询词块：中文 bigram（单字查询保留单字）、ASCII 词（≥2）。 */
function queryTerms(query) {
  const text = String(query ?? '').toLowerCase()
  const terms = new Set()
  for (const word of text.match(/[a-z0-9_]{2,}/g) ?? []) terms.add(word)
  for (const run of text.match(/[\u4e00-\u9fff]+/g) ?? []) {
    if (run.length === 1) terms.add(run)
    else for (let index = 0; index < run.length - 1; index += 1) terms.add(run.slice(index, index + 2))
  }
  return [...terms]
}

function compactText(value) {
  return String(value ?? '').toLowerCase().replace(/[^\u4e00-\u9fffa-z0-9]/g, '')
}

function relevanceOf(query, content) {
  const terms = queryTerms(query)
  if (!terms.length) return 0
  const haystack = String(content ?? '').toLowerCase()
  if (!haystack) return 0
  let hit = 0
  for (const term of terms) if (haystack.includes(term)) hit += 1
  if (hit === 0) return 0
  let score = hit / terms.length
  const whole = compactText(query)
  // 整句也出现时给一点加成：避免「每个字都撞上」的碎片排到整句命中前面。
  if (whole && compactText(haystack).includes(whole)) score = Math.min(1, score + 0.25)
  return score
}

function roundScore(score) {
  return Math.round(Number(score) * 10000) / 10000
}

// ---------------------------------------------------------------- 工厂

/**
 * @param {object} options
 * @param {object} [options.store]  lib/store 的读写信封（readJsonl/appendJsonl/readJson/writeJson）
 * @param {object} [options.paths]  packPaths 的结果，至少要有 root
 * @param {object} [options.filePath] 五个数据文件的路径（events/memories/cognitions/seals/changes）
 * @param {object} [options.audit]   { append(record) }；没有就跳过审计
 * @param {Function|number|Date} [options.now] 现在时
 * @param {object} [options.quota]   { defaultQuota, maxChars, minScore, halfLifeDays }
 * @param {object} [options.tokenStore] 可注入的令牌库；默认自己建一个内存态的
 */
export function createContract(options = {}) {
  const store = options.store ?? null
  const filePath = pathSource(options.filePath)
  const paths = pathSource(options.paths)
  const clock = typeof options.now === 'function' ? options.now : () => options.now
  const nowMs = () => toMs(clock())
  const nowIso = (ms = nowMs()) => new Date(ms).toISOString()
  const quotaConfig = options.quota && typeof options.quota === 'object' ? options.quota : {}

  const root = firstFile(filePath.root, filePath.packRoot, paths.root, paths.packRoot)
  const rootOf = (name) => (root ? path.join(root, name) : null)
  const files = {
    root,
    events: firstFile(filePath.events, filePath.eventsFile, paths.events) ?? rootOf('events.jsonl'),
    memories: firstFile(filePath.memories, filePath.memoriesFile, paths.memories) ?? rootOf('memories.jsonl'),
    cognitions: firstFile(filePath.cognitions, filePath.cognitionsFile, paths.cognitions) ?? rootOf('cognitions.jsonl'),
    seals: firstFile(filePath.seals, filePath.sealsFile, paths.seals) ?? rootOf('seals.jsonl'),
    changes:
      firstFile(filePath.changes, filePath.changeRequests, filePath.requests, paths.changes, paths.changeRequests) ??
      rootOf('change-requests.json'),
  }

  // 记忆卡的长期记忆也是证据来源：契约 recall 必须查得到卡片里已有的东西，而不只是流水
  const memoryCardPayload = () => {
    const file = root ? path.join(root, 'cards', 'memory.json') : null
    if (!file) return null
    try {
      const card = store?.readJson ? store.readJson(file, null) : JSON.parse(fs.readFileSync(file, 'utf8'))
      return card?.payload ?? null
    } catch {
      return null
    }
  }

  const packId = (() => {
    const explicit = String(options.packId ?? paths.packId ?? filePath.packId ?? '').trim()
    if (explicit) return explicit
    if (root && PACK_ID_RE.test(path.basename(root))) return path.basename(root)
    return 'self'
  })()

  const tokenStore =
    options.tokenStore ??
    options.tokens ??
    createTokenStore({
      now: () => nowMs(),
      ttlMinutes: Number(quotaConfig.tokenTtlMinutes ?? options.tokenTtlMinutes ?? 10),
    })

  // -------------------------------------------------------------- 读写信封

  function fallbackReadJsonl(file) {
    try {
      const text = fs.readFileSync(file, 'utf8')
      const rows = []
      let bad = 0
      for (const line of text.split('\n')) {
        const trimmed = line.trim()
        if (!trimmed) continue
        try {
          rows.push(JSON.parse(trimmed))
        } catch {
          bad += 1
        }
      }
      return { rows, bad }
    } catch {
      return { rows: [], bad: 0 }
    }
  }

  function readRows(file) {
    if (!file) return []
    try {
      const value =
        typeof store?.readJsonl === 'function' ? store.readJsonl(file) : fallbackReadJsonl(file)
      return rowsOf(value)
    } catch {
      return []
    }
  }

  function readJsonFile(file, fallback = null) {
    if (!file) return fallback
    try {
      if (typeof store?.readJson === 'function') {
        const value = store.readJson(file, fallback)
        return value ?? fallback
      }
      const text = fs.readFileSync(file, 'utf8')
      if (!text.trim()) return fallback
      return JSON.parse(text)
    } catch {
      return fallback
    }
  }

  function writeJsonFile(file, value) {
    if (!file) return false
    try {
      if (typeof store?.writeJson === 'function') {
        const result = store.writeJson(file, value, { backup: true, now: nowMs() })
        // 新 store 用 {ok:false,reason} 报告失败，不能把失败当成功继续往下写。
        if (result && result.ok === false) return false
      } else {
        fs.mkdirSync(path.dirname(file), { recursive: true })
        const tmp = `${file}.tmp-${process.pid}-${Date.now()}`
        fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
        fs.renameSync(tmp, file)
      }
      return true
    } catch {
      return false
    }
  }

  function appendRow(file, row) {
    if (!file) return false
    try {
      if (typeof store?.appendJsonl === 'function') {
        const result = store.appendJsonl(file, row)
        if (result && result.ok === false) return false
      } else {
        fs.mkdirSync(path.dirname(file), { recursive: true })
        fs.appendFileSync(file, `${JSON.stringify(row)}\n`, 'utf8')
      }
      return true
    } catch {
      return false
    }
  }

  /** 审计只是旁路：链坏了不该让契约写不进去；链校验由 audit 自己报。 */
  function auditEvent(method, ok, detail = {}) {
    const record = { action: `contract-${method}`, ok: Boolean(ok), ...detail }
    try {
      if (typeof options.audit?.append === 'function') options.audit.append(record)
      else if (typeof options.audit === 'function') options.audit(record)
    } catch {
      /* 审计失败不阻断主流程 */
    }
  }

  // -------------------------------------------------------------- 文件与封存

  /** 封存记录按发生顺序折叠：后一条 restore 解除，后一条 seal 覆盖。 */
  function sealedIds(file = files.seals) {
    const set = new Set()
    for (const row of readRows(file)) {
      if (!row || typeof row !== 'object') continue
      const target = String(row.record_id ?? row.target_id ?? row.target ?? '').trim()
      if (!target) continue
      if (row.op === 'restore') set.delete(target)
      else if (row.op === 'seal') set.add(target)
    }
    return set
  }

  function lookupRecord(recordId) {
    const wanted = String(recordId ?? '').trim()
    if (!wanted) return null
    for (const [kind, file] of [
      ['event', files.events],
      ['memory', files.memories],
      ['cognition', files.cognitions],
    ]) {
      const row = readRows(file).find((item) => String(item?.id ?? '') === wanted)
      if (row) return { kind, record: row }
    }
    return null
  }

  function changeDoc() {
    const stored = readJsonFile(files.changes, null)
    if (Array.isArray(stored)) return { schema: CHANGE_SCHEMA, items: stored }
    if (stored && Array.isArray(stored.items)) {
      return { ...stored, schema: stored.schema ?? CHANGE_SCHEMA, items: stored.items.slice() }
    }
    return { schema: CHANGE_SCHEMA, items: [] }
  }

  function writeChangeDoc(doc) {
    return writeJsonFile(files.changes, { schema: CHANGE_SCHEMA, items: doc.items })
  }

  // -------------------------------------------------------------- 检索

  function recallFiles(target, input = {}) {
    const query = String(input.query ?? '')
    const quota = resolveQuota(quotaConfig, input.limit)
    const sealed = sealedIds(target.seals)
    const hits = []

    const collect = (file, pick) => {
      for (const row of readRows(file)) {
        if (!row || typeof row !== 'object') continue
        const recordId = String(row.id ?? '').trim()
        if (!recordId || sealed.has(recordId)) continue
        const content = String(pick(row) ?? '')
        if (!content.trim()) continue
        const relevance = relevanceOf(query, content)
        if (relevance <= 0) continue
        const sources = sourcesOf(row)
        const verified = sources.length > 0
        const score = roundScore(relevance * (verified ? 1 : 0.5))
        if (score <= 0 || score < quota.minScore) continue
        const storedHash = String(row.content_hash ?? '').trim()
        hits.push({
          id: recordId,
          content,
          content_hash: storedHash || hashText(content),
          source_event_ids: sources,
          verified,
          score,
        })
      }
    }

    collect(target.memories, (row) => row.text ?? row.content)
    collect(target.cognitions, (row) => row.content ?? row.text)

    // 卡片里的长期记忆：没有 evidence 的按 unverified 降权，与「有来源才算证据」一致
    for (const row of memoryCardPayload()?.longTerm ?? []) {
      if (!row || typeof row !== 'object') continue
      const recordId = String(row.id ?? '').trim()
      if (!recordId || sealed.has(recordId)) continue
      const content = String(row.text ?? '')
      const relevance = relevanceOf(query, content)
      if (!content.trim() || relevance <= 0) continue
      const sources = Array.isArray(row.evidence) ? row.evidence : []
      const verified = sources.length > 0
      const score = roundScore(relevance * (verified ? 1 : 0.5))
      if (score <= 0 || score < quota.minScore) continue
      hits.push({ id: recordId, content, content_hash: hashText(content), source_event_ids: sources, verified, score })
    }

    // 同内容（content_hash 相同）只留分数最高的一条，避免同一句话说两遍。
    const best = new Map()
    let deduped = 0
    for (const hit of hits) {
      const key = hit.content_hash
      const previous = best.get(key)
      if (!previous) {
        best.set(key, hit)
        continue
      }
      deduped += 1
      if (hit.score > previous.score) best.set(key, hit)
    }

    const sorted = [...best.values()].sort(
      (left, right) => right.score - left.score || String(left.id).localeCompare(String(right.id)),
    )
    const picked = sorted.slice(0, quota.limit)
    const cappedOut = Math.max(0, sorted.length - picked.length)
    const evidence = picked.map((hit) => ({ ...hit, content: clipRaw(hit.content, quota.maxChars) }))
    const unverified = evidence.filter((row) => !row.verified).length

    let reason
    if (evidence.length === 0) {
      reason = `没有够格的证据（minScore=${quota.minScore}）`
    } else {
      reason = `命中 ${evidence.length} 条`
      if (unverified > 0) reason += `（其中 ${unverified} 条无来源，已标 unverified 并降权）`
    }
    if (deduped > 0) reason += `；同内容去重 ${deduped} 条`
    if (cappedOut > 0) reason += `；超出配额 ${cappedOut} 条`

    return {
      ok: true,
      evidence,
      quota_used: evidence.length,
      quota_limit: quota.limit,
      deduped,
      capped_out: cappedOut,
      reason,
    }
  }

  function walkToEvents(roots, chain, maps) {
    if (!roots.length) return false
    const seen = new Set()
    const queue = roots.map((id) => ({ id, depth: 0 }))
    let reachable = true
    let hitEvent = false
    while (queue.length > 0 && chain.length < MAX_TRACE_CHAIN) {
      const { id: sourceId, depth } = queue.shift()
      if (!sourceId || seen.has(sourceId)) continue
      seen.add(sourceId)
      const event = maps.events.get(sourceId)
      if (event) {
        hitEvent = true
        chain.push(chainEntry('event', event))
        continue
      }
      const memory = maps.memories.get(sourceId)
      const cognition = maps.cognitions.get(sourceId)
      const parent = memory ?? cognition
      if (!parent || depth > 6) {
        chain.push({ id: sourceId, kind: null, missing: true, verified: false })
        reachable = false
        continue
      }
      chain.push(chainEntry(memory ? 'memory' : 'cognition', parent))
      for (const next of sourcesOf(parent)) queue.push({ id: next, depth: depth + 1 })
    }
    // 链长得离谱按「没走到头」处理，不在这里无限展开。
    if (queue.length > 0) reachable = false
    // 至少要真的落到一条 events.jsonl 里的记录，才算「回到了原事件」。
    return reachable && hitEvent
  }

  function chainEntry(kind, row) {
    const content = contentOf(row)
    const stored = String(row?.content_hash ?? '').trim()
    const contentHashOk = stored ? hashMatches(stored, hashText(content)) : null
    return {
      id: String(row?.id ?? ''),
      kind,
      content,
      content_hash: stored || hashText(content),
      content_hash_ok: contentHashOk,
      // 旧接口叫 verified：有封条且对得上，或本来就存的是原事件。
      verified: contentHashOk === null ? kind === 'event' : contentHashOk,
      at: row?.at ?? row?.created_at ?? row?.event_at ?? null,
    }
  }

  // -------------------------------------------------------------- 路径与跨包

  function deriveStateDir() {
    const explicit = firstFile(options.stateDir, filePath.stateDir, paths.stateDir)
    if (explicit) return explicit
    if (!root) return null
    const absolute = path.resolve(root)
    const parent = path.dirname(absolute)
    if (path.basename(parent) === 'packs') return path.dirname(parent)
    try {
      if (fs.existsSync(path.join(absolute, 'packs'))) return absolute
    } catch {
      /* 读不到就当推不出来 */
    }
    return null
  }

  function filesUnder(directory) {
    const base = path.resolve(directory)
    return {
      root: base,
      events: path.join(base, 'events.jsonl'),
      memories: path.join(base, 'memories.jsonl'),
      cognitions: path.join(base, 'cognitions.jsonl'),
      seals: path.join(base, 'seals.jsonl'),
      changes: path.join(base, 'change-requests.json'),
    }
  }

  /** 只允许合法包 id；目标包按状态目录的固定布局定位，绝不接受调用方递来的裸路径。 */
  function targetFilesFor(targetPersonaId) {
    const target = String(targetPersonaId ?? '').trim()
    if (!PACK_ID_RE.test(target)) return null
    if (target === packId) return files
    for (const resolver of [options.resolvePackPaths, options.packPathsFor, filePath.resolvePack, paths.resolvePack]) {
      if (typeof resolver !== 'function') continue
      try {
        const value = resolver(target)
        const resolvedRoot = typeof value === 'string' ? value : pathSource(value).root
        if (resolvedRoot) return filesUnder(resolvedRoot)
      } catch {
        /* 换下一个解析器 */
      }
    }
    if (options.targets && typeof options.targets === 'object' && options.targets[target]) {
      const value = options.targets[target]
      const resolvedRoot = typeof value === 'string' ? value : pathSource(value).root
      if (resolvedRoot) return filesUnder(resolvedRoot)
    }
    const stateDir = deriveStateDir()
    if (!stateDir) return null
    return filesUnder(path.join(stateDir, 'packs', target))
  }

  function callbackOf(callbacks, input, name) {
    if (typeof callbacks === 'function') return callbacks
    if (callbacks && typeof callbacks[name] === 'function') return callbacks[name]
    if (input && typeof input === 'object' && typeof input[name] === 'function') return input[name]
    return null
  }

  // -------------------------------------------------------------- 1. 事件

  function appendEvent(input = {}) {
    const content = String(input.content ?? '')
    if (!content.trim()) {
      auditEvent('append_event', false, { reason: 'empty-content' })
      return { ok: false, reason: 'empty-content' }
    }
    const record = {
      id: newId('evt'),
      type: 'event',
      layer: 'L0',
      content,
      content_hash: hashText(content),
      source_event_ids: normalizeSources(input.sourceEventIds),
      source: String(input.source ?? 'contract').trim() || 'contract',
      status: 'active',
      at: nowIso(),
    }
    if (!appendRow(files.events, record)) {
      auditEvent('append_event', false, { reason: 'write-failed', id: record.id })
      return { ok: false, reason: 'write-failed' }
    }
    auditEvent('append_event', true, { id: record.id, content_hash: record.content_hash })
    return { ok: true, id: record.id, content_hash: record.content_hash }
  }

  // -------------------------------------------------------------- 2. 检索

  function recall(input = {}) {
    return recallFiles(files, input)
  }

  // -------------------------------------------------------------- 3. 溯源

  function trace(input = {}) {
    const recordId = String(input.id ?? input.recordId ?? '').trim()
    if (!recordId) return { ok: false, reason: 'need-id' }
    const found = lookupRecord(recordId)
    if (!found) return { ok: false, reason: 'not-found', id: recordId }

    const record = found.record
    const content = contentOf(record)
    const stored = String(record.content_hash ?? '').trim()
    const contentHashOk = stored ? hashMatches(stored, hashText(content)) : null
    const sources = sourcesOf(record)
    const eventMap = new Map(
      readRows(files.events)
        .map((row) => [String(row?.id ?? ''), row])
        .filter(([key]) => key),
    )
    const memoryMap = new Map(
      readRows(files.memories)
        .map((row) => [String(row?.id ?? ''), row])
        .filter(([key]) => key),
    )
    const cognitionMap = new Map(
      readRows(files.cognitions)
        .map((row) => [String(row?.id ?? ''), row])
        .filter(([key]) => key),
    )

    const chain = []
    const reachable = found.kind === 'event'
      ? true
      : walkToEvents(sources, chain, { events: eventMap, memories: memoryMap, cognitions: cognitionMap })
    const status = sealedIds().has(recordId) ? 'sealed' : String(record.status ?? 'active')

    return {
      ok: true,
      origin: {
        id: recordId,
        kind: found.kind,
        content,
        content_hash: stored || hashText(content),
        content_hash_ok: contentHashOk,
        source_event_ids: sources,
        at: record.at ?? record.created_at ?? record.event_at ?? null,
        status,
      },
      chain,
      content_hash_ok: contentHashOk,
      reachable_to_origin: reachable,
    }
  }

  // -------------------------------------------------------------- 4. 认知

  function submitCognition(input = {}) {
    const kind = String(input.kind ?? '').trim()
    if (!COGNITION_KINDS.includes(kind)) {
      auditEvent('submit_cognition', false, { reason: 'bad-kind', kind })
      return { ok: false, reason: 'bad-kind', allowed: [...COGNITION_KINDS] }
    }
    const content = String(input.content ?? '')
    if (!content.trim()) {
      auditEvent('submit_cognition', false, { reason: 'empty-content', kind })
      return { ok: false, reason: 'empty-content' }
    }
    const sources = normalizeSources(input.sourceEventIds)
    if (sources.length > 0) {
      const known = new Set(readRows(files.events).map((row) => String(row?.id ?? '')))
      const unknown = sources.filter((sourceId) => !known.has(sourceId))
      if (unknown.length > 0) {
        auditEvent('submit_cognition', false, { reason: 'unknown-source', unknown })
        return { ok: false, reason: 'unknown-source', unknown }
      }
    }

    const status = sources.length > 0 ? 'active' : 'unverified'
    const rawConfidence = Number(input.confidence ?? 0.5)
    const record = {
      id: newId('cog'),
      layer: 'L2',
      kind,
      content,
      content_hash: hashText(content),
      source_event_ids: sources,
      confidence: Number.isFinite(rawConfidence) ? Math.max(0, Math.min(1, rawConfidence)) : 0.5,
      status,
      at: nowIso(),
    }
    if (!appendRow(files.cognitions, record)) {
      auditEvent('submit_cognition', false, { reason: 'write-failed', kind })
      return { ok: false, reason: 'write-failed' }
    }
    auditEvent('submit_cognition', true, {
      id: record.id,
      kind,
      sources: sources.length,
      status,
    })
    return { ok: true, id: record.id, status }
  }

  // -------------------------------------------------------------- 5. 人格变更申请

  function requestPersonaChange(input = {}) {
    const target = String(input.target ?? '').trim()
    if (!target) {
      auditEvent('request_persona_change', false, { reason: 'need-target' })
      return { ok: false, reason: 'need-target' }
    }
    if (!CARD_KINDS.includes(target)) {
      auditEvent('request_persona_change', false, { reason: 'bad-target', target })
      return { ok: false, reason: 'bad-target', allowed: [...CARD_KINDS] }
    }
    const doc = changeDoc()
    const stamp = nowIso()
    const record = {
      id: newId('cr'),
      target,
      change: input.change && typeof input.change === 'object' ? input.change : null,
      evidence: normalizeSources(input.evidence).slice(0, 20),
      reason: clipText(input.reason, 400),
      state: 'pending',
      at: stamp,
      // 页面按 created_at 显示时间，保留同义字段不额外增加状态文件。
      created_at: stamp,
      applied_version: null,
    }
    doc.items.push(record)
    if (!writeChangeDoc(doc)) {
      auditEvent('request_persona_change', false, { reason: 'write-failed', target })
      return { ok: false, reason: 'write-failed' }
    }
    // 只登记，绝不自动改人格卡。
    auditEvent('request_persona_change', true, { id: record.id, target })
    return { ok: true, id: record.id, state: 'pending' }
  }

  function listPersonaChanges(state) {
    const wanted = typeof state === 'string' ? state.trim() : String(state?.state ?? '').trim()
    const doc = changeDoc()
    const items = wanted ? doc.items.filter((row) => row?.state === wanted) : doc.items
    return {
      ok: true,
      items,
      total: doc.items.length,
      pending: doc.items.filter((row) => row?.state === 'pending').length,
    }
  }

  function decidePersonaChange(idOrInput, approve, note) {
    let recordId
    let approved
    let noteText
    if (idOrInput && typeof idOrInput === 'object') {
      recordId = String(idOrInput.id ?? idOrInput.requestId ?? '').trim()
      approved = idOrInput.approve !== false
      noteText = clipText(idOrInput.note ?? '', 200)
    } else {
      recordId = String(idOrInput ?? '').trim()
      approved = approve !== false
      noteText = clipText(note ?? '', 200)
    }
    if (!recordId) {
      auditEvent('decide_persona_change', false, { reason: 'need-id' })
      return { ok: false, reason: 'need-id' }
    }

    const doc = changeDoc()
    const index = doc.items.findIndex((row) => row?.id === recordId)
    if (index < 0) {
      auditEvent('decide_persona_change', false, { reason: 'not-found', id: recordId })
      return { ok: false, reason: 'not-found', id: recordId }
    }
    const current = doc.items[index]
    if (current.state !== 'pending') {
      auditEvent('decide_persona_change', false, {
        reason: 'already-decided',
        id: recordId,
        state: current.state,
      })
      return { ok: false, reason: 'already-decided', id: recordId, state: current.state }
    }

    const stamp = nowIso()
    doc.items[index] = {
      ...current,
      state: approved ? 'approved' : 'denied',
      decided_at: stamp,
      note: noteText,
      applied: false,
    }
    if (!writeChangeDoc(doc)) {
      auditEvent('decide_persona_change', false, { reason: 'write-failed', id: recordId })
      return { ok: false, reason: 'write-failed' }
    }
    const state = doc.items[index].state
    // 批准 ≠ 自动改卡：落地还要单独调 applyPersonaChange。
    auditEvent('decide_persona_change', true, { id: recordId, state })
    return { ok: true, id: recordId, state }
  }

  function applyPersonaChange(input = {}, callbacks) {
    const recordId = String(input?.id ?? input?.requestId ?? '').trim()
    if (!recordId) {
      auditEvent('apply_persona_change', false, { reason: 'need-id' })
      return { ok: false, reason: 'need-id' }
    }
    const doc = changeDoc()
    const index = doc.items.findIndex((row) => row?.id === recordId)
    if (index < 0) {
      auditEvent('apply_persona_change', false, { reason: 'not-found', id: recordId })
      return { ok: false, reason: 'not-found', id: recordId }
    }
    const request = doc.items[index]
    if (request.state === 'applied') {
      auditEvent('apply_persona_change', false, { reason: 'already-applied', id: recordId })
      return { ok: false, reason: 'already-applied', id: recordId }
    }
    if (request.state !== 'approved') {
      auditEvent('apply_persona_change', false, {
        reason: 'not-approved',
        id: recordId,
        state: request.state,
      })
      return { ok: false, reason: 'not-approved', id: recordId, state: request.state }
    }
    if (!request.change || typeof request.change !== 'object' || Object.keys(request.change).length === 0) {
      auditEvent('apply_persona_change', false, { reason: 'change-empty', id: recordId })
      return { ok: false, reason: 'change-empty', id: recordId }
    }
    const applyCard = callbackOf(callbacks, input, 'applyCard')
    if (!applyCard) {
      auditEvent('apply_persona_change', false, { reason: 'unsupported', id: recordId })
      return { ok: false, reason: 'unsupported', id: recordId }
    }

    const kind = request.target === 'character' ? 'character' : request.target === 'memory' ? 'memory' : 'persona'
    let result
    try {
      result = applyCard({ kind, change: request.change, reason: request.reason ?? '' })
    } catch (error) {
      auditEvent('apply_persona_change', false, { reason: 'apply-failed', id: recordId })
      return { ok: false, reason: 'apply-failed', id: recordId, message: String(error?.message ?? error) }
    }
    if (!result || result.ok === false) {
      auditEvent('apply_persona_change', false, { reason: result?.reason ?? 'apply-failed', id: recordId })
      return { ok: false, reason: result?.reason ?? 'apply-failed', id: recordId }
    }

    const version = versionOf(result)
    doc.items[index] = {
      ...request,
      state: 'applied',
      applied: true,
      applied_at: nowIso(),
      applied_version: version,
    }
    if (!writeChangeDoc(doc)) {
      auditEvent('apply_persona_change', false, { reason: 'write-failed', id: recordId })
      return { ok: false, reason: 'write-failed', id: recordId }
    }
    auditEvent('apply_persona_change', true, { id: recordId, kind, version })
    return { ok: true, id: recordId, version }
  }

  // -------------------------------------------------------------- 6. 跨人格

  function crossPersonaRequest(input = {}) {
    const target = String(input.targetPersonaId ?? input.target ?? '').trim()
    if (!target) {
      auditEvent('cross_persona_request', false, { reason: 'need-target' })
      return { ok: false, reason: 'need-target' }
    }
    const result = tokenStore.request({ from: packId, to: target, reason: input.reason })
    if (!result?.ok) {
      auditEvent('cross_persona_request', false, { target, reason: result?.reason ?? 'request-failed' })
      return { ok: false, reason: result?.reason ?? 'request-failed' }
    }
    auditEvent('cross_persona_request', true, { id: result.id, target })
    return { ok: true, id: result.id, state: 'pending' }
  }

  function crossPersonaConfirm(idOrInput, approve) {
    let requestId
    let approved
    if (idOrInput && typeof idOrInput === 'object') {
      requestId = String(idOrInput.id ?? idOrInput.requestId ?? '').trim()
      approved = idOrInput.approve !== false
    } else {
      requestId = String(idOrInput ?? '').trim()
      approved = approve !== false
    }
    if (!requestId) {
      auditEvent('cross_persona_confirm', false, { reason: 'need-id' })
      return { ok: false, reason: 'need-id' }
    }
    const result = tokenStore.confirm(requestId, { approve: approved })
    if (!result?.ok) {
      auditEvent('cross_persona_confirm', false, { id: requestId, reason: result?.reason ?? 'confirm-failed' })
      return { ok: false, reason: result?.reason ?? 'confirm-failed' }
    }
    if (!result.token) {
      auditEvent('cross_persona_confirm', true, { id: requestId, state: 'denied' })
      return { ok: true, state: 'denied' }
    }
    auditEvent('cross_persona_confirm', true, { id: requestId, state: 'approved' })
    return { ok: true, token: result.token, expiresAt: result.expiresAt }
  }

  function crossPersonaList() {
    const pending = tokenStore.list()
    return { ok: true, pending: Array.isArray(pending) ? pending : [] }
  }

  function crossPersonaRead(input = {}) {
    const tokenValue = String(input.token ?? input.grant ?? '').trim()
    const askedTarget = String(input.targetPersonaId ?? input.target ?? '').trim()
    const checked = tokenStore.verify(tokenValue, askedTarget ? { to: askedTarget } : {})
    if (!checked.ok) {
      auditEvent('cross_persona_read', false, { reason: 'token-invalid' })
      return { ok: false, reason: 'token-invalid' }
    }
    const request = checked.request ?? {}
    const target = askedTarget || String(request.to ?? request.targetPersonaId ?? '')
    // 一次性：先作废，再读；失败也不留可重放的票。
    const consumed = tokenStore.consume(tokenValue, askedTarget ? { to: askedTarget } : {})
    if (!consumed.ok) {
      auditEvent('cross_persona_read', false, { target, reason: 'token-invalid' })
      return { ok: false, reason: 'token-invalid' }
    }

    const query = String(input.query ?? request.reason ?? '')
    const targetFiles = targetFilesFor(target)
    // 跨包读取只给「对方的 recall 结果」，绝不把卡片正文带出来。
    let data
    if (!targetFiles) {
      const quota = resolveQuota(quotaConfig, input.limit)
      data = {
        personaId: target || null,
        query,
        evidence: [],
        quota_used: 0,
        quota_limit: quota.limit,
        deduped: 0,
        capped_out: 0,
        reason: 'target-unavailable',
        unavailable: true,
      }
    } else {
      const recalled = recallFiles(targetFiles, { query, limit: input.limit })
      data = {
        personaId: target,
        query,
        evidence: recalled.evidence,
        quota_used: recalled.quota_used,
        quota_limit: recalled.quota_limit,
        deduped: recalled.deduped,
        capped_out: recalled.capped_out,
        reason: recalled.reason,
      }
    }
    auditEvent('cross_persona_read', true, { target, used: data.quota_used })
    return { ok: true, data, consumed: true }
  }

  // -------------------------------------------------------------- 7. 封存 / 恢复

  function sealOrRestore(op, input = {}) {
    const recordId = String(input.id ?? input.recordId ?? '').trim()
    if (!recordId) {
      auditEvent(op, false, { reason: 'need-id' })
      return { ok: false, reason: 'need-id' }
    }
    if (!lookupRecord(recordId)) {
      auditEvent(op, false, { reason: 'not-found', id: recordId })
      return { ok: false, reason: 'not-found', id: recordId }
    }
    const sealed = sealedIds().has(recordId)
    if (op === 'seal' && sealed) return { ok: true, id: recordId, status: 'sealed', already: true }
    if (op === 'restore' && !sealed) return { ok: true, id: recordId, status: 'active', already: true }

    const reason = clipText(input.reason, 300)
    const record = {
      id: newId(op === 'seal' ? 'seal' : 'restore'),
      record_id: recordId,
      target_id: recordId,
      op,
      reason,
      at: nowIso(),
      content_hash: hashText(`${op}:${recordId}:${reason}`),
    }
    if (!appendRow(files.seals, record)) {
      auditEvent(op, false, { reason: 'write-failed', id: recordId })
      return { ok: false, reason: 'write-failed', id: recordId }
    }
    auditEvent(op, true, { id: recordId, reason })
    return { ok: true, id: recordId, status: op === 'seal' ? 'sealed' : 'active' }
  }

  function seal(input = {}) {
    return sealOrRestore('seal', input)
  }

  function restore(input = {}) {
    return sealOrRestore('restore', input)
  }

  // -------------------------------------------------------------- 8. 回滚

  function rollback(input = {}, callbacks) {
    const cardKind = String(input.cardKind ?? input.kind ?? '').trim()
    if (!cardKind) {
      auditEvent('rollback', false, { reason: 'need-kind' })
      return { ok: false, reason: 'need-kind' }
    }
    if (!CARD_KINDS.includes(cardKind)) {
      auditEvent('rollback', false, { reason: 'bad-kind', kind: cardKind })
      return { ok: false, reason: 'bad-kind', allowed: [...CARD_KINDS] }
    }
    const toVersion = Number(input.toVersion)
    if (!Number.isInteger(toVersion) || toVersion < 1) {
      auditEvent('rollback', false, { reason: 'bad-version', kind: cardKind })
      return { ok: false, reason: 'bad-version', kind: cardKind }
    }
    const rollbackCard = callbackOf(callbacks, input, 'rollbackCard')
    if (!rollbackCard) {
      auditEvent('rollback', false, { reason: 'unsupported', kind: cardKind })
      return { ok: false, reason: 'unsupported', kind: cardKind }
    }

    let result
    try {
      result = rollbackCard({ kind: cardKind, toVersion, reason: input.reason ?? '' })
    } catch (error) {
      auditEvent('rollback', false, { reason: 'rollback-failed', kind: cardKind })
      return { ok: false, reason: 'rollback-failed', message: String(error?.message ?? error) }
    }
    if (!result || result.ok === false) {
      auditEvent('rollback', false, { reason: result?.reason ?? 'rollback-failed', kind: cardKind })
      return { ok: false, reason: result?.reason ?? 'rollback-failed' }
    }
    const version = versionOf(result)
    auditEvent('rollback', true, { kind: cardKind, toVersion, version })
    return { ok: true, version }
  }

  // -------------------------------------------------------------- 9. 状态

  function auditHealthy() {
    try {
      if (options.audit && typeof options.audit.verify === 'function') {
        const result = options.audit.verify()
        return result?.ok === true
      }
      if (options.audit && typeof options.audit.chainState === 'function') {
        const result = options.audit.chainState()
        return result?.ok !== false
      }
    } catch {
      return false
    }
    // 没接审计时没有「断链」可报；调用方看 status 时会给它自己传 audit。
    return true
  }

  function status() {
    const doc = changeDoc()
    const pending = tokenStore.list()
    return {
      ok: true,
      schema: CONTRACT_VERSION,
      events: readRows(files.events).length,
      memories: readRows(files.memories).length,
      cognitions: readRows(files.cognitions).length,
      seals: readRows(files.seals).length,
      pendingChanges: doc.items.filter((row) => row?.state === 'pending').length,
      pendingCross: Array.isArray(pending) ? pending.length : 0,
      auditOk: auditHealthy(),
    }
  }

  return {
    packId,
    appendEvent,
    recall,
    trace,
    submitCognition,
    requestPersonaChange,
    listPersonaChanges,
    decidePersonaChange,
    applyPersonaChange,
    crossPersonaRequest,
    crossPersonaConfirm,
    crossPersonaList,
    crossPersonaRead,
    seal,
    restore,
    rollback,
    status,
  }
}
