import assert from 'node:assert/strict'
import test from 'node:test'
import { auditHash, chainAudit, tailHash, verifyAuditChain } from '../lib/auditchain.js'
import { createTokenStore } from '../lib/token.js'
import { QUOTA_DEFAULTS, clipText, dedupeHits, resolveQuota, shapeRetrieval } from '../lib/quota.js'

// ---------- 审计 hash 链 ----------

function audit(index) {
  return { at: `2026-11-29T00:00:0${index}Z`, action: `a${index}`, reason: `r${index}` }
}

function buildChain(count) {
  const rows = []
  let prev = null
  for (let index = 0; index < count; index += 1) {
    const row = chainAudit(audit(index), prev)
    rows.push(row)
    prev = row.hash
  }
  return rows
}

test('审计链：连着写三条，校验通过', () => {
  const rows = buildChain(3)
  const result = verifyAuditChain(rows)
  assert.equal(result.ok, true)
  assert.equal(result.chained, 3)
  assert.equal(result.legacy, 0)
  assert.equal(rows[0].prev_hash, null)
  assert.equal(rows[1].prev_hash, rows[0].hash)
})

test('审计链：改任意一条的字段 → 当场断', () => {
  const rows = buildChain(4)
  rows[2] = { ...rows[2], reason: '被偷偷改了' }
  const result = verifyAuditChain(rows)
  assert.equal(result.ok, false)
  assert.equal(result.brokenAt, 2)
  assert.equal(result.reason, 'hash-mismatch')
})

test('审计链：删掉中间一条 → 链断', () => {
  const rows = buildChain(4)
  rows.splice(1, 1)
  const result = verifyAuditChain(rows)
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'chain-broken')
  assert.equal(result.brokenAt, 1)
})

test('审计链：旧数据（没有 hash）不判失败，只记为遗留', () => {
  const rows = [{ at: '2026-01-01T00:00:00Z', action: 'old' }, ...buildChain(2)]
  const result = verifyAuditChain(rows)
  assert.equal(result.ok, true)
  assert.equal(result.legacy, 1)
  assert.equal(result.chained, 2)
})

test('审计链：hash 覆盖记录内容，换字段就换 hash', () => {
  const a = auditHash(audit(1), null)
  const b = auditHash({ ...audit(1), reason: '别的理由' }, null)
  assert.notEqual(a, b)
})

test('审计链：tailHash 取最后一条带 hash 的行', () => {
  const rows = buildChain(3)
  assert.equal(tailHash(rows), rows[2].hash)
  assert.equal(tailHash([{ at: 'x' }]), null)
  assert.equal(tailHash([]), null)
})

// ---------- 跨人格 TTL 令牌 ----------

function makeStore(nowRef = { at: 1_000_000 }) {
  const store = createTokenStore({ now: () => nowRef.at, ttlMinutes: 10 })
  return { store, nowRef }
}

test('令牌：默认拒绝——没票啥也读不了', () => {
  const { store } = makeStore()
  assert.equal(store.verify('fake').ok, false)
  assert.equal(store.verify(undefined).reason, 'no-token')
  assert.equal(store.verify(undefined, { targetPersonaId: 'p2' }).ok, false)
})

test('令牌：request → confirm → verify → consume 一条龙', () => {
  const { store } = makeStore()
  const request = store.request({ personaId: 'p1', targetPersonaId: 'p2', reason: '看看另一套记忆' })
  assert.equal(request.ok, true)
  assert.equal(request.state, 'pending')

  const confirmed = store.confirm(request.requestId)
  assert.equal(confirmed.ok, true)
  assert.ok(confirmed.token)

  const verified = store.verify(confirmed.token, { targetPersonaId: 'p2' })
  assert.equal(verified.ok, true)
  assert.equal(verified.reason, 'granted')

  const consumed = store.consume(confirmed.token, { targetPersonaId: 'p2' })
  assert.equal(consumed.ok, true)
  assert.equal(store.verify(confirmed.token).reason, 'no-token')
})

test('令牌：目标人格不对 → 拒绝', () => {
  const { store } = makeStore()
  const request = store.request({ personaId: 'p1', targetPersonaId: 'p2' })
  const { token } = store.confirm(request.requestId)
  assert.equal(store.verify(token, { targetPersonaId: 'p3' }).reason, 'wrong-persona')
})

test('令牌：过期即失效', () => {
  const { store, nowRef } = makeStore()
  const request = store.request({ personaId: 'p1', targetPersonaId: 'p2' })
  const { token } = store.confirm(request.requestId)
  nowRef.at += 11 * 60 * 1000
  assert.equal(store.verify(token).reason, 'no-token')
})

