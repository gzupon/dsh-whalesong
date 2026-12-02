/**
 * Host 入口：工具、页签、HTTP、定时器、会话钩子。
 *
 * 第二版重写：Host 只做转发，不放业务逻辑；引擎在 lib/engine.js。
 */
import path from 'node:path'

import { FishMemory } from './lib/engine.js'
import { createPackStore } from './lib/packs.js'
import { scanLegacy } from './lib/migrate.js'

export const name = 'dsh-fish-memory'
export const inject = ['tools', 'systemPrompt']

const EXTRACTOR_VERSION = 2
const MAX_PERSONA_CHARS = 200000
const MAX_BODY_BYTES = 400 * 1024

export function apply(ctx, config = {}) {
  const stateDir = String(config.stateDir ?? '').trim() || defaultStateDir()
  const now = () => Date.now()
  const stores = { pack: null }
  const engines = new Map()
  const disposers = []

  function packStore() {
    if (!stores.pack) {
      stores.pack = createPackStore({ stateDir, now })
      try {
        stores.pack.ensure()
      } catch {
        /* 迁移失败不阻塞插件启动 */
      }
    }
    return stores.pack
  }

  function activeEngine() {
    let store
    try {
      store = packStore()
    } catch {
      return null
    }
    const id = store.activeId()
    if (!id) return null
    if (engines.has(id)) return engines.get(id)
    const engine = new FishMemory({ stateDir, config, now })
    engine.load()
    engines.set(id, engine)
    return engine
  }

  function forgetEngines() {
    engines.clear()
  }

  // ---------------------------------------------------------------- 提示段

  ctx.systemPrompt?.section?.({
    name: 'fish-memory',
    order: 20,
    // 宿主（DSH >=0.2.2-rc.5）的 section() 只读 `text`：传 `get` 会让 text 变成
    // undefined，渲染提示词时 `text.indexOf("{{")` 直接抛 TypeError，整轮起不来。
    // 提示内容是记忆/人设正文，出现 `{{...}}` 也不能当模板解析，故关掉插值。
    interpolate: false,
    text: () => {
      const engine = activeEngine()
      return engine ? engine.promptText() : ''
    },
  })

  // ---------------------------------------------------------------- 工具

  const tool = (definition) => ctx.tools.register(definition)

  tool({
    name: 'fish_status',
    description:
      'Read the sealed fish-memory state of the ACTIVE persona pack: card versions and sha256 seals, integrity verdict, cycle status, policy version, ticket stats, layer counts, read-fish cursor, plus the list of all packs.',
    parameters: { type: 'object', properties: {}, required: [] },
    output: { schema: { type: 'object' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }] },
    execute: () => {
      const engine = activeEngine()
      if (!engine) return { ok: true, initialized: false, packs: packStore().list(), active: null }
      const status = engine.status()
      return { ok: true, ...status, packs: packStore().list() }
    },
  })

  tool({
    name: 'fish_verify',
    description: 'Recompute every card hash chain of the ACTIVE pack and report the first broken link. Read-only.',
    parameters: { type: 'object', properties: {}, required: [] },
    output: { schema: { type: 'object' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }] },
    execute: () => {
      const engine = activeEngine()
      if (!engine) return { ok: false, reason: 'no-pack' }
      return engine.verify()
    },
  })

  tool({
    name: 'fish_recall',
    description: 'Search the sealed long-term memory of the ACTIVE persona pack by literal keywords (Chinese bigrams and ASCII words). Read-only, never crosses packs.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'What to look for.' },
        limit: { type: 'integer', description: 'How many memories to return, 1-20. Defaults to 5.' },
      },
      required: ['query'],
    },
    output: { schema: { type: 'object' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }] },
    execute: (args) => {
      const engine = activeEngine()
      if (!engine) return { ok: false, reason: 'no-pack' }
      return engine.recall({ query: String(args?.query ?? ''), limit: Number(args?.limit ?? 5) })
    },
  })

  tool({
    name: 'fish_brief',
    description: 'Read the pending cycle brief of the ACTIVE pack: recent events, the first N memories, the current persona card and character card. Read-only; returns null when no cycle is pending.',
    parameters: { type: 'object', properties: {}, required: [] },
    output: { schema: { type: 'object' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }] },
    execute: () => {
      const engine = activeEngine()
      if (!engine) return { ok: false, reason: 'no-pack' }
      return engine.pendingBrief() ?? { ok: true, pending: null }
    },
  })

  tool({
    name: 'fish_cycle',
    description: 'Run one Source→Eval step for the ACTIVE pack: if the policy gate accepts, a Ticket is opened and a brief is prepared for you to write back with fish_revise.',
    parameters: { type: 'object', properties: { force: { type: 'boolean', description: 'Ignore the 12-hour interval and evaluate now. Defaults to false.' } }, required: [] },
    output: { schema: { type: 'object' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }] },
    execute: (args) => {
      const engine = activeEngine()
      if (!engine) return { ok: false, reason: 'no-pack' }
      return engine.tick({ force: Boolean(args?.force) })
    },
  })

  tool({
    name: 'fish_revise',
    description: 'The only write path: append one first-person observation (≤100 chars) to the sealed memory card of the ACTIVE pack, then grow a new persona card and character card version. Requires evidence ids that exist.',
    parameters: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'One first-person observation, starting with 我, at most 100 characters.' },
        evidence: { type: 'array', items: { type: 'string' }, description: 'Event ids or memory ids this observation rests on.' },
        ticketId: { type: 'string', description: 'Optional ticket id; defaults to the pending one.' },
      },
      required: ['text', 'evidence'],
    },
    output: { schema: { type: 'object' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }] },
    execute: (args, exec) => {
      const engine = activeEngine()
      if (!engine) return { ok: false, reason: 'no-pack' }
      const agent = exec?.agent ?? exec?.session?.agent
      if (!agent) return { ok: false, reason: 'role-required', message: '写入只对记忆角色开放。' }
      return engine.revise({ text: String(args?.text ?? ''), evidence: args?.evidence, ticketId: args?.ticketId })
    },
  })

  tool({
    name: 'fish_verbatim',
    description: 'Memory recall from historical sessions: search the L3-ARCHIVE verbatim transcripts (raw user and assistant text, not summaries). Use it when a detail was pushed out of context by compaction, a new session, or a cross-session boundary.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'What to look for; Chinese bigrams and ASCII words are matched.' },
        limit: { type: 'integer', description: 'How many verbatim hits to return, 1-50. Defaults to 8.' },
      },
      required: ['query'],
    },
    output: { schema: { type: 'object' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }] },
    execute: (args) => {
      const engine = activeEngine()
      if (!engine) return { ok: false, reason: 'no-pack' }
      return engine.recallVerbatim({ query: String(args?.query ?? ''), limit: Number(args?.limit ?? 8) })
    },
  })

  tool({
    name: 'fish_hot',
    description: 'Read the hot-topic ZSET of the ACTIVE pack: topics ranked by score, each with its own remaining TTL and the event ids it points to. Transactional chatter is filtered out.',
    parameters: { type: 'object', properties: { limit: { type: 'integer', description: 'How many topics, 1-50. Defaults to 8.' } }, required: [] },
    output: { schema: { type: 'object' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }] },
    execute: (args) => {
      const engine = activeEngine()
      if (!engine) return { ok: false, reason: 'no-pack' }
      return engine.hotTopics(Number(args?.limit ?? 8))
    },
  })

  tool({
    name: 'fish_audit',
    description: 'Read the AUDIT.log stream of the ACTIVE pack: what this agent (and the other session) did recently, each entry with how long ago it happened.',
    parameters: { type: 'object', properties: { limit: { type: 'integer', description: 'How many records, 1-200. Defaults to 20.' } }, required: [] },
    output: { schema: { type: 'object' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }] },
    execute: (args) => {
      const engine = activeEngine()
      if (!engine) return { ok: false, reason: 'no-pack' }
      return { ok: true, rows: engine.auditTail(Number(args?.limit ?? 20)) }
    },
  })

  tool({
    name: 'fish_read_fish',
    description: 'Read new lines from the dsh-fish events file into the ACTIVE pack: byte-cursor incremental, deduped by id, append-only. The source file is never modified. Returns read/imported/skipped counts.',
    parameters: {
      type: 'object',
      properties: {
        limit: { type: 'integer', description: 'Max new lines this run, 1-5000. Defaults to fishReadLimit.' },
      },
      required: [],
    },
    output: { schema: { type: 'object' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }] },
    execute: (args) => {
      const engine = activeEngine()
      if (!engine) return { ok: false, reason: 'no-pack' }
      return engine.readFishEvents({ limit: args?.limit })
    },
  })

  tool({
    name: 'fish_contract',
    description: 'Memory contract for the ACTIVE pack (additive): append_event / recall / trace / submit_cognition / request_persona_change / list_persona_changes / decide_persona_change / apply_persona_change / cross_persona_request|confirm|read|list / seal / restore / rollback. Every write appends a hash-chained audit record.',
    parameters: {
      type: 'object',
      properties: {
        method: { type: 'string', description: 'Which contract method to call.' },
        content: { type: 'string', description: 'append_event / submit_cognition: the text.' },
        source: { type: 'string', description: 'append_event: who produced it (agent / dsh-fish / user / system).' },
        kind: { type: 'string', description: 'submit_cognition: judgment|reflection|verification.' },
        sourceEventIds: { type: 'array', items: { type: 'string' }, description: 'submit_cognition: event ids.' },
        confidence: { type: 'number', description: 'submit_cognition: 0-1.' },
        query: { type: 'string', description: 'recall: what to look for.' },
        limit: { type: 'integer', description: 'recall: max results.' },
        id: { type: 'string', description: 'trace / seal / restore / decide: record id.' },
        approve: { type: 'boolean', description: 'decide_persona_change / cross_persona_confirm: true = approve.' },
        note: { type: 'string', description: 'decide_persona_change: one-line note.' },
        target: { type: 'string', description: 'request_persona_change: which card (persona / character).' },
        change: { type: 'object', description: 'request_persona_change: what to change.' },
        evidence: { type: 'array', items: { type: 'string' }, description: 'request_persona_change: supporting ids.' },
        reason: { type: 'string', description: 'request_persona_change / seal / restore: why.' },
        targetPersonaId: { type: 'string', description: 'cross_persona_request/read: target pack id.' },
        token: { type: 'string', description: 'cross_persona_read: one-shot grant token.' },
        cardKind: { type: 'string', description: 'rollback: memory|persona|character.' },
        toVersion: { type: 'integer', description: 'rollback: version to copy forward.' },
      },
      required: ['method'],
    },
    output: { schema: { type: 'object' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }] },
    execute: (args) => contractCall(activeEngine(), args),
  })

  function contractCall(engine, args) {
    if (!engine) return { ok: false, reason: 'no-pack' }
    const method = String(args?.method ?? '')
    const c = engine.contract
    const callbacks = {
      apply_persona_change: () => c.applyPersonaChange({ id: args?.id }, { applyCard: (payload) => engine.applyChangeToCard(payload) }),
      rollback: () => c.rollback({ cardKind: args?.cardKind, toVersion: args?.toVersion, reason: args?.reason }, { rollbackCard: (payload) => engine.rollbackCard(payload) }),
    }
    if (callbacks[method]) return callbacks[method]()
    const table = {
      append_event: () => c.appendEvent({ content: args?.content, source: args?.source }),
      recall: () => c.recall({ query: args?.query, limit: args?.limit }),
      trace: () => c.trace({ id: args?.id }),
      submit_cognition: () => c.submitCognition({ kind: args?.kind, content: args?.content, sourceEventIds: args?.sourceEventIds, confidence: args?.confidence }),
      request_persona_change: () => c.requestPersonaChange({ target: args?.target, change: args?.change, evidence: args?.evidence, reason: args?.reason }),
      list_persona_changes: () => c.listPersonaChanges(args?.state),
      decide_persona_change: () => c.decidePersonaChange(args?.id, args?.approve !== false, args?.note),
      cross_persona_request: () => c.crossPersonaRequest({ targetPersonaId: args?.targetPersonaId, reason: args?.reason }),
      cross_persona_confirm: () => c.crossPersonaConfirm(args?.id, args?.approve !== false),
      cross_persona_list: () => c.crossPersonaList(),
      cross_persona_read: () => c.crossPersonaRead({ targetPersonaId: args?.targetPersonaId, token: args?.token }),
      seal: () => c.seal({ id: args?.id, reason: args?.reason }),
      restore: () => c.restore({ id: args?.id, reason: args?.reason }),
      status: () => c.status(),
    }
    if (!table[method]) return { ok: false, reason: 'unknown-method', method }
    return table[method]()
  }

  // ---------------------------------------------------------------- HTTP

  ctx.inject?.(['webServer'], (webCtx) => {
    const server = webCtx.webServer ?? webCtx
    if (!server?.register) return
    disposers.push(
      server.register({
        kind: 'prefix',
        path: '/fish/api',
        handler: (req, res) => handleHttp(req, res),
      }),
    )
  })

  function send(res, status, value, headers = {}) {
    const body = JSON.stringify(value)
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      ...headers,
    })
    res.end(body)
  }

  function readBody(req) {
    return new Promise((resolve, reject) => {
      let size = 0
      const chunks = []
      req.on('data', (chunk) => {
        size += chunk.length
        if (size > MAX_BODY_BYTES) {
          const error = new Error('too-large')
          error.code = 'too-large'
          reject(error)
          req.destroy()
          return
        }
        chunks.push(chunk)
      })
      req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
      req.on('error', reject)
    })
  }

  function sameOrigin(req) {
    const origin = req.headers.origin
    if (!origin) return true
    try {
      return new URL(origin).host === req.headers.host
    } catch {
      return false
    }
  }

  async function handleHttp(req, res) {
    const url = new URL(req.url ?? '/fish/api', 'http://127.0.0.1')
    const route = url.pathname.replace(/^\/fish\/api/, '') || '/'
    const method = String(req.method ?? 'GET').toUpperCase()
    const engine = activeEngine()
    try {
      if (method === 'GET' || method === 'HEAD') {
        const data = readRoute(route, url.searchParams, engine)
        if (!data) return send(res, 404, { ok: false, error: 'not-found' })
        return send(res, 200, data)
      }
      if (method !== 'POST') return send(res, 405, { ok: false, error: 'read-only' }, { allow: 'GET, HEAD' })
      if (!sameOrigin(req)) return send(res, 403, { ok: false, error: 'cross-origin' })
      let raw
      try {
        raw = await readBody(req)
      } catch (error) {
        return send(res, error?.code === 'too-large' ? 413 : 400, { ok: false, error: error?.code === 'too-large' ? 'too-large' : 'bad-json' })
      }
      let body = {}
      if (raw.trim()) {
        try {
          body = JSON.parse(raw)
        } catch {
          return send(res, 400, { ok: false, error: 'bad-json' })
        }
      }
      const result = await writeRoute(route, body, engine)
      if (!result) return send(res, 405, { ok: false, error: 'read-only' }, { allow: 'GET, HEAD' })
      const status = result.status ?? (result.body?.ok === false ? 400 : 200)
      return send(res, status, result.body)
    } catch (error) {
      return send(res, 500, { ok: false, error: 'internal', message: String(error?.message ?? error) })
    }
  }

  const READ_ROUTES = new Set(['/status', '/verify', '/cards', '/card', '/layers', '/recall', '/verbatim', '/topics', '/audit', '/agents', '/read-fish', '/packs', '/trash', '/migrate/scan', '/contract/status', '/contract/changes', '/contract/cross-persona'])
  const NO_ENGINE_OK = new Set(['/status', '/packs', '/trash', '/migrate/scan'])

  const readRoute = (route, params, engine) => {
    // 未知路由先给 404：不能因为「没有包」就把不存在的路径伪装成 200
    if (!READ_ROUTES.has(route)) return null
    if (route === '/status') {
      if (!engine) return { ok: true, initialized: false, packs: packStore().list(), active: null }
      return { ok: true, ...engine.status(), packs: packStore().list() }
    }
    if (!engine && !NO_ENGINE_OK.has(route)) return { ok: false, reason: 'no-pack' }
    switch (route) {
      case '/verify':
        return engine.verify()
      case '/cards':
        return { ok: true, cards: { memory: engine.cards.memory, persona: engine.cards.persona, character: engine.cards.character } }
      case '/card': {
        const card = engine.cardAt(String(params.get('kind') ?? ''), Number(params.get('version') ?? 0))
        return card ? { ok: true, card } : { ok: false, reason: 'not-found' }
      }
      case '/layers':
        return { ok: true, ...engine.layers() }
      case '/recall':
        return engine.recall({ query: String(params.get('q') ?? ''), limit: Number(params.get('limit') ?? 5) })
      case '/verbatim':
        return engine.recallVerbatim({ query: String(params.get('q') ?? ''), limit: Number(params.get('limit') ?? 8) })
      case '/topics':
        return engine.hotTopics(Number(params.get('limit') ?? 8))
      case '/audit':
        return { ok: true, rows: engine.auditTail(Number(params.get('limit') ?? 20)) }
      case '/agents':
        return { ok: true, ...engine.agentsInfo() }
      case '/read-fish':
        return { ok: true, ...engine.readFishStatus() }
      case '/packs':
        return { ok: true, packs: packStore().list(), active: packStore().activeId() }
      case '/trash':
        return { ok: true, ...packStore().trashOverview() }
      case '/migrate/scan':
        return { ok: true, candidates: scanLegacy({ dshHome: dshHome() }) }
      case '/contract/status':
        return engine.contract.status()
      case '/contract/changes':
        return engine.contract.listPersonaChanges(params.get('state') ?? undefined)
      case '/contract/cross-persona':
        return engine.contract.crossPersonaList()
      default:
        return null
    }
  }

  async function writeRoute(route, body, engine) {
    const store = packStore()
    if (route === '/seed') {
      if (store.list().length > 0) return { status: 409, body: { ok: false, error: 'already-seeded' } }
      return createPack(store, body, true)
    }
    if (route === '/packs') return createPack(store, body, false)
    if (route === '/packs/switch') {
      const result = store.switch(String(body.id ?? ''))
      forgetEngines()
      return { status: result.ok ? 200 : 409, body: result }
    }
    if (route === '/packs/archive') return { status: 200, body: store.archive(String(body.id ?? '')) }
    if (route === '/packs/restore') return { status: 200, body: store.restore(String(body.id ?? '')) }
    if (route === '/packs/rename') return { status: 200, body: store.rename(String(body.id ?? ''), String(body.name ?? '')) }
    if (route === '/packs/delete') {
      const result = store.remove(String(body.id ?? ''))
      forgetEngines()
      return { status: result.ok ? 200 : 409, body: result }
    }
    if (route === '/trash/purge') return { status: 200, body: store.purgeTrash({ entry: body.entry, olderThanMs: Number(body.olderThanDays ?? 0) * 24 * 3600 * 1000 }) }
    if (route === '/migrate') {
      const { importLegacy } = await import('./lib/migrate.js')
      const result = importLegacy({ candidateId: String(body.id ?? ''), candidates: scanLegacy({ dshHome: dshHome() }), store })
      forgetEngines()
      return { status: result.ok ? 200 : 400, body: result }
    }
    if (route === '/agents/rebuild') {
      if (!engine) return { status: 400, body: { ok: false, reason: 'no-pack' } }
      return { status: 200, body: await engine.writeAgents({ file: String(body.file ?? '') || undefined }) }
    }
    if (route === '/read-fish') {
      if (!engine) return { status: 400, body: { ok: false, reason: 'no-pack' } }
      return { status: 200, body: engine.readFishEvents({ limit: body.limit }) }
    }
    if (route === '/contract' || route === '/contract/changes/decide' || route === '/contract/apply' || route === '/contract/cross-persona/confirm') {
      const args = { ...body }
      const patched = route === '/contract/changes/decide' ? { ...args, method: 'decide_persona_change' }
        : route === '/contract/apply' ? { ...args, method: 'apply_persona_change' }
          : route === '/contract/cross-persona/confirm' ? { ...args, method: 'cross_persona_confirm' }
            : args
      const result = contractCall(engine, patched)
      return { status: 200, body: result }
    }
    return null
  }

  function createPack(store, body, isSeed) {
    const text = String(body?.personaText ?? '').trim()
    if (!text) return { status: 400, body: { ok: false, error: 'empty-persona' } }
    if (text.length > MAX_PERSONA_CHARS) return { status: 413, body: { ok: false, error: 'too-large' } }
    const name = String(body?.name ?? '').trim() || '人设 ' + new Date().toISOString().slice(0, 10)
    const created = store.create({ name, personaText: text })
    if (!created.ok) return { status: 400, body: created }
    if (isSeed || body?.activate !== false) store.switch(created.id)
    forgetEngines()
    return { status: 200, body: { ok: true, id: created.id, cards: created.cards, versions: created.versions } }
  }

  // ---------------------------------------------------------------- 会话钩子

  disposers.push(
    ctx.on('session/event', (session, event) => {
      const engine = activeEngine()
      if (!engine) return
      try {
        engine.observeSessionEvent({ event, sessionId: session?.id ?? session?.sessionId })
      } catch {
        /* 采集失败不能影响会话 */
      }
    }),
  )

  // ---------------------------------------------------------------- 定时器

  const cycleInterval = Number(config.cycleMs ?? 12 * 3600 * 1000)
  if (cycleInterval > 0) {
    const timer = setInterval(() => {
      const engine = activeEngine()
      if (!engine) return
      try {
        engine.tick()
      } catch {
        /* 定时器里不抛 */
      }
    }, cycleInterval)
    timer.unref?.()
    disposers.push(() => clearInterval(timer))
  }

  const fishInterval = Number(config.fishReadIntervalMs ?? 15 * 60 * 1000)
  if (fishInterval > 0 && String(config.fishSourceFile ?? '').trim()) {
    const timer = setInterval(() => {
      const engine = activeEngine()
      if (!engine) return
      try {
        engine.readFishEvents()
      } catch {
        /* 定时器里不抛 */
      }
    }, fishInterval)
    timer.unref?.()
    disposers.push(() => clearInterval(timer))
  }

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
  // DSH_HOME 未设置时，状态目录在 ~/.dsh/fish-memory（不是 ~/fish-memory）
  const home = process.env.DSH_HOME || path.join(process.env.HOME || process.env.USERPROFILE || '.', '.dsh')
  return path.join(home, 'fish-memory')
}

function dshHome() {
  return process.env.DSH_HOME || process.env.HOME || process.env.USERPROFILE || '.'
}

export { EXTRACTOR_VERSION }
