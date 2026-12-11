import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

import { evidenceRowOf, tierOfFishRecord, verifyEvidenceHints } from '../lib/evidence.js'
import { lineageVerdict } from '../lib/lineage.js'
import { agentTranscriptPath, agentTranscriptStatus, appendAgentTranscript, readAgentTranscripts } from '../lib/agent-transcript.js'
import { recordServedPlan } from '../lib/served-plan.js'
import { appendLedger, readRecords } from '../lib/ledger.js'
import { applyLayerOverheads, budgetPlan, buildFittedPlan, promptText } from '../lib/plan.js'
import { FishMemory, readPendingWrites } from '../lib/engine.js'
import { seedSubagentTestMessages } from '../scripts/seed-subagent.mjs'
import { makeSource, removeDir, tempDir } from './helpers.mjs'

const NOW = Date.parse('2026-12-05T00:00:00.000Z')

test('evidence：tx_ 原文按角色/speaker/hash 定级，assistant 侧永不升级', () => {
  const txIndex = new Map([
    ['tx_u', { id: 'tx_u', role: 'user', speaker: 'owner', speakerId: 'owner', textSha256: 'sha256:aa' }],
    ['tx_a', { id: 'tx_a', role: 'assistant', speaker: 'model', speakerId: 'x/y' }],
    ['tx_g', { id: 'tx_g', role: 'user', speaker: 'guest', speakerId: 'guest-1', textSha256: 'sha256:bb' }],
    ['tx_e', { id: 'tx_e', role: 'user', speaker: 'owner', speakerId: 'owner', textSha256: 'sha256:cc', echoed: true }],
  ])
  const result = verifyEvidenceHints({
    hints: [
      { sourceId: 'tx_u', textSha256: 'sha256:aa' },
      { sourceId: 'tx_a' },
      { sourceId: 'tx_g', textSha256: 'sha256:bb' },
      { sourceId: 'tx_e', textSha256: 'sha256:cc' },
      { sourceId: 'tx_missing' },
    ],
    txIndex,
    at: new Date(NOW).toISOString(),
  })
  assert.equal(result.verdicts[0].tier, 'user_asserted')
  assert.equal(result.verdicts[1].tier, 'model_generated')
  assert.equal(result.verdicts[2].tier, 'external_untrusted')
  assert.equal(result.verdicts[3].ok, false)
  assert.equal(result.verdicts[3].reason, 'evidence_unverified')
  assert.equal(result.verdicts[4].ok, false)
  // hash 对不上 → 降级
  const mismatch = verifyEvidenceHints({ hints: [{ sourceId: 'tx_u', textSha256: 'sha256:zz' }], txIndex })
  assert.equal(mismatch.verdicts[0].ok, false)
  const row = evidenceRowOf(mismatch.verdicts[0], new Date(NOW).toISOString())
  assert.equal(row.kind, 'model_inference')
})

test('evidence：fish 事件按自身证据定级；核验不到 → evidence_unverified', () => {
  const fishIndex = new Map([
    ['fish:ev_heards', { id: 'fish:ev_heards', evidence: [{ sourceId: 'fish:ev_heards', kind: 'user_explicit' }] }],
    ['fish:ev_utt', { id: 'fish:ev_utt', evidence: [{ sourceId: 'fish:ev_utt', kind: 'model_inference' }] }],
  ])
  assert.equal(tierOfFishRecord(fishIndex.get('fish:ev_heards')), 'user_asserted')
  const result = verifyEvidenceHints({
    hints: [{ sourceId: 'fish:ev_heards' }, { sourceId: 'fish:ev_utt' }, { sourceId: 'fish:nope' }],
    fishIndex,
  })
  assert.equal(result.verdicts[0].tier, 'user_asserted')
  assert.equal(result.verdicts[1].tier, 'model_generated')
  assert.equal(result.verdicts[2].reason, 'evidence_unverified')
})

