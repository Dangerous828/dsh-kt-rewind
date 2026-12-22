// test/compaction-engine.test.mjs — 原生压缩器 summarize 接管钩子 + 设置页开关 Remote 操作。

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs/promises'
import { installCompactionOverride, discoverCompactionEngines } from '../lib/compaction-engine.mjs'
import { mountPlugin } from './helpers/ctx-harness.mjs'

function makeFakeLlm(options = {}) {
  const llm = {
    calls: [],
    stream(opts) {
      this.calls.push(opts)
      return (async function* () {
        if (options.throwError) throw options.throwError
        const text = options.text ?? '## 任务与当前目标\n由指南生成的交接文档'
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text }
        yield { type: 'block-end', index: 0, block: { type: 'text', text } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      })()
    },
  }
  return llm
}

function makeEnv({ engineConfig = {}, header = { config: { provider: 'route-p', model: 'route-m' } }, options = { provider: 'opt-p', model: 'opt-m' } } = {}) {
  const native = { calls: 0 }
  const engine = {
    config: { thresholdRatio: 0.8, maxTokens: 65536, summarizationProvider: '', summarizationModel: '', ...engineConfig },
    compactNow() {},
    async summarize(input, agent, signal) {
      native.calls += 1
      native.lastArgs = [input, agent, signal]
      return { summary: [{ type: 'text', text: 'NATIVE-SUMMARY' }], rawOutput: [{ type: 'text', text: 'NATIVE-SUMMARY' }], llmStreamCall: true, provider: 'native', model: 'native' }
    },
  }
  engine.summarize.originalForTest = true
  const llm = makeFakeLlm()
  const warnings = []
  const listeners = []
  const defaultSelection = { provider: 'default-p', model: 'default-m' }
  const ctx = {
    registry: { values: () => [{ fibers: [{ ctx: { get: name => name === 'compaction' ? engine : undefined } }] }] },
    get(name) {
      if (name === 'llm') return llm
      if (name === 'agentDefaultModel') return { currentSelection: () => defaultSelection }
      return undefined
    },
    on(name, listener) { listeners.push({ name, listener }); return () => { const index = listeners.indexOf(listener); if (index >= 0) listeners.splice(index, 1) } },
    effect(fn) { const dispose = fn(); return () => { dispose?.() } },
  }
  const input = { messages: [{ role: 'user', content: [{ type: 'text', text: '之前的对话' }] }], tools: [{ name: 'tool-a' }] }
  const agent = { options, session: { id: 'session-engine-test', requestHeader: () => header, toolHistory: () => ['history-1'] } }
  return { engine, native, llm, warnings, ctx, input, agent }
}

