/**
 * 鲸歌 · 运行时设置（v4.3 §7）
 *
 * 目前只有 pending.autoDiscardStale：配置文件给默认值，页面开关写这里。
 * 单独存 settings.json，不改插件配置，也不进账本。
 */
import fs from 'node:fs'
import path from 'node:path'

import { ensureDir } from './store.js'

export const SETTINGS_SCHEMA = 'whalesong/settings@1'

export function settingsPath(stateDir) {
  return path.join(stateDir, 'settings.json')
}

export function readSettings(stateDir) {
  try {
    const parsed = JSON.parse(fs.readFileSync(settingsPath(stateDir), 'utf8'))
    const value = parsed?.pending?.autoDiscardStale
    return { pending: { autoDiscardStale: typeof value === 'boolean' ? value : null } }
  } catch {
    return { pending: { autoDiscardStale: null } }
  }
}

export function writeSettings(stateDir, { autoDiscardStale, at = null } = {}) {
  const current = readSettings(stateDir)
  const next = typeof autoDiscardStale === 'boolean'
    ? autoDiscardStale
    : current.pending.autoDiscardStale
  ensureDir(stateDir)
  fs.writeFileSync(settingsPath(stateDir), JSON.stringify({
    schema: SETTINGS_SCHEMA,
    pending: { autoDiscardStale: next },
    at,
  }, null, 2) + '\n', 'utf8')
  return { pending: { autoDiscardStale: next } }
}