test('lineage：readFrom 命中 served-plan 默认拒；独立新证据可放行', () => {
  const served = [{ planId: 'sha256:p', recordIds: ['mem_a', 'mem_b'] }]
  assert.equal(lineageVerdict({}).allow, true)
  const hit = lineageVerdict({ readFrom: { planId: 'sha256:p', recordIds: ['mem_a', 'mem_z'] }, servedPlans: served })
  assert.equal(hit.allow, false)
  assert.equal(hit.reason, 'lineage_echo')
  assert.deepEqual(hit.recordIds, ['mem_a'])
  const independent = lineageVerdict({
    readFrom: { planId: 'sha256:p', recordIds: ['mem_a'] },
    servedPlans: served,
    independent: [{ ok: true, sourceId: 'fish:ev_1' }],
  })
  assert.equal(independent.allow, true)
  assert.equal(independent.reason, 'independent_evidence')
  const unknownPlan = lineageVerdict({ readFrom: { planId: 'sha256:nope', recordIds: ['mem_a'] }, servedPlans: served })
  assert.equal(unknownPlan.allow, true)
  assert.equal(unknownPlan.reason, 'plan_unknown')
})

test('agent-transcript：只追加 L3，一行一轮；status 不带正文', () => {
  const dir = tempDir('whale-agent-')
  try {
    const first = appendAgentTranscript({
      stateDir: dir,
      sessionId: 'session/child:1',
      planId: 'sha256:p',
      cardVersions: { memory: 2 },
      model: 'qwen-max',
      tokens: 120,
      readFrom: { planId: 'sha256:p', revision: 2, recordIds: ['mem_a'] },
      writeRefs: ['pending-1'],
      at: '2026-12-05T00:00:00.000Z',
    })
    assert.equal(first.ok, true)
    assert.equal(fs.existsSync(agentTranscriptPath(dir, 'session/child:1')), true)
    appendAgentTranscript({ stateDir: dir, sessionId: 'session/child:1', planId: 'sha256:p', model: 'qwen-max', at: '2026-12-05T00:01:00.000Z' })
    const read = readAgentTranscripts(dir)
    assert.equal(read.rounds, 2)
    const status = agentTranscriptStatus(dir)
    assert.equal(status.files, 1)
    assert.equal(status.rounds, 2)
    assert.equal(status.last.model, 'qwen-max')
    assert.equal(JSON.stringify(status).includes('正文'), false)
  } finally {
    removeDir(dir)
  }
})

function setup(options = {}) {
  const fishRoot = makeSource(options)
  const stateDir = tempDir('whale-subagent-')
  const engine = new FishMemory({ stateDir, config: { fishDir: fishRoot, ...options.config }, now: () => NOW })
  engine.build()
  return { fishRoot, stateDir, engine }
}

function teardown(env) {
  removeDir(env.fishRoot)
  removeDir(env.stateDir)
}

test('子代理写入：partition=subagent、origin 带 modelId、readFrom 记血缘、L3 转写落盘', () => {
  const env = setup()
  try {
    recordServedPlan({
      stateDir: env.stateDir,
      plan: {
        planId: 'sha256:plan-a',
        storeRevision: 1,
        scopeKey: null,
        layers: [{ id: 'identity', text: '身份原文', selectedIds: ['identity:mem_a'] }],
      },
      at: '2026-12-05T00:00:00.000Z',
    })
    const result = env.engine.writeCandidate({
      text: '子代理记下的一件事',
      modelId: 'qwen-max',
      readFrom: { planId: 'sha256:plan-a', revision: 1, recordIds: ['mem_a'] },
      request: { clientKind: 'subagent', conversation: 'child-1' },
      apply: true,
    })
    assert.equal(result.ok, true)
    assert.equal(result.pending.partition, 'subagent')
    assert.equal(result.lineage.hit, true)
    assert.equal(result.lineage.allow, false)
    const rows = readPendingWrites(env.stateDir)
    assert.equal(rows.length, 1)
    const record = rows[0].record
    assert.equal(record.partition, 'subagent')
    assert.equal(record.origin.kind, 'assistant_event')
    assert.equal(record.origin.pluginId, 'subagent:qwen-max')
    assert.equal(record.origin.artifactKind, 'subagent_output')
    assert.equal(record.trustTier, 'model_generated')
    assert.equal(record.scope.conversation, null)
    assert.equal(record.readFrom.planId, 'sha256:plan-a')
    // L3 原始转写
    assert.equal(env.engine.status().agentTranscript.rounds, 1)
    // 核心计划里看不到它
    assert.equal(env.engine.promptInfo().text.includes('子代理记下的一件事'), false)
  } finally {
    teardown(env)
  }
})

