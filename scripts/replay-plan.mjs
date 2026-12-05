#!/usr/bin/env node
/**
 * 鲸歌 · 计划回放评估（v4.3 §19「属性测试/性能回放」）
 *
 * 对同一个状态目录重复 project，验证：
 *   1. 同输入同 planId、同 injectedText（createdAt/expiresAt 可以不同）；
 *   2. 多轮耗时；
 *   3. 计划状态与层用量可打印。
 *
 * 用法：
 *   node scripts/replay-plan.mjs <stateDir> [--task "…"] [--runs 5] [--model qwen-max]
 *
 * 退出码：0 = 全部一致；1 = 有计划不一致或失败；2 = 参数错误。
 */
import path from 'node:path'
import { FishMemory } from '../lib/engine.js'

function parseArgs(argv) {
  const args = { stateDir: '', task: '', runs: 5, model: null }
  const rest = []
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]
    if (token === '--task') args.task = String(argv[index + 1] ?? '')
    else if (token === '--runs') args.runs = Math.max(1, Math.min(100, Number(argv[index + 1]) || 5))
    else if (token === '--model') args.model = String(argv[index + 1] ?? '')
    else rest.push(token)
  }
  args.stateDir = rest[0] ?? ''
  return args
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (!args.stateDir) {
    process.stderr.write('用法: node scripts/replay-plan.mjs <stateDir> [--task "…"] [--runs 5] [--model id]\n')
    process.exitCode = 2
    return
  }
  const stateDir = path.resolve(args.stateDir)
  const plans = []
  const startedAt = Date.now()
  for (let run = 0; run < args.runs; run += 1) {
    const engine = new FishMemory({ stateDir, config: {} })
    const result = engine.project({ taskText: args.task, model: args.model || null })
    if (!result || result.ok === false) {
      process.stderr.write(`第 ${run + 1} 轮失败: ${JSON.stringify(result?.reasonCodes ?? result?.reason ?? 'unknown')}\n`)
      process.exitCode = 1
      return
    }
    plans.push(result)
    process.stdout.write(
      `run ${run + 1}: planId=${String(result.planId).slice(0, 19)} status=${result.status} ` +
        `tokens=${result.plan?.budget?.effectiveTokens ?? '-'} chars=${String(result.text ?? '').length}\n`,
    )
  }
  const elapsed = Date.now() - startedAt
  const ids = new Set(plans.map((row) => row.planId))
  const texts = new Set(plans.map((row) => row.text))
  const ok = ids.size === 1 && texts.size === 1
  process.stdout.write(
    `\n${args.runs} 轮 / ${elapsed}ms（平均 ${Math.round(elapsed / args.runs)}ms）\n` +
      `planId 唯一数: ${ids.size}；injectedText 唯一数: ${texts.size} → ${ok ? 'PASS' : 'FAIL'}\n`,
  )
  if (!ok) process.exitCode = 1
}

main().catch((error) => {
  process.stderr.write(String(error?.stack ?? error) + '\n')
  process.exitCode = 1
})
