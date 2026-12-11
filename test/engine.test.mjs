import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

import { FishMemory, readPendingWrites, tokenize } from '../lib/engine.js'
import { fallbackEstimator } from '../lib/estimator.js'
import { createEstimatorRegistry } from '../lib/estimator-registry.js'
import { makeCard } from '../lib/seal.js'
import { appendLedger, writeRecords } from '../lib/ledger.js'
import { makeSource, removeDir, tempDir } from './helpers.mjs'

const NOW = Date.parse('2026-12-02T00:00:00.000Z')

function setup(options = {}) {
  const fishRoot = makeSource(options)
  const stateDir = tempDir('fish-state-')
  const engine = new FishMemory({ stateDir, config: { fishDir: fishRoot, ...options.config }, now: () => NOW })
  return { fishRoot, stateDir, engine }
}

function teardown({ fishRoot, stateDir }) {
  removeDir(fishRoot)
  removeDir(stateDir)
}

test('estimator：本地注入无 modelId 时用引擎自己的 host 口径，不走 registry 回退', () => {
  const env = setup()
  try {
    env.engine.build()
    const host = { kind: 'host_estimate', exact: false, version: 'test-host', estimate: (text) => String(text).length }
    const registry = createEstimatorRegistry()
    registry.register('some-model', fallbackEstimator())
    const engine = new FishMemory({
      stateDir: env.stateDir,
      config: { fishDir: env.fishRoot },
      now: () => NOW,
      estimator: host,
      estimators: registry,
    })
    const info = engine.promptInfo()
    assert.equal(info.ok, true)
    assert.equal(info.plan.estimator.kind, 'host_estimate')
    assert.equal(info.plan.estimatorId, 'host_estimate/test-host')

    // 带未知 model 时仍按 registry 回退，不静默用错口径（taskText 让这次不走缓存复用）。
    const withModel = engine.promptInfo({ model: 'unknown-model', taskText: 'x' })
    assert.equal(withModel.plan.estimator.kind, 'fallback_estimated')
  } finally {
    teardown(env)
  }
})

test('setBudgetSettings：每层上限写 settings，plan 用 cap 且 planId 变', () => {
  const env = setup()
  try {
    env.engine.build()
    const before = env.engine.promptInfo({ taskText: 'x' })
    const updated = env.engine.setBudgetSettings({ promptBudgetTokens: 2000, layerCaps: { recent: 0, index: 10 } })
    assert.equal(updated.ok, true)
    assert.equal(updated.budget.promptBudgetTokens, 2000)
    const after = env.engine.promptInfo({ taskText: 'x' })
    assert.notEqual(after.plan.planId, before.plan.planId)
    const byId = (id) => after.plan.layers.find((layer) => layer.id === id)
    assert.equal(byId('recent').allocatedTokens, 0)
    assert.equal(byId('index').allocatedTokens, 10)
    const status = env.engine.status()
    assert.equal(status.budgetSettings.promptBudgetTokens, 2000)
    assert.deepEqual(status.budgetSettings.layerCaps, { recent: 0, index: 10 })
    assert.ok(status.budgetSettings.layerQuotas.identity > 0)
  } finally {
    teardown(env)
  }
})

test('build：一次建三张卡，版本都是 v1，封存档落盘', () => {
  const env = setup()
  try {
    const result = env.engine.build()
    assert.equal(result.ok, true)
    assert.deepEqual(result.versions, { memory: 1, persona: 1, character: 1 })
    assert.equal(result.persona.name, '岚岚')
    assert.equal(fs.existsSync(path.join(env.stateDir, 'cards', 'memory.json')), true)
    assert.equal(fs.existsSync(path.join(env.stateDir, 'state.json')), true)
    // 建完不能留下 pending 标记
    assert.equal(fs.existsSync(path.join(env.stateDir, 'pending-build.json')), false)
  } finally {
    teardown(env)
  }
})

test('recover：上回写到一半，载入时按 pending 补齐 versions / head / state', () => {
  const env = setup()
  try {
    env.engine.build()
    const paths = env.engine.paths()
    const read = (file) => JSON.parse(fs.readFileSync(file, 'utf8'))
    const chains = {
      memory: read(paths.versions('memory')),
      persona: read(paths.versions('persona')),
      character: read(paths.versions('character')),
    }
    const state = read(paths.state)

    // 假装 v2 的 memory 已经造好、意图也落了盘，但只写了 pending 就崩了。
    const v1 = chains.memory.at(-1)
    const v2 = makeCard({
      kind: 'memory',
      version: 2,
      createdAt: NOW,
      prev: v1.id ?? 'memory-v1',
      payload: { section: 'memory', longTerm: [], recovered: true },
    })
    const intent = {
      schema: 'dsh-whalesong/pending@1',
      at: new Date(NOW).toISOString(),
      chains: { ...chains, memory: [...chains.memory, v2] },
      state: { ...state, builtAt: '2026-12-02T00:00:00.000Z', versions: { memory: 2, persona: 1, character: 1 } },
    }
    fs.writeFileSync(paths.pending, JSON.stringify(intent, null, 2), 'utf8')

    // 顺手把 head 弄回 v1，验证恢复会把它修回 v2
    fs.writeFileSync(paths.head('memory'), JSON.stringify(v1, null, 2), 'utf8')

    const fresh = new FishMemory({ stateDir: env.stateDir, config: { fishDir: env.fishRoot }, now: () => NOW })
    const status = fresh.status()
    assert.equal(status.cards.memory.version, 2)
    assert.deepEqual(status.cards.persona.version, 1)
    assert.equal(status.verified, true)
    assert.equal(fs.existsSync(paths.pending), false)
    assert.equal(JSON.parse(fs.readFileSync(paths.head('memory'), 'utf8')).version, 2)
    assert.equal(JSON.parse(fs.readFileSync(paths.state, 'utf8')).versions.memory, 2)
  } finally {
    teardown(env)
  }
})

