#!/usr/bin/env node
/**
 * 鲸歌 · 多会话共享工作台 CLI（v4.5 S25）
 *
 * 用法（在 fish-memory 根目录或任意目录）：
 *   node scripts/workboard.mjs read
 *   node scripts/workboard.mjs claim --title "协议收口" --files lib/protocol.js,test/api.test.mjs
 *   node scripts/workboard.mjs release --id wb-xxxx --status done
 *   node scripts/workboard.mjs bump --to 0.77.0
 *   node scripts/workboard.mjs bump --to 0.77.1 --force --reason "hotfix"
 *
 * bump 默认要求当前 owner 有 active claim；绕过必须给 reason。
 * owner 默认取 DSH_SESSION_ID；也可 --owner 显式指定。
 */
import path from 'node:path'
import os from 'node:os'
import { fileURLToPath } from 'node:url'

import { boardStatus, bumpVersion, claimTask, defaultBoardPath, releaseTask } from '../lib/workboard.js'
import { recordPushEvent } from '../lib/push.js'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function parseArgs(argv) {
  const out = {}
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (!arg.startsWith('--')) continue
    const key = arg.slice(2)
    const next = argv[index + 1]
    if (next != null && !next.startsWith('--')) {
      out[key] = next
      index += 1
    } else {
      out[key] = true
    }
  }
  return out
}

const [command = 'read', ...rest] = process.argv.slice(2)
const args = parseArgs(rest)
const file = args.file ? String(args.file) : defaultBoardPath(repoRoot)
const owner = args.owner ? String(args.owner) : (process.env.DSH_SESSION_ID || 'unknown')
const files = args.files == null
  ? []
  : String(args.files).split(',').map((row) => row.trim()).filter(Boolean)

let result
switch (command) {
  case 'read':
    result = boardStatus(file)
    break
  case 'claim':
    result = claimTask(file, { title: args.title, files, owner, note: args.note ?? null })
    break
  case 'release':
    result = releaseTask(file, {
      id: args.id,
      owner: args.owner ? String(args.owner) : null,
      status: args.status === 'released' ? 'released' : 'done',
      note: args.note ?? null,
    })
    break
  case 'bump':
    result = bumpVersion(file, {
      to: args.to ?? args.version,
      owner,
      force: args.force === true,
      reason: args.reason ?? null,
    })
    break
  default:
    result = { ok: false, reason: 'unknown_command', commands: ['read', 'claim', 'release', 'bump'] }
}

console.log(JSON.stringify({ command, file, owner, ...result }, null, 2))

// 0.83.0：顺手记一条本地推送事件；推送失败不能影响工作台命令的成败。
if (result && result.ok !== false) {
  try {
    const home = process.env.DSH_HOME || path.join(process.env.HOME || process.env.USERPROFILE || os.homedir(), '.dsh')
    const pushStateDir = args.state ? String(args.state) : path.join(home, 'whalesong')
    if (command === 'claim' && result.task) {
      recordPushEvent(pushStateDir, { kind: 'workboard', key: `claim:${result.task.id}`, summary: `claim「${result.task.title}」（${result.task.files.length} 个文件）` })
    } else if (command === 'release' && result.task) {
      recordPushEvent(pushStateDir, { kind: 'workboard', key: `release:${result.task.id}`, summary: `release「${result.task.title}」→ ${result.task.status}` })
    } else if (command === 'bump' && result.version) {
      recordPushEvent(pushStateDir, { kind: 'workboard', key: `bump:${result.version}`, summary: `bump ${result.previous ?? '?'} → ${result.version}${result.forced ? ' (force)' : ''}` })
    }
  } catch {
    /* 推送是旁路，失败静默 */
  }
}

process.exit(result.ok === false ? 1 : 0)