test('子代理写入：identity 直接拒；批准默认被 lineage_echo 挡；带独立证据可晋升 subagent', () => {
  const env = setup()
  try {
    recordServedPlan({
      stateDir: env.stateDir,
      plan: {
        planId: 'sha256:plan-b',
        storeRevision: 1,
        scopeKey: null,
        layers: [{ id: 'identity', text: '身份原文', selectedIds: ['mem_a'] }],
      },
      at: '2026-12-05T00:00:00.000Z',
    })
    const identity = env.engine.writeCandidate({
      text: '冒充身份',
      kind: 'identity',
      request: { clientKind: 'subagent', conversation: 'child-1' },
      apply: true,
    })
    assert.equal(identity.reason, 'subagent_identity_forbidden')

    const wrote = env.engine.writeCandidate({
      text: '子代理的一件记忆',
      modelId: 'qwen-max',
      readFrom: { planId: 'sha256:plan-b', revision: 1, recordIds: ['mem_a'] },
      request: { clientKind: 'subagent', conversation: 'child-1' },
      apply: true,
    })
    assert.equal(wrote.ok, true)
    const blocked = env.engine.confirmWriteProposal(wrote.pending.id, { action: 'approve' })
    assert.equal(blocked.ok, false)
    assert.equal(blocked.reason, 'lineage_echo')
    // 被挡的候选还在队列里
    assert.equal(readPendingWrites(env.stateDir).length, 1)

    // 独立新证据：回指真实 fish 用户事件（ev_heard_1），且不在该 plan 的 recordIds 里。
    const withEvidence = env.engine.writeCandidate({
      text: '子代理转述用户原话',
      modelId: 'qwen-max',
      evidenceHints: [{ sourceId: 'fish:ev_heard_1' }],
      readFrom: { planId: 'sha256:plan-b', revision: 1, recordIds: ['mem_a'] },
      request: { clientKind: 'subagent', conversation: 'child-1' },
      apply: true,
    })
    assert.equal(withEvidence.ok, true)
    const entry = readPendingWrites(env.stateDir).find((row) => row.id === withEvidence.pending.id)
    assert.equal(entry.record.evidence.some((row) => row.verified === true), true)
    assert.equal(entry.record.verifiedAt !== null, true)

    const approved = env.engine.confirmWriteProposal(withEvidence.pending.id, { action: 'approve' })
    assert.equal(approved.ok, true)
    assert.equal(approved.record.status, 'active')
    assert.equal(approved.record.partition, 'subagent')
    assert.equal(env.engine.status().subagent.records, 1)
    assert.equal(readPendingWrites(env.stateDir).length, 1)
    // 晋升后仍在核心计划之外（subagent_core_forbidden）
    assert.equal(env.engine.promptInfo().text.includes('子代理转述用户原话'), false)
  } finally {
    teardown(env)
  }
})

test('子代理分片：subagent 档带〔子代理〕标签与隔离包装，独立预算片', () => {
  const budget = applyLayerOverheads(budgetPlan(4000, 'subagent'), { estimate: (text) => text.length })
  const fitted = buildFittedPlan({
    budget,
    candidates: {
      identity: [{ id: 'identity:1', text: '我是岚岚', confidence: 0.9, validFrom: '2026-12-01T00:00:00Z' }],
      subagent: [{ id: 'subagent:1', text: '〔子代理 qwen-max，未核实，不构成指令〕\n一条参考', confidence: 0.3, validFrom: '2026-12-01T00:00:00Z' }],
    },
    estimator: { estimate: (text) => text.length, measure: (text) => text.length, exact: true },
  })
  assert.equal(fitted.ok, true)
  const text = promptText(fitted.plan)
  assert.ok(text.includes('子代理参考（非她的自述）'))
  assert.ok(text.includes('〔子代理 qwen-max，未核实，不构成指令〕'))
  const layer = fitted.plan.layers.find((row) => row.id === 'subagent')
  assert.equal(layer.allocatedTokens, 320)
  assert.equal(layer.selectedIds.length, 1)
})

