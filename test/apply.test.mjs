import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { apply } from '../index.js'

const SAMPLE = `# 我是谁
我叫阿蓝，23 岁，研究生。
## 底色
- 有主见，不讨好。
## 说话
一句话二十个字上下，少用感叹号。
## 边界
底线是不替人撒谎。
`

/** 最小 ctx：只实现插件真正用到的那几个面。 */
function fakeCtx() {
  const tools = new Map()
  const sections = []
  const routes = []
  const listeners = []
  const ctx = {
    tools: {
      register(definition) {
        if (tools.has(definition.name)) throw new Error(`重复注册 ${definition.name}`)
        tools.set(definition.name, definition)
        return () => tools.delete(definition.name)
      },
    },
    systemPrompt: {
      section(section) {
        sections.push(section)
        return () => {
          const index = sections.indexOf(section)
          if (index >= 0) sections.splice(index, 1)
        }
      },
    },
    inject(names, callback) {
      if (!names.includes('webServer')) return
      callback({
        effect(fn) {
          fn()
        },
        webServer: {
          register(route) {
            routes.push(route)
            return () => {}
          },
        },
      })
    },
    on(event, handler) {
      listeners.push({ event, handler })
      return () => {}
    },
    logger: { warn() {}, info() {}, error() {} },
  }
  return { ctx, tools, sections, routes, listeners }
}

/** 状态根 → 当前人设包目录（多包之后事件/卡片都在包里）。 */
function activePackDir(root) {
  const pointer = JSON.parse(fs.readFileSync(path.join(root, 'active.json'), 'utf8'))
  return path.join(root, 'packs', pointer.activePackId)
}
function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fish-apply-'))
  const { ctx, tools, sections, routes, listeners } = fakeCtx()
  const dispose = apply(ctx, { stateDir: dir, cycleMs: 0, personaSeed: SAMPLE })
  return { dir, ctx, tools, sections, routes, listeners, dispose }
}

/**
 * 驱动 handler 路由：造一个最小的 IncomingMessage / ServerResponse。
 * 注意：不能用 resource 那条路——HTTP 层的 resource 只接 GET/HEAD。
 */
function callRoute(route, options = {}) {
  const method = options.method ?? 'GET'
  const target = new URL(options.url ?? 'http://127.0.0.1/fish/api/status')
  return new Promise((resolve, reject) => {
    const req = new EventEmitter()
    req.method = method
    req.url = `${target.pathname}${target.search}`
    req.headers = { host: '127.0.0.1:57336', ...(options.headers ?? {}) }
    req.destroy = () => {}
    const res = {
      status: 0,
      headers: {},
      body: '',
      writeHead(status, headers) {
        this.status = status
        this.headers = headers ?? {}
      },
      end(chunk) {
        this.body = chunk === undefined ? '' : String(chunk)
        let json = null
        try {
          json = JSON.parse(this.body)
        } catch {
          json = null
        }
        resolve({ status: this.status, headers: this.headers, body: this.body, json })
      },
    }
    const pending = route.handler(req, res)
    if (pending && typeof pending.then === 'function') {
      pending.catch((error) => reject(error))
    }
    setImmediate(() => {
      if (options.body !== undefined) req.emit('data', Buffer.from(options.body))
      req.emit('end')
    })
  })
}

function readStatus(route) {
  return callRoute(route, { url: 'http://127.0.0.1/fish/api/status' })
}

