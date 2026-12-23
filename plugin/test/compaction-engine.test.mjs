// test/compaction-engine.test.mjs — 原生压缩器 summarize 接管钩子 + 设置页开关 Remote 操作。

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs/promises'
import { buildThresholdAdjustedConfig, discoverCompactionEngines, effectiveThresholdPercent, installCompactionOverride } from '../lib/compaction-engine.mjs'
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
    assert.match(instruction, /^# Context Compaction Handoff Guide/u)
    assert.match(instruction, /User-Defined Preservation Requirements \(follow every item; overrides conflicting guidance above\)/u)
    assert.match(instruction, /MAGIC-777/u)
    assert.match(instruction, /src\/core\.ts/u)
    assert.match(instruction, /OUTPUT REQUIREMENTS: Output ONLY the Markdown handoff document/u)
    assert.match(instruction, /kt_recall/u)
    assert.match(instruction, /Agent Preset & Working Rules \(verbatim\)/u)
    assert.match(instruction, /User-Pinned Must-Keep Items \(verbatim\)/u)
    assert.match(instruction, /MUST KEEP — user-stated/u)
    assert.match(instruction, /non-engineering persona material/u)
    assert.match(instruction, /Tool calls: compress the process aggressively/u)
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

describe('buildThresholdAdjustedConfig / 触发百分比（compactThresholdPercent）', () => {
  it('按百分比调整 thresholdRatio/headroomTokens/retainRatio 与 modelPolicies，不改原对象', () => {
    const orig = {
      thresholdRatio: 0.8,
      headroomTokens: 65536,
      retainRatio: 0.16,
      maxTokens: 8192,
      summarizationProvider: 'p',
      compactionRetries: 1,
      modelPolicies: [
        { provider: 'mp', model: 'mm', thresholdRatio: 0.7, headroomTokens: 32768, retainRatio: 0.2, maxTokens: 4096 },
        { provider: 'm2', model: 'm2', retainTokens: 2000 },
      ],
    }
    const a40 = buildThresholdAdjustedConfig(orig, 40)
    assert.equal(a40.thresholdRatio, 0.4)
    assert.equal(a40.headroomTokens, 12288)
    assert.equal(a40.retainRatio, 0.16)
    assert.equal(a40.maxTokens, 8192)
    assert.equal(a40.summarizationProvider, 'p')
    assert.equal(a40.compactionRetries, 1)
    assert.equal('retainTokens' in a40, false)
    assert.equal(a40.modelPolicies[0].thresholdRatio, 0.4)
    assert.equal(a40.modelPolicies[0].headroomTokens, 12288)
    assert.equal(a40.modelPolicies[0].retainRatio, 0.2)
    assert.equal(a40.modelPolicies[0].maxTokens, 4096)
    assert.equal(a40.modelPolicies[1].thresholdRatio, 0.4)
    assert.equal(a40.modelPolicies[1].headroomTokens, 12288)
    assert.equal('retainTokens' in a40.modelPolicies[1], false)
    assert.equal(a40.modelPolicies[1].retainRatio, 0.16)
    assert.equal(a40.maxTokens, 8192, '摘要输出上限被压到安全值')
    assert.equal(a40.modelPolicies[0].maxTokens, 4096, '显式更小的 maxTokens 保留')
    assert.equal(a40.modelPolicies[1].maxTokens, 8192)
    // 原配置对象保持冻结/不变
    assert.equal(orig.thresholdRatio, 0.8)
    assert.equal(orig.headroomTokens, 65536)
    assert.equal(orig.retainRatio, 0.16)
    assert.equal(orig.modelPolicies[0].thresholdRatio, 0.7)

    // 低阈值：保留尾部同步降到 min(原比例, ratio/2)，确保 retain < threshold
    const a10 = buildThresholdAdjustedConfig(orig, 10)
    assert.equal(a10.thresholdRatio, 0.1)
    assert.equal(a10.retainRatio, 0.05)
    assert.equal(a10.modelPolicies[0].retainRatio, 0.05)
    assert.equal(a10.modelPolicies[1].retainRatio, 0.05)
    assert.equal(a10.retainRatio < a10.thresholdRatio, true)

    // 触发阈值公式（宿主 resolveCompactSpec）：floor(min(W×ratio, W−O−headroom))
    const W = 200000
    const O = 4000
    const nativeThreshold = Math.floor(Math.min(W * 0.8, W - O - 65536))
    assert.equal(nativeThreshold, 130464)
    assert.equal(Math.floor(Math.min(W * a40.thresholdRatio, W - O - a40.headroomTokens)), 80000)
    const p80 = buildThresholdAdjustedConfig(orig, 80)
    assert.equal(Math.floor(Math.min(W * p80.thresholdRatio, W - O - p80.headroomTokens)), 160000)
    const p67 = buildThresholdAdjustedConfig(orig, 67)
    assert.equal(Math.floor(Math.min(W * p67.thresholdRatio, W - O - p67.headroomTokens)), 134000)
    const p10 = buildThresholdAdjustedConfig(orig, 10)
    assert.equal(Math.floor(Math.min(W * p10.thresholdRatio, W - O - p10.headroomTokens)), 20000)
    // 保留 token 数随阈值下降：10% 时 0.05*(W-O)=9800 < 20000
    assert.equal(Math.floor((W - O) * p10.retainRatio) < 20000, true)

    // 调高百分比时不能把摘要请求自己撑爆：128k 窗口、主请求预留 8k、填 90/99% 会被安全余量 12288 封顶
    const W128 = 128000
    const O8 = 8000
    const p90 = buildThresholdAdjustedConfig(orig, 90)
    const t90 = Math.floor(Math.min(W128 * p90.thresholdRatio, W128 - O8 - p90.headroomTokens))
    assert.equal(t90, 107712)
    assert.equal(t90 + p90.maxTokens <= W128 - O8, true, '阈值 + 摘要输出 ≤ 窗口 − 主请求预留')
    assert.equal(t90 + p90.maxTokens + 4096 <= W128, true, '再留 4096 指令余量仍 ≤ 窗口')
    const p99 = buildThresholdAdjustedConfig(orig, 99)
    const t99 = Math.floor(Math.min(W128 * p99.thresholdRatio, W128 - O8 - p99.headroomTokens))
    assert.equal(t99, 107712)
    assert.equal(t99 + p99.maxTokens + 4096 <= W128, true)
    // 小窗口 32k / 主请求预留 8k 仍能满足：阈值 + 摘要输出 + 指令余量 ≤ 窗口
    const W32 = 32000
    const t32 = Math.floor(Math.min(W32 * p90.thresholdRatio, W32 - O8 - p90.headroomTokens))
    assert.equal(t32, 11712)
    assert.equal(t32 + p90.maxTokens + 4096 <= W32, true)
    assert.equal(t32 + O8 <= W32, true)
  })

  it('effectiveThresholdPercent 只接受 1–99 整数；其余视为不控制（0）', () => {
    assert.equal(effectiveThresholdPercent(40), 40)
    assert.equal(effectiveThresholdPercent(10), 10)
    assert.equal(effectiveThresholdPercent(99), 99)
    assert.equal(effectiveThresholdPercent(1), 1)
    assert.equal(effectiveThresholdPercent(0), 0)
    assert.equal(effectiveThresholdPercent(100), 0)
    assert.equal(effectiveThresholdPercent(-5), 0)
    assert.equal(effectiveThresholdPercent(40.5), 0)
    assert.equal(effectiveThresholdPercent('50'), 50)
    assert.equal(effectiveThresholdPercent('abc'), 0)
    assert.equal(effectiveThresholdPercent(undefined), 0)
  })

  it('原生接管确定性保留：宿主 system 头不复制，前次规则/用户点名项机械追加，长工具结果裁剪后再送压缩模型', async (t) => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'kt-compact-preserve-'))
    t.after(() => fs.rm(dataDir, { recursive: true, force: true }))
    const env = makeEnv()
    const pinnedText = 'Please remember this: order API path /api/v2/orders must keep'
    const oldSummary = '<compacted-summary>\n## Agent Preset & Working Rules (verbatim)\n- rule from previous summary\n## User-Pinned Must-Keep Items (verbatim)\n- MUST KEEP — user-stated: PREV-99\n</compacted-summary>'
    env.input.messages = [
      { role: 'system', content: [{ type: 'text', text: 'HUGE HOST SYSTEM PROMPT SHOULD NOT BE COPIED' }] },
      { role: 'developer', content: [{ type: 'text', text: 'Project rule: run tests before push.' }] },
      { role: 'user', content: [{ type: 'text', text: pinnedText }] },
      { role: 'user', content: [{ type: 'text', text: oldSummary }] },
      { role: 'tool', content: [{ type: 'text', text: 'H'.repeat(2000) + 'MIDDLE'.repeat(300) + 'T'.repeat(400) }] },
    ]
    const live = { compactReplaceNative: true, compactThresholdPercent: 0 }
    const handle = installCompactionOverride({ ctx: env.ctx, getLive: () => live, dataDirOf: () => dataDir, warn: () => {} })
    const result = await env.engine.summarize(env.input, env.agent)
    const options = env.llm.calls[0]
    assert.equal(options.messages[0].content[0].text, 'HUGE HOST SYSTEM PROMPT SHOULD NOT BE COPIED')
    assert.equal(options.messages[1].content[0].text, 'Project rule: run tests before push.')
    const toolMessage = options.messages[4]
    assert.match(toolMessage.content[0].text, /tool output trimmed for compaction input: omitted/u)
    assert.equal(toolMessage.content[0].text.startsWith('H'.repeat(1200)), true)
    assert.equal(toolMessage.content[0].text.endsWith('T'.repeat(400)), true)
    assert.equal(toolMessage.content[0].text.includes('MIDDLEMIDDLE'), false)
    const instruction = options.messages.at(-1).content[0].text
    assert.match(instruction, /## Deterministically preserved items \(already extracted by the engine; include them verbatim in your handoff\)/u)
    assert.equal(instruction.includes('Project rule: run tests before push.'), false, 'system/developer 不机械搬运')
    assert.match(instruction, /rule from previous summary/u)
    assert.match(instruction, /PREV-99/u)
    assert.match(instruction, /MUST KEEP — user-stated — message #3/u)
    assert.equal(instruction.includes(pinnedText), true)
    assert.equal(instruction.includes('HUGE HOST SYSTEM PROMPT'), false, '宿主 system head 不被复制到附录')
    const summaryText = result.summary.map(block => block.text).join('\n')
    assert.match(summaryText, /## Agent Preset & Working Rules \(verbatim\)/u)
    assert.equal(summaryText.includes('Project rule: run tests before push.'), false)
    assert.match(summaryText, /rule from previous summary/u)
    assert.match(summaryText, /## User-Pinned Must-Keep Items \(verbatim\)/u)
    assert.match(summaryText, /PREV-99/u)
    assert.match(summaryText, /MUST KEEP — user-stated — message #3/u)
    assert.equal(summaryText.includes(pinnedText), true, '即使模型没写也由引擎追加')
    // 原输入未被修改
    assert.equal(env.input.messages[4].content[0].text, 'H'.repeat(2000) + 'MIDDLE'.repeat(300) + 'T'.repeat(400))
    handle.dispose()
  })

  it('原生接管遵循 modelPolicies 的摘要模型/maxTokens 覆盖，并优先最近助手消息的回答路由', async (t) => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'kt-compact-policy-'))
    t.after(() => fs.rm(dataDir, { recursive: true, force: true }))
    const env = makeEnv({
      engineConfig: {
        thresholdRatio: 0.8, headroomTokens: 65536, retainRatio: 0.16, maxTokens: 65536,
        modelPolicies: [{ provider: 'route-p', model: 'route-m', summarizationProvider: 'pol-p', summarizationModel: 'pol-m', maxTokens: 3000 }],
      },
    })
    // 最近助手消息的回答路由是 A；请求头是 B（模拟切换模型后首次请求溢出：宿主用回答过的 A 总结）
    const answeredEvents = [{ type: 'assistant/message', seq: 1, data: { message: { source: { kind: 'model', provider: 'route-p', model: 'route-m' } } } }]
    env.agent.session.snapshotEvents = () => answeredEvents
    const live = { compactReplaceNative: true, compactThresholdPercent: 0 }
    const handle = installCompactionOverride({ ctx: env.ctx, getLive: () => live, dataDirOf: () => dataDir, warn: () => {} })
    await env.engine.summarize(env.input, env.agent)
    assert.equal(env.llm.calls[0].provider, 'pol-p')
    assert.equal(env.llm.calls[0].model, 'pol-m')
    assert.equal(env.llm.calls[0].maxTokens, 3000)
    handle.dispose()

    // 回答路由与请求头不同且无策略覆盖时，优先回答路由
    const env2 = makeEnv()
    env2.agent.session.snapshotEvents = () => [{ type: 'assistant/message', seq: 1, data: { message: { source: { kind: 'model', provider: 'answered-p', model: 'answered-m' } } } }]
    const handle2 = installCompactionOverride({ ctx: env2.ctx, getLive: () => live, dataDirOf: () => dataDir, warn: () => {} })
    await env2.engine.summarize(env2.input, env2.agent)
    assert.equal(env2.llm.calls[0].provider, 'answered-p')
    assert.equal(env2.llm.calls[0].model, 'answered-m')
    handle2.dispose()
  })

  it('引擎实例 config getter 动态反映百分比；0 返回原配置；卸载恢复原属性', async (t) => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'kt-compact-threshold-'))
    t.after(() => fs.rm(dataDir, { recursive: true, force: true }))
    const env = makeEnv({ engineConfig: { thresholdRatio: 0.8, headroomTokens: 65536, retainRatio: 0.16, maxTokens: 65536 } })
    const originalConfig = env.engine.config
    const live = { compactReplaceNative: true, compactThresholdPercent: 0 }
    const handle = installCompactionOverride({ ctx: env.ctx, getLive: () => live, dataDirOf: () => dataDir, warn: () => {} })
    assert.equal(env.engine.config, originalConfig)
    assert.equal(env.engine.config.thresholdRatio, 0.8)

    live.compactThresholdPercent = 40
    assert.equal(env.engine.config.thresholdRatio, 0.4)
    assert.equal(env.engine.config.headroomTokens, 12288)
    assert.equal(env.engine.config.retainRatio, 0.16)
    assert.equal(env.engine.config.maxTokens, 8192)
    assert.equal(env.engine.config.summarizationProvider, originalConfig.summarizationProvider)
    // summarize 路由/生成仍走指南，使用调整后的 config 计算 maxTokens 等
    await env.engine.summarize(env.input, env.agent)
    assert.equal(env.llm.calls.length, 1)

    live.compactThresholdPercent = 10
    assert.equal(env.engine.config.thresholdRatio, 0.1)
    assert.equal(env.engine.config.retainRatio, 0.05)

    live.compactThresholdPercent = 0
    assert.equal(env.engine.config, originalConfig)

    handle.dispose()
    assert.equal(Object.getOwnPropertyDescriptor(env.engine, 'config').value, originalConfig)
    assert.equal(env.engine.config, originalConfig)
    assert.equal(env.engine.config.thresholdRatio, 0.8)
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
    assert.equal(info.thresholdPercent, 0)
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

  it('保留要求文档在线读写、清空删除文件与交接偏好设置', async (t) => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'kt-preserve-doc-'))
    t.after(() => fs.rm(dataDir, { recursive: true, force: true }))
    const updates = []
    const settings = { async update(ns, patch) { updates.push({ ns, patch }) } }
    const app = await mountPlugin({ config: { dataDir }, services: { settings } })
    t.after(() => app.dispose())
    const remote = app.root.get('ktRewind')

    const initial = JSON.parse((await remote.tidyCall(JSON.stringify({ op: 'compactSettingsGet' }))).json)
    assert.equal(initial.preserveContent, '')
    assert.equal(initial.preserveExists, false)
    assert.equal(initial.handoffEnabled, true)
    assert.equal(initial.handoffAutoOpen, true)

    const text = '- 必须保留验收标准与端口 65185\n'
    const saved = await remote.tidyCall(JSON.stringify({ op: 'preserveDocSet', content: text }))
    assert.equal(saved.ok, true, saved.error)
    const savedInfo = JSON.parse(saved.json)
    assert.equal(savedInfo.preserveExists, true)
    assert.equal(savedInfo.preserveContent, text)
    assert.equal(await fs.readFile(path.join(dataDir, 'compaction-preserve.md'), 'utf8'), text)

    const cleared = await remote.tidyCall(JSON.stringify({ op: 'preserveDocSet', content: '   \n  ' }))
    assert.equal(cleared.ok, true)
    assert.equal(JSON.parse(cleared.json).preserveExists, false)
    await assert.rejects(fs.access(path.join(dataDir, 'compaction-preserve.md')))

    const badType = await remote.tidyCall(JSON.stringify({ op: 'preserveDocSet', content: 123 }))
    assert.equal(badType.ok, false)
    const tooBig = await remote.tidyCall(JSON.stringify({ op: 'preserveDocSet', content: 'x'.repeat(129 * 1024) }))
    assert.equal(tooBig.ok, false)
    assert.match(tooBig.error, /128 KB/u)

    const pref = await remote.tidyCall(JSON.stringify({ op: 'compactSettingsSet', handoffEnabled: false, handoffAutoOpen: false }))
    assert.equal(pref.ok, true, pref.error)
    assert.deepEqual(updates.at(-1), { ns: 'kt-rewind', patch: { handoffEnabled: false, handoffAutoOpen: false } })
    assert.equal(JSON.parse(pref.json).handoffEnabled, false)
    assert.equal(JSON.parse(pref.json).handoffAutoOpen, false)
    const badPref = await remote.tidyCall(JSON.stringify({ op: 'compactSettingsSet', handoffEnabled: 'yes' }))
    assert.equal(badPref.ok, false)
  })
})

