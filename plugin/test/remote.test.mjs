// test/remote.test.mjs — ktRewind Typert wire 契约（与 client 描述符对齐）+ 宿主 Remote 服务。

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  REWIND_INVOCATIONS,
  checkpointListSchema,
  rewindResultSchema,
  seqSchema,
  sessionIdSchema,
} from '../lib/wire.mjs'
import { TYPERT } from '../typert.host.mjs'
import {
  derivedTexts,
  executeCommand,
  mountPlugin,
  runTurn,
  waitForRecords,
} from './helpers/ctx-harness.mjs'

const SESSION_ID = 'session-under-test'

describe('lib/wire.mjs 与 typert.host.mjs 契约', () => {
  it('13 个描述符 id/service/namespace/参数 wire 名/strict codec 符合契约', () => {
    assert.deepEqual(REWIND_INVOCATIONS.map(item => item.method), [
      'listCheckpoints', 'rewindTo', 'retryTurn', 'deleteMessage', 'deleteTurn', 'withdrawMessage', 'undo',
      'handoffSession', 'handoffOptions', 'handoffSessionWithOptions', 'tidyGet', 'tidySavePolicy', 'tidyCall',
    ])
    for (const item of REWIND_INVOCATIONS) {
      assert.equal(item.service, 'ktRewind')
      assert.equal(item.namespace, 'ktRewind')
      assert.equal(item.id, `dsh-kt-rewind#ktRewind/${item.method}`)
      assert.equal(item.invocation.kind, 'direct')
      for (const parameter of item.parameters) {
        assert.equal(parameter.codec.mode, 'strict')
        assert.equal(typeof parameter.codec.create().parse, 'function')
        assert.equal(typeof parameter.wire, 'string')
      }
      assert.equal(item.result.mode, 'strict')
      assert.equal(typeof item.result.create().parse, 'function')
    }
    const handoff = REWIND_INVOCATIONS.find(item => item.method === 'handoffSession')
    assert.deepEqual(handoff.parameters.map(parameter => parameter.wire), ['sessionId', 'focus'])
    assert.equal(handoff.result.typeSymbol, 'dsh-kt-rewind/types#HandoffResult')
    const tidySave = REWIND_INVOCATIONS.find(item => item.method === 'tidySavePolicy')
    assert.deepEqual(tidySave.parameters.map(parameter => parameter.wire), ['policyJson'])
    const tidyGet = REWIND_INVOCATIONS.find(item => item.method === 'tidyGet')
    assert.deepEqual(tidyGet.parameters, [])
    assert.equal(tidyGet.result.typeSymbol, 'dsh-kt-rewind/types#JsonResult')
    const deleteTurn = REWIND_INVOCATIONS.find(item => item.method === 'deleteTurn')
    assert.deepEqual(deleteTurn.parameters.map(parameter => parameter.wire), ['sessionId', 'seq'])
    assert.equal(deleteTurn.result.typeSymbol, 'dsh-kt-rewind/types#RewindResult')
    const rewindTo = REWIND_INVOCATIONS.find(item => item.method === 'rewindTo')
    assert.deepEqual(rewindTo.parameters.map(parameter => parameter.wire), ['sessionId', 'seq'])
    assert.equal(rewindTo.parameters[0].codec.create().parse('s1'), 's1')
    assert.equal(rewindTo.parameters[1].codec.create().parse(12), 12)
    assert.throws(() => rewindTo.parameters[1].codec.create().parse(-1))
    assert.throws(() => rewindTo.parameters[0].codec.create().parse(''))
    assert.equal(sessionIdSchema.safeParse('').success, false)
    assert.equal(seqSchema.safeParse(1.5).success, false)
    assert.equal(checkpointListSchema.safeParse({ rows: [] }).success, true)
    assert.equal(rewindResultSchema.safeParse({ ok: true, affected: 1 }).success, true)
    assert.equal(rewindResultSchema.safeParse({ ok: false, error: 'x' }).success, true)
  })

  it('TYPERT.package=dsh-kt-rewind 且 invocations 与 wire 清单同源', () => {
    assert.equal(TYPERT.package, 'dsh-kt-rewind')
    assert.equal(TYPERT.face, 'host')
    assert.equal(TYPERT.invocations, REWIND_INVOCATIONS)
  })

  it('与 client/index.js 的 REWIND_INVOCATIONS 形状逐项一致', async () => {
    await import('../client/index.js')
    const clientCore = globalThis.__ktRewindInternals
    assert.ok(clientCore, 'client core exposed on globalThis')
    const clientInvocations = clientCore.REWIND_INVOCATIONS
    assert.equal(clientInvocations.length, REWIND_INVOCATIONS.length)
    for (let index = 0; index < REWIND_INVOCATIONS.length; index += 1) {
      const host = REWIND_INVOCATIONS[index]
      const client = clientInvocations[index]
      assert.equal(host.id, client.id)
      assert.equal(host.service, client.service)
      assert.equal(host.namespace, client.namespace)
      assert.equal(host.method, client.method)
      assert.equal(host.invocation.kind, client.invocation.kind)
      assert.deepEqual(host.parameters.map(p => [p.name, p.wire, p.source]), client.parameters.map(p => [p.name, p.wire, p.source]))
      assert.equal(host.result.typeSymbol, client.result.typeSymbol)
      for (const [i, parameter] of host.parameters.entries()) {
        const clientCodec = client.parameters[i].codec
        assert.equal(parameter.codec.typeSymbol, clientCodec.typeSymbol)
        assert.equal(parameter.codec.mode, clientCodec.mode)
      }
      assert.equal(host.result.mode, client.result.mode)
    }
    delete globalThis.__ktRewindInternals
  })
})

