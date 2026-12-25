// test/integration/kt-rewind-headless.test.mjs — 真实组装集成测试：
// 真 Cordis + 真 SessionStore + PersistedSessionDataService + SessionProjectionRegistry +
// CommandRuntime + UserQuestionService + storageJson + storageDomain + createLiveSession。

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import SessionStore from '@deepseek-ai/dsh-session-store'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import CommandRuntime from '@deepseek-ai/dsh-commands'
import { Storage } from '@deepseek-ai/dsh-storage'
import * as storageJson from '@deepseek-ai/dsh-storage-json'
import * as storageDomain from '@deepseek-ai/dsh-storage-domain'
import UserQuestionService from '@deepseek-ai/dsh-user-questions'
import { createScope } from '@deepseek-ai/dsh-scope'
import {
  createLiveSession,
  derivedTexts,
  executeCommand,
  runTurn,
  settle,
} from '../helpers/ctx-harness.mjs'
import { archiveFilePath, readArchiveIndex, readArchiveBlob } from '../../lib/archive.mjs'
import { validateSessionLog } from '@deepseek-ai/dsh-session-store'

const SESSION_ID = 'integration-session'

async function mountReal(opts = {}) {
  const root = new Context()
  const fibers = []
  const mount = async (plugin, config) => { fibers.push(await root.plugin(plugin, config)) }
  const storageRoot = opts.storageRoot ?? await fs.mkdtemp(path.join(os.tmpdir(), 'kt-rewind-int-storage-'))
  const dataDir = opts.dataDir ?? await fs.mkdtemp(path.join(os.tmpdir(), 'kt-rewind-int-data-'))
  const cwd = opts.cwd ?? await fs.mkdtemp(path.join(os.tmpdir(), 'kt-rewind-int-ws-'))
  await mount(Storage)
  await mount(Object.assign({}, storageJson), { root: storageRoot })
  await mount(Object.assign({}, storageDomain), { backend: 'json' })
  await mount(SessionStore)
  await mount(PersistedSessionDataService)
  await mount(SessionProjectionRegistry)
  await mount(CommandRuntime)
  await mount(UserQuestionService)

  const session = await createLiveSession(root, SESSION_ID, { cwd })
  const agent = { id: session.id, session }
  root.provide('agents', {
    get: id => (id === agent.id ? agent : undefined),
    roots: () => [agent],
  })
  const state = { asks: 0 }
  const scope = createScope(root, agent)
  scope.ctx.on('user-questions/request', async (request) => {
    state.asks += 1
    return { answers: request.questions.map(question => ({ id: question.id, selected: ['回退'] })) }
  })

  const plugin = await import('../../index.mjs')
  const config = {
    enabled: true,
    confirmVia: 'auto',
    maxArchives: 20,
    maxArchiveBytes: 200 * 1024 * 1024,
    dataDir,
    ...opts.config,
  }
  await mount(Object.assign({}, plugin, {
    apply: (/** @type {any} */ ctx) => plugin.apply(ctx, config),
  }))
  return {
    root,
    session,
    agent,
    storageRoot,
    dataDir,
    cwd,
    asks: () => state.asks,
    dispose: async () => {
      await scope.dispose()
      for (const fiber of fibers.reverse()) await fiber.dispose()
    },
  }
}

function surfaceOf(session) {
  return [...session.surface.nodes]
}

function markersOf(session) {
  return session.snapshotEvents().filter(event => event.type === 'user/message'
    && event.data?.source?.kind === 'plugin:kt-rewind'
    && event.surfaceOp?.op === 'replace')
}