function postSeed(route, body, headers = {}) {
  return callRoute(route, {
    method: 'POST',
    url: 'http://127.0.0.1/fish/api/seed',
    headers: { 'content-type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  })
}

function seedOnly() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fish-seed-'))
  const { ctx, tools, sections, routes, listeners } = fakeCtx()
  // 不给 personaSeed：保持「未初始化」，让页面走一次性入口。
  const dispose = apply(ctx, { stateDir: dir, cycleMs: 0 })
  return { dir, tools, routes, listeners, dispose }
}

test('装配：十一个工具 + 一个提示段 + 一条路由', () => {
  const { tools, sections, routes, dispose } = setup()
  const names = Array.from(tools.keys()).sort()
  assert.deepEqual(names, [
    'fish_audit',
    'fish_brief',
    'fish_contract',
    'fish_cycle',
    'fish_hot',
    'fish_read_fish',
    'fish_recall',
    'fish_revise',
    'fish_status',
    'fish_verbatim',
    'fish_verify',
  ])
  assert.equal(sections.length, 1)
  assert.equal(sections[0].name, 'fish-memory-core')
  assert.equal(routes.length, 1)
  assert.equal(routes[0].path, '/fish/api')
  assert.equal(typeof sections[0].text, 'function')
  dispose()
})

test('HTTP：契约接口（无包时也不 404）', async () => {
  const { routes, dispose } = setup()
  const status = await callRoute(routes[0], { url: 'http://127.0.0.1/fish/api/contract/status' })
  assert.equal(status.status, 200)

  const call = await callRoute(routes[0], {
    method: 'POST',
    url: 'http://127.0.0.1/fish/api/contract',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ method: 'recall', query: '随便' }),
  })
  assert.equal(call.status, 200)
  assert.equal(typeof call.json, 'object')

  const bad = await callRoute(routes[0], {
    method: 'POST',
    url: 'http://127.0.0.1/fish/api/contract',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ method: '不存在的' }),
  })
  assert.equal(bad.status, 200)
  assert.equal(bad.json.ok, false)
  dispose()
})

test('工具 schema 是裸 JSON Schema（对象根 + required 数组）', () => {
  const { tools } = setup()
  for (const definition of tools.values()) {
    assert.equal(definition.parameters.type, 'object')
    assert.equal(definition.parameters.additionalProperties, false)
    assert.ok(Array.isArray(definition.parameters.required) || definition.parameters.required === undefined)
    for (const value of Object.values(definition.parameters.properties ?? {})) {
      assert.equal(value.required, undefined, `${definition.name} 的属性里不该塞 required: true`)
    }
    assert.equal(typeof definition.output.render, 'function')
    assert.ok(definition.output.schema)
  }
})

test('HTTP：GET 状态 200，内容只读并带版本', async () => {
  const { routes, dispose } = setup()
  const response = await callRoute(routes[0], { url: 'http://127.0.0.1/fish/api/status' })
  assert.equal(response.status, 200)
  const body = await response.json
  assert.equal(body.mode, 'read-only')
  assert.equal(body.initialized, true)
  assert.equal(body.cards.memory.version, 1)
  dispose()
})

test('HTTP：写方法一律 405，没有写入接口', async () => {
  const { routes, dispose } = setup()
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
    const response = await callRoute(routes[0], { url: 'http://127.0.0.1/fish/api/status', method })
    assert.equal(response.status, 405, `${method} 应该被拒`)
    const body = await response.json
    assert.equal(body.error, 'read-only')
  }
  dispose()
})

test('HTTP：卡片清单与单版读取', async () => {
  const { routes, dispose } = setup()
  const list = await (await callRoute(routes[0], { url: 'http://127.0.0.1/fish/api/cards' })).json
  assert.ok(Array.isArray(list.kinds))
  assert.equal(list.kinds.length, 3)
  const one = await (await callRoute(routes[0], { url: 'http://127.0.0.1/fish/api/cards?kind=memory' })).json
  assert.equal(one.kind, 'memory')
  assert.equal(one.versions.length, 1)
  const card = await (await callRoute(routes[0], { url: 'http://127.0.0.1/fish/api/card?kind=memory&version=1' })).json
  assert.equal(card.kind, 'memory')
  const missing = await callRoute(routes[0], { url: 'http://127.0.0.1/fish/api/card?kind=memory&version=9' })
  assert.equal(missing.status, 404)
  dispose()
})

test('工具写入：没有记忆角色身份就拒绝', async () => {
  const { tools, dispose } = setup()
  const revise = tools.get('fish_revise')
  const result = await revise.execute({ text: '我记下了。', evidence: [] }, undefined)
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'role-required')
  dispose()
})

/** 真实契约里的 session/event 形状（cordis Inspect 查到的 SessionEvent）。 */
function userEvent(text, extra = {}) {
  return {
    type: 'user/message',
    seq: 1,
    time: Date.now(),
    data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] },
    surfaceOp: 'append',
    ...extra,
  }
}