test('build：已经建过就拒绝，force 才追加新版本', () => {
  const env = setup()
  try {
    assert.equal(env.engine.build().ok, true)
    const again = env.engine.build()
    assert.equal(again.ok, false)
    assert.equal(again.reason, 'already-built')
    const forced = env.engine.build({ force: true })
    assert.equal(forced.ok, true)
    assert.equal(forced.versions.memory, 2)
    assert.equal(env.engine.verify().ok, true)
  } finally {
    teardown(env)
  }
})

test('build：没有数据源 / 没有真数据 → 明确拒绝，不写卡', () => {
  const stateDir = tempDir('fish-state-')
  try {
    const noSource = new FishMemory({ stateDir, config: { fishDir: 'Z:/nope' }, now: () => NOW })
    const result = noSource.build()
    assert.equal(result.ok, false)
    assert.equal(result.reason, 'no-source')
    assert.equal(fs.existsSync(path.join(stateDir, 'cards', 'memory.json')), false)
  } finally {
    removeDir(stateDir)
  }
})

test('status：初始化、四段结构、基质六维、数据源清单', () => {
  const env = setup()
  try {
    env.engine.build()
    const status = env.engine.status()
    assert.equal(status.initialized, true)
    assert.equal(status.verified, true)
    assert.equal(status.cards.memory.version, 1)
    assert.ok(status.sections.memory.longTerm > 0)
    assert.equal(status.sections.memory.decay, 'ok')
    assert.ok(status.sections.persona.values > 0)
    assert.equal(status.sections.character.speech, 'ok')
    assert.equal(status.substrate.length, 6)
    assert.equal(status.fish.exists, true)
  } finally {
    teardown(env)
  }
})

test('verify：版本链结构被改 → chain-broken，不再注入', () => {
  const env = setup()
  try {
    env.engine.build()
    const file = path.join(env.stateDir, 'cards', 'memory.versions.json')
    const rows = JSON.parse(fs.readFileSync(file, 'utf8'))
    rows[0].version = 2
    fs.writeFileSync(file, JSON.stringify(rows), 'utf8')
    env.engine.reload()
    const result = env.engine.verify()
    assert.equal(result.ok, false)
    assert.equal(result.chains.memory.reason, 'chain-broken')
    // 结构断了的卡不再进上下文
    assert.equal(env.engine.promptText(), '')
  } finally {
    teardown(env)
  }
})

test('eligibility：撤回的记录不进注入，status 给出原因', () => {
  const env = setup()
  try {
    env.engine.build()
    const file = path.join(env.stateDir, 'cards', 'memory.versions.json')
    const rows = JSON.parse(fs.readFileSync(file, 'utf8'))
    const target = rows[0].payload.longTerm[0]
    target.status = 'retracted'
    fs.writeFileSync(file, JSON.stringify(rows), 'utf8')
    env.engine.reload()
    assert.equal(env.engine.promptText().includes(String(target.text).slice(0, 40)), false)
    const eligibility = env.engine.status().eligibility
    assert.equal(eligibility.memory.byReason.retracted, 1)
    assert.ok(eligibility.memory.excluded >= 1)
  } finally {
    teardown(env)
  }
})

test('verify：head 被改报 head-mismatch；head 删掉不算（能按链重建）', () => {
  const env = setup()
  try {
    env.engine.build()
    const head = path.join(env.stateDir, 'cards', 'memory.json')
    const rows = JSON.parse(fs.readFileSync(head, 'utf8'))
    rows.payload.longTerm.push({ id: 'fake', text: '视图文件手改' })
    fs.writeFileSync(head, JSON.stringify(rows), 'utf8')
    env.engine.reload()
    const bad = env.engine.verify()
    assert.equal(bad.ok, false)
    assert.equal(bad.chains.memory.reason, 'head-mismatch')
    assert.equal(env.engine.promptText(), '')

    fs.rmSync(head)
    env.engine.reload()
    assert.equal(env.engine.verify().ok, true)
    assert.ok(env.engine.promptText().length > 0)
  } finally {
    teardown(env)
  }
})

test('promptText：注入三卡要点与最近事件，没建卡时为空', () => {
  const env = setup()
  try {
    assert.equal(env.engine.promptText(), '')
    env.engine.build()
    const text = env.engine.promptText()
    assert.ok(text.includes('身份/价值核心'))
    assert.ok(text.includes('近期事件') || text.includes('索引线索'))
    assert.ok(text.length < 4000)
    // 索引是派生文件，build 后应落盘；status 回显四层
    assert.equal(fs.existsSync(path.join(env.stateDir, 'index.json')), true)
    const status = env.engine.status()
    assert.equal(status.layers.L0.name, 'INDEX')
    assert.ok(status.layers.L0.items > 0)
    assert.equal(status.layers.L2.name, 'EVENTS')
    assert.equal(status.layers.L3.name, 'ARCHIVE')
  } finally {
    teardown(env)
  }
})

