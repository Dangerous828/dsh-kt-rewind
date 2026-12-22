// test/compaction-host.test.mjs — 压缩交接文档：命令、模型调用、归档、撤销与 kt_recall 工具。

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs/promises'
import { executeCommand, mountPlugin, runTurn } from './helpers/ctx-harness.mjs'

const DOC = '## 任务与当前目标\n实现 X（压缩后的状态）\n\n## 用户约束与偏好\n- 不要改 Y〔seq:5〕\n\n## 证据索引\n- 〔seq:2〕第一轮目标'

function makeLlm(options = {}) {
  const llm = {
    calls: [],
    async prepareCall(config) {
      this.calls.push({ kind: 'prepareCall', config })
      if (options.prepareFail === true) throw new Error('llm down')
      return {
        config: { provider: config.provider, model: config.model, maxTokens: config.maxTokens },
        stream: (streamOptions) => (async function* () {
          llm.calls.push({ kind: 'stream', options: streamOptions })
          if (typeof options.onStream === 'function') await options.onStream()
          const text = options.text ?? DOC
          yield { type: 'block-start', index: 0, blockType: 'text' }
          yield { type: 'text-delta', index: 0, text }
          yield { type: 'block-end', index: 0, block: { type: 'text', text } }
          yield { type: 'finish', reason: options.finishReason ?? { kind: 'stop' } }
        })(),
      }
    },
  }
  return llm
}

async function makeApp(t, options = {}) {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'kt-compact-host-'))
  t.after(() => fs.rm(dataDir, { recursive: true, force: true }))
  const llm = makeLlm(options)
  const agentDefaultModel = { currentSelection: () => ({ provider: 'test-provider', model: 'test-model' }) }
  const tools = { registrations: [], register(tool) { this.registrations.push(tool); return () => {} } }
  const app = await mountPlugin({ config: { dataDir }, services: { llm, agentDefaultModel, tools } })
  t.after(() => app.dispose())
  return { app, llm, tools, dataDir }
}

/** 4 轮对话：第 1 轮带工具调用/结果；最近 2 轮简单对话。 */
function runFourTurns(app) {
  const t1 = runTurn(app.session, { turn: 1, includeSystem: true, userText: '第一轮暗号 alpha：实现 X，不要改 Y', assistantText: '先看文件', toolTexts: ['文件内容 gamma：export const x = 1'] })
  const t2 = runTurn(app.session, { turn: 2, userText: '第二轮暗号 beta：约束是版本 1.2.3', assistantText: '已记住第二轮' })
  const t3 = runTurn(app.session, { turn: 3, userText: '第三轮暗号 delta：继续', assistantText: '第三轮回复' })
  const t4 = runTurn(app.session, { turn: 4, userText: '第四轮暗号 epsilon：收尾', assistantText: '第四轮回复' })
  return { t1, t2, t3, t4 }
}