test('令牌：同一个包不用授权', () => {
  const { store } = makeStore()
  const result = store.request({ personaId: 'p1', targetPersonaId: 'p1' })
  assert.equal(result.ok, true)
  assert.equal(result.state, 'same-persona')
  assert.equal(result.token, null)
})

test('令牌：拒绝确认 → denied，发不出票', () => {
  const { store } = makeStore()
  const request = store.request({ personaId: 'p1', targetPersonaId: 'p2' })
  const denied = store.confirm(request.requestId, { approve: false })
  assert.equal(denied.state, 'denied')
  assert.equal(denied.token, undefined)
})

test('令牌：缺参数 / 重复确认都要拒绝', () => {
  const { store } = makeStore()
  assert.equal(store.request({ personaId: 'p1' }).reason, 'need-target-persona')
  const request = store.request({ personaId: 'p1', targetPersonaId: 'p2' })
  store.confirm(request.requestId)
  assert.equal(store.confirm(request.requestId).reason, 'already-handled')
})

// ---------- 配额与证据 ----------

test('配额：默认值与覆盖', () => {
  const base = resolveQuota({}, {})
  assert.equal(base.limit, QUOTA_DEFAULTS.defaultQuota)
  assert.equal(base.maxChars, QUOTA_DEFAULTS.maxChars)

  const custom = resolveQuota({ retrievalQuota: 3, retrievalMaxChars: 200 }, {})
  assert.equal(custom.limit, 3)
  assert.equal(custom.maxChars, 200)

  const asked = resolveQuota({ retrievalQuota: 3 }, { limit: 10 })
  assert.equal(asked.limit, 10, '请求里的 limit 优先')
})

test('配额：clipText 超长截断并加省略号', () => {
  assert.equal(clipText('短', 10), '短')
  const long = clipText('一二三四五六七八九十', 5)
  assert.equal(long.length, 5)
  assert.ok(long.endsWith('…'))
})

test('检索结果：带配额、证据、来源标注', () => {
  const quota = resolveQuota({ retrievalQuota: 3 }, {})
  const result = shapeRetrieval({
    query: '记忆',
    pool: 10,
    quota,
    hits: [
      { id: 'm1', text: '有来源的', score: 0.9, source_event_ids: ['ev1'] },
      { id: 'm2', text: '没来源的', score: 0.8, source_event_ids: [] },
      { id: 'm3', text: '分数太低的', score: 0.05, source_event_ids: ['ev2'] },
      { id: 'm4', text: '第四条够格', score: 0.7, source_event_ids: ['ev3'] },
    ],
  })
  assert.equal(result.quota_limit, 3)
  assert.equal(result.quota_used, 3, '分数低的被门槛挡掉，只留三条')
  assert.equal(result.evidence.length, 3)
  assert.equal(result.verified, 2)
  assert.equal(result.unverified, 1)
  const ghost = result.evidence.find((row) => row.id === 'm2')
  assert.equal(ghost.unverified, true)
  assert.ok(ghost.weight < ghost.score, '无来源降权')
  assert.match(result.reason, /无来源/)
})

test('检索结果：没命中时给出理由，不返回空总结', () => {
  const result = shapeRetrieval({ query: '没有的东西', hits: [], quota: resolveQuota({}, {}) })
  assert.equal(result.evidence.length, 0)
  assert.match(result.reason, /没有够格/)
})

// ---------- 证据去重与命中上限 ----------

test('去重：同一内容只留分数最高的那条', () => {
  const result = dedupeHits([
    { id: 'a', text: '同一句话', score: 0.4 },
    { id: 'b', text: '同一句话', score: 0.9 },
    { id: 'c', text: '另一句', score: 0.5 },
  ])
  assert.equal(result.hits.length, 2)
  assert.equal(result.dropped, 1)
  assert.equal(result.hits[0].id, 'b')
})

test('去重：有 content_hash 时按 hash 认', () => {
  const result = dedupeHits([
    { id: 'a', text: '甲', content_hash: 'h1', score: 0.2 },
    { id: 'b', text: ' совсем другой текст', content_hash: 'h1', score: 0.8 },
  ])
  assert.equal(result.hits.length, 1)
  assert.equal(result.hits[0].id, 'b')
})

test('命中上限：超出 maxHits 的按分数截掉', () => {
  const hits = Array.from({ length: 10 }, (_, index) => ({ id: `h${index}`, text: `第${index}条`, score: index / 10 }))
  const result = dedupeHits(hits, 3)
  assert.equal(result.hits.length, 3)
  assert.equal(result.capped, 7)
  assert.equal(result.hits[0].id, 'h9')
})
