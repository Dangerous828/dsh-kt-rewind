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
  return { app, sessionController, llm, agentDefaultModel, tools, sessionQuery, workspaceRegistry, holder }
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
    assert.match(streamOptions.messages[0].content[0].text, /下一段对话的重点：下一段重点：补测试/u)
    assert.match(streamOptions.messages[0].content[0].text, /老问题：请实现功能 X/u)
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
