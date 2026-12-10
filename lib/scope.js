/**
 * 鲸歌 · 请求范围 R 与 timeline 绑定（v4.3 §8 / §10 / §12）
 *
 *   R = { profile, owner, conversation, timeline, audience, clientKind, principal }
 *
 * 两条契约写在这里，别处不再重复判断：
 *   1. timeline 由服务侧 principal→timeline 映射给出；客户端只能请求、不能自报。
 *   2. conversation 由宿主会话提供；缺省即 owner 级。conversation 级记录在
 *      不携带 conversation 的路径上一律不可达——这是契约，不是实现细节。
 *
 * 纯函数：不读盘、不读时钟。
 */
import { canonicalJson } from './store.js'

export const CLIENT_KINDS = Object.freeze(['local', 'subagent', 'external'])
export const AUDIENCES = Object.freeze(['private', 'group'])
export const PARTITIONS = Object.freeze(['core', 'subagent'])

/** DSH 会话头里 origin=subagent 的会话就是子代理会话。 */
export function isSubagentSession(session) {
  return String(session?.header?.origin ?? '') === 'subagent'
}

/** principal→timeline 是服务侧配置；认对象表，也认 {principal, timeline} 行数组。 */
export function timelineForPrincipal(config = {}, principal = 'main') {
  const table = config?.principalTimelines
  const key = String(principal ?? 'main')
  if (table && typeof table === 'object' && !Array.isArray(table)) {
    const value = table[key]
    return value == null || String(value) === '' ? null : String(value)
  }
  if (Array.isArray(table)) {
    const row = table.find((item) => item && String(item.principal ?? '') === key)
    const value = row?.timeline
    return value == null || String(value) === '' ? null : String(value)
  }
  return null
}

function pick(value, allowed, fallback) {
  return allowed.includes(String(value)) ? String(value) : fallback
}

/**
 * 把一份可能是半截的请求补成完整 R。
 *
 * @param {object} input
 * @param {object} [input.request]  调用方传来的原始请求（timeline 字段会被忽略）
 * @param {object} [input.config]   服务侧配置（principalTimelines / profile / owner / principal）
 */
export function resolveRequest({ request = {}, config = {}, principal = null } = {}) {
  const input = request && typeof request === 'object' && !Array.isArray(request) ? request : {}
  // S3：profile/owner/principal 由服务侧配置（principal 绑定）决定，客户端自报一律忽略。
  const profile = String(config.profile ?? 'default')
  const owner = String(config.owner ?? 'main')
  const principalId = String(principal ?? config.principal ?? 'main')
  const rawConversation = input.conversation == null ? '' : String(input.conversation)
  const conversation = rawConversation.trim() ? rawConversation : null
  const audience = pick(input.audience, AUDIENCES, 'private')
  const clientKind = pick(input.clientKind, CLIENT_KINDS, 'local')
  // 客户端自报的 timeline 一律丢弃；只认服务侧映射。
  const timeline = timelineForPrincipal(config, principalId)
  return {
    profile,
    owner,
    conversation,
    timeline,
    audience,
    clientKind,
    principal: principalId,
  }
}

/** 可见性判定要的五项；planId 的 scope 也用这一份。 */
export function scopeOf(request = {}) {
  return {
    profile: String(request.profile ?? 'default'),
    owner: String(request.owner ?? 'main'),
    conversation: request.conversation == null ? null : String(request.conversation),
    timeline: request.timeline == null ? null : String(request.timeline),
    sharePolicy: request.audience === 'group' ? 'group_visible' : 'owner_private',
  }
}

export function scopeKeyOf(request = {}) {
  return canonicalJson(scopeOf(request))
}

/** core 用主档，子代理/外部客户端用子代理档（多一个 subagent 层）。 */
export function layerProfileOf(request = {}) {
  return String(request.clientKind ?? 'local') === 'local' ? 'core' : 'subagent'
}

/** S18：child 工具一律按 subagent R 走数据面；timeline/owner 继承主代理。 */
export function childScopeOf(request = {}, { conversation = null } = {}) {
  return {
    profile: String(request.profile ?? 'default'),
    owner: String(request.owner ?? 'main'),
    conversation: conversation == null
      ? (request.conversation == null ? null : String(request.conversation))
      : String(conversation),
    timeline: request.timeline == null ? null : String(request.timeline),
    audience: request.audience === 'group' ? 'group' : 'private',
    clientKind: 'subagent',
    principal: String(request.principal ?? 'main'),
  }
}

/**
 * 从宿主会话构造请求：conversation 就是会话 id；子代理会话自动标 clientKind。
 */
export function requestFromSession({ session = null, config = {}, clientKind = null, audience = null } = {}) {
  const origin = String(session?.header?.origin ?? '')
  const kind = clientKind ?? (origin === 'subagent' ? 'subagent' : 'local')
  return resolveRequest({
    request: {
      conversation: session?.id ?? null,
      clientKind: kind,
      audience: audience ?? null,
    },
    config,
  })
}

/** 给 status/审计用的摘要：不含正文。 */
export function requestSummary(request = {}) {
  return {
    profile: String(request.profile ?? 'default'),
    owner: String(request.owner ?? 'main'),
    conversation: request.conversation == null ? null : String(request.conversation),
    timeline: request.timeline == null ? null : String(request.timeline),
    audience: request.audience === 'group' ? 'group' : 'private',
    clientKind: String(request.clientKind ?? 'local'),
  }
}
