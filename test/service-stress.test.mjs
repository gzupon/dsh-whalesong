import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import path from 'node:path'
import { randomUUID } from 'node:crypto'

import { startWhalesongService } from '../lib/service.js'
import { tempDir, removeDir } from './helpers.mjs'

function pipeRequest(pipe, { method = 'GET', url = '/whalesong/api/status', body = null } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body == null ? null : Buffer.from(body, 'utf8')
    const req = http.request({
      socketPath: pipe,
      path: url,
      method,
      agent: false,
      headers: {
        host: 'localhost',
        connection: 'close',
        ...(payload == null ? {} : { 'content-type': 'application/json', 'content-length': payload.length }),
      },
    }, (res) => {
      const chunks = []
      res.on('data', (chunk) => chunks.push(chunk))
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }))
    })
    req.on('error', reject)
    if (payload) req.write(payload)
    req.end()
  })
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

test('service stress：长跑、重连、多客户端并发写、重启后仍可读', async () => {
  const state = tempDir('service-stress-')
  const pipe = process.platform === 'win32'
    ? `\\\\.\\pipe\\whalesong-stress-${randomUUID()}`
    : path.join(state, 'whalesong.sock')
  let service = null
  try {
    service = await startWhalesongService({ stateDir: state, pipe, port: 0 })

    // 长时间运行：20 次状态读取，连接每次新建。
    for (let i = 0; i < 20; i += 1) {
      const response = await pipeRequest(pipe)
      assert.equal(response.status, 200)
      await sleep(5)
    }

    // 反复断连/重连：顺序 15 次，每次独立连接。
    for (let i = 0; i < 15; i += 1) {
      const response = await pipeRequest(pipe, { url: '/whalesong/api/status' })
      assert.equal(response.status, 200)
    }

    // 多客户端并发写：12 个客户端 × 3 轮 transcript。
    const jobs = []
    for (let client = 0; client < 12; client += 1) {
      for (let round = 0; round < 3; round += 1) {
        jobs.push(pipeRequest(pipe, {
          method: 'POST',
          url: '/whalesong/api/transcript',
          body: JSON.stringify({
            planId: `sha256:stress-${client}-${round}`,
            childId: `stress-${client}-${round}`,
            transport: 'stress',
            tokens: 1,
          }),
        }))
      }
    }
    const results = await Promise.all(jobs)
    assert.equal(results.every((row) => row.status === 200), true)

    let status = JSON.parse((await pipeRequest(pipe)).body)
    assert.equal(status.agentTranscript.rounds, 36)

    // 服务重启：同一 stateDir / pipe 重新监听，状态仍在，能继续写。
    await service.close()
    service = null
    service = await startWhalesongService({ stateDir: state, pipe, port: 0 })
    status = JSON.parse((await pipeRequest(pipe)).body)
    assert.equal(status.agentTranscript.rounds, 36)

    const afterRestart = await pipeRequest(pipe, {
      method: 'POST',
      url: '/whalesong/api/transcript',
      body: JSON.stringify({ planId: 'sha256:stress-after-restart', childId: 'after-restart', transport: 'stress', tokens: 1 }),
    })
    assert.equal(afterRestart.status, 200)
    status = JSON.parse((await pipeRequest(pipe)).body)
    assert.equal(status.agentTranscript.rounds, 37)
  } finally {
    if (service) await service.close().catch(() => {})
    removeDir(state)
  }
})
