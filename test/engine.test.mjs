import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

import { FishMemory, tokenize } from '../lib/engine.js'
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

test('build：一次建三张卡，版本都是 v1，封存档落盘', () => {
  const env = setup()
  try {
    const result = env.engine.build()
    assert.equal(result.ok, true)
    assert.deepEqual(result.versions, { memory: 1, persona: 1, character: 1 })
    assert.equal(result.persona.name, '岚岚')
    assert.equal(fs.existsSync(path.join(env.stateDir, 'cards', 'memory.json')), true)
    assert.equal(fs.existsSync(path.join(env.stateDir, 'state.json')), true)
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

test('verify：手改卡片 → 校验失败', () => {
  const env = setup()
  try {
    env.engine.build()
    const file = path.join(env.stateDir, 'cards', 'memory.versions.json')
    const rows = JSON.parse(fs.readFileSync(file, 'utf8'))
    rows[0].payload.longTerm.push({ id: 'fake', text: '手改' })
    fs.writeFileSync(file, JSON.stringify(rows), 'utf8')
    env.engine.reload()
    const result = env.engine.verify()
    assert.equal(result.ok, false)
    assert.equal(result.chains.memory.reason, 'hash-mismatch')
    // 手改过的卡不再进上下文
    assert.equal(env.engine.promptText(), '')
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
    assert.ok(text.includes('【DSH-FISH-MEMORY · 封存核心】'))
    assert.ok(text.includes('我是：21 岁，大学生'))
    assert.ok(text.includes('我的性子：'))
    assert.ok(text.includes('L1 · 事实'))
    assert.ok(text.includes('近期（dsh-fish'))
    assert.ok(text.length < 4000)
  } finally {
    teardown(env)
  }
})

test('recall：字面命中长期记忆与事件，跨不过别的词', () => {
  const env = setup()
  try {
    env.engine.build()
    const hit = env.engine.recall({ query: '岚岚' })
    assert.equal(hit.ok, true)
    assert.ok(hit.total > 0)
    const miss = env.engine.recall({ query: '量子纠缠' })
    assert.equal(miss.total, 0)
    assert.deepEqual(env.engine.recall({ query: '' }).hits, [])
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
    assert.equal(empty.budget, 6000)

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