test('recallById：按 id 回查原文，越权/不存在统一 not_found', () => {
  const env = setup()
  try {
    env.engine.build()
    const cards = env.engine.readCards()
    const memory = cards.memory.payload.longTerm[0]
    const event = cards.memory.payload.events[0]
    const hit = env.engine.recallById(memory.id)
    assert.equal(hit.ok, true)
    assert.equal(hit.text, String(memory.text))
    assert.equal(hit.resultOrigin, 'tool_result')
    assert.ok(Array.isArray(hit.evidence))
    const eventAlias = env.engine.recallById('evt_' + String(event.id).replace(/^fish:ev_/, ''))
    assert.equal(eventAlias.ok, true)
    assert.equal(eventAlias.id, String(event.id))
    assert.equal(env.engine.recallById('mem_does_not_exist').reason, 'not_found')
    assert.equal(env.engine.recallById('ident:summary').reason, 'not_found')
  } finally {
    teardown(env)
  }
})

test('recall：字面命中长期记忆与事件，跨不过别的词', () => {
  const env = setup()
  try {
    env.engine.build()
    const accessFile = path.join(env.stateDir, 'access.json')
    assert.equal(fs.existsSync(accessFile), false)
    const hit = env.engine.recall({ query: '岚岚' })
    assert.equal(hit.ok, true)
    assert.ok(hit.total > 0)
    assert.ok(hit.hits[0].weight !== null)
    assert.equal(fs.existsSync(accessFile), true)
    const ledger = JSON.parse(fs.readFileSync(accessFile, 'utf8'))
    assert.ok(Object.keys(ledger.items).length > 0)
    assert.ok(env.engine.status().weights.hits >= 1)
    const miss = env.engine.recall({ query: '量子纠缠' })
    assert.equal(miss.total, 0)
    assert.deepEqual(env.engine.recall({ query: '' }).hits, [])
  } finally {
    teardown(env)
  }
})

test('权重：阈值只挡不删；access 坏了也能用', () => {
  const env = setup()
  try {
    env.engine.build()
    const strict = new FishMemory({
      stateDir: env.stateDir,
      config: { fishDir: env.fishRoot, injectMinWeight: 5 },
      now: () => NOW,
    })
    const text = strict.promptText()
    assert.equal(text.includes('- 索 '), false)
    const status = strict.status()
    assert.ok(status.weights.belowMin > 0)
    assert.ok(status.weights.items > status.weights.belowMin)

    fs.writeFileSync(path.join(env.stateDir, 'access.json'), '{broken', 'utf8')
    const fresh = new FishMemory({ stateDir: env.stateDir, config: { fishDir: env.fishRoot }, now: () => NOW })
    assert.equal(fresh.status().weights.hits, 0)
    assert.equal(fresh.recall({ query: '岚岚' }).ok, true)
  } finally {
    teardown(env)
  }
})

test('旧 access schema 仍认，并在写回时升级', () => {
  const env = setup()
  try {
    env.engine.build()
    fs.writeFileSync(
      path.join(env.stateDir, 'access.json'),
      JSON.stringify({
        schema: 'dsh-fish-memory/access@1',
        items: { 'ident:summary': { hits: 3, first: '2026-12-01T00:00:00.000Z', last: '2026-12-01T00:00:00.000Z' } },
        updatedAt: '2026-12-01T00:00:00.000Z',
      }),
      'utf8',
    )
    const fresh = new FishMemory({ stateDir: env.stateDir, config: { fishDir: env.fishRoot }, now: () => NOW })
    assert.ok(fresh.status().weights.hits >= 3)
    fresh.recall({ query: '岚岚' })
    assert.equal(JSON.parse(fs.readFileSync(path.join(env.stateDir, 'access.json'), 'utf8')).schema, 'dsh-whalesong/access@1')
  } finally {
    teardown(env)
  }
})

test('PromptPlan：注入与预览同一份、冻结，重建后 planId/revision 变化', () => {
  const env = setup()
  try {
    env.engine.build()
    const first = env.engine.promptInfo()
    const plan = env.engine.currentPlan()
    assert.ok(first.plan)
    assert.equal(first.plan.status !== 'failed', true)
    assert.equal(Object.isFrozen(plan), true)
    assert.match(plan.planId, /^sha256:[a-f0-9]{64}$/)
    assert.equal(plan.planId, first.plan.planId)
    assert.equal(first.text, env.engine.promptText())
    assert.equal(env.engine.promptInfo().plan.planId, first.plan.planId)

    env.engine.build({ force: true })
    const second = env.engine.promptInfo()
    const secondPlan = env.engine.currentPlan()
    assert.notEqual(secondPlan.planId, plan.planId)
    assert.notEqual(second.plan.planId, first.plan.planId)
    assert.ok(second.plan.storeRevision > first.plan.storeRevision)
  } finally {
    teardown(env)
  }
})

