/**
 * lib/policy.js —— 版本化策略与确定性闸门。
 * 每个拒绝码至少一例；accept 时要检查 mandate 结构（事后复查靠它）。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import { createPolicy, gate } from '../lib/policy.js'

const NOW = Date.parse('2026-01-01T12:00:00.000Z')
const HOUR = 60 * 60 * 1000

const event = (id, extra = {}) => ({ id, source: 'user', isOwner: true, at: new Date(NOW).toISOString(), ...extra })

test('createPolicy：默认规则 / 版本 / hash 稳定；平铺与嵌套 rules 都认', () => {
  const policy = createPolicy({}, NOW)
  assert.equal(policy.schema, 'fish-memory/policy@1')
  assert.equal(policy.version, 1)
  assert.equal(policy.createdAt, new Date(NOW).toISOString())
  assert.match(policy.hash, /^sha256:[a-f0-9]{64}$/)
  assert.equal(policy.rules.enabled, true)
  assert.equal(policy.rules.acceptMode, 'auto')
  assert.equal(policy.rules.distillMinEvents, 1)
  assert.equal(policy.rules.maxObservationsPerDay, 6)
  assert.equal(policy.rules.quietFrom, null)
  assert.equal(policy.rules.cooldownMs, HOUR)
  assert.equal(policy.rules.maxPendingMs, 6 * HOUR)
  assert.equal(policy.rules.autoFallbackMs, 15 * 60 * 1000)
  assert.deepEqual(policy.rules.sourceWhitelist, ['user', 'assistant', 'session', 'dsh-fish', 'timer', 'persona'])
  assert.equal(createPolicy({}, NOW).hash, policy.hash, '同一份策略 hash 必须稳定')

  const flat = createPolicy({ distillMinEvents: 3, acceptMode: 'manual', quietHours: { from: '22:00', to: '6:00' } }, NOW)
  assert.equal(flat.rules.distillMinEvents, 3)
  assert.equal(flat.rules.acceptMode, 'manual')
  assert.equal(flat.rules.quietFrom, '22:00')
  assert.equal(flat.rules.quietTo, '06:00')

  const nested = createPolicy({ version: 4, rules: { distillMinEvents: 2, quietFrom: '乱写' } }, NOW)
  assert.equal(nested.version, 4)
  assert.equal(nested.rules.distillMinEvents, 2)
  assert.equal(nested.rules.quietFrom, null)
  assert.notEqual(nested.hash, flat.hash)
})

test('gate：enabled=false 直接 disabled（规则里和策略顶层都认）', () => {
  assert.deepEqual(gate(createPolicy({ enabled: false }, NOW), { now: NOW, events: [event('e1')] }), {
    accept: false,
    reason: 'disabled',
  })
  assert.deepEqual(gate({ rules: { enabled: false } }, { now: NOW, events: [event('e1')] }).reason, 'disabled')
  assert.equal(gate(null, { now: NOW }).reason, 'disabled')
})

test('gate：安静时段拒绝（含跨午夜窗口）', () => {
  const late = new Date()
  late.setHours(23, 30, 0, 0)
  const crossMidnight = createPolicy({ quietFrom: '22:00', quietTo: '06:00' }, late)
  assert.equal(gate(crossMidnight, { now: late, events: [event('e1')] }).reason, 'quiet-hours')

  const early = new Date(late)
  early.setHours(3, 0, 0, 0)
  assert.equal(gate(crossMidnight, { now: early, events: [event('e1')] }).reason, 'quiet-hours')

  const noon = new Date(late)
  noon.setHours(12, 0, 0, 0)
  assert.equal(gate(crossMidnight, { now: noon, events: [event('e1')], pendingAt: noon }).accept, true)

  const daytime = createPolicy({ quietFrom: '12:00', quietTo: '13:00' }, noon)
  assert.equal(gate(daytime, { now: noon, events: [event('e1')] }).reason, 'quiet-hours')
})

test('gate：没有可用事件 → no-events（白名单也会过滤）', () => {
  const policy = createPolicy({}, NOW)
  assert.equal(gate(policy, { now: NOW, events: [] }).reason, 'no-events')
  assert.equal(gate(policy, { now: NOW, events: [{ id: 'x', source: 'unknown-source' }] }).reason, 'no-events')
  assert.equal(gate(createPolicy({}, NOW), { now: NOW }).reason, 'no-events')
})

test('gate：below-min（事件条数不够最少条数）', () => {
  const policy = createPolicy({ distillMinEvents: 3 }, NOW)
  assert.equal(gate(policy, { now: NOW, events: [event('e1'), event('e2')] }).reason, 'below-min')
  assert.equal(gate(policy, { now: NOW, events: [event('e1'), event('e2'), event('e3')], lastTickAt: 0, pendingAt: NOW }).accept, true)
})

test('gate：daily-quota（当天观察数达到上限）', () => {
  const policy = createPolicy({ maxObservationsPerDay: 2 }, NOW)
  assert.equal(gate(policy, { now: NOW, events: [event('e1')], observationsToday: 2 }).reason, 'daily-quota')
  assert.equal(gate(policy, { now: NOW, events: [event('e1')], observationsToday: 1, lastTickAt: 0, pendingAt: NOW }).accept, true)
})

test('gate：cooldown（距上轮太近）与 pending-too-long', () => {
  const policy = createPolicy({ cooldownMs: HOUR }, NOW)
  assert.equal(gate(policy, { now: NOW, events: [event('e1')], lastTickAt: NOW - 1000 }).reason, 'cooldown')
  assert.equal(gate(policy, { now: NOW, events: [event('e1')], lastTickAt: NOW - 2 * HOUR, pendingAt: NOW }).accept, true)

  const pending = createPolicy({ maxPendingMs: HOUR }, NOW)
  assert.equal(
    gate(pending, { now: NOW, events: [event('e1')], lastTickAt: NOW - 2 * HOUR, pendingAt: NOW - 2 * HOUR }).reason,
    'pending-too-long',
  )
})

test('gate：accept 时 mandate 结构完整，strength 分 explicit / inferred', () => {
  const policy = createPolicy({}, NOW)
  const accepted = gate(policy, { now: NOW, events: [event('e1'), event('e2')], lastTickAt: 0, pendingAt: NOW })
  assert.equal(accepted.accept, true)
  assert.deepEqual(accepted.mandate, {
    policyVersion: 1,
    policyHash: policy.hash,
    strength: 'explicit',
    evidenceIds: ['e1', 'e2'],
  })

  const inferred = gate(policy, { now: NOW, events: [{ id: 'e3', source: 'assistant' }], lastTickAt: 0, pendingAt: NOW })
  assert.equal(inferred.accept, true)
  assert.equal(inferred.mandate.strength, 'inferred')
  assert.deepEqual(inferred.mandate.evidenceIds, ['e3'])
})

test('gate：主人限定只筛主人事件，够了才放行', () => {
  const policy = createPolicy({ requireOwner: true, distillMinEvents: 2 }, NOW)
  assert.equal(gate(policy, { now: NOW, events: [event('e1'), { id: 'e2', source: 'assistant' }] }).reason, 'below-min')
  const accepted = gate(policy, {
    now: NOW,
    events: [event('e1'), event('e2', { isOwner: false }), event('e3')],
    lastTickAt: 0,
    pendingAt: NOW,
  })
  assert.equal(accepted.accept, true)
  assert.deepEqual(accepted.mandate.evidenceIds, ['e1', 'e3'])
})

