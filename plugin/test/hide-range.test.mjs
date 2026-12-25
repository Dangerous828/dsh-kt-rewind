// test/hide-range.test.mjs — 回退 / 重试 / 撤回后的界面隐藏区间。
//
// 缺陷：rewind 只隐藏 surface 节点，失败轮次的 turn/start、step/start|end、assistant/attempt、
// turn/end 等非 surface 生命周期事件排在最后一个 surface 节点之后，落在 replace 区间外，
// 界面上的「本轮运行失败」报错卡（锚在 turn/end）因此残留。
//
// fixture 取自真实会话日志的「事件类型 + seq」切片（已脱敏：不含任何消息正文），
// 只保留定位回合所需的事件类型与序号。

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { computeUiHiddenSeqsForRange } from '../lib/truncation-plan.mjs'
import {
  applyKtRewindProjection,
  initKtRewindProjection,
  ktRewindProjectionSchema,
} from '../lib/projection.mjs'
import {
  appendAssistantMessage,
  appendUserMessage,
  executeCommand,
  mountPlugin,
  runTurn,
  settle,
  waitForRecords,
} from './helpers/ctx-harness.mjs'

const SESSION_ID = 'session-under-test'

/**
 * 真实日志切片：[seq, 事件类型]（脱敏，无正文）。
 * 回合 1 = seq 9..61（正常完成）；回合 2 = 62..68（报错）；回合 3 = 70..76（报错）；
 * 回合 4 = 78..84（报错，turn/end=84）；seq 86 是回退到 seq 14 的 replace 标记。
 */
const LOG = [
  [5, 'model/selection'],
  [6, 'model/selection'],
  [7, 'agent-preset/selected'],
  [8, 'agent/inbox/spliced'],
  [9, 'turn/start'],
  [10, 'agent/inbox/spliced'],
  [11, 'step/start'],
  [12, 'system/message'],
  [13, 'user/message'],
  [14, 'user/message'],
  [15, 'user/message'],
  [16, 'user/message'],
  [17, 'user/message'],
  [18, 'user/message'],
  [19, 'user/message'],
  [20, 'request/header'],
  [21, 'request/context'],
  [22, 'session/title'],
  [23, 'session/title-llm-request'],
  [24, 'assistant/message'],
  [25, 'tool/call'],
  [26, 'tool/result'],
  [27, 'step/end'],
  [28, 'step/start'],
  [29, 'assistant/message'],
  [30, 'tool/call'],
  [31, 'tool/result'],
  [32, 'step/end'],
  [33, 'step/start'],
  [34, 'session/title'],
  [35, 'agent/inbox/spliced'],
  [36, 'assistant/message'],
  [37, 'tool/call'],
  [38, 'tool/result'],
  [39, 'step/end'],
  [40, 'step/start'],
  [41, 'assistant/message'],
  [42, 'tool/call'],
  [43, 'tool/result'],
  [44, 'step/end'],
  [45, 'step/start'],
  [46, 'assistant/message'],
  [47, 'tool/call'],
  [48, 'subagent/catalog'],
  [49, 'tool/result'],
  [50, 'step/end'],
  [51, 'step/start'],
  [52, 'assistant/message'],
  [53, 'tool/call'],
  [54, 'tool/call'],
  [55, 'tool/result'],
  [56, 'tool/result'],
  [57, 'step/end'],
  [58, 'step/start'],
  [59, 'assistant/message'],
  [60, 'step/end'],
  [61, 'turn/end'],
  [62, 'turn/start'],
  [63, 'agent/inbox/spliced'],
  [64, 'step/start'],
  [65, 'user/message'],
  [66, 'assistant/attempt'],
  [67, 'step/end'],
  [68, 'turn/end'],
  [69, 'agent/inbox/spliced'],
  [70, 'turn/start'],
  [71, 'agent/inbox/spliced'],
  [72, 'step/start'],
  [73, 'user/message'],
  [74, 'assistant/attempt'],
  [75, 'step/end'],
  [76, 'turn/end'],
  [77, 'agent/inbox/spliced'],
  [78, 'turn/start'],
  [79, 'agent/inbox/spliced'],
  [80, 'step/start'],
  [81, 'user/message'],
  [82, 'assistant/attempt'],
  [83, 'step/end'],
  [84, 'turn/end'],
  [85, 'model/selection'],
  [86, 'user/message'],
  [87, 'agent/inbox/spliced'],
  [88, 'turn/start'],
  [89, 'agent/inbox/spliced'],
  [90, 'step/start'],
  [91, 'system/message'],
  [92, 'user/message'],
  [93, 'user/message'],
  [94, 'user/message'],
  [95, 'user/message'],
]

