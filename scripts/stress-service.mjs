#!/usr/bin/env node
/**
 * 鲸歌 M1 服务压测（手动长跑用；不跑在单元测试里）。
 *
 * 用法：
 *   node scripts/stress-service.mjs --seconds 10 --clients 16
 *
 * 每个 client 循环：GET /status，偶尔 POST /transcript；连接用 Connection: close，
 * 统计成功/失败/延迟。默认在临时 stateDir 上起服务，跑完自动清理。
 */
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { pathToFileURL } from 'node:url'

import { startWhalesongService } from '../lib/service.js'

function parseArgs(argv = process.argv.slice(2)) {
  const args = { seconds: 5, clients: 8, pipe: '' }
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i]
    const next = () => { i += 1; return argv[i] }
    if (flag === '--seconds') args.seconds = Number(next())
    else if (flag === '--clients') args.clients = Math.max(1, Math.min(64, Number(next()) || 8))
    else if (flag === '--pipe') args.pipe = next()
    else if (flag === '--help' || flag === '-h') args.help = true
    else throw new Error(`unknown flag: ${flag}`)
  }
  return args
}

function request(pipe, { method = 'GET', url = '/whalesong/api/status', body = null } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body == null ? null : Buffer.from(body, 'utf8')
    const started = Date.now()
    const req = http.request({
      socketPath: pipe,
      path: url,
      method,
      agent: false,
      headers: {
        host: 'localhost',
        connection: 'close',
        ...(payload ? { 'content-type': 'application/json', 'content-length': payload.length } : {}),
      },
    }, (res) => {
      const chunks = []
      res.on('data', (chunk) => chunks.push(chunk))
      res.on('end', () => resolve({ status: res.statusCode, ms: Date.now() - started }))
    })
    req.on('error', reject)
    if (payload) req.write(payload)
    req.end()
  })
}

export async function runStress({ seconds = 5, clients = 8, pipe = '', stateDir = '' } = {}) {
  const owned = !stateDir
  const root = stateDir || fs.mkdtempSync(path.join(os.tmpdir(), 'whalesong-stress-'))
  const target = pipe || (process.platform === 'win32'
    ? `\\\\.\\pipe\\whalesong-stress-${randomUUID()}`
    : path.join(root, 'whalesong.sock'))
  const service = await startWhalesongService({ stateDir: root, pipe: target, port: 0 })
  const deadline = Date.now() + Math.max(1, Number(seconds) || 5) * 1000
  const stats = { ok: 0, failed: 0, writes: 0, latencies: [], errors: [] }
  const worker = async (id) => {
    let round = 0
    while (Date.now() < deadline) {
      round += 1
      try {
        if (round % 5 === 0) {
          const result = await request(target, {
            method: 'POST',
            url: '/whalesong/api/transcript',
            body: JSON.stringify({
              planId: `sha256:stress-${id}-${round}`,
              childId: `stress-${id}-${round}`,
              transport: 'stress',
              tokens: 1,
            }),
          })
          if (result.status === 200) stats.writes += 1
          else stats.failed += 1
          stats.latencies.push(result.ms)
        } else {
          const result = await request(target)
          if (result.status === 200) stats.ok += 1
          else stats.failed += 1
          stats.latencies.push(result.ms)
        }
      } catch (error) {
        stats.failed += 1
        stats.errors.push(String(error?.message ?? error).slice(0, 120))
      }
    }
  }
  try {
    await Promise.all(Array.from({ length: clients }, (_, index) => worker(index)))
  } finally {
    await service.close().catch(() => {})
    if (owned) fs.rmSync(root, { recursive: true, force: true })
  }
  stats.latencies.sort((a, b) => a - b)
  const percentile = (p) => stats.latencies.length === 0 ? null : stats.latencies[Math.min(stats.latencies.length - 1, Math.floor(stats.latencies.length * p))]
  return {
    seconds: Number(seconds) || 5,
    clients,
    requests: stats.ok + stats.failed + stats.writes,
    ok: stats.ok,
    writes: stats.writes,
    failed: stats.failed,
    p50Ms: percentile(0.5),
    p95Ms: percentile(0.95),
    maxMs: stats.latencies.at(-1) ?? null,
    errors: [...new Set(stats.errors)].slice(0, 5),
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const args = parseArgs()
  if (args.help) {
    console.log('usage: node scripts/stress-service.mjs --seconds 10 --clients 16')
    process.exit(0)
  }
  runStress(args).then((summary) => {
    process.stdout.write(JSON.stringify(summary) + '\n')
  }).catch((error) => {
    process.stderr.write(JSON.stringify({ ok: false, error: String(error?.message ?? error) }) + '\n')
    process.exit(1)
  })
}
