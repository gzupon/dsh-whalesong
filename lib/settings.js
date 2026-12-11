/**
 * 鲸歌 · 运行时设置（v4.3 §7 / v4.5 §24.10）
 *
 * 配置文件给默认值，页面写这里：
 *   - pending.autoDiscardStale
 *   - budget.promptBudgetTokens / budget.layerCaps（v8 每层上限）
 *
 * 单独存 settings.json，不改插件配置，也不进账本。
 */
import fs from 'node:fs'
import path from 'node:path'

import { ensureDir } from './store.js'

export const SETTINGS_SCHEMA = 'whalesong/settings@1'

export function settingsPath(stateDir) {
  return path.join(stateDir, 'settings.json')
}

const hasOwn = (object, key) => Object.prototype.hasOwnProperty.call(object ?? {}, key)

export function readSettings(stateDir) {
  try {
    const parsed = JSON.parse(fs.readFileSync(settingsPath(stateDir), 'utf8'))
    const auto = parsed?.pending?.autoDiscardStale
    const budget = parsed?.budget && typeof parsed.budget === 'object' ? parsed.budget : {}
    return {
      pending: { autoDiscardStale: typeof auto === 'boolean' ? auto : null },
      budget: {
        promptBudgetTokens: Number.isInteger(budget.promptBudgetTokens) ? budget.promptBudgetTokens : null,
        layerCaps: budget.layerCaps && typeof budget.layerCaps === 'object' ? budget.layerCaps : null,
      },
    }
  } catch {
    return {
      pending: { autoDiscardStale: null },
      budget: { promptBudgetTokens: null, layerCaps: null },
    }
  }
}

/**
 * 只写传进来的字段；未传的保持原值。
 * `budget: { promptBudgetTokens: null, layerCaps: null }` 表示恢复默认。
 */
export function writeSettings(stateDir, { autoDiscardStale, budget = null, at = null } = {}) {
  const current = readSettings(stateDir)
  const nextAuto = typeof autoDiscardStale === 'boolean' ? autoDiscardStale : current.pending.autoDiscardStale
  const nextBudget = budget && typeof budget === 'object'
    ? {
        promptBudgetTokens: hasOwn(budget, 'promptBudgetTokens')
          ? (Number.isInteger(budget.promptBudgetTokens) ? budget.promptBudgetTokens : null)
          : current.budget.promptBudgetTokens,
        layerCaps: hasOwn(budget, 'layerCaps')
          ? (budget.layerCaps && typeof budget.layerCaps === 'object' ? budget.layerCaps : null)
          : current.budget.layerCaps,
      }
    : current.budget
  ensureDir(stateDir)
  fs.writeFileSync(settingsPath(stateDir), JSON.stringify({
    schema: SETTINGS_SCHEMA,
    pending: { autoDiscardStale: nextAuto },
    budget: nextBudget,
    at,
  }, null, 2) + '\n', 'utf8')
  return { pending: { autoDiscardStale: nextAuto }, budget: nextBudget }
}
