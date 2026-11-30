import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { mapFishEvent, isFishNoise, readCursor, readFishOnce, readNewRaw, sourceInfo } from '../lib/readfish.js'
import { appendJsonl, readJsonl } from '../lib/store.js'

function make(lines = []) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fish-read-'))
  const files = { root, events: path.join(root, 'events.jsonl') }
  const source = path.join(root, 'fish-events.jsonl')
  fs.writeFileSync(source, lines.map((line) => `${JSON.stringify(line)}\n`).join(''), 'utf8')
  return { root, files, source }
}

function fishEvent(id, text, ts = '2026-11-30T00:00:00.000Z') {
  return { id, v: 1, ts, day: 1, stage: 1, type: 'chat', source: 'timer', text, refs: [], verdict: null, confidence: 0.5, flags: [] }
}

test('读取：从 0 开始读，游标停在文件末尾', () => {
  const { source } = make([fishEvent('ev_1', '第一句'), fishEvent('ev_2', '第二句')])
  const result = readNewRaw(source, 0, 100)
  assert.equal(result.ok, true)
  assert.equal(result.events.length, 2)
  assert.equal(result.nextOffset, fs.statSync(source).size)
  assert.equal(result.events[0].id, 'ev_1')
})

test('读取：从游标往后只读新增的', () => {
  const { source } = make([fishEvent('ev_1', '老的一句')])
  const first = readNewRaw(source, 0, 100)
  fs.appendFileSync(source, `${JSON.stringify(fishEvent('ev_2', '新的一句'))}\n`, 'utf8')
  const second = readNewRaw(source, first.nextOffset, 100)
  assert.equal(second.events.length, 1)
  assert.equal(second.events[0].id, 'ev_2')
})

test('读取：半行留给下次，不会解析出错的那半截', () => {
  const { source } = make([fishEvent('ev_1', '完整一行')])
  const half = JSON.stringify(fishEvent('ev_2', '写到一半'))
  fs.appendFileSync(source, half.slice(0, 20), 'utf8')
  const result = readNewRaw(source, 0, 100)
  assert.equal(result.events.length, 1, '第二行没写完，不该被读进来')
  fs.appendFileSync(source, `${half.slice(20)}\n`, 'utf8')
  const again = readNewRaw(source, result.nextOffset, 100)
  assert.equal(again.events.length, 1)
  assert.equal(again.events[0].id, 'ev_2')
})

test('mapFishEvent：加上 fish: 前缀，保留来源与 refs', () => {
  const mapped = mapFishEvent(fishEvent('ev_abc', '今天看了个视频'), { file: 'F:/x.jsonl' })
  assert.equal(mapped.id, 'fish:ev_abc')
  assert.equal(mapped.source, 'dsh-fish')
  assert.equal(mapped.text, '今天看了个视频')
  assert.equal(mapped.origin.id, 'ev_abc')
})

test('readFishOnce：首次全收、二次 0、新增再收 1', () => {
  const { files, source } = make([fishEvent('ev_1', '一'), fishEvent('ev_2', '二')])
  const first = readFishOnce({ files, file: source, now: 1_000 })
  assert.equal(first.ok, true)
  assert.equal(first.read, 2)
  assert.equal(first.imported, 2)
  assert.equal(readJsonl(files.events).rows.length, 2)

  const second = readFishOnce({ files, file: source, now: 2_000 })
  assert.equal(second.read, 0)
  assert.equal(second.imported, 0)

  fs.appendFileSync(source, `${JSON.stringify(fishEvent('ev_3', '三'))}\n`, 'utf8')
  const third = readFishOnce({ files, file: source, now: 3_000 })
  assert.equal(third.imported, 1)
  assert.equal(readJsonl(files.events).rows.length, 3)
})

