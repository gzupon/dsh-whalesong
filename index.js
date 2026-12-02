/**
 * DSH-FISH-MEMORY · Host 入口
 *
 * 四件事：注册四个工具、挂一个提示段、把配置转成引擎、按候选前缀挂页面接口。
 * 没有定时器、不挂会话事件——建卡靠人喊一声。
 */
import path from 'node:path'

import { FishMemory } from './lib/engine.js?rev=5'
import { ROUTE_PREFIXES, createApiHandler } from './lib/api.js?rev=5'

export const name = 'dsh-fish-memory'
export const inject = ['tools', 'systemPrompt']

export function apply(ctx, config = {}) {
  const stateDir = String(config.stateDir ?? '').trim() || defaultStateDir()
  const engines = new Map()

  function engineFor() {
    const key = `${stateDir}::${String(config.fishDir ?? '')}`
    if (!engines.has(key)) {
      const engine = new FishMemory({ stateDir, config })
      engine.load()
      engines.set(key, engine)
    }
    return engines.get(key)
  }

  // ---------------------------------------------------------------- 提示段

  ctx.systemPrompt?.section?.({
    name: 'fish-memory',
    order: 20,
    // 宿主只读 `text`；记忆正文里出现 `{{` 不能当模板解析。
    interpolate: false,
    text: () => {
      try {
        return engineFor().promptText()
      } catch {
        return ''
      }
    },
  })

  // ---------------------------------------------------------------- 工具

  const tool = (definition) => ctx.tools.register(definition)
  const json = (value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }]

  tool({
    name: 'fish_status',
    description:
      'Read DSH-FISH-MEMORY state: whether the three cards exist, card versions and sha256 seals, integrity, the four sections of each card, substrate values, source file inventory.',
    parameters: { type: 'object', properties: {}, required: [] },
    output: { schema: { type: 'object' }, render: (_args, value) => json(value) },
    execute: () => engineFor().status(),
  })

  tool({
    name: 'fish_build',
    description:
      'Build the three cards from dsh-fish data: memory (long-term memory / decay / events / substrate), persona (identity / values / cognition / behavior), character (traits / emotions / speech / decisions). Seals them into a version chain. Refuses when already built unless force=true (then appends a new version).',
    parameters: {
      type: 'object',
      properties: {
        force: { type: 'boolean', description: 'Rebuild even if cards exist; appends a new sealed version.' },
      },
      required: [],
    },
    output: { schema: { type: 'object' }, render: (_args, value) => json(value) },
    execute: (args) => engineFor().build({ force: Boolean(args?.force) }),
  })

  tool({
    name: 'fish_verify',
    description: 'Recompute every card hash chain and report the first broken link. Read-only.',
    parameters: { type: 'object', properties: {}, required: [] },
    output: { schema: { type: 'object' }, render: (_args, value) => json(value) },
    execute: () => engineFor().verify(),
  })

  tool({
    name: 'fish_recall',
    description: 'Search the sealed long-term memory and recent dsh-fish events by literal keywords (Chinese bigrams and ASCII words). Read-only.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'What to look for.' },
        limit: { type: 'integer', description: 'How many hits to return, 1-20. Defaults to 6.' },
      },
      required: ['query'],
    },
    output: { schema: { type: 'object' }, render: (_args, value) => json(value) },
    execute: (args) => engineFor().recall({ query: String(args?.query ?? ''), limit: Number(args?.limit ?? 6) }),
  })

  // ---------------------------------------------------------------- 页面接口
  //
  // 宿主热载会重新跑入口，但 ESM 缓存按 URL 记账（见 host.js 的 rev）。
  // 老实例可能还占着旧前缀，register 撞名会抛；所以按 ROUTE_PREFIXES 依次试，
  // 页面按同一张表 + 响应里的 `api` 版本号认注册到的是哪一个。

  const released = []

  ctx.inject?.(['webServer'], (webCtx) => {
    const server = webCtx?.webServer ?? webCtx
    if (!server?.register) return
    for (const prefix of ROUTE_PREFIXES) {
      try {
        const dispose = server.register({
          kind: 'prefix',
          path: prefix,
          handler: createApiHandler({ engineFor, prefix }),
        })
        if (typeof dispose !== 'function') return
        if (typeof ctx.effect === 'function') {
          ctx.effect(() => () => {
            try {
              dispose()
            } catch {
              /* 卸载时已经没了 */
            }
          })
        } else {
          released.push(dispose)
        }
        return
      } catch {
        /* 这个前缀被老实例占着，试下一个 */
      }
    }
  })

  return () => {
    for (const dispose of released.splice(0)) {
      try {
        dispose()
      } catch {
        /* 忽略 */
      }
    }
    engines.clear()
  }
}

function defaultStateDir() {
  const home = process.env.DSH_HOME || path.join(process.env.HOME || process.env.USERPROFILE || '.', '.dsh')
  return path.join(home, 'fish-memory')
}
