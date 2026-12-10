import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

import { apply } from '../index.js'
import { ROUTE_PREFIXES } from '../lib/api.js'
import { readAgentTranscripts } from '../lib/agent-transcript.js'
import { makeSource, removeDir, tempDir } from './helpers.mjs'

function fakeCtx(services = {}) {
  const tools = []
  let section = null
  return {
    tools: { register: (definition) => tools.push(definition) },
    systemPrompt: { section: (definition) => { section = definition } },
    get: (name) => services[name],
    toolsList: () => tools,
    sectionDef: () => section,
  }
}

test('apply：注册十四个工具 + 一个提示段', () => {
  const fishRoot = makeSource()
  const stateDir = tempDir('fish-state-')
  try {
    const ctx = fakeCtx()
    const dispose = apply(ctx, { stateDir, fishDir: fishRoot })
    const names = ctx.toolsList().map((tool) => tool.name).sort()
    assert.deepEqual(names, [
      'fish_build',
      'fish_recall',
      'fish_status',
      'fish_verify',
      'memory_confirm',
      'memory_handoff',
      'memory_recall',
      'memory_resolve',
      'memory_review',
      'memory_transcript_ingest',
      'memory_transcript_sessions',
      'memory_transcript_tail',
      'memory_write',
      'whale_consult',
    ])
    const section = ctx.sectionDef()
    assert.equal(section.name, 'whalesong')
    assert.equal(section.order, 20)
    assert.equal(section.interpolate, false)
    assert.equal(typeof section.text, 'function')
    assert.equal(section.text(), '')
    assert.equal(typeof dispose, 'function')
    dispose()
  } finally {
    removeDir(fishRoot)
    removeDir(stateDir)
  }
})

test('apply：工具能跑通「建卡 → 状态 → 校验 → 检索」，提示段跟着有内容', () => {
  const fishRoot = makeSource()
  const stateDir = tempDir('fish-state-')
  try {
    const ctx = fakeCtx()
    apply(ctx, { stateDir, fishDir: fishRoot })
    const tool = (name) => ctx.toolsList().find((row) => row.name === name)

    const built = tool('fish_build').execute({})
    assert.equal(built.ok, true)
    assert.equal(built.versions.persona, 1)

    const status = tool('fish_status').execute({})
    assert.equal(status.initialized, true)
    assert.equal(status.verified, true)

    const verify = tool('fish_verify').execute({})
    assert.equal(verify.ok, true)

    const recall = tool('fish_recall').execute({ query: '岚岚' })
    assert.ok(recall.total > 0)

    const dry = tool('memory_write').execute({ text: '一条新的候选记忆', trustTier: 'user_explicit' })
    assert.equal(dry.ok, true)
    const denied = tool('memory_write').execute({ text: '冒充身份', kind: 'identity', originKind: 'assistant_event', evidenceKind: 'model_inference' })
    assert.equal(denied.reason, 'identity_not_allowed')

    const transcript = tool('memory_transcript_ingest').execute({})
    assert.equal(transcript.reason, 'transcript_disabled')

    const missing = tool('memory_recall').execute({ id: 'evt_does_not_exist' })
    assert.equal(missing.ok, false)
    assert.equal(missing.reason, 'not_found')

    assert.ok(ctx.sectionDef().text().includes('身份/价值核心'))
  } finally {
    removeDir(fishRoot)
    removeDir(stateDir)
  }
})

test('apply：没有 fishDir 时状态与建卡都老实报错', () => {
  const stateDir = tempDir('fish-state-')
  try {
    const ctx = fakeCtx()
    apply(ctx, { stateDir })
    const status = ctx.toolsList().find((row) => row.name === 'fish_status').execute({})
    assert.equal(status.initialized, false)
    assert.equal(status.fish.exists, false)
    const built = ctx.toolsList().find((row) => row.name === 'fish_build').execute({})
    assert.equal(built.ok, false)
    assert.equal(built.reason, 'no-source')
  } finally {
    removeDir(stateDir)
  }
})

