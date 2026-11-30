/**
 * lib/audit.js —— 两条 hash 链（audit.jsonl + AUDIT.log）。
 * 测的是「改了哪一行、报哪个错」和轮转后旧链还能不能自证。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  auditHash,
  chainRecord,
  createAudit,
  tailHash,
  verifyAuditChain,
} from '../lib/audit.js'
import * as store from '../lib/store.js'

const dirs = []
function tmp(prefix = 'fish-audit-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  dirs.push(dir)
  return dir
}
test.after(() => {
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true })
})

const NOW = 1700000000000

test('chainRecord / auditHash：prev_hash 接上一行，hash 排除自身', () => {
  const first = chainRecord({ action: 'one' }, null)
  const second = chainRecord({ action: 'two' }, first.hash)
  assert.equal(first.prev_hash, null)
  assert.equal(second.prev_hash, first.hash)
  assert.match(first.hash, /^sha256:[a-f0-9]{64}$/)
  assert.equal(first.hash, auditHash({ action: 'one', prev_hash: null }))
  assert.equal(tailHash([first, second]), second.hash)

  const body = { action: 'one', prev_hash: null }
  assert.equal(auditHash({ ...body, hash: 'sha256:whatever' }), first.hash)
  assert.notEqual(auditHash({ ...body, action: 'one-more' }), first.hash)
  assert.notEqual(auditHash({ ...body, prev_hash: 'sha256:00' }), first.hash)
})

test('verifyAuditChain：正常链通过；遗留无 hash 行被容忍', () => {
  const rows = [chainRecord({ action: 'a' }, null), chainRecord({ action: 'b' }, null)]
  rows[1] = chainRecord({ action: 'b' }, rows[0].hash)
  assert.equal(verifyAuditChain(rows).ok, true)

  const legacy = [JSON.stringify({ action: 'legacy-no-hash' }), rows[0], rows[1]]
  const result = verifyAuditChain(legacy)
  assert.equal(result.ok, true)
  assert.equal(result.total, 3)
  assert.deepEqual(verifyAuditChain([]), { ok: true, total: 0 })
})

test('verifyAuditChain：改一个字段 → hash-mismatch 带 index', () => {
  const rows = [chainRecord({ action: 'a' }, null)]
  rows.push(chainRecord({ action: 'b' }, rows[0].hash))
  const tampered = [rows[0], { ...rows[1], action: 'TAMPERED' }]
  const result = verifyAuditChain(tampered)
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'hash-mismatch')
  assert.equal(result.index, 1)
  assert.equal(result.total, 2)
})

test('verifyAuditChain：删掉中间一行 → chain-broken', () => {
  const first = chainRecord({ action: 'a' }, null)
  const second = chainRecord({ action: 'b' }, first.hash)
  const third = chainRecord({ action: 'c' }, second.hash)
  const result = verifyAuditChain([first, third])
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'chain-broken')
  assert.equal(result.index, 1)
})

test('createAudit.append：两份文件都落、自动补 at/prev_hash/hash', () => {
  const dir = tmp()
  const audit = createAudit({ dir, now: () => NOW })
  const first = audit.append({ action: 'one' })
  const second = audit.append({ action: 'two', extra: true })
  for (const name of ['audit.jsonl', 'AUDIT.log']) {
    const { rows } = store.readJsonl(path.join(dir, name))
    assert.equal(rows.length, 2, `${name} 应该有两条`)
    assert.equal(rows[1].prev_hash, rows[0].hash)
  }
  assert.equal(first.at, new Date(NOW).toISOString())
  assert.equal(second.extra, true)
  assert.equal(audit.read(10).length, 2)
  assert.equal(audit.read(1).length, 1)
  assert.equal(audit.chainState().total, 2)
  assert.equal(audit.verify().ok, true)
})

test('createAudit.tail：算距今多久（数字 + 人话）', () => {
  const dir = tmp()
  const audit = createAudit({ dir, now: () => NOW })
  audit.append({ action: 'now' })
  audit.append({ action: 'old', at: new Date(NOW - 120000).toISOString() })
  const rows = audit.tail(2)
  assert.equal(rows[0].agoMs, 0)
  assert.equal(rows[0].agoText, '刚刚')
  assert.equal(rows[1].agoMs, 120000)
  assert.equal(rows[1].agoText, '2 分钟前')
})

test('createAudit.verify：篡改 audit.jsonl 只让那一条链失败', () => {
  const dir = tmp()
  const audit = createAudit({ dir, now: () => NOW })
  audit.append({ action: 'one' })
  audit.append({ action: 'two' })
  const file = path.join(dir, 'audit.jsonl')
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('"one"', '"TAMPERED"'))
  const result = audit.verify()
  assert.equal(result.ok, false)
  assert.equal(result.audit.ok, false)
  assert.equal(result.audit.reason, 'hash-mismatch')
  assert.equal(result.log.ok, true)
})

test('createAudit：超过 maxBytes 轮转 .1..keep，最旧的一份被丢弃', () => {
  const dir = tmp()
  const audit = createAudit({ dir, now: () => NOW, maxBytes: 80, keep: 2 })
  for (let index = 0; index < 4; index += 1) audit.append({ action: 'x'.repeat(20), index })
  const names = fs.readdirSync(dir)
  for (const name of ['AUDIT.log.1', 'AUDIT.log.2', 'audit.jsonl.1', 'audit.jsonl.2']) {
    assert.ok(names.includes(name), `轮转后应该有 ${name}`)
  }
  assert.equal(names.includes('AUDIT.log.3'), false)
})
