// test/integration/kt-rewind-reload.test.mjs — 真实持久化重载回归：
// 真 Cordis + 真 SessionStore + 真 PersistedSessionDataService + 真 JSONL zstd 持久化后端
// + 真 storage-json/storageDomain + 真 SessionProjectionRegistry + 真 CommandRuntime + 真 UserQuestionService。
//
// 覆盖：回退后落盘 → 关闭上下文 → 全新上下文重开同一会话，必须通过持久化层的完整校验
// （轮次/步骤/工具生命周期/surface 重放/嵌入流），且回退仍生效；undo 的结构化重放同样
// 必须能通过重开校验。

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import SessionStore from '@deepseek-ai/dsh-session-store'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import * as jsonl from '@deepseek-ai/dsh-session-persistence-jsonl'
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
} from '../helpers/ctx-harness.mjs'

const SESSION_ID = 'session-reload-under-test'

/** 组装一套真实栈（真 JSONL 持久化），挂插件并创建会话。 */
async function mountPersisted({ rootDir, storageRoot, dataDir, cwd, openExisting = false }) {
  const root = new Context()
  const fibers = []
  const mount = async (plugin, config) => { fibers.push(await root.plugin(plugin, config)) }
  await mount(Storage)
  await mount(Object.assign({}, storageJson), { root: storageRoot })
  await mount(Object.assign({}, storageDomain), { backend: 'json' })
  await mount(SessionStore)
  await mount(Object.assign({}, jsonl), { root: rootDir, compression: 'zstd' })
  await mount(PersistedSessionDataService)
  await mount(SessionProjectionRegistry)
  await mount(CommandRuntime)
  await mount(UserQuestionService)
  const plugin = await import('../../index.mjs')
  await mount(Object.assign({}, plugin, {
    apply: (ctx) => plugin.apply(ctx, {
      enabled: true,
      confirmVia: 'auto',
      maxArchives: 20,
      maxArchiveBytes: 200 * 1024 * 1024,
      dataDir,
    }),
  }))

  let session
  if (openExisting) {
    // 写句柄 + prepare 走完整构造校验（与宿主恢复一致）：读日志 → checkSessionLog → surface 重放。
    const data = await root.sessionData.open(SessionId(SESSION_ID), { mode: 'write' })
    session = root.sessions.prepare(data, { mode: 'restore' })
    await data.flush()
    root.effect(function* () {
      const detach = root.sessions.enter(session)
      try {
        root.sessions.announce(session)
      } catch (error) {
        detach()
        throw error
      }
      yield async () => {
        await data.close().catch(() => {})
        detach()
      }
    }, `test: reopen ${SESSION_ID}`)
  } else {
    session = await createLiveSession(root, SESSION_ID, { cwd })
  }
  const agent = { id: session.id, session }
  root.provide('agents', { get: id => (id === agent.id ? agent : undefined), roots: () => [agent] })
  const state = { asks: 0 }
  const scope = createScope(root, agent)
  scope.ctx.on('user-questions/request', async (request) => {
    state.asks += 1
    return { answers: request.questions.map(question => ({ id: question.id, selected: ['回退'] })) }
  })
  return {
    root,
    session,
    agent,
    asks: () => state.asks,
    dispose: async () => {
      await scope.dispose()
      for (const fiber of fibers.reverse()) await fiber.dispose()
      await root.dispose?.()
    },
  }
}

async function sharedDirs() {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'kt-rewind-reload-'))
  return {
    rootDir: path.join(base, 'sessions'),
    storageRoot: path.join(base, 'storages'),
    dataDir: path.join(base, 'data'),
    cwd: path.join(base, 'ws'),
  }
}