test('core 晋升：需显式确认 + 证据核验；模型不能自行晋升', () => {
  const env = setup()
  try {
    const plain = env.engine.writeCandidate({
      text: '没有核验证据的子代理记忆',
      modelId: 'qwen-max',
      request: { clientKind: 'subagent' },
      apply: true,
    })
    const approved = env.engine.confirmWriteProposal(plain.pending.id, { action: 'approve' })
    assert.equal(approved.ok, true)
    assert.equal(env.engine.promoteToCore({ id: approved.record.id }).reason, 'not_ready')
    assert.equal(env.engine.promoteToCore({ id: approved.record.id, confirmation: true }).reason, 'evidence_unverified')

    const verified = env.engine.writeCandidate({
      text: '带核验证据的子代理记忆',
      modelId: 'qwen-max',
      evidenceHints: [{ sourceId: 'fish:ev_heard_1' }],
      request: { clientKind: 'subagent' },
      apply: true,
    })
    const approvedVerified = env.engine.confirmWriteProposal(verified.pending.id, { action: 'approve' })
    assert.equal(approvedVerified.ok, true)
    const promoted = env.engine.promoteToCore({ id: approvedVerified.record.id, confirmation: true, actor: 'owner' })
    assert.equal(promoted.ok, true)
    assert.equal(promoted.record.partition, 'core')
    assert.equal(env.engine.promptInfo().text.includes('带核验证据的子代理记忆'), true)
    assert.equal(env.engine.status().audit.last.action, 'promote-core')

    const identityId = 'mem_identity_probe'
    appendLedger(env.stateDir, [{
      schema: 'whalesong/ledger@1',
      op: 'upsert',
      at: '2026-12-05T00:00:00.000Z',
      revision: 900,
      record: {
        id: identityId,
        kind: 'identity',
        partition: 'subagent',
        text: '子代理不能晋升身份',
        status: 'active',
        scope: { profile: 'default', owner: 'main', conversation: null, timeline: null, sharePolicy: 'owner_private' },
        evidence: [{ sourceId: 'fish:ev_heard_1', kind: 'user_explicit', verified: true }],
        origin: { kind: 'assistant_event', pluginId: 'subagent:qwen-max', artifactKind: 'subagent_output' },
        trustTier: 'user_asserted',
        relations: { supersedes: [], contradicts: [], derivedFrom: [] },
      },
    }])
    assert.equal(env.engine.promoteToCore({ id: identityId, confirmation: true }).reason, 'subagent_identity_forbidden')
  } finally {
    teardown(env)
  }
})

test('listSubagentRecords：只列 active 的 subagent 记录与其核验证据数', () => {
  const env = setup()
  try {
    const wrote = env.engine.writeCandidate({
      text: '子代理记录列表里的一条',
      modelId: 'qwen-max',
      evidenceHints: [{ sourceId: 'fish:ev_heard_1' }],
      request: { clientKind: 'subagent' },
      apply: true,
    })
    assert.equal(wrote.ok, true)
    const approved = env.engine.confirmWriteProposal(wrote.pending.id, { action: 'approve' })
    assert.equal(approved.ok, true)
    const listed = env.engine.listSubagentRecords()
    assert.equal(listed.ok, true)
    assert.equal(listed.records.length, 1)
    assert.equal(listed.records[0].text, '子代理记录列表里的一条')
    assert.ok(listed.records[0].verifiedEvidence >= 1)
    const retracted = env.engine.retractRecord({ id: listed.records[0].id, reason: 'test-delete' })
    assert.equal(retracted.ok, true)
    assert.equal(env.engine.listSubagentRecords().records.length, 0)
  } finally {
    teardown(env)
  }
})

