/**
 * lib/verbatim.js —— L3 逐字档案。
 * 落盘布局、超长截断、检索排序、配额裁剪；不做「摘要」，只存原话。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import * as store from '../lib/store.js'
import { createArchive } from '../lib/verbatim.js'

const dirs = []
function tmp(prefix = 'fish-verbatim-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  dirs.push(dir)
  return dir
}
test.after(() => {
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true })
})

const NOW = 1700000000000

test('append：按 <packId>/verbatim/<日期>-<session>.jsonl 落一行', () => {
  const root = tmp()
  const archive = createArchive({ root, now: () => NOW })
  const result = archive.append({
    packId: 'p-abc123',
    sessionId: 'sess-1',
    role: 'user',
    at: '2026-01-02T03:04:05.000Z',
    text: '今天聊了量子计算',
  })
  assert.equal(result.ok, true)
  assert.equal(result.file, path.join(root, 'p-abc123', 'verbatim', '2026-01-02-sess-1.jsonl'))
  const { rows } = store.readJsonl(result.file)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].role, 'user')
  assert.equal(rows[0].sessionId, 'sess-1')
  assert.equal(rows[0].text, '今天聊了量子计算')
  assert.equal(rows[0].at, '2026-01-02T03:04:05.000Z')
})

test('append：空文本拒绝；超过 8000 字截断并标 truncated', () => {
  const root = tmp()
  const archive = createArchive({ root, now: () => NOW })
  assert.deepEqual(archive.append({ packId: 'p-abc123', text: '   ' }), { ok: false, reason: 'empty' })

  const long = '长'.repeat(8001)
  const result = archive.append({ packId: 'p-abc123', sessionId: 's1', text: long })
  const { rows } = store.readJsonl(result.file)
  assert.equal(rows[0].truncated, true)
  assert.equal(rows[0].text.length, 8000)
})

test('search：中文 bigram 字面命中，按 at 倒序并受 limit 限制', () => {
  const root = tmp()
  const archive = createArchive({ root, now: () => NOW })
  archive.append({ packId: 'p-abc123', sessionId: 's1', at: '2026-01-01T00:00:00.000Z', text: '上午聊了量子计算的容错' })
  archive.append({ packId: 'p-abc123', sessionId: 's1', at: '2026-01-02T00:00:00.000Z', text: '下午又提了量子计算' })
  archive.append({ packId: 'p-abc123', sessionId: 's1', at: '2026-01-03T00:00:00.000Z', text: '完全不相关的一句话' })

  const hits = archive.search('量子计算', { limit: 10 })
  assert.equal(hits.length, 2)
  assert.equal(hits[0].at, '2026-01-02T00:00:00.000Z')
  assert.equal(hits[1].at, '2026-01-01T00:00:00.000Z')
  assert.equal(archive.search('量子计算', { limit: 1 }).length, 1)
  assert.deepEqual(archive.search('', {}), [])
})

test('search：packId 收敛（只翻自己那个包的档案）', () => {
  const root = tmp()
  const archive = createArchive({ root, now: () => NOW })
  archive.append({ packId: 'p-abc123', sessionId: 's1', text: '量子计算在包一' })
  archive.append({ packId: 'p-def456', sessionId: 's2', text: '量子计算在包二' })
  const scoped = archive.search('量子计算', { packId: 'p-def456' })
  assert.equal(scoped.length, 1)
  assert.match(scoped[0].text, /包二/)
  assert.equal(archive.search('量子计算').length, 2)
})

test('stats：文件数、字节数、最旧/最新时间', () => {
  const root = tmp()
  const archive = createArchive({ root, now: () => NOW })
  archive.append({ packId: 'p-abc123', sessionId: 's1', at: '2026-01-01T08:00:00.000Z', text: '第一天的话' })
  archive.append({ packId: 'p-abc123', sessionId: 's2', at: '2026-01-02T08:00:00.000Z', text: '第二天的话' })
  const stats = archive.stats()
  assert.equal(stats.files, 2)
  assert.ok(stats.bytes > 0)
  assert.equal(stats.oldest, '2026-01-01T08:00:00.000Z')
  assert.equal(stats.newest, '2026-01-02T08:00:00.000Z')
})

test('prune：超配额从最旧文件删，删到配额 90% 以下', () => {
  const root = tmp()
  const big = createArchive({ root, now: () => NOW })
  big.append({ packId: 'p-abc123', sessionId: 's1', at: '2026-01-01T00:00:00.000Z', text: '最旧的一天'.repeat(40) })
  big.append({ packId: 'p-abc123', sessionId: 's1', at: '2026-01-02T00:00:00.000Z', text: '中间的一天'.repeat(40) })
  big.append({ packId: 'p-abc123', sessionId: 's1', at: '2026-01-03T00:00:00.000Z', text: '最新的一天'.repeat(40) })
  const before = big.stats()
  assert.equal(before.files, 3)

  // 换成小配额再裁：总字节 > 配额，应该从 01-01 开始删
  const quota = Math.floor(before.bytes * 0.55)
  const small = createArchive({ root, quotaBytes: quota, now: () => NOW })
  const result = small.prune()
  assert.ok(result.removed >= 1)
  assert.ok(result.freed > 0)
  const after = small.stats()
  assert.ok(after.bytes <= Math.floor(quota * 0.9), `裁剪后 ${after.bytes} 应降到配额 90% 以下（${Math.floor(quota * 0.9)}）`)
  assert.ok(after.files < 3)
})