test('PromptPlan：过期后重建；同内容输入 planId 不变，estimator 失败时清空注入并报原因', () => {
  const env = setup()
  try {
    env.engine.build()
    let clock = NOW
    const timed = new FishMemory({ stateDir: env.stateDir, config: { fishDir: env.fishRoot }, now: () => clock })
    const first = timed.promptInfo()
    clock = Date.parse(first.plan.expiresAt) + 1
    const second = timed.promptInfo()
    // v4.3 §12：时间不进哈希。同一内容输入重建，planId 必须相同，只有 createdAt/expiresAt 变。
    assert.equal(second.plan.planId, first.plan.planId)
    assert.notEqual(second.plan.createdAt, first.plan.createdAt)
    assert.equal(timed.planSignal.code, 'plan_expired')

    const broken = new FishMemory({
      stateDir: env.stateDir,
      config: { fishDir: env.fishRoot },
      now: () => clock,
      estimator: { kind: 'host_estimate', exact: false, estimate: () => { throw new Error('boom') } },
    })
    const info = broken.promptInfo()
    assert.equal(info.emptyReason, 'estimator_failed')
    assert.equal(info.text, '')
    assert.equal(broken.promptText(), '')
  } finally {
    teardown(env)
  }
})

test('promptInfo：就是 promptText 的原文，带预算与空的原因', () => {
  const env = setup()
  try {
    const empty = env.engine.promptInfo()
    assert.equal(empty.text, '')
    assert.equal(empty.initialized, false)
    assert.equal(empty.emptyReason, 'not-built')
    assert.equal(empty.budget, 5500)

    env.engine.build()
    const info = env.engine.promptInfo()
    assert.equal(info.text, env.engine.promptText())
    assert.equal(info.length, info.text.length)
    assert.ok(info.length > 0)
    assert.equal(info.verified, true)
    assert.equal(info.emptyReason, null)
    assert.ok(info.lines > 1)
  } finally {
    teardown(env)
  }
})

test('tokenize：中文二字切 + ASCII 整词', () => {
  assert.deepEqual(tokenize('啊'), [])
  assert.deepEqual(tokenize('岚岚').sort(), ['岚岚'])
  const words = tokenize('看 BV1abc 的视频')
  assert.ok(words.includes('bv1abc'))
  assert.ok(words.includes('视频'))
})


test('PromptPlan：任务文本进 relevant，宿主窗口进 B_eff；任务变化换 planId', () => {
  const env = setup()
  try {
    env.engine.build()
    const info = env.engine.promptInfo({ taskText: '林间', contextWindow: 4000 })
    const relevant = info.plan.layers.find((layer) => layer.id === 'relevant')
    assert.ok(relevant.selectedCount >= 1)
    assert.equal(info.plan.budget.hostWindow, 4000)
    assert.equal(info.plan.budget.effectiveTokens, 4000)
    const first = info.plan.planId
    assert.equal(env.engine.promptInfo().plan.planId, first)
    const other = env.engine.promptInfo({ taskText: '今天天气不错', contextWindow: 4000 })
    assert.notEqual(other.plan.planId, first)
    assert.equal(other.plan.layers.find((layer) => layer.id === 'relevant').selectedCount, 0)
  } finally {
    teardown(env)
  }
})


test('writeCandidate：默认只校验；apply 只写 pending 队列', () => {
  const env = setup()
  try {
    env.engine.build()
    const dry = env.engine.writeCandidate({ text: '新的候选记忆', trustTier: 'user_explicit' })
    assert.equal(dry.ok, true)
    const applied = env.engine.writeCandidate({ text: '新的候选记忆二', trustTier: 'user_explicit', apply: true })
    assert.equal(applied.ok, true)
    assert.equal(applied.pending.status, 'candidate')
    const file = path.join(env.stateDir, 'pending', 'pending.jsonl')
    assert.equal(fs.existsSync(file), true)
    assert.ok(fs.readFileSync(file, 'utf8').includes('新的候选记忆二'))
    const denied = env.engine.writeCandidate({ text: '冒充身份', kind: 'identity', originKind: 'assistant_event', evidenceKind: 'model_inference' })
    assert.equal(denied.reason, 'identity_not_allowed')
  } finally {
    teardown(env)
  }
})

function conversationRecord(overrides = {}) {
  return {
    id: 'mem_conv_1',
    text: '只在这个会话里说的话',
    kind: 'identity',
    partition: 'core',
    status: 'active',
    scope: { profile: 'default', owner: 'main', conversation: 'c1', timeline: null, sharePolicy: 'conversation_private' },
    validFrom: '2026-12-01T00:00:00.000Z',
    validUntil: null,
    verifiedAt: '2026-12-01T00:00:00.000Z',
    confidence: 0.9,
    evidence: [{ sourceId: 'tx_1', kind: 'user_explicit', at: '2026-12-01T00:00:00.000Z' }],
    origin: { kind: 'user_event', pluginId: null, artifactKind: null },
    egress: { allow: false, reason: 'default_deny' },
    relations: { supersedes: [], contradicts: [], derivedFrom: [] },
    readFrom: null,
    trustTier: 'user_asserted',
    ...overrides,
  }
}

test('PromptPlan：注入携带 conversation 时会话级记录可见，不携带则不可达（D12）', () => {
  const env = setup()
  try {
    env.engine.build()
    writeRecords(env.stateDir, [conversationRecord()], 50)
    const fresh = new FishMemory({ stateDir: env.stateDir, config: { fishDir: env.fishRoot }, now: () => NOW })
    const without = fresh.promptInfo()
    assert.equal(without.text.includes('只在这个会话里说的话'), false)
    const withConversation = fresh.promptInfo({ request: { conversation: 'c1' } })
    assert.equal(withConversation.text.includes('只在这个会话里说的话'), true)
    // 另一个会话读不到
    const other = fresh.promptInfo({ request: { conversation: 'c2' } })
    assert.equal(other.text.includes('只在这个会话里说的话'), false)
  } finally {
    teardown(env)
  }
})

