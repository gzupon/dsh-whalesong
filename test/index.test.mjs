/**
 * index.js —— Host 装配层。
 * 用假 ctx 收集注册物：11 个工具、提示段、会话钩子、HTTP 路由。
 * 注意：本文件顶层的 import 是「装配入口能不能加载」的第一个断言；
 * 如果 lib 的导出和 index 的 import 对不上，这里会给出明确失败，而不是静默跳过。
 */
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

let host = null
let importError = null
try {
  host = await import('../index.js')
} catch (error) {
  importError = error
}
const canLoad = typeof host?.apply === 'function'

const dirs = []
function tmp(prefix = 'fish-index-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  dirs.push(dir)
  return dir
}
test.after(() => {
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true })
})

function fakeCtx() {
  const tools = new Map()
  const sections = []
  const routes = []
  const listeners = []
  const effects = []
  const ctx = {
    tools: {
      register(definition) {
        tools.set(definition.name, definition)
        return () => tools.delete(definition.name)
      },
    },
    systemPrompt: {
      section(section) {
        sections.push(section)
        return () => {}
      },
    },
    inject(names, callback) {
      if (!names.includes('webServer')) return
      callback({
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
    effect(fn) {
      effects.push(fn)
      return () => {}
    },
  }
  return { ctx, tools, sections, routes, listeners, effects }
}

/** 最小 IncomingMessage / ServerResponse：够 handleHttp 跑完即可。 */
function callRoute(route, options = {}) {
  const target = new URL(options.url ?? 'http://127.0.0.1/fish/api/status')
  const method = options.method ?? 'GET'
  return new Promise((resolve, reject) => {
    const req = new EventEmitter()
    req.method = method
    req.url = `${target.pathname}${target.search}`
    req.headers = { host: target.host, ...(options.headers ?? {}) }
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
        resolve({ status: this.status, headers: this.headers, json })
      },
    }
    const pending = route.handler(req, res)
    if (pending && typeof pending.then === 'function') pending.catch(reject)
    setImmediate(() => {
      if (options.body !== undefined) req.emit('data', Buffer.from(options.body))
      req.emit('end')
    })
  })
}

test('index.js：能被 import，导出 name / inject / apply', () => {
  assert.equal(importError, null, `index.js 加载失败：${importError?.message}`)
  assert.equal(host.name, 'dsh-fish-memory')
  assert.deepEqual(host.inject, ['tools', 'systemPrompt'])
  assert.equal(typeof host.apply, 'function')
})

test('装配：11 个工具都有对象根 schema 和文本渲染', { skip: !canLoad }, () => {
  const { ctx, tools } = fakeCtx()
  const dispose = host.apply(ctx, { stateDir: tmp(), cycleMs: 0 })
  assert.equal(typeof dispose, 'function')
  const expected = [
    'fish_status',
    'fish_verify',
    'fish_recall',
    'fish_brief',
    'fish_cycle',
    'fish_revise',
    'fish_verbatim',
    'fish_hot',
    'fish_audit',
    'fish_read_fish',
    'fish_contract',
  ]
  assert.deepEqual([...tools.keys()].sort(), [...expected].sort())
  for (const [name, definition] of tools) {
    assert.equal(definition.parameters?.type, 'object', `${name} 的参数根应该是 object`)
    assert.ok(Array.isArray(definition.parameters.required), `${name} 的 required 应是数组`)
    assert.equal(typeof definition.execute, 'function', `${name} 缺少 execute`)
    assert.equal(typeof definition.output?.render, 'function', `${name} 缺少 render`)
    const rendered = definition.output.render({}, { ok: true })
    assert.equal(rendered[0].type, 'text')
    assert.ok(rendered[0].text.includes('ok'))
  }
  assert.deepEqual(tools.get('fish_revise').parameters.required, ['text', 'evidence'])
  assert.deepEqual(tools.get('fish_contract').parameters.required, ['method'])
  dispose()
})

test('装配：提示段、会话钩子、HTTP 前缀路由都注册了', { skip: !canLoad }, () => {
  const { ctx, sections, listeners, routes } = fakeCtx()
  const dispose = host.apply(ctx, { stateDir: tmp(), cycleMs: 0 })
  assert.equal(sections.length, 1)
  assert.equal(sections[0].name, 'fish-memory')
  assert.equal(sections[0].order, 20)
  // 宿主 systemPrompt.section() 只读 `text`（DSH >=0.2.2-rc.5）。写成 `get` 会让
  // text 变成 undefined，宿主渲染提示词时 text.indexOf("{{") 直接抛 TypeError，
  // 整轮对话起不来（2026-11-30 线上事故）。这里把契约钉死。
  assert.equal(sections[0].get, undefined, '宿主不认 get，字段名必须是 text')
  assert.equal(typeof sections[0].text, 'function', '提示段必须挂在 text 上')
  const emptyText = sections[0].text()
  assert.equal(typeof emptyText, 'string', '提示段必须返回字符串，undefined 会让宿主渲染崩溃')
  assert.equal(emptyText, '', '没有当前包时提示段应为空')

  assert.ok(listeners.some((listener) => listener.event === 'session/event'))
  assert.equal(routes.length, 1)
  assert.equal(routes[0].kind, 'prefix')
  assert.equal(routes[0].path, '/fish/api')
  assert.equal(typeof routes[0].handler, 'function')
  dispose()
})

test('HTTP：只读方法之外 405、跨源 403、坏 JSON 400、未知路由 404', { skip: !canLoad }, () => {
  const { ctx, routes } = fakeCtx()
  const dispose = host.apply(ctx, { stateDir: tmp(), cycleMs: 0 })
  const route = routes[0]

  return (async () => {
    const methodNotAllowed = await callRoute(route, { method: 'PUT' })
    assert.equal(methodNotAllowed.status, 405)
    assert.equal(methodNotAllowed.json.error, 'read-only')
    assert.equal(methodNotAllowed.headers.allow, 'GET, HEAD')

    const crossOrigin = await callRoute(route, {
      method: 'POST',
      url: 'http://127.0.0.1/fish/api/contract',
      headers: { origin: 'http://evil.example' },
      body: '{}',
    })
    assert.equal(crossOrigin.status, 403)
    assert.equal(crossOrigin.json.error, 'cross-origin')

    const badJson = await callRoute(route, {
      method: 'POST',
      url: 'http://127.0.0.1/fish/api/contract',
      body: 'not json',
    })
    assert.equal(badJson.status, 400)
    assert.equal(badJson.json.error, 'bad-json')

    const unknownRead = await callRoute(route, { url: 'http://127.0.0.1/fish/api/nope' })
    assert.equal(unknownRead.status, 404)
    assert.equal(unknownRead.json.error, 'not-found')

    const status = await callRoute(route, { url: 'http://127.0.0.1/fish/api/status' })
    assert.equal(status.status, 200)
    assert.equal(status.json.ok, true)
    assert.equal(status.json.initialized, false)
    assert.deepEqual(status.json.packs, [])
    dispose()
  })()
})
