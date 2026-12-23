// test/compaction-engine.test.mjs — 原生压缩器 summarize 接管钩子 + 设置页开关 Remote 操作。

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs/promises'
import { buildThresholdAdjustedConfig, effectiveThresholdPercent, installCompactionOverride, resolveShadowedSeqsFromInput } from '../lib/compaction-engine.mjs'
import { pruneOldToolResults } from '../lib/tool-prune.mjs'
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
    compactRegion() {},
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
  const uMsg = { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '之前的对话' }] }
  const sEvents = new Map([[10, { seq: 10, type: 'user/message', data: { source: { kind: 'user' }, message: uMsg, content: uMsg.content } }]])
  const sNodes = [10]
  const input = { messages: [uMsg], tools: [{ name: 'tool-a' }] }
  const agent = {
    options,
    session: {
      id: 'session-engine-test', requestHeader: () => header, toolHistory: () => ['history-1'],
      surface: { nodes: sNodes },
      eventAt(seq) { return sEvents.get(seq) },
      deriveEventMessage(event) { return event.data.message },
      snapshotEvents() { return [...sEvents.values()] },
    },
  }
  return { engine, native, llm, warnings, ctx, input, agent, listeners }
}

function makePruneSession(entries) {
  const nodes = []
  const events = new Map()
  const appended = []
  const toolResults = []
  let nextSeq = 1
  let callCounter = 0
  for (const entry of entries) {
    const chars = typeof entry === 'number' ? entry : entry?.chars ?? 0
    const toolName = typeof entry === 'object' && entry !== null ? entry.toolName : undefined
    const callId = `call_${++callCounter}`
    if (entry !== 'user' && toolName) {
      const aSeq = nextSeq++
      nodes.push(aSeq)
      events.set(aSeq, { seq: aSeq, type: 'assistant/message', surfaceOp: 'append', data: { message: { role: 'assistant', content: [{ type: 'tool-call', id: callId, name: toolName, arguments: '{}' }] } } })
    }
    const seq = nextSeq++
    nodes.push(seq)
    if (entry === 'user') {
      events.set(seq, { seq, type: 'user/message', surfaceOp: 'append', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'u' }] } })
      continue
    }
    events.set(seq, {
      seq,
      type: 'tool/result',
      data: { message: { id: `m${seq}`, role: 'tool', toolCallId: callId, source: { kind: 'tool', callId }, content: [{ type: 'text', text: 'A'.repeat(chars) }] } },
    })
    toolResults.push({ seq, toolName })
  }
  const session = {
    surface: { nodes },
    eventAt(seq) { return events.get(seq) },
    deriveEventMessage(event) { return event.data.message },
    append(type, data, opts = {}) {
      const seq = nextSeq
      nextSeq += 1
      appended.push({ seq, type, data, opts })
      if (type === 'tool/result' && opts.surfaceOp?.op === 'replace') {
        events.set(seq, { seq, type, data, surfaceOp: opts.surfaceOp })
        const index = nodes.findIndex(nodeSeq => nodeSeq === opts.surfaceOp.startSeq)
        if (index >= 0) nodes[index] = seq
      }
      return { seq }
    },
  }
  return { session, appended, events, toolResults }
}

