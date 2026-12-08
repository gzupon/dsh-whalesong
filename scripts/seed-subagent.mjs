#!/usr/bin/env node
/**
 * 往子代理隔离区灌测试记录（手动用）。
 *
 * 用法：
 *   node scripts/seed-subagent-test.mjs --count 10
 *   node scripts/seed-subagent-test.mjs --state-dir <stateDir> --count 10
 *
 * 走 writeCandidate(subagent) → confirmWriteProposal，记录只进 subagent 分区；
 * 不会写 core，也不会碰 dsh-fish。
 */
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

import { FishMemory } from '../lib/engine.js'

function parseArgs(argv = process.argv.slice(2)) {
  const args = { count: 10, stateDir: '', prefix: '测试消息' }
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i]
    const next = () => { i += 1; return argv[i] }
    if (flag === '--count') args.count = Math.max(1, Math.min(50, Number(next()) || 10))
    else if (flag === '--state-dir') args.stateDir = next()
    else if (flag === '--prefix') args.prefix = next()
    else if (flag === '--help' || flag === '-h') args.help = true
    else throw new Error(`unknown flag: ${flag}`)
  }
  return args
}

function defaultStateDir() {
  const home = String(process.env.DSH_HOME ?? '').trim() || path.join(os.homedir(), '.dsh')
  return path.join(home, 'whalesong')
}

export function seedSubagentTestMessages({ stateDir = '', count = 10, prefix = '测试消息' } = {}) {
  const root = stateDir || defaultStateDir()
  const engine = new FishMemory({ stateDir: root, config: {} })
  engine.load()
  if (!engine.initialized()) {
    return { ok: false, reason: 'not_initialized', stateDir: root, hint: '先建卡，再灌测试消息' }
  }
  const stamp = Date.now().toString(36)
  const added = []
  for (let index = 1; index <= count; index += 1) {
    const text = `${prefix} ${String(index).padStart(2, '0')} · seed-${stamp}`
    const written = engine.writeCandidate({
      text,
      request: { clientKind: 'subagent' },
      modelId: 'test-seed',
      apply: true,
    })
    if (!written.ok) return { ok: false, reason: written.reason ?? 'write_failed', at: index, stateDir: root }
    const pendingId = written.pending?.id
    if (!pendingId) return { ok: false, reason: 'no_pending_id', at: index, stateDir: root }
    const confirmed = engine.confirmWriteProposal(pendingId)
    if (!confirmed.ok) return { ok: false, reason: confirmed.reason ?? 'confirm_failed', at: index, stateDir: root }
    added.push(confirmed.record?.id ?? pendingId)
  }
  return { ok: true, stateDir: root, count: added.length, ids: added }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const args = parseArgs()
  if (args.help) {
    console.log('usage: node scripts/seed-subagent-test.mjs --count 10 [--state-dir <dir>]')
    process.exit(0)
  }
  try {
    process.stdout.write(JSON.stringify(seedSubagentTestMessages(args)) + '\n')
  } catch (error) {
    process.stderr.write(JSON.stringify({ ok: false, error: String(error?.message ?? error) }) + '\n')
    process.exitCode = 1
  }
}