test('整条链走通：会话事件 → fish_cycle → fish_brief → fish_revise', async () => {
  const { tools, listeners, dispose } = setup()
  const agent = { id: 'session-1' }
  const run = (name, args) => tools.get(name).execute(args, { agent })

  assert.equal(listeners[0].event, 'session/event')
  listeners[0].handler({}, userEvent('今天把最后一版改完了，有点舍不得。'))

  const cycle = await run('fish_cycle', { force: true })
  assert.equal(cycle.evaluated.decision, 'accept')

  const brief = await run('fish_brief', {})
  assert.ok(brief.brief.memories.length > 0)
  const evidence = [brief.brief.memories[0].id]

  const revised = await run('fish_revise', { text: '我改完最后一版，居然有点舍不得。', evidence })
  assert.equal(revised.ok, true)
  assert.equal(revised.versions.memory, 2)

  const status = await run('fish_status', {})
  assert.equal(status.cards.memory.version, 2)
  assert.equal(status.cycle.cycles, 1)

  const verify = await run('fish_verify', {})
  assert.equal(verify.ok, true)
  dispose()
})

test('事件提取：只收 user/message，工具/助手/框架注入一律不收', async () => {
  const { dir, tools, listeners, dispose } = setup()
  const handler = listeners[0].handler
  const count = async () => (await tools.get('fish_status').execute({}, { agent: { id: 's' } })).events.total

  handler({}, userEvent('这句是人说的'))
  assert.equal(await count(), 1)

  // 助手消息、工具结果不收
  handler({}, { type: 'assistant/message', seq: 2, time: 1, data: { message: { role: 'assistant', content: [{ type: 'text', text: '我' }] } } })
  handler({}, { type: 'tool/result', seq: 3, time: 1, data: { message: { role: 'tool', content: [] } } })
  assert.equal(await count(), 1)

  // 框架注入的伪用户消息不收
  handler({}, userEvent('<goal_round>\nObjective: 继续干\n</goal_round>'))
  handler({}, userEvent('The information below describes your current session:\nCurrent working directory: C:\\x'))
  assert.equal(await count(), 1)

  // ignorable 的不要
  handler({}, userEvent('ignorable 的', { ignorable: true }))
  assert.equal(await count(), 1)

  // 纯字符串 content 也认
  handler({}, { type: 'user/message', seq: 9, time: 1, data: { role: 'user', content: '这句也是人说的' } })
  assert.equal(await count(), 2)

  // 真人消息后面跟框架时间戳尾巴：只截尾巴，不丢人话
  handler({}, userEvent('这句是人说的\n\nTime sampled while preparing turn 3, step 1: 2026-11-28T23:02:18-05:00'))
  assert.equal(await count(), 3)
  const rows = fs
    .readFileSync(path.join(activePackDir(dir), 'events.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
  assert.equal(rows[rows.length - 1].text, '这句是人说的')

  // 空内容不要
  handler({}, userEvent('   '))
  assert.equal(await count(), 3)

  dispose()
})

test('一次性人设入口：未建卡时能用，建完永久 409', async () => {
  const { routes, dispose } = seedOnly()
  const before = await (await callRoute(routes[0], { url: 'http://127.0.0.1/fish/api/status' })).json
  assert.equal(before.initialized, false)
  assert.equal(before.canSeed, true)

  const empty = await postSeed(routes[0], { personaText: '   ' })
  assert.equal(empty.status, 400)
  assert.equal((await empty.json).error, 'empty-persona')

  const bad = await postSeed(routes[0], '{not json')
  assert.equal(bad.status, 400)
  assert.equal((await bad.json).error, 'bad-json')

  const foreign = await postSeed(routes[0], { personaText: SAMPLE }, { origin: 'https://evil.example' })
  assert.equal(foreign.status, 403)
  assert.equal(foreign.json.error, 'cross-origin')

  const ok = await postSeed(routes[0], { personaText: SAMPLE })
  assert.equal(ok.status, 200)
  const result = await ok.json
  assert.equal(result.ok, true)
  assert.equal(result.cards.memory.version, 1)

  const after = await (await callRoute(routes[0], { url: 'http://127.0.0.1/fish/api/status' })).json
  assert.equal(after.initialized, true)
  assert.equal(after.canSeed, false)

  const again = await postSeed(routes[0], { personaText: SAMPLE })
  assert.equal(again.status, 409)
  assert.equal((await again.json).error, 'already-seeded')

  dispose()
})

test('一次性人设入口：GET 方法 405 且 Allow 只有 POST', async () => {
  const { routes, dispose } = seedOnly()
  const response = await callRoute(routes[0], { url: 'http://127.0.0.1/fish/api/seed' })
  assert.equal(response.status, 405)
  assert.equal(response.headers.allow, 'POST')
  dispose()
})

test('一次性人设入口：建完立刻能用工具读到卡片与审计', async () => {
  const { routes, tools, dispose } = seedOnly()
  await postSeed(routes[0], { personaText: SAMPLE })
  const status = await tools.get('fish_status').execute({}, { agent: { id: 's' } })
  assert.equal(status.initialized, true)
  assert.ok(status.persona.summary.includes('阿蓝'))
  assert.ok(status.audit.some((row) => row.action === 'bootstrap'))
  assert.equal(status.verified, true)
  dispose()
})




const SAMPLE_B = '# 我是谁\n我叫阿蓝二号，30 岁，上班族。\n## 底色\n- 话少。\n## 边界\n不掺和别人的事。\n'

async function createPack(route, body) {
  return callRoute(route, {
    method: 'POST',
    url: 'http://127.0.0.1/fish/api/packs',
    headers: { 'content-type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  })
}

test('人设包：新建第二套并切换，状态与注入跟着走', async () => {
  const { routes, dispose } = setup()
  const before = (await callRoute(routes[0], { url: 'http://127.0.0.1/fish/api/packs' })).json
  assert.equal(before.total, 1)
  const firstId = before.packs[0].id

  const created = await createPack(routes[0], { name: '第二套', personaText: SAMPLE_B })
  assert.equal(created.status, 200)
  assert.equal(created.json.packs.total, 2)
  const secondId = created.json.pack.id

  const active = await readStatus(routes[0])
  assert.equal(active.json.pack.id, secondId, '新建默认切过去')
  assert.ok(active.json.persona.summary.includes('阿蓝二号'))

  const switched = await callRoute(routes[0], {
    method: 'POST',
    url: 'http://127.0.0.1/fish/api/packs/switch',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: firstId }),
  })
  assert.equal(switched.status, 200)
  const back = await readStatus(routes[0])
  assert.equal(back.json.pack.id, firstId)
  assert.ok(back.json.persona.summary.includes('阿蓝'))
  assert.ok(!back.json.persona.summary.includes('阿蓝二号'), '切回去不该还看到第二套')

  dispose()
})

test('人设包：当前包不许废弃/删除，闲置的可以', async () => {
  const { routes, dispose } = setup()
  const first = (await callRoute(routes[0], { url: 'http://127.0.0.1/fish/api/packs' })).json.packs[0].id
  const created = await createPack(routes[0], { name: '第二套', personaText: SAMPLE_B })
  const activeId = created.json.pack.id

  const blockArchive = await callRoute(routes[0], {
    method: 'POST',
    url: 'http://127.0.0.1/fish/api/packs/archive',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: activeId }),
  })
  assert.equal(blockArchive.status, 409)
  assert.equal(blockArchive.json.reason, 'is-active')

  const blockDelete = await callRoute(routes[0], {
    method: 'POST',
    url: 'http://127.0.0.1/fish/api/packs/delete',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: activeId }),
  })
  assert.equal(blockDelete.status, 409)

  const archived = await callRoute(routes[0], {
    method: 'POST',
    url: 'http://127.0.0.1/fish/api/packs/archive',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: first }),
  })
  assert.equal(archived.status, 200)
  assert.equal(archived.json.packs.archived, 1)

  const restored = await callRoute(routes[0], {
    method: 'POST',
    url: 'http://127.0.0.1/fish/api/packs/restore',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: first }),
  })
  assert.equal(restored.status, 200)
  assert.equal(restored.json.packs.archived, 0)

  const removed = await callRoute(routes[0], {
    method: 'POST',
    url: 'http://127.0.0.1/fish/api/packs/delete',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: first }),
  })
  assert.equal(removed.status, 200)
  assert.equal(removed.json.packs.total, 1)

  dispose()
})

