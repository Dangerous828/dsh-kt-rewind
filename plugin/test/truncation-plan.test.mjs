// test/truncation-plan.test.mjs — 原地截断规划纯函数。

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  isLastRealUserMessage,
  isRewindMarkerEvent,
  planDelete,
  planDeleteTurn,
  planRewind,
  planRewindAfterMessage,
  planRetryTurn,
  planTruncation,
  seqsForStorage, computeUiHiddenSeqsForPlan, resolveTurnUserSeq } from '../lib/truncation-plan.mjs'

/** @param {Array<{type: string, data?: unknown}>} entries */
function makeLog(entries) {
  return entries.map((entry, seq) => ({ seq, ...entry }))
}

function fixture() {
  const events = makeLog([
    { type: 'system/message', data: {} },      // 0 ← surface node 0 (system prompt)
    { type: 'user/message', data: { text: 'u1', source: { kind: 'user' } } }, // 1
    { type: 'assistant/message', data: { text: 'a1' } }, // 2
    { type: 'tool/result', data: { text: 't1' } }, // 3
    { type: 'user/message', data: { text: 'u2', source: { kind: 'user' } } }, // 4
    { type: 'assistant/message', data: { text: 'a2' } }, // 5
  ])
  return { events, surface: [0, 1, 2, 3, 4, 5] }
}

describe('planRewind（回退到检查点）', () => {
  it('从目标用户消息到当前 surface 末尾，包含中间 assistant/tool 节点', () => {
    const { events, surface } = fixture()
    const plan = planRewind(events, surface, 4)
    assert.equal(plan.ok, true)
    assert.equal(plan.mode, 'rewind')
    assert.equal(plan.startSeq, 4)
    assert.equal(plan.endSeq, 5)
    assert.deepEqual(plan.shadowedSeqs, [4, 5])
    assert.equal(plan.affected, 2)
  })

  it('回退到首条用户消息时永不覆盖 surface 节点 0（system prompt）', () => {
    const { events, surface } = fixture()
    const plan = planRewind(events, surface, 1)
    assert.equal(plan.ok, true)
    assert.equal(plan.startSeq, 1)
    assert.equal(plan.endSeq, 5)
    assert.equal(plan.shadowedSeqs.includes(0), false)
    assert.equal(plan.shadowedSeqs[0], 1)
    assert.equal(plan.affected, 5)
  })

  it('目标是受保护的 surface 节点 0 → PROTECTED_NODE', () => {
    const { events, surface } = fixture()
    const plan = planRewind(events, surface, 0)
    assert.equal(plan.ok, false)
    assert.equal(plan.error.code, 'PROTECTED_NODE')
  })

  it('目标不是用户消息 → TARGET_NOT_USER_MESSAGE', () => {
    const { events, surface } = fixture()
    const plan = planRewind(events, surface, 2)
    assert.equal(plan.ok, false)
    assert.equal(plan.error.code, 'TARGET_NOT_USER_MESSAGE')
  })

  it('目标已被遮蔽（在日志但不在 surface）→ TARGET_SHADOWED', () => {
    const { events } = fixture()
    const plan = planRewind(events, [0, 4, 5], 2)
    assert.equal(plan.ok, false)
    assert.equal(plan.error.code, 'TARGET_SHADOWED')
    assert.match(plan.error.message, /遮蔽|回退/u)
  })

  it('目标不在日志也不在 surface → TARGET_NOT_FOUND', () => {
    const { events, surface } = fixture()
    const plan = planRewind(events, surface, 99)
    assert.equal(plan.ok, false)
    assert.equal(plan.error.code, 'TARGET_NOT_FOUND')
  })

  it('非法输入返回结构化错误而不是抛出', () => {
    const plan = planRewind(null, [], 1)
    assert.equal(plan.ok, false)
    assert.equal(plan.error.code, 'INVALID_INPUT')
    const bad = planRewind([], [0], -1)
    assert.equal(bad.ok, false)
    assert.equal(bad.error.code, 'INVALID_TARGET')
  })
})