describe('ktRewind 宿主 Remote 服务', () => {
  it('listCheckpoints 返回 rows [{short, seq, time, preview}]；未知会话返回 ok:false + rows:[]', async () => {
    const app = await mountPlugin({})
    runTurn(app.session, { turn: 1, includeSystem: true, userText: 'remote hello', assistantText: 'a1' })
    await waitForRecords(app.records, SESSION_ID, 1)
    const remote = app.root.get('ktRewind')
    assert.ok(remote, 'ktRewind service mounted')
    const listed = await remote.listCheckpoints(SESSION_ID)
    assert.equal(listed.ok, true)
    assert.equal(listed.rows.length, 1)
    assert.equal(listed.rows[0].preview, 'remote hello')
    assert.equal(typeof listed.rows[0].short, 'number')
    assert.equal(typeof listed.rows[0].seq, 'number')
    assert.equal(typeof listed.rows[0].time, 'number')
    const missing = await remote.listCheckpoints('no-such-session')
    assert.equal(missing.ok, false)
    assert.deepEqual(missing.rows, [])
    assert.match(missing.error, /找不到会话/u)
    await app.dispose()
  })

  it('rewindTo(sessionId, seq) 保留选中的用户消息，只移除其后对话；undo(sessionId) 恢复', async () => {
    const app = await mountPlugin({})
    runTurn(app.session, { turn: 1, includeSystem: true, userText: 'keep', assistantText: 'a1' })
    const t2 = runTurn(app.session, { turn: 2, userText: 'rewind-target', assistantText: 'a2-only-after' })
    await waitForRecords(app.records, SESSION_ID, 2)
    const remote = app.root.get('ktRewind')
    const result = await remote.rewindTo(SESSION_ID, t2.userEvent.seq)
    assert.equal(result.ok, true, result.error)
    assert.equal(result.affected, 1)
    assert.match(result.text, /保留该消息/u)
    const messages = derivedTexts(app.session)
    assert.ok(messages.some(text => text.includes('rewind-target')), '选中的用户消息保留在上下文里')
    assert.equal(messages.some(text => text.includes('a2-only-after')), false, '选中消息之后的助手回复被移除')
    assert.equal(messages.some(text => text.includes('此前的对话已在此处回退')), true)
    const undone = await remote.undo(SESSION_ID)
    assert.equal(undone.ok, true, undone.error)
    assert.equal(undone.affected, 1)
    assert.match(undone.text, /已撤销/u)
    assert.equal(derivedTexts(app.session).some(text => text.includes('a2-only-after')), true)
    await app.dispose()
  })

  it('rewindTo 支持 assistant 消息 seq：保留该助手消息，只移除后面的轮次', async () => {
    const app = await mountPlugin({})
    runTurn(app.session, { turn: 1, includeSystem: true, userText: 'u1', assistantText: 'a1' })
    const t2 = runTurn(app.session, { turn: 2, userText: 'u2', assistantText: 'assistant-target' })
    runTurn(app.session, { turn: 3, userText: 'u3-after', assistantText: 'a3-after' })
    await waitForRecords(app.records, SESSION_ID, 3)
    const remote = app.root.get('ktRewind')
    const result = await remote.rewindTo(SESSION_ID, t2.assistantEvent.seq)
    assert.equal(result.ok, true, result.error)
    assert.equal(result.affected, 2)
    const messages = derivedTexts(app.session)
    assert.ok(messages.some(text => text.includes('u2')), 'assistant 之前的用户消息保留')
    assert.ok(messages.some(text => text.includes('assistant-target')), '选中的助手消息保留')
    assert.equal(messages.some(text => text.includes('u3-after')), false)
    assert.equal(messages.some(text => text.includes('a3-after')), false)
    await app.dispose()
  })

  it('rewindTo 选中带工具调用的助手消息：连同 tool/result 组保留，移除后面的轮次', async () => {
    const app = await mountPlugin({})
    const t1 = runTurn(app.session, { turn: 1, includeSystem: true, userText: 'u1', assistantText: '调用工具前', toolTexts: ['tool-keep-me'] })
    runTurn(app.session, { turn: 2, userText: 'u2-later', assistantText: 'a2-later' })
    await waitForRecords(app.records, SESSION_ID, 2)
    const remote = app.root.get('ktRewind')
    const result = await remote.rewindTo(SESSION_ID, t1.assistantEvent.seq)
    assert.equal(result.ok, true, result.error)
    assert.equal(result.affected, 2)
    const messages = derivedTexts(app.session)
    assert.ok(messages.some(text => text.includes('调用工具前')), '选中的助手消息保留')
    assert.ok(messages.some(text => text.includes('tool-keep-me')), '配对的工具结果一并保留')
    assert.equal(messages.some(text => text.includes('u2-later')), false)
    assert.equal(messages.some(text => text.includes('a2-later')), false)
    // 模型请求里的 assistant tool-call 与 tool 结果仍成对
    const derived = app.session.deriveMessages()
    const hasToolCall = derived.some(message => Array.isArray(message.content) && message.content.some(block => block?.type === 'tool-call'))
    assert.equal(hasToolCall, true)
    await app.dispose()
  })

  it('deleteMessage 只遮蔽目标消息（assistant 连同 tool/result 组），后续保留', async () => {
    const app = await mountPlugin({})
    const t1 = runTurn(app.session, { turn: 1, includeSystem: true, userText: 'u1', assistantText: 'a1', toolTexts: ['tool-1'] })
    runTurn(app.session, { turn: 2, userText: 'u2', assistantText: 'a2' })
    await waitForRecords(app.records, SESSION_ID, 2)
    const remote = app.root.get('ktRewind')
    const result = await remote.deleteMessage(SESSION_ID, t1.assistantEvent.seq)
    assert.equal(result.ok, true, result.error)
    assert.equal(result.affected, 2)
    const messages = derivedTexts(app.session)
    assert.ok(messages.some(text => text.includes('u1')))
    assert.ok(messages.some(text => text.includes('u2')))
    assert.ok(messages.some(text => text.includes('a2')))
    assert.equal(messages.some(text => text.includes('a1')), false)
    assert.equal(messages.some(text => text.includes('tool-1')), false)
    await app.dispose()
  })

  it('withdrawMessage 成功必须带 text（原文），并移除该用户轮', async () => {
    const app = await mountPlugin({})
    runTurn(app.session, { turn: 1, includeSystem: true, userText: 'u1', assistantText: 'a1' })
    const t2 = runTurn(app.session, { turn: 2, userText: '请撤回我\n第二行', assistantText: 'a2' })
    await waitForRecords(app.records, SESSION_ID, 2)
    const remote = app.root.get('ktRewind')
    const result = await remote.withdrawMessage(SESSION_ID, t2.userEvent.seq)
    assert.equal(result.ok, true, result.error)
    assert.equal(result.affected, 2)
    assert.equal(result.text, '请撤回我\n第二行')
    const messages = derivedTexts(app.session)
    assert.equal(messages.some(text => text.includes('请撤回我')), false)
    assert.equal(messages.some(text => text.includes('a2')), false)
    assert.ok(messages.some(text => text.includes('u1')))
    // withdraw 在 assistant seq 上拒绝
    const bad = await remote.withdrawMessage(SESSION_ID, t2.assistantEvent.seq)
    assert.equal(bad.ok, false)
    assert.match(bad.error, /只能撤回用户消息/u)
    await app.dispose()
  })

  it('deleteTurn 删除整轮（用户+助手+工具结果）并保留后续轮；中间轮不能撤回重发', async () => {
    const app = await mountPlugin({})
    const t1 = runTurn(app.session, { turn: 1, includeSystem: true, userText: 'u1 整轮', assistantText: 'a1 整轮', toolTexts: ['tool-1 整轮'] })
    const t2 = runTurn(app.session, { turn: 2, userText: 'u2 保留', assistantText: 'a2 保留' })
    await waitForRecords(app.records, SESSION_ID, 2)
    const remote = app.root.get('ktRewind')

    // 中间轮（t1）不是最后一条用户消息：撤回重发拒绝，提示改用删除整轮
    const badWithdraw = await remote.withdrawMessage(SESSION_ID, t1.userEvent.seq)
    assert.equal(badWithdraw.ok, false)
    assert.match(badWithdraw.error, /最后一条用户消息/u)
    assert.match(badWithdraw.error, /删除整轮/u)

    // 删除整轮：u1 / a1 / tool 结果全部移除，后一轮 u2 / a2 保留
    const removed = await remote.deleteTurn(SESSION_ID, t1.userEvent.seq)
    assert.equal(removed.ok, true, removed.error)
    assert.equal(removed.affected, 3)
    const messages = derivedTexts(app.session)
    assert.equal(messages.some(text => text.includes('u1 整轮')), false)
    assert.equal(messages.some(text => text.includes('a1 整轮')), false)
    assert.equal(messages.some(text => text.includes('tool-1 整轮')), false)
    assert.ok(messages.some(text => text.includes('u2 保留')))
    assert.ok(messages.some(text => text.includes('a2 保留')))
    assert.ok(messages.some(text => text.includes('此处的一轮对话')), '删除整轮标记存在')

    // 现在 t2 是最后一条用户消息：撤回重发成功并返回原文
    const withdraw = await remote.withdrawMessage(SESSION_ID, t2.userEvent.seq)
    assert.equal(withdraw.ok, true, withdraw.error)
    assert.equal(withdraw.text, 'u2 保留')
    const after = derivedTexts(app.session)
    assert.equal(after.some(text => text.includes('u2 保留')), false)
    assert.equal(after.some(text => text.includes('a2 保留')), false)

    // 目标为 assistant / 已遮蔽：deleteTurn 拒绝
    const notUser = await remote.deleteTurn(SESSION_ID, t1.assistantEvent.seq)
    assert.equal(notUser.ok, false)
    assert.match(notUser.error, /已被回退或遮蔽|只支持从用户消息开始|找不到所属的真实用户提问/u)
    await app.dispose()
  })

  it('Remote 方法做空闲检查与目标校验，错误以 {ok:false,error} 返回', async () => {
    const app = await mountPlugin({})
    runTurn(app.session, { turn: 1, includeSystem: true, userText: 'u1', assistantText: 'a1' })
    await waitForRecords(app.records, SESSION_ID, 1)
    const remote = app.root.get('ktRewind')
    assert.equal((await remote.rewindTo('missing-session', 1)).ok, false)
    const notFound = await remote.rewindTo(SESSION_ID, 9999)
    assert.equal(notFound.ok, false)
    assert.match(notFound.error, /TARGET_NOT_FOUND/u)
    app.session.append('turn/start', { turn: 2 })
    app.session.append('step/start', { turn: 2, step: 1 })
    const busy = await remote.deleteMessage(SESSION_ID, 3)
    assert.equal(busy.ok, false)
    assert.match(busy.error, /会话正忙/u)
    const busyUndo = await remote.undo(SESSION_ID)
    assert.equal(busyUndo.ok, false)
    assert.match(busyUndo.error, /会话正忙/u)
    // 命令路径仍可用（确认门在 slash 命令侧）
    const cmd = await executeCommand(app.root, app.agent, '/kt-rewind list')
    assert.equal(cmd.kind, 'success')
    await app.dispose()
  })
})

