/**
 * 文档 1 §10 第 10 条：六个接口的演示脚本。
 *
 * 独立运行，不需要 DSH：
 *   node demo/call-contract.mjs
 *
 * 它在一个临时目录里建一个最小人格包，然后依次调用：
 *   append_event → submit_cognition → trace → recall
 *   → request_persona_change → seal → recall（确认藏了） → trace（确认还在） → restore
 * 最后校验审计 hash 链，打印摘要，退出码 0 = 全通。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { FishMemory } from '../lib/engine.js'

const SAMPLE = `# 岚岚
我叫岚岚，21 岁，大学生。
## 自传
自传年龄：第 1 岁
`

let failures = 0
function step(title, payload) {
  console.log(`\n=== ${title} ===`)
  console.log(JSON.stringify(payload, null, 2))
}
function check(name, condition) {
  if (condition) {
    console.log(`  ✓ ${name}`)
  } else {
    failures += 1
    console.log(`  ✗ ${name}`)
  }
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fish-contract-demo-'))
try {
  const engine = new FishMemory({ stateDir: dir, config: { personaSeed: SAMPLE, cycleMs: 0 } })
  engine.bootstrap()
  const contract = engine.contract
  console.log(`人格包：${contract.packId}   状态目录：${dir}`)

  // 1. append_event
  const appended = contract.appendEvent({
    content: '2026-11-29 和老板讨论记忆分层，他说别把上下文塞满。',
    source: 'user',
    sessionId: 'demo-session',
  })
  step('1. append_event', appended)
  check('写入成功且带 content_hash', appended.ok && /^[0-9a-f]{64}$/.test(appended.record.content_hash))

  // 2. submit_cognition（有来源）
  const cognition = contract.submitCognition({
    kind: 'judgment',
    content: '老板更在意「上下文别塞满」，而不是记住更多。',
    sourceEventIds: [appended.record.id],
    confidence: 0.65,
  })
  step('2. submit_cognition', cognition)
  check('认知带来源、状态 active', cognition.ok && cognition.record.status === 'active')

  // 3. trace
  const traced = contract.trace({ id: cognition.record.id })
  step('3. trace', traced)
  check('能回到原始事件且 hash 自洽', traced.ok && traced.reachable_to_origin && traced.record.content_hash_ok)

  // 4. recall
  const recalled = contract.recall({ query: '上下文 记忆分层', limit: 5 })
  step('4. recall', recalled)
  check('检索带配额与证据', recalled.ok && recalled.quota_limit > 0 && Array.isArray(recalled.evidence))

  // 5. request_persona_change
  const requested = contract.requestPersonaChange({
    target: 'persona',
    change: { 边界: '不再主动追问私事' },
    reason: '被纠正过两次',
    evidence: [appended.record.id],
  })
  step('5. request_persona_change', requested)
  check('只登记不执行', requested.ok && requested.applied === false)

  // 6. seal → recall 不返回 → trace 仍可读
  const sealed = contract.seal({ id: appended.record.id, reason: '这条先别主动提' })
  step('6. seal', sealed)
  const afterSeal = contract.recall({ query: '上下文 记忆分层', limit: 5 })
  check('封存后日常检索不再返回', afterSeal.evidence.every((row) => row.id !== appended.record.id))
  const stillTraceable = contract.trace({ id: appended.record.id })
  check('但 trace 仍然找得到', stillTraceable.ok)

  // 7. restore
  const restored = contract.restore({ id: appended.record.id, reason: '还是能提' })
  step('7. restore', restored)
  check('恢复后状态 active', restored.ok && restored.status === 'active')

  // 8. 审计 hash 链（两套日志都要成链）
  const logChain = engine.audit.verifyChain()
  const fileChain = engine.auditChain()
  step('8. 审计 hash 链', { 'AUDIT.log': logChain, 'audit.jsonl': fileChain })
  check('AUDIT.log 成链', logChain.ok === true)
  check('audit.jsonl 成链且有内容', fileChain.ok === true && fileChain.chained > 0)

  const status = engine.status()
  console.log(
    `\n摘要：audit.jsonl ${fileChain.chained} 条成链（遗留 ${fileChain.legacy}）、AUDIT.log ${logChain.chained} 条，卡片 verified=${status.verified}`,
  )
} finally {
  try {
    fs.rmSync(dir, { recursive: true, force: true })
  } catch {
    /* 清理失败不影响结果 */
  }
}

if (failures > 0) {
  console.log(`\n✗ ${failures} 项没通过`)
  process.exit(1)
}
console.log('\n✓ 六个接口全部演示通过')