describe('planDelete（删除单条）', () => {
  function deleteFixture() {
    const events = makeLog([
      { type: 'system/message', data: {} }, // 0
      { type: 'user/message', data: { source: { kind: 'user' } } }, // 1 u1
      { type: 'assistant/message', data: {} }, // 2 a1
      { type: 'tool/result', data: {} }, // 3 t1
      { type: 'tool/result', data: {} }, // 4 t2
      { type: 'assistant/message', data: {} }, // 5 a2
      { type: 'tool/result', data: {} }, // 6 t3
      { type: 'user/message', data: { source: { kind: 'user' } } }, // 7 u2
      { type: 'assistant/message', data: {} }, // 8 a3
    ])
    return { events, surface: events.map(event => event.seq) }
  }

  it('删除用户消息只覆盖该节点自身', () => {
    const { events, surface } = deleteFixture()
    const plan = planDelete(events, surface, 1)
    assert.equal(plan.ok, true)
    assert.equal(plan.mode, 'delete')
    assert.equal(plan.startSeq, 1)
    assert.equal(plan.endSeq, 1)
    assert.deepEqual(plan.shadowedSeqs, [1])
  })

  it('删除 assistant 消息连同其后的 tool/result 节点组，直到下一个 user/assistant 之前', () => {
    const { events, surface } = deleteFixture()
    const first = planDelete(events, surface, 2)
    assert.equal(first.ok, true)
    assert.deepEqual(first.shadowedSeqs, [2, 3, 4])
    assert.equal(first.startSeq, 2)
    assert.equal(first.endSeq, 4)
    const second = planDelete(events, surface, 5)
    assert.equal(second.ok, true)
    assert.deepEqual(second.shadowedSeqs, [5, 6])
  })

  it('删除后续用户消息只覆盖自身，后续消息保留', () => {
    const { events, surface } = deleteFixture()
    const plan = planDelete(events, surface, 7)
    assert.equal(plan.ok, true)
    assert.deepEqual(plan.shadowedSeqs, [7])
    assert.equal(plan.endIndex, 7)
  })

  it('节点 0 受保护；非 user/assistant 目标不支持；已遮蔽目标报错', () => {
    const { events, surface } = deleteFixture()
    assert.equal(planDelete(events, surface, 0).error.code, 'PROTECTED_NODE')
    assert.equal(planDelete(events, surface, 3).error.code, 'UNSUPPORTED_TARGET')
    const shadowed = planDelete(events, [0, 1, 5, 6, 7, 8], 2)
    assert.equal(shadowed.ok, false)
    assert.equal(shadowed.error.code, 'TARGET_SHADOWED')
  })
})

describe('planTruncation / seqsForStorage / isRewindMarkerEvent', () => {
  it('planTruncation 按 mode 分派', () => {
    const { events, surface } = fixture()
    assert.equal(planTruncation(events, surface, 4, 'rewind').endSeq, 5)
    assert.equal(planTruncation(events, surface, 4, 'delete').endSeq, 4)
  })

  it('seqsForStorage：3 个及以上连续 seq 时把最后一个放最前', () => {
    assert.deepEqual(seqsForStorage([1, 2, 3]), [3, 1, 2])
    assert.deepEqual(seqsForStorage([1, 2, 3, 4]), [4, 1, 2, 3])
    assert.deepEqual(seqsForStorage([1, 2]), [1, 2])
    assert.deepEqual(seqsForStorage([]), [])
  })

  it('isRewindMarkerEvent 只认本插件 replace 标记', () => {
    const marker = {
      type: 'user/message',
      seq: 9,
      data: { source: { kind: 'plugin:kt-rewind' } },
      surfaceOp: { op: 'replace', startSeq: 1, endSeq: 8 },
    }
    assert.equal(isRewindMarkerEvent(marker), true)
    assert.equal(isRewindMarkerEvent({ ...marker, surfaceOp: 'append' }), false)
    assert.equal(isRewindMarkerEvent({ ...marker, data: { source: { kind: 'user' } } }), false)
    assert.equal(isRewindMarkerEvent({ ...marker, type: 'assistant/message' }), false)
    assert.equal(isRewindMarkerEvent(null), false)
  })
})


