/**
 * lib/token.js —— 跨人格读取的一次性令牌。
 * 默认拒绝；批准要单独一次动作；票只活一次、只活 TTL 那么久。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import { TOKEN_DEFAULTS, createTokenStore } from '../lib/token.js'

/** 时间可控的令牌库：所有过期判定都从闭包里取。 */
function setup(options = {}) {
  let clock = 1700000000000
  const store = createTokenStore({ now: () => clock, ttlMinutes: 10, ...options })
  return {
    store,
    advance(ms) {
      clock += ms
    },
    now: () => clock,
  }
}

async function approved(store) {
  const request = store.request({ from: 'p-self1', to: 'p-other1', reason: '想看看' })
  assert.equal(request.ok, true)
  const confirmed = store.confirm(request.id, { approve: true })
  assert.equal(confirmed.ok, true)
  return { requestId: request.id, token: confirmed.token }
}

test('request：必须有目标；同一个人格之间不发申请', () => {
  const { store } = setup()
  assert.deepEqual(store.request({}), { ok: false, reason: 'need-target' })
  assert.deepEqual(store.request({ from: 'p-self1', to: 'p-self1' }), { ok: false, reason: 'same-persona' })
  const ok = store.request({ from: 'p-self1', to: 'p-other1', reason: '看看' })
  assert.equal(ok.ok, true)
  assert.match(ok.id, /^req_[a-f0-9]{12}$/)
  assert.equal(ok.state, 'pending')
  assert.equal(ok.request.from, 'p-self1')
  assert.equal(ok.request.reason, '看看')
})

test('confirm：批准才发令牌，拒绝发 denied，重复确认拒绝', () => {
  const { store } = setup()
  const request = store.request({ to: 'p-other1' })
  const confirmed = store.confirm(request.id, { approve: true })
  assert.equal(confirmed.ok, true)
  assert.equal(confirmed.state, 'approved')
  assert.match(confirmed.token, /^tok_/i)
  assert.equal(store.confirm(request.id, { approve: true }).reason, 'already-handled')
  assert.equal(store.confirm('req_missing', { approve: true }).reason, 'not-found')
  assert.equal(store.confirm('', { approve: true }).reason, 'need-id')

  const rejected = store.request({ to: 'p-other1' })
  const denied = store.confirm(rejected.id, { approve: false })
  assert.equal(denied.ok, true)
  assert.equal(denied.state, 'denied')
  assert.equal(denied.token, undefined, '默认拒绝：不点头就不发令牌')
  assert.equal(store.confirm(rejected.id, { approve: true }).reason, 'already-handled')
  assert.deepEqual(store.list(), [])
})

test('verify：看票不耗票；目标对不上拒绝', async () => {
  const { store } = setup()
  const { token } = await approved(store)
  const checked = store.verify(token, { to: 'p-other1' })
  assert.equal(checked.ok, true)
  assert.equal(checked.request.to, 'p-other1')
  assert.equal(checked.request.reason, '想看看')
  assert.equal(store.verify(token, { to: 'p-other1' }).ok, true, 'verify 不消耗')
  assert.equal(store.verify(token, { to: 'p-third1' }).reason, 'wrong-target')
  assert.equal(store.verify('', {}).reason, 'no-token')
  assert.equal(store.verify('tok_bogus', {}).reason, 'no-token')
})

test('consume：一次性，用掉之后 verify / consume 都只剩失败', async () => {
  const { store } = setup()
  const { token } = await approved(store)
  const consumed = store.consume(token, { to: 'p-other1' })
  assert.equal(consumed.ok, true)
  assert.equal(consumed.consumed, true)
  assert.equal(store.verify(token, {}).reason, 'no-token')
  assert.equal(store.consume(token, {}).reason, 'no-token')
})

test('TTL：过了 ttlMinutes 令牌作废', async () => {
  const { store, advance } = setup({ ttlMinutes: 1 })
  const { token } = await approved(store)
  advance(59 * 1000)
  assert.equal(store.verify(token, {}).ok, true)
  advance(2 * 1000)
  assert.equal(store.verify(token, {}).reason, 'expired')
  assert.equal(store.verify(token, {}).reason, 'no-token', '过期票应被清掉')
})

test('maxPending：同一个目标挂起太多申请就挡掉', () => {
  const { store } = setup({ maxPending: 2 })
  assert.equal(store.request({ to: 'p-other1' }).ok, true)
  assert.equal(store.request({ to: 'p-other1' }).ok, true)
  assert.deepEqual(store.request({ to: 'p-other1' }), { ok: false, reason: 'too-many-pending' })
  assert.equal(store.request({ to: 'p-other2' }).ok, true, '别的目标不受影响')
})

test('list / prune：只列 pending；成年旧申请被清掉', () => {
  const { store, advance } = setup()
  store.request({ to: 'p-other1', reason: '第一件' })
  const confirmed = store.request({ to: 'p-other2' })
  store.confirm(confirmed.id, { approve: true })
  const pending = store.list()
  assert.equal(pending.length, 1)
  assert.equal(pending[0].to, 'p-other1')
  assert.equal(pending[0].state, 'pending')

  advance(31 * 60 * 1000)
  assert.equal(store.prune() >= 1, true)
  assert.deepEqual(store.list(), [])
  assert.equal(TOKEN_DEFAULTS.ttlMinutes, 10)
  assert.equal(TOKEN_DEFAULTS.maxPending, 20)
})
