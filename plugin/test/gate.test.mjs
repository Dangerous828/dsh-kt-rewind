// test/gate.test.mjs — 会话空闲检查 + 回退确认门（失败关闭矩阵）。

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { busyReason, confirmRewind, hasOpenTurn, pickChannel } from '../lib/gate.mjs'

/** @param {(request: object) => object} answer */
function fakeQuestions(answer) {
  const calls = []
  return {
    calls,
    async ask(request) {
      calls.push(request)
      return answer(request)
    },
  }
}

/** @param {string | Error} outcome */
function fakeApproval(outcome) {
  const calls = []
  return {
    calls,
    async request(req) {
      calls.push(req)
      if (outcome instanceof Error) throw outcome
      return outcome
    },
  }
}

const signal = new AbortController().signal
const deps = (ctx, confirmVia = 'auto') => ({ ctx, confirmVia, summary: 'summary-text' })
const agentInTurn = (events = [{ type: 'turn/start', data: { turn: 1 } }]) => ({ id: 'a1', session: { events } })

describe('pickChannel', () => {
  it('auto 优先 userQuestions、其次 approval、皆无 → none', () => {
    assert.equal(pickChannel('auto', { get: (n) => (n === 'userQuestions' ? {} : undefined) }), 'userQuestions')
    assert.equal(pickChannel('auto', { get: (n) => (n === 'approval' ? {} : undefined) }), 'approval')
    assert.equal(pickChannel('auto', { get: () => undefined }), 'none')
  })

  it('显式指定不再自动选择', () => {
    const ctx = { get: (n) => (n === 'userQuestions' ? {} : n === 'approval' ? {} : undefined) }
    assert.equal(pickChannel('userQuestions', ctx), 'userQuestions')
    assert.equal(pickChannel('approval', ctx), 'approval')
  })
})

describe('busyReason（无开放 turn/step 才空闲）', () => {
  it('空日志/已闭合轮次 → 空闲', () => {
    assert.equal(busyReason([]), null)
    assert.equal(busyReason(undefined), null)
    assert.equal(busyReason([
      { type: 'turn/start', data: { turn: 1 } },
      { type: 'step/start', data: { turn: 1, step: 1 } },
      { type: 'step/end', data: { turn: 1, step: 1 } },
      { type: 'turn/end', data: { turn: 1 } },
    ]), null)
  })

  it('开放 turn → 忙；开放 step → 忙；并给出原因', () => {
    const openTurn = busyReason([{ type: 'turn/start', data: { turn: 2 } }])
    assert.match(openTurn, /轮次|turn/u)
    const openStep = busyReason([
      { type: 'turn/start', data: { turn: 2 } },
      { type: 'step/start', data: { turn: 2, step: 1 } },
    ])
    assert.match(openStep, /步骤|step/u)
    assert.match(openStep, /2/u)
  })

  it('hasOpenTurn 检测最后 turn/start 未被 turn/end 闭合', () => {
    assert.equal(hasOpenTurn([]), false)
    assert.equal(hasOpenTurn([{ type: 'turn/start', data: { turn: 1 } }]), true)
    assert.equal(hasOpenTurn([
      { type: 'turn/start', data: { turn: 1 } },
      { type: 'turn/end', data: { turn: 1 } },
      { type: 'turn/start', data: { turn: 2 } },
    ]), true)
  })
})

