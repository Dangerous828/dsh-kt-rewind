// test/index.test.mjs — 插件整体行为（真 Cordis + 真 SessionStore + 真 CommandRuntime +
// 真 SessionProjectionRegistry + mock storageDomain）：自动检查点、/kt-rewind 列表与
// 回退、确认门、空闲检查、undo、归档清理、selfcheck、降级路径。

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import {
  appendUserMessage,
  derivedTexts,
  executeCommand,
  mountPlugin,
  runTurn,
  settle,
  waitForRecords,
} from './helpers/ctx-harness.mjs'
import { archiveFilePath, archiveIndexPath, readArchiveIndex, readArchiveBlob } from '../lib/archive.mjs'
import { validateSessionLog } from '@deepseek-ai/dsh-session-store'

const SESSION_ID = 'session-under-test'

function approvingQuestions() {
  const state = { calls: [] }
  return {
    state,
    async ask(request) {
      state.calls.push(request)
      return { answers: [{ id: 'kt-rewind-confirm', selected: ['回退'] }] }
    },
  }
}

function rejectingQuestions() {
  const state = { calls: [] }
  return {
    state,
    async ask(request) {
      state.calls.push(request)
      return { answers: [{ id: 'kt-rewind-confirm', selected: ['取消'] }] }
    },
  }
}

/** @param {any} app */
function surface(app) {
  return [...app.session.surface.nodes]
}

/** @param {any} session */
function rewindMarkers(session) {
  return session.snapshotEvents().filter(event => event.type === 'user/message'
    && event.data?.source?.kind === 'plugin:kt-rewind'
    && event.surfaceOp?.op === 'replace')
}

