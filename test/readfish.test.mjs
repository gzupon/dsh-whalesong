/**
 * lib/readfish.js —— 大肥鱼入口（只读源）。
 * 三条底线：不写源文件、半行留给下次、已入库的 id 不再收。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { isFishNoise, mapFishEvent, readFishOnce, readNewRaw, sourceInfo } from '../lib/readfish.js'
import * as store from '../lib/store.js'

const dirs = []
function tmp(prefix = 'fish-readfish-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  dirs.push(dir)
  return dir
}
test.after(() => {
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true })
})

const NOW = 1700000000000
const line = (value) => JSON.stringify(value)

test('isFishNoise：机器记账前缀是噪声，人话不是', () => {
  for (const noise of ['sched: 08:00', 'digest：今天的账', 'seen: 3 条', 'use: 工具', 'browsed: 页面']) {
    assert.equal(isFishNoise(noise), true, `${noise} 应算噪声`)
  }
  assert.equal(isFishNoise('这是一句人话'), false)
  assert.equal(isFishNoise('   '), true)
  assert.equal(isFishNoise(null), true)
})

test('mapFishEvent：id 加 fish: 前缀、来源 dsh-fish、正文兜底', () => {
  const mapped = mapFishEvent({ id: 'x1', ts: '2026-11-20T10:00:00.000Z', text: '大肥鱼的一句真话' })
  assert.equal(mapped.id, 'fish:x1')
  assert.equal(mapped.source, 'dsh-fish')
  assert.equal(mapped.at, '2026-11-20T10:00:00.000Z')
  assert.equal(mapped.day, '2026-11-20')
  assert.equal(mapped.text, '大肥鱼的一句真话')
  assert.equal(mapped.confidence, 1)
  assert.deepEqual(mapped.origin, { id: 'x1' })

  const blocks = mapFishEvent({ id: 2, content: [{ type: 'text', text: '块一' }, { type: 'text', text: '块二' }] })
  assert.equal(blocks.text, '块一 块二')
  assert.equal(mapFishEvent({ text: '没有 id' }), null)
  assert.equal(mapFishEvent({ id: 'x' }), null)
  assert.equal(mapFishEvent(null), null)
})

test('readNewRaw：按字节增量读，offset 落在完整行末尾', () => {
  const dir = tmp()
  const file = path.join(dir, 'raw.jsonl')
  fs.writeFileSync(file, 'aa\nbb\ncc\n')
  const first = readNewRaw(file, 0, 2)
  assert.deepEqual(first.lines, ['aa', 'bb'])
  assert.equal(first.offset, 6)
  assert.equal(first.rest, '')
  const second = readNewRaw(file, first.offset, 10)
  assert.deepEqual(second.lines, ['cc'])
  assert.equal(second.offset, 9)
})

test('readNewRaw：末尾半行不算数，offset 不越过它，rest 留着下次补齐', () => {
  const dir = tmp()
  const file = path.join(dir, 'raw.jsonl')
  fs.writeFileSync(file, 'aa\nbb')
  const partial = readNewRaw(file, 0, 10)
  assert.deepEqual(partial.lines, ['aa'])
  assert.equal(partial.offset, 3)
  assert.equal(partial.rest, 'bb')

  fs.appendFileSync(file, '\n')
  const completed = readNewRaw(file, partial.offset, 10)
  assert.deepEqual(completed.lines, ['bb'])
  assert.equal(completed.rest, '')
})

test('readNewRaw：文件变短时旧游标失效，从头重读', () => {
  const dir = tmp()
  const file = path.join(dir, 'raw.jsonl')
  fs.writeFileSync(file, 'aa\nbb\ncc\n')
  fs.writeFileSync(file, 'zz\n')
  const result = readNewRaw(file, 999, 10)
  assert.deepEqual(result.lines, ['zz'])
  assert.equal(result.offset, 3)
})

test('readFishOnce：导入新事件、噪声与坏行计入 skipped、游标落盘', () => {
  const dir = tmp()
  const src = path.join(dir, 'bigfish.jsonl')
  const cursor = path.join(dir, 'read-fish.json')
  fs.writeFileSync(src, [
    line({ id: 'x1', ts: '2026-11-20T10:00:00.000Z', text: '大肥鱼的第一句真话' }),
    line({ id: 'x2', ts: '2026-11-20T11:00:00.000Z', text: 'digest: 机器记账' }),
    'not json at all',
    line({ id: 'x3', ts: '2026-11-20T12:00:00.000Z', text: '大肥鱼的第二句真话' }),
  ].join('\n') + '\n')

  const result = readFishOnce({ file: src, cursorFile: cursor, now: NOW })
  assert.equal(result.ok, true)
  assert.equal(result.read, 4)
  assert.equal(result.imported, 2)
  assert.equal(result.skipped, 2)
  assert.equal(result.noise, 1)
  assert.equal(result.total, 2)
  assert.equal(result.cursor.offset, fs.statSync(src).size)

  const rows = store.readJsonl(path.join(dir, 'events.jsonl')).rows
  assert.deepEqual(rows.map((row) => row.id), ['fish:x1', 'fish:x3'])
  const saved = store.readJson(cursor)
  assert.equal(saved.offset, fs.statSync(src).size)
  assert.equal(saved.imported, 2)
  assert.equal(saved.skipped, 2)
  assert.equal(saved.lastRunAt, new Date(NOW).toISOString())
  assert.equal(saved.sourceSize, fs.statSync(src).size)

  // 没有新内容时什么都不读
  const again = readFishOnce({ file: src, cursorFile: cursor, now: NOW })
  assert.equal(again.read, 0)
  assert.equal(again.imported, 0)

  // 游标被重置也靠 id 去重兜住：一行都不重复入库
  store.writeJson(cursor, { offset: 0 })
  const replayed = readFishOnce({ file: src, cursorFile: cursor, now: NOW })
  assert.equal(replayed.read, 4)
  assert.equal(replayed.imported, 0)
  assert.equal(replayed.skipped, 4)
  assert.equal(store.readJsonl(path.join(dir, 'events.jsonl')).rows.length, 2, '事件池里不该出现重复')
})

test('readFishOnce：源文件不在 → source-missing；没给游标 → no-cursor-file', () => {
  const dir = tmp()
  const missing = readFishOnce({ file: path.join(dir, 'nope.jsonl'), cursorFile: path.join(dir, 'cursor.json') })
  assert.equal(missing.ok, false)
  assert.equal(missing.reason, 'source-missing')

  const src = path.join(dir, 'bigfish.jsonl')
  fs.writeFileSync(src, line({ id: 'x1', text: '一句话' }) + '\n')
  const noCursor = readFishOnce({ file: src })
  assert.equal(noCursor.ok, false)
  assert.equal(noCursor.reason, 'no-cursor-file')

  const info = sourceInfo(src)
  assert.equal(info.exists, true)
  assert.ok(info.size > 0)
  assert.match(info.modifiedAt, /^\d{4}-\d{2}-\d{2}T/)
  assert.deepEqual(sourceInfo(path.join(dir, 'nope')), { exists: false, size: 0, modifiedAt: null })
})