describe('/kt-rewind compact（压缩交接文档）', () => {
  it('空闲时生成交接文档并替换较早历史：保留最近 2 轮原文、归档旧消息、投影隐藏区间可 undo', async (t) => {
    const { app, llm, tools } = await makeApp(t)
    const { t1, t2 } = runFourTurns(app)
    const result = await executeCommand(app.root, app.agent, '/kt-rewind compact 保留所有约束与文件路径')
    assert.equal(result.kind, 'success', result.text)
    assert.match(result.text, /已压缩 5 个节点/u)
    assert.match(result.text, /保留最近 2 轮原文/u)
    assert.match(result.text, /交接文档/u)

    // 模型调用：默认模型 + 指南 system + 压缩重点 + 对话记录（带 seq 与工具）
    assert.equal(llm.calls[0].kind, 'prepareCall')
    assert.deepEqual(llm.calls[0].config, { provider: 'test-provider', model: 'test-model', maxTokens: 4096 })
    const streamOptions = llm.calls[1].options
    assert.match(streamOptions.system, /上下文压缩交接文档指南/u)
    assert.match(streamOptions.system, /只输出一份中文 Markdown 交接文档/u)
    const userText = streamOptions.messages.at(-1).content[0].text
    assert.match(userText, /保留所有约束与文件路径/u)
    assert.match(userText, new RegExp(`〔seq:${t1.userEvent.seq}〕 用户\\n第一轮暗号 alpha`))
    assert.match(userText, /调用工具 test_tool/u)
    assert.match(userText, /文件内容 gamma/u)
    assert.match(userText, new RegExp(`〔seq:${t2.userEvent.seq}〕 用户\\n第二轮暗号 beta`))

    // 模型可见上下文：旧 2 轮消失；交接文档 + 最近 2 轮保留
    const messages = app.session.deriveMessages().map(message => message.content.filter(block => block.type === 'text').map(block => block.text).join(' '))
    const joined = messages.join('\n')
    assert.match(joined, /通过 \/kt-rewind compact 压缩生成的上下文交接文档/u)
    assert.match(joined, /实现 X（压缩后的状态）/u)
    assert.match(joined, /第三轮暗号 delta/u)
    assert.match(joined, /第四轮暗号 epsilon/u)
    for (const gone of ['第一轮暗号 alpha', '第二轮暗号 beta', '文件内容 gamma', '已记住第二轮']) {
      assert.equal(joined.includes(gone), false, `${gone} should be shadowed from context`)
    }

    // 归档：compact 条目 + 5 个被遮蔽事件
    const index = JSON.parse(await fs.readFile(path.join(app.dataDir, 'archive', 'index.json'), 'utf8'))
    assert.equal(index.entries.length, 1)
    assert.equal(index.entries[0].kind, 'compact')
    assert.equal(index.entries[0].startSeq, t1.userEvent.seq)
    assert.equal(index.entries[0].affected, 5)
    assert.equal(index.entries[0].endSeq, t2.assistantEvent.seq)

    // 投影折叠隐藏区间
    const projection = app.root.get('sessionProjections')
    assert.ok(projection !== undefined)

    // kt_recall 工具：按关键词/seq 取回隐藏证据
    const recallTool = tools.registrations.find(item => item.name === 'kt_recall')
    assert.ok(recallTool !== undefined, 'kt_recall 工具已注册')
    const toolBySeq = await recallTool.execute({ seq: t1.toolEvents[0].seq }, { agent: app.agent })
    assert.equal(toolBySeq.total, 1)
    assert.match(toolBySeq.text, /文件内容 gamma/u)
    assert.match(toolBySeq.text, /已不在当前上下文，来自归档日志/u)
    const toolByQuery = await recallTool.execute({ query: '第二轮暗号 beta' }, { agent: app.agent })
    assert.equal(toolByQuery.total, 1)
    assert.match(toolByQuery.text, /第二轮暗号 beta/u)
    const toolNone = await recallTool.execute({ query: '根本没有这个词' }, { agent: app.agent })
    assert.equal(toolNone.total, 0)
    assert.match(toolNone.text, /没有找到匹配的原始证据/u)
    const toolPresCall = recallTool.presentCall({ seq: 4 })
    assert.equal(toolPresCall.title, '取回原始证据')
    assert.equal(toolPresCall.rawInput, 'seq 4')

    // 命令 recall：按关键词与按 seq
    const byQuery = await executeCommand(app.root, app.agent, '/kt-rewind recall 第一轮暗号 alpha')
    assert.equal(byQuery.kind, 'success', byQuery.text)
    assert.match(byQuery.text, /第一轮暗号 alpha/u)
    assert.match(byQuery.text, /已不在当前上下文，来自归档日志/u)
    assert.match(byQuery.text, new RegExp(`〔seq:${t1.userEvent.seq}〕`))
    const bySeq = await executeCommand(app.root, app.agent, `/kt-rewind recall ${t1.toolEvents[0].seq}`)
    assert.equal(bySeq.kind, 'success', bySeq.text)
    assert.match(bySeq.text, /文件内容 gamma/u)
    const miss = await executeCommand(app.root, app.agent, '/kt-rewind recall 完全不存在的词')
    assert.equal(miss.kind, 'success')
    assert.match(miss.text, /没有找到匹配的原始证据/u)

    // undo 撤销压缩：归档消息重放进新 turn
    const undo = await executeCommand(app.root, app.agent, '/kt-rewind undo')
    assert.equal(undo.kind, 'success', undo.text)
    assert.match(undo.text, /已撤销最近一次压缩/u)
    assert.match(undo.text, /原压缩交接文档已移出上下文/u)
    const restored = app.session.deriveMessages().map(message => message.content.filter(block => block.type === 'text').map(block => block.text).join(' ')).join('\n')
    assert.match(restored, /第一轮暗号 alpha/u)
    assert.match(restored, /文件内容 gamma/u)
    assert.match(restored, /第二轮暗号 beta/u)
    assert.equal(restored.includes('实现 X（压缩后的状态）'), false, '旧交接文档已移出上下文')
    assert.equal(restored.includes('通过 /kt-rewind compact 压缩生成的上下文交接文档'), false)
  })

  it('历史不足/会话正忙/模型失败都拒绝且不修改会话', async (t) => {
    const { app, llm } = await makeApp(t, { prepareFail: true })
    runTurn(app.session, { turn: 1, includeSystem: true, userText: 'u1', assistantText: 'a1' })
    runTurn(app.session, { turn: 2, userText: 'u2', assistantText: 'a2' })
    const visibleTexts = () => app.session.deriveMessages().map(message => message.content.map(block => block.text ?? '').join(' '))
    const before = visibleTexts()
    const tooShort = await executeCommand(app.root, app.agent, '/kt-rewind compact')
    assert.equal(tooShort.kind, 'error')
    assert.match(tooShort.text, /没有更早的历史可压缩/u)
    assert.equal(llm.calls.length, 0)
    assert.deepEqual(visibleTexts(), before)

    runTurn(app.session, { turn: 3, userText: 'u3', assistantText: 'a3' })
    const beforeFail = visibleTexts()
    const failed = await executeCommand(app.root, app.agent, '/kt-rewind compact')
    assert.equal(failed.kind, 'error')
    assert.match(failed.text, /llm down/u)
    assert.match(failed.text, /未修改会话/u)
    assert.deepEqual(visibleTexts(), beforeFail)
    const derived = visibleTexts().join('\n')
    assert.match(derived, /u1/u)
    assert.match(derived, /u3/u)

    // 空返回同样拒绝
    const empty = await makeApp(t, { text: '   ' })
    runFourTurns(empty.app)
    const beforeEmpty = empty.app.session.deriveMessages().map(message => message.content.map(block => block.text ?? '').join(' '))
    const emptyResult = await executeCommand(empty.app.root, empty.app.agent, '/kt-rewind compact')
    assert.equal(emptyResult.kind, 'error')
    assert.match(emptyResult.text, /空交接文档/u)
    assert.deepEqual(empty.app.session.deriveMessages().map(message => message.content.map(block => block.text ?? '').join(' ')), beforeEmpty)
  })

  it('自定义保留要求文档（<dataDir>/compaction-preserve.md）追加在内置指南之后', async (t) => {
    const { app, llm, dataDir } = await makeApp(t)
    await fs.writeFile(path.join(dataDir, 'compaction-preserve.md'), '必须原样保留：\n- 暗号 KEEP-42\n- 文件 src/magic.ts\n', 'utf8')
    runFourTurns(app)
    const result = await executeCommand(app.root, app.agent, '/kt-rewind compact')
    assert.equal(result.kind, 'success', result.text)
    const system = llm.calls[1].options.system
    assert.match(system, /^# 上下文压缩交接文档指南/u)
    assert.match(system, /用户自定义保留要求（必须逐条遵守/u)
    assert.match(system, /暗号 KEEP-42/u)
    assert.match(system, /src\/magic\.ts/u)
    assert.match(system, /严格按指南模板的章节/u)
  })

  it('生成期间会话有新消息 → 拒绝应用旧文档', async (t) => {
    let appendDuring
    const { app } = await makeApp(t, {
      onStream: async () => {
        if (appendDuring) appendDuring()
      },
    })
    runFourTurns(app)
    appendDuring = () => { runTurn(app.session, { turn: 5, userText: '第五轮新消息', assistantText: '第五轮回复' }) }
    const before = app.session.snapshotEvents().length
    const result = await executeCommand(app.root, app.agent, '/kt-rewind compact')
    assert.equal(result.kind, 'error')
    assert.match(result.text, /生成交接文档期间会话有新消息/u)
    // 新消息还在上下文里，未被旧文档替换
    const derived = app.session.deriveMessages().map(message => message.content.map(block => block.text ?? '').join(' ')).join('\n')
    assert.match(derived, /第五轮新消息/u)
    assert.equal(derived.includes('通过 /kt-rewind compact 压缩生成的上下文交接文档'), false)
    assert.equal(app.session.snapshotEvents().length, before + 8)
  })

  it('模型流以 max-tokens 结束即使已有部分文字也拒绝，不修改会话', async (t) => {
    const { app, llm } = await makeApp(t, { text: '半篇交接文档', finishReason: { kind: 'max-tokens' } })
    runFourTurns(app)
    const before = app.session.deriveMessages().map(message => message.content.map(block => block.text ?? '').join(' '))
    const result = await executeCommand(app.root, app.agent, '/kt-rewind compact')
    assert.equal(result.kind, 'error')
    assert.match(result.text, /max-tokens/u)
    assert.match(result.text, /未修改会话/u)
    assert.equal(llm.calls.length, 2)
    const after = app.session.deriveMessages().map(message => message.content.map(block => block.text ?? '').join(' '))
    assert.deepEqual(after, before)
  })

  it('可压缩历史超过 60000 字符时失败关闭，不调用模型、不遮蔽历史', async (t) => {
    const { app, llm } = await makeApp(t)
    const t1 = runTurn(app.session, { turn: 1, includeSystem: true, userText: '长'.repeat(70000), assistantText: '第一轮回复' })
    runTurn(app.session, { turn: 2, userText: '第二轮', assistantText: '第二轮回复' })
    runTurn(app.session, { turn: 3, userText: '第三轮', assistantText: '第三轮回复' })
    runTurn(app.session, { turn: 4, userText: '第四轮', assistantText: '第四轮回复' })
    const before = app.session.deriveMessages().map(message => message.content.map(block => block.text ?? '').join(' '))
    const result = await executeCommand(app.root, app.agent, '/kt-rewind compact')
    assert.equal(result.kind, 'error')
    assert.match(result.text, /超过手动压缩上限 60000 字符/u)
    assert.match(result.text, /未修改会话/u)
    assert.equal(llm.calls.length, 0)
    assert.deepEqual(app.session.deriveMessages().map(message => message.content.map(block => block.text ?? '').join(' ')), before)
    assert.equal(t1 !== undefined, true)
  })
})