describe('自动检查点与列表', () => {
  it('每条用户消息自动记录检查点 {id, short, sessionId, seq, time, kind, preview}，短号从 1 递增', async () => {
    const app = await mountPlugin({})
    const t1 = runTurn(app.session, { turn: 1, includeSystem: true, userText: '第一条消息 hello', assistantText: 'a1' })
    const t2 = runTurn(app.session, { turn: 2, userText: '第二条消息 world', assistantText: 'a2' })
    const t3 = runTurn(app.session, { turn: 3, userText: '第三条消息 ' + '长'.repeat(120), assistantText: 'a3', toolTexts: ['tool out'] })
    const rows = await waitForRecords(app.records, SESSION_ID, 3)
    assert.deepEqual(rows.map(row => row.short), [1, 2, 3])
    assert.deepEqual(rows.map(row => row.seq), [t1.userEvent.seq, t2.userEvent.seq, t3.userEvent.seq])
    assert.deepEqual(rows.map(row => row.sessionId), [SESSION_ID, SESSION_ID, SESSION_ID])
    assert.deepEqual(rows.map(row => row.kind), ['auto', 'auto', 'auto'])
    assert.equal(new Set(rows.map(row => row.id)).size, 3)
    assert.equal(rows.every(row => Number.isInteger(row.time) && row.time > 0), true)
    assert.equal(rows[0].preview, '第一条消息 hello')
    assert.equal(rows[1].preview, '第二条消息 world')
    assert.equal(Array.from(rows[2].preview).length, 80)
    assert.equal(rows[2].preview.endsWith('…'), true)

    const list = await executeCommand(app.root, app.agent, '/kt-rewind')
    assert.equal(list.kind, 'success')
    assert.match(list.text, /#1/u)
    assert.match(list.text, /#2/u)
    assert.match(list.text, /#3/u)
    assert.match(list.text, /第一条消息 hello/u)
    assert.match(list.text, /\[可回退\]/u)
    assert.match(list.text, new RegExp(SESSION_ID, 'u'))
    await app.dispose()
  })

  it('忽略本插件 source.kind 的用户消息（回退标记）与非 append', async () => {
    const app = await mountPlugin({})
    appendUserMessage(app.session, 'normal message')
    await waitForRecords(app.records, SESSION_ID, 1)
    appendUserMessage(app.session, 'marker-like', { sourceKind: 'plugin:kt-rewind' })
    await settle()
    const rows = [...app.records.values()].filter(row => row.sessionId === SESSION_ID)
    assert.equal(rows.length, 1)
    await app.dispose()
  })

  it('忽略宿主注入的 user/message（runtime-context / skill-catalog / time-context），只记录 source.kind=user', async () => {
    const app = await mountPlugin({})
    appendUserMessage(app.session, 'injected runtime', { sourceKind: 'runtime-context' })
    appendUserMessage(app.session, 'injected skills', { sourceKind: 'skill-catalog' })
    appendUserMessage(app.session, 'injected time', { sourceKind: 'time-context' })
    await settle()
    assert.equal([...app.records.values()].filter(row => row.sessionId === SESSION_ID).length, 0)
    const real = appendUserMessage(app.session, 'real user message', { sourceKind: 'user' })
    const rows = await waitForRecords(app.records, SESSION_ID, 1)
    assert.equal(rows.length, 1)
    assert.equal(rows[0].seq, real.seq)
    assert.equal(rows[0].short, 1)
    assert.equal(rows[0].preview, 'real user message')
    await app.dispose()
  })

  it('注入的 user/message 不能作为回退/删除/撤回目标（命令与 Remote 均拒绝）', async () => {
    const app = await mountPlugin({})
    const injected = appendUserMessage(app.session, 'injected context', { sourceKind: 'runtime-context' })
    const real = appendUserMessage(app.session, 'real message', { sourceKind: 'user' })
    appendUserMessage(app.session, 'later message', { sourceKind: 'user' })
    await waitForRecords(app.records, SESSION_ID, 1)
    const remote = app.root.get('ktRewind')
    for (const method of ['rewindTo', 'deleteMessage', 'deleteTurn', 'withdrawMessage']) {
      const result = await remote[method](SESSION_ID, injected.seq)
      assert.equal(result.ok, false, `${method} should reject injected message`)
      assert.match(result.error, /只能对真实用户消息/u)
    }
    const visible = () => app.session.snapshotEvents().filter(event => event.type !== 'command/run' && event.type !== 'command/done')
    const before = visible().length
    const rewindInjected = await remote.rewindTo(SESSION_ID, injected.seq)
    assert.equal(rewindInjected.ok, false)
    assert.equal(app.session.snapshotEvents().length, before, '拒绝时不追加事件')
    const ok = await remote.rewindTo(SESSION_ID, real.seq)
    assert.equal(ok.ok, true, ok.error)
    await app.dispose()
  })

  it('空列表、未知短号与未知参数给出明确文本', async () => {
    const app = await mountPlugin({})
    const empty = await executeCommand(app.root, app.agent, '/kt-rewind')
    assert.equal(empty.kind, 'success')
    assert.match(empty.text, /还没有检查点/u)
    const missing = await executeCommand(app.root, app.agent, '/kt-rewind 9')
    assert.equal(missing.kind, 'error')
    assert.match(missing.text, /找不到检查点 #9/u)
    const bad = await executeCommand(app.root, app.agent, '/kt-rewind nonsense')
    assert.equal(bad.kind, 'error')
    assert.match(bad.text, /用法/u)
    await app.dispose()
  })
})

describe('/kt-rewind <short> 原地回退', () => {
  it('回退后 deriveMessages 不含被回退消息、节点 0 仍在、日志只追加、归档与投影正确', async () => {
    const questions = approvingQuestions()
    const app = await mountPlugin({ userQuestions: questions })
    const t1 = runTurn(app.session, { turn: 1, includeSystem: true, systemText: 'SYSTEM-PROMPT-0', userText: 'turn1-secret', assistantText: 'a1' })
    runTurn(app.session, { turn: 2, userText: 'turn2-secret', assistantText: 'a2', toolTexts: ['tool-secret'] })
    runTurn(app.session, { turn: 3, userText: 'turn3-secret', assistantText: 'a3' })
    const rows = await waitForRecords(app.records, SESSION_ID, 3)
    const beforeEvents = app.session.snapshotEvents()
    const beforeCount = beforeEvents.length
    const beforeSurface = surface(app)
    assert.equal(beforeSurface[0], t1.userEvent.seq - 1, '节点 0 是 system prompt')

    const result = await executeCommand(app.root, app.agent, '/kt-rewind 2')
    assert.equal(result.kind, 'success', result.text)
    assert.match(result.text, /已回退到检查点 #2/u)
    assert.match(result.text, /影响 5 条消息/u)
    assert.match(result.text, /marker seq \d+/u)
    assert.equal(questions.state.calls.length, 1)
    assert.match(questions.state.calls[0].questions[0].question, /回退/u)

    // 日志只追加：旧事件原样保留，事件数增加（命令自身也追加 command/run|done + 标记事件）。
    const afterEvents = app.session.snapshotEvents()
    assert.ok(afterEvents.length > beforeCount)
    for (let index = 0; index < beforeCount; index += 1) {
      assert.deepEqual(afterEvents[index], beforeEvents[index], `old event ${index} kept`)
    }
    const markers = rewindMarkers(app.session)
    assert.equal(markers.length, 1)
    const marker = markers[0]
    assert.equal(marker.type, 'user/message')
    assert.equal(marker.data.source.kind, 'plugin:kt-rewind')
    assert.deepEqual(marker.surfaceOp, { op: 'replace', startSeq: rows[1].seq, endSeq: beforeSurface[beforeSurface.length - 1] })
    assert.match(marker.data.content[0].text, /回退/u)
    assert.equal(marker.sourceEventSeqs.length, 5)
    assert.deepEqual([...marker.sourceEventSeqs].sort((a, b) => a - b), beforeSurface.slice(beforeSurface.indexOf(rows[1].seq)))

    // surface 节点 0 仍在，被回退消息从模型可见消息中消失，标记可见。
    const afterSurface = surface(app)
    assert.equal(afterSurface[0], beforeSurface[0], 'surface 节点 0（system prompt）保留')
    assert.equal(afterSurface.at(-1), marker.seq)
    const messages = derivedTexts(app.session)
    assert.ok(messages.some(text => text.includes('SYSTEM-PROMPT-0')))
    assert.ok(messages.some(text => text.includes('turn1-secret')))
    assert.ok(messages.some(text => text.includes('a1')))
    assert.ok(messages.some(text => text.includes('此前的对话已在此处回退')))
    for (const removed of ['turn2-secret', 'a2', 'tool-secret', 'turn3-secret', 'a3']) {
      assert.equal(messages.some(text => text.includes(removed)), false, `${removed} removed from model context`)
    }

    // 归档：blob 可解压、内容为被遮蔽的 surface 节点事件；索引含 markerSeq。
    const index = await readArchiveIndex(app.dataDir)
    assert.equal(index.entries.length, 1)
    const entry = index.entries[0]
    assert.equal(entry.sessionId, SESSION_ID)
    assert.equal(entry.checkpointShort, 2)
    assert.equal(entry.startSeq, rows[1].seq)
    assert.equal(entry.endSeq, beforeSurface[beforeSurface.length - 1])
    assert.equal(entry.markerSeq, marker.seq)
    assert.equal(entry.affected, 5)
    assert.equal(entry.undone, false)
    assert.match(entry.file, /\.json\.zst$/u)
    assert.equal(await fs.access(archiveFilePath(app.dataDir, SESSION_ID, entry.id)).then(() => true), true)
    const blob = await readArchiveBlob(app.dataDir, entry)
    assert.equal(blob.events.length, 5)
    assert.deepEqual(blob.events.map(event => event.type), ['user/message', 'assistant/message', 'tool/result', 'user/message', 'assistant/message'])
    assert.equal(blob.events.some(event => event.seq === beforeSurface[0]), false, '节点 0 不在归档区间')

    // 投影：key kt-rewind，形状 {version:1, hidden:[{startSeq,endSeq,markerSeq,seqs}]}；
    // 回退同时追加 hide-range 记录，投影按 markerSeq 合并成一条（seqs 含该回合的非 surface 生命周期事件）。
    await settle()
    const snapshot = app.root.sessionProjections.snapshot(app.session)
    assert.equal(snapshot.values['kt-rewind'].version, 1)
    const hiddenRanges = snapshot.values['kt-rewind'].hidden
    assert.equal(hiddenRanges.length, 1, '标记区间与 hide-range 记录合并为一条')
    assert.deepEqual(
      { startSeq: hiddenRanges[0].startSeq, endSeq: hiddenRanges[0].endSeq, markerSeq: hiddenRanges[0].markerSeq },
      { startSeq: rows[1].seq, endSeq: beforeSurface[beforeSurface.length - 1], markerSeq: marker.seq },
    )
    assert.ok(Array.isArray(hiddenRanges[0].seqs), 'hide-range 记录带 seqs')
    for (const turnEndSeq of beforeEvents.filter(event => event.type === 'turn/end' && event.seq >= rows[1].seq).map(event => event.seq)) {
      assert.ok(hiddenRanges[0].seqs.includes(turnEndSeq), `seqs 包含回合收尾 seq ${turnEndSeq}`)
    }

    // 回退后可继续追加新消息；短号继续递增不复用；已回退检查点在列表标注。
    const t4 = runTurn(app.session, { turn: 4, userText: 'after-rewind', assistantText: 'a4' })
    const rowsAfter = await waitForRecords(app.records, SESSION_ID, 4)
    assert.deepEqual(rowsAfter.map(row => row.short), [1, 2, 3, 4])
    assert.equal(rowsAfter[3].seq, t4.userEvent.seq)
    const messagesAfter = derivedTexts(app.session)
    assert.ok(messagesAfter.some(text => text.includes('after-rewind')))
    assert.ok(messagesAfter.some(text => text.includes('a4')))
    const listAfter = await executeCommand(app.root, app.agent, '/kt-rewind')
    assert.match(listAfter.text, /#2[^\n]*\[已回退\]/u)
    assert.match(listAfter.text, /#3[^\n]*\[已回退\]/u)
    assert.match(listAfter.text, /#1[^\n]*\[可回退\]/u)
    assert.match(listAfter.text, /#4[^\n]*\[可回退\]/u)
    await app.dispose()
  })

  it('目标已被遮蔽（重复回退）→ 结构化拒绝，不追加事件、不询问确认', async () => {
    const questions = approvingQuestions()
    const app = await mountPlugin({ userQuestions: questions })
    runTurn(app.session, { turn: 1, includeSystem: true, userText: 'u1', assistantText: 'a1' })
    runTurn(app.session, { turn: 2, userText: 'u2', assistantText: 'a2' })
    runTurn(app.session, { turn: 3, userText: 'u3', assistantText: 'a3' })
    await waitForRecords(app.records, SESSION_ID, 3)
    const first = await executeCommand(app.root, app.agent, '/kt-rewind 2')
    assert.equal(first.kind, 'success', first.text)
    assert.equal(questions.state.calls.length, 1)
    const markersAfter = rewindMarkers(app.session).length
    const surfaceAfter = surface(app)
    const again = await executeCommand(app.root, app.agent, '/kt-rewind 3')
    assert.equal(again.kind, 'error')
    assert.match(again.text, /已被回退或遮蔽|TARGET_SHADOWED/u)
    assert.equal(rewindMarkers(app.session).length, markersAfter)
    assert.deepEqual(surface(app), surfaceAfter)
    assert.equal(questions.state.calls.length, 1, '目标校验失败时不询问确认')
    await app.dispose()
  })

  it('开放 turn/step 时拒绝并说明原因，不追加事件', async () => {
    const questions = approvingQuestions()
    const app = await mountPlugin({ userQuestions: questions })
    runTurn(app.session, { turn: 1, includeSystem: true, userText: 'u1', assistantText: 'a1' })
    await waitForRecords(app.records, SESSION_ID, 1)
    app.session.append('turn/start', { turn: 2 })
    app.session.append('step/start', { turn: 2, step: 1 })
    const beforeSurface = surface(app)
    const result = await executeCommand(app.root, app.agent, '/kt-rewind 1')
    assert.equal(result.kind, 'error')
    assert.match(result.text, /会话正忙/u)
    assert.match(result.text, /未结束/u)
    assert.equal(rewindMarkers(app.session).length, 0)
    assert.deepEqual(surface(app), beforeSurface)
    assert.equal(questions.state.calls.length, 0)
    await app.dispose()
  })

  it('确认门失败关闭：无回答者与取消均不执行回退', async () => {
    for (const opts of [{}, { userQuestions: rejectingQuestions() }]) {
      const app = await mountPlugin(opts)
      runTurn(app.session, { turn: 1, includeSystem: true, userText: 'u1', assistantText: 'a1' })
      await waitForRecords(app.records, SESSION_ID, 1)
      const beforeSurface = surface(app)
      const result = await executeCommand(app.root, app.agent, '/kt-rewind 1')
      assert.equal(result.kind, 'error')
      assert.match(result.text, /未执行回退/u)
      assert.equal(rewindMarkers(app.session).length, 0)
      assert.deepEqual(surface(app), beforeSurface)
      const index = await readArchiveIndex(app.dataDir)
      assert.equal(index.entries.length, 0)
      await app.dispose()
    }
  })
})

describe('/kt-rewind undo 与归档', () => {
  it('undo 把归档事件重新追加回会话，模型重新可见，归档标记已撤销', async () => {
    const app = await mountPlugin({ userQuestions: approvingQuestions() })
    runTurn(app.session, { turn: 1, includeSystem: true, userText: 'keep-me', assistantText: 'a1' })
    runTurn(app.session, { turn: 2, userText: 'restore-me', assistantText: 'a2', toolTexts: ['tool-restore'] })
    await waitForRecords(app.records, SESSION_ID, 2)
    const rewind = await executeCommand(app.root, app.agent, '/kt-rewind 2')
    assert.equal(rewind.kind, 'success', rewind.text)
    assert.equal(derivedTexts(app.session).some(text => text.includes('restore-me')), false)
    const beforeUndoCount = app.session.snapshotEvents().length
    const undo = await executeCommand(app.root, app.agent, '/kt-rewind undo')
    assert.equal(undo.kind, 'success', undo.text)
    assert.match(undo.text, /已撤销最近一次回退/u)
    assert.match(undo.text, /在新 turn 3 中重放 3 条消息/u)
    const events = app.session.snapshotEvents()
    assert.ok(events.length > beforeUndoCount, '只追加不删')
    const messages = derivedTexts(app.session)
    assert.ok(messages.some(text => text.includes('restore-me')))
    assert.ok(messages.some(text => text.includes('a2')))
    assert.ok(messages.some(text => text.includes('tool-restore')))
    assert.ok(messages.some(text => text.includes('此前的对话已在此处回退')))
    // 结构化重放：归档消息被放进完整的新 turn（turn/start → step → … → step/end → turn/end）。
    // command/run 与 command/done 是宿主包裹 undo 命令的事件，不属于重放。
    const replayed = events.slice(beforeUndoCount).filter(event => event.type !== 'command/run' && event.type !== 'command/done')
    assert.deepEqual(replayed.map(event => event.type), [
      'turn/start', 'step/start', 'user/message', 'step/end', 'step/start', 'assistant/message', 'tool/call', 'tool/result', 'step/end', 'turn/end',
    ])
    assert.deepEqual(replayed.filter(event => event.type === 'turn/start').map(event => event.data.turn), [3])
    const assistant = replayed.find(event => event.type === 'assistant/message')
    assert.equal(assistant.data.turn, 3)
    assert.equal(assistant.data.step, 2)
    const index = await readArchiveIndex(app.dataDir)
    assert.equal(index.entries[0].undone, true)
    assert.equal(Array.isArray(index.entries[0].restoredSeqs), true)
    assert.equal(index.entries[0].restoredSeqs.length, 10)
    // 重放后的日志通过核心会话校验（加载时不判 corrupt）。
    validateSessionLog(app.session.header, events, 0, 'detached')
    // undo 重放的是归档的历史消息，不是新发送的用户消息：不产生新检查点。
    await settle()
    const rowsAfterUndo = [...app.records.values()].filter(row => row.sessionId === SESSION_ID)
    assert.equal(rowsAfterUndo.length, 2, 'undo 不追加检查点')
    assert.deepEqual(rowsAfterUndo.map(row => row.short).sort(), [1, 2])
    const secondUndo = await executeCommand(app.root, app.agent, '/kt-rewind undo')
    assert.equal(secondUndo.kind, 'error')
    assert.match(secondUndo.text, /没有可撤销的回退/u)
    await app.dispose()
  })

  it('归档被清空/文件缺失后 undo 不可用并明确提示', async () => {
    const app = await mountPlugin({ userQuestions: approvingQuestions() })
    runTurn(app.session, { turn: 1, includeSystem: true, userText: 'u1', assistantText: 'a1' })
    runTurn(app.session, { turn: 2, userText: 'u2', assistantText: 'a2' })
    await waitForRecords(app.records, SESSION_ID, 2)
    assert.equal((await executeCommand(app.root, app.agent, '/kt-rewind 2')).kind, 'success')
    const index = await readArchiveIndex(app.dataDir)
    const entry = index.entries[0]
    await fs.rm(archiveFilePath(app.dataDir, SESSION_ID, entry.id))
    const missing = await executeCommand(app.root, app.agent, '/kt-rewind undo')
    assert.equal(missing.kind, 'error')
    assert.match(missing.text, /归档已被清理/u)
    assert.match(missing.text, /无法撤销/u)

    const list = await executeCommand(app.root, app.agent, '/kt-rewind archive list')
    assert.equal(list.kind, 'success')
    assert.match(list.text, /可撤销/u)
    const cleared = await executeCommand(app.root, app.agent, '/kt-rewind archive clear')
    assert.equal(cleared.kind, 'success')
    assert.match(cleared.text, /已清空本会话归档（1 条）/u)
    assert.equal((await readArchiveIndex(app.dataDir)).entries.length, 0)
    const afterClear = await executeCommand(app.root, app.agent, '/kt-rewind undo')
    assert.equal(afterClear.kind, 'error')
    assert.match(afterClear.text, /没有可撤销的回退/u)
    await app.dispose()
  })

  it('undo 在会话忙时拒绝', async () => {
    const app = await mountPlugin({ userQuestions: approvingQuestions() })
    runTurn(app.session, { turn: 1, includeSystem: true, userText: 'u1', assistantText: 'a1' })
    runTurn(app.session, { turn: 2, userText: 'u2', assistantText: 'a2' })
    await waitForRecords(app.records, SESSION_ID, 2)
    assert.equal((await executeCommand(app.root, app.agent, '/kt-rewind 2')).kind, 'success')
    app.session.append('turn/start', { turn: 3 })
    app.session.append('step/start', { turn: 3, step: 1 })
    const beforeSurface = surface(app)
    const result = await executeCommand(app.root, app.agent, '/kt-rewind undo')
    assert.equal(result.kind, 'error')
    assert.match(result.text, /会话正忙/u)
    assert.deepEqual(surface(app), beforeSurface)
    await app.dispose()
  })

  it('归档条数上限（maxArchives）超限清最旧并删除文件', async () => {
    const app = await mountPlugin({ userQuestions: approvingQuestions(), config: { maxArchives: 2 } })
    runTurn(app.session, { turn: 1, includeSystem: true, userText: 'm1', assistantText: 'a1' })
    await waitForRecords(app.records, SESSION_ID, 1)
    assert.equal((await executeCommand(app.root, app.agent, '/kt-rewind 1')).kind, 'success')
    const firstArchiveId = (await readArchiveIndex(app.dataDir)).entries[0].id

    runTurn(app.session, { turn: 2, userText: 'm2', assistantText: 'a2' })
    await waitForRecords(app.records, SESSION_ID, 2)
    assert.equal((await executeCommand(app.root, app.agent, '/kt-rewind 2')).kind, 'success')

    runTurn(app.session, { turn: 3, userText: 'm3', assistantText: 'a3' })
    await waitForRecords(app.records, SESSION_ID, 3)
    assert.equal((await executeCommand(app.root, app.agent, '/kt-rewind 3')).kind, 'success')

    const index = await readArchiveIndex(app.dataDir)
    assert.equal(index.entries.length, 2)
    assert.equal(index.entries.some(entry => entry.id === firstArchiveId), false, '最旧归档被清理')
    await assert.rejects(() => fs.access(archiveFilePath(app.dataDir, SESSION_ID, firstArchiveId)))
    assert.equal(index.entries.every(entry => entry.undone === false), true)
    await app.dispose()
  })
})

describe('selfcheck、降级与配置', () => {
  it('selfcheck 逐项通过（含真实投影注册与快照服务）', async () => {
    const app = await mountPlugin({})
    await settle()
    const result = await executeCommand(app.root, app.agent, '/kt-rewind selfcheck')
    assert.equal(result.kind, 'success', result.text)
    assert.match(result.text, /^kt-rewind selfcheck: PASS/u)
    assert.match(result.text, /\[ok\] DSH packages/u)
    assert.match(result.text, /\[ok\] session API: snapshotEvents\/deriveMessages\/surface\/append/u)
    assert.match(result.text, /\[ok\] storageDomain/u)
    assert.match(result.text, /\[ok\] sessionProjections: key 'kt-rewind' registered/u)
    assert.match(result.text, /\[ok\] command: \/kt-rewind registered/u)
    assert.match(result.text, /\[ok\] archive dir/u)
    await app.dispose()
  })

  it('storageDomain 缺失：插件照常挂载，命令返回结构化错误并提示组合方式，事件路径不抛', async () => {
    const app = await mountPlugin({ storageDomain: false })
    const listed = app.root.commands.list(app.agent)
    assert.ok(listed.some(entry => entry.name === 'kt-rewind'))
    const list = await executeCommand(app.root, app.agent, '/kt-rewind')
    assert.equal(list.kind, 'error')
    assert.match(list.text, /storageDomain/u)
    assert.match(list.text, /dsh-storage-domain/u)
    appendUserMessage(app.session, 'no storage message')
    await settle()
    const check = await executeCommand(app.root, app.agent, '/kt-rewind selfcheck')
    assert.equal(check.kind, 'error')
    assert.match(check.text, /\[FAIL\] storageDomain/u)
    await app.dispose()
  })

  it('storageDomain 晚于插件 apply 提供（惰性解析竞态回归）', async () => {
    const app = await mountPlugin({ storageDomain: 'late' })
    runTurn(app.session, { turn: 1, includeSystem: true, userText: 'late storage', assistantText: 'a1' })
    const rows = await waitForRecords(app.records, SESSION_ID, 1)
    assert.equal(rows[0].preview, 'late storage')
    const list = await executeCommand(app.root, app.agent, '/kt-rewind')
    assert.equal(list.kind, 'success')
    await app.dispose()
  })

  it('enabled:false 不注册命令也不记录检查点；非法配置加载期响亮失败', async () => {
    const disabled = await mountPlugin({ config: { enabled: false } })
    assert.equal(disabled.root.commands.list(disabled.agent).some(entry => entry.name === 'kt-rewind'), false)
    appendUserMessage(disabled.session, 'ignored')
    await settle()
    assert.equal([...disabled.records.values()].length, 0)
    await disabled.dispose()
    await assert.rejects(() => mountPlugin({ config: { maxArchives: 0 } }), /maxArchives/u)
    await assert.rejects(() => mountPlugin({ config: { confirmVia: 'bad' } }), /confirmVia/u)
  })
})

describe('undo 顺序约束与失败处理', () => {
  it('归档之后继续新对话再 undo：归档消息作为新 turn 追加，不丢新消息', async () => {
    const app = await mountPlugin({ userQuestions: approvingQuestions() })
    runTurn(app.session, { turn: 1, includeSystem: true, userText: 'u1', assistantText: 'a1' })
    runTurn(app.session, { turn: 2, userText: 'u2', assistantText: 'a2' })
    await waitForRecords(app.records, SESSION_ID, 2)
    assert.equal((await executeCommand(app.root, app.agent, '/kt-rewind 2')).kind, 'success')
    runTurn(app.session, { turn: 3, userText: 'new-after', assistantText: 'a3' })
    const undo = await executeCommand(app.root, app.agent, '/kt-rewind undo')
    assert.equal(undo.kind, 'success', undo.text)
    assert.match(undo.text, /已撤销最近一次回退/u)
    const index = await readArchiveIndex(app.dataDir)
    assert.equal(index.entries[0].undone, true)
    assert.equal(derivedTexts(app.session).some(text => text.includes('new-after')), true)
    assert.equal(derivedTexts(app.session).some(text => text.includes('u2')), true)
    await app.dispose()
  })

  it('连续两次回退只能按逆序撤销，且不会因部分 append 失败重复重放', async () => {
    const app = await mountPlugin({ userQuestions: approvingQuestions() })
    runTurn(app.session, { turn: 1, includeSystem: true, userText: 'u1', assistantText: 'a1' })
    runTurn(app.session, { turn: 2, userText: 'u2', assistantText: 'a2' })
    await waitForRecords(app.records, SESSION_ID, 2)
    assert.equal((await executeCommand(app.root, app.agent, '/kt-rewind 2')).kind, 'success')
    runTurn(app.session, { turn: 3, userText: 'u3', assistantText: 'a3' })
    assert.equal((await executeCommand(app.root, app.agent, '/kt-rewind 3')).kind, 'success')
    const index = await readArchiveIndex(app.dataDir)
    assert.equal(index.entries.length, 2)
    // 先撤销最新的归档（turn 3），成功；再撤销旧归档（turn 2）被拒绝。
    const undoNewest = await executeCommand(app.root, app.agent, '/kt-rewind undo')
    assert.equal(undoNewest.kind, 'success', undoNewest.text)
    const undoOlder = await executeCommand(app.root, app.agent, '/kt-rewind undo')
    assert.equal(undoOlder.kind, 'error')
    assert.match(undoOlder.text, /只能撤销最近一次/u)
    const after = await readArchiveIndex(app.dataDir)
    assert.equal(after.entries.find(entry => entry.markerSeq === index.entries[1].markerSeq).undone, true)
    assert.equal(after.entries.find(entry => entry.markerSeq === index.entries[0].markerSeq).undone, false)
    await app.dispose()
  })

  it('undo 部分 append 失败：补齐未闭合轮次并标记部分撤销，禁止重试重复', async () => {
    const app = await mountPlugin({ userQuestions: approvingQuestions() })
    runTurn(app.session, { turn: 1, includeSystem: true, userText: 'u1', assistantText: 'a1' })
    runTurn(app.session, { turn: 2, userText: 'restore-me', assistantText: 'a2' })
    await waitForRecords(app.records, SESSION_ID, 2)
    assert.equal((await executeCommand(app.root, app.agent, '/kt-rewind 2')).kind, 'success')
    const originalAppend = app.session.append.bind(app.session)
    let failed = false
    app.session.append = (type, ...rest) => {
      if (!failed && type === 'assistant/message') { failed = true; throw new Error('disk full') }
      return originalAppend(type, ...rest)
    }
    const undo = await executeCommand(app.root, app.agent, '/kt-rewind undo')
    app.session.append = originalAppend
    assert.equal(undo.kind, 'error')
    assert.match(undo.text, /中途失败/u)
    assert.match(undo.text, /部分撤销/u)
    const events = app.session.snapshotEvents().filter(event => event.type !== 'command/run' && event.type !== 'command/done')
    assert.equal(events[events.length - 1].type, 'turn/end')
    assert.equal(events[events.length - 2].type, 'step/end')
    const index = await readArchiveIndex(app.dataDir)
    assert.equal(index.entries[0].undone, true)
    assert.equal(index.entries[0].partial, true)
    assert.equal(Array.isArray(index.entries[0].restoredSeqs), true)
    const retry = await executeCommand(app.root, app.agent, '/kt-rewind undo')
    assert.equal(retry.kind, 'error')
    assert.match(retry.text, /没有可撤销的回退/u)
    await app.dispose()
  })

  it('内容恢复后状态写回失败返回 ok:false 且带 restoredSeqs', async () => {
    const app = await mountPlugin({ userQuestions: approvingQuestions() })
    runTurn(app.session, { turn: 1, includeSystem: true, userText: 'u1', assistantText: 'a1' })
    runTurn(app.session, { turn: 2, userText: 'restore-me', assistantText: 'a2' })
    await waitForRecords(app.records, SESSION_ID, 2)
    assert.equal((await executeCommand(app.root, app.agent, '/kt-rewind 2')).kind, 'success')
    const archiveDir = path.dirname(archiveIndexPath(app.dataDir))
    await fs.chmod(archiveDir, 0o500)
    let undo
    try {
      undo = await executeCommand(app.root, app.agent, '/kt-rewind undo')
    } finally {
      await fs.chmod(archiveDir, 0o700)
    }
    assert.equal(undo.kind, 'error')
    assert.match(undo.text, /内容已恢复/u)
    assert.match(undo.text, /状态写入归档索引失败/u)
    assert.equal(derivedTexts(app.session).some(text => text.includes('restore-me')), true)
    const after = await readArchiveIndex(app.dataDir)
    assert.equal(after.entries[0].undone, false)
    await app.dispose()
  })

  it('undo 第一条 append 就失败时不补写孤立 turn/end，日志保持干净', async () => {
    const app = await mountPlugin({ userQuestions: approvingQuestions() })
    runTurn(app.session, { turn: 1, includeSystem: true, userText: 'u1', assistantText: 'a1' })
    runTurn(app.session, { turn: 2, userText: 'restore-me', assistantText: 'a2' })
    await waitForRecords(app.records, SESSION_ID, 2)
    assert.equal((await executeCommand(app.root, app.agent, '/kt-rewind 2')).kind, 'success')
    const visible = () => app.session.snapshotEvents().filter(event => event.type !== 'command/run' && event.type !== 'command/done')
    const before = visible().length
    const originalAppend = app.session.append.bind(app.session)
    let failed = false
    app.session.append = (type, ...rest) => {
      if (!failed && type === 'turn/start') { failed = true; throw new Error('disk full') }
      return originalAppend(type, ...rest)
    }
    const undo = await executeCommand(app.root, app.agent, '/kt-rewind undo')
    app.session.append = originalAppend
    assert.equal(undo.kind, 'error')
    assert.match(undo.text, /归档保持未撤销/u)
    const after = visible()
    assert.equal(after.length, before)
    assert.equal(after[after.length - 1].type === 'turn/end' && after[after.length - 2]?.type === 'turn/end', false)
    const index = await readArchiveIndex(app.dataDir)
    assert.equal(index.entries[0].undone, false)
    await app.dispose()
  })

  it('undo 在第一个 step/end 失败时按已打开的真实 step 编号补齐闭合', async () => {
    const app = await mountPlugin({ userQuestions: approvingQuestions() })
    runTurn(app.session, { turn: 1, includeSystem: true, userText: 'u1', assistantText: 'a1' })
    runTurn(app.session, { turn: 2, userText: 'restore-me', assistantText: 'a2' })
    await waitForRecords(app.records, SESSION_ID, 2)
    assert.equal((await executeCommand(app.root, app.agent, '/kt-rewind 2')).kind, 'success')
    const originalAppend = app.session.append.bind(app.session)
    let failed = false
    app.session.append = (type, ...rest) => {
      if (!failed && type === 'step/end') { failed = true; throw new Error('disk full') }
      return originalAppend(type, ...rest)
    }
    const undo = await executeCommand(app.root, app.agent, '/kt-rewind undo')
    app.session.append = originalAppend
    assert.equal(undo.kind, 'error')
    const events = app.session.snapshotEvents().filter(event => event.type !== 'command/run' && event.type !== 'command/done')
    const last = events[events.length - 1]
    const prev = events[events.length - 2]
    assert.equal(last.type, 'turn/end')
    assert.equal(prev.type, 'step/end')
    const openStarts = events.slice(0, beforeIndex(events, prev.seq)).filter(event => event.type === 'step/start')
    assert.equal(prev.data.step, openStarts[openStarts.length - 1].data.step)
    assert.equal(prev.data.turn, last.data.turn)
    await app.dispose()
  })
})

function beforeIndex(events, seq) {
  const idx = events.findIndex(event => event.seq === seq)
  return idx < 0 ? events.length : idx
}