test('PromptPlan：timeline 由 principal 映射绑定，两个会话共享同一条 timeline 才可见', () => {
  const env = setup()
  try {
    env.engine.build()
    const record = conversationRecord({
      id: 'mem_tl_1',
      scope: { profile: 'default', owner: 'main', conversation: null, timeline: 't1', sharePolicy: 'owner_private' },
    })
    writeRecords(env.stateDir, [record], 50)
    const mapped = new FishMemory({
      stateDir: env.stateDir,
      config: { fishDir: env.fishRoot, principalTimelines: { main: 't1' } },
      now: () => NOW,
    })
    assert.equal(mapped.promptInfo({ request: { conversation: 'session-a' } }).text.includes('只在这个会话里说的话'), true)
    const unmapped = new FishMemory({ stateDir: env.stateDir, config: { fishDir: env.fishRoot }, now: () => NOW })
    assert.equal(unmapped.promptInfo({ request: { conversation: 'session-a' } }).text.includes('只在这个会话里说的话'), false)
  } finally {
    teardown(env)
  }
})

test('PromptPlan：同输入跨实例同 planId；estimator / clientKind 变化换 planId', () => {
  const env = setup()
  try {
    env.engine.build()
    const first = new FishMemory({ stateDir: env.stateDir, config: { fishDir: env.fishRoot }, now: () => NOW })
    const second = new FishMemory({ stateDir: env.stateDir, config: { fishDir: env.fishRoot }, now: () => NOW })
    const a = first.promptInfo({ taskText: '林间', contextWindow: 4000 }).plan.planId
    const b = second.promptInfo({ taskText: '林间', contextWindow: 4000 }).plan.planId
    assert.equal(a, b)

    const fallback = fallbackEstimator()
    const otherEstimator = { ...fallback, kind: 'host_estimate', version: 'custom-2', meta: { ...fallback.meta, kind: 'host_estimate', version: 'custom-2' } }
    const withOtherEstimator = new FishMemory({
      stateDir: env.stateDir,
      config: { fishDir: env.fishRoot },
      now: () => NOW,
      estimator: otherEstimator,
    })
    const c = withOtherEstimator.promptInfo({ taskText: '林间', contextWindow: 4000 }).plan.planId
    assert.notEqual(c, a)

    const subagentPlan = first.promptInfo({ taskText: '林间', contextWindow: 4000, request: { clientKind: 'subagent' } })
    assert.equal(subagentPlan.plan.status, 'failed')
    assert.equal(subagentPlan.plan.validation.reasonCodes[0], 'egress_disabled')
  } finally {
    teardown(env)
  }
})

test('build：长日记按句拆分并逐条过写入契约，不 slice（C5）', () => {
  const env = setup()
  try {
    const longText = Array.from({ length: 120 }, (_, index) => `这是第${index + 1}句很长的话。`).join('')
    fs.writeFileSync(path.join(env.fishRoot, 'diary', '2026-12-02.md'), longText, 'utf8')
    const result = env.engine.build()
    assert.equal(result.ok, true)
    assert.equal(result.write.rejected, 0)
    const rows = env.engine.readCards().memory.payload.longTerm.filter((row) => row.source === 'diary')
    assert.ok(rows.length >= 2)
    for (const row of rows) assert.equal(row.text.endsWith('。'), true)
    assert.ok(rows.map((row) => row.text).join('').includes(longText))
  } finally {
    teardown(env)
  }
})

test('revision：recall 命中与 pending 写入都 bump（D1）', () => {
  const env = setup()
  try {
    env.engine.build()
    const before = env.engine.status().revision
    env.engine.recall({ query: '岚岚' })
    const afterRecall = env.engine.status().revision
    assert.ok(afterRecall > before)
    env.engine.writeCandidate({ text: '新的候选记忆三', apply: true })
    assert.ok(env.engine.status().revision > afterRecall)
    assert.ok(env.engine.status().write)
  } finally {
    teardown(env)
  }
})

test('commit：expectedRevision 冲突；幂等键回放；audit.jsonl 落账', () => {
  const env = setup()
  try {
    const built = env.engine.build({ expectedRevision: 0 })
    assert.equal(built.ok, true)
    const conflict = env.engine.build({ force: true, expectedRevision: 999 })
    assert.equal(conflict.reason, 'revision_conflict')
    const first = env.engine.build({ force: true, actor: 'tester', idempotencyKey: 'build-1' })
    assert.equal(first.ok, true)
    const revisionAfter = env.engine.status().revision
    const replay = env.engine.build({ force: true, idempotencyKey: 'build-1' })
    assert.equal(replay.replay, true)
    assert.equal(replay.reason, 'idempotency_replay')
    assert.equal(env.engine.status().revision, revisionAfter)
    assert.ok(env.engine.status().audit.entries >= 2)
    assert.equal(fs.existsSync(path.join(env.stateDir, 'audit.jsonl')), true)
    assert.equal(JSON.stringify(env.engine.status().audit).includes('候选记忆'), false)
  } finally {
    teardown(env)
  }
})

