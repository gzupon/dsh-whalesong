/**
 * client.js —— 客户端两个页签的静态断言。
 * client 是 DSH 的浏览器端 bundle（依赖 Cordis slots / React 注入），
 * 单元测试没法真的渲染它，所以这里只钉死「注册点还在、名字没被改掉」。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const source = fs.readFileSync(path.join(here, '..', 'client.js'), 'utf8')

test('client.js：dsh 客户端插件注册两个 settings.section 页签', () => {
  assert.ok(source.includes("name: 'fish-memory-page'"))
  assert.ok(source.includes("inject: ['slots']"))
  assert.ok(source.includes('apply: apply'))

  assert.equal(source.split('ctx.slots.register(\n').length - 1, 2, '应正好两处真实注册')
  assert.ok(source.includes("ctx.slots.inject('settings.section'"))
  assert.ok(source.includes("id: 'fish-memory'"))
  assert.ok(source.includes("id: 'fish-memory-system'"))
  assert.ok(source.includes("name: 'settings.section'"))
  assert.ok(source.includes('order: 49'))
  assert.ok(source.includes('order: 50'))
  assert.ok(source.includes('鱼的记忆'))
  assert.ok(source.includes('鱼的记忆 · 记忆系统'))
})
