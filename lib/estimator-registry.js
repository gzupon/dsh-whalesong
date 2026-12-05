/**
 * 鲸歌 · estimator 注册表（v4.3 §11 S2）
 *
 * 计量口径按 modelId 解耦：服务侧注册表提供；未知 modelId 回退保守口径，
 * 并标 unknown_estimator 警告——不猜、不静默用错口径。
 */
import { fallbackEstimator } from './estimator.js'

export const ESTIMATOR_WARNING_UNKNOWN = 'unknown_estimator'

export function createEstimatorRegistry({ fallback = null } = {}) {
  const map = new Map()
  const fallbackOf = () => fallback ?? fallbackEstimator()
  return {
    register(modelId, estimator) {
      const key = String(modelId ?? '').trim()
      if (!key || !estimator || typeof estimator.estimate !== 'function') {
        throw new TypeError('createEstimatorRegistry.register: modelId and estimator.estimate are required')
      }
      map.set(key, estimator)
      return () => {
        if (map.get(key) === estimator) map.delete(key)
      }
    },
    /** @returns {{estimator: object, warning: string|null, modelId: string|null}} */
    resolve(modelId = null) {
      const key = modelId == null ? '' : String(modelId).trim()
      if (key && map.has(key)) return { estimator: map.get(key), warning: null, modelId: key }
      return { estimator: fallbackOf(), warning: key ? ESTIMATOR_WARNING_UNKNOWN : null, modelId: key || null }
    },
    modelIds() {
      return [...map.keys()]
    },
  }
}