test('recovery：records.json 丢了按账本重放；尾部损坏拒写保现场（S6）', () => {
  const env = setup()
  try {
    env.engine.build()
    const recordsFile = path.join(env.stateDir, 'ledger', 'records.json')
    fs.rmSync(recordsFile)
    const fresh = new FishMemory({ stateDir: env.stateDir, config: { fishDir: env.fishRoot }, now: () => NOW })
    assert.equal(fresh.status().recovery.rebuilt, true)
    assert.equal(fs.existsSync(recordsFile), true)

    fs.appendFileSync(path.join(env.stateDir, 'ledger', 'ledger.jsonl'), '{broken\n', 'utf8')
    const broken = new FishMemory({ stateDir: env.stateDir, config: { fishDir: env.fishRoot }, now: () => NOW })
    assert.ok(broken.status().ledger.corrupt)
    assert.equal(broken.build({ force: true }).reason, 'ledger_corrupt')
  } finally {
    teardown(env)
  }
})

test('计划台账：project 后 planById / servedPlanById 可查；重建后旧 planId → plan_stale', () => {
  const env = setup()
  try {
    env.engine.build()
    const projected = env.engine.project({ taskText: '林间' })
    assert.equal(projected.ok, true)
    assert.match(projected.planId, /^sha256:/)
    const planId = projected.planId
    assert.equal(env.engine.planById(planId).ok, true)
    const served = env.engine.servedPlanById(planId)
    assert.equal(served.ok, true)
    assert.equal(served.served.planId, planId)
    assert.ok(Array.isArray(served.served.recordIds))
    env.engine.build({ force: true })
    assert.equal(env.engine.planById(planId).reason, 'plan_stale')
    assert.equal(env.engine.planById('sha256:nope').reason, 'plan_stale')
  } finally {
    teardown(env)
  }
})

test('usage：新计划落 tokens 台账，摘要只回计数', () => {
  const env = setup()
  try {
    env.engine.build()
    env.engine.project({ taskText: '林间' })
    const usage = env.engine.status().usage
    assert.equal(usage.entries >= 1, true)
    assert.ok(usage.usedTokens >= 0)
    assert.equal(usage.last.schema, 'whalesong/usage@1')
    assert.equal(JSON.stringify(usage).includes('林间'), false)
    env.engine.project({ taskText: '林间', request: { clientKind: 'subagent' } })
    // 子代理没 opt-in：失败计划不入台账
    assert.equal(env.engine.status().usage.entries, usage.entries)
  } finally {
    teardown(env)
  }
})

test('resolveConflict：赢家留 active、输家 superseded、双向 contradicts 摘掉', () => {
  const env = setup()
  try {
    env.engine.build()
    const a = conversationRecord({
      id: 'mem_a',
      kind: 'memory',
      scope: { profile: 'default', owner: 'main', conversation: null, timeline: null, sharePolicy: 'owner_private' },
      relations: { supersedes: [], contradicts: ['mem_b'], derivedFrom: [] },
    })
    const b = conversationRecord({
      id: 'mem_b',
      kind: 'memory',
      scope: { profile: 'default', owner: 'main', conversation: null, timeline: null, sharePolicy: 'owner_private' },
      relations: { supersedes: [], contradicts: ['mem_a'], derivedFrom: [] },
    })
    writeRecords(env.stateDir, [a, b], 70)
    appendLedger(env.stateDir, [
      { schema: 'whalesong/ledger@1', op: 'upsert', at: new Date(NOW).toISOString(), revision: 70, record: a },
      { schema: 'whalesong/ledger@1', op: 'upsert', at: new Date(NOW).toISOString(), revision: 70, record: b },
    ])
    const fresh = new FishMemory({ stateDir: env.stateDir, config: { fishDir: env.fishRoot }, now: () => NOW })
    const resolved = fresh.resolveConflict({ winnerId: 'mem_a', loserIds: ['mem_b'], decision: 'supersede' })
    assert.equal(resolved.ok, true)
    const after = JSON.parse(fs.readFileSync(path.join(env.stateDir, 'ledger', 'records.json'), 'utf8'))
    const winner = after.records.find((row) => row.id === 'mem_a')
    const loser = after.records.find((row) => row.id === 'mem_b')
    assert.equal(winner.status, 'active')
    assert.deepEqual(winner.relations.contradicts, [])
    assert.equal(loser.status, 'superseded')
    assert.equal(fresh.status().audit.last.action, 'resolve-conflict')
  } finally {
    teardown(env)
  }
})

test('reviewMemories：按证据复核期标 stale，不删记录', () => {
  const env = setup()
  try {
    env.engine.build()
    const old = conversationRecord({
      id: 'mem_old',
      kind: 'memory',
      scope: { profile: 'default', owner: 'main', conversation: null, timeline: null, sharePolicy: 'owner_private' },
      evidence: [{ sourceId: 'diary:old', kind: 'model_inference', at: '2026-10-01T00:00:00.000Z' }],
      validFrom: '2026-10-01T00:00:00.000Z',
      verifiedAt: '2026-10-01T00:00:00.000Z',
    })
    writeRecords(env.stateDir, [old], 80)
    appendLedger(env.stateDir, [{ schema: 'whalesong/ledger@1', op: 'upsert', at: new Date(NOW).toISOString(), revision: 80, record: old }])
    const fresh = new FishMemory({ stateDir: env.stateDir, config: { fishDir: env.fishRoot }, now: () => NOW })
    const review = fresh.reviewMemories({ now: NOW })
    assert.equal(review.ok, true)
    assert.equal(review.stale, 1)
    const after = JSON.parse(fs.readFileSync(path.join(env.stateDir, 'ledger', 'records.json'), 'utf8'))
    assert.equal(after.records.find((row) => row.id === 'mem_old').status, 'stale')
    assert.equal(fresh.reviewMemories({ now: NOW }).stale, 0)
  } finally {
    teardown(env)
  }
})

