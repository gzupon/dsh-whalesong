import test from 'node:test'
import assert from 'node:assert/strict'

import { loadMaterials } from '../lib/dshfish.js'
import { extractSubstrate, parsePersona, personaUsable, stripConfigTail } from '../lib/persona.js'
import { makeSource, removeDir } from './helpers.mjs'

function withSource(options, run) {
  const root = makeSource(options)
  try {
    return run(loadMaterials({ root }))
  } finally {
    removeDir(root)
  }
}

test('parsePersona：seed 优先，名字/年龄/身份/摘要都对', () => {
  withSource({}, (materials) => {
    const profile = parsePersona(materials)
    assert.equal(profile.source, 'seed')
    assert.equal(profile.name, '岚岚')
    assert.equal(profile.age, '21')
    assert.equal(profile.role, '大学生')
    assert.equal(profile.summary, '21 岁，大学生')
    assert.ok(profile.anchors.length > 0)
    assert.ok(profile.chars > 100)
  })
})

test('parsePersona：没有 seed 时退到「你是谁」小节', () => {
  withSource({ seed: false }, (materials) => {
    const profile = parsePersona(materials)
    assert.equal(profile.source, 'identity:你是谁')
    assert.equal(profile.name, '岚岚')
  })
})

test('parsePersona：四段都有东西（价值/认知/行为/决策）', () => {
  withSource({}, (materials) => {
    const profile = parsePersona(materials)
    assert.ok(profile.values.length > 0, '价值体系为空')
    assert.ok(profile.cognition.length > 0, '认知模式为空')
    assert.ok(profile.behavior.length > 0, '行为模式为空')
    assert.ok(profile.decisions.length > 0, '决策倾向为空')
  })
})

test('parsePersona：交流习惯 —— 句长/标点/口癖', () => {
  withSource({}, (materials) => {
    const profile = parsePersona(materials)
    assert.equal(profile.speech.sentenceLength, 20)
    assert.equal(profile.speech.punctuation, '句尾常常不带标点')
    assert.ok(profile.speech.catchphrases.includes('才没有'))
  })
})

test('parsePersona：基质六维都在 30–85，可复现', () => {
  withSource({}, (materials) => {
    const first = parsePersona(materials)
    const second = parsePersona(materials)
    for (const dim of Object.keys(first.substrate)) {
      const value = first.substrate[dim]
      assert.ok(value >= 30 && value <= 85, `${dim}=${value} 越界`)
      assert.equal(value, second.substrate[dim])
    }
  })
})

test('extractSubstrate：关键词越多数值越高', () => {
  const thin = extractSubstrate('你好。')
  const rich = extractSubstrate('好奇好奇好奇好奇好奇好奇好奇好奇好奇好奇')
  assert.ok(rich.curiosity > thin.curiosity)
  assert.ok(rich.curiosity <= 85)
})

test('stripConfigTail：称呼与工具尾巴不混进人设', () => {
  const text = stripConfigTail('你是岚岚。\n\n称呼\n主人[称呼会变]\n\n工具\nbili_look, bili_speak')
  assert.ok(text.includes('你是岚岚'))
  assert.ok(!text.includes('称呼'))
  assert.ok(!text.includes('bili_'))
})

test('personaUsable：没人设就不让建卡', () => {
  assert.equal(personaUsable(null).ok, false)
  assert.equal(personaUsable({ source: 'none' }).ok, false)
  assert.equal(personaUsable({ source: 'seed', summary: '21 岁，大学生', anchors: [] }).ok, true)
})
