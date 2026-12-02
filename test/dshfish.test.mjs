import test from 'node:test'
import assert from 'node:assert/strict'

import { loadMaterials, parseEvents, parsePeople, parseSections, sourceOverview } from '../lib/dshfish.js'
import { PERSONA_TEXT, makeSource, removeDir } from './helpers.mjs'

test('loadMaterials：把事件/身份/日记/作品/人/对话/便条都读出来', () => {
  const root = makeSource()
  try {
    const materials = loadMaterials({ root })
    assert.equal(materials.ok, true)
    assert.equal(materials.counts.events, 2)
    assert.equal(materials.counts.diary, 1)
    assert.equal(materials.counts.works, 1)
    assert.equal(materials.counts.people, 2)
    assert.equal(materials.counts.talk, 2)
    assert.equal(materials.counts.notes, 1)
    assert.ok(materials.seed.includes('岚汀'))
    assert.equal(materials.seed.length >= 40, true)
    assert.ok(materials.sections.length >= 2)
    assert.equal(materials.people[0].name, '林间')
    assert.equal(materials.people[0].quotes.length, 2)
  } finally {
    removeDir(root)
  }
})

test('loadMaterials：目录不存在 → no-source，不抛错', () => {
  const materials = loadMaterials({ root: 'Z:/not-a-real-dsh-fish' })
  assert.equal(materials.ok, false)
  assert.equal(materials.reason, 'no-source')
  assert.deepEqual(materials.events, [])
})

test('parseEvents：meta 与空正文不进材料，seed 单独留一份', () => {
  const rows = parseEvents(
    [
      JSON.stringify({ id: 'a', ts: '2026-12-01T00:00:00Z', type: 'seed', text: PERSONA_TEXT }),
      JSON.stringify({ id: 'b', ts: '2026-12-01T00:00:00Z', type: 'meta', text: 'diary:2026-12-01' }),
      JSON.stringify({ id: 'c', ts: '2026-12-01T00:00:00Z', type: 'heard', text: '在吗' }),
      'not json',
    ].join('\n'),
  )
  assert.equal(rows.length, 2)
  assert.deepEqual(rows.map((row) => row.type), ['seed', 'heard'])
})

test('parseSections：h1 当标题，h2 切小节', () => {
  const parsed = parseSections('# 她的身份\n\n正文\n\n## 你是谁\n\n人设\n\n## 现在\n\n第一天\n')
  assert.equal(parsed.title, '她的身份')
  assert.deepEqual(parsed.sections.map((row) => row.title), ['你是谁', '现在'])
  assert.equal(parsed.sections[0].text, '人设')
})

test('parsePeople：名字、第一次见到、说过的话', () => {
  const people = parsePeople('## 林间\n- 第一次见到：12 月 1 日\n- 这个人说过的：\n  - 12 月 1 日「晚安」\n')
  assert.equal(people.length, 1)
  assert.equal(people[0].name, '林间')
  assert.equal(people[0].firstSeen, '12 月 1 日')
  assert.equal(people[0].quotes.length, 1)
})

test('sourceOverview：文件清单与大小', () => {
  const root = makeSource()
  try {
    const overview = sourceOverview(root)
    assert.equal(overview.exists, true)
    assert.equal(overview.diary, 1)
    assert.equal(overview.works, 1)
    const events = overview.files.find((row) => row.name === 'events')
    assert.equal(events.exists, true)
    assert.ok(events.bytes > 0)
  } finally {
    removeDir(root)
  }
})
