import test from 'node:test'
import assert from 'node:assert/strict'

import { AGENT_DRIVER_ALLOWED_TOOLS, runAgentLoopConsult } from '../lib/agent-driver.js'

function fakeRuntime({ section = null, restriction = null, message = null, idle = true, events = null } = {}) {
  let disposed = 0
  let cancelled = null
  const registered = []
  const engine = {
    childRecall: () => ({ ok: true, hits: [] }),
    childRecallById: () => ({ ok: false, reason: 'not_found' }),
    childStatus: () => ({ ok: true }),
    childWrite: () => ({ ok: true }),
  }
  const agent = {
    id: 'child-1',
    followup(input) { message = input },
    whenIdle: async () => { if (!idle) await new Promise(() => {}) },
    cancel(cause) { cancelled = cause },
    session: {
      snapshotEvents: () => events ?? [
        { type: 'turn/start', data: { turn: 1 } },
        { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '驱动回答' }] }, usage: { inputTokens: 5, outputTokens: 3, totalTokens: 8 } } },
        { type: 'turn/end', data: { reason: { kind: 'completed' } } },
      ],
    },
  }
  const ctx = {
    get(name) {
      if (name !== 'agents') return undefined
      return {
        create: async (options) => {
          options.setup({
            systemPrompt: { section: (def) => { section = def } },
            tools: {
              register: (def) => { registered.push(def) },
              restrict: (def) => { restriction = def },
            },
          }, agent)
          return { agent, dispose: async () => { disposed += 1 } }
        },
      }
    },
  }
  return { ctx, agent, engine, state: () => ({ section, restriction, message, disposed, cancelled, registered }) }
}

test('agent-driver：setup 注册 systemPrompt、restrict 工具面；followup + whenIdle 取结果', async () => {
  const runtime = fakeRuntime()
  const result = await runAgentLoopConsult({
    ctx: runtime.ctx,
    planText: '这是计划正文',
    task: '这是任务',
    parent: { id: 'parent-1' },
    provider: 'mock',
    model: 'qwen-max',
    reasoningEffort: 'max',
    engine: runtime.engine,
    request: { clientKind: 'local' },
    readFrom: { planId: 'sha256:test', revision: 1, recordIds: [] },
  })
  assert.equal(result.ok, true)
  assert.equal(result.childId.length > 0, true)
  assert.equal(result.output, '驱动回答')
  assert.equal(result.usage.totalTokens, 8)
  assert.equal(result.stopReason, 'completed')
  const state = runtime.state()
  assert.equal(state.section.name, 'whale.consult.plan')
  assert.equal(state.section.order, 100)
  assert.equal(state.section.interpolate, false)
  assert.equal(state.section.text, '这是计划正文')
  assert.deepEqual(state.restriction.allow, [...AGENT_DRIVER_ALLOWED_TOOLS])
  assert.deepEqual(state.registered.map((row) => row.name).sort(), ['fish_recall', 'fish_status', 'memory_recall', 'memory_write'])
  assert.ok(Array.isArray(state.registered.find((row) => row.name === 'fish_status').output.render({}, { ok: true })))
  assert.equal(state.message.role, 'user')
  assert.equal(state.message.content[0].text, '这是任务')
  assert.equal(state.disposed, 1)
})

test('agent-driver：缺 agents.create / 缺 provider / setup 失败都明确报错', async () => {
  const noAgents = await runAgentLoopConsult({ ctx: { get: () => undefined }, planText: 'p', task: 't', parent: { id: 'p' }, provider: 'mock', model: 'm' })
  assert.equal(noAgents.reason, 'agent_loop_unavailable')

  const runtime = fakeRuntime()
  const noProvider = await runAgentLoopConsult({ ctx: runtime.ctx, planText: 'p', task: 't', parent: { id: 'p' }, provider: '', model: 'm' })
  assert.equal(noProvider.reason, 'agent_loop_unavailable')

  const broken = {
    get: () => ({
      create: async ({ setup }) => {
        setup({ systemPrompt: {}, tools: {} }, {})
        return { agent: {}, dispose: async () => {} }
      },
    }),
  }
  const failed = await runAgentLoopConsult({ ctx: broken, planText: 'p', task: 't', parent: { id: 'p' }, provider: 'mock', model: 'm' })
  assert.equal(failed.reason, 'agent_loop_unavailable')
  assert.ok(failed.detail.includes('systemPrompt'))
})
