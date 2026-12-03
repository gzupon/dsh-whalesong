/**
 * 鲸歌 · 记忆 · 卡片封条与版本链（S1）
 *
 * 卡片是记忆的「事实」：同一份 payload 必须永远算出同一个 hash，封条本身
 * 不参与计算（否则自指），版本之间靠 prev / prevHash 串成一条不可改的链。
 * 这里只做纯计算，不读盘、不写盘；读链由 loadChain 交给调用方传进来的 store。
 */
import { SCHEMAS, canonicalJson, nowIso, sha256Hex } from './store.js'

const KINDS = new Set(['memory', 'persona', 'character'])
const HASH_RE = /^sha256:[a-f0-9]{64}$/
// 0.4.0 改名前的旧卡仍要能验：schema 只是协议标记，hash 按卡上原值复算。
const CARD_SCHEMAS = new Set([SCHEMAS.card, 'fish-memory/card@1', 'dsh-fish-memory/card@1'])
const isCardSchema = (value) => CARD_SCHEMAS.has(value)

function assertKind(kind) {
  const value = String(kind ?? '')
  if (!KINDS.has(value)) throw new Error(`whalesong: bad card kind "${value}"`)
  return value
}

/**
 * 参与 hash 的正文：只有这 7 个字段。
 * 故意不把 undefined 补成 null：删掉一个键和留一个 null 必须是两种字节，
 * 否则「把 prev 删掉」这种手改会漏过去。
 */
export function sealableBody(card) {
  const value = card ?? {}
  return {
    schema: value.schema,
    kind: value.kind,
    version: value.version,
    createdAt: value.createdAt,
    prev: value.prev,
    prevHash: value.prevHash,
    payload: value.payload,
  }
}

export function cardHash(card) {
  return sha256Hex(canonicalJson(sealableBody(card)))
}

/**
 * 造一张封存卡。v1 的 prev/prevHash 强制为 null；v2+ 的 prev 缺省按
 * `${kind}-v${version-1}` 推出，prevHash 必须由调用方从上一版拿过来。
 * 时间只认 createdAt（签名里没有 now），所以同一组入参永远同一张卡，便于测试。
 */
export function sealCard(input = {}) {
  const kind = assertKind(input.kind)
  const version = Number(input.version)
  if (!Number.isInteger(version) || version < 1) {
    throw new Error(`whalesong: bad card version "${input.version}"`)
  }
  const createdAt = input.createdAt === undefined ? nowIso() : nowIso(input.createdAt)
  const body = {
    schema: SCHEMAS.card,
    kind,
    version,
    createdAt,
    prev: version === 1 ? null : input.prev ?? `${kind}-v${version - 1}`,
    prevHash: version === 1 ? null : input.prevHash ?? null,
    payload: input.payload === undefined ? {} : input.payload,
  }
  const hash = cardHash(body)
  return {
    ...body,
    sealed: true,
    seal: { algo: 'sha256', hash, at: createdAt },
  }
}

/** 单张卡自洽：结构、封条格式、复算 hash。 */
export function verifyCard(card) {
  const bad = (reason = 'bad-seal') => ({ ok: false, reason })
  if (!card || typeof card !== 'object' || Array.isArray(card)) return bad()
  if (!isCardSchema(card.schema)) return bad()
  if (!KINDS.has(card.kind)) return bad()
  if (!Number.isInteger(card.version) || card.version < 1) return bad()
  if (typeof card.createdAt !== 'string' || !card.createdAt) return bad()

  if (card.version === 1) {
    // v1 是创世卡：prev / prevHash 必须是 null（缺失也算坏）。
    if (card.prev !== null || card.prevHash !== null) return bad()
  } else {
    if (typeof card.prev !== 'string' || !card.prev) return bad()
    if (typeof card.prevHash !== 'string' || !card.prevHash) return bad()
  }

  if (card.sealed !== true) return bad()
  const seal = card.seal
  if (!seal || typeof seal !== 'object' || Array.isArray(seal)) return bad()
  if (seal.algo !== 'sha256' || typeof seal.hash !== 'string' || !seal.hash) return bad()
  if (typeof seal.at !== 'string' || !seal.at) return bad()

  const actual = cardHash(card)
  if (actual !== seal.hash) {
    // expected = 封条上写的，actual = 现在复算出来的；两者不一致就是手改。
    return { ok: false, reason: 'hash-mismatch', expected: seal.hash, actual }
  }
  return { ok: true }
}

/**
 * 校验整条版本链，返回第一个断点。
 * 错误码按契约只有四个：chain-empty / chain-broken / hash-mismatch / bad-seal。
 * 先查链路关系再查 hash：这样「prev 被改成别的版本」报 chain-broken，
 * 而不是因为 hash 也跟着对不上而误报成 hash-mismatch。
 */
export function verifyChain(kind, versions) {
  if (!Array.isArray(versions) || versions.length === 0) {
    return { ok: false, reason: 'chain-empty' }
  }
  let prevHash = null
  for (let index = 0; index < versions.length; index += 1) {
    const card = versions[index]
    const expectedVersion = index + 1
    if (!card || typeof card !== 'object' || Array.isArray(card)) {
      return { ok: false, reason: 'bad-seal', version: expectedVersion }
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
      if (card.prev !== null || card.prevHash !== null) {
        return {
          ok: false,
          reason: 'chain-broken',
          version: expectedVersion,
          expected: null,
          actual: card.prev ?? card.prevHash ?? null,
        }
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
      if (card.prevHash !== prevHash) {
        return {
          ok: false,
          reason: 'chain-broken',
          version: expectedVersion,
          expected: prevHash,
          actual: card.prevHash ?? null,
        }
      }
    }

    if (!isCardSchema(card.schema) || card.sealed !== true) {
      return { ok: false, reason: 'bad-seal', version: expectedVersion }
    }
    const seal = card.seal
    if (!seal || typeof seal !== 'object' || Array.isArray(seal)) {
      return { ok: false, reason: 'bad-seal', version: expectedVersion }
    }
    if (seal.algo !== 'sha256' || typeof seal.hash !== 'string' || !HASH_RE.test(seal.hash)) {
      return { ok: false, reason: 'bad-seal', version: expectedVersion }
    }
    if (typeof seal.at !== 'string' || !seal.at) {
      return { ok: false, reason: 'bad-seal', version: expectedVersion }
    }
    const actual = cardHash(card)
    if (actual !== seal.hash) {
      return {
        ok: false,
        reason: 'hash-mismatch',
        version: expectedVersion,
        expected: seal.hash,
        actual,
      }
    }
    prevHash = seal.hash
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