describe('installCompactionOverride（替代原生压缩的摘要提示词）', () => {
  it('开关关闭走原生 summarize；打开走共享进度摘要内核并经 buildDocument 拼接；预写草稿命中直接复用；关闭/卸载恢复', async (t) => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'kt-compact-engine-'))
    t.after(() => fs.rm(dataDir, { recursive: true, force: true }))
    const env = makeEnv()
    const live = { compactReplaceNative: false, compactSummaryBatchTokens: 80000, precompactBackground: false }
    const original = env.engine.summarize
    const kernelArgs = []
    const runProgressSummaryImpl = async (args) => {
      kernelArgs.push(args)
      return { ok: true, markdown: '## Goal\n共享内核进度摘要', provider: 'k-p', model: 'k-m', maxTokens: 8192 }
    }
    let buildCalls = 0
    const buildDocument = async ({ progressMarkdown }) => { buildCalls += 1; return `${progressMarkdown}\n\n<HARD_RULES>硬规则</HARD_RULES>` }
    const handle = installCompactionOverride({ ctx: env.ctx, getLive: () => live, dataDirOf: () => dataDir, warn: m => env.warnings.push(m), runProgressSummaryImpl, buildDocument })
    assert.equal(handle.count(), 1)
    assert.notEqual(env.engine.summarize, original)

    const nativeRes = await env.engine.summarize(env.input, env.agent)
    assert.equal(nativeRes.summary[0].text, 'NATIVE-SUMMARY')
    assert.equal(kernelArgs.length, 0)

    live.compactReplaceNative = true
    const result = await env.engine.summarize(env.input, env.agent)
    assert.equal(kernelArgs.length, 1)
    assert.deepEqual(kernelArgs[0].plan.shadowedSeqs, [10], 'input.messages 被精确映射回连续 surface seq')
    assert.equal(kernelArgs[0].sessionId, 'session-engine-test')
    assert.equal(kernelArgs[0].batchTokens, 80000)
    assert.equal(kernelArgs[0].tools, undefined)
    assert.equal(result.summary[0].text.includes('共享内核进度摘要'), true)
    assert.equal(result.summary[0].text.includes('<HARD_RULES>硬规则</HARD_RULES>'), true)
    assert.equal(result.summary[0].text.includes('<compacted-summary>'), false, '不重复套宿主会自行包裹的 <compacted-summary> 标签')
    assert.equal(result.provider, 'k-p')
    assert.equal(result.model, 'k-m')
    assert.equal(env.native.calls, 1)

    live.compactReplaceNative = false
    await env.engine.summarize(env.input, env.agent)
    assert.equal(env.native.calls, 2)

    handle.dispose()
    assert.equal(env.engine.summarize, original)
    await env.engine.summarize(env.input, env.agent)
    assert.equal(env.native.calls, 3)
  })

  it('预写草稿区间完全匹配时直接复用草稿正文、不调现场内核', async (t) => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'kt-compact-draft-'))
    t.after(() => fs.rm(dataDir, { recursive: true, force: true }))
    const env = makeEnv()
    let kernelCalls = 0
    const runProgressSummaryImpl = async () => { kernelCalls += 1; return { ok: true, markdown: '现场结果' } }
    const precompact = {
      takeMatching: async ({ shadowedSeqs }) => ({ markdown: '## Goal\n后台预写草稿正文', provider: 'bg-p', model: 'bg-m', shadowed: shadowedSeqs }),
      noteCompactionSucceeded() {},
    }
    const handle = installCompactionOverride({
      ctx: env.ctx, getLive: () => ({ compactReplaceNative: true, precompactBackground: true }),
      dataDirOf: () => dataDir, warn: () => {}, runProgressSummaryImpl, precompact,
    })
    const result = await env.engine.summarize(env.input, env.agent)
    assert.equal(kernelCalls, 0)
    assert.equal(result.summary[0].text, '## Goal\n后台预写草稿正文')
    assert.equal(result.provider, 'bg-p')
    handle.dispose()
  })

  it('区间映射失败、内核普通错误回退原生；max-tokens 截断与外部取消直接抛出不回退', async (t) => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'kt-compact-fail-'))
    t.after(() => fs.rm(dataDir, { recursive: true, force: true }))
    // 映射不到 surface 区间 -> 原生
    const envUnmatched = makeEnv()
    envUnmatched.input.messages = [{ role: 'user', content: [{ type: 'text', text: '不匹配的文本' }] }]
    const h0 = installCompactionOverride({ ctx: envUnmatched.ctx, getLive: () => ({ compactReplaceNative: true }), dataDirOf: () => dataDir, warn: m => envUnmatched.warnings.push(m), runProgressSummaryImpl: async () => ({ ok: true, markdown: 'x' }) })
    const r0 = await envUnmatched.engine.summarize(envUnmatched.input, envUnmatched.agent)
    assert.equal(r0.summary[0].text, 'NATIVE-SUMMARY')
    assert.equal(envUnmatched.native.calls, 1)
    h0.dispose()

    // 内核普通失败 -> 原生 + warn
    const envErr = makeEnv()
    const h1 = installCompactionOverride({
      ctx: envErr.ctx, getLive: () => ({ compactReplaceNative: true }), dataDirOf: () => dataDir,
      warn: m => envErr.warnings.push(m),
      runProgressSummaryImpl: async () => ({ ok: false, error: 'model boom' }),
    })
    const r1 = await envErr.engine.summarize(envErr.input, envErr.agent)
    assert.equal(r1.summary[0].text, 'NATIVE-SUMMARY')
    assert.equal(envErr.native.calls, 1)
    assert.ok(envErr.warnings.some(m => /model boom/u.test(m)))
    h1.dispose()

    // max-tokens 截断 -> 抛错，不调用原生二次付费
    const envMax = makeEnv()
    const h2 = installCompactionOverride({
      ctx: envMax.ctx, getLive: () => ({ compactReplaceNative: true }), dataDirOf: () => dataDir,
      warn: () => {},
      runProgressSummaryImpl: async () => ({ ok: false, error: '摘要输出 max-tokens 截断' }),
    })
    await assert.rejects(() => envMax.engine.summarize(envMax.input, envMax.agent), /max-tokens/u)
    assert.equal(envMax.native.calls, 0)
    h2.dispose()

    // signal 已取消且内核抛错 -> 抛出，不回退原生
    const envAbort = makeEnv()
    const controller = new AbortController()
    controller.abort(new Error('cancelled'))
    const h3 = installCompactionOverride({
      ctx: envAbort.ctx, getLive: () => ({ compactReplaceNative: true }), dataDirOf: () => dataDir,
      warn: () => {},
      runProgressSummaryImpl: async () => { throw new Error('aborted by signal') },
    })
    await assert.rejects(() => envAbort.engine.summarize(envAbort.input, envAbort.agent, controller.signal), /aborted by signal/u)
    assert.equal(envAbort.native.calls, 0)
    h3.dispose()
  })

  it('tokenMeter 不可用时的工具裁剪遵循「只清最新用户轮之前、攒够起清批量才清」规则', async (t) => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'kt-compact-engine-nometer-'))
    t.after(() => fs.rm(dataDir, { recursive: true, force: true }))
    const env = makeEnv()
    const live = { compactReplaceNative: true, compactThresholdPercent: 0, toolPruneKeepTokens: 0, toolPruneMinPruneTokens: 0, toolPruneKeepRecent: 100 }
    const warnings = []
    const handle = installCompactionOverride({ ctx: env.ctx, getLive: () => live, dataDirOf: () => dataDir, warn: message => warnings.push(message) })
    const preStep = env.listeners.find(entry => entry.name === 'agent/pre-step')
    assert.ok(preStep)

    // 旧轮 2 条 + 最新轮 12 条：保护窗 0 + 起清 0 → 只清旧轮 2 条，最新轮 12 条一条不动
    const preSession = makePruneSession(['user', 1000, 1000, 'user', ...Array(12).fill(1000)])
    let nextCalls = 0
    await preStep.listener({ agent: { session: preSession.session } }, () => { nextCalls += 1 })
    assert.equal(nextCalls, 1)
    assert.equal(preSession.appended.filter(entry => entry.type === 'tool/result').length, 2)
    assert.ok(warnings.some(message => /before step/u.test(message)))

    // 起清批量调大（攒不够不清）
    live.toolPruneMinPruneTokens = 1_000_000
    const noBatch = makePruneSession(['user', 1000, 1000, 'user', 1000])
    await preStep.listener({ agent: { session: noBatch.session } }, () => {})
    assert.equal(noBatch.appended.filter(entry => entry.type === 'tool/result').length, 0, '待清量未达起清批量时不清')

    live.toolPruneMinPruneTokens = 0
    const compactSession = makePruneSession(['user', 1000, 'user', 1000])
    await env.engine.compactRegion(1, 2, { session: compactSession.session })
    assert.equal(compactSession.appended.filter(entry => entry.type === 'tool/result').length, 1, '压缩后也只清理旧轮 1 条')
    handle.dispose()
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

  it('registry 不可枚举或无引擎时初始不告警，兜底补扫后只 warn 一次不刷屏', async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'kt-compact-engine-'))
    try {
      const env = makeEnv()
      const warnings = []
      const ctxBad = { ...env.ctx, registry: {} }
      const handleBad = installCompactionOverride({ ctx: ctxBad, getLive: () => ({ compactReplaceNative: true }), dataDirOf: () => dataDir, warn: message => warnings.push(message) })
      assert.equal(handleBad.count(), 0)
      assert.equal(warnings.filter(message => /未发现压缩引擎，接管未生效/u.test(message)).length, 0)
      await new Promise(resolve => setTimeout(resolve, 2700))
      assert.equal(warnings.filter(message => /未发现压缩引擎，接管未生效/u.test(message)).length, 1)
      handleBad.dispose()

      const warnings2 = []
      const ctxEmpty = { ...env.ctx, registry: { values: () => [] } }
      const handleEmpty = installCompactionOverride({ ctx: ctxEmpty, getLive: () => ({ compactReplaceNative: true }), dataDirOf: () => dataDir, warn: message => warnings2.push(message) })
      assert.equal(handleEmpty.count(), 0)
      assert.equal(warnings2.filter(message => /未发现压缩引擎，接管未生效/u.test(message)).length, 0, '初始 sync 不提前告警')
      await new Promise(resolve => setTimeout(resolve, 2700))
      assert.equal(warnings2.filter(message => /未发现压缩引擎，接管未生效/u.test(message)).length, 1)
      handleEmpty.dispose()
    } finally {
      await fs.rm(dataDir, { recursive: true, force: true })
    }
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
    assert.equal(effectiveThresholdPercent(true), 0, '布尔 true 不算 1%')
    assert.equal(effectiveThresholdPercent('50%'), 0)
    assert.equal(effectiveThresholdPercent('abc'), 0)
    assert.equal(effectiveThresholdPercent('abc'), 0)
    assert.equal(effectiveThresholdPercent(undefined), 0)
  })

  it('resolveShadowedSeqsFromInput 处理带 system 头的宿主输入并拒绝非连续/不匹配输入', () => {
    const m1 = { role: 'user', content: [{ type: 'text', text: 'u1' }] }
    const m2 = { role: 'assistant', content: [{ type: 'text', text: 'a1' }] }
    const m3 = { role: 'tool', content: [{ type: 'text', text: 't1' }] }
    const events = new Map([
      [1, { seq: 1, type: 'system/message', data: { message: { role: 'system', content: [{ type: 'text', text: 'sys' }] } } }],
      [2, { seq: 2, type: 'user/message', data: { message: m1 } }],
      [3, { seq: 3, type: 'assistant/message', data: { message: m2 } }],
      [5, { seq: 5, type: 'tool/result', data: { message: m3 } }],
    ])
    const session = { surface: { nodes: [1, 2, 3, 5] }, eventAt: s => events.get(s), deriveEventMessage: e => e.data.message }
    const sysMsg = events.get(1).data.message
    assert.deepEqual(resolveShadowedSeqsFromInput(session, { messages: [sysMsg, m1, m2, m3] }), [2, 3, 5])
    assert.deepEqual(resolveShadowedSeqsFromInput(session, { messages: [m1, m2, m3] }), [2, 3, 5])
    assert.equal(resolveShadowedSeqsFromInput(session, { messages: [m1, m3] }), null)
  })

  it('precompactTick 在 pre-step 中被调用且不影响工具裁剪放行', async (t) => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'kt-precompact-tick-'))
    t.after(() => fs.rm(dataDir, { recursive: true, force: true }))
    const env = makeEnv()
    let tickAgent = null
    const handle = installCompactionOverride({
      ctx: env.ctx, getLive: () => ({ autoPruneToolResults: false }), dataDirOf: () => dataDir, warn: () => {},
      precompactTick: (agent) => { tickAgent = agent },
    })
    const preStep = env.listeners.find(e => e.name === 'agent/pre-step')
    const mockAgent = { session: makePruneSession(['user', 100]).session }
    let next = 0
    await preStep.listener({ agent: mockAgent }, () => { next += 1 })
    assert.equal(next, 1)
    assert.equal(tickAgent, mockAgent)
    handle.dispose()
  })

  it('引擎实例 config getter 动态反映百分比；0 返回原配置；卸载恢复原属性', async (t) => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'kt-compact-threshold-'))
    t.after(() => fs.rm(dataDir, { recursive: true, force: true }))
    const env = makeEnv({ engineConfig: { thresholdRatio: 0.8, headroomTokens: 65536, retainRatio: 0.16, maxTokens: 65536 } })
    const originalConfig = env.engine.config
    const live = { compactReplaceNative: true, compactThresholdPercent: 0 }
    const kernelArgs = []
    const handle = installCompactionOverride({ ctx: env.ctx, getLive: () => live, dataDirOf: () => dataDir, warn: () => {}, runProgressSummaryImpl: async (args) => { kernelArgs.push(args); return { ok: true, markdown: '## Goal\n摘要', maxTokens: 8192 } } })
    assert.equal(env.engine.config, originalConfig)
    assert.equal(env.engine.config.thresholdRatio, 0.8)

    live.compactThresholdPercent = 40
    assert.equal(env.engine.config.thresholdRatio, 0.4)
    assert.equal(env.engine.config.headroomTokens, 12288)
    assert.equal(env.engine.config.retainRatio, 0.16)
    assert.equal(env.engine.config.maxTokens, 8192)
    assert.equal(env.engine.config.summarizationProvider, originalConfig.summarizationProvider)
    const r = await env.engine.summarize(env.input, env.agent)
    assert.equal(kernelArgs.length, 1)
    assert.equal(r.maxTokens, 8192)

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
    assert.equal(JSON.parse(pref.json).handoffDialogPrebuild, false)
    const dlgOn = await remote.tidyCall(JSON.stringify({ op: 'compactSettingsSet', handoffDialogPrebuild: true }))
    assert.equal(dlgOn.ok, true, dlgOn.error)
    assert.equal(JSON.parse(dlgOn.json).handoffDialogPrebuild, true)
    assert.deepEqual(updates.at(-1), { ns: 'kt-rewind', patch: { handoffDialogPrebuild: true } })
    const dlgBad = await remote.tidyCall(JSON.stringify({ op: 'compactSettingsSet', handoffDialogPrebuild: 'yes' }))
    assert.equal(dlgBad.ok, false)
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

