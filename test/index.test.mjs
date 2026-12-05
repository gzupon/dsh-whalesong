import test from 'node:test'
import assert from 'node:assert/strict'

import { apply } from '../index.js'
import { ROUTE_PREFIXES } from '../lib/api.js'
import { makeSource, removeDir, tempDir } from './helpers.mjs'

function fakeCtx() {
  const tools = []
  let section = null
  return {
    tools: { register: (definition) => tools.push(definition) },
    systemPrompt: { section: (definition) => { section = definition } },
    toolsList: () => tools,
    sectionDef: () => section,
  }
}

test('apply：注册四个工具 + 一个提示段', () => {
  const fishRoot = makeSource()
  const stateDir = tempDir('fish-state-')
  try {
    const ctx = fakeCtx()
    const dispose = apply(ctx, { stateDir, fishDir: fishRoot })
    const names = ctx.toolsList().map((tool) => tool.name).sort()
    assert.deepEqual(names, ['fish_build', 'fish_recall', 'fish_status', 'fish_verify', 'memory_confirm', 'memory_recall', 'memory_transcript_ingest', 'memory_write'])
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
