/**
 * 鱼的记忆 · 策略（Policy）
 *
 * 版本化的判定规则：谁能触发、需要几条事件、每天最多产出几条观察、冷却多久。
 * 策略一改就升版本，Mandate 记下用的是哪一版——事后能查「这条观察当时凭什么被允许」。
 */
import { canonicalJson, sha256Hex } from './store.js'

export const DECISIONS = ['accept', 'stop', 'ignore', 'unavailable']
export const STRENGTHS = ['explicit', 'inferred']

export const DEFAULT_POLICY = {
  schema: 'fish-memory/policy@1',
  version: 1,
  enabled: true,
  acceptMode: 'auto',
  rules: {
    minEvents: 1,
    maxObservationsPerDay: 6,
    cooldownMs: 60 * 60 * 1000,
    observationMaxChars: 100,
    requireEvidence: true,
    quietHours: { from: null, to: null },
    allowedSources: ['user', 'session', 'timer', 'persona'],
    requireOwner: false,
  },
  sources: {
    user: { allow: ['owner'], admission: 'gate-first' },
    session: { allow: ['owner'], admission: 'gate-first' },
    timer: { allow: ['system'], admission: 'gate-first' },
    persona: { allow: ['system'], admission: 'gate-first' },
  },
}

function merge(base, patch) {
  if (!patch || typeof patch !== 'object') return base
  const out = { ...base }
  for (const [key, value] of Object.entries(patch)) {
    const prev = base[key]
    out[key] =
      value && typeof value === 'object' && !Array.isArray(value) && prev && typeof prev === 'object' && !Array.isArray(prev)
        ? merge(prev, value)
        : value
  }
  return out
}

export function policyHash(policy) {
  const { hash: _ignored, ...body } = policy ?? {}
  return sha256Hex(canonicalJson(body))
}

/** 造一份策略（带 hash）。 */
export function createPolicy(overrides = {}, now = new Date().toISOString()) {
  const policy = merge(structuredClone(DEFAULT_POLICY), overrides)
  policy.createdAt = policy.createdAt ?? now
  policy.updatedAt = now
  policy.hash = policyHash(policy)
  return policy
}

/** 改策略：版本 +1，旧版本号记在 prev 里。 */
export function bumpPolicy(policy, patch, now = new Date().toISOString()) {
  const next = merge(structuredClone(policy ?? DEFAULT_POLICY), patch)
  next.prevVersion = policy?.version ?? null
  next.version = Number(policy?.version ?? 0) + 1
  next.updatedAt = now
  next.hash = policyHash(next)
  return next
}

function inQuietHours(quietHours, now) {
  const { from, to } = quietHours ?? {}
  if (!from || !to) return false
  const [fh, fm] = String(from).split(':').map(Number)
  const [th, tm] = String(to).split(':').map(Number)
  if (![fh, fm, th, tm].every((n) => Number.isFinite(n))) return false
  const date = new Date(now)
  const minutes = date.getHours() * 60 + date.getMinutes()
  const start = fh * 60 + fm
  const end = th * 60 + tm
  return start <= end ? minutes >= start && minutes < end : minutes >= start || minutes < end
}

/**
 * Eval 的那层 gate：纯确定性，不调模型。
 * @param {object} policy
 * @param {object} input events / now / observationsToday / lastAcceptedAt / source / triggerIds
 * @returns {{decision:string, reason:string, strength:string, checked:string[], mandate:object|null}}
 */
export function gate(policy, input) {
  const rules = policy?.rules ?? DEFAULT_POLICY.rules
  const now = input?.now ?? Date.now()
  const events = Array.isArray(input?.events) ? input.events : []
  const checked = []

  const deny = (decision, reason) => ({ decision, reason, strength: 'inferred', checked, mandate: null })

  if (!policy?.enabled) {
    checked.push('enabled')
    return deny('ignore', 'policy-disabled')
  }
  checked.push('enabled')

  if (inQuietHours(rules.quietHours, now)) {
    checked.push('quiet-hours')
    return deny('unavailable', 'quiet-hours')
  }
  checked.push('quiet-hours')

  const newEvents = events.filter((event) => {
    const source = event?.source
    if (!source) return false
    return (rules.allowedSources ?? []).includes(source)
  })
  if (newEvents.length < Number(rules.minEvents ?? 1)) {
    checked.push('min-events')
    return deny('ignore', 'not-enough-events')
  }
  checked.push('min-events')

  if (rules.requireOwner && !newEvents.some((event) => event.isOwner)) {
    checked.push('require-owner')
    return deny('ignore', 'owner-only')
  }
  checked.push('require-owner')

  if (input.observationsToday >= Number(rules.maxObservationsPerDay ?? 6)) {
    checked.push('quota')
    return deny('ignore', 'quota-reached')
  }
  checked.push('quota')

  const lastAt = Number(input.lastAcceptedAt ?? 0)
  if (lastAt > 0 && now - lastAt < Number(rules.cooldownMs ?? 0)) {
    checked.push('cooldown')
    return deny('ignore', 'cooldown')
  }
  checked.push('cooldown')

  if (policy.acceptMode === 'manual') {
    checked.push('accept-mode')
    return { decision: 'unavailable', reason: 'manual-accept', strength: 'inferred', checked, mandate: null }
  }
  checked.push('accept-mode')

  const ownerEvent = newEvents.find((event) => event.isOwner)
  const strength = ownerEvent ? 'explicit' : 'inferred'
  return {
    decision: 'accept',
    reason: 'rules-matched',
    strength,
    checked,
    mandate: {
      policyVersion: policy.version,
      policyHash: policy.hash ?? policyHash(policy),
      scope: 'observation',
      strength,
      rules: ['min-events', 'quota', 'cooldown', 'accept-mode'],
      evidenceEventIds: newEvents.map((event) => event.id).filter(Boolean),
      grantedAt: new Date(now).toISOString(),
    },
  }
}

/** 策略差异：给页面看「这次改了什么」。 */
export function diffPolicy(before, after) {
  const rows = []
  const walk = (a, b, prefix) => {
    const keys = new Set([...Object.keys(a ?? {}), ...Object.keys(b ?? {})])
    for (const key of keys) {
      if (key === 'hash' || key === 'updatedAt' || key === 'createdAt') continue
      const left = a?.[key]
      const right = b?.[key]
      const bothObject =
        left && right && typeof left === 'object' && typeof right === 'object' && !Array.isArray(left) && !Array.isArray(right)
      if (bothObject) walk(left, right, `${prefix}${key}.`)
      else if (JSON.stringify(left) !== JSON.stringify(right)) {
        rows.push({ key: `${prefix}${key}`, before: left ?? null, after: right ?? null })
      }
    }
  }
  walk(before, after, '')
  return rows
}
