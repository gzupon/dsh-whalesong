/**
 * DSH-FISH-MEMORY · Host 入口
 *
 * 只做四件事：注册四个工具、挂一个提示段、把配置转成引擎。
 * 没有页面、没有 HTTP、没有定时器、不挂会话事件——建卡靠人喊一声。
 */
import path from 'node:path'

import { FishMemory } from './lib/engine.js?rev=4'
import { API_PREFIX, createApiHandler } from './lib/api.js?rev=4'

export const name = 'dsh-fish-memory'
export const inject = ['tools', 'systemPrompt']

export function apply(ctx, config = {}) {
  const stateDir = String(config.stateDir ?? '').trim() || defaultStateDir()
  const engines = new Map()
  const disposers = []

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
  // 热载备注：宿主重载会重新跑这个入口，但 Node 的 ESM 缓存不会重新加载
  // lib/api.js（没有带版本号的 import）。所以新加的路由先在这里接一段，
  // 保证「改完热载就能用」；重启宿主后这段和 lib/api.js 里的实现等价。

  const apiHandler = createApiHandler({ engineFor })

  function promptPayload() {
    const engine = engineFor()
    if (typeof engine.promptText !== 'function') return null
    const initialized = engine.initialized()
    const verified = initialized ? engine.verify().ok : false
    const text = engine.promptText()
    return {
      ok: true,
      initialized,
      verified,
      budget: Number(config.injectMaxChars ?? 6000),
      length: text.length,
      lines: text ? text.split('\n').length : 0,
      emptyReason: text ? null : !initialized ? 'not-built' : !verified ? 'chain-broken' : 'empty',
      text,
    }
  }

  function apiBridge(req, res) {
    try {
      const url = new URL(String(req.url ?? '/'), 'http://127.0.0.1')
      const method = String(req.method ?? 'GET').toUpperCase()
      if (url.pathname === `${API_PREFIX}/prompt` && (method === 'GET' || method === 'HEAD')) {
        const payload = promptPayload()
        if (!payload) {
          res.writeHead(501, { 'content-type': 'application/json; charset=utf-8' })
          res.end(JSON.stringify({ ok: false, error: 'no-prompt' }))
          return
        }
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
        res.end(JSON.stringify(payload))
        return
      }
    } catch {
      /* 桥接失败就交给下面的正式处理器 */
    }
    return apiHandler(req, res)
  }

  ctx.inject?.(['webServer'], (webCtx) => {
    const server = webCtx?.webServer ?? webCtx
    if (!server?.register) return
    try {
      const dispose = server.register({
        kind: 'prefix',
        path: API_PREFIX,
        handler: apiBridge,
      })
      if (typeof dispose === 'function') disposers.push(dispose)
    } catch {
      /* 页面接口注册失败不影响工具与提示段 */
    }
  })

  return () => {
    for (const dispose of disposers.splice(0)) {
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
