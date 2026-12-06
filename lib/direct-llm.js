/**
 * 鲸歌 · 直连模型适配器（OpenAI-compatible Chat Completions）
 *
 * 2026-12-06 用户明确放开边界：允许插件联网、直接调模型。仍然默认关：
 *   - 只有 config.subagent.driver = 'openai-http' + enabled + egressOptIn 才走；
 *   - baseUrl 必须 https；只有回环地址允许 http；
 *   - key 只从环境变量读（apiKeyEnv，默认 DASHSCOPE_API_KEY），不落配置/审计；
 *   - 只发 egress 计划文本与任务，不带给工具调用；失败原因不包含 key。
 *
 * 这一层不做重试、不做工具循环；一次性问答，L3/usage 由 engine 记。
 */
export const DIRECT_DRIVER = 'openai-http'
export const DIRECT_SCHEMA = 'whalesong/direct-llm@1'

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])

function clampInt(value, min, max, fallback) {
  const number = Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.max(min, Math.min(max, Math.trunc(number)))
}

/** 校验 baseUrl：https 任意主机；http 只允许回环；不允许 URL 内嵌凭据。 */
export function parseDirectBaseUrl(raw) {
  const text = String(raw ?? '').trim()
  if (!text) return { ok: false, reason: 'direct_base_url_missing' }
  let url = null
  try {
    url = new URL(text)
  } catch {
    return { ok: false, reason: 'direct_base_url_invalid' }
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return { ok: false, reason: 'direct_base_url_invalid' }
  if (url.username || url.password) return { ok: false, reason: 'direct_base_url_invalid' }
  if (url.protocol === 'http:' && !LOOPBACK_HOSTS.has(url.hostname.toLowerCase())) {
    return { ok: false, reason: 'direct_base_url_requires_https' }
  }
  if (url.search || url.hash) return { ok: false, reason: 'direct_base_url_invalid' }
  const path = url.pathname.replace(/\/+$/, '')
  url.pathname = path.endsWith('/chat/completions') ? path : `${path}/chat/completions`.replace(/\/{2,}/g, '/')
  return { ok: true, url: url.toString(), host: url.host }
}

/** 解析直连配置；不读取 key 之外的任何环境。 */
export function directLlmConfig(subagent = {}, { env = process.env, model = null } = {}) {
  if (String(subagent?.driver ?? '') !== DIRECT_DRIVER) return { ok: false, reason: 'direct_disabled' }
  const base = parseDirectBaseUrl(subagent?.baseUrl)
  if (!base.ok) return base
  const envName = String(subagent?.apiKeyEnv ?? 'DASHSCOPE_API_KEY').trim()
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(envName)) return { ok: false, reason: 'direct_api_key_env_invalid' }
  const apiKey = String(env?.[envName] ?? '').trim()
  if (!apiKey) return { ok: false, reason: 'api_key_missing', detail: `set env ${envName}` }
  const chosenModel = String(model ?? subagent?.model ?? '').trim()
  if (!chosenModel) return { ok: false, reason: 'direct_model_missing' }
  return {
    ok: true,
    url: base.url,
    host: base.host,
    apiKey,
    apiKeyEnv: envName,
    model: chosenModel,
    maxTokens: clampInt(subagent?.maxTokens, 1, 32768, 2048),
    timeoutMs: clampInt(subagent?.timeoutMs, 5000, 600000, 120000),
  }
}

/** 组装请求体；测试可单独验证 system/user 的角色。 */
export function directChatBody({ system = '', user = '', model = '', maxTokens = 2048 } = {}) {
  return {
    model: String(model ?? ''),
    messages: [
      { role: 'system', content: String(system ?? '') },
      { role: 'user', content: String(user ?? '') },
    ],
    max_tokens: clampInt(maxTokens, 1, 32768, 2048),
    stream: false,
  }
}

function textOfContent(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((part) => part && typeof part === 'object' && String(part.type ?? '') === 'text')
    .map((part) => String(part.text ?? ''))
    .join('')
}

function normalizeUsage(usage) {
  if (!usage || typeof usage !== 'object') return null
  const prompt = Number(usage.prompt_tokens ?? usage.input_tokens)
  const completion = Number(usage.completion_tokens ?? usage.output_tokens)
  const total = Number(usage.total_tokens)
  return {
    promptTokens: Number.isFinite(prompt) ? prompt : null,
    completionTokens: Number.isFinite(completion) ? completion : null,
    totalTokens: Number.isFinite(total) ? total : (Number.isFinite(prompt) && Number.isFinite(completion) ? prompt + completion : null),
  }
}

/**
 * 调一次 OpenAI-compatible /chat/completions。
 * @returns {Promise<{ok:true, output:string, model:string, usage:object|null, status:number, id:string|null} | {ok:false, reason:string, status?:number, detail?:string}>}
 */
export async function callDirectChat({
  endpoint,
  system = '',
  user = '',
  model = null,
  signal = null,
  fetchImpl = globalThis.fetch,
} = {}) {
  if (!endpoint || endpoint.ok !== true) return { ok: false, reason: endpoint?.reason ?? 'direct_disabled' }
  if (typeof fetchImpl !== 'function') return { ok: false, reason: 'direct_unavailable' }
  const chosenModel = String(model ?? endpoint.model ?? '').trim()
  if (!chosenModel) return { ok: false, reason: 'direct_model_missing' }
  const controller = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, endpoint.timeoutMs)
  const onAbort = () => controller.abort()
  signal?.addEventListener?.('abort', onAbort, { once: true })
  try {
    const response = await fetchImpl(endpoint.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
        authorization: `Bearer ${endpoint.apiKey}`,
      },
      body: JSON.stringify(directChatBody({ system, user, model: chosenModel, maxTokens: endpoint.maxTokens })),
      signal: controller.signal,
    })
    const raw = await response.text()
    let body = null
    try {
      body = raw ? JSON.parse(raw) : null
    } catch {
      body = null
    }
    if (response.ok !== true) {
      return {
        ok: false,
        reason: 'direct_http_status',
        status: response.status,
        detail: String(body?.error?.message ?? body?.message ?? raw ?? '').slice(0, 500),
      }
    }
    const choice = Array.isArray(body?.choices) ? body.choices[0] : null
    const output = textOfContent(choice?.message?.content).trim()
    if (!output) return { ok: false, reason: 'direct_response_invalid', status: response.status }
    return {
      ok: true,
      output,
      model: String(body?.model ?? chosenModel),
      usage: normalizeUsage(body?.usage),
      status: response.status,
      id: body?.id == null ? null : String(body.id),
    }
  } catch (error) {
    if (signal?.aborted) return { ok: false, reason: 'direct_cancelled' }
    if (timedOut) return { ok: false, reason: 'direct_timeout' }
    return { ok: false, reason: 'direct_http_failed', detail: String(error?.message ?? error).slice(0, 500) }
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener?.('abort', onAbort)
  }
}