describe('真实 JSONL 持久化重载：回退与 undo 后日志仍可加载', () => {
  it('回退后关闭上下文，全新上下文重开同一会话：加载成功、回退仍生效、事件只增不减', async () => {
    const dirs = await sharedDirs()
    const first = await mountPersisted(dirs)
    runTurn(first.session, { turn: 1, includeSystem: true, systemText: 'SYS-PROMPT-RELOAD', userText: '第一轮保留 alpha', assistantText: 'a1' })
    runTurn(first.session, { turn: 2, userText: '第二轮暗号 beta', assistantText: 'a2', toolTexts: ['工具结果 gamma'] })
    runTurn(first.session, { turn: 3, userText: '第三轮暗号 delta', assistantText: 'a3' })
    const rewind = await executeCommand(first.root, first.agent, '/kt-rewind 2')
    assert.equal(rewind.kind, 'success', rewind.text)
    const firstTypes = first.session.snapshotEvents().map(e => `${e.seq}:${e.type}`)
    await first.root.sessions.flush(first.session)
    await first.dispose()

    const second = await mountPersisted({ ...dirs, openExisting: true })
    const afterTypes = second.session.snapshotEvents().map(e => `${e.seq}:${e.type}`)
    // 恢复会话时宿主会在末尾追加一条 session/end-seed 标记；原有事件前缀必须原样保留。
    assert.deepEqual(afterTypes.slice(0, firstTypes.length), firstTypes, '原有事件前缀原样保留')
    assert.ok(afterTypes.slice(firstTypes.length).every(entry => entry.endsWith(':session/end-seed')), '只允许宿主追加继承标记')
    const messages = derivedTexts(second.session)
    assert.ok(messages.some(text => text.includes('第一轮保留 alpha')), '回退点之前的消息仍在')
    assert.ok(messages.some(text => text.includes('此前的对话已在此处回退')), '回退标记仍在模型可见历史中')
    assert.equal(messages.some(text => text.includes('第二轮暗号 beta')), false, '被回退消息不在模型上下文')
    assert.equal(messages.some(text => text.includes('a2')), false)
    assert.equal(messages.some(text => text.includes('工具结果 gamma')), false)
    assert.equal(messages.some(text => text.includes('第三轮暗号 delta')), false)
    // surface 节点 0（system prompt）仍在。
    const surfaceNodes = [...second.session.surface.nodes]
    const systemNode = second.session.snapshotEvents().find(event => event.seq === surfaceNodes[0])
    assert.equal(systemNode.type, 'system/message')
    // 重开后的会话可以继续追加新 turn（真实宿主用 turnBoundary 投影的 lastTurn 继续编号）。
    const lastTurn = Math.max(...second.session.snapshotEvents().filter(event => event.type === 'turn/start').map(event => event.data.turn))
    runTurn(second.session, { turn: lastTurn + 1, userText: '重开后新消息', assistantText: '重开后新回复' })
    const after = derivedTexts(second.session)
    assert.ok(after.some(text => text.includes('重开后新消息')))
    assert.ok(after.some(text => text.includes('重开后新回复')))
    await second.root.sessions.flush(second.session)
    await second.dispose()
  })

  it('undo 的结构化重放在真实 JSONL 后端上通过重开校验，模型重新可见归档消息', async () => {
    const dirs = await sharedDirs()
    const first = await mountPersisted(dirs)
    runTurn(first.session, { turn: 1, includeSystem: true, userText: 'keep one', assistantText: 'a1' })
    runTurn(first.session, { turn: 2, userText: '要撤销的回退 beta', assistantText: '回复二', toolTexts: ['工具结果 gamma'] })
    const rewind = await executeCommand(first.root, first.agent, '/kt-rewind 2')
    assert.equal(rewind.kind, 'success', rewind.text)
    const undo = await executeCommand(first.root, first.agent, '/kt-rewind undo')
    assert.equal(undo.kind, 'success', undo.text)
    await first.root.sessions.flush(first.session)
    await first.dispose()

    const second = await mountPersisted({ ...dirs, openExisting: true })
    const messages = derivedTexts(second.session)
    assert.ok(messages.some(text => text.includes('要撤销的回退 beta')), '归档用户消息重新可见')
    assert.ok(messages.some(text => text.includes('回复二')), '归档助手消息重新可见')
    assert.ok(messages.some(text => text.includes('工具结果 gamma')), '归档工具结果重新可见')
    assert.ok(messages.some(text => text.includes('此前的对话已在此处回退')), '回退标记保留')
    assert.ok(messages.some(text => text.includes('keep one')), '未回退消息保留')
    // 重开后还能继续正常对话。
    const lastTurn = Math.max(...second.session.snapshotEvents().filter(event => event.type === 'turn/start').map(event => event.data.turn))
    runTurn(second.session, { turn: lastTurn + 1, userText: 'undo 后新消息', assistantText: 'undo 后新回复' })
    assert.ok(derivedTexts(second.session).some(text => text.includes('undo 后新回复')))
    await second.root.sessions.flush(second.session)
    await second.dispose()
  })

  it('手动 /kt-rewind compact 的压缩生命周期日志在真 JSONL 落盘与全新上下文重开校验通过', async () => {
    const dirs = await sharedDirs()
    const first = await mountPersisted(dirs)
    first.root.provide('agentDefaultModel', { currentSelection: () => ({ provider: 'test', model: 'test-model' }) })
    first.root.provide('llm', {
      async prepareCall(config) {
        return {
          config,
          async *stream() {
            const text = '## 目标\n继续推进\n\n## 约束与偏好\n无\n\n## 进度\n### Done\n无\n### In Progress\n无\n### Blocked\n无\n\n## 关键决策\n无\n\n## 下一步\n继续\n\n## 关键上下文\n无'
            yield { type: 'block-start', index: 0, blockType: 'text' }
            yield { type: 'text-delta', index: 0, text }
            yield { type: 'block-end', index: 0, block: { type: 'text', text } }
            yield { type: 'finish', reason: { kind: 'stop' } }
          },
        }
      },
    })
    for (let t = 1; t <= 4; t += 1) {
      runTurn(first.session, { turn: t, includeSystem: t === 1, userText: '第' + t + '轮问题 ' + '长内容'.repeat(3000), assistantText: '第' + t + '轮回答 ' + '回答内容'.repeat(3000) })
    }
    const cmd = await executeCommand(first.root, first.agent, '/kt-rewind compact')
    assert.equal(cmd.kind, 'success', cmd.text)
    await first.root.sessions.flush(first.session)
    const evs = first.session.snapshotEvents()
    assert.ok(evs.some(e => e.type === 'compaction/start'))
    assert.ok(evs.some(e => e.type === 'compaction/summary'))
    assert.ok(evs.some(e => e.type === 'compaction/end'))
    await first.dispose()

    const second = await mountPersisted({ ...dirs, openExisting: true })
    const loaded = second.session.snapshotEvents()
    assert.ok(loaded.some(e => e.type === 'compaction/summary'))
    assert.ok(derivedTexts(second.session).join('\n').includes('<compacted-summary>'))
    await second.root.sessions.flush(second.session)
    await second.dispose()
  })
})