describe('触发百分比设置 op（compactSettingsSet.thresholdPercent）', () => {
  it('保存 1–99 整数；留空/0 恢复原生；非法值拒绝；可与接管开关同次保存', async (t) => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'kt-compact-threshold-set-'))
    t.after(() => fs.rm(dataDir, { recursive: true, force: true }))
    const updates = []
    const settings = { async update(ns, patch) { updates.push({ ns, patch }) } }
    const app = await mountPlugin({ config: { dataDir }, services: { settings } })
    t.after(() => app.dispose())
    const remote = app.root.get('ktRewind')

    const set40 = await remote.tidyCall(JSON.stringify({ op: 'compactSettingsSet', thresholdPercent: 40 }))
    assert.equal(set40.ok, true, set40.error)
    assert.deepEqual(updates.at(-1), { ns: 'kt-rewind', patch: { compactThresholdPercent: 40 } })
    assert.equal(JSON.parse(set40.json).thresholdPercent, 40)
    assert.equal(JSON.parse(set40.json).replaceNative, false)

    const reset = await remote.tidyCall(JSON.stringify({ op: 'compactSettingsSet', thresholdPercent: 0 }))
    assert.equal(reset.ok, true)
    assert.deepEqual(updates.at(-1), { ns: 'kt-rewind', patch: { compactThresholdPercent: 0 } })
    assert.equal(JSON.parse(reset.json).thresholdPercent, 0)

    const both = await remote.tidyCall(JSON.stringify({ op: 'compactSettingsSet', replaceNative: true, thresholdPercent: 67 }))
    assert.equal(both.ok, true, both.error)
    assert.deepEqual(updates.at(-1), { ns: 'kt-rewind', patch: { compactReplaceNative: true, compactThresholdPercent: 67 } })
    const bothInfo = JSON.parse(both.json)
    assert.equal(bothInfo.replaceNative, true)
    assert.equal(bothInfo.thresholdPercent, 67)

    for (const bad of [100, -1, 1.5, 'abc']) {
      const before = updates.length
      const res = await remote.tidyCall(JSON.stringify({ op: 'compactSettingsSet', thresholdPercent: bad }))
      assert.equal(res.ok, false, `thresholdPercent=${bad} should be rejected`)
      assert.match(res.error, /0–99 的整数/u)
      assert.equal(updates.length, before, '非法值不写入 settings')
    }
    const empty = await remote.tidyCall(JSON.stringify({ op: 'compactSettingsSet' }))
    assert.equal(empty.ok, false)
    assert.match(empty.error, /没有可保存的压缩设置/u)
  })
})