test('人设包：写路径的 GET 只有 /packs 能读，其余 405；跨源 403', async () => {
  const { routes, dispose } = setup()
  const listOk = await callRoute(routes[0], { url: 'http://127.0.0.1/fish/api/packs' })
  assert.equal(listOk.status, 200)

  const seedGet = await callRoute(routes[0], { url: 'http://127.0.0.1/fish/api/seed' })
  assert.equal(seedGet.status, 405)

  const switchGet = await callRoute(routes[0], { url: 'http://127.0.0.1/fish/api/packs/switch' })
  assert.equal(switchGet.status, 405)

  const foreign = await callRoute(routes[0], {
    method: 'POST',
    url: 'http://127.0.0.1/fish/api/packs',
    headers: { 'content-type': 'application/json', origin: 'https://evil.example' },
    body: JSON.stringify({ personaText: SAMPLE_B }),
  })
  assert.equal(foreign.status, 403)
  assert.equal(foreign.json.error, 'cross-origin')
  dispose()
})

test('回收站：GET 清单空、坏条目 400、清空 200', async () => {
  const { routes, dispose } = setup()
  const trash = await callRoute(routes[0], { url: 'http://127.0.0.1/fish/api/trash' })
  assert.equal(trash.status, 200)
  assert.equal(trash.json.count, 0)

  const bad = await callRoute(routes[0], {
    method: 'POST',
    url: 'http://127.0.0.1/fish/api/trash/purge',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ entry: '../x' }),
  })
  assert.equal(bad.status, 400)
  assert.equal(bad.json.reason, 'bad-entry')

  const empty = await callRoute(routes[0], {
    method: 'POST',
    url: 'http://127.0.0.1/fish/api/trash/purge',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  })
  assert.equal(empty.status, 200)
  assert.equal(empty.json.removed, 0)
  dispose()
})