test('readFishOnce：已经在我们库里的事件不会重复入库', () => {
  const { files, source } = make([fishEvent('ev_1', '重复的那条')])
  appendJsonl(files.events, { id: 'fish:ev_1', at: '2026-11-30T00:00:00.000Z', source: 'dsh-fish', text: '重复的那条' })
  const result = readFishOnce({ files, file: source })
  assert.equal(result.imported, 0)
  assert.equal(result.skipped, 1)
})

test('readFishOnce：源文件不在就明确报错，游标不动', () => {
  const { files, source } = make([fishEvent('ev_1', 'x')])
  const before = readCursor(files).offset
  const result = readFishOnce({ files, file: path.join(path.dirname(source), '不存在.jsonl') })
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'source-missing')
  assert.equal(readCursor(files).offset, before)
})

test('sourceInfo：能拿到大小与修改时间', () => {
  const { source } = make([fishEvent('ev_1', 'x')])
  const info = sourceInfo(source)
  assert.equal(info.exists, true)
  assert.ok(info.size > 0)
  assert.equal(sourceInfo(path.join(path.dirname(source), '没有.jsonl')).exists, false)
})

test('噪声判定：记账行算噪声，真经历不算', () => {
  for (const text of [
    'browsed:BV1xx',
    'sched:2026-11-30',
    'seen:2026-11-30T04:07:48.948Z',
    'use:bili_look ok',
    'digest:2026-11-29 BV1xMZbYVE5v',
    'browse-review-manual:2026-11-29',
    'looked:BV1iR1TzmEis deepseek翻唱',
    'look:2026-11-29 BV1iR1TzmEis {"title":"…"}',
    'judged:BV1iR1TzmEis deepseek翻唱',
    'mat:bili:BV1iR1TzmEis {"t":"…"}',
    '',
  ]) {
    assert.equal(isFishNoise(text), true, `${text} 应算噪声`)
  }
  assert.equal(isFishNoise('有人替我唱完了一首 One Last Kiss'), false)
  assert.equal(isFishNoise('今天被老板说了一顿，有点难受'), false)
})

test('读取时跳过机器记账行：只搬有内容的', () => {
  const { files, source } = make([
    fishEvent('ev_n1', 'browsed:BV1fuZ3YUEm3'),
    fishEvent('ev_r1', '有人替我唱完了一首 One Last Kiss'),
    fishEvent('ev_n2', 'seen:2026-11-30T04:07:48.948Z'),
    fishEvent('ev_r2', '弹幕在 3:12 打「再见了，所有的大肥鱼」'),
  ])
  const result = readFishOnce({ files, file: source })
  assert.equal(result.ok, true)
  assert.equal(result.read, 4)
  assert.equal(result.imported, 2)
  assert.equal(result.noise, 2)
  const stored = readJsonl(files.events).rows
  assert.equal(stored.length, 2)
  assert.ok(stored.every((row) => !/^(browsed|seen):/.test(row.text)))
})

test('已入库的噪声也不进 L2（数据保留，只是不注入）', async () => {
  const { buildRecentEvents } = await import('../lib/layers.js')
  const now = Date.parse('2026-11-30T05:00:00.000Z')
  const layers = buildRecentEvents({
    now,
    recentEventDays: 3,
    events: [
      { id: 'fish:ev_n1', at: '2026-11-30T04:00:00.000Z', source: 'dsh-fish', text: 'browsed:BV1xx' },
      { id: 'fish:ev_r1', at: '2026-11-30T04:01:00.000Z', source: 'dsh-fish', text: '真的一段经历' },
      { id: 'self-1', at: '2026-11-30T04:02:00.000Z', source: 'user', text: 'sched:2026-11-30' },
    ],
  })
  assert.equal(layers.length, 2)
  assert.ok(layers.every((row) => row.id !== 'fish:ev_n1'))
  assert.ok(layers.some((row) => row.id === 'fish:ev_r1'))
  // 只过滤大肥鱼的记账行；自己采的事件里出现 sched: 字样不误伤
  assert.ok(layers.some((row) => row.id === 'self-1'))
})