describe('planDeleteTurn（删除整轮）', () => {
  function turnLog() {
    const events = makeLog([
      { type: 'system/message', data: {} }, // 0 system prompt
      { type: 'user/message', data: { id: 'u1', role: 'user', content: [{ type: 'text', text: '第一轮问题' }], source: { kind: 'user' } } }, // 1
      { type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text: '第一轮回答' }] } } }, // 2
      { type: 'tool/result', data: { message: { role: 'tool', content: [{ type: 'text', text: '工具结果' }] } } }, // 3
      { type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text: '补充回答' }] } } }, // 4
      { type: 'user/message', data: { id: 'u2', role: 'user', content: [{ type: 'text', text: '第二轮问题' }], source: { kind: 'user' } } }, // 5
      { type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text: '第二轮回答' }] } } }, // 6
    ])
    return { events, surface: [0, 1, 2, 3, 4, 5, 6] }
  }

  it('从目标用户消息删到下一个真实用户消息之前（含助手回复与工具结果），后续轮保留', () => {
    const { events, surface } = turnLog()
    const plan = planDeleteTurn(events, surface, 1)
    assert.equal(plan.ok, true)
    assert.equal(plan.mode, 'delete-turn')
    assert.equal(plan.startSeq, 1)
    assert.equal(plan.endSeq, 4)
    assert.deepEqual(plan.shadowedSeqs, [1, 2, 3, 4])
    assert.equal(plan.affected, 4)
    assert.equal(plan.shadowedSeqs.includes(5), false, '下一轮用户消息保留')
    assert.equal(plan.shadowedSeqs.includes(0), false, 'system prompt 保留')
  })

  it('删除最后一轮：到 surface 末尾', () => {
    const { events, surface } = turnLog()
    const plan = planDeleteTurn(events, surface, 5)
    assert.equal(plan.ok, true)
    assert.deepEqual(plan.shadowedSeqs, [5, 6])
    assert.equal(plan.endIndex, 6)
  })

  it('跨越旧的回退标记时才停止在下一个真实用户消息，标记本身随轮删除', () => {
    const events = makeLog([
      { type: 'system/message', data: {} }, // 0
      { type: 'user/message', data: { source: { kind: 'user' } } }, // 1
      { type: 'assistant/message', data: { message: { role: 'assistant', content: [] } } }, // 2
      { type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: '已回退' }], source: { kind: 'plugin:kt-rewind' } } }, // 3 marker
      { type: 'user/message', data: { source: { kind: 'user' } } }, // 4
      { type: 'assistant/message', data: { message: { role: 'assistant', content: [] } } }, // 5
    ])
    const surface = [0, 1, 2, 3, 4, 5]
    const plan = planDeleteTurn(events, surface, 1)
    assert.equal(plan.ok, true)
    assert.deepEqual(plan.shadowedSeqs, [1, 2, 3])
    assert.equal(isLastRealUserMessage(events, surface, 1), false)
    assert.equal(isLastRealUserMessage(events, surface, 4), true)
  })

  it('助手回复归位所属轮提问，其它非提问/非回复类型、宿主注入、节点 0、已遮蔽目标均结构化拒绝', () => {
    const { events, surface } = turnLog()
    const assistantTarget = planDeleteTurn(events, surface, 2)
    assert.equal(assistantTarget.ok, true)
    assert.deepEqual(assistantTarget.shadowedSeqs, [1, 2, 3, 4], '从助手回复点删除整轮应包含所属轮用户提问与全部助手回复')
    const toolResultOnly = planDeleteTurn(events, surface, 3)
    assert.equal(toolResultOnly.ok, false)
    assert.equal(toolResultOnly.error.code, 'UNSUPPORTED_TARGET')
    const injected = makeLog([
      { type: 'system/message', data: {} },
      { type: 'user/message', data: { source: { kind: 'runtime-context' }, content: [{ type: 'text', text: '注入' }] } },
      { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '真实' }] } },
    ])
    const injectedTarget = planDeleteTurn(injected, [0, 1, 2], 1)
    assert.equal(injectedTarget.ok, false)
    assert.equal(injectedTarget.error.code, 'TARGET_NOT_REAL_USER_MESSAGE')
    const nodeZero = planDeleteTurn(events, surface, 0)
    assert.equal(nodeZero.ok, false)
    assert.equal(nodeZero.error.code, 'PROTECTED_NODE')
    const shadowed = planDeleteTurn(events, [0, 5, 6], 1)
    assert.equal(shadowed.ok, false)
    assert.equal(shadowed.error.code, 'TARGET_SHADOWED')
    // 非真实用户消息不算作最后一条用户消息的边界
    assert.equal(isLastRealUserMessage(events, surface, 5), true)
    assert.equal(isLastRealUserMessage(events, [0, 1, 2], 1), true)
  })
})


