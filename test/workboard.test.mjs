import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'

import { boardStatus, bumpVersion, claimTask, readBoard, releaseTask } from '../lib/workboard.js'
import { tempDir, removeDir } from './helpers.mjs'

test('workboard：claim 冲突、release、bump', () => {
  const dir = tempDir('workboard-')
  const file = path.join(dir, 'WORKBOARD.json')
  try {
    const a = claimTask(file, { title: 'A', files: ['lib/x.js'], owner: 's1', now: 1000 })
    assert.equal(a.ok, true)
    assert.equal(readBoard(file).version, null)

    const conflict = claimTask(file, { title: 'B', files: ['lib/x.js'], owner: 's2', now: 1001 })
    assert.equal(conflict.ok, false)
    assert.equal(conflict.reason, 'workboard_conflict')

    const other = claimTask(file, { title: 'C', files: ['lib/y.js'], owner: 's2', now: 1002 })
    assert.equal(other.ok, true)

    const wildcard = claimTask(file, { title: 'D', files: ['*'], owner: 's3', now: 1003 })
    assert.equal(wildcard.ok, false)
    assert.equal(wildcard.reason, 'workboard_conflict')

    const wrongOwner = releaseTask(file, { id: a.task.id, owner: 's2', now: 1004 })
    assert.equal(wrongOwner.ok, false)
    assert.equal(wrongOwner.reason, 'workboard_owner_mismatch')

    const done = releaseTask(file, { id: a.task.id, owner: 's1', status: 'done', now: 1005 })
    assert.equal(done.ok, true)
    assert.equal(done.task.status, 'done')

    const bumped = bumpVersion(file, { to: '0.77.0', owner: 's2', now: 1006 })
    assert.equal(bumped.ok, true)
    assert.equal(bumped.forced, false)
    assert.equal(boardStatus(file).version, '0.77.0')
    assert.equal(boardStatus(file).active.length, 1)

    // gate：没有 active claim 的 owner 不能 bump。
    const noClaim = bumpVersion(file, { to: '0.77.1', owner: 's1', now: 1007 })
    assert.equal(noClaim.ok, false)
    assert.equal(noClaim.reason, 'workboard_claim_required')

    // force 也必须给 reason。
    const noReason = bumpVersion(file, { to: '0.77.1', owner: 's1', force: true, now: 1008 })
    assert.equal(noReason.ok, false)
    assert.equal(noReason.reason, 'workboard_reason_required')

    const forced = bumpVersion(file, { to: '0.77.1', owner: 's1', force: true, reason: 'hotfix', now: 1009 })
    assert.equal(forced.ok, true)
    assert.equal(forced.forced, true)
    assert.equal(boardStatus(file).version, '0.77.1')

    // 版本只能往前。
    const lower = bumpVersion(file, { to: '0.77.0', owner: 's2', now: 1010 })
    assert.equal(lower.ok, false)
    assert.equal(lower.reason, 'version_not_increasing')

    const bad = bumpVersion(file, { to: 'nope', owner: 's1' })
    assert.equal(bad.ok, false)
    assert.equal(bad.reason, 'bad_version')
  } finally { removeDir(dir) }
})