describe('installCompactionOverride（替代原生压缩的摘要提示词）', () => {
  it('开关关闭走原生 summarize；打开用指南 + 自定义保留要求生成；关闭/卸载恢复', async (t) => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'kt-compact-engine-'))
    t.after(() => fs.rm(dataDir, { recursive: true, force: true }))
    await fs.writeFile(path.join(dataDir, 'compaction-preserve.md'), '必须原样保留：\n- 魔数 MAGIC-777\n- 文件 src/core.ts\n', 'utf8')
    const env = makeEnv()
    const live = { compactReplaceNative: false }
    const original = env.engine.summarize
    const handle = installCompactionOverride({ ctx: env.ctx, getLive: () => live, dataDirOf: () => dataDir, warn: message => env.warnings.push(message) })
    assert.equal(handle.count(), 1)
    assert.equal(discoverCompactionEngines(env.ctx).length, 1)
    assert.notEqual(env.engine.summarize, original, 'summarize 已被包装')

    // 关闭：原样调用原生 summarize，不调用模型
    const nativeResult = await env.engine.summarize(env.input, env.agent)
    assert.equal(nativeResult.summary[0].text, 'NATIVE-SUMMARY')
    assert.equal(env.native.calls, 1)
    assert.equal(env.llm.calls.length, 0)

    // 打开：模型收到 route 头指定的 provider/model + 指南指令（含用户保留要求）+ 原前缀
    live.compactReplaceNative = true
    const result = await env.engine.summarize(env.input, env.agent)
    assert.equal(env.llm.calls.length, 1)
    const options = env.llm.calls[0]
    assert.equal(options.provider, 'route-p')
    assert.equal(options.model, 'route-m')
    assert.equal(options.maxTokens, 8192)
    assert.equal(options.purpose, 'compaction')
    assert.equal(options.sessionId, 'session-engine-test')
    assert.deepEqual(options.tools, [{ name: 'tool-a' }])
    assert.deepEqual(options.toolHistory, ['history-1'])
    assert.equal(options.messages.length, 2)
    assert.equal(options.messages[0].content[0].text, '之前的对话')
    const instruction = options.messages[1].content[0].text
    assert.match(instruction, /^# 上下文压缩交接文档指南/u)
    assert.match(instruction, /用户自定义保留要求（必须逐条遵守/u)
    assert.match(instruction, /MAGIC-777/u)
    assert.match(instruction, /src\/core\.ts/u)
    assert.match(instruction, /只输出一份中文 Markdown 交接文档/u)
    assert.match(instruction, /kt_recall 关键词检索/u)
    assert.equal(result.llmStreamCall, true)
    assert.equal(result.provider, 'route-p')
    assert.equal(result.model, 'route-m')
    assert.equal(result.maxTokens, 8192)
    assert.equal(result.summary[0].type, 'text')
    assert.match(result.summary[0].text, /由指南生成的交接文档/u)
    assert.equal(env.native.calls, 1, '打开时不再调用原生摘要')

    // 再次关闭：恢复原生
    live.compactReplaceNative = false
    await env.engine.summarize(env.input, env.agent)
    assert.equal(env.native.calls, 2)

    // 卸载：恢复原方法，不再包装
    handle.dispose()
    assert.equal(env.engine.summarize, original)
    await env.engine.summarize(env.input, env.agent)
    assert.equal(env.native.calls, 3)
  })

  it('显式 summarizationProvider/Model 与 maxTokens 配置优先；未配置时回退请求头/默认模型', async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'kt-compact-engine-'))
    const env = makeEnv({ engineConfig: { summarizationProvider: 'cfg-p', summarizationModel: 'cfg-m', maxTokens: 2048 } })
    const live = { compactReplaceNative: true }
    const handle = installCompactionOverride({ ctx: env.ctx, getLive: () => live, dataDirOf: () => dataDir, warn: () => {} })
    await env.engine.summarize(env.input, env.agent)
    assert.equal(env.llm.calls[0].provider, 'cfg-p')
    assert.equal(env.llm.calls[0].model, 'cfg-m')
    assert.equal(env.llm.calls[0].maxTokens, 2048)
    handle.dispose()

    const env2 = makeEnv({ header: null, options: {} })
    const handle2 = installCompactionOverride({ ctx: env2.ctx, getLive: () => live, dataDirOf: () => dataDir, warn: () => {} })
    await env2.engine.summarize(env2.input, env2.agent)
    assert.equal(env2.llm.calls[0].provider, 'default-p')
    assert.equal(env2.llm.calls[0].model, 'default-m')
    handle2.dispose()
    await fs.rm(dataDir, { recursive: true, force: true })
  })

  it('无可用路由时回退原生并告警；模型异常（非取消）回退原生；取消则抛出', async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'kt-compact-engine-'))
    const live = { compactReplaceNative: true }
    // 无路由：header/options 空且 ctx 无默认模型
    const envNoRoute = makeEnv({ header: null, options: {} })
    const ctxNoDefault = { ...envNoRoute.ctx, get(name) { return name === 'llm' ? envNoRoute.llm : undefined } }
    const handleNoRoute = installCompactionOverride({ ctx: ctxNoDefault, getLive: () => live, dataDirOf: () => dataDir, warn: message => envNoRoute.warnings.push(message) })
    const nativeRes = await envNoRoute.engine.summarize(envNoRoute.input, envNoRoute.agent)
    assert.equal(nativeRes.summary[0].text, 'NATIVE-SUMMARY')
    assert.equal(envNoRoute.native.calls, 1)
    assert.equal(envNoRoute.llm.calls.length, 0)
    assert.ok(envNoRoute.warnings.some(message => /guided compaction unavailable/u.test(message)))
    handleNoRoute.dispose()

    // 模型异常：回退原生
    const envErr = makeEnv()
    envErr.llm.stream = () => (async function* () { yield* []; throw new Error('model boom') })()
    const handleErr = installCompactionOverride({ ctx: envErr.ctx, getLive: () => live, dataDirOf: () => dataDir, warn: message => envErr.warnings.push(message) })
    const resErr = await envErr.engine.summarize(envErr.input, envErr.agent)
    assert.equal(resErr.summary[0].text, 'NATIVE-SUMMARY')
    assert.equal(envErr.native.calls, 1)
    assert.ok(envErr.warnings.some(message => /model boom/u.test(message)))
    handleErr.dispose()

    // 取消：不吞错误、不回退二次调用
    const envAbort = makeEnv()
    const controller = new AbortController()
    controller.abort(new Error('cancelled'))
    envAbort.llm.stream = () => (async function* () { yield* []; throw new Error('aborted by signal') })()
    const handleAbort = installCompactionOverride({ ctx: envAbort.ctx, getLive: () => live, dataDirOf: () => dataDir, warn: () => {} })
    await assert.rejects(() => envAbort.engine.summarize(envAbort.input, envAbort.agent, controller.signal), /aborted by signal/u)
    assert.equal(envAbort.native.calls, 0)
    handleAbort.dispose()
    await fs.rm(dataDir, { recursive: true, force: true })
  })

  it('重复安装不叠加包装；dispose 清理 internal/service 监听', async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'kt-compact-engine-'))
    const env = makeEnv()
    const handle = installCompactionOverride({ ctx: env.ctx, getLive: () => ({ compactReplaceNative: true }), dataDirOf: () => dataDir, warn: () => {} })
    const handle2 = installCompactionOverride({ ctx: env.ctx, getLive: () => ({ compactReplaceNative: true }), dataDirOf: () => dataDir, warn: () => {} })
    assert.equal(handle.count(), 1)
    assert.equal(handle2.count(), 0, '同一引擎已有补丁标记时不重复包装')
    handle.dispose()
    handle2.dispose()
    await fs.rm(dataDir, { recursive: true, force: true })
  })
})