test('apply：接口前缀被占时自动换下一个', () => {
  const fishRoot = makeSource()
  const stateDir = tempDir('fish-state-')
  const registered = []
  let injected = null
  const ctx = {
    tools: { register: () => {} },
    systemPrompt: { section: () => {} },
    inject: (_deps, callback) => {
      injected = callback
    },
    effect: (fn) => fn(),
  }
  try {
    const dispose = apply(ctx, { stateDir, fishDir: fishRoot })
    assert.equal(typeof injected, 'function')
    const server = {
      register: (route) => {
        if (route.path === ROUTE_PREFIXES[0]) throw new Error('duplicate (kind,path)')
        registered.push(route)
        return () => {}
      },
    }
    injected({ webServer: server })
    assert.equal(registered.length, 1)
    assert.equal(registered[0].path, ROUTE_PREFIXES[1])
    assert.equal(typeof registered[0].handler, 'function')
    assert.equal(typeof dispose, 'function')
  } finally {
    removeDir(fishRoot)
    removeDir(stateDir)
  }
})

test('whale_consult：默认关；开了还要 provider 与出境 opt-in；成功时落 L3', async () => {
  const fishRoot = makeSource()
  const stateDir = tempDir('fish-state-')
  const parent = { id: 'session-lead' }
  const activations = []
  const services = {
    agents: { currentInitiator: () => parent },
    subagents: {
      startActivation: async (spec) => {
        activations.push(spec)
        return {
          childId: 'session-child',
          result: Promise.resolve({ output: [{ type: 'text', text: '子代理回答' }], stopReason: 'completed' }),
        }
      },
    },
  }
  try {
    const disabledCtx = fakeCtx(services)
    const disabled = apply(disabledCtx, { stateDir: tempDir('fish-state-off-'), fishDir: fishRoot })
    assert.equal((await disabledCtx.toolsList().find((tool) => tool.name === 'whale_consult').execute({ task: 'x' })).reason, 'subagent_disabled')
    disabled()

    const noEgressCtx = fakeCtx(services)
    const noEgressState = tempDir('fish-state-noegress-')
    const noEgress = apply(noEgressCtx, { stateDir: noEgressState, fishDir: fishRoot, subagent: { enabled: true, driver: 'host', provider: 'local' } })
    assert.equal((await noEgressCtx.toolsList().find((tool) => tool.name === 'whale_consult').execute({ task: 'x' })).reason, 'egress_disabled')
    noEgress()
    removeDir(noEgressState)

    const noProviderCtx = fakeCtx(services)
    const noProviderState = tempDir('fish-state-noprovider-')
    const noProvider = apply(noProviderCtx, { stateDir: noProviderState, fishDir: fishRoot, egressOptIn: true, subagent: { enabled: true, driver: 'host' } })
    assert.equal((await noProviderCtx.toolsList().find((tool) => tool.name === 'whale_consult').execute({ task: 'x' })).reason, 'subagent_unavailable')
    noProvider()
    removeDir(noProviderState)

    const ctx = fakeCtx(services)
    const dispose = apply(ctx, {
      stateDir,
      fishDir: fishRoot,
      egressOptIn: true,
      subagent: { enabled: true, driver: 'host', provider: 'local', model: 'qwen-max', agentPreset: 'whale-consult', maxDepth: 1, reasoningEffort: 'max', emptyPlanPolicy: 'allow', hostToolScopeAck: true },
    })
    const tool = (name) => ctx.toolsList().find((row) => row.name === name)
    assert.equal(tool('fish_build').execute({}).ok, true)
    const result = await tool('whale_consult').execute({ task: '整理林间的事' })
    assert.equal(result.ok, true)
    assert.equal(result.output, '子代理回答')
    assert.equal(typeof result.planChars, 'number')
    assert.equal(activations.length, 1)
    assert.equal(activations[0].provider, 'local')
    assert.equal(activations[0].delivery, 'parent')
    assert.equal(activations[0].agentOptions.model, 'qwen-max')
    assert.equal(activations[0].agentOptions.reasoningEffort, 'max')
    assert.equal(activations[0].agentPreset, 'whale-consult')
    assert.equal(activations[0].maxDepth, 1)
    assert.ok(activations[0].prompt[0].text.includes('出境投影计划'))
    assert.equal(tool('fish_status').execute({}).agentTranscript.rounds, 1)
    dispose()
  } finally {
    removeDir(fishRoot)
    removeDir(stateDir)
  }
})

