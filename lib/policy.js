/**
 * 鱼的记忆 · 版本化策略与确定性闸门
 *
 * 策略是「这轮该不该长」的唯一依据：一改规则就升版本，Mandate 记下当时是
 * 哪一版、哪条 hash 放行的，事后能复查。闸门里不调模型，只按顺序问问题。
 */
import { canonicalJson, sha256Hex } from './store.js'

export const POLICY_SCHEMA = 'fish-memory/policy@1'

/** 哪些来源的事件算「新事件」。默认把会话、助手、大肥鱼都算进来。 */
const DEFAULT_SOURCE_WHITELIST = ['user', 'assistant', 'session', 'dsh-fish', 'timer', 'persona']

const HOUR_MS = 60 * 60 * 1000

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

function numberOr(value, fallback) {
  const num = Number(value)
  return Number.isFinite(num) ? num : fallback
}

/** 安静时段统一成 HH:MM；空/非法一律当没设置。 */
function quietTime(value) {
  if (value == null) return null
  const text = String(value).trim()
  if (!text) return null
  const hit = /^(\d{1,2}):(\d{2})$/.exec(text)
  if (!hit) return null
  const hour = Number(hit[1])
  const minute = Number(hit[2])
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return null
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`
}

function minutesOf(value) {
  const normalized = quietTime(value)
  if (!normalized) return null
  const [hour, minute] = normalized.split(':').map(Number)
  return hour * 60 + minute
}

/** 跨午夜也要对：22:00–06:00 是「晚于 22 点或早于 6 点」，不是区间反转。 */
function inQuietHours(from, to, nowMs) {
  const start = minutesOf(from)
  const end = minutesOf(to)
  if (start == null || end == null) return false
  const date = new Date(nowMs)
  const current = date.getHours() * 60 + date.getMinutes()
  return start <= end ? current >= start && current < end : current >= start || current < end
}

function isOwnerEvent(event) {
  return Boolean(event?.isOwner) || event?.source === 'owner'
}

/** pending 的起点：显式字段优先，也认 { pending: date } 与 { pending: true, lastTickAt } 两种写法。 */
function pendingTimeOf(input) {
  if (!input || typeof input !== 'object') return null
  if (input.pendingAt != null) return input.pendingAt
  if (input.pendingSince != null) return input.pendingSince
  const pending = input.pending
  if (pending instanceof Date || typeof pending === 'string' || typeof pending === 'number') return pending
  if (pending && typeof pending === 'object' && pending.at != null) return pending.at
  if (pending === true) return input.lastTickAt ?? null
  return null
}

/**
 * 造一份策略。overrides 既可以是平铺的配置（引擎就是这么传的），
 * 也可以是 `{ rules: {...} }`；嵌套 rules 优先，未知键忽略。
 */
export function createPolicy(overrides = {}, now = Date.now()) {
  const source = overrides && typeof overrides === 'object' ? overrides : {}
  const nested = source.rules && typeof source.rules === 'object' ? source.rules : {}
  const raw = { ...source, ...nested }
  const quiet = raw.quietHours && typeof raw.quietHours === 'object' ? raw.quietHours : {}

  const rules = {
    enabled: raw.enabled !== false,
    acceptMode: raw.acceptMode === 'manual' ? 'manual' : 'auto',
    distillMinEvents: Math.max(0, Math.floor(numberOr(raw.distillMinEvents, 1))),
    maxObservationsPerDay: Math.max(0, Math.floor(numberOr(raw.maxObservationsPerDay, 6))),
    quietFrom: quietTime(raw.quietFrom ?? quiet.from),
    quietTo: quietTime(raw.quietTo ?? quiet.to),
    cooldownMs: Math.max(0, numberOr(raw.cooldownMs, HOUR_MS)),
    maxPendingMs: Math.max(0, numberOr(raw.maxPendingMs, 6 * HOUR_MS)),
    autoFallbackMs: Math.max(0, numberOr(raw.autoFallbackMs, 15 * 60 * 1000)),
    sourceWhitelist: Array.isArray(raw.sourceWhitelist)
      ? raw.sourceWhitelist.map((item) => String(item)).filter(Boolean)
      : [...DEFAULT_SOURCE_WHITELIST],
  }

  // 主人限定是可选规则：契约的 rules 列表里没有它，只有显式配置时才出现在卡上
  if ('requireOwner' in raw) rules.requireOwner = Boolean(raw.requireOwner)
  else if ('ownerOnly' in raw) rules.ownerOnly = Boolean(raw.ownerOnly)

  const version = Number.isInteger(Number(source.version)) && Number(source.version) > 0 ? Number(source.version) : 1
  const createdAt = isoOf(now)
  const body = { schema: POLICY_SCHEMA, version, createdAt, rules }
  return { schema: POLICY_SCHEMA, version, hash: sha256Hex(canonicalJson(body)), createdAt, rules }
}

/**
 * Eval 的那层闸门：纯确定性，不调模型。
 * 顺序固定：enabled → quietHours → sourceWhitelist → distillMinEvents →
 * 主人限定 → maxObservationsPerDay → cooldownMs → maxPendingMs → acceptMode。
 */
export function gate(policy, input = {}) {
  if (!policy || typeof policy !== 'object') return { accept: false, reason: 'disabled' }
  const rules = policy.rules && typeof policy.rules === 'object' ? policy.rules : {}

  if (rules.enabled === false || policy.enabled === false) return { accept: false, reason: 'disabled' }

  const nowMs = toMs(input?.now)
  const now = Number.isFinite(nowMs) ? nowMs : Date.now()

  const quietFrom = quietTime(rules.quietFrom ?? rules.quietHours?.from)
  const quietTo = quietTime(rules.quietTo ?? rules.quietHours?.to)
  if (inQuietHours(quietFrom, quietTo, now)) return { accept: false, reason: 'quiet-hours' }

  const events = Array.isArray(input?.events) ? input.events.filter((event) => event && typeof event === 'object') : []
  const whitelist = Array.isArray(rules.sourceWhitelist)
    ? rules.sourceWhitelist.map((item) => String(item)).filter(Boolean)
    : null
  // 没配白名单 = 不限来源；配了空数组 = 一个来源都不认（白名单就该是拒绝优先）
  const allowed = whitelist === null ? events : events.filter((event) => whitelist.includes(String(event.source ?? '')))
  if (allowed.length === 0) return { accept: false, reason: 'no-events' }

  const minEvents = Math.max(0, Math.floor(numberOr(rules.distillMinEvents, 1)))
  if (allowed.length < minEvents) return { accept: false, reason: 'below-min' }

  // 主人限定（可选）：只认主人事件时，把非主人事件先筛掉，再用同一套最少条数判。
  const requireOwner = rules.requireOwner === true || rules.ownerOnly === true
  const qualified = requireOwner ? allowed.filter(isOwnerEvent) : allowed
  if (qualified.length === 0) return { accept: false, reason: 'no-events' }
  if (qualified.length < minEvents) return { accept: false, reason: 'below-min' }

  const observationsToday = Math.max(0, Math.floor(numberOr(input?.observationsToday, 0)))
  const maxObservations = Math.max(0, Math.floor(numberOr(rules.maxObservationsPerDay, 6)))
  if (observationsToday >= maxObservations) return { accept: false, reason: 'daily-quota' }

  const lastTickAt = toMs(input?.lastTickAt)
  const cooldownMs = Math.max(0, numberOr(rules.cooldownMs, HOUR_MS))
  if (cooldownMs > 0 && Number.isFinite(lastTickAt) && lastTickAt > 0 && now - lastTickAt < cooldownMs) {
    return { accept: false, reason: 'cooldown' }
  }

  const maxPendingMs = Math.max(0, numberOr(rules.maxPendingMs, 6 * HOUR_MS))
  const pendingAt = toMs(pendingTimeOf(input))
  if (maxPendingMs > 0 && Number.isFinite(pendingAt) && pendingAt > 0 && now - pendingAt > maxPendingMs) {
    return { accept: false, reason: 'pending-too-long' }
  }

  // acceptMode 不改变「接不接单」：manual 只表示开单后不派工，由引擎决定。
  // 契约的拒绝码里没有 manual 一项，所以这里只在 auto/manual 都接受时继续。
  const strength = qualified.some(isOwnerEvent) ? 'explicit' : 'inferred'
  const evidenceIds = []
  const seen = new Set()
  for (const event of qualified) {
    const id = event?.id
    if (id == null || id === '' || seen.has(id)) continue
    seen.add(id)
    evidenceIds.push(id)
  }

  return {
    accept: true,
    mandate: {
      policyVersion: Number.isInteger(Number(policy.version)) ? Number(policy.version) : 1,
      policyHash: policy.hash ?? null,
      strength,
      evidenceIds,
    },
  }
}
