// test/handoff-host.test.mjs — 对话交接宿主（真实 Cordis/SessionStore + fake 服务）。

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs/promises'
import { executeCommand, mountPlugin, runTurn } from './helpers/ctx-harness.mjs'

const COLD_EVENTS = [
  { type: 'turn/start', seq: 0, time: 1000, data: { turn: 1 } },
  { type: 'step/start', seq: 1, time: 1001, data: { turn: 1, step: 1 } },
  {
    type: 'user/message', seq: 2, time: 1002, surfaceOp: 'append',
    data: { id: 'u1', role: 'user', content: [{ type: 'text', text: '老问题：请实现功能 X' }], source: { kind: 'user' } },
  },
  {
    type: 'assistant/message', seq: 3, time: 1003, surfaceOp: 'append',
    data: { turn: 1, step: 1, message: { id: 'a1', role: 'assistant', content: [{ type: 'text', text: '已经实现了功能 X 的一半' }], source: { kind: 'model' } }, stream: [] },
  },
  { type: 'step/end', seq: 4, time: 1004, data: { turn: 1, step: 1 } },
  { type: 'turn/end', seq: 5, time: 1005, data: { turn: 1, reason: { kind: 'completed' } } },
]

const FIXTURES = {
  'session-cold': { header: { id: 'session-cold', cwd: '/work/cold', agentPreset: 'engineer' }, title: '老对话标题', events: COLD_EVENTS },
  'session-sub': { header: { id: 'session-sub', cwd: '/work', agentPreset: 'engineer', origin: 'subagent' }, title: '子代理', events: COLD_EVENTS },
  'session-side': { header: { id: 'session-side', cwd: '/work', agentPreset: 'engineer', origin: 'side' }, title: '侧边', events: COLD_EVENTS },
  'session-empty': { header: { id: 'session-empty', cwd: '/work' }, title: '空会话', events: [] },
}

function summaryOf(config = {}) {
  if (config.summary !== undefined) return config.summary
  return '## 目标\n继续完成功能 X\n## 下一步\n补测试'
}

async function makeHarness(t, options = {}) {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'kt-handoff-host-'))
  t.after(() => fs.rm(dataDir, { recursive: true, force: true }))
  const holder = {}
  const sessionController = {
    calls: [],
    count: 0,
    async create(request) {
      this.calls.push({ kind: 'create', request })
      this.count += 1
      return { sessionId: `session-new-${this.count}`, ...(request.agentPreset === undefined ? {} : { agentPreset: request.agentPreset }) }
    },
    async selectModel(request) {
      this.calls.push({ kind: 'selectModel', request })
      return { selected: { provider: request.provider, model: request.model, ...(request.reasoningEffort === undefined ? {} : { reasoningEffort: request.reasoningEffort }) } }
    },
    async rename(request) {
      this.calls.push({ kind: 'rename', request })
      return { title: request.title, seq: 1 }
    },
    async prompt(request, _signal) {
      this.calls.push({ kind: 'prompt', request })
      return { accepted: true }
    },
  }
  const llm = {
    calls: [],
    async prepareCall(config) {
      this.calls.push({ kind: 'prepareCall', config })
      if (options.llmFail === true) throw new Error('llm down')
      return {
        config: { provider: config.provider, model: config.model, maxTokens: config.maxTokens },
        stream: (streamOptions) => (async function* () {
          llm.calls.push({ kind: 'stream', options: streamOptions })
          const text = summaryOf(options)
          yield { type: 'block-start', index: 0, blockType: 'text' }
          yield { type: 'text-delta', index: 0, text }
          yield { type: 'block-end', index: 0, block: { type: 'text', text } }
          yield { type: 'finish', reason: { kind: 'stop' } }
        })(),
      }
    },
  }
  const agentDefaultModel = {
    selection: options.selection ?? { provider: 'test-provider', model: 'test-model' },
    currentSelection() { return this.selection },
  }
  const tools = {
    registrations: [],
    register(tool) { this.registrations.push(tool); return () => {} },
  }
  const sessionQuery = {
    async readSession(id) {
      if (FIXTURES[id] !== undefined) return { session: FIXTURES[id].header, events: FIXTURES[id].events }
      if (holder.app !== undefined && id === String(holder.app.session.id)) {
        return { session: holder.app.session.header, events: holder.app.session.snapshotEvents() }
      }
      throw new Error(`session missing: ${id}`)
    },
    async readTitle(id) {
      if (FIXTURES[id] !== undefined) return { title: FIXTURES[id].title }
      if (holder.app !== undefined && id === String(holder.app.session.id)) return { title: '当前会话标题' }
      return undefined
    },
  }
  const workspaceRegistry = {
    archivedSessionIds: [],
    pinnedSessionIds: [],
    async archiveSession() {},
    async unarchiveSession() {},
    list() {
      return [{
        id: 'ws-1', title: 'Workspace One', path: '/work',
        sessionIds: ['session-cold', 'session-under-test', 'session-sub', 'session-side', 'session-empty'],
        getSessionHeaders: () => Object.values(FIXTURES).map(item => item.header),
      }]
    },
  }
  const config = { ...options.config }
  const app = await mountPlugin({
    config: { ...config, dataDir },
    services: { sessionController, llm, agentDefaultModel, tools, sessionQuery, workspaceRegistry, ...(options.extraServices) },
  })
  holder.app = app
  t.after(() => app.dispose())
  return { app, sessionController, llm, agentDefaultModel, tools, sessionQuery, workspaceRegistry, holder, dataDir }
}

function promptRequest(controller, index) {
  return controller.calls.filter(call => call.kind === 'prompt')[index].request
}

