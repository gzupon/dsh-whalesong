/**
 * 鲸歌 · Ingest 四态（设计 v4.2 §7 / S7）
 *
 * 只产提案，不写 active：
 *   new       → propose_create（status=candidate）
 *   unchanged → seen（只更新 lastSeenAt）
 *   changed   → propose_revise（新记录 candidate，supersedes 旧 id）
 *   missing   → propose_stale（旧记录待裁定 stale）
 *
 * 当前 build 只把 counts 写进 status/cursor；commit loop 落地后再消费 entries。
 */
import { contentHashOf, identityKeyOf } from './ledger.js'

export const INGEST_STATES = Object.freeze(['new', 'unchanged', 'changed', 'missing'])

export function planIngest({ incoming = [], existing = [], now = null, revision = 0 } = {}) {
  const incomingByKey = new Map()
  for (const record of Array.isArray(incoming) ? incoming : []) {
    incomingByKey.set(identityKeyOf(record), record)
  }
  const existingByKey = new Map()
  for (const record of Array.isArray(existing) ? existing : []) {
    existingByKey.set(identityKeyOf(record), record)
  }

  const entries = []
  const counts = { new: 0, unchanged: 0, changed: 0, missing: 0, total: 0 }

  for (const [key, record] of incomingByKey) {
    const previous = existingByKey.get(key)
    if (!previous) {
      counts.new += 1
      entries.push({
        state: 'new',
        op: 'propose_create',
        at: now,
        revision,
        record: { ...record, identityKey: key, contentHash: contentHashOf(record.text), status: 'candidate' },
      })
      continue
    }
    if (contentHashOf(record.text) === (previous.contentHash ?? contentHashOf(previous.text))) {
      counts.unchanged += 1
      entries.push({ state: 'unchanged', op: 'seen', at: now, revision, id: previous.id, identityKey: key, lastSeenAt: now })
      continue
    }
    counts.changed += 1
    entries.push({
      state: 'changed',
      op: 'propose_revise',
      at: now,
      revision,
      oldId: previous.id,
      record: {
        ...record,
        identityKey: key,
        contentHash: contentHashOf(record.text),
        status: 'candidate',
        relations: {
          ...(record.relations ?? {}),
          supersedes: [...new Set([...(record.relations?.supersedes ?? []), previous.id])],
          contradicts: record.relations?.contradicts ?? [],
          derivedFrom: record.relations?.derivedFrom ?? [],
        },
      },
    })
  }

  for (const [key, previous] of existingByKey) {
    if (incomingByKey.has(key)) continue
    counts.missing += 1
    entries.push({ state: 'missing', op: 'propose_stale', at: now, revision, id: previous.id, identityKey: key })
  }
  counts.total = entries.length
  return { counts, entries }
}
