import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

import { captureEndpoint, forwardGuest, guestRecord, readBridgeQueue, validateGuest } from '../lib/bridge.js'
import { makeRecordFields } from '../lib/records.js'
import { recordServedPlan } from '../lib/served-plan.js'
import { FishMemory, readPendingWrites } from '../lib/engine.js'
import { makeSource, removeDir, tempDir } from './helpers.mjs'

const NOW = Date.parse('2026-12-05T00:00:00Z')

test('bridge：guest 校验与记录形状（external_untrusted / subagent）', () => {
  assert.equal(validateGuest({ guest: '', text: 'x' }).reason, 'guest_required')
  assert.equal(validateGuest({ guest: 'g', text: '  ' }).reason, 'empty_text')
  assert.equal(validateGuest({ guest: 'g', text: 'x'.repeat(4001) }).reason, 'write_oversized')
  const record = guestRecord({ guest: '小灰', speakerId: 'guest-1', text: '群里的一句话', at: '2026-12-05T00:00:00Z' })
  assert.equal(record.partition, 'subagent')
  assert.equal(record.trustTier, 'external_untrusted')
  assert.equal(record.origin.pluginId, 'bridge')
  assert.equal(record.origin.artifactKind, 'guest_say')
  assert.equal(record.evidence[0].kind, 'external_source')
})

function setup(options = {}) {
  const fishRoot = makeSource(options)
  const stateDir = tempDir('whale-bridge-')
  const engine = new FishMemory({ stateDir, config: { fishDir: fishRoot, ...options.config }, now: () => NOW })
  engine.build()
  return { fishRoot, stateDir, engine }
}

function teardown(env) {
  removeDir(env.fishRoot)
  removeDir(env.stateDir)
}

test('bridge：默认关；开启后落 subagent 候选与投递队列，不写 dsh-fish', () => {
  const off = setup()
  try {
    assert.equal(off.engine.bridgeSay({ guest: '小灰', text: '在吗' }).reason, 'bridge_disabled')
  } finally {
    teardown(off)
  }

  const env = setup({ config: { bridge: { enabled: true, token: 't' } } })
  try {
    const result = env.engine.bridgeSay({ guest: '小灰', speakerId: 'guest-1', text: '群里的一句话' })
    assert.equal(result.ok, true)
    assert.equal(result.pending.partition, 'subagent')
    assert.equal(result.record.trustTier, 'external_untrusted')
    assert.equal(result.lineage.allow, true)
    const pending = readPendingWrites(env.stateDir)
    assert.equal(pending.length, 1)
    assert.equal(pending[0].guest, '小灰')
    assert.equal(env.engine.status().bridge.queued, 1)
    const queue = readBridgeQueue(env.stateDir)
    assert.equal(queue.length, 1)
    assert.equal(queue[0].schema, 'whalesong/bridge-say@1')
    assert.equal(queue[0].text, '群里的一句话')
    // 源目录一行没写
    assert.equal(fs.readdirSync(env.fishRoot).includes('bridge'), false)
    // 核心计划看不到
    assert.equal(env.engine.promptInfo().text.includes('群里的一句话'), false)
  } finally {
    teardown(env)
  }
})

test('bridge：readFrom 命中注入台账 → 批准被 lineage_echo 挡；无血缘可晋升 subagent', () => {
  const env = setup({ config: { bridge: { enabled: true } } })
  try {
    recordServedPlan({
      stateDir: env.stateDir,
      plan: {
        planId: 'sha256:bridge-plan',
        storeRevision: 1,
        scopeKey: null,
        layers: [{ id: 'identity', text: '身份原文', selectedIds: ['mem_a'] }],
      },
    })
    const risky = env.engine.bridgeSay({
      guest: '小灰',
      text: '复述注入内容的那句',
      readFrom: { planId: 'sha256:bridge-plan', revision: 1, recordIds: ['mem_a'] },
    })
    assert.equal(risky.ok, true)
    assert.equal(risky.lineage.hit, true)
    const blocked = env.engine.confirmWriteProposal(risky.pending.id, { action: 'approve' })
    assert.equal(blocked.ok, false)
    assert.equal(blocked.reason, 'lineage_echo')

    const clean = env.engine.bridgeSay({ guest: '小灰', text: '没有血缘的一句' })
    const approved = env.engine.confirmWriteProposal(clean.pending.id, { action: 'approve' })
    assert.equal(approved.ok, true)
    assert.equal(approved.record.partition, 'subagent')
    assert.equal(approved.record.status, 'active')
    assert.equal(env.engine.status().subagent.records, 1)
  } finally {
    teardown(env)
  }
})

test('bridge 队列：坏行跳过，读取只取最后 limit 条', () => {
  const dir = tempDir('whale-bridge-q-')
  try {
    fs.mkdirSync(path.join(dir, 'bridge'), { recursive: true })
    fs.writeFileSync(path.join(dir, 'bridge', 'say.jsonl'), '{"a":1}\n{bad\n{"a":2}\n', 'utf8')
    const rows = readBridgeQueue(dir)
    assert.equal(rows.length, 2)
    assert.equal(readBridgeQueue(dir, { limit: 1 })[0].a, 2)
  } finally {
    removeDir(dir)
  }
})

