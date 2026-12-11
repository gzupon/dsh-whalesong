/**
 * 鲸歌 · 派生 key 索引（v4.5 D17）
 *
 * 账本仍以 jsonl 为准；这里只是按 key 的哈希桶，把「全量倒扫」换成一次读文件。
 * 索引缺失/损坏/换 key 一律回退旧扫描，不让缓存成为唯一真相。
 */
import fs from 'node:fs'
import path from 'node:path'

import { ensureDir, sha256Hex } from './store.js'

export const INDEX_SCHEMA = 'whalesong/index@1'

export function indexRoot(stateDir) {
  return path.join(String(stateDir ?? ''), 'index')
}

function keyOf(key) {
  return String(key ?? '')
}

export function indexFilePath(stateDir, kind, key) {
  const wanted = keyOf(key)
  const bucket = sha256Hex(wanted).replace(/^sha256:/, '').slice(0, 32)
  return path.join(indexRoot(stateDir), String(kind ?? 'misc'), `${bucket}.json`)
}

/** 写一个派生索引；失败不抛，调用方继续用账本。 */
export function writeIndexEntry(stateDir, kind, key, value) {
  const wanted = keyOf(key)
  if (!wanted) return { ok: false, reason: 'empty_key' }
  try {
    const file = indexFilePath(stateDir, kind, wanted)
    ensureDir(path.dirname(file))
    fs.writeFileSync(file, JSON.stringify({
      schema: INDEX_SCHEMA,
      kind: String(kind ?? 'misc'),
      key: wanted,
      value,
    }), 'utf8')
    return { ok: true, file }
  } catch (error) {
    return { ok: false, reason: 'index_write_failed', message: String(error?.message ?? error) }
  }
}

/** 读派生索引；哈希桶里的 key 必须与请求完全一致，碰撞/旧格式都当未命中。 */
export function readIndexEntry(stateDir, kind, key) {
  const wanted = keyOf(key)
  if (!wanted) return null
  try {
    const raw = JSON.parse(fs.readFileSync(indexFilePath(stateDir, kind, wanted), 'utf8'))
    if (raw?.schema !== INDEX_SCHEMA) return null
    if (String(raw.key) !== wanted) return null
    return raw.value ?? null
  } catch {
    return null
  }
}

/** 删派生索引；删不到不算错。裁剪账本后同步清这里，防止旧 key 复活。 */
export function deleteIndexEntry(stateDir, kind, key) {
  const wanted = keyOf(key)
  if (!wanted) return { ok: false, reason: 'empty_key' }
  try {
    fs.rmSync(indexFilePath(stateDir, kind, wanted), { force: true })
    return { ok: true }
  } catch (error) {
    return { ok: false, reason: 'index_delete_failed', message: String(error?.message ?? error) }
  }
}