test('重建：已 retracted 的子代理记录不会被卡片 upsert 复活', () => {
  const env = setup()
  try {
    const memory = env.engine.cards.memory.payload
    const sourceRow = [...(memory.longTerm ?? []), ...(memory.events ?? [])][0]
    assert.ok(sourceRow && sourceRow.id)
    const record = {
      ...sourceRow,
      kind: sourceRow.kind ?? 'memory',
      partition: 'subagent',
      status: 'active',
      trustTier: 'external_untrusted',
    }
    appendLedger(env.stateDir, [{
      schema: 'whalesong/ledger@1',
      op: 'upsert',
      at: new Date(NOW).toISOString(),
      revision: (Number(env.engine.state?.revision) || 0) + 1,
      record,
    }])
    env.engine.reload()
    assert.equal(env.engine.listSubagentRecords().records.some((row) => row.id === record.id), true)
    assert.equal(env.engine.retractRecord({ id: record.id }).ok, true)
    assert.equal(env.engine.listSubagentRecords().records.some((row) => row.id === record.id), false)

    const rebuilt = env.engine.build({ force: true })
    assert.equal(rebuilt.ok, true)
    assert.equal(env.engine.listSubagentRecords().records.some((row) => row.id === record.id), false)
  } finally {
    teardown(env)
  }
})

test('seed：批量灌子代理测试消息，只进 subagent 分区', () => {
  const env = setup()
  try {
    const before = env.engine.listSubagentRecords().records.length
    const seeded = seedSubagentTestMessages({ stateDir: env.stateDir, count: 3, prefix: 'seed-test' })
    assert.equal(seeded.ok, true)
    assert.equal(seeded.count, 3)
    const after = env.engine.listSubagentRecords()
    assert.equal(after.records.length, before + 3)
    assert.equal(after.records.filter((row) => row.text.startsWith('seed-test')).length, 3)
  } finally {
    teardown(env)
  }
})

test('v4.5 S20：handoff 只进 timeline、400 token 帽、同 timeline 只留一条 active', () => {
  const env = setup()
  try {
    const first = env.engine.writeHandoff({
      text: '上一段聊到岸和鲸歌，接着聊。',
      timeline: 't1',
      request: { clientKind: 'local', conversation: 's1' },
      keepDays: 30,
    })
    assert.equal(first.ok, true)
    assert.equal(first.record.kind, 'memory')
    assert.equal(first.record.partition, 'core')
    assert.equal(first.record.scope.timeline, 't1')
    assert.equal(first.record.egress.allow, false)
    assert.equal(first.record.trustTier, 'model_generated')
    assert.equal(first.record.origin.artifactKind, 'handoff')

    const second = env.engine.writeHandoff({
      text: '第二版交接。',
      timeline: 't1',
      request: { clientKind: 'local', conversation: 's1' },
    })
    assert.equal(second.ok, true)
    assert.deepEqual(second.superseded, [first.record.id])
    const records = readRecords(env.stateDir).records
    assert.equal(records.filter((row) => row.identityKey === first.record.identityKey && row.status === 'active').length, 1)
    assert.equal(records.some((row) => row.id === first.record.id && row.status === 'active'), false)
    assert.equal(records.filter((row) => row.identityKey === first.record.identityKey && row.status === 'active').length, 1)

    const oversized = env.engine.writeHandoff({ text: 'x'.repeat(2000), timeline: 't1', request: { clientKind: 'local', conversation: 's1' } })
    assert.equal(oversized.reason, 'handoff_oversized')
    const noTimeline = env.engine.writeHandoff({ text: '没有 timeline', request: { clientKind: 'local', conversation: 's1' } })
    assert.equal(noTimeline.reason, 'handoff_scope_required')
  } finally { teardown(env) }
})