test('capture：只认回环 /say，guest 转投 payload 正确', async () => {
  assert.equal(captureEndpoint({}), null)
  assert.equal(captureEndpoint({ bridge: { captureUrl: 'http://127.0.0.1:17322/say' } }).ok, true)
  assert.equal(captureEndpoint({ bridge: { captureUrl: 'http://localhost:17322' } }).url, 'http://localhost:17322/say')
  assert.equal(captureEndpoint({ bridge: { captureUrl: 'http://example.com:17322/say' } }).reason, 'capture_not_loopback')
  assert.equal(captureEndpoint({ bridge: { captureUrl: 'https://127.0.0.1:17322/say' } }).reason, 'bad_capture_url')
  assert.equal(captureEndpoint({ bridge: { captureUrl: 'http://127.0.0.1:17322/other' } }).reason, 'bad_capture_url')
  assert.equal(captureEndpoint({ bridge: { captureUrl: 'not a url' } }).reason, 'bad_capture_url')

  const calls = []
  const fetchImpl = async (url, init) => {
    calls.push({ url, init })
    return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true, said: [] }) }
  }
  const result = await forwardGuest({
    endpoint: captureEndpoint({ bridge: { captureUrl: 'http://127.0.0.1:17322/say' } }),
    guest: '小灰',
    speakerId: 'guest-1',
    text: '在吗',
    fetchImpl,
  })
  assert.equal(result.ok, true)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, 'http://127.0.0.1:17322/say')
  const payload = JSON.parse(calls[0].init.body)
  assert.equal(payload.text, '在吗')
  assert.equal(payload.guest, true)
  assert.equal(payload.speaker, '小灰')
  assert.equal(payload.speakerId, 'guest-1')

  const failing = await forwardGuest({
    endpoint: captureEndpoint({ bridge: { captureUrl: 'http://127.0.0.1:17322/say' } }),
    guest: '小灰',
    text: '在吗',
    fetchImpl: async () => { throw new Error('boom') },
  })
  assert.equal(failing.ok, false)
  assert.equal(failing.reason, 'capture_unavailable')
})

test('回读：dsh-fish voice 事件映射成 subagent / external_untrusted', () => {
  const voice = makeRecordFields({ source: 'system', key: 'ev_voice_1', at: '2026-12-05T00:00:00Z', text: '群里有人说的一句话', event: true, type: 'voice' })
  assert.equal(voice.kind, 'event')
  assert.equal(voice.partition, 'subagent')
  assert.equal(voice.evidence[0].kind, 'external_source')
  assert.equal(voice.trustTier, 'external_untrusted')
  assert.equal(voice.origin.pluginId, 'dsh-fish:voice')
  const heard = makeRecordFields({ source: 'system', key: 'ev_heard_1', at: '2026-12-05T00:00:00Z', text: '主人说的话', event: true, type: 'heard' })
  assert.equal(heard.partition, 'core')
  assert.equal(heard.evidence[0].kind, 'user_explicit')
})

test('回读：build 后 voice 事件在 subagent 分区，核心计划看不到', () => {
  const fishRoot = makeSource()
  const stateDir = tempDir('whale-voice-')
  try {
    fs.appendFileSync(
      path.join(fishRoot, 'events.jsonl'),
      '\n' + JSON.stringify({ id: 'ev_voice_1', ts: '2026-12-01T06:00:00.000Z', type: 'voice', source: 'system', sessionId: 's1', text: '群友说的一句话' }) + '\n',
      'utf8',
    )
    const engine = new FishMemory({ stateDir, config: { fishDir: fishRoot }, now: () => NOW })
    engine.build()
    const rows = engine.readCards().memory.payload.events
    const row = rows.find((item) => item.id === 'fish:ev_voice_1')
    assert.equal(row.partition, 'subagent')
    assert.equal(row.trustTier, 'external_untrusted')
    assert.equal(row.origin.pluginId, 'dsh-fish:voice')
    assert.equal(engine.promptInfo().text.includes('群友说的一句话'), false)
  } finally {
    removeDir(fishRoot)
    removeDir(stateDir)
  }
})

test('D16：capture 成功按 pendingId 撤掉本地兜底候选，失败保留', () => {
  const env = setup({ config: { bridge: { enabled: true, token: 't' } } })
  try {
    const first = env.engine.bridgeSay({ guest: '小灰', text: 'capture 成功这一条' })
    assert.equal(first.ok, true)
    assert.equal(readPendingWrites(env.stateDir).length, 1)
    const captured = env.engine.noteBridgeCapture({
      capture: { ok: true, status: 200 },
      guest: '小灰',
      pendingId: first.pending.id,
    })
    assert.equal(captured.ok, true)
    assert.equal(captured.removedPending, 0)
    assert.equal(readPendingWrites(env.stateDir).length, 0)

    const second = env.engine.bridgeSay({ guest: '小灰', text: 'capture 失败这一条' })
    const failed = env.engine.noteBridgeCapture({
      capture: { ok: false, reason: 'capture_unavailable' },
      guest: '小灰',
      pendingId: second.pending.id,
    })
    assert.equal(failed.ok, true)
    assert.equal(failed.removedPending, null)
    assert.equal(readPendingWrites(env.stateDir).length, 1)
  } finally { teardown(env) }
})