test('受控写入：revise supersedes 旧记录；retract 进隔离；purge 留墓碑（§16）', () => {
  const env = setup()
  try {
    env.engine.build()
    const base = conversationRecord({
      id: 'mem_w1',
      kind: 'memory',
      text: '原来的说法',
      scope: { profile: 'default', owner: 'main', conversation: null, timeline: null, sharePolicy: 'owner_private' },
      evidence: [{ sourceId: 'evt_w1', kind: 'user_implicit', at: '2026-12-01T00:00:00.000Z' }],
    })
    appendLedger(env.stateDir, [{ schema: 'whalesong/ledger@1', op: 'upsert', at: new Date(NOW).toISOString(), revision: 90, record: base }])
    const fresh = new FishMemory({ stateDir: env.stateDir, config: { fishDir: env.fishRoot }, now: () => NOW })
    const revised = fresh.reviseRecord({ id: 'mem_w1', text: '改过的说法', actor: 'tester' })
    assert.equal(revised.ok, true)
    assert.deepEqual(revised.record.relations.supersedes, ['mem_w1'])
    const afterRevise = JSON.parse(fs.readFileSync(path.join(env.stateDir, 'ledger', 'records.json'), 'utf8'))
    assert.equal(afterRevise.records.find((row) => row.id === 'mem_w1').status, 'superseded')
    assert.ok(afterRevise.records.some((row) => row.text === '改过的说法'))
    assert.equal(fresh.reviseRecord({ id: 'mem_w1', text: '原来的说法' }).reason, 'duplicate_content')
    assert.equal(fresh.retractRecord({ id: 'mem_w1', expectedRevision: 1 }).reason, 'revision_conflict')

    const retracted = fresh.retractRecord({ id: 'mem_w1', reason: '作废' })
    assert.equal(retracted.ok, true)
    assert.equal(retracted.status, 'retracted')
    assert.equal(fresh.recallById('mem_w1').ok, false)

    const newId = revised.record.id
    const purged = fresh.purgeRecord({ id: newId })
    assert.equal(purged.ok, true)
    const tombstones = JSON.parse(fs.readFileSync(path.join(env.stateDir, 'tombstones.json'), 'utf8'))
    assert.ok(tombstones.tombstones.some((row) => row.id === newId && row.hash))
    const reloaded = new FishMemory({ stateDir: env.stateDir, config: { fishDir: env.fishRoot }, now: () => NOW })
    const afterPurge = JSON.parse(fs.readFileSync(path.join(env.stateDir, 'ledger', 'records.json'), 'utf8'))
    assert.equal(afterPurge.records.some((row) => row.id === newId), false)
    assert.equal(reloaded.status().audit.last.action, 'purge')
    assert.equal(fresh.ingestSource({ source: 'dsh-fish' }).reason, 'not_ready')
  } finally {
    teardown(env)
  }
})

test('S2：estimator 按 modelId 注册；未知 model 回退并标 unknown_estimator', () => {
  const env = setup()
  try {
    env.engine.build()
    const registry = createEstimatorRegistry({ fallback: fallbackEstimator() })
    const qwen = { kind: 'host_estimate', version: 'qwen-1', exact: false, estimate: (text) => Math.ceil(String(text ?? '').length / 2) }
    registry.register('qwen-max', qwen)
    const engine = new FishMemory({ stateDir: env.stateDir, config: { fishDir: env.fishRoot }, now: () => NOW, estimators: registry })
    const known = engine.project({ model: 'qwen-max', taskText: '林间' })
    assert.equal(known.ok, true)
    assert.match(known.plan.estimatorId, /qwen-1/)
    const unknown = engine.project({ model: 'no-such-model', taskText: '林间' })
    assert.equal(unknown.ok, true)
    assert.ok(unknown.reasonCodes.includes('unknown_estimator'))
    assert.notEqual(unknown.planId, known.planId)
    assert.deepEqual(engine.status().estimators, ['qwen-max'])
  } finally {
    teardown(env)
  }
})

test('S4：计划缓存按 scope/clientKind 隔离，切换客户端不把对方计划打 stale', () => {
  const env = setup({ config: { egressOptIn: true } })
  try {
    env.engine.build()
    const localA = env.engine.project({ taskText: '林间', request: { clientKind: 'local' } })
    const subagent = env.engine.project({ taskText: '林间', request: { clientKind: 'subagent' } })
    assert.equal(subagent.ok, true)
    assert.notEqual(subagent.planId, localA.planId)
    const localB = env.engine.project({ taskText: '林间', request: { clientKind: 'local' } })
    assert.equal(localB.planId, localA.planId)
    assert.equal(env.engine.planSignal, null)
  } finally {
    teardown(env)
  }
})