const EVENTS = LOG.map(([seq, type]) => ({ seq, type, data: {} }))
/** 被回退遮蔽的 surface 节点（seq 14..81 区间内的消息/工具结果）。 */
const SHADOWED = [14, 15, 16, 17, 18, 19, 24, 26, 29, 31, 36, 38, 41, 43, 46, 49, 52, 55, 56, 59, 65, 73, 81]
/** 回退后的 surface：区间之前的节点 12、13 与 replace 标记 86。 */
const SURFACE_AFTER = [12, 13, 86]

function rewindPlan() {
  return { startSeq: 14, endSeq: 81, shadowedSeqs: SHADOWED }
}

describe('回退区间的界面隐藏集合：失败轮次的 turn/end 必须进入隐藏集合', () => {
  it('真实日志切片：回退到 seq 14 后，最后一轮（78..84）的收尾事件与报错 turn/end 都被隐藏', () => {
    const seqs = computeUiHiddenSeqsForRange(EVENTS, rewindPlan(), SURFACE_AFTER)
    for (const expected of [9, 11, 78, 80, 82, 83, 84]) {
      assert.ok(seqs.includes(expected), `应隐藏 seq ${expected}`)
    }
    for (const shadowed of SHADOWED) {
      assert.ok(seqs.includes(shadowed), `应隐藏被回退的 surface 节点 ${shadowed}`)
    }
  })

  it('相邻回合不被误吞：标记之后的回合（88 起）、区间之前的收尾（8 及更早）与仍可见的 surface 节点都不隐藏', () => {
    const seqs = computeUiHiddenSeqsForRange(EVENTS, rewindPlan(), SURFACE_AFTER)
    for (const untouched of [5, 6, 7, 8, 12, 13, 85, 86, 87, 88, 89, 90, 91, 92, 93, 94, 95]) {
      assert.ok(!seqs.includes(untouched), `不应隐藏 seq ${untouched}`)
    }
  })

  it('只吃与区间重叠的回合：区间终点后已开新回合时不向后扩展', () => {
    const events = [
      { seq: 1, type: 'turn/start' },
      { seq: 2, type: 'step/start' },
      { seq: 3, type: 'user/message' },
      { seq: 4, type: 'assistant/message' },
      { seq: 5, type: 'step/end' },
      { seq: 6, type: 'turn/end' },
      { seq: 7, type: 'turn/start' },
      { seq: 8, type: 'step/start' },
      { seq: 9, type: 'user/message' },
      { seq: 10, type: 'assistant/attempt' },
      { seq: 11, type: 'step/end' },
      { seq: 12, type: 'turn/end' },
    ]
    const seqs = computeUiHiddenSeqsForRange(events, { startSeq: 3, endSeq: 4, shadowedSeqs: [3, 4] }, [3, 4, 9])
    for (const expected of [1, 2, 5, 6]) assert.ok(seqs.includes(expected), `应隐藏 seq ${expected}`)
    for (const untouched of [7, 8, 9, 10, 11, 12]) assert.ok(!seqs.includes(untouched), `不应隐藏 seq ${untouched}`)
  })

  it('区间终点本身是 turn/end 时不再向后扩展；空/非法规划不抛错', () => {
    const events = [
      { seq: 1, type: 'turn/start' },
      { seq: 2, type: 'user/message' },
      { seq: 3, type: 'turn/end' },
      { seq: 4, type: 'turn/start' },
      { seq: 5, type: 'user/message' },
      { seq: 6, type: 'turn/end' },
    ]
    const seqs = computeUiHiddenSeqsForRange(events, { startSeq: 2, endSeq: 3, shadowedSeqs: [2] }, [2, 5])
    assert.deepEqual(seqs, [1, 2, 3])
    assert.deepEqual(computeUiHiddenSeqsForRange(undefined, undefined), [])
    assert.deepEqual(computeUiHiddenSeqsForRange(events, { shadowedSeqs: [2] }), [2])
  })
})