describe('工具输出自动裁剪与 compactReplaceNative 解耦（token 保护窗 / 起清批量 / 协作与技能豁免）', () => {
  const runPreStep = async (env, session, extra = {}) => {
    const preStep = env.listeners.find(entry => entry.name === 'agent/pre-step')
    assert.ok(preStep)
    let nextCalls = 0
    await preStep.listener({ agent: { session, ...extra } }, () => { nextCalls += 1 })
    assert.equal(nextCalls, 1)
  }
  const countPruned = appended => appended.filter(e => e.type === 'tool/result').length

  it('autoPruneToolResults: false 时即使 compactReplaceNative: true，pre-step 与压缩后都不裁剪；手动 pruneOldToolResults 仍可调用', async (t) => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'kt-prune-off-'))
    t.after(() => fs.rm(dataDir, { recursive: true, force: true }))
    const env = makeEnv()
    const live = { compactReplaceNative: true, compactThresholdPercent: 0, autoPruneToolResults: false, toolPruneKeepTokens: 0, toolPruneMinPruneTokens: 0 }
    const handle = installCompactionOverride({ ctx: env.ctx, getLive: () => live, dataDirOf: () => dataDir, warn: message => env.warnings.push(message) })
    t.after(() => handle.dispose())

    const pre = makePruneSession(['user', ...Array(5).fill(1000), 'user', ...Array(40).fill(1000)])
    await runPreStep(env, pre.session)
    assert.equal(pre.appended.length, 0)

    const post = makePruneSession(['user', 1000, 'user', 1000])
    await env.engine.compactRegion(1, 2, { session: post.session })
    await env.engine.compactNow({ session: post.session })
    assert.equal(post.appended.length, 0)

    const manual = makePruneSession(['user', 1000, 'user', ...Array(5).fill(1000)])
    const manualResult = pruneOldToolResults({ session: manual.session, keepTokens: 0, minPruneTokens: 0 })
    assert.equal(manualResult.pruned, 1, '手动 pruneOldToolResults 只清旧轮 1 条')
  })

  it('compactReplaceNative: false 且 autoPruneToolResults 未设时 pre-step 与压缩后都裁剪旧轮、最新用户轮不动', async (t) => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'kt-prune-default-on-'))
    t.after(() => fs.rm(dataDir, { recursive: true, force: true }))
    const env = makeEnv()
    const live = { compactReplaceNative: false, compactThresholdPercent: 0, toolPruneKeepTokens: 0, toolPruneMinPruneTokens: 0 }
    const handle = installCompactionOverride({ ctx: env.ctx, getLive: () => live, dataDirOf: () => dataDir, warn: () => {} })
    t.after(() => handle.dispose())

    const pre = makePruneSession(['user', 1000, 1000, 'user', ...Array(30).fill(1000)])
    await runPreStep(env, pre.session)
    assert.equal(countPruned(pre.appended), 2, '旧轮 2 条清掉，最新用户轮 30 条全部保留')

    const post = makePruneSession(['user', 1000, 'user', 1000])
    await env.engine.compactRegion(1, 2, { session: post.session })
    assert.equal(countPruned(post.appended), 1)
  })

  it('token 保护窗、模型窗口 10% 封顶与起清批量共同生效', async (t) => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'kt-prune-tokens-'))
    t.after(() => fs.rm(dataDir, { recursive: true, force: true }))
    const env = makeEnv()
    // 每条固定估算 100 token，窗口 10000 → 10% 封顶为 1000 token（保护最新 10 条），keepTokens 设更大也不超过 1000
    const mockMeter = { estimateMessage: () => 100, contextPressure: () => ({ contextWindow: 10000, tokens: 1000 }) }
    const origGet = env.ctx.get
    env.ctx.get = (name) => (name === 'tokenMeter' ? mockMeter : origGet(name))
    const live = { compactReplaceNative: false, toolPruneKeepTokens: 50000, toolPruneMinPruneTokens: 100, toolPruneKeepRecent: 100 }
    const handle = installCompactionOverride({ ctx: env.ctx, getLive: () => live, dataDirOf: () => dataDir, warn: () => {} })
    t.after(() => handle.dispose())

    // 旧轮 20 条共 2000 token → 封顶保护最新 10 条（1000 token），最老 10 条（1000 token）≥ 起清 100 → 清 10 条
    const pre = makePruneSession(['user', ...Array(20).fill(1000), 'user', 1000])
    await runPreStep(env, pre.session)
    assert.equal(countPruned(pre.appended), 10)

    // 把起清批量提高到 2000 token（待清 1000 < 2000）→ 一条不清
    live.toolPruneMinPruneTokens = 2000
    const noBatch = makePruneSession(['user', ...Array(20).fill(1000), 'user', 1000])
    await runPreStep(env, noBatch.session)
    assert.equal(countPruned(noBatch.appended), 0)
  })

  it('豁免协作/技能工具不占保护额度且不被清理，普通工具按窗口规则清理', async (t) => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'kt-prune-collab-'))
    t.after(() => fs.rm(dataDir, { recursive: true, force: true }))
    const env = makeEnv()
    const mockMeter = { estimateMessage: () => 100 }
    const origGet = env.ctx.get
    env.ctx.get = (name) => (name === 'tokenMeter' ? mockMeter : origGet(name))
    const live = { compactReplaceNative: true, toolPruneKeepTokens: 100, toolPruneMinPruneTokens: 0, toolPruneKeepRecent: 100 }
    const handle = installCompactionOverride({ ctx: env.ctx, getLive: () => live, dataDirOf: () => dataDir, warn: () => {} })
    t.after(() => handle.dispose())

    // 旧轮里 3 个普通 bash（共 300 token）与 30 个豁免工具交错：只保护最新 1 个 bash（100 token），另外 2 个 bash 被清
    const oldTurnTools = []
    for (let i = 0; i < 3; i += 1) {
      oldTurnTools.push({ chars: 2000, toolName: 'bash' })
      for (let k = 0; k < 10; k += 1) oldTurnTools.push({ chars: 2000, toolName: i === 0 ? 'send_message' : i === 1 ? 'team_task_update' : 'skill' })
    }
    const pre = makePruneSession(['user', ...oldTurnTools, 'user', { chars: 2000, toolName: 'bash' }])
    await runPreStep(env, pre.session)
    assert.equal(countPruned(pre.appended), 2, '豁免工具不消耗保护窗，只多保护 0 条普通 bash')
    for (const item of pre.toolResults.filter(r => r.toolName !== 'bash')) {
      assert.equal(pre.session.surface.nodes.includes(item.seq), true, `豁免工具 ${item.toolName} 保留`)
    }
    // 最新轮里唯一的 bash 也不清（它是最近一个 toolResults 之一但位于最新 user 之后，未被替换的 bash 应恰剩 2 个：1 受保护旧轮 + 1 最新轮）
    const bashRemaining = pre.toolResults.filter(r => r.toolName === 'bash' && pre.session.surface.nodes.includes(r.seq))
    assert.equal(bashRemaining.length, 2)
  })
})
