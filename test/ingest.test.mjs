import test from 'node:test'
import assert from 'node:assert/strict'

import { planIngest } from '../lib/ingest.js'
import { contentHashOf } from '../lib/ledger.js'

const old = {
  id: 'mem-old',
  source: 'people',
  key: '林间',
  kind: 'memory',
  text: '林间喜欢晚安',
  status: 'active',
  contentHash: contentHashOf('林间喜欢晚安'),
}
const old2 = {
  id: 'mem-old2',
  source: 'people',
  key: '小灰',
  kind: 'memory',
  text: '小灰喜欢晚安',
  status: 'active',
  contentHash: contentHashOf('小灰喜欢晚安'),
}

test('planIngest：new / unchanged / changed / missing 四态', () => {
  const plan = planIngest({
    existing: [old, old2],
    incoming: [
      { id: 'mem-old', source: 'people', key: '林间', text: '林间喜欢晚安' },
      { id: 'mem-new', source: 'notes', key: 'n1', text: '买牛奶' },
      { id: 'mem-changed', source: 'people', key: '小灰', text: '小灰改口了' },
    ],
    now: '2026-12-05T00:00:00Z',
    revision: 5,
  })
  assert.deepEqual(plan.counts, { new: 1, unchanged: 1, changed: 1, missing: 0, total: 3 })
  const byState = Object.fromEntries(plan.entries.map((entry) => [entry.state, entry]))
  assert.equal(byState.new.op, 'propose_create')
  assert.equal(byState.new.record.status, 'candidate')
  assert.equal(byState.unchanged.op, 'seen')
  assert.equal(byState.unchanged.id, 'mem-old')
  assert.equal(byState.changed.op, 'propose_revise')
  assert.deepEqual(byState.changed.record.relations.supersedes, ['mem-old2'])
})

test('planIngest：上游消失 → propose_stale', () => {
  const plan = planIngest({ existing: [old], incoming: [], now: '2026-12-05T00:00:00Z', revision: 6 })
  assert.equal(plan.counts.missing, 1)
  assert.equal(plan.entries[0].op, 'propose_stale')
  assert.equal(plan.entries[0].identityKey, 'people:林间')
})
