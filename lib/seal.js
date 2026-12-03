/**
 * 鲸歌 · 记忆 · 版本链（无哈希封条）
 *
 * 0.5.0 起删掉 sha256 封条：v1000 时每轮注入都要把所有版本重算一遍，
 * 重建还要整条链重写，代价随版本数线性涨。现在卡片只保留版本号与 prev
 * 指针，校验只看结构（版本连续、前驱指得对、head 和链尾一致）。
 *
 * 代价说清楚：不再能发现「payload 被手改」。这是删封条的必然结果，
 * 换来的是版本链不随规模变慢。
 *
 * 这里只做纯计算，不读盘、不写盘。
 */
import { SCHEMAS, nowIso } from './store.js'

const KINDS = new Set(['memory', 'persona', 'character'])
// 旧卡（带封条）仍能读：schema 只是协议标记，封条字段一律忽略。
const CARD_SCHEMAS = new Set([
  SCHEMAS.card,
  'whalesong/card@1',
  'fish-memory/card@1',
  'dsh-fish-memory/card@1',
])
const isCardSchema = (value) => CARD_SCHEMAS.has(value)

function assertKind(kind) {
  const value = String(kind ?? '')
  if (!KINDS.has(value)) throw new Error(`whalesong: bad card kind "${value}"`)
  return value
}

/**
 * 造一张卡。v1 的 prev 为 null；v2+ 的 prev 缺省按 `${kind}-v${version-1}` 推出。
 * 时间只认 createdAt（不读 now），同一组入参永远同一张卡，便于测试。
 */
export function makeCard(input = {}) {
  const kind = assertKind(input.kind)
  const version = Number(input.version)
  if (!Number.isInteger(version) || version < 1) {
    throw new Error(`whalesong: bad card version "${input.version}"`)
  }
  const createdAt = input.createdAt === undefined ? nowIso() : nowIso(input.createdAt)
  return {
    schema: SCHEMAS.card,
    kind,
    version,
    createdAt,
    prev: version === 1 ? null : input.prev ?? `${kind}-v${version - 1}`,
    payload: input.payload === undefined ? {} : input.payload,
  }
}

/** 单张卡自洽：结构、版本号、前驱字段。旧卡上的 seal/prevHash 不参与。 */
export function verifyCard(card) {
  const bad = (reason = 'bad-card') => ({ ok: false, reason })
  if (!card || typeof card !== 'object' || Array.isArray(card)) return bad()
  if (!isCardSchema(card.schema)) return bad()
  if (!KINDS.has(card.kind)) return bad()
  if (!Number.isInteger(card.version) || card.version < 1) return bad()
  if (typeof card.createdAt !== 'string' || !card.createdAt) return bad()
  if (card.version === 1) {
    if (card.prev !== null) return bad()
  } else if (typeof card.prev !== 'string' || !card.prev) {
    return bad()
  }
  return { ok: true }
}

/**
 * 校验整条版本链，返回第一个断点。
 * 错误码：chain-empty / chain-broken / bad-card。
 */
export function verifyChain(kind, versions) {
  if (!Array.isArray(versions) || versions.length === 0) {
    return { ok: false, reason: 'chain-empty' }
  }
  for (let index = 0; index < versions.length; index += 1) {
    const card = versions[index]
    const expectedVersion = index + 1
    if (!card || typeof card !== 'object' || Array.isArray(card)) {
      return { ok: false, reason: 'bad-card', version: expectedVersion }
    }
    if (card.kind !== kind) {
      return { ok: false, reason: 'chain-broken', version: expectedVersion, expected: kind, actual: card.kind ?? null }
    }
    if (card.version !== expectedVersion) {
      return {
        ok: false,
        reason: 'chain-broken',
        version: expectedVersion,
        expected: expectedVersion,
        actual: card.version ?? null,
      }
    }
    if (index === 0) {
      if (card.prev !== null) {
        return { ok: false, reason: 'chain-broken', version: expectedVersion, expected: null, actual: card.prev ?? null }
      }
    } else {
      const expectedPrev = `${kind}-v${index}`
      if (card.prev !== expectedPrev) {
        return {
          ok: false,
          reason: 'chain-broken',
          version: expectedVersion,
          expected: expectedPrev,
          actual: card.prev ?? null,
        }
      }
    }
    if (!isCardSchema(card.schema)) {
      return { ok: false, reason: 'bad-card', version: expectedVersion }
    }
  }
  return { ok: true }
}

/** 死档记录只留结论和元数据；原卡片文件不动，读取仍按旧卡走。 */
export function deadRecord(problem = {}) {
  const { kind, version, reason, expected, actual, now } = problem
  const when = typeof now === 'function' ? now() : now
  return {
    dead: true,
    verdict: '死档',
    kind: kind ?? null,
    version: version == null ? null : Number(version),
    reason: reason ?? 'unknown',
    expected: expected ?? null,
    actual: actual ?? null,
    at: nowIso(when ?? Date.now()),
    note: '该版本已被判为死档：只记元数据、不覆盖原卡，之后的写入一律拒绝。',
  }
}

/**
 * 读一条版本链。store 是 store 模块（或任何带 readJson 的对象），
 * paths 是 packPaths 的返回值；文件缺失或不是数组都按空链处理。
 */
export function loadChain(store, paths, kind) {
  try {
    const file = typeof paths === 'string' ? paths : paths?.versions?.(kind)
    if (!file || !store || typeof store.readJson !== 'function') return []
    const rows = store.readJson(file, [])
    return Array.isArray(rows) ? rows : []
  } catch {
    return []
  }
}

/** 链尾就是当前 head；空链没有 head。 */
export function headOf(versions) {
  if (!Array.isArray(versions) || versions.length === 0) return null
  return versions[versions.length - 1] ?? null
}
