#!/usr/bin/env node
/**
 * 鲸歌 M1 服务进程入口（可选）。
 *
 * 用法：
 *   node scripts/serve.mjs --state-dir C:\Users\...\.dsh\whalesong \
 *     --fish-dir F:\Jing\dsh-fish [--port 0] [--pipe <path>] [--token <token>] [--config config.json]
 *
 * 默认只开 named pipe，不开 HTTP。服务进程运行时请停用 DSH 里的鲸歌插件，
 * 保证同一个 stateDir 只有一个内核写者。
 */
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

import { defaultPipePath, defaultStateDir, startWhalesongService } from '../lib/service.js'

function parseArgs(argv = process.argv.slice(2)) {
  const args = { port: 0, host: '127.0.0.1', pipe: null, noPipe: false, token: '', configPath: '', stateDir: defaultStateDir(), fishDir: '' }
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i]
    const next = () => {
      i += 1
      if (i >= argv.length) throw new Error(`${flag} requires a value`)
      return argv[i]
    }
    if (flag === '--state-dir') args.stateDir = next()
    else if (flag === '--fish-dir') args.fishDir = next()
    else if (flag === '--pipe') args.pipe = next()
    else if (flag === '--no-pipe') args.noPipe = true
    else if (flag === '--port') args.port = Number(next())
    else if (flag === '--host') args.host = next()
    else if (flag === '--token') args.token = next()
    else if (flag === '--config') args.configPath = next()
    else if (flag === '--help' || flag === '-h') args.help = true
    else throw new Error(`unknown flag: ${flag}`)
  }
  return args
}

function loadConfig(file) {
  if (!file) return {}
  const text = fs.readFileSync(file, 'utf8')
  const parsed = JSON.parse(text)
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('config must be a JSON object')
  return parsed
}

export async function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv)
  if (args.help) {
    console.log('usage: node scripts/serve.mjs --state-dir <dir> [--fish-dir <dir>] [--port 0] [--pipe <path>] [--token <token>] [--config <json>]')
    return null
  }
  const config = { ...loadConfig(args.configPath) }
  if (args.fishDir) config.fishDir = args.fishDir
  if (args.token) config.apiToken = args.token
  const service = await startWhalesongService({
    stateDir: args.stateDir,
    config,
    pipe: args.noPipe ? false : (args.pipe || defaultPipePath(args.stateDir)),
    port: args.port,
    host: args.host,
  })
  process.stdout.write(JSON.stringify({
    ok: true,
    schema: service.schema,
    stateDir: service.stateDir,
    pipe: service.pipe,
    port: service.port,
    url: service.url,
  }) + '\n')
  const shutdown = async () => {
    try { await service.close() } finally { process.exit(0) }
  }
  process.once('SIGINT', shutdown)
  process.once('SIGTERM', shutdown)
  return service
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((error) => {
    process.stderr.write(JSON.stringify({ ok: false, error: String(error?.message ?? error) }) + '\n')
    process.exit(1)
  })
}