describe('投影合并：同一 markerSeq 的标记区间与 hide-range 记录取并集', () => {
  const marker = (seq, startSeq, endSeq) => ({
    type: 'user/message',
    seq,
    time: 1000 + seq,
    data: { id: `m-${seq}`, role: 'user', content: [{ type: 'text', text: 'rewound' }], source: { kind: 'plugin:kt-rewind' } },
    surfaceOp: { op: 'replace', startSeq, endSeq },
  })
  const hideRange = (seq, startSeq, endSeq, markerSeq, seqs) => ({
    type: 'plugin:kt-rewind/hide-range',
    seq,
    time: 1000 + seq,
    ignorable: true,
    data: { startSeq, endSeq, markerSeq, seqs },
  })

  it('先标记后记录：合并成一条带 seqs 的区间', () => {
    let state = initKtRewindProjection()
    state = applyKtRewindProjection(state, marker(86, 14, 81))
    state = applyKtRewindProjection(state, hideRange(87, 14, 81, 86, [9, 11, 84]))
    assert.deepEqual(state.hidden, [{ startSeq: 14, endSeq: 81, markerSeq: 86, seqs: [9, 11, 84] }])
    assert.equal(ktRewindProjectionSchema.safeParse(state).success, true)
  })

  it('先记录后标记（重放/换代缓存顺序不同）：不产生重复区间，seqs 不丢失', () => {
    let state = initKtRewindProjection()
    state = applyKtRewindProjection(state, hideRange(87, 14, 81, 86, [9, 11, 84]))
    state = applyKtRewindProjection(state, marker(86, 14, 81))
    assert.deepEqual(state.hidden, [{ startSeq: 14, endSeq: 81, markerSeq: 86, seqs: [9, 11, 84] }])
  })

  it('多条记录与不同 markerSeq：seqs 取并集、区间取并，其它区间各自保留', () => {
    let state = initKtRewindProjection()
    state = applyKtRewindProjection(state, marker(10, 2, 6))
    state = applyKtRewindProjection(state, hideRange(11, 2, 6, 10, [1, 3]))
    state = applyKtRewindProjection(state, hideRange(12, 2, 9, 10, [5, 7, 8]))
    state = applyKtRewindProjection(state, marker(20, 13, 18))
    assert.deepEqual(state.hidden, [
      { startSeq: 2, endSeq: 9, markerSeq: 10, seqs: [1, 3, 5, 7, 8] },
      { startSeq: 13, endSeq: 18, markerSeq: 20 },
    ])
  })

  it('旧日志（只有标记、没有 hide-range 记录）保持原形状，不报错', () => {
    let state = initKtRewindProjection()
    state = applyKtRewindProjection(state, marker(5, 1, 4))
    assert.deepEqual(state, { version: 1, hidden: [{ startSeq: 1, endSeq: 4, markerSeq: 5 }] })
    assert.equal(ktRewindProjectionSchema.safeParse(state).success, true)
  })
})

/** 批准确认门的 userQuestions mock。 */
function approvingQuestions() {
  return {
    async ask() {
      return { answers: [{ id: 'kt-rewind-confirm', selected: ['回退'] }] }
    },
  }
}

/**
 * 追加一个失败回合：turn/start → step/start → user → assistant/attempt → step/end → turn/end(error)。
 * @param {any} session - 会话。
 * @param {number} turn - 回合号。
 * @param {string} userText - 用户消息文本。
 * @returns {{userEvent: any, turnEndEvent: any}} 事件引用。
 */
function runFailedTurn(session, turn, userText) {
  session.append('turn/start', { turn })
  session.append('step/start', { turn, step: 1 })
  const userEvent = appendUserMessage(session, userText)
  session.append('assistant/attempt', { turn, step: 1 })
  session.append('step/end', { turn, step: 1 })
  const turnEndEvent = session.append('turn/end', {
    turn,
    reason: { kind: 'error', error: { message: '会话正在处理中，请稍后重试', code: 'PI_AI_ERROR' } },
  })
  return { userEvent, turnEndEvent }
}