describe('真实组装集成：kt-rewind M1 宿主核心', () => {
  it('自动检查点 → /kt-rewind <short> 回退 → 继续追加 → undo → selfcheck', async () => {
    const app = await mountReal()
    const t1 = runTurn(app.session, { turn: 1, includeSystem: true, systemText: 'SYS-PROMPT-REAL', userText: '第一轮暗号 alpha', assistantText: '回复一' })
    const t2 = runTurn(app.session, { turn: 2, userText: '第二轮暗号 beta', assistantText: '回复二', toolTexts: ['工具结果 gamma'] })
    const t3 = runTurn(app.session, { turn: 3, userText: '第三轮暗号 delta', assistantText: '回复三' })

    const listed = await executeCommand(app.root, app.agent, '/kt-rewind')
    assert.equal(listed.kind, 'success', listed.text)
    assert.match(listed.text, /#1[^\n]*第一轮暗号 alpha/u)
    assert.match(listed.text, /#2[^\n]*第二轮暗号 beta/u)
    assert.match(listed.text, /#3[^\n]*第三轮暗号 delta/u)

    // 真实 storage-json 落盘（per-record 布局）：域目录下每条检查点一个记录文件。
    const unitDir = path.join(app.storageRoot, 'kt_rewind')
    const checkpointDir = path.join(unitDir, 'checkpoints')
    const recordFiles = (await fs.readdir(checkpointDir)).filter(name => name.endsWith('.json'))
    const stored = []
    for (const name of recordFiles) {
      const doc = JSON.parse(await fs.readFile(path.join(checkpointDir, name), 'utf8'))
      assert.equal(doc.version, 1)
      stored.push(doc.record)
    }
    assert.equal(stored.length, 3)
    assert.deepEqual(stored.map(record => record.short).sort((a, b) => a - b), [1, 2, 3])
    assert.deepEqual(stored.map(record => record.seq).sort((a, b) => a - b), [t1.userEvent.seq, t2.userEvent.seq, t3.userEvent.seq])
    assert.equal(await fs.stat(path.join(unitDir, 'global.json')).then(() => true, () => false), true, 'global.json exists')

    const beforeEvents = app.session.snapshotEvents()
    const beforeCount = beforeEvents.length
    const beforeSurface = surfaceOf(app.session)
    const rewind = await executeCommand(app.root, app.agent, '/kt-rewind 2')
    assert.equal(rewind.kind, 'success', rewind.text)
    assert.match(rewind.text, /已回退到检查点 #2 之前/u)
    assert.equal(app.asks(), 1, '真实 UserQuestionService 确认门被询问一次')

    // deriveMessages 不含被回退消息；surface 节点 0 仍在；标记可见。
    const messages = derivedTexts(app.session)
    assert.ok(messages.some(text => text.includes('SYS-PROMPT-REAL')))
    assert.ok(messages.some(text => text.includes('第一轮暗号 alpha')))
    assert.ok(messages.some(text => text.includes('回复一')))
    assert.ok(messages.some(text => text.includes('此前的对话已在此处回退')))
    for (const removed of ['第二轮暗号 beta', '回复二', '工具结果 gamma', '第三轮暗号 delta', '回复三']) {
      assert.equal(messages.some(text => text.includes(removed)), false, `${removed} removed`)
    }
    const afterSurface = surfaceOf(app.session)
    assert.equal(afterSurface[0], beforeSurface[0], 'surface 节点 0 仍在')
    assert.equal(afterSurface[0], t1.userEvent.seq - 1, '节点 0 是 system prompt')
    const markers = markersOf(app.session)
    assert.equal(markers.length, 1)
    const marker = markers[0]
    assert.equal(marker.data.source.kind, 'plugin:kt-rewind')
    assert.deepEqual(marker.surfaceOp, { op: 'replace', startSeq: t2.userEvent.seq, endSeq: beforeSurface[beforeSurface.length - 1] })
    assert.equal(afterSurface.at(-1), marker.seq)

    // 日志只追加：旧事件原样保留，事件数增加。
    const afterEvents = app.session.snapshotEvents()
    assert.ok(afterEvents.length > beforeCount)
    for (let index = 0; index < beforeCount; index += 1) {
      assert.deepEqual(afterEvents[index], beforeEvents[index], `old event ${index} kept`)
    }

    // 归档压缩 blob 真实落盘且可解压。
    const index = await readArchiveIndex(app.dataDir)
    assert.equal(index.entries.length, 1)
    const entry = index.entries[0]
    assert.equal(entry.markerSeq, marker.seq)
    assert.equal(entry.checkpointShort, 2)
    assert.equal(await fs.access(archiveFilePath(app.dataDir, SESSION_ID, entry.id)).then(() => true), true)
    const blob = await readArchiveBlob(app.dataDir, entry)
    assert.equal(blob.events.length, 5)
    assert.equal(blob.events.some(event => event.seq === beforeSurface[0]), false)

    // 真实投影注册表：key kt-rewind 形状 {version:1, hidden:[{startSeq,endSeq,markerSeq,seqs}]}；
    // 回退的 hide-range 记录与标记区间按 markerSeq 合并成一条，seqs 带该回合的非 surface 生命周期事件。
    await settle()
    const snapshot = app.root.sessionProjections.snapshot(app.session)
    assert.equal(snapshot.values['kt-rewind'].version, 1)
    const hiddenRanges = snapshot.values['kt-rewind'].hidden
    assert.equal(hiddenRanges.length, 1, '标记区间与 hide-range 记录合并为一条')
    assert.deepEqual(
      { startSeq: hiddenRanges[0].startSeq, endSeq: hiddenRanges[0].endSeq, markerSeq: hiddenRanges[0].markerSeq },
      { startSeq: t2.userEvent.seq, endSeq: beforeSurface[beforeSurface.length - 1], markerSeq: marker.seq },
    )
    assert.ok(Array.isArray(hiddenRanges[0].seqs), 'hide-range 记录带 seqs')
    for (const turnEndSeq of beforeEvents.filter(event => event.type === 'turn/end' && event.seq >= t2.userEvent.seq).map(event => event.seq)) {
      assert.ok(hiddenRanges[0].seqs.includes(turnEndSeq), `seqs 包含回合收尾 seq ${turnEndSeq}`)
    }

    // 回退后可继续追加新消息。
    runTurn(app.session, { turn: 4, userText: '回退后新消息', assistantText: '新回复' })
    const afterAppend = derivedTexts(app.session)
    assert.ok(afterAppend.some(text => text.includes('回退后新消息')))
    assert.ok(afterAppend.some(text => text.includes('新回复')))
    const listedAfter = await executeCommand(app.root, app.agent, '/kt-rewind')
    assert.match(listedAfter.text, /#4[^\n]*回退后新消息/u)
    assert.match(listedAfter.text, /#2[^\n]*\[已回退\]/u)

    // undo：归档消息重新可见。
    const undo = await executeCommand(app.root, app.agent, '/kt-rewind undo')
    assert.equal(undo.kind, 'success', undo.text)
    assert.equal(app.asks(), 1, 'undo 不经确认门')
    const restored = derivedTexts(app.session)
    assert.ok(restored.some(text => text.includes('第二轮暗号 beta')))
    assert.ok(restored.some(text => text.includes('回复二')))
    assert.ok(restored.some(text => text.includes('工具结果 gamma')))
    const undoneIndex = await readArchiveIndex(app.dataDir)
    assert.equal(undoneIndex.entries[0].undone, true)
    assert.ok(undoneIndex.entries[0].restoredSeqs.length > 5, '重放包含结构化 turn/step 事件')
    const allEvents = app.session.snapshotEvents()
    validateSessionLog(app.session.header, allEvents, 0, 'detached')

    // selfcheck 通过。
    const check = await executeCommand(app.root, app.agent, '/kt-rewind selfcheck')
    assert.equal(check.kind, 'success', check.text)
    assert.match(check.text, /^kt-rewind selfcheck: PASS/u)
    assert.match(check.text, /\[ok\] session API/u)
    assert.match(check.text, /\[ok\] storageDomain/u)
    assert.match(check.text, /\[ok\] sessionProjections: key 'kt-rewind' registered/u)
    assert.match(check.text, /\[ok\] command: \/kt-rewind registered/u)
    await app.dispose()
  })

  it('开放 turn 时拒绝回退（真实 UserQuestionService 不被询问）', async () => {
    const app = await mountReal()
    runTurn(app.session, { turn: 1, includeSystem: true, userText: 'u1', assistantText: 'a1' })
    assert.equal((await executeCommand(app.root, app.agent, '/kt-rewind list')).kind, 'success')
    app.session.append('turn/start', { turn: 2 })
    app.session.append('step/start', { turn: 2, step: 1 })
    const beforeSurface = surfaceOf(app.session)
    const result = await executeCommand(app.root, app.agent, '/kt-rewind 1')
    assert.equal(result.kind, 'error')
    assert.match(result.text, /会话正忙/u)
    assert.equal(app.asks(), 0)
    assert.equal(markersOf(app.session).length, 0)
    assert.deepEqual(surfaceOf(app.session), beforeSurface)
    await app.dispose()
  })

  it('归档上限清理（真实 storage + 真实归档目录）', async () => {
    const app = await mountReal({ config: { maxArchives: 2 } })
    runTurn(app.session, { turn: 1, includeSystem: true, userText: 'm1', assistantText: 'a1' })
    assert.equal((await executeCommand(app.root, app.agent, '/kt-rewind 1')).kind, 'success')
    const firstId = (await readArchiveIndex(app.dataDir)).entries[0].id
    runTurn(app.session, { turn: 2, userText: 'm2', assistantText: 'a2' })
    assert.equal((await executeCommand(app.root, app.agent, '/kt-rewind 2')).kind, 'success')
    runTurn(app.session, { turn: 3, userText: 'm3', assistantText: 'a3' })
    assert.equal((await executeCommand(app.root, app.agent, '/kt-rewind 3')).kind, 'success')
    const index = await readArchiveIndex(app.dataDir)
    assert.equal(index.entries.length, 2)
    assert.equal(index.entries.some(entry => entry.id === firstId), false)
    await assert.rejects(() => fs.access(archiveFilePath(app.dataDir, SESSION_ID, firstId)))
    assert.equal(app.asks(), 3)
    await app.dispose()
  })
})
