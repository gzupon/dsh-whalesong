#!/usr/bin/env node
/**
 * 文档一致性检查：docs/01-开发文档.md 里写的数字、路径、承诺，必须和代码对得上。
 *
 * 为什么需要它：这份文档是「契约」。代码改完忘了改文档，文档就开始骗人；
 * 这个脚本让「文档骗人」变成一条会红的检查。
 *
 * 用法：node scripts/check-doc.mjs [--doc docs/01-开发文档.md]
 * 退出码：0 全过；1 有 FAIL。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(here, '..')
const argIndex = process.argv.indexOf('--doc')
const docFile = path.resolve(root, argIndex > 0 ? process.argv[argIndex + 1] : 'docs/01-开发文档.md')

const doc = fs.readFileSync(docFile, 'utf8')
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8')
const exists = (rel) => fs.existsSync(path.join(root, rel))

const results = []
function check(name, ok, detail) {
  results.push({ name, ok, detail })
}

// 1) 工具数量与名称
const index = read('index.js')
const toolNames = [...index.matchAll(/name: '(fish_[a-z_]+)'/g)].map((m) => m[1])
const uniqTools = [...new Set(toolNames)]
check('工具数量：文档说 11 个', uniqTools.length === 11, `代码里 ${uniqTools.length} 个`)
const docToolNames = [...doc.matchAll(/`(fish_[a-z_]+)`/g)].map((m) => m[1])
const missingInDoc = uniqTools.filter((name) => !docToolNames.includes(name))
check('11 个工具都在文档里出现过', missingInDoc.length === 0, missingInDoc.length ? `文档缺：${missingInDoc.join(', ')}` : '都写到了')

// 2) 页签 id 与 order
check('页签 id：fish-memory / fish-memory-system', read('client.js').includes("id: 'fish-memory'") && read('client.js').includes("id: 'fish-memory-system'"), '')
check('页签 order：49 / 50', /order: 49/.test(read('client.js')) && /order: 50/.test(read('client.js')), '')

// 3) 测试文件数与用例数（用例数取文档声明，实际执行交给 node --test）
const testFiles = fs.readdirSync(path.join(root, 'test')).filter((f) => f.endsWith('.test.mjs'))
const docTestFiles = Number((doc.match(/（(\d+) 个文件）/) || [])[1])
check(`测试文件数：文档说 ${docTestFiles || '?'} 个`, testFiles.length === docTestFiles, `实际 ${testFiles.length} 个`)
const docTestTotal = Number((doc.match(/\*\*(\d+) 例全绿\*\*/) || [])[1])
check('文档声明了用例总数', Number.isFinite(docTestTotal) && docTestTotal > 0, docTestTotal ? `${docTestTotal} 例` : '没写')

// 4) 代码地图里列的文件都存在
const mapBlock = (doc.match(/## 2\. 代码地图\n\n```\n([\s\S]*?)```/) || [])[1] || ''
const mapFiles = [...mapBlock.matchAll(/(lib\/[a-z-]+\.js|index\.js|client\.js|test\/\*\.mjs|scripts\/check-doc\.mjs)/g)].map((m) => m[1])
const missingFiles = mapFiles.filter((f) => f !== 'test/*.mjs' && !exists(f))
check('代码地图列的文件都存在', missingFiles.length === 0, missingFiles.length ? `缺：${missingFiles.join(', ')}` : `${mapFiles.length} 项都在`)
const libFiles = fs.readdirSync(path.join(root, 'lib')).filter((f) => f.endsWith('.js'))
const mapLibs = new Set(mapFiles.filter((f) => f.startsWith('lib/')))
const unlistedLibs = libFiles.filter((f) => !mapLibs.has(`lib/${f}`))
check('lib 下每个文件都在代码地图里', unlistedLibs.length === 0, unlistedLibs.length ? `没列：${unlistedLibs.join(', ')}` : `${libFiles.length} 个都列了`)

// 5) 文档承诺的写路径都在代码里
const writePaths = [
  '/seed', '/packs', '/packs/switch', '/packs/archive', '/packs/restore', '/packs/rename',
  '/packs/delete', '/trash/purge', '/migrate', '/agents/rebuild', '/read-fish', '/contract',
  '/contract/changes/decide', '/contract/apply', '/contract/cross-persona/confirm',
]
const missingRoutes = writePaths.filter((p) => !index.includes(`'${p}'`) && !index.includes(`"${p}"`))
check('文档列的写路径都在 index.js 里', missingRoutes.length === 0, missingRoutes.length ? `缺：${missingRoutes.join(', ')}` : `${writePaths.length} 条都在`)

// 6) 「自传年龄已移除」必须成立
const engine = read('lib/engine.js')
const persona = read('lib/persona.js')
check('engine 里没有 #growthAge', !engine.includes('#growthAge'), engine.includes('#growthAge') ? '还在' : '已删')
check('persona 里没有 parseGrowthAge', !persona.includes('parseGrowthAge'), persona.includes('parseGrowthAge') ? '还在' : '已删')
check('NOT_PERSONA_AGE 防护还在', persona.includes('NOT_PERSONA_AGE'), '')

// 7) 几个必须一致的常量
const ver = (index.match(/EXTRACTOR_VERSION\s*=\s*(\d+)/) || [])[1]
const docVer = (doc.match(/当前 = \*\*(\d+)\*\*/) || [])[1]
check('EXTRACTOR_VERSION 与文档一致', Boolean(ver) && ver === docVer, `代码 ${ver ?? '?'} / 文档 ${docVer ?? '?'}`)
const cycle = (index.match(/config\.cycleMs \?\? ([0-9 *]+)/) || [])[1]
const cycleHours = cycle ? eval(cycle.replace(/\s+/g, '')) / 3600000 : NaN
check('cycleMs 默认 12 小时', cycleHours === 12, `${cycleHours}h`)
check('文档写了「每 12 小时」', doc.includes('每 12 小时'), '')
const sub = read('lib/cards.js')
check('记忆基质六维与文档一致', /SUBSTRATE_DIMS = \['curiosity', 'caution', 'warmth', 'independence', 'playfulness', 'persistence'\]/.test(sub), '')

// 8) 文档里不许留过期数字
check('文档不再出现「115」例', !doc.includes('115 例'), doc.includes('115 例') ? '还有' : '')
check('文档不再出现「6 个工具」', !doc.includes('6 个工具'), doc.includes('6 个工具') ? '还有' : '')

// 输出
const width = Math.max(...results.map((r) => r.name.length))
let failed = 0
for (const r of results) {
  if (!r.ok) failed += 1
  console.log(`${r.ok ? '✓' : '✗'} ${r.name.padEnd(width)}  ${r.detail}`)
}
console.log(`\n${results.length - failed}/${results.length} 通过（文档：${path.relative(root, docFile)}）`)
process.exit(failed === 0 ? 0 : 1)
