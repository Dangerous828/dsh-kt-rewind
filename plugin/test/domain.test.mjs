// test/domain.test.mjs — 'kt-rewind' 存储领域声明与记录 schema。

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { ktRewindCheckpointSchema, ktRewindDomainSpec } from '../lib/domain.mjs'

describe("'kt-rewind' 存储领域", () => {
  it('name/version/表/global 槽声明正确', () => {
    assert.equal(ktRewindDomainSpec.name, 'kt_rewind')
    assert.equal(ktRewindDomainSpec.version, 1)
    assert.deepEqual(Object.keys(ktRewindDomainSpec.tables), ['checkpoints'])
    assert.equal(typeof ktRewindDomainSpec.global.schema.parse, 'function')
    assert.deepEqual(ktRewindDomainSpec.global.initial, { shortCounters: {} })
  })

  it('检查点记录形状 {id, short, sessionId, seq, time, kind, preview}', () => {
    const record = { id: 'cp-1', short: 1, sessionId: 's1', seq: 3, time: 1000, kind: 'auto', preview: '你好' }
    assert.equal(ktRewindCheckpointSchema.safeParse(record).success, true)
    assert.equal(ktRewindCheckpointSchema.safeParse({ ...record, short: undefined }).success, true, '缺号旧记录可读')
    assert.equal(ktRewindCheckpointSchema.safeParse({ ...record, seq: -1 }).success, false)
    assert.equal(ktRewindCheckpointSchema.safeParse({ ...record, kind: 'other' }).success, false)
    assert.equal(ktRewindCheckpointSchema.safeParse({ ...record, preview: undefined }).success, false)
  })
})