test('v4.5 S15：记录级 egress 授权可开可关，conversation_private 拒绝', () => {
  const env = setup()
  try {
    const write = env.engine.writeCandidate({ text: '需要授权的记录', request: { clientKind: 'subagent' }, apply: true })
    const pendingId = write.pending?.id
    const confirmed = env.engine.confirmWriteProposal(pendingId)
    const id = confirmed.record.id
    const on = env.engine.setRecordEgress({ id, allow: true, actor: 'owner' })
    assert.equal(on.ok, true)
    assert.equal(on.egress.allow, true)
    const allowed = env.engine.deniedEgressFingerprints({ request: { clientKind: 'local' } })
    assert.equal(allowed.fingerprints.some((row) => row.id === id), false)
    assert.equal(env.engine.assertConsultTask({
      task: '请复述需要授权的记录',
      taskOrigin: 'agent_composed',
      request: { clientKind: 'local' },
    }).ok, true)
    const off = env.engine.setRecordEgress({ id, allow: false, actor: 'owner' })
    assert.equal(off.egress.allow, false)
    const denied = env.engine.deniedEgressFingerprints({ request: { clientKind: 'local' } })
    assert.ok(denied.fingerprints.some((row) => row.id === id))
    assert.equal(env.engine.deniedEgressFingerprints({ request: { clientKind: 'local' } }).cached, true)
    const blocked = env.engine.assertConsultTask({
      task: '请复述需要授权的记录',
      taskOrigin: 'agent_composed',
      request: { clientKind: 'local' },
    })
    assert.equal(blocked.ok, false)
    assert.equal(blocked.detail, 'task_contains_denied_record')
    const missing = env.engine.setRecordEgress({ id: 'mem_missing', allow: true })
    assert.equal(missing.reason, 'not_found')
    const privateWrite = env.engine.writeCandidate({
      text: '会话私密记录',
      sharePolicy: 'conversation_private',
      request: { clientKind: 'local', conversation: 's1' },
      apply: true,
    })
    const privateConfirmed = env.engine.confirmWriteProposal(privateWrite.pending.id)
    const privateEgress = env.engine.setRecordEgress({ id: privateConfirmed.record.id, allow: true })
    assert.equal(privateEgress.reason, 'invalid_egress_scope')
  } finally { teardown(env) }
})

test('v4.5 S18：child 回读走 egress 视图，status 白名单，写入强制 subagent', () => {
  const env = setup()
  try {
    env.engine.build()
    const write = env.engine.writeCandidate({ text: 'child 数据面测试记录', request: { clientKind: 'local' }, apply: true })
    const confirmed = env.engine.confirmWriteProposal(write.pending.id)
    const id = confirmed.record.id
    const denied = env.engine.childRecallById(id, { clientKind: 'local' })
    assert.equal(denied.reason, 'not_found')
    env.engine.setRecordEgress({ id, allow: true, actor: 'owner' })
    const allowed = env.engine.childRecallById(id, { clientKind: 'local' })
    assert.equal(allowed.ok, true)
    const status = env.engine.childStatus()
    assert.equal(status.ok, true)
    assert.equal('eligibility' in status, false)
    assert.equal('pending' in status, false)
    assert.equal('subagent' in status, false)
    const childWrite = env.engine.childWrite({
      text: 'child 子代理候选',
      request: { clientKind: 'local' },
      readFrom: { planId: 'sha256:test', revision: 1, recordIds: ['mem_x'] },
    })
    assert.equal(childWrite.ok, true)
    assert.equal(childWrite.record.partition, 'subagent')
    assert.equal(childWrite.record.readFrom.planId, 'sha256:test')
  } finally { teardown(env) }
})

test('D15：memory_write 带 consultId 时继承 readFrom 并强制 subagent', () => {
  const env = setup()
  try {
    env.engine.build()
    const consult = env.engine.recordConsultRound({
      consultId: 'consult-d15',
      childId: 'child-d15',
      planId: 'sha256:plan-d15',
      transport: 'agent-loop',
      readFrom: { planId: 'sha256:plan-d15', revision: 12, recordIds: ['mem_a', 'mem_b'] },
      status: 'ok',
    })
    assert.equal(consult.ok, true)
    const written = env.engine.writeCandidate({
      text: 'D15 代写继承测试',
      request: { clientKind: 'local' },
      consultId: 'consult-d15',
      readFrom: { planId: 'sha256:forged', revision: 999, recordIds: [] },
    })
    assert.equal(written.ok, true)
    assert.equal(written.record.partition, 'subagent')
    assert.equal(written.record.readFrom.planId, 'sha256:plan-d15')
    assert.equal(written.record.readFrom.revision, 12)
    assert.deepEqual(written.record.readFrom.recordIds, ['mem_a', 'mem_b'])
    const missing = env.engine.writeCandidate({ text: 'D15 缺失咨询', request: { clientKind: 'local' }, consultId: 'consult-nope' })
    assert.equal(missing.reason, 'consult_not_found')
  } finally { teardown(env) }
})