describe('planRewindAfterMessage（回退到此，保留目标消息）', () => {
  it('用户消息保留，只移除它之后的 surface 节点', () => {
    const { events, surface } = fixture()
    const plan = planRewindAfterMessage(events, surface, 1)
    assert.equal(plan.ok, true)
    assert.equal(plan.mode, 'rewind')
    assert.equal(plan.startSeq, 2)
    assert.equal(plan.endSeq, 5)
    assert.deepEqual(plan.shadowedSeqs, [2, 3, 4, 5])
    assert.equal(plan.affected, 4)
    assert.equal(plan.shadowedSeqs.includes(1), false, '选中的用户消息保留')
    assert.equal(plan.shadowedSeqs.includes(0), false, 'system prompt 保留')
  })

  it('助手消息保留（连同其后的工具结果组），只移除再后面的节点', () => {
    const { events, surface } = fixture()
    const plan = planRewindAfterMessage(events, surface, 2)
    assert.equal(plan.ok, true)
    assert.deepEqual(plan.shadowedSeqs, [4, 5])
    assert.equal(plan.startIndex, 4)
    assert.equal(plan.affected, 2)
  })

  it('选中的助手消息带工具调用时连同其后的 tool/result 组一起保留；缺结果则拒绝', () => {
    const events = makeLog([
      { type: 'system/message', data: {} }, // 0
      { type: 'user/message', data: { source: { kind: 'user' } } }, // 1
      { type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 't' }] } } }, // 2
      { type: 'tool/result', data: { message: { role: 'tool', content: [{ type: 'text', text: '工具结果' }], source: { callId: 'c1' } } } }, // 3
      { type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text: '最终回答' }] } } }, // 4
      { type: 'user/message', data: { source: { kind: 'user' } } }, // 5
      { type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text: '下一轮' }] } } }, // 6
    ])
    const surface = [0, 1, 2, 3, 4, 5, 6]
    const plan = planRewindAfterMessage(events, surface, 2)
    assert.equal(plan.ok, true)
    assert.deepEqual(plan.shadowedSeqs, [4, 5, 6], '工具结果 #3 保留，只移除其后的最终回答与下一轮')
    const missing = planRewindAfterMessage(events, [0, 1, 2, 4, 5, 6], 2)
    assert.equal(missing.ok, false)
    assert.equal(missing.error.code, 'TOOL_RESULT_MISSING')
  })

  it('目标已是最后一条 → EMPTY_RANGE；非 user/assistant、节点 0、已遮蔽均结构化拒绝', () => {
    const { events, surface } = fixture()
    const empty = planRewindAfterMessage(events, surface, 5)
    assert.equal(empty.ok, false)
    assert.equal(empty.error.code, 'EMPTY_RANGE')
    const unsupported = planRewindAfterMessage(events, surface, 3)
    assert.equal(unsupported.ok, false)
    assert.equal(unsupported.error.code, 'UNSUPPORTED_TARGET')
    const nodeZero = planRewindAfterMessage(events, surface, 0)
    assert.equal(nodeZero.ok, false)
    assert.equal(nodeZero.error.code, 'PROTECTED_NODE')
    const shadowed = planRewindAfterMessage(events, [0, 1, 2, 4, 5], 3)
    assert.equal(shadowed.ok, false)
    assert.equal(shadowed.error.code, 'TARGET_SHADOWED')
  })
})

describe('目标必须是真实用户消息（planRewindAfterMessage / planDelete）', () => {
  it('注入的 user/message 不能作为删除单条或回退到的目标', () => {
    const events = makeLog([
      { type: 'system/message', data: {} },
      { type: 'user/message', data: { source: { kind: 'runtime-context' }, content: [{ type: 'text', text: '注入' }] } },
      { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '真实' }] } },
      { type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text: '回答' }] } } },
    ])
    const surface = [0, 1, 2, 3]
    const del = planDelete(events, surface, 1)
    assert.equal(del.ok, false)
    assert.equal(del.error.code, 'TARGET_NOT_REAL_USER_MESSAGE')
    const after = planRewindAfterMessage(events, surface, 1)
    assert.equal(after.ok, false)
    assert.equal(after.error.code, 'TARGET_NOT_REAL_USER_MESSAGE')
  })
})

describe('planRewindAfterMessage 工具调用完整性（多调用 / snake_case）', () => {
  it('多个工具调用必须全部有 callId 匹配的结果，缺一个即拒绝', () => {
    const events = makeLog([
      { type: 'system/message', data: {} },
      { type: 'user/message', data: { source: { kind: 'user' } } },
      { type: 'assistant/message', data: { message: { role: 'assistant', content: [
        { type: 'tool-call', id: 'c1', name: 'a' },
        { type: 'tool_call', id: 'c2', name: 'b' },
      ] } } },
      { type: 'tool/result', data: { message: { role: 'tool', source: { callId: 'c1' }, content: [] } } },
      { type: 'tool/result', data: { message: { role: 'tool', source: { callId: 'c2' }, content: [] } } },
      { type: 'user/message', data: { source: { kind: 'user' } } },
    ])
    const surface = [0, 1, 2, 3, 4, 5]
    const ok = planRewindAfterMessage(events, surface, 2)
    assert.equal(ok.ok, true)
    assert.deepEqual(ok.shadowedSeqs, [5])
    const missingOne = planRewindAfterMessage(events, [0, 1, 2, 3, 5], 2)
    assert.equal(missingOne.ok, false)
    assert.equal(missingOne.error.code, 'TOOL_RESULT_MISSING')
  })
})

