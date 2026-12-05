import test from 'node:test'
import assert from 'node:assert/strict'

import {
  CLIENT_KINDS,
  isSubagentSession,
  layerProfileOf,
  requestFromSession,
  requestSummary,
  resolveRequest,
  scopeKeyOf,
  scopeOf,
  timelineForPrincipal,
} from '../lib/scope.js'

test('scope：默认 R 是 owner 级、本地、私聊；conversation 为空串归一成 null', () => {
  const request = resolveRequest({})
  assert.deepEqual(request, {
    profile: 'default',
    owner: 'main',
    conversation: null,
    timeline: null,
    audience: 'private',
    clientKind: 'local',
    principal: 'main',
  })
  assert.equal(resolveRequest({ request: { conversation: '  ' } }).conversation, null)
  assert.equal(resolveRequest({ request: { conversation: 'c1' } }).conversation, 'c1')
  assert.equal(resolveRequest({ request: { clientKind: 'weird' } }).clientKind, 'local')
  assert.deepEqual([...CLIENT_KINDS], ['local', 'subagent', 'external'])
})

test('scope：timeline 只认服务侧 principal 映射，客户端自报一律忽略', () => {
  const config = { principalTimelines: { main: 't1', alt: '' } }
  assert.equal(timelineForPrincipal(config, 'main'), 't1')
  assert.equal(timelineForPrincipal(config, 'alt'), null)
  assert.equal(timelineForPrincipal(config, 'nobody'), null)
  assert.equal(timelineForPrincipal({ principalTimelines: [{ principal: 'p', timeline: 't9' }] }, 'p'), 't9')

  const selfReported = resolveRequest({ request: { timeline: 'hacker' }, config: {} })
  assert.equal(selfReported.timeline, null)
  const mapped = resolveRequest({ request: { timeline: 'hacker' }, config: { principalTimelines: { main: 't1' } } })
  assert.equal(mapped.timeline, 't1')
})

test('scope：profile/owner/principal 由服务侧配置决定，客户端自报无效（S3）', () => {
  const spoofed = resolveRequest({
    request: { profile: 'admin', owner: 'someone-else', principal: 'root', conversation: 'c1', clientKind: 'local' },
    config: { profile: 'default', owner: 'main', principal: 'main' },
  })
  assert.equal(spoofed.profile, 'default')
  assert.equal(spoofed.owner, 'main')
  assert.equal(spoofed.principal, 'main')
  assert.equal(spoofed.conversation, 'c1')
  const configured = resolveRequest({ request: {}, config: { profile: 'work', owner: 'u2', principal: 'p2' } })
  assert.equal(configured.profile, 'work')
  assert.equal(configured.owner, 'u2')
  assert.equal(configured.principal, 'p2')
})

test('scope：会话构造把 conversation=session.id、子代理 origin 标 clientKind', () => {
  const main = requestFromSession({ session: { id: 'session-1', header: { origin: undefined } }, config: {} })
  assert.equal(main.conversation, 'session-1')
  assert.equal(main.clientKind, 'local')
  assert.equal(layerProfileOf(main), 'core')

  const sub = { id: 'session-2', header: { origin: 'subagent' } }
  const child = requestFromSession({ session: sub, config: {} })
  assert.equal(child.clientKind, 'subagent')
  assert.equal(layerProfileOf(child), 'subagent')
  assert.equal(isSubagentSession(sub), true)
  assert.equal(isSubagentSession({ header: {} }), false)
})

test('scope：scopeKey 覆盖 profile/owner/conversation/timeline/sharePolicy', () => {
  const base = resolveRequest({ request: {} })
  const keys = new Set([scopeKeyOf(base)])
  keys.add(scopeKeyOf({ ...base, conversation: 'c1' }))
  keys.add(scopeKeyOf({ ...base, timeline: 't1' }))
  keys.add(scopeKeyOf({ ...base, audience: 'group' }))
  keys.add(scopeKeyOf({ ...base, owner: 'other' }))
  keys.add(scopeKeyOf({ ...base, profile: 'work' }))
  assert.equal(keys.size, 6)
  assert.deepEqual(scopeOf({ ...base, conversation: 'c1', timeline: 't1' }), {
    profile: 'default',
    owner: 'main',
    conversation: 'c1',
    timeline: 't1',
    sharePolicy: 'owner_private',
  })
  assert.equal(resolveRequest({ request: { audience: 'group' } }).audience, 'group')
  assert.equal(scopeOf({ audience: 'group' }).sharePolicy, 'group_visible')
  assert.equal(requestSummary(base).conversation, null)
})
