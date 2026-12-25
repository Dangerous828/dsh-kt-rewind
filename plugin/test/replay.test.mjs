// test/replay.test.mjs — undo 重放规划的独立覆盖：多工具调用、降级、空归档、孤儿 result、snake_case。

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { planUndoReplay } from '../lib/replay.mjs'

const assistant = (seq, content) => ({
  type: 'assistant/message', seq,
  data: { turn: 1, step: 1, message: { id: `a${seq}`, role: 'assistant', content }, stream: [] },
})
const result = (seq, callId, text = 'ok') => ({
  type: 'tool/result', seq,
  data: { message: { id: `r${seq}`, role: 'tool', content: [{ type: 'text', text }], source: { callId } } },
})
const user = (seq, text) => ({
  type: 'user/message', seq,
  data: { id: `u${seq}`, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } },
})

describe('planUndoReplay 独立回归', () => {
  it('空归档：仍生成闭合 turn，0 恢复', () => {
    const plan = planUndoReplay([{ type: 'turn/start', data: { turn: 2 } }], [])
    assert.equal(plan.ok, true)
    assert.equal(plan.turn, 3)
    assert.equal(plan.restored, 0)
    assert.deepEqual(plan.events.map(event => event.type), ['turn/start', 'turn/end'])
  })

  it('多工具调用：camelCase 与 snake_case 都能识别，按序补 tool/call 与配对 tool/result', () => {
    const archived = [
      user(1, 'hi'),
      assistant(2, [
        { type: 'tool-call', id: 'c1', name: 'read', arguments: '{}' },
        { type: 'tool_call', id: 'c2', name: 'write', arguments: '{}' },
      ]),
      result(3, 'c1'),
      result(4, 'c2'),
    ]
    const plan = planUndoReplay([], archived)
    assert.equal(plan.ok, true)
    assert.equal(plan.degraded, 0)
    const types = plan.events.map(event => event.type)
    assert.deepEqual(types, [
      'turn/start', 'step/start', 'user/message', 'step/end',
      'step/start', 'assistant/message', 'tool/call', 'tool/call', 'tool/result', 'tool/result', 'step/end', 'turn/end',
    ])
    assert.deepEqual(plan.events.filter(event => event.type === 'tool/call').map(event => event.data.callId), ['c1', 'c2'])
    assert.deepEqual(plan.events.filter(event => event.type === 'tool/result').map(event => event.data.message.source.callId), ['c1', 'c2'])
    assert.equal(plan.restored, 4)
  })

  it('snake_case 工具调用有配对结果时不降级', () => {
    const plan = planUndoReplay([], [
      assistant(1, [{ type: 'tool_call', id: 'x1', name: 'ls', arguments: '{}' }]),
      result(2, 'x1'),
    ])
    assert.equal(plan.degraded, 0)
    assert.equal(plan.events.some(event => event.type === 'assistant/message'), true)
    assert.equal(plan.events.filter(event => event.type === 'tool/call').length, 1)
  })

  it('工具调用缺结果：降级为 user 文本摘要，不留下未闭合工具生命周期', () => {
    const plan = planUndoReplay([], [
      assistant(1, [{ type: 'text', text: '先查一下' }, { type: 'tool-call', id: 'missing', name: 'read', arguments: '{"p":1}' }]),
    ])
    assert.equal(plan.ok, true)
    assert.equal(plan.degraded, 1)
    assert.equal(plan.events.some(event => event.type === 'assistant/message'), false)
    assert.equal(plan.events.some(event => event.type === 'tool/call'), false)
    const degraded = plan.events.find(event => event.type === 'user/message')
    assert.match(degraded.data.content[0].text, /先查一下/u)
    assert.match(degraded.data.content[0].text, /调用工具 read/u)
  })

  it('孤儿 tool/result（无紧邻 assistant 或 callId 不匹配）被跳过', () => {
    const orphan = planUndoReplay([], [result(1, 'nobody')])
    assert.equal(orphan.restored, 0)
    assert.equal(orphan.skipped, 1)
    assert.equal(orphan.events.some(event => event.type === 'tool/result'), false)

    const mismatch = planUndoReplay([], [
      assistant(1, [{ type: 'tool-call', id: 'c1', name: 'read', arguments: '{}' }]),
      result(2, 'other'),
    ])
    assert.equal(mismatch.degraded, 1)
    assert.equal(mismatch.events.some(event => event.type === 'tool/result'), false)
  })
})


describe('undo 人设隔离', () => {
it('undo 重放跳过归档中的 system/message 与 developer/message，避免旧 preset persona 混入当前会话', () => {
  const archived = [
    { type: 'system/message', seq: 1, data: { message: { id: 's1', role: 'system', content: [{ type: 'text', text: 'You are preset A persona' }], source: { kind: 'system-prompt' } } } },
    user(2, '真实用户问题'),
    { type: 'developer/message', seq: 3, data: { message: { id: 'd3', role: 'developer', content: [{ type: 'text', text: 'dev' }], source: { kind: 'system-prompt' } } } },
  ]
  const plan = planUndoReplay([{ type: 'turn/start', data: { turn: 5 } }], archived)
  assert.equal(plan.ok, true)
  const types = plan.events.map(e => e.type)
  assert.ok(!types.includes('system/message'))
  assert.ok(!types.includes('developer/message'))
  assert.ok(plan.events.some(e => e.type === 'user/message'))
  assert.ok(plan.skipped >= 2)
})
})