test('旧数据迁移：扫描 → 导入成新包 → 未知 id 404 → 不可导入 400', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fish-home-api-'))
  const port = path.join(home, 'surfcore-port')
  fs.mkdirSync(path.join(port, 'memory'), { recursive: true })
  fs.writeFileSync(path.join(port, 'persona.md'), '# 角色卡：小鲸鱼\n你是一只住在码头的小鲸鱼。\n')
  fs.writeFileSync(
    path.join(port, 'memory', 'memory-card.json'),
    JSON.stringify({ records: [{ id: 'm1', title: '码头', text: '海鸥去码头整点薯条', importance: 90, createdAt: '2026-11-20T00:00:00.000Z' }] }),
  )
  const selfDir = path.join(home, 'self')
  fs.mkdirSync(selfDir, { recursive: true })
  fs.writeFileSync(path.join(selfDir, 'self.db'), Buffer.from('sqlite-ish'))

  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  const { routes, dispose } = setup()
  try {
    const scan = await callRoute(routes[0], { url: 'http://127.0.0.1/fish/api/migrate/scan' })
    assert.equal(scan.status, 200)
    assert.equal(scan.json.candidates.length, 2)
    const portCandidate = scan.json.candidates.find((item) => item.id === 'surfcore-port')
    assert.equal(portCandidate.importable, true)
    assert.equal(portCandidate.memoryCount, 1)
    const selfCandidate = scan.json.candidates.find((item) => item.id === 'self-core')
    assert.equal(selfCandidate.importable, false)

    const unknown = await callRoute(routes[0], {
      method: 'POST',
      url: 'http://127.0.0.1/fish/api/migrate',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: '不存在' }),
    })
    assert.equal(unknown.status, 404)

    const refuse = await callRoute(routes[0], {
      method: 'POST',
      url: 'http://127.0.0.1/fish/api/migrate',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'self-core' }),
    })
    assert.equal(refuse.status, 400)
    assert.equal(refuse.json.error, 'not-importable')

    const imported = await callRoute(routes[0], {
      method: 'POST',
      url: 'http://127.0.0.1/fish/api/migrate',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'surfcore-port' }),
    })
    assert.equal(imported.status, 200)
    assert.equal(imported.json.ok, true)
    assert.equal(imported.json.imported, 1)
    assert.equal(imported.json.packs.total, 2, '原来是 1 套，导入后 2 套')

    const active = await readStatus(routes[0])
    assert.ok(active.json.pack.name.includes('小鲸鱼'), '导入后应切到新包')
    assert.equal(active.json.verified, true)
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    dispose()
  }
})

