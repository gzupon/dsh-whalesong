import test from 'node:test'
import assert from 'node:assert/strict'

import { callDirectChat, directChatBody, directLlmConfig, parseDirectBaseUrl } from '../lib/direct-llm.js'

test('direct：baseUrl 只收 https 或回环 http，自动补 /chat/completions', () => {
  const cloud = parseDirectBaseUrl('https://dashscope.example.com/compatible-mode/v1')
  assert.equal(cloud.ok, true)
  assert.equal(cloud.url, 'https://dashscope.example.com/compatible-mode/v1/chat/completions')
  assert.equal(cloud.host, 'dashscope.example.com')

  const done = parseDirectBaseUrl('https://dashscope.example.com/v1/chat/completions')
  assert.equal(done.url, 'https://dashscope.example.com/v1/chat/completions')

  assert.equal(parseDirectBaseUrl('http://127.0.0.1:11434/v1').ok, true)
  assert.equal(parseDirectBaseUrl('http://example.com/v1').reason, 'direct_base_url_requires_https')
  assert.equal(parseDirectBaseUrl('https://user:pass@example.com/v1').reason, 'direct_base_url_invalid')
  assert.equal(parseDirectBaseUrl('ftp://example.com/v1').reason, 'direct_base_url_invalid')
  assert.equal(parseDirectBaseUrl('').reason, 'direct_base_url_missing')
})

test('direct：配置校验 key 从环境读，不落配置', () => {
  const base = { driver: 'openai-http', baseUrl: 'https://example.com/v1', model: 'qwen-max' }
  assert.equal(directLlmConfig({ ...base, driver: 'host' }).reason, 'direct_disabled')
  assert.equal(directLlmConfig(base, { env: {} }).reason, 'api_key_missing')
  assert.equal(
    directLlmConfig({ ...base, model: '' }, { env: { DASHSCOPE_API_KEY: 'sk-test' } }).reason,
    'direct_model_missing',
  )
  const ok = directLlmConfig(base, { env: { DASHSCOPE_API_KEY: 'sk-test' } })
  assert.equal(ok.ok, true)
  assert.equal(ok.apiKeyEnv, 'DASHSCOPE_API_KEY')
  assert.equal(ok.apiKey, 'sk-test')
  assert.equal(ok.maxTokens, 2048)
  assert.equal(ok.timeoutMs, 120000)
})

test('direct：system 放计划，user 放任务；解析 content 与 usage', async () => {
  const calls = []
  const fetchImpl = async (url, init) => {
    calls.push({ url, init })
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({
        id: 'chatcmpl-1',
        model: 'qwen-max',
        choices: [{ message: { role: 'assistant', content: '直连回答' } }],
        usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 },
      }),
    }
  }
  const endpoint = directLlmConfig(
    { driver: 'openai-http', baseUrl: 'https://example.com/v1', model: 'qwen-max' },
    { env: { DASHSCOPE_API_KEY: 'sk-test' } },
  )
  const result = await callDirectChat({ endpoint, system: '计划正文', user: '任务正文', fetchImpl })
  assert.equal(result.ok, true)
  assert.equal(result.output, '直连回答')
  assert.equal(result.usage.totalTokens, 18)
  assert.equal(calls[0].url, 'https://example.com/v1/chat/completions')
  assert.equal(calls[0].init.headers.authorization, 'Bearer sk-test')
  const body = JSON.parse(calls[0].init.body)
  assert.equal(body.messages[0].role, 'system')
  assert.equal(body.messages[0].content, '计划正文')
  assert.equal(body.messages[1].role, 'user')
  assert.equal(body.messages[1].content, '任务正文')
  assert.equal(body.max_tokens, 2048)
})

test('direct：content 数组也收；HTTP 错/坏 JSON/网络错/超时分别映射', async () => {
  const endpoint = {
    ok: true,
    url: 'https://example.com/v1/chat/completions',
    host: 'example.com',
    apiKey: 'sk-test',
    model: 'qwen-max',
    maxTokens: 100,
    timeoutMs: 5000,
  }
  const arrayContent = async () => ({
    ok: true,
    status: 200,
    text: async () => JSON.stringify({
      choices: [{ message: { content: [{ type: 'text', text: '前半' }, { type: 'text', text: '后半' }] } }],
    }),
  })
  const arrayResult = await callDirectChat({ endpoint, system: 's', user: 'u', fetchImpl: arrayContent })
  assert.equal(arrayResult.output, '前半后半')

  const statusError = await callDirectChat({
    endpoint,
    system: 's',
    user: 'u',
    fetchImpl: async () => ({ ok: false, status: 429, text: async () => JSON.stringify({ error: { message: 'quota' } }) }),
  })
  assert.equal(statusError.reason, 'direct_http_status')
  assert.equal(statusError.status, 429)
  assert.ok(statusError.detail.includes('quota'))

  const invalid = await callDirectChat({
    endpoint,
    system: 's',
    user: 'u',
    fetchImpl: async () => ({ ok: true, status: 200, text: async () => 'not json' }),
  })
  assert.equal(invalid.reason, 'direct_response_invalid')

  const network = await callDirectChat({
    endpoint,
    system: 's',
    user: 'u',
    fetchImpl: async () => {
      throw new Error('ECONNREFUSED')
    },
  })
  assert.equal(network.reason, 'direct_http_failed')
  assert.equal(String(network.detail).includes('sk-test'), false)

  const timeout = await callDirectChat({
    endpoint: { ...endpoint, timeoutMs: 20 },
    system: 's',
    user: 'u',
    fetchImpl: (url, init) => new Promise((resolve, reject) => {
      init.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
    }),
  })
  assert.equal(timeout.reason, 'direct_timeout')
})

test('direct：请求体是 system + user，不夹带工具', () => {
  const body = directChatBody({ system: '计划', user: '任务', model: 'qwen-max', maxTokens: 99 })
  assert.deepEqual(body.messages.map((row) => row.role), ['system', 'user'])
  assert.equal(body.stream, false)
  assert.equal(body.tools, undefined)
})