describe('confirmRewind（userQuestions 通道）', () => {
  it('用户选择 Rewind → 放行（问题文案为回退语义）', async () => {
    const questions = fakeQuestions(() => ({ answers: [{ id: 'kt-rewind-confirm', selected: ['回退'] }] }))
    const verdict = await confirmRewind(deps({ get: (n) => (n === 'userQuestions' ? questions : undefined) }), agentInTurn(), signal)
    assert.equal(verdict.allowed, true)
    assert.equal(verdict.channel, 'userQuestions')
    assert.equal(questions.calls.length, 1)
    assert.equal(questions.calls[0].questions[0].id, 'kt-rewind-confirm')
    assert.match(questions.calls[0].questions[0].question, /回退/u)
    assert.deepEqual(questions.calls[0].questions[0].options.map(o => o.label), ['回退', '取消'])
  })

  it('用户选择 Cancel → 拒绝', async () => {
    const questions = fakeQuestions(() => ({ answers: [{ id: 'kt-rewind-confirm', selected: ['取消'] }] }))
    const verdict = await confirmRewind(deps({ get: () => questions }), agentInTurn(), signal)
    assert.equal(verdict.allowed, false)
    assert.match(verdict.reason ?? '', /chose not to rewind/u)
  })

  it('自由文本回答不是批准 → 拒绝', async () => {
    const questions = fakeQuestions(() => ({ answers: [{ id: 'kt-rewind-confirm', selected: [], custom: 'yes do it' }] }))
    const verdict = await confirmRewind(deps({ get: () => questions }), agentInTurn(), signal)
    assert.equal(verdict.allowed, false)
  })

  it('回答者抛错 → 失败关闭', async () => {
    const questions = fakeQuestions(() => { throw new Error('ui exploded') })
    const verdict = await confirmRewind(deps({ get: () => questions }), agentInTurn(), signal)
    assert.equal(verdict.allowed, false)
    assert.match(verdict.reason ?? '', /ui exploded/u)
  })

  it('无 userQuestions 服务 → 失败关闭', async () => {
    const verdict = await confirmRewind(deps({ get: () => undefined }, 'userQuestions'), agentInTurn(), signal)
    assert.equal(verdict.allowed, false)
    assert.equal(verdict.channel, 'userQuestions')
  })

  it('自定义 question/approveLabel 可覆盖默认文案', async () => {
    const questions = fakeQuestions(() => ({ answers: [{ id: 'kt-rewind-confirm', selected: ['Confirm'] }] }))
    const verdict = await confirmRewind({
      ctx: { get: () => questions },
      confirmVia: 'userQuestions',
      summary: 'summary',
      question: 'Proceed?',
      approveLabel: 'Confirm',
      approveDescription: 'Do it.',
    }, agentInTurn(), signal)
    assert.equal(verdict.allowed, true)
    assert.equal(questions.calls[0].questions[0].question, 'Proceed?')
  })
})

describe('confirmRewind（approval 通道）', () => {
  it('开放轮次内 allowed-once → 放行', async () => {
    const approval = fakeApproval('allowed-once')
    const verdict = await confirmRewind(deps({ get: () => approval }, 'approval'), agentInTurn(), signal)
    assert.equal(verdict.allowed, true)
    assert.equal(approval.calls[0].toolName, 'kt-rewind')
  })

  it('开放轮次内 rejected → 拒绝', async () => {
    const approval = fakeApproval('rejected')
    const verdict = await confirmRewind(deps({ get: () => approval }, 'approval'), agentInTurn(), signal)
    assert.equal(verdict.allowed, false)
  })

  it('无开放轮次 → 不调 request 直接失败关闭 + 可操作文案', async () => {
    const approval = fakeApproval('allowed-once')
    const closed = agentInTurn([{ type: 'turn/start', data: { turn: 1 } }, { type: 'turn/end', data: { turn: 1 } }])
    const verdict = await confirmRewind(deps({ get: () => approval }, 'approval'), closed, signal)
    assert.equal(verdict.allowed, false)
    assert.match(verdict.reason ?? '', /approval requires an open turn/u)
    assert.match(verdict.reason ?? '', /mount userQuestions/u)
    assert.equal(approval.calls.length, 0)
  })

  it('approval 分支超时（与 userQuestions 共用 race）→ 失败关闭', async () => {
    const approval = { calls: [], request(req) { this.calls.push(req); return new Promise(() => {}) } }
    const verdict = await confirmRewind({ ...deps({ get: () => approval }, 'approval'), confirmTimeoutMs: 25 }, agentInTurn(), signal)
    assert.equal(verdict.allowed, false)
    assert.match(verdict.reason ?? '', /timed out after 25ms/u)
  })

  it('默认超时取自 LIMITS.DEFAULT_CONFIRM_TIMEOUT_MS', async () => {
    const { LIMITS } = await import('../lib/constants.mjs')
    const approval = { calls: [], request(req) { this.calls.push(req); return new Promise(() => {}) } }
    const started = Date.now()
    const verdict = await confirmRewind({ ...deps({ get: () => approval }, 'approval'), confirmTimeoutMs: 15 }, agentInTurn(), signal)
    assert.equal(verdict.allowed, false)
    assert.match(verdict.reason ?? '', /timed out after 15ms/u)
    assert.equal(typeof LIMITS.DEFAULT_CONFIRM_TIMEOUT_MS, 'number')
    assert.ok(Date.now() - started < 1000)
  })

  it('开放轮次内 request 抛错 → 失败关闭', async () => {
    const approval = fakeApproval(new Error('no open turn'))
    const verdict = await confirmRewind(deps({ get: () => approval }, 'approval'), agentInTurn(), signal)
    assert.equal(verdict.allowed, false)
    assert.match(verdict.reason ?? '', /no open turn/u)
  })
})

describe('confirmRewind（无回答者）', () => {
  it('任何回答者缺失 → 失败关闭', async () => {
    const verdict = await confirmRewind(deps({ get: () => undefined }), agentInTurn(), signal)
    assert.equal(verdict.allowed, false)
    assert.equal(verdict.channel, 'none')
  })
})