test('whale_consult direct：system=计划、user=任务，key 只从环境读', async () => {
  const fishRoot = makeSource()
  const stateDir = tempDir('fish-state-direct-')
  const ctx = fakeCtx({})
  const calls = []
  const originalFetch = globalThis.fetch
  process.env.DST_TEST_QWEN_KEY = 'sk-test-key'
  globalThis.fetch = async (url, init) => {
    calls.push({ url, init })
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({
        model: 'qwen-max',
        choices: [{ message: { role: 'assistant', content: '直连回答' } }],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      }),
    }
  }
  try {
    const dispose = apply(ctx, {
      stateDir,
      fishDir: fishRoot,
      egressOptIn: true,
      subagent: {
        enabled: true,
        driver: 'openai-http',
        baseUrl: 'https://example.com/v1',
        model: 'qwen-max',
        apiKeyEnv: 'DST_TEST_QWEN_KEY',
        maxTokens: 256,
        emptyPlanPolicy: 'allow',
      },
    })
    const tool = (name) => ctx.toolsList().find((row) => row.name === name)
    assert.equal(tool('fish_build').execute({}).ok, true)
    const result = await tool('whale_consult').execute({ task: '看计划' })
    assert.equal(result.ok, true)
    assert.equal(result.mode, 'openai-http')
    assert.equal(result.output, '直连回答')
    assert.equal(typeof result.planChars, 'number')
    assert.equal(result.replyPolicy, 'draft')
    assert.match(result.consultId, /^consult-/)
    assert.equal(result.usage.totalTokens, 15)
    assert.equal(calls.length, 1)
    assert.equal(calls[0].url, 'https://example.com/v1/chat/completions')
    const body = JSON.parse(calls[0].init.body)
    assert.equal(body.messages[0].role, 'system')
    assert.equal(typeof body.messages[0].content, 'string')
    assert.equal(body.messages[1].role, 'user')
    assert.equal(body.messages[1].content, '看计划')
    assert.equal(body.max_tokens, 256)
    assert.equal(calls[0].init.headers.authorization, 'Bearer sk-test-key')

    const transcript = readAgentTranscripts(stateDir)
    assert.equal(transcript.entries.at(-1).transport, 'openai-http')
    assert.equal(transcript.entries.at(-1).usage.totalTokens, 15)
    const auditText = fs.readFileSync(path.join(stateDir, 'audit.jsonl'), 'utf8')
    assert.equal(auditText.includes('sk-test-key'), false)
    assert.ok(auditText.includes('openai-http'))
    dispose()
  } finally {
    globalThis.fetch = originalFetch
    delete process.env.DST_TEST_QWEN_KEY
    removeDir(fishRoot)
    removeDir(stateDir)
  }
})

test('whale_consult agent-loop：计划进 systemPrompt，工具面收窄，结果进 L3', async () => {
  const fishRoot = makeSource()
  const stateDir = tempDir('fish-state-agent-')
  const section = { current: null }
  const restriction = { current: null }
  const message = { current: null }
  const registered = []
  const parent = { id: 'parent-1', session: { header: { delegationDepth: 0 } } }
  const child = {
    id: 'child-1',
    followup(input) { message.current = input },
    whenIdle: async () => {},
    cancel: () => {},
    session: {
      snapshotEvents: () => [
        { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'agent-loop 回答' }] }, usage: { inputTokens: 9, outputTokens: 4, totalTokens: 13 } } },
        { type: 'turn/end', data: { reason: { kind: 'completed' } } },
      ],
    },
  }
  let disposed = 0
  const agents = {
    currentInitiator: () => parent,
    create: async (options) => {
      options.setup({
        systemPrompt: { section: (def) => { section.current = def } },
        tools: {
          register: (definition) => { registered.push(definition) },
          restrict: (def) => { restriction.current = def },
        },
      }, child)
      return { agent: child, dispose: async () => { disposed += 1 } }
    },
  }
  const ctx = fakeCtx({ agents })
  try {
    const dispose = apply(ctx, {
      stateDir,
      fishDir: fishRoot,
      egressOptIn: true,
      subagent: { enabled: true, driver: 'agent-loop', llmProvider: 'mock', model: 'qwen-max', timeoutMs: 30000, emptyPlanPolicy: 'allow' },
    })
    const tool = (name) => ctx.toolsList().find((row) => row.name === name)
    assert.equal(tool('fish_build').execute({}).ok, true)
    const result = await tool('whale_consult').execute({ task: '看计划' })
    assert.equal(result.ok, true)
    assert.equal(result.mode, 'agent-loop')
    assert.equal(result.output, 'agent-loop 回答')
    assert.equal(result.planChars, 0)
    assert.equal(result.planRecords, 0)
    assert.equal(result.usage.totalTokens, 13)
    assert.equal(section.current.name, 'whale.consult.plan')
    assert.ok(restriction.current.allow.includes('memory_write'))
    assert.deepEqual(registered.map((row) => row.name).sort(), ['fish_recall', 'fish_status', 'memory_recall', 'memory_write'])
    assert.equal(message.current.content[0].text, '看计划')
    assert.equal(disposed, 1)
    const transcript = readAgentTranscripts(stateDir)
    assert.equal(transcript.entries.at(-1).transport, 'agent-loop')
    assert.equal(transcript.entries.at(-1).usage.totalTokens, 13)
    dispose()
  } finally {
    removeDir(fishRoot)
    removeDir(stateDir)
  }
})

