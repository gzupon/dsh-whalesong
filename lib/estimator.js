/**
 * 鲸歌 · Token 计量（设计 v2 §10，第 3 步）
 *
 * 四种口径只在这里区分：
 *   tokenizer_exact   真 tokenizer 计数
 *   host_estimate     宿主 estimator（标 estimated，宿主口径视为权威）
 *   fallback_estimated 保守回退（UTF-8 字节 ×0.40 + 8/消息边界，CJK 友好）
 *   server_usage      服务端 usage，仅事后校准，不参与计划校验
 *
 * 本步只提供纯函数；宿主能力检测在 apply 时探测一次，计划/预览在第 4–5 步接。
 */

export const ESTIMATOR_KINDS = Object.freeze([
  'tokenizer_exact',
  'host_estimate',
  'fallback_estimated',
  'server_usage',
])

export function fallbackEstimator({ safetyFactor = 0.40, messageBoundaries = 1, messageOverhead = 8 } = {}) {
  const estimate = (text) => Math.ceil(Buffer.byteLength(String(text ?? ''), 'utf8') * safetyFactor)
  const measure = (text) => estimate(text) + messageOverhead * Math.max(0, Number(messageBoundaries) || 0)
  return {
    kind: 'fallback_estimated',
    exact: false,
    version: 'utf8_bytes_040_v1',
    safetyFactor,
    messageBoundaries,
    messageOverhead,
    estimate,
    measure,
    meta: {
      kind: 'fallback_estimated',
      exact: false,
      version: 'utf8_bytes_040_v1',
      safetyFactor,
      messageBoundaries,
      messageOverhead,
      unit: 'estimated_tokens',
    },
  }
}

/**
 * 宿主 tokenMeter.estimateMessage 适配。Message 只放最小可用形状；
 * 探测失败由 detectEstimator 回退，不把异常带进计划期。
 */
export function hostEstimator(tokenMeter, { version = 'tokenMeter.estimateMessage_v1' } = {}) {
  if (!tokenMeter || typeof tokenMeter.estimateMessage !== 'function') return null
  const estimate = (text) => {
    // D11：注入段按宿主包装的 system 角色计量，不按 user。
    const message = { role: 'system', content: [{ type: 'text', text: String(text ?? '') }] }
    const value = Number(tokenMeter.estimateMessage(message))
    if (!Number.isFinite(value) || value < 0) throw new Error('whalesong: host estimator returned a non-number')
    return value
  }
  return {
    kind: 'host_estimate',
    exact: false,
    version,
    estimate,
    meta: { kind: 'host_estimate', exact: false, version, unit: 'host_estimated_tokens' },
  }
}

/** 有宿主 estimator 就用；探测失败（抛错/非数字）回退保守口径。 */
export function detectEstimator({ tokenMeter = null, safetyFactor = 0.40, messageBoundaries = 1 } = {}) {
  const host = hostEstimator(tokenMeter)
  if (host) {
    try {
      const probe = host.estimate('鲸歌记忆')
      if (Number.isFinite(probe) && probe >= 0) return host
    } catch {
      /* 宿主接口形状不符，走回退 */
    }
  }
  return fallbackEstimator({ safetyFactor, messageBoundaries })
}

export function estimatorMeta(estimator) {
  if (!estimator || typeof estimator !== 'object') return fallbackEstimator().meta
  return {
    ...(estimator.meta ?? {}),
    kind: estimator.kind ?? 'unknown',
    exact: estimator.exact === true,
    version: estimator.version ?? null,
    unit: estimator.kind === 'tokenizer_exact' ? 'tokens' : 'estimated_tokens',
  }
}