describe('retryTurn Remote', () => {
  function fakeSessionController(app, calls) {
    return {
      async prompt(request) {
        calls.push(request)
        app.session.append('user/message', {
          id: 'retry-' + calls.length + '-' + Math.random().toString(36).slice(2),
          role: 'user',
          content: request.content.filter(b => b.type === 'text'),
          source: { kind: 'user' },
        }, { surfaceOp: 'append' })
        return { accepted: true }
      },
    }
  }

  it('重试本轮：移除该用户消息及其后回复/工具/后续轮，用原内容重新 prompt，且支持 undo 恢复归档', async () => {
    const app = await mountPlugin({})
    runTurn(app.session, { turn: 1, includeSystem: true, userText: '更早的问题', assistantText: '更早的回答' })
    const t2 = runTurn(app.session, { turn: 2, userText: '要重试的问题', assistantText: '旧回答' })
    runTurn(app.session, { turn: 3, userText: '后续问题', assistantText: '后续回答' })
    await waitForRecords(app.records, SESSION_ID, 3)
    const calls = []
    app.root.provide('sessionController', fakeSessionController(app, calls))
    const remote = app.root.get('ktRewind')
    const r = await remote.retryTurn(SESSION_ID, t2.userEvent.seq)
    assert.equal(r.ok, true, r.error)
    assert.equal(calls.length, 1)
    assert.equal(calls[0].content[0].type, 'text')
    assert.equal(calls[0].content[0].text, '要重试的问题')
    const texts = derivedTexts(app.session).join('\n')
    assert.ok(texts.includes('更早的问题') && texts.includes('更早的回答'), '重试点之前的对话保留')
    assert.ok(!texts.includes('旧回答') && !texts.includes('后续回答') && !texts.includes('后续问题'), '该轮回复与后续轮已从上下文移除')
    const userTextCount = derivedTexts(app.session).filter(t => t === '要重试的问题').length
    assert.equal(userTextCount, 1, '重发后的用户消息只出现一次，不重复堆气泡')

    // 旧回答已归档，且尚未产生新的 surface replace，可以立即 undo 恢复
    const u = await remote.undo(SESSION_ID)
    assert.equal(u.ok, true, u.error)
    const afterUndo = derivedTexts(app.session).join('\n')
    assert.ok(afterUndo.includes('旧回答'), 'undo 恢复被归档的旧回答')
    await app.dispose()
  })

  it('预检失败不删除任何内容：非用户目标、缺少 sessionController 服务时均安全拒绝', async () => {
    const app = await mountPlugin({})
    const t1 = runTurn(app.session, { turn: 1, includeSystem: true, userText: '保留我', assistantText: '保留回答' })
    await waitForRecords(app.records, SESSION_ID, 1)
    const remote = app.root.get('ktRewind')
    const noCtl = await remote.retryTurn(SESSION_ID, t1.userEvent.seq)
    assert.equal(noCtl.ok, false)
    assert.match(noCtl.error, /sessionController/)
    assert.ok(derivedTexts(app.session).join('\n').includes('保留回答'))

    app.root.provide('sessionController', fakeSessionController(app, []))
    const onAssistant = await remote.retryTurn(SESSION_ID, t1.assistantEvent.seq)
    assert.equal(onAssistant.ok, false)
    assert.ok(derivedTexts(app.session).join('\n').includes('保留回答'))
    await app.dispose()
  })
})