test('whale_consult host：缺 agentPreset 拒绝；失败轮也落 L3', async () => {
  const fishRoot = makeSource()
  const stateNoPreset = tempDir('fish-state-nopreset-')
  const stateFailure = tempDir('fish-state-hostfail-')
  const parent = { id: 'parent-1' }
  let activations = 0
  const services = {
    agents: { currentInitiator: () => parent },
    subagents: { startActivation: async () => { activations += 1; throw new Error('boom') } },
  }
  try {
    const noPresetCtx = fakeCtx(services)
    const noPreset = apply(noPresetCtx, {
      stateDir: stateNoPreset,
      fishDir: fishRoot,
      egressOptIn: true,
      subagent: { enabled: true, driver: 'host', provider: 'local', model: 'm', emptyPlanPolicy: 'allow' },
    })
    noPresetCtx.toolsList().find((row) => row.name === 'fish_build').execute({})
    const rejected = await noPresetCtx.toolsList().find((row) => row.name === 'whale_consult').execute({ task: 'x' })
    assert.equal(rejected.reason, 'subagent_unavailable')
    assert.ok(rejected.detail.includes('agentPreset'))
    assert.equal(activations, 0)
    noPreset()

    const failCtx = fakeCtx(services)
    const fail = apply(failCtx, {
      stateDir: stateFailure,
      fishDir: fishRoot,
      egressOptIn: true,
      subagent: { enabled: true, driver: 'host', provider: 'local', agentPreset: 'whale-consult', model: 'm', emptyPlanPolicy: 'allow', hostToolScopeAck: true },
    })
    failCtx.toolsList().find((row) => row.name === 'fish_build').execute({})
    const failed = await failCtx.toolsList().find((row) => row.name === 'whale_consult').execute({ task: 'x' })
    assert.equal(failed.reason, 'subagent_unavailable')
    const transcript = readAgentTranscripts(stateFailure)
    assert.equal(transcript.entries.length, 1)
    assert.equal(transcript.entries[0].transport, 'subagent')
    assert.equal(transcript.entries[0].status, 'error')
    fail()
  } finally {
    removeDir(fishRoot)
    removeDir(stateNoPreset)
    removeDir(stateFailure)
  }
})

test('S14：任务帽、会话白名单、host ack 在建设计划前就拒', async () => {
  const fishRoot = makeSource()
  const stateDir = tempDir('fish-state-s14-')
  const parent = { id: 'parent-1' }
  const services = { agents: { currentInitiator: () => parent } }
  const ctx = fakeCtx(services)
  const dispose = apply(ctx, {
    stateDir,
    fishDir: fishRoot,
    egressOptIn: true,
    subagent: { enabled: true, driver: 'host', provider: 'local', agentPreset: 'x', model: 'm', maxTaskChars: 3, allowedConversations: ['other'], hostToolScopeAck: false },
  })
  try {
    const tool = (name) => ctx.toolsList().find((row) => row.name === name)
    assert.equal((await tool('whale_consult').execute({ task: 'abcd' })).reason, 'task_too_large')
    assert.equal((await tool('whale_consult').execute({ task: 'ok' })).reason, 'consult_scope_private')
    dispose()
    const ctx2 = fakeCtx(services)
    const dispose2 = apply(ctx2, {
      stateDir,
      fishDir: fishRoot,
      egressOptIn: true,
      subagent: { enabled: true, driver: 'host', provider: 'local', agentPreset: 'x', model: 'm', hostToolScopeAck: false },
    })
    try {
      assert.equal((await ctx2.toolsList().find((row) => row.name === 'whale_consult').execute({ task: 'ok' })).reason, 'host_tool_scope_unverified')
    } finally { dispose2() }
  } finally {
    removeDir(fishRoot)
    removeDir(stateDir)
  }
})