describe('handoffSession（右击冷会话）', () => {
  it('摘要成功：读来源 → 默认模型摘要 → 同 workspace 新会话 → rename → prompt 首条消息', async (t) => {
    const h = await makeHarness(t)
    const remote = h.app.root.get('ktRewind')
    const result = await remote.handoffSession('session-cold', '下一段重点：补测试')
    assert.equal(result.ok, true, result.error)
    assert.equal(result.sessionId, 'session-new-1')
    assert.equal(result.title, '交接 · 老对话标题')
    assert.equal(result.warning, undefined)

    const calls = h.sessionController.calls
    assert.equal(calls[0].kind, 'create')
    assert.deepEqual(calls[0].request, { workspaceId: 'ws-1', agentPreset: 'engineer' })
    assert.deepEqual(calls[1].kind, 'selectModel')
    assert.equal(calls[1].request.provider, 'test-provider')
    assert.equal(calls[1].request.model, 'test-model')
    assert.deepEqual(calls[2], { kind: 'rename', request: { sessionId: 'session-new-1', title: '交接 · 老对话标题' } })
    const prompt = calls[3].request
    assert.equal(prompt.sessionId, 'session-new-1')
    assert.equal(prompt.mode, 'queue')
    assert.equal(typeof prompt.requestId, 'string')
    assert.ok(prompt.requestId.length > 0)
    const text = prompt.content[0].text
    assert.match(text, /^## 交接\n\n来源会话 ID：session-cold\n\n/u)
    assert.match(text, /## 目标\n继续完成功能 X/u)
    assert.match(text, /## 下一步任务\n\n下一段重点：补测试/u)

    assert.equal(h.llm.calls[0].kind, 'prepareCall')
    assert.equal(h.llm.calls[0].config.provider, 'test-provider')
    assert.equal(h.llm.calls[0].config.model, 'test-model')
    const streamOptions = h.llm.calls[1].options
    assert.equal(streamOptions.provider, 'test-provider')
    assert.equal(streamOptions.model, 'test-model')
    assert.equal(streamOptions.system.includes('## 目标'), true)
    assert.match(streamOptions.messages[0].content[0].text, /原标题：老对话标题/u)
    // 底稿焦点无关：focus 不进入预写 prompt，而作为 ## 下一步任务 拼入首条消息
    assert.equal(streamOptions.messages[0].content[0].text.includes('下一段对话的重点'), false)
    assert.match(streamOptions.messages[0].content[0].text, /老问题：请实现功能 X/u)
    assert.equal(h.llm.calls[0].config.maxTokens, 3072)
  })

  it('模型失败降级为最近对话节选并在 warning 说明', async (t) => {
    const h = await makeHarness(t, { llmFail: true })
    const result = await h.app.root.get('ktRewind').handoffSession('session-cold', '')
    assert.equal(result.ok, true, result.error)
    assert.match(result.warning, /自动摘要失败/u)
    assert.match(result.warning, /llm down/u)
    const text = promptRequest(h.sessionController, 0).content[0].text
    assert.match(text, /自动摘要不可用/u)
    assert.match(text, /老问题：请实现功能 X/u)
    assert.match(text, /已经实现了功能 X 的一半/u)
    assert.equal(text.includes('## 下一步任务'), false)
  })

  it('默认模型未配置也走降级；超长摘要按 handoffMaxBytes 截断并脱敏', async (t) => {
    const h = await makeHarness(t, {
      config: { handoffMaxBytes: 1024 },
      summary: '## 目标\nsk-abcdefghijklmnopqrstuv password=hunter2\n' + '长'.repeat(800),
    })
    const result = await h.app.root.get('ktRewind').handoffSession('session-cold', '')
    assert.equal(result.ok, true, result.error)
    assert.match(result.warning, /超过上限/u)
    const text = promptRequest(h.sessionController, 0).content[0].text
    assert.equal(new TextEncoder().encode(text).length <= 1024, true)
    assert.equal(text.includes('sk-abcdefghijklmnopqrstuv'), false)
    assert.equal(text.includes('hunter2'), false)
    assert.match(text, /已截断/u)

    const h2 = await makeHarness(t)
    h2.agentDefaultModel.selection = {}
    const result2 = await h2.app.root.get('ktRewind').handoffSession('session-cold', '')
    assert.equal(result2.ok, true, result2.error)
    assert.match(result2.warning, /自动摘要失败/u)
  })

  it('拒绝来源：子代理/侧边/无内容/不存在，以及禁用交接', async (t) => {
    const h = await makeHarness(t)
    const remote = h.app.root.get('ktRewind')
    const sub = await remote.handoffSession('session-sub', '')
    assert.equal(sub.ok, false)
    assert.match(sub.error, /子代理会话不提供交接/u)
    const side = await remote.handoffSession('session-side', '')
    assert.equal(side.ok, false)
    assert.match(side.error, /侧边会话不提供交接/u)
    const empty = await remote.handoffSession('session-empty', '')
    assert.equal(empty.ok, false)
    assert.match(empty.error, /没有可交接的对话内容/u)
    const missing = await remote.handoffSession('session-nope', '')
    assert.equal(missing.ok, false)
    assert.match(missing.error, /读取来源会话失败|找不到会话/u)
    assert.equal(h.sessionController.calls.length, 0)

    const disabled = await makeHarness(t, { config: { handoffEnabled: false } })
    const off = await disabled.app.root.get('ktRewind').handoffSession('session-cold', '')
    assert.equal(off.ok, false)
    assert.match(off.error, /禁用/u)
    assert.equal(disabled.sessionController.calls.length, 0)
  })
})

describe('交接底稿预写命中与失效', () => {
  it('连续两次 handoffSession 第二次命中草稿不新增 LLM 调用，且 prompt 不含 focus', async (t) => {
    const h = await makeHarness(t)
    const remote = h.app.root.get('ktRewind')
    const first = await remote.handoffSession('session-cold', '下一段只做回归验证')
    assert.equal(first.ok, true, first.error)
    const firstPrompt = promptRequest(h.sessionController, 0).content[0].text
    assert.match(firstPrompt, /## 下一步任务\n\n下一段只做回归验证/u)
    const firstLlmCalls = h.llm.calls.length
    assert.equal(firstLlmCalls, 2, 'prepareCall + stream 各一次')
    const baseUserPrompt = h.llm.calls[1].options.messages[0].content[0].text
    assert.equal(baseUserPrompt.includes('下一段只做回归验证'), false)

    const second = await remote.handoffSession('session-cold', '另一个完全不同的焦点')
    assert.equal(second.ok, true, second.error)
    assert.equal(h.llm.calls.length, firstLlmCalls, '第二次直接命中交接底稿')
    const secondPrompt = promptRequest(h.sessionController, 1).content[0].text
    assert.match(secondPrompt, /## 下一步任务\n\n另一个完全不同的焦点/u)
    assert.match(secondPrompt, /继续完成功能 X/u)
  })

  it('surface 变化后旧草稿不命中，重新生成新底稿', async (t) => {
    const h = await makeHarness(t)
    const remote = h.app.root.get('ktRewind')
    const events = [...COLD_EVENTS]
    h.sessionQuery.readSession = async (id) => {
      if (id === 'session-cold') return { session: FIXTURES[id].header, events }
      throw new Error(`session missing: ${id}`)
    }
    const first = await remote.handoffSession('session-cold', '')
    assert.equal(first.ok, true, first.error)
    assert.equal(h.llm.calls.length, 2)

    events.push({
      type: 'user/message', seq: 6, time: 1006, surfaceOp: 'append',
      data: { id: 'u2', role: 'user', content: [{ type: 'text', text: '新增的第二轮用户要求' }], source: { kind: 'user' } },
    })
    const second = await remote.handoffSession('session-cold', '')
    assert.equal(second.ok, true, second.error)
    assert.equal(h.llm.calls.length, 4, 'surface key 变化后重新调用模型')
    assert.match(h.llm.calls[3].options.messages[0].content[0].text, /新增的第二轮用户要求/u)
  })

  it('默认 handoffPrebuild=false：打开弹窗与 turn/end 均不做后台预写，提交时现场写一次且结果复用', async (t) => {
    const h = await makeHarness(t)
    runTurn(h.app.session, { turn: 1, userText: '省 token 默认策略验证', assistantText: '第一轮回复' })
    const remote = h.app.root.get('ktRewind')
    const streams = () => h.llm.calls.filter(call => call.kind === 'stream').length

    const optRes = await remote.handoffOptions('session-under-test')
    assert.equal(optRes.ok, true, optRes.error)
    const info = JSON.parse(optRes.json)
    assert.equal(info.draft?.status, 'idle')
    h.app.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    await new Promise(r => setTimeout(r, 20))
    assert.equal(streams(), 0, '默认后台不调用模型预写')

    const r1 = await remote.handoffSession('session-under-test', '第一次任务')
    assert.equal(r1.ok, true, r1.error)
    assert.equal(streams(), 1, '提交时现场生成一次摘要')

    const r2 = await remote.handoffSession('session-under-test', '第二次不同重点')
    assert.equal(r2.ok, true, r2.error)
    assert.equal(streams(), 1, '同段可见对话未变化时复用已生成结果，不额外消耗 token')
    assert.match(promptRequest(h.sessionController, 1).content[0].text, /第二次不同重点/u)
  })

  it('handoffDialogPrebuild=true 独立控制弹窗预写（handoffPrebuild=false 时也生效），提交复用预写结果不重复调模型', async (t) => {
    const h = await makeHarness(t, { config: { handoffDialogPrebuild: true, handoffPrebuild: false, tidyAutoArchive: false, tidyAutoDelete: false } })
    runTurn(h.app.session, { turn: 1, userText: '弹窗独立预写验证', assistantText: '已完成第一步' })
    const remote = h.app.root.get('ktRewind')
    const optRes = await remote.handoffOptions('session-under-test')
    const info = JSON.parse(optRes.json)
    assert.ok(['preparing', 'ready'].includes(info.draft?.status), JSON.stringify(info.draft))
    let status = info.draft.status
    for (let i = 0; i < 50 && status !== 'ready'; i += 1) {
      await new Promise(r => setTimeout(r, 5))
      const poll = await remote.tidyCall(JSON.stringify({ op: 'handoffDraftStatus', sessionId: 'session-under-test' }))
      status = JSON.parse(poll.json).status
    }
    assert.equal(status, 'ready')
    const beforeStreams = h.llm.calls.filter(c => c.kind === 'stream').length
    const r = await remote.handoffSession('session-under-test', '用预写结果直接交接')
    assert.equal(r.ok, true, r.error)
    assert.equal(h.llm.calls.filter(c => c.kind === 'stream').length, beforeStreams, '提交命中预写底稿，不再调模型')
  })

  it('同时开启 handoffPrebuild 与 handoffDialogPrebuild 时 handoffOptions 触发后台预写并返回 draft，tidyCall handoffDraftStatus 可查状态，surface replace 作废草稿', async (t) => {
    const h = await makeHarness(t, { config: { handoffPrebuild: true, handoffDialogPrebuild: true, tidyAutoArchive: false, tidyAutoDelete: false } })
    runTurn(h.app.session, { turn: 1, userText: '实时会话的任务', assistantText: '做到一半' })
    const remote = h.app.root.get('ktRewind')
    const optRes = await remote.handoffOptions('session-under-test')
    assert.equal(optRes.ok, true, optRes.error)
    const info = JSON.parse(optRes.json)
    assert.ok(info.draft && ['preparing', 'ready'].includes(info.draft.status), JSON.stringify(info.draft))

    let status = info.draft.status
    for (let i = 0; i < 50 && status !== 'ready'; i += 1) {
      await new Promise(r => setTimeout(r, 5))
      const poll = await remote.tidyCall(JSON.stringify({ op: 'handoffDraftStatus', sessionId: 'session-under-test' }))
      assert.equal(poll.ok, true)
      status = JSON.parse(poll.json).status
    }
    assert.equal(status, 'ready')

    // 真实非 tool/result 的 surface replace 作废草稿并改变 surface key
    const firstSeq = h.app.session.surface.nodes[0]
    h.app.session.append('user/message', {
      id: 'replace-marker', role: 'user', content: [{ type: 'text', text: '已回退' }], source: { kind: 'plugin:kt-rewind' },
    }, { surfaceOp: { op: 'replace', startSeq: firstSeq, endSeq: firstSeq }, sourceEventSeqs: [firstSeq] })
    const after = await remote.tidyCall(JSON.stringify({ op: 'handoffDraftStatus', sessionId: 'session-under-test' }))
    assert.equal(JSON.parse(after.json).status, 'idle')
  })

  it('turn/end 防抖预写（handoffPrebuild=true）：连续触发重置计时器，origin 为 subagent 不预写', async (t) => {
    const h = await makeHarness(t, { config: { handoffPrebuild: true, tidyAutoArchive: false, tidyAutoDelete: false } })
    t.mock.timers.enable({ apis: ['setTimeout'] })
    runTurn(h.app.session, { turn: 1, userText: '防抖预写目标', assistantText: '第一轮结果' })
    t.mock.timers.tick(3000)
    h.app.session.append('turn/end', { turn: 2, reason: { kind: 'completed' } })
    t.mock.timers.tick(5999)
    assert.equal(h.llm.calls.length, 0, '防抖期内未触发预写')
    t.mock.timers.tick(1)
    await new Promise(r => setImmediate(r))
    await new Promise(r => setImmediate(r))
    assert.equal(h.llm.calls.filter(call => call.kind === 'stream').length, 1, '6s 后触发一次后台预写')

    // subagent / side 来源由 scheduleTurnEndPrebuild 入口直接过滤
    const { createHandoffHost } = await import('../lib/handoff-host.mjs')
    const isolated = createHandoffHost({ ctx: h.app.root, getLive: () => ({ handoffPrebuild: true }), warn: () => {} })
    const subSession = { id: 'sub-x', header: { origin: 'subagent' }, snapshotEvents: () => h.app.session.snapshotEvents() }
    const sideSession = { id: 'side-x', header: { origin: 'side' }, snapshotEvents: () => h.app.session.snapshotEvents() }
    isolated.scheduleTurnEndPrebuild(subSession)
    isolated.scheduleTurnEndPrebuild(sideSession)
    t.mock.timers.tick(7000)
    await new Promise(r => setImmediate(r))
    isolated.dispose()
    assert.equal(h.llm.calls.filter(call => call.kind === 'stream').length, 1, '子代理/侧边会话不触发预写')
  })
})

describe('交接附带图片', () => {
  const PNG_DATA = Buffer.from('fake-png-bytes').toString('base64')

  it('模型支持 image 且有 attachments 服务时走原生图片块，content[0] 为交接文本', async (t) => {
    const attachments = { service: true }
    const h = await makeHarness(t, { extraServices: { attachments } })
    h.llm.resolveModelInfo = async (provider, model) => ({ provider, id: model, inputModalities: ['text', 'image'] })
    const remote = h.app.root.get('ktRewind')
    const result = await remote.handoffSessionWithOptions('session-cold', '', JSON.stringify({
      images: [{ name: '示意图.png', mediaType: 'image/png', data: PNG_DATA }],
    }))
    assert.equal(result.ok, true, result.error)
    assert.equal(result.warning, undefined)
    const prompt = promptRequest(h.sessionController, 0)
    assert.equal(prompt.content.length, 2)
    assert.equal(prompt.content[0].type, 'text')
    assert.match(prompt.content[0].text, /^## 交接\n\n来源会话 ID：session-cold/u)
    assert.deepEqual(prompt.content[1], { type: 'image', data: PNG_DATA, mediaType: 'image/png', name: '示意图.png' })
  })

  it('模型不支持 image（inputModalities 仅 text）时图片落盘、content 只有 text 且 warning 说明', async (t) => {
    const attachments = { service: true }
    const h = await makeHarness(t, { extraServices: { attachments } })
    h.llm.resolveModelInfo = async (provider, model) => ({ provider, id: model, inputModalities: ['text'] })
    const remote = h.app.root.get('ktRewind')
    const result = await remote.handoffSessionWithOptions('session-cold', '', JSON.stringify({
      images: [{ name: 'local.png', mediaType: 'image/png', data: PNG_DATA }],
    }))
    assert.equal(result.ok, true, result.error)
    assert.match(result.warning ?? '', /图片/u)
    assert.match(result.warning ?? '', /保存到本地/u)
    const prompt = promptRequest(h.sessionController, 0)
    assert.equal(prompt.content.length, 1)
    assert.equal(prompt.content[0].type, 'text')
    assert.match(prompt.content[0].text, /附带图片（已保存为本地文件，可用 read_image 等工具查看）：\n- /u)
    const match = prompt.content[0].text.match(/^- (.+)$/mu)
    assert.ok(match, '包含图片绝对路径')
    const filePath = match[1]
    assert.equal(path.isAbsolute(filePath), true)
    assert.ok(filePath.startsWith(path.join(h.dataDir, 'handoff-images', prompt.sessionId)))
    const saved = await fs.readFile(filePath)
    assert.equal(saved.toString(), 'fake-png-bytes')
  })

  it('原生 prompt 被图片错误拒绝时在同一新会话内降级落盘，不清理重建会话', async (t) => {
    const h = await makeHarness(t, { extraServices: { attachments: {} } })
    // 无 resolveModelInfo → 视为支持先尝试原生；第一次 prompt 抛图片不支持
    const originalPrompt = h.sessionController.prompt.bind(h.sessionController)
    let failFirst = true
    h.sessionController.prompt = async function (request, signal) {
      if (failFirst && request.content.some(block => block.type === 'image')) {
        failFirst = false
        this.calls.push({ kind: 'prompt-rejected', request })
        throw new Error('MODEL_DOES_NOT_SUPPORT_IMAGES: model does not support image input')
      }
      return originalPrompt(request, signal)
    }
    const archived = []
    h.workspaceRegistry.archiveSession = async (id) => { archived.push(id) }
    const result = await h.app.root.get('ktRewind').handoffSessionWithOptions('session-cold', '', JSON.stringify({
      images: [{ mediaType: 'image/jpeg', data: PNG_DATA }],
    }))
    assert.equal(result.ok, true, result.error)
    assert.deepEqual(archived, [], '同一新会话内降级，不归档孤儿会话')
    assert.equal(h.sessionController.calls.filter(call => call.kind === 'create').length, 1)
    const prompts = h.sessionController.calls.filter(call => call.kind === 'prompt')
    const rejected = h.sessionController.calls.filter(call => call.kind === 'prompt-rejected')
    assert.equal(rejected.length, 1)
    assert.equal(prompts.length, 1)
    assert.equal(prompts[0].request.sessionId, rejected[0].request.sessionId)
    assert.equal(prompts[0].request.content.length, 1)
    assert.match(prompts[0].request.content[0].text, /附带图片/u)
    assert.match(result.warning ?? '', /保存到本地/u)
  })

  it('非法 mediaType 或超过 6 张返回 ok:false 且不创建会话', async (t) => {
    const h = await makeHarness(t)
    const remote = h.app.root.get('ktRewind')
    const badType = await remote.handoffSessionWithOptions('session-cold', '', JSON.stringify({
      images: [{ name: 'a.svg', mediaType: 'image/svg+xml', data: PNG_DATA }],
    }))
    assert.equal(badType.ok, false)
    assert.match(badType.error, /图片类型不支持/u)

    const tooMany = await remote.handoffSessionWithOptions('session-cold', '', JSON.stringify({
      images: Array.from({ length: 7 }, (_, i) => ({ name: `p${i}.png`, mediaType: 'image/png', data: PNG_DATA })),
    }))
    assert.equal(tooMany.ok, false)
    assert.match(tooMany.error, /最多 6 张/u)
    assert.equal(h.sessionController.calls.length, 0)
  })
})

describe('kt_handoff 工具', () => {
  it('注册为 independent 工具；显式交接正文 → 同 workspace 新会话；写仅日志插件记录；模型仍不可见', async (t) => {
    const h = await makeHarness(t)
    const tool = h.tools.registrations.find(item => item.name === 'kt_handoff')
    assert.ok(tool, 'kt_handoff registered')
    assert.equal(tool.host, 'independent')
    assert.deepEqual(Object.keys(tool.parameters.properties).sort(), ['handoff', 'task', 'title'])

    const beforeSurface = [...h.app.session.surface.nodes]
    const value = await tool.execute(
      { handoff: '## 目标\n完成交接', task: '接着写测试', title: '自定义交接' },
      { agent: h.app.agent },
    )
    assert.deepEqual(value, { session_id: 'session-new-1', title: '自定义交接', started: true })
    const calls = h.sessionController.calls
    assert.deepEqual(calls[0], { kind: 'create', request: { workspaceId: 'ws-1' } })
    assert.equal(calls[1].kind, 'selectModel')
    assert.equal(calls[2].request.title, '自定义交接')
    const text = calls[3].request.content[0].text
    assert.match(text, /^## 交接\n\n来源会话 ID：session-under-test\n\n## 目标\n完成交接/u)
    assert.match(text, /## 下一步任务\n\n接着写测试/u)
    assert.equal(h.llm.calls.length, 0, 'tool path 不调用默认模型')

    // 插件记录：ignorable，只写日志，不改变模型可见 surface
    const record = h.app.session.snapshotEvents().find(event => event.type === 'plugin:kt-rewind/handoff')
    assert.ok(record, 'plugin record appended')
    assert.equal(record.ignorable, true)
    assert.deepEqual(record.data, { to: 'session-new-1', title: '自定义交接', open: true })
    assert.deepEqual([...h.app.session.surface.nodes], beforeSurface)
    assert.equal(h.app.session.deriveMessages().some(message => JSON.stringify(message).includes('session-new-1')), false)

    // projection 暴露 handoff 提示
    const projectionRegistry = h.app.root.get('sessionProjections')
    const snapshot = projectionRegistry.snapshot(h.app.session)
    const projected = snapshot.values ? snapshot.values['kt-rewind'] : undefined
    assert.ok(projected, 'kt-rewind projection present')
    assert.equal(projected.handoff.to, 'session-new-1')
    assert.equal(projected.handoff.title, '自定义交接')
    assert.equal(projected.handoff.open, true)
    assert.equal(projected.handoff.seq, record.seq)
    assert.equal(typeof projected.handoff.time, 'number')
  })

  it('至少一个非空；仅 task 允许并默认标题；缺活动会话报错', async (t) => {
    const h = await makeHarness(t)
    const tool = h.tools.registrations.find(item => item.name === 'kt_handoff')
    await assert.rejects(() => tool.execute({ handoff: '   ', task: '' }, { agent: h.app.agent }), /至少一个非空/u)
    await assert.rejects(() => tool.execute({ handoff: 'x' }, {}), /需要一个活动会话/u)

    const value = await tool.execute({ task: '只给任务' }, { agent: h.app.agent })
    assert.equal(value.started, true)
    assert.equal(value.title, '交接 · 当前会话标题')
    const text = promptRequest(h.sessionController, 0).content[0].text
    assert.equal(text, '## 交接\n\n来源会话 ID：session-under-test\n\n## 下一步任务\n\n只给任务')
  })

  it('handoffAutoOpen=false 时记录 open:false；handoffEnabled=false 时工具拒绝', async (t) => {
    const h = await makeHarness(t, { config: { handoffAutoOpen: false } })
    const tool = h.tools.registrations.find(item => item.name === 'kt_handoff')
    await tool.execute({ handoff: '正文' }, { agent: h.app.agent })
    const record = h.app.session.snapshotEvents().find(event => event.type === 'plugin:kt-rewind/handoff')
    assert.equal(record.data.open, false)

    const disabled = await makeHarness(t, { config: { handoffEnabled: false } })
    const offTool = disabled.tools.registrations.find(item => item.name === 'kt_handoff')
    await assert.rejects(() => offTool.execute({ handoff: '正文' }, { agent: disabled.app.agent }), /禁用/u)
    assert.equal(disabled.sessionController.calls.length, 0)
  })
})

describe('/kt-handoff 命令', () => {
  it('用来源会话摘要创建新会话并自动打开（插件记录 open:true）', async (t) => {
    const h = await makeHarness(t)
    runTurn(h.app.session, { turn: 1, includeSystem: true, userText: '继续做功能 X', assistantText: '做到一半' })
    const result = await executeCommand(h.app.root, h.app.agent, '/kt-handoff 接着写测试')
    assert.equal(result.kind, 'success', result.text)
    assert.match(result.text, /已创建交接对话「交接 · 当前会话标题」（session session-new-1）/u)
    assert.equal(h.sessionController.calls.filter(call => call.kind === 'create').length, 1)
    const text = promptRequest(h.sessionController, 0).content[0].text
    assert.match(text, /## 交接/u)
    assert.match(text, /## 下一步任务\n\n接着写测试/u)
    const record = h.app.session.snapshotEvents().find(event => event.type === 'plugin:kt-rewind/handoff')
    assert.ok(record)
    assert.equal(record.data.open, true)
    assert.equal(record.data.to, 'session-new-1')
  })

})

describe('/kt-rewind handoff 子命令（与 /kt-handoff 同入口）', () => {
  it('把“重点”文案原样作为 focus，创建新会话并写打开记录', async (t) => {
    const h = await makeHarness(t)
    runTurn(h.app.session, { turn: 1, includeSystem: true, userText: '测试子命令别名', assistantText: '好的' })
    const result = await executeCommand(h.app.root, h.app.agent, '/kt-rewind handoff 别名重点：继续跑测试')
    assert.equal(result.kind, 'success', result.text)
    assert.match(result.text, /已创建交接对话/u)
    const text = promptRequest(h.sessionController, 0).content[0].text
    assert.match(text, /## 下一步任务\n\n别名重点：继续跑测试/u)
    const record = h.app.session.snapshotEvents().find(event => event.type === 'plugin:kt-rewind/handoff')
    assert.ok(record)
    assert.equal(record.data.open, true)
    // 原命令列表仍包含 handoff 子命令
    const preview = await executeCommand(h.app.root, h.app.agent, '/kt-rewind list')
    assert.equal(preview.kind, 'success')
  })

  it('handoffOptions 返回预设/模型/推理等级/团队协作及来源会话当前选择；WithOptions 按选择创建并设置', async (t) => {
    const createdAgents = new Map()
    const agentPresets = {
      defaultId: 'engineer',
      async list() { return [{ id: 'engineer', name: 'Engineer' }, { id: 'reviewer', name: 'Reviewer' }] },
      presetForSession(session) { return session?.header?.agentPreset === 'engineer' ? 'engineer' : null },
    }
    const modelController = {
      async catalog() {
        return {
          default: { provider: 'test-provider', model: 'test-model', reasoningEffort: 'medium' },
          routableProviders: ['test-provider'],
          groups: [{
            id: 'test-provider', name: 'Test Provider',
            models: [
              { id: 'test-model', name: 'Test Model', reasoning: { efforts: [{ id: 'low', name: 'Low' }, { id: 'medium', name: 'Medium' }, { id: 'high', name: 'High' }], defaultEffort: 'medium' } },
              { id: 'other-model', name: 'Other Model', reasoning: { efforts: [{ id: 'high', name: 'High' }], defaultEffort: 'high' } },
            ],
          }],
          failures: [],
        }
      },
    }
    const agentTeams = {
      enabledCalls: [],
      isEnabled() { return false },
      async setEnabled(agent, enabled) { this.enabledCalls.push({ id: agent.id, enabled }) },
    }
    const agents = { get(id) { return createdAgents.get(id) } }
    const h = await makeHarness(t, { extraServices: { agentPresets, modelController, agentTeams, agents } })
    const originalCreate = h.sessionController.create.bind(h.sessionController)
    h.sessionController.create = async function (request) {
      const result = await originalCreate(request)
      createdAgents.set(result.sessionId, { id: result.sessionId, session: { header: {} } })
      return result
    }
    const remote = h.app.root.get('ktRewind')

    const optionsResult = await remote.handoffOptions('session-cold')
    assert.equal(optionsResult.ok, true, optionsResult.error)
    const info = JSON.parse(optionsResult.json)
    assert.deepEqual(info.presets.map(p => p.id), ['engineer', 'reviewer'])
    assert.equal(info.current.agentPreset, 'engineer')
    assert.equal(info.current.provider, 'test-provider')
    assert.equal(info.current.model, 'test-model')
    assert.equal(info.models.groups[0].models[0].reasoning.defaultEffort, 'medium')
    assert.equal(info.current.teamEnabled, false)
    assert.equal(info.teamAvailable, true)

    // 默认交接（不传 options）也要带入来源会话的预设/模型/当前团队状态
    const defaults = await remote.handoffSession('session-cold', '继续')
    assert.equal(defaults.ok, true, defaults.error)
    let calls = h.sessionController.calls
    assert.deepEqual(calls[0], { kind: 'create', request: { workspaceId: 'ws-1', agentPreset: 'engineer' } })
    assert.equal(calls[1].kind, 'selectModel')
    assert.equal(calls[1].request.provider, 'test-provider')
    assert.equal(calls[1].request.model, 'test-model')
    assert.deepEqual(agentTeams.enabledCalls[0], { id: 'session-new-1', enabled: false })

    // 显式选择预设/模型/effort/团队协作
    const chosen = await remote.handoffSessionWithOptions('session-cold', '', JSON.stringify({
      agentPreset: 'reviewer', provider: 'test-provider', model: 'other-model', reasoningEffort: 'high', teamEnabled: true,
    }))
    assert.equal(chosen.ok, true, chosen.error)
    calls = h.sessionController.calls
    const createCall = calls.find(call => call.kind === 'create' && call.request.agentPreset === 'reviewer')
    assert.ok(createCall, 'create 使用选择的 preset')
    const selectCall = calls.filter(call => call.kind === 'selectModel').at(-1)
    assert.deepEqual(selectCall.request, { sessionId: 'session-new-2', provider: 'test-provider', model: 'other-model', reasoningEffort: 'high' })
    assert.deepEqual(agentTeams.enabledCalls.at(-1), { id: 'session-new-2', enabled: true })

    const bad = await remote.handoffSessionWithOptions('session-cold', '', '{bad json')
    assert.equal(bad.ok, false)
    assert.match(bad.error, /交接选项格式错误/u)
  })
})

describe('handoff 孤儿会话清理、preset 回退与 focus 去重', () => {
  it('prompt 失败时归档刚创建的新会话并返回错误', async (t) => {
    const h = await makeHarness(t)
    const archived = []
    h.workspaceRegistry.archiveSession = async (id) => { archived.push(id) }
    h.sessionController.prompt = async () => { throw new Error('prompt boom') }
    const result = await h.app.root.get('ktRewind').handoffSession('session-cold', '')
    assert.equal(result.ok, false)
    assert.match(result.error, /prompt boom/u)
    assert.deepEqual(archived, ['session-new-1'])
  })

  it('selectModel 失败时同样清理孤儿会话', async (t) => {
    const h = await makeHarness(t)
    const archived = []
    h.workspaceRegistry.archiveSession = async (id) => { archived.push(id) }
    h.sessionController.selectModel = async () => { throw new Error('model boom') }
    const result = await h.app.root.get('ktRewind').handoffSessionWithOptions('session-cold', '', JSON.stringify({ provider: 'p', model: 'm' }))
    assert.equal(result.ok, false)
    assert.match(result.error, /model boom/u)
    assert.deepEqual(archived, ['session-new-1'])
  })

  it('继承的源 preset 失效时回退默认 preset；显式选择的 preset 失效则报错', async (t) => {
    const h = await makeHarness(t)
    h.sessionController.create = async function create(request) {
      this.calls.push({ kind: 'create', request })
      if (request.agentPreset !== undefined) throw new Error(`unknown preset ${request.agentPreset}`)
      this.count += 1
      return { sessionId: `session-new-${this.count}` }
    }
    const inherited = await h.app.root.get('ktRewind').handoffSession('session-cold', '')
    assert.equal(inherited.ok, true, inherited.error)
    assert.match(inherited.warning ?? '', /原会话的 agent 预设「engineer」不可用/u)
    assert.equal(h.sessionController.calls.filter(call => call.kind === 'create').length, 2)
    assert.equal(h.sessionController.calls.filter(call => call.kind === 'create')[1].request.agentPreset, undefined)

    const h2 = await makeHarness(t)
    h2.sessionController.create = async function create(request) {
      this.calls.push({ kind: 'create', request })
      if (request.agentPreset === 'ghost') throw new Error('unknown preset ghost')
      this.count += 1
      return { sessionId: `session-new-${this.count}` }
    }
    const explicit = await h2.app.root.get('ktRewind').handoffSessionWithOptions('session-cold', '', JSON.stringify({ agentPreset: 'ghost' }))
    assert.equal(explicit.ok, false)
    assert.match(explicit.error, /unknown preset ghost/u)
    assert.equal(h2.sessionController.calls.filter(call => call.kind === 'create').length, 1)
  })

  it('focus 已出现在摘要里时首条消息不重复追加任务', async (t) => {
    const h = await makeHarness(t, { summary: '## 目标\n继续 X\n## 下一步\n下一段重点：补测试' })
    const result = await h.app.root.get('ktRewind').handoffSession('session-cold', '下一段重点：补测试')
    assert.equal(result.ok, true, result.error)
    const text = promptRequest(h.sessionController, 0).content[0].text
    assert.equal(text.split('下一段重点：补测试').length - 1, 1)
    assert.equal(text.includes('## 下一步任务'), false)
  })
})

describe('交接预设不串扰与 deferFirstPrompt', () => {
  it('未加载 options 的回退路径已移除：弹窗即使 options 缺失也走 handoffSessionWithOptions 并携带所选 agentPreset（宿主侧显式预设优先生效）', async (t) => {
    const h = await makeHarness(t)
    const remote = h.app.root.get('ktRewind')
    const r = await remote.handoffSessionWithOptions('session-cold', '补测试', JSON.stringify({ agentPreset: 'writer', explicitPreset: true }))
    assert.equal(r.ok, true, r.error)
    const createCall = h.sessionController.calls.find(c => c.kind === 'create')
    assert.equal(createCall.request.agentPreset, 'writer')
    const prompt = promptRequest(h.sessionController, 0)
    assert.ok(prompt.content[0].text.includes('## 下一步任务\n\n补测试') || prompt.content[0].text.includes('补测试'))
  })

  it('目标组合与目标预设不一致时在 prompt 前通过 presets.select 纠正；一致时不重复 select', async (t) => {
    const selectCalls = []
    const fakePresets = {
      composedPreset: () => 'squad',
      presetForSession: () => 'engineer',
      async select(agent, presetId) { selectCalls.push(presetId); fakePresets.composedPreset = () => presetId; return presetId },
      list: async () => [{ id: 'engineer' }, { id: 'squad' }, { id: 'writer' }],
      defaultId: 'engineer',
    }
    const h = await makeHarness(t, { extraServices: { agentPresets: fakePresets, agents: { get: (id) => ({ id, ctx: {} }) } } })
    const remote = h.app.root.get('ktRewind')
    const r = await remote.handoffSessionWithOptions('session-cold', '验证预设纠正', JSON.stringify({ agentPreset: 'writer' }))
    assert.equal(r.ok, true, r.error)
    assert.deepEqual(selectCalls, ['writer'], '发现 composedPreset 为 squad 与目标 writer 不一致时调用 select 纠正')
    assert.ok(h.sessionController.calls.some(c => c.kind === 'prompt'), '纠正后继续正常发送首条消息')
  })

  it('deferFirstPrompt=true：不发送首条消息、不代调 selectModel，返回 draftText 供客户端回填输入框', async (t) => {
    const h = await makeHarness(t)
    const remote = h.app.root.get('ktRewind')
    const r = await remote.handoffSessionWithOptions('session-cold', '先不发送的重点', JSON.stringify({ agentPreset: 'writer', deferFirstPrompt: true }))
    assert.equal(r.ok, true, r.error)
    assert.equal(r.deferredPrompt, true)
    assert.equal(typeof r.draftText, 'string')
    assert.ok(r.draftText.includes('## 交接'))
    assert.ok(r.draftText.includes('先不发送的重点'))
    assert.equal(h.sessionController.calls.filter(c => c.kind === 'prompt').length, 0, '不调用 sessionController.prompt 自动开始回合')
    assert.equal(h.sessionController.calls.filter(c => c.kind === 'selectModel').length, 0, 'defer 模式下不代设模型')
    assert.equal(h.sessionController.calls.filter(c => c.kind === 'create').length, 1)
  })
})


describe('交接人设隔离', () => {
it('交接不搬运旧摘要里的 Agent Preset 人设节到 B，但保留用户点名 Must-Keep 项', async (t) => {
  const h = await makeHarness(t)
  // 在来源会话 surface 上放一份含 Agent Preset 节的旧摘要/交接文档
  runTurn(h.app.session, { turn: 1, includeSystem: true, userText: '原对话目标', assistantText: '原对话回复' })
  h.app.session.append('user/message', {
    id: 'old-compact-doc',
    role: 'user',
    content: [{ type: 'text', text: '<compacted-summary>\n## Agent Preset & Working Rules (verbatim)\n\n你是「A 原预设」角色，永远以 A 的人设作答\n\n## User-Pinned Must-Keep Items\n\n- MUST KEEP — 必须保留：上线前先跑回归\n</compacted-summary>' }],
    source: { kind: 'compact-checkpoint' },
  }, { surfaceOp: 'append' })
  await new Promise(r => setTimeout(r, 10))
  const remote = h.app.root.get('ktRewind')
  const r = await remote.handoffSession('session-under-test', '接手新任务')
  assert.equal(r.ok, true, r.error)
  const firstMsg = promptRequest(h.sessionController, 0).content[0].text
  assert.ok(!firstMsg.includes('Agent Preset'), 'B 的首条消息绝不能含 Agent Preset 人设节')
  assert.ok(!firstMsg.includes('A 原预设'), 'B 的首条消息绝不能含 A 的 persona 原话')
  assert.ok(firstMsg.includes('上线前先跑回归'), '用户点名保留项仍保留')
  const summaryInputs = JSON.stringify(h.llm.calls.filter(c => c.kind === 'stream').map(c => c.options?.messages || c.options?.user || ''))
  assert.ok(!summaryInputs.includes('A 原预设'), '交接摘要模型输入的参考摘要里也不含 A 的 persona 人设节')
})
})