describe('设置 ops（tidyCall 转发）：compactSettingsGet / compactSettingsSet', () => {
  it('读取开关与保留要求文档状态；写入通过 settings.update("kt-rewind", …) 持久化', async (t) => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'kt-compact-settings-'))
    t.after(() => fs.rm(dataDir, { recursive: true, force: true }))
    const updates = []
    const settings = { async update(ns, patch) { updates.push({ ns, patch }) } }
    const app = await mountPlugin({ config: { dataDir }, services: { settings } })
    t.after(() => app.dispose())
    const remote = app.root.get('ktRewind')

    const initial = await remote.tidyCall(JSON.stringify({ op: 'compactSettingsGet' }))
    assert.equal(initial.ok, true, initial.error)
    const info = JSON.parse(initial.json)
    assert.equal(info.replaceNative, false)
    assert.equal(info.preservePath, path.join(dataDir, 'compaction-preserve.md'))
    assert.equal(info.preserveExists, false)

    await fs.writeFile(path.join(dataDir, 'compaction-preserve.md'), '- 保留：my-secret-note\n', 'utf8')
    const afterFile = JSON.parse((await remote.tidyCall(JSON.stringify({ op: 'compactSettingsGet' }))).json)
    assert.equal(afterFile.preserveExists, true)

    const setResult = await remote.tidyCall(JSON.stringify({ op: 'compactSettingsSet', replaceNative: true }))
    assert.equal(setResult.ok, true, setResult.error)
    assert.deepEqual(updates, [{ ns: 'kt-rewind', patch: { compactReplaceNative: true } }])
    assert.equal(JSON.parse(setResult.json).replaceNative, true)

    const offResult = await remote.tidyCall(JSON.stringify({ op: 'compactSettingsSet', replaceNative: false }))
    assert.equal(offResult.ok, true)
    assert.deepEqual(updates.at(-1), { ns: 'kt-rewind', patch: { compactReplaceNative: false } })

    // 未知操作仍按原整理操作返回结构化错误
    const unknown = await remote.tidyCall(JSON.stringify({ op: 'not-a-real-op' }))
    assert.equal(unknown.ok, false)
    assert.match(unknown.error, /未知整理操作/u)

    // settings 服务缺失时明确报错
    const appNoSettings = await mountPlugin({ config: { dataDir } })
    t.after(() => appNoSettings.dispose())
    const noSettings = await appNoSettings.root.get('ktRewind').tidyCall(JSON.stringify({ op: 'compactSettingsSet', replaceNative: true }))
    assert.equal(noSettings.ok, false)
    assert.match(noSettings.error, /settings 服务不可用/u)
  })
})