describe('端到端：回退与重试都追加 hide-range 记录，失败轮次的 turn/end 被投影隐藏', () => {
  it('回退到第 1 轮后，投影 hidden 区间带 seqs 且包含失败回合的 turn/end', async () => {
    const app = await mountPlugin({ userQuestions: approvingQuestions() })
    runTurn(app.session, { turn: 1, includeSystem: true, systemText: 'SYSTEM-PROMPT-0', userText: 'u1', assistantText: 'a1' })
    const failed = runFailedTurn(app.session, 2, 'u2')
    await waitForRecords(app.records, SESSION_ID, 2)

    const result = await executeCommand(app.root, app.agent, '/kt-rewind 2')
    assert.equal(result.kind, 'success', result.text)

    await settle()
    const snapshot = app.root.sessionProjections.snapshot(app.session)
    const hidden = snapshot.values['kt-rewind'].hidden
    assert.equal(hidden.length, 1, '同一 markerSeq 的标记区间与 hide-range 记录已合并')
    assert.ok(Array.isArray(hidden[0].seqs), 'hide-range 记录带 seqs')
    assert.ok(hidden[0].seqs.includes(failed.turnEndEvent.seq), `seqs 应包含失败回合的 turn/end（seq ${failed.turnEndEvent.seq}）`)
    assert.ok(hidden[0].seqs.includes(failed.userEvent.seq))
    assert.equal(hidden[0].seqs.includes(app.session.snapshotEvents().find(e => e.type === 'system/message').seq), false, 'surface 节点 0 不隐藏')
    await app.dispose()
  })

  it('重试本轮回答后，失败回合的 turn/end 也进入隐藏集合', async () => {
    const app = await mountPlugin({
      services: { sessionController: { async prompt() { return undefined } } },
    })
    runTurn(app.session, { turn: 1, includeSystem: true, systemText: 'SYSTEM-PROMPT-0', userText: 'u1', assistantText: 'a1' })
    const failed = runFailedTurn(app.session, 2, 'u2')
    await waitForRecords(app.records, SESSION_ID, 2)

    const retry = await app.root.get('ktRewind').retryTurn(SESSION_ID, failed.userEvent.seq)
    assert.equal(retry.ok, true, retry.error)

    await settle()
    const snapshot = app.root.sessionProjections.snapshot(app.session)
    const hidden = snapshot.values['kt-rewind'].hidden
    assert.equal(hidden.length, 1)
    assert.ok(hidden[0].seqs.includes(failed.turnEndEvent.seq), `重试后 seqs 应包含失败回合的 turn/end（seq ${failed.turnEndEvent.seq}）`)
    await app.dispose()
  })

  it('删除单条沿用原口径：只补工具调用，不把整回合生命周期写进 seqs', async () => {
    const app = await mountPlugin({})
    const t1 = runTurn(app.session, { turn: 1, includeSystem: true, systemText: 'SYSTEM-PROMPT-0', userText: 'u1', assistantText: 'a1' })
    const assistant = appendAssistantMessage(app.session, 'a2', { turn: 2, step: 1, toolCalls: [{ id: 'call_1', name: 'test_tool', arguments: '{}' }] })
    await waitForRecords(app.records, SESSION_ID, 1)
    const result = await app.root.get('ktRewind').deleteMessage(SESSION_ID, assistant.seq)
    assert.equal(result.ok, true, result.error)
    await settle()
    const snapshot = app.root.sessionProjections.snapshot(app.session)
    const hidden = snapshot.values['kt-rewind'].hidden
    assert.equal(hidden.length, 1)
    assert.ok(Array.isArray(hidden[0].seqs))
    assert.ok(hidden[0].seqs.includes(assistant.seq))
    assert.equal(hidden[0].seqs.includes(t1.userEvent.seq), false, '删除单条不波及同回合的用户消息')
    await app.dispose()
  })
})
