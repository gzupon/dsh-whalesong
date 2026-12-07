/**
 * 鲸歌 · M1 服务进程骨架（可选）
 *
 * 把同一套 API handler 挂到：
 *   - Windows named pipe `\\.\pipe\whalesong-<hash>`（Unix 上是 stateDir/whalesong.sock）；
 *   - 可选 loopback HTTP（默认不开）。
 *
 * 单写者约束：服务进程是内核时，DSH 插件必须停用；本模块不自动 spawn，
 * 也不改插件行为。生产用 `scripts/serve.mjs` 起进程。
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'

import { FishMemory } from './engine.js'
import { createApiHandler } from './api.js'

export const SERVICE_SCHEMA = 'whalesong/service@1'

export function serviceLeasePath(stateDir) {
  return path.join(String(stateDir ?? ''), 'service.json')
}

function writeLease(stateDir, info) {
  const file = serviceLeasePath(stateDir)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify({
    schema: SERVICE_SCHEMA,
    pid: process.pid,
    at: new Date().toISOString(),
    pipe: info.pipe ?? null,
    port: info.port ?? null,
  }) + '\n', 'utf8')
  return file
}

function removeLease(stateDir) {
  const file = serviceLeasePath(stateDir)
  try {
    const current = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (Number(current?.pid) !== process.pid) return
    fs.rmSync(file, { force: true })
  } catch {
    /* 已被清掉或换了主人 */
  }
}

export function defaultPipePath(stateDir) {
  const id = crypto.createHash('sha256').update(String(stateDir ?? '')).digest('hex').slice(0, 12)
  if (process.platform === 'win32') return `\\\\.\\pipe\\whalesong-${id}`
  return path.join(String(stateDir ?? ''), 'whalesong.sock')
}

export function defaultStateDir() {
  const base = String(process.env.DSH_HOME ?? '').trim()
  if (base) return path.join(base, 'whalesong')
  return path.join(os.homedir(), '.dsh', 'whalesong')
}

function listen(server, target) {
  return new Promise((resolve, reject) => {
    const onError = (error) => {
      server.off('listening', onListening)
      reject(error)
    }
    const onListening = () => {
      server.off('error', onError)
      resolve()
    }
    server.once('error', onError)
    server.once('listening', onListening)
    server.listen(target)
  })
}

/**
 * @param {object} options
 * @param {string} [options.stateDir]
 * @param {object} [options.config]
 * @param {string} [options.prefix]
 * @param {string|false|null} [options.pipe]  false/null = 不开 pipe
 * @param {number} [options.port] 0 = 不开 HTTP
 * @param {string} [options.host]
 * @param {Function} [options.log]
 * @returns {Promise<{schema:string, stateDir:string, pipe:string|null, port:number|null, url:string|null, engine:object, close:()=>Promise<void>}>}
 */
export async function startWhalesongService({
  stateDir = defaultStateDir(),
  config = {},
  prefix = '/whalesong/api',
  pipe = null,
  port = 0,
  host = '127.0.0.1',
  log = null,
} = {}) {
  const root = String(stateDir ?? '').trim()
  if (!root) throw new Error('stateDir is required')
  const engine = new FishMemory({ stateDir: root, config })
  const handler = createApiHandler({ engineFor: () => engine, prefix, config })
  const servers = []
  const pipePath = pipe === false || pipe == null ? null : String(pipe)
  const httpPort = Number.isInteger(Number(port)) && Number(port) > 0 ? Number(port) : 0
  if (!pipePath && httpPort === 0) throw new Error('pipe or port is required')

  let actualPipe = null
  let actualPort = null
  if (pipePath) {
    if (process.platform !== 'win32' && fs.existsSync(pipePath)) {
      // Unix socket 残留：先探活；活着的服务不能被后来者 unlink 抢走。
      const alive = await new Promise((resolve) => {
        const socket = net.connect(pipePath)
        let settled = false
        const done = (value) => {
          if (settled) return
          settled = true
          socket.destroy()
          resolve(value)
        }
        socket.once('connect', () => done(true))
        socket.once('error', () => done(false))
        socket.setTimeout(300, () => done(false))
      })
      if (alive) throw new Error(`pipe already in use: ${pipePath}`)
      try { fs.unlinkSync(pipePath) } catch { /* 让 listen 决定 */ }
    }
    const server = http.createServer((req, res) => handler(req, res))
    await listen(server, pipePath)
    servers.push(server)
    actualPipe = pipePath
  }
  if (httpPort) {
    const server = http.createServer((req, res) => handler(req, res))
    await listen(server, { host, port: httpPort })
    servers.push(server)
    actualPort = server.address()?.port ?? httpPort
  }
  const close = async () => {
    await Promise.all(servers.map((server) => new Promise((resolve) => server.close(() => resolve()))))
    if (actualPipe && process.platform !== 'win32') {
      try { fs.unlinkSync(actualPipe) } catch { /* 已清理 */ }
    }
    removeLease(root)
  }
  try {
    writeLease(root, { pipe: actualPipe, port: actualPort })
  } catch (error) {
    await close()
    throw error
  }
  const info = {
    schema: SERVICE_SCHEMA,
    stateDir: root,
    pipe: actualPipe,
    port: actualPort,
    url: actualPort ? `http://${host}:${actualPort}${prefix}` : null,
    engine,
    close,
  }
  log?.(info)
  return info
}
