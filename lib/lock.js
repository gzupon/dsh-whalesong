/**
 * 鲸歌 · 跨进程提交锁（v4.3 §3 S1 / §17 service_locked）
 *
 * M0 是单进程内核；M1 起会有多个客户端进程共享同一个 stateDir。
 * 这里用同目录的 commit.lock 做「谁在改」的串行化：
 *   - 独占创建（O_EXCL），拿不到就立刻报 service_locked，不排队阻塞；
 *   - 持有者超过 ttlMs 视为陈旧锁（进程崩了），清掉重试一次；
 *   - 释放时只删自己写的那一把（pid + at 对得上），不误删别人的。
 *
 * 锁只包住「读-改-写」这一小段；网络转发（/say）不在锁内。
 */
import fs from 'node:fs'
import path from 'node:path'

import { ensureDir, nowIso } from './store.js'

export const LOCK_SCHEMA = 'whalesong/lock@1'

export function lockPath(stateDir) {
  return path.join(String(stateDir ?? ''), 'commit.lock')
}

/**
 * @param {string} stateDir
 * @param {{ttlMs?: number, now?: number, retry?: boolean, reentrant?: boolean}} [options]
 * @returns {{ok: true, file: string, release: () => void, reentrant?: boolean} | {ok: false, reason: string, holder?: object}}
 */
export function acquireFileLock(stateDir, { ttlMs = 30_000, now = Date.now(), retry = true, reentrant = false } = {}) {
  const root = String(stateDir ?? '').trim()
  if (!root) return { ok: false, reason: 'bad_state_dir' }
  const file = lockPath(root)
  const stamp = nowIso(now)
  const payload = JSON.stringify({ schema: LOCK_SCHEMA, pid: process.pid, at: stamp })
  try {
    ensureDir(path.dirname(file))
    const fd = fs.openSync(file, 'wx')
    try {
      fs.writeFileSync(fd, payload, 'utf8')
    } finally {
      fs.closeSync(fd)
    }
    let released = false
    return {
      ok: true,
      file,
      release() {
        if (released) return
        released = true
        try {
          const current = JSON.parse(fs.readFileSync(file, 'utf8'))
          if (String(current?.pid) !== String(process.pid) || String(current?.at) !== stamp) return
          fs.rmSync(file, { force: true })
        } catch {
          /* 已经被清了，或者换了主人：不动 */
        }
      },
    }
  } catch (error) {
    if (error?.code !== 'EEXIST') {
      return { ok: false, reason: 'lock_failed', message: String(error?.message ?? error) }
    }
    let holder = null
    try {
      holder = JSON.parse(fs.readFileSync(file, 'utf8'))
    } catch {
      holder = null
    }
    // 同进程重入：API 外层锁 + 引擎内层锁不能互抢；内层释放是 no-op。
    if (reentrant && Number(holder?.pid) === Number(process.pid)) {
      return { ok: true, file, reentrant: true, release() {} }
    }
    const at = Date.parse(String(holder?.at ?? ''))
    const stale = !Number.isFinite(at) || Number(now) - at > Math.max(1000, Number(ttlMs) || 30_000)
    if (stale && retry) {
      try {
        fs.rmSync(file, { force: true })
        return acquireFileLock(root, { ttlMs, now, retry: false })
      } catch {
        /* 别人先清了；落到 service_locked */
      }
    }
    return {
      ok: false,
      reason: 'service_locked',
      holder: holder ? { pid: holder.pid ?? null, at: holder.at ?? null, schema: holder.schema ?? null } : null,
    }
  }
}

/** 同步「读-改-写」段：拿不到锁就不执行。 */
export function withFileLock(stateDir, options, operation) {
  const lock = acquireFileLock(stateDir, options)
  if (!lock.ok) return { ok: false, reason: lock.reason, holder: lock.holder ?? null }
  try {
    return { ok: true, value: operation() }
  } finally {
    lock.release()
  }
}
