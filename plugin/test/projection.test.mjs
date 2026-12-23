// test/projection.test.mjs — session projection 'kt-rewind' 纯折叠与契约形状。

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  applyKtRewindProjection,
  initKtRewindProjection,
  ktRewindProjectionDefinition,
  ktRewindProjectionSchema,
  viewKtRewindProjection,
} from '../lib/projection.mjs'

function marker(seq, startSeq, endSeq, sourceKind = 'plugin:kt-rewind') {
  return {
    type: 'user/message',
    seq,
    time: 1000 + seq,
    data: { id: `m-${seq}`, role: 'user', content: [{ type: 'text', text: 'rewound' }], source: { kind: sourceKind } },
    surfaceOp: { op: 'replace', startSeq, endSeq },
  }
}

describe('kt-rewind 投影单元（纯折叠）', () => {
  it('init 形状为 {version:1, hidden:[]}', () => {
    assert.deepEqual(initKtRewindProjection(), { version: 1, hidden: [] })
  })

  it('无关事件原引用返回（零收益通知抑制）', () => {
    const state = initKtRewindProjection()
    for (const event of [
      { type: 'turn/start', seq: 0, data: { turn: 1 } },
      { type: 'user/message', seq: 1, data: { source: { kind: 'user' } }, surfaceOp: 'append' },
      { type: 'user/message', seq: 2, data: { source: { kind: 'plugin:kt-rewind' } }, surfaceOp: 'append' },
      { type: 'assistant/message', seq: 3, data: { source: { kind: 'plugin:kt-rewind' } }, surfaceOp: { op: 'replace', startSeq: 1, endSeq: 2 } },
    ]) {
      assert.equal(applyKtRewindProjection(state, event), state)
    }
  })

  it('折叠 replace 标记事件为 hidden 区间（startSeq/endSeq 来自 surfaceOp，markerSeq 为事件 seq）', () => {
    let state = initKtRewindProjection()
    state = applyKtRewindProjection(state, marker(5, 1, 4))
    assert.deepEqual(state, { version: 1, hidden: [{ startSeq: 1, endSeq: 4, markerSeq: 5 }] })
    state = applyKtRewindProjection(state, marker(9, 6, 8))
    assert.deepEqual(state, {
      version: 1,
      hidden: [
        { startSeq: 1, endSeq: 4, markerSeq: 5 },
        { startSeq: 6, endSeq: 8, markerSeq: 9 },
      ],
    })
  })

  it('wire 视图返回状态本身并通过 schema 校验；非法形状被拒', () => {
    let state = initKtRewindProjection()
    state = applyKtRewindProjection(state, marker(5, 1, 4))
    assert.equal(viewKtRewindProjection(state), state)
    assert.equal(ktRewindProjectionSchema.safeParse(state).success, true)
    assert.equal(ktRewindProjectionSchema.safeParse({ version: 2, hidden: [] }).success, false)
    assert.equal(ktRewindProjectionSchema.safeParse({ version: 1, hidden: [{ startSeq: 1 }] }).success, false)
    assert.equal(ktRewindProjectionSchema.safeParse({ hidden: [] }).success, false)
  })

  it('定义符合注册契约：key=kt-rewind，stateVersion 非负整数，wire 齐全', () => {
    assert.equal(ktRewindProjectionDefinition.key, 'kt-rewind')
    assert.equal(Number.isInteger(ktRewindProjectionDefinition.stateVersion), true)
    assert.equal(ktRewindProjectionDefinition.stateVersion >= 0, true)
    assert.equal(typeof ktRewindProjectionDefinition.init, 'function')
    assert.equal(typeof ktRewindProjectionDefinition.apply, 'function')
    assert.equal(typeof ktRewindProjectionDefinition.wire.view, 'function')
    assert.equal(typeof ktRewindProjectionDefinition.wire.viewSchema.parse, 'function')
  })
})

describe('handoff 提示折叠', () => {
  const record = (seq, data, overrides = {}) => ({
    type: 'plugin:kt-rewind/handoff', seq, time: 1000 + seq, ignorable: true, data, ...overrides,
  })

  it('折叠仅日志插件记录为 handoff {to,title,seq,time,open}，并保持 schema 通过', () => {
    let state = initKtRewindProjection()
    state = applyKtRewindProjection(state, record(7, { to: 'session-new', title: '交接 · A', open: true }))
    assert.deepEqual(state, {
      version: 1,
      hidden: [],
      handoff: { to: 'session-new', title: '交接 · A', seq: 7, time: 1007, open: true },
    })
    assert.equal(ktRewindProjectionSchema.safeParse(state).success, true)
    state = applyKtRewindProjection(state, record(8, { to: 'session-2', open: false }))
    assert.deepEqual(state.handoff, { to: 'session-2', title: '', seq: 8, time: 1008, open: false })
    state = applyKtRewindProjection(state, record(9, { to: 'session-3' }))
    assert.equal(state.handoff.open, true)
  })

  it('非法记录与普通事件返回原引用', () => {
    const state = initKtRewindProjection()
    for (const event of [
      record(1, { to: '', title: 'x' }),
      record(2, { to: 42 }),
      record(3, null),
      record(4, { to: 's' }, { seq: 1.5 }),
      { type: 'plugin:kt-rewind/handoff', seq: 5, time: 1, data: { to: 's' } },
      { type: 'plugin:kt-rewind/other', seq: 6, ignorable: true, data: { to: 's' } },
    ]) {
      assert.equal(applyKtRewindProjection(state, event), state)
    }
  })
})

describe('marker 分支保留已有 handoff 字段', () => {
  it('先折叠 handoff 再应用 replace marker，state.handoff 不丢失', () => {
    let state = initKtRewindProjection()
    state = applyKtRewindProjection(state, {
      type: 'plugin:kt-rewind/handoff', seq: 3, time: 1003, ignorable: true, data: { to: 'session-new', title: '交接 · A', open: true },
    })
    state = applyKtRewindProjection(state, marker(5, 1, 2))
    assert.deepEqual(state.handoff, { to: 'session-new', title: '交接 · A', seq: 3, time: 1003, open: true })
    assert.deepEqual(state.hidden, [{ startSeq: 1, endSeq: 2, markerSeq: 5 }])
    assert.equal(ktRewindProjectionSchema.safeParse(state).success, true)
  })
})
