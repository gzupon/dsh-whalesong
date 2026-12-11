import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

import { acquireFileLock, lockPath, withFileLock } from '../lib/lock.js'
import { tempDir, removeDir } from './helpers.mjs'

test('lock：独占创建；第二个拿不到 → service_locked；释放后可用', () => {
  const dir = tempDir('whale-lock-')
  try {
    const first = acquireFileLock(dir)
    assert.equal(first.ok, true)
    assert.equal(fs.existsSync(lockPath(dir)), true)
    const second = acquireFileLock(dir)
    assert.equal(second.ok, false)
    assert.equal(second.reason, 'service_locked')
    assert.equal(second.holder.pid, process.pid)
    first.release()
    assert.equal(fs.existsSync(lockPath(dir)), false)
    const third = acquireFileLock(dir)
    assert.equal(third.ok, true)
    third.release()
  } finally {
    removeDir(dir)
  }
})

test('lock：陈旧锁按 ttl 回收；释放只删自己那把', () => {
  const dir = tempDir('whale-lock-')
  try {
    fs.writeFileSync(lockPath(dir), JSON.stringify({ schema: 'whalesong/lock@1', pid: 999999, at: new Date(0).toISOString() }), 'utf8')
    const lock = acquireFileLock(dir, { ttlMs: 1000, now: Date.now() })
    assert.equal(lock.ok, true)
    const current = JSON.parse(fs.readFileSync(lockPath(dir), 'utf8'))
    assert.notEqual(current.pid, 999999)
    // 别人把锁文件换掉后，旧 release 不能误删
    fs.writeFileSync(lockPath(dir), JSON.stringify({ schema: 'whalesong/lock@1', pid: 424242, at: new Date().toISOString() }), 'utf8')
    lock.release()
    assert.equal(fs.existsSync(lockPath(dir)), true)
    fs.rmSync(lockPath(dir), { force: true })
  } finally {
    removeDir(dir)
  }
})

test('lock：同进程重入不抢外层锁，release 是 no-op', () => {
  const dir = tempDir('whale-lock-')
  try {
    const outer = acquireFileLock(dir)
    assert.equal(outer.ok, true)
    const inner = acquireFileLock(dir, { reentrant: true })
    assert.equal(inner.ok, true)
    assert.equal(inner.reentrant, true)
    inner.release()
    assert.equal(fs.existsSync(lockPath(dir)), true)
    outer.release()
    assert.equal(fs.existsSync(lockPath(dir)), false)
  } finally {
    removeDir(dir)
  }
})

test('lock：withFileLock 拿不到锁不执行，拿到才执行', () => {
  const dir = tempDir('whale-lock-')
  try {
    let ran = 0
    const first = acquireFileLock(dir)
    const blocked = withFileLock(dir, {}, () => {
      ran += 1
      return 'x'
    })
    assert.equal(blocked.ok, false)
    assert.equal(blocked.reason, 'service_locked')
    assert.equal(ran, 0)
    first.release()
    const ok = withFileLock(dir, {}, () => {
      ran += 1
      return 'x'
    })
    assert.equal(ok.ok, true)
    assert.equal(ok.value, 'x')
    assert.equal(ran, 1)
    assert.equal(fs.existsSync(lockPath(dir)), false)
  } finally {
    removeDir(dir)
  }
})