describe('planRetryTurn', () => {
  it('从目标真实用户消息起替换到 surface 末尾（含该用户消息与后续轮次）', () => {
    const { events, surface } = fixture()
    const userSeq = 4
    const plan = planRetryTurn(events, surface, userSeq)
    assert.equal(plan.ok, true)
    assert.equal(plan.startSeq, userSeq)
    assert.equal(plan.endSeq, surface[surface.length - 1])
    assert.deepEqual(plan.shadowedSeqs, surface.filter(seq => seq >= userSeq))
  })

  it('拒绝非真实用户消息（注入的上下文消息）与 assistant 目标、已遮蔽目标', () => {
    const events = [
      { seq: 0, type: 'system/message', data: {} },
      { seq: 1, type: 'user/message', data: { text: 'ctx', source: { kind: 'plugin:context' } } },
      { seq: 2, type: 'assistant/message', data: { text: 'a' } },
    ]
    const nonReal = planRetryTurn(events, [0, 1, 2], 1)
    assert.equal(nonReal.ok, false)
    assert.equal(nonReal.error.code, 'TARGET_NOT_REAL_USER_MESSAGE')
    const assistant = planRetryTurn(events, [0, 1, 2], 2)
    assert.equal(assistant.ok, false)
  })
})


describe('删除整轮含 AI 内容、报错生命周期与助手目标解析', () => {
  const events = [
    { seq: 1, type: 'turn/start', data: { turn: 1 } },
    { seq: 2, type: 'step/start', data: { turn: 1, step: 1 } },
    { seq: 3, type: 'user/message', data: { source: { kind: 'user' } } },
    { seq: 4, type: 'assistant/message', data: { turn: 1, step: 1, message: { content: [] } } },
    { seq: 5, type: 'step/end', data: { turn: 1, step: 1 } },
    { seq: 6, type: 'turn/end', data: { turn: 1 } },
    { seq: 7, type: 'turn/start', data: { turn: 2 } },
    { seq: 8, type: 'step/start', data: { turn: 2, step: 1 } },
    { seq: 9, type: 'user/message', data: { source: { kind: 'user' } } },
    { seq: 10, type: 'user/message', data: { source: { kind: 'time-context' } } },
    { seq: 11, type: 'assistant/attempt', data: { turn: 2, step: 1 } },
    { seq: 12, type: 'step/end', data: { turn: 2, step: 1 } },
    { seq: 13, type: 'turn/end', data: { turn: 2, reason: { kind: 'error' } } },
    { seq: 14, type: 'turn/start', data: { turn: 3 } },
    { seq: 15, type: 'step/start', data: { turn: 3, step: 1 } },
    { seq: 16, type: 'user/message', data: { source: { kind: 'user' } } },
    { seq: 17, type: 'assistant/message', data: { turn: 3, step: 1, message: { content: [] } } },
  ]
  const surface = [3, 4, 9, 10, 16, 17]

  it('删除失败空轮：UI 精确隐藏集合包含 turn/start、assistant/attempt、turn/end 报错生命周期，且不包含前后轮 seq', () => {
    const plan = planDeleteTurn(events, surface, 9)
    assert.equal(plan.ok, true)
    assert.deepEqual(plan.shadowedSeqs, [9, 10])
    const uiSeqs = computeUiHiddenSeqsForPlan(events, plan, 'delete-turn', surface)
    assert.ok(!uiSeqs.includes(999))
    for (const expected of [7, 9, 10, 11, 13]) assert.ok(uiSeqs.includes(expected), '应隐藏 ' + expected)
    for (const untouched of [1, 3, 4, 14, 16, 17]) assert.ok(!uiSeqs.includes(untouched), '不应误伤相邻轮 ' + untouched)
  })

  it('在助手回复 seq 上点删除整轮：自动定位所属轮用户提问并把整轮 AI 回答一并纳入删除', () => {
    assert.equal(resolveTurnUserSeq(events, surface, 17), 16)
    const plan = planDeleteTurn(events, surface, 17)
    assert.equal(plan.ok, true)
    assert.deepEqual(plan.shadowedSeqs, [16, 17], '包含用户提问与 AI 回答')
  })
})
