import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const source = fs.readFileSync(path.join(ROOT, 'client.js'), 'utf8')

test('client.js：是一个合法的浏览器 bundle（语法可解析）', () => {
  assert.doesNotThrow(() => new Function(source))
})

test('client.js：注册模块 id 与页面槽位', () => {
  assert.ok(source.includes('__ModuleLoader__.load('))
  assert.ok(source.includes("id: 'dsh-whalesong'"))
  assert.ok(source.includes("ctx.slots.inject('settings.section'"))
  assert.ok(source.includes("id: 'whalesong'"))
  assert.ok(source.includes('order: 49'))
  assert.ok(source.includes("module.exports = {"))
  assert.ok(source.includes("inject: ['slots']"))
})

test('client.js：只走自家接口，不碰 document.body', () => {
  assert.ok(source.includes('API_CANDIDATES'))
  assert.ok(source.includes("'/whalesong/api'"))
  assert.ok(source.includes('api === API_REV'))
  assert.ok(source.includes("'/status'"))
  assert.ok(source.includes("'/prompt'"))
  assert.ok(source.includes("'/build'"))
  assert.ok(source.includes("'/pending'"))
  assert.ok(source.includes("'/usage'"))
  assert.ok(source.includes("'/pending/adjudicate'"))
  assert.ok(source.includes("'/retract'"))
  assert.ok(source.includes('retractSubagentRecord'))
  assert.ok(source.includes("'删除'"))
  assert.ok(source.includes('subagentExpanded'))
  assert.ok(source.includes('删除选中'))
  assert.ok(source.includes('已堆叠'))
  assert.ok(source.includes('出境授权'))
  assert.ok(source.includes('/egress'))
  assert.ok(source.includes("'/pending/settings'"))
  assert.ok(source.includes('autoDiscardStale'))
  assert.ok(source.includes('autoApprove'))
  assert.ok(source.includes('自动确认安全 create'))
  assert.ok(source.includes('fm-pending-setting'))
  assert.ok(source.includes("'/transcript/tail'"))
  assert.ok(source.includes("'/subagent/records'"))
  assert.equal(source.includes('v0.35.0'), false)
  assert.ok(source.includes('body.error || body.reason'))
  assert.ok(source.includes('verified < 1'))
  assert.ok(source.includes('待裁定'))
  assert.ok(source.includes('子代理记录'))
  assert.ok(source.includes('晋升核心'))
  assert.ok(source.includes('原文回查'))
  assert.ok(source.includes('fm-pending'))
  assert.ok(source.includes('fm-tail'))
  assert.ok(source.includes('提示段预览'))
  assert.ok(source.includes('fm-attention'))
  assert.ok(source.includes('fm-layers'))
  assert.ok(source.includes('分层 · L0–L3'))
  assert.ok(source.includes('fm-weights'))
  assert.ok(source.includes('权重 · 强化 · 遗忘'))
  assert.ok(source.includes("'details'"))
  assert.ok(source.includes('运行正常'))
  assert.equal(source.includes('document.body'), false)
})

test('client.js：API_REV 与 Host 侧同步', async () => {
  const { API_REV } = await import('../lib/api.js')
  assert.ok(source.includes('var API_REV = ' + API_REV))
})

test('package.json：声明了 client 入口与 dsh.client', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'))
  assert.equal(pkg.exports['./client'], './client.js')
  assert.equal(pkg.dsh.client.platform, 'web')
  assert.ok(pkg.files.includes('client.js'))
})
