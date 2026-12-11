import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { randomUUID } from 'node:crypto'

import { defaultPipePath, startWhalesongService } from '../lib/service.js'
import { FishMemory } from '../lib/engine.js'
import { tempDir, removeDir } from './helpers.mjs'

function requestOverPipe(pipe, { method = 'GET', url = '/whalesong/api/status', body = null } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      socketPath: pipe,
      path: url,
      method,
      headers: {
        host: 'localhost',
        ...(body == null ? {} : { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) }),
      },
    }, (res) => {
      const chunks = []
      res.on('data', (chunk) => chunks.push(chunk))
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }))
    })
    req.on('error', reject)
    if (body != null) req.write(body)
    req.end()
  })
}

test('service：named pipe 上跑同一套 API；无 pipe/port 拒绝', async () => {
  const state = tempDir('service-state-')
  const pipe = process.platform === 'win32'
    ? `\\\\.\\pipe\\whalesong-test-${randomUUID()}`
    : path.join(state, 'whalesong.sock')
  let service = null
  try {
    service = await startWhalesongService({ stateDir: state, pipe, port: 0 })
    assert.equal(service.pipe, pipe)
    assert.equal(service.port, null)
    const response = await requestOverPipe(pipe)
    assert.equal(response.status, 200)
    const body = JSON.parse(response.body)
    assert.equal(body.api, 4)
    assert.equal(body.protocolVersion, 'whalesong-memory/1.5')
    assert.equal(body.initialized, false)

    // 服务进程持有租约：另一个进程的引擎只能读、不能写。
    const lease = path.join(state, 'service.json')
    assert.equal(fs.existsSync(lease), true)
    assert.equal(service.engine.status().service.mode, 'm0')
    fs.writeFileSync(lease, JSON.stringify({ schema: 'whalesong/service@1', pid: process.ppid, at: new Date().toISOString() }), 'utf8')
    const outside = new FishMemory({ stateDir: state, config: {} })
    assert.equal(outside.build().reason, 'service_locked')
    assert.equal(outside.recordConsultRound({ planId: 'sha256:test' }).reason, 'service_locked')
    assert.equal(outside.status().service.mode, 'm1')
    fs.writeFileSync(lease, JSON.stringify({ schema: 'whalesong/service@1', pid: process.pid, at: new Date().toISOString() }), 'utf8')

    await service.close()
    service = null
    await assert.rejects(
      startWhalesongService({ stateDir: state, pipe: false, port: 0 }),
      /pipe or port is required/,
    )
  } finally {
    if (service) await service.close().catch(() => {})
    removeDir(state)
  }
})

test('service：默认 pipe 路径按 stateDir 稳定派生', () => {
  const a = defaultPipePath('C:/a')
  const b = defaultPipePath('C:/a')
  const c = defaultPipePath('C:/b')
  assert.equal(a, b)
  assert.notEqual(a, c)
  assert.ok(a.includes('whalesong-'))
})