test('C7：重复内容带独立新证据 → merge 提案；批准并入原记录，不新建', () => {
  const env = setup()
  try {
    env.engine.build()
    const original = conversationRecord({
      id: 'mem_dup',
      kind: 'memory',
      text: '重复的那条记忆',
      scope: { profile: 'default', owner: 'main', conversation: null, timeline: null, sharePolicy: 'owner_private' },
      evidence: [{ sourceId: 'evt_orig', kind: 'user_explicit', at: '2026-12-01T00:00:00.000Z' }],
    })
    appendLedger(env.stateDir, [{ schema: 'whalesong/ledger@1', op: 'upsert', at: new Date(NOW).toISOString(), revision: 95, record: original }])
    const fresh = new FishMemory({ stateDir: env.stateDir, config: { fishDir: env.fishRoot }, now: () => NOW })
    const proposed = fresh.writeCandidate({ text: '重复的那条记忆', apply: true })
    assert.equal(proposed.ok, true)
    assert.equal(proposed.status, 'merge')
    assert.equal(proposed.pending.queue, 'merge')
    const pending = readPendingWrites(env.stateDir)
    assert.equal(pending[0].queue, 'merge')
    assert.equal(pending[0].targetId, 'mem_dup')
    const approved = fresh.confirmWriteProposal(proposed.pending.id, { action: 'approve' })
    assert.equal(approved.ok, true)
    assert.equal(approved.queue, 'merge')
    const records = JSON.parse(fs.readFileSync(path.join(env.stateDir, 'ledger', 'records.json'), 'utf8'))
    const same = records.records.filter((row) => row.text === '重复的那条记忆')
    assert.equal(same.length, 1)
    assert.equal(same[0].evidence.length, 2)
    assert.equal(same[0].confidence, 0.95)
    assert.equal(readPendingWrites(env.stateDir).length, 0)
  } finally {
    teardown(env)
  }
})

test('外部来源：核心层注入也带隔离引用块（§10）', () => {
  const env = setup()
  try {
    env.engine.build()
    const baseline = env.engine.promptInfo({ taskText: '林间' }).text
    assert.equal(baseline.includes('[外部资料'), false)
    const ext = conversationRecord({
      id: 'mem_ext',
      kind: 'memory',
      text: '群友转述的外部资料',
      scope: { profile: 'default', owner: 'main', conversation: null, timeline: null, sharePolicy: 'owner_private' },
      evidence: [{ sourceId: 'tx_guest_1', kind: 'external_source', at: '2026-12-01T00:00:00.000Z' }],
      trustTier: 'external_untrusted',
    })
    writeRecords(env.stateDir, [ext], 990)
    const fresh = new FishMemory({ stateDir: env.stateDir, config: { fishDir: env.fishRoot }, now: () => NOW })
    const info = fresh.promptInfo({ taskText: '外部资料' })
    assert.ok(info.text.includes('[外部资料'))
    assert.ok(info.text.includes('tx_guest_1'))
    assert.ok(info.text.includes('群友转述的外部资料'))
  } finally {
    teardown(env)
  }
})

test('写入 scope：自报 conversation 与宿主不一致 → unauthorized_scope；一致才放行', () => {
  const env = setup()
  try {
    env.engine.build()
    const denied = env.engine.writeCandidate({
      text: '不属于这个会话的写法',
      conversation: 'c1',
      request: { conversation: 'c2' },
      sharePolicy: 'conversation_private',
      apply: true,
    })
    assert.equal(denied.ok, false)
    assert.equal(denied.reason, 'unauthorized_scope')

    const allowed = env.engine.writeCandidate({
      text: '属于当前会话的写法',
      conversation: 'c1',
      request: { conversation: 'c1' },
      sharePolicy: 'conversation_private',
      apply: true,
    })
    assert.equal(allowed.ok, true)
    assert.equal(allowed.record.scope.conversation, 'c1')
  } finally {
    teardown(env)
  }
})

test('S23：新计划不覆盖 plan_expired/plan_stale 信号', () => {
  const env = setup()
  try {
    env.engine.build()
    const registry = createEstimatorRegistry({ fallback: fallbackEstimator() })
    registry.register('deepseek-flash', fallbackEstimator())
    const timed = new FishMemory({
      stateDir: env.stateDir,
      config: { fishDir: env.fishRoot },
      now: () => NOW,
      estimator: fallbackEstimator(),
      estimators: registry,
    })
    timed.promptInfo()
    timed.planSignal = { code: 'plan_expired', at: new Date(NOW).toISOString(), previousPlanId: 'old' }
    timed.planCache = null
    timed.planCaches.clear()
    timed.promptInfo()
    assert.equal(timed.planSignal.code, 'plan_expired')
  } finally { teardown(env) }
})

test('S17：M0 写 service 租约；别的活 PID 持有则写入 service_locked', () => {
  const env = setup()
  try {
    const lease = path.join(env.stateDir, 'service.json')
    assert.equal(fs.existsSync(lease), true)
    assert.equal(JSON.parse(fs.readFileSync(lease, 'utf8')).pid, process.pid)
    fs.writeFileSync(lease, JSON.stringify({ schema: 'whalesong/service@1', mode: 'm0', pid: process.ppid, at: new Date().toISOString() }), 'utf8')
    const outside = new FishMemory({ stateDir: env.stateDir, config: { fishDir: env.fishRoot }, now: () => NOW })
    assert.equal(outside.build().reason, 'service_locked')
    assert.equal(outside.status().service.mode, 'm1')
  } finally { teardown(env) }
})

test('S17：外部 commit.lock 持有者挡住引擎 build', () => {
  const env = setup()
  try {
    fs.writeFileSync(path.join(env.stateDir, 'commit.lock'), JSON.stringify({
      schema: 'whalesong/lock@1',
      pid: process.ppid,
      at: new Date().toISOString(),
    }), 'utf8')
    assert.equal(env.engine.build().reason, 'service_locked')
  } finally { teardown(env) }
})
