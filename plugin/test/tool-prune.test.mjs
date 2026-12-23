// test/tool-prune.test.mjs — 日常工具裁剪（保留最新真实用户轮、token 保护窗 + keepRecent 硬上限 + 批量阈值、压缩摘要边界与豁免工具）。

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  pruneOldToolResults,
  clearedToolContent,
  isClearedToolContent,
  textCharsOfContent,
  TOOL_OUTPUT_PRUNE_KEEP_RECENT,
  PRUNE_EXEMPT_TOOL_NAMES,
  PRUNE_EXEMPT_TOOL_PREFIXES,
  isPruneExemptTool,
} from '../lib/tool-prune.mjs'

/**
 * 按真实 surface 结构构造 mock：每个工具结果前放带 tool-call 块的 assistant/message（供 surfaceToolNames 解析），
 * replace 后原 seq 移出 surface.nodes 并指向新写入的事件（原事件对象保留不修改）。
 */
function makeFakeSession(entries) {
  const nodes = []
  const events = new Map()
  const appended = []
  const tokensByMessageId = new Map()
  const toolResults = []
  let nextSeq = 1
  let callSeq = 0

  const pushEvent = (type, data, extra = {}) => {
    const seq = nextSeq
    nextSeq += 1
    nodes.push(seq)
    events.set(seq, { seq, type, surfaceOp: 'append', data, ...extra })
    return seq
  }

  for (const entry of entries) {
    if (entry === 'user' || (entry !== null && typeof entry === 'object' && entry.user === true)) {
      pushEvent('user/message', { source: { kind: entry === 'user' ? 'user' : (entry.kind ?? 'user') }, content: [{ type: 'text', text: 'user text' }] })
      continue
    }
    if (entry !== null && typeof entry === 'object' && entry.compact === true) {
      pushEvent('user/message', { source: { kind: entry.kind ?? 'plugin:kt-rewind-compact' }, content: [{ type: 'text', text: 'compact summary' }] })
      continue
    }
    const spec = typeof entry === 'number' ? { chars: entry } : entry
    const chars = spec.chars ?? 2000
    const toolName = spec.toolName ?? 'bash'
    let pendingCallId = null
    if (spec.noAssistant !== true) {
      callSeq += 1
      pendingCallId = `call_${callSeq}`
      pushEvent('assistant/message', {
        turn: 1,
        step: 1,
        message: { role: 'assistant', content: [{ type: 'tool-call', id: pendingCallId, name: toolName, arguments: '{}' }] },
      })
    }
    const content = spec.string === true ? 'A'.repeat(chars) : [{ type: 'text', text: 'A'.repeat(chars) }]
    if (spec.image === true && Array.isArray(content)) content.push({ type: 'image', data: 'img-data' })
    const message = { id: `m_${nextSeq}`, role: 'tool', source: { kind: 'tool', callId: pendingCallId ?? `anon_${nextSeq}` }, content }
    if (pendingCallId && spec.sourceOnly !== true) message.toolCallId = pendingCallId
    const seq = pushEvent('tool/result', { message })
    tokensByMessageId.set(message.id, spec.tokens ?? Math.ceil(chars / 3))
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
        const startIndex = nodes.findIndex(nodeSeq => nodeSeq === opts.surfaceOp.startSeq)
        if (startIndex >= 0) nodes[startIndex] = seq
      }
      return { seq }
    },
  }
  const tokenMeter = {
    estimateMessage(message) {
      return tokensByMessageId.get(message.id) ?? Math.ceil(textCharsOfContent(message.content) / 3)
    },
  }
  return { session, events, appended, tokenMeter, toolResults }
}

const replacedStartSeqs = appended => appended.filter(entry => entry.type === 'tool/result').map(entry => entry.opts.surfaceOp.startSeq)

describe('pruneOldToolResults（日常旧工具输出预算裁剪）', () => {
  it('常量与豁免名单：keepRecent 默认 100；skill 与协作工具豁免', () => {
    assert.equal(TOOL_OUTPUT_PRUNE_KEEP_RECENT, 100)
    for (const name of ['send_message', 'team_task_create', 'team_task_update', 'team_task_list', 'team_task_get', 'subagent', 'subagent_fork', 'list_agents', 'wait_agent', 'skill']) {
      assert.ok(PRUNE_EXEMPT_TOOL_NAMES.includes(name), `${name} 应在精确豁免名单`)
      assert.equal(isPruneExemptTool(name), true)
    }
    assert.ok(PRUNE_EXEMPT_TOOL_PREFIXES.includes('team_task'))
    assert.equal(isPruneExemptTool('team_task_archive'), true)
    assert.equal(isPruneExemptTool('skill'), true)
    for (const name of ['bash', 'read', 'edit', 'write', 'send_messages', '', undefined, null]) {
      assert.equal(isPruneExemptTool(name), false, `${String(name)} 不应豁免`)
    }
  })

  it('textCharsOfContent / clearedToolContent / isClearedToolContent 基础行为', () => {
    assert.equal(textCharsOfContent([{ type: 'text', text: 'abc' }, { type: 'image' }, { type: 'text', text: 'de' }]), 5)
    assert.equal(textCharsOfContent('abc'), 3)
    assert.equal(textCharsOfContent(null), 0)
    const cleared = clearedToolContent({ content: [{ type: 'text', text: 'aaa' }, { type: 'image', data: 'x' }, { type: 'text', text: 'bbb' }] }, '[cleared]')
    assert.deepEqual(cleared.content, [{ type: 'text', text: '[cleared]' }, { type: 'image', data: 'x' }])
    assert.equal(clearedToolContent({ content: [{ type: 'image' }] }, '[cleared]'), null)
    assert.deepEqual(clearedToolContent({ content: 'A'.repeat(100) }, '[cleared]').content, [{ type: 'text', text: '[cleared]' }])
    assert.equal(clearedToolContent({ content: '' }, '[cleared]'), null)
    assert.equal(isClearedToolContent('[tool output cleared to save context: 100 chars; original at 〔seq:1〕; use kt_recall to inspect]'), true)
    assert.equal(isClearedToolContent([{ type: 'text', text: '[tool output cleared to save context: x]' }]), true)
    assert.equal(isClearedToolContent('normal output'), false)
    assert.equal(isClearedToolContent(undefined), false)
  })

  it('最新 1 个真实用户轮一律不清；插件注入 user/message 不算轮次边界；无真实用户轮直接返回未清理', () => {
    const entries = [
      'user',
      ...Array.from({ length: 10 }, () => ({ chars: 3000 })),
      { user: true, kind: 'skill-catalog' },
      ...Array.from({ length: 5 }, () => ({ chars: 3000 })),
      'user',
      ...Array.from({ length: 20 }, () => ({ chars: 3000 })),
    ]
    const { session, appended, toolResults } = makeFakeSession(entries)
    const currentTurn = toolResults.slice(15)
    const result = pruneOldToolResults({ session, tokenMeter: null, keepTokens: 0, minPruneTokens: 0 })
    assert.equal(result.pruned, 15, '旧轮 15 条（含 skill-catalog 后的 5 条）被清，最新真实用户轮 20 条全保留')
    for (const item of currentTurn) {
      assert.equal(session.surface.nodes.includes(item.seq), true, `当前轮工具结果 seq=${item.seq} 必须保留在 surface`)
    }
    assert.equal(replacedStartSeqs(appended).length, 15)
    assert.ok(replacedStartSeqs(appended).every(seq => toolResults.slice(0, 15).some(item => item.seq === seq)))

    const noRealUser = makeFakeSession([{ user: true, kind: 'skill-catalog' }, ...Array.from({ length: 20 }, () => ({ chars: 5000 }))])
    const res2 = pruneOldToolResults({ session: noRealUser.session, tokenMeter: null, keepTokens: 0, minPruneTokens: 0 })
    assert.equal(res2.pruned, 0)
    assert.equal(noRealUser.appended.length, 0, '无真实用户轮时不追加任何事件')
  })

  it('15K token 默认保护窗：窗内保护不动，超出部分累计满 8K 才整批清理', () => {
    // 16 条 × 2000 tokens = 32000 tokens。最新 7 条 = 14000 <= 15000 受保护，第 8 条起超出 → 最早 9 条（18000 >= 8000）进待清。
    const { session, appended, tokenMeter, toolResults } = makeFakeSession([
      'user', ...Array.from({ length: 16 }, () => ({ chars: 2000, tokens: 2000 })), 'user',
    ])
    const result = pruneOldToolResults({ session, tokenMeter })
    assert.equal(result.pruned, 9)
    assert.deepEqual(replacedStartSeqs(appended), toolResults.slice(0, 9).map(item => item.seq))
    for (const item of toolResults.slice(9)) {
      assert.equal(session.surface.nodes.includes(item.seq), true, '保护窗内最近工具输出保持完整')
    }
    assert.equal(result.totalBefore, 16 * 2000)
    assert.equal(result.totalAfter, result.totalBefore - result.charsRemoved)
    assert.ok(result.charsRemoved > 0)
    assert.equal(appended[0].type, 'compaction/prune')
    assert.equal(appended[0].data.shadowedTokenCount, 2000)
  })

  it('modelContextWindow 的 maxTokensCapWindowRatio（默认 10%）封顶保护窗且不抬高 keepTokens', () => {
    // 窗口 100000 的 10% = 10000 tokens：16 × 2000 中最新 5 条（10000）保护，最老 11 条进待清。
    const capped = makeFakeSession(['user', ...Array.from({ length: 16 }, () => ({ chars: 2000, tokens: 2000 })), 'user'])
    const res1 = pruneOldToolResults({ session: capped.session, tokenMeter: capped.tokenMeter, modelContextWindow: 100000, minPruneTokens: 0 })
    assert.equal(res1.pruned, 11)
    assert.deepEqual(replacedStartSeqs(capped.appended), capped.toolResults.slice(0, 11).map(item => item.seq))

    // 窗口很大时 Math.min(keepTokens=15000, 100000*0.2) = 15000，不会放大保护窗。
    const largeWindow = makeFakeSession(['user', ...Array.from({ length: 16 }, () => ({ chars: 2000, tokens: 2000 })), 'user'])
    const res2 = pruneOldToolResults({ session: largeWindow.session, tokenMeter: largeWindow.tokenMeter, modelContextWindow: 100000, maxTokensCapWindowRatio: 0.2, minPruneTokens: 0 })
    assert.equal(res2.pruned, 9)

    // 自定义 modelContextWindow 很小时保护窗随之收紧。
    const tinyWindow = makeFakeSession(['user', ...Array.from({ length: 16 }, () => ({ chars: 2000, tokens: 2000 })), 'user'])
    const res3 = pruneOldToolResults({ session: tinyWindow.session, tokenMeter: tinyWindow.tokenMeter, modelContextWindow: 10000, minPruneTokens: 0 })
    assert.equal(res3.pruned, 16)
  })

  it('起清批量 minPruneTokens：默认 8000，不够一批一条不清（保护前缀缓存），凑够整批清理', () => {
    // 15 条 × 1500 tokens：最新 10 条（15000）保护，超出 5 条 = 7500 < 8000 → 一条都不清。
    const below = makeFakeSession(['user', ...Array.from({ length: 15 }, () => ({ chars: 2000, tokens: 1500 })), 'user'])
    const res1 = pruneOldToolResults({ session: below.session, tokenMeter: below.tokenMeter })
    assert.equal(res1.pruned, 0)
    assert.equal(below.appended.length, 0, '不足 8K 批量时不写入任何 prune/replace 事件')

    // 16 条 × 1500 tokens：超出 6 条 = 9000 >= 8000 → 整批 6 条一次清掉。
    const enough = makeFakeSession(['user', ...Array.from({ length: 16 }, () => ({ chars: 2000, tokens: 1500 })), 'user'])
    const res2 = pruneOldToolResults({ session: enough.session, tokenMeter: enough.tokenMeter })
    assert.equal(res2.pruned, 6)
    assert.deepEqual(replacedStartSeqs(enough.appended), enough.toolResults.slice(0, 6).map(item => item.seq))

    // 自定义 minPruneTokens 同样生效。
    const customMin = makeFakeSession(['user', ...Array.from({ length: 12 }, () => ({ chars: 2000, tokens: 2000 })), 'user'])
    const res3 = pruneOldToolResults({ session: customMin.session, tokenMeter: customMin.tokenMeter, minPruneTokens: 20000 })
    assert.equal(res3.pruned, 0, '自定义 minPruneTokens=20000 时超出 5 条（10000 tokens）不够起清')
  })

  it('压缩摘要边界停扫：最近一个 source.kind 含 compact 的摘要之前的历史不扫，宿主注入消息不打断', () => {
    for (const compactKind of ['plugin:kt-rewind-compact', 'compact-checkpoint']) {
      const entries = [
        'user',
        ...Array.from({ length: 3 }, () => ({ chars: 3000, tag: 'A' })),
        { compact: true, kind: compactKind },
        ...Array.from({ length: 2 }, () => ({ chars: 3000 })),
        { user: true, kind: 'skill-catalog' },
        ...Array.from({ length: 4 }, () => ({ chars: 3000 })),
        'user',
        ...Array.from({ length: 3 }, () => ({ chars: 3000 })),
      ]
      const { session, appended, tokenMeter, toolResults } = makeFakeSession(entries)
      // toolResults: 0..2 是 A，3..8 是 B（3,4 在 skill-catalog 前，5..8 在后），9..11 是当前轮 C
      const result = pruneOldToolResults({ session, tokenMeter, keepTokens: 0, minPruneTokens: 0 })
      assert.equal(result.pruned, 6, `${compactKind}：只清摘要后、最新真实用户前的 6 条旧工具`)
      assert.deepEqual(replacedStartSeqs(appended), toolResults.slice(3, 9).map(item => item.seq))
      for (const item of [...toolResults.slice(0, 3), ...toolResults.slice(9)]) {
        assert.equal(session.surface.nodes.includes(item.seq), true, '摘要前历史与当前轮工具均保留在 surface')
      }
    }
  })

  it('豁免工具清理为 0 且不占 token 保护窗与 keepRecent 条数额度，普通工具仍按规则清理', () => {
    // 全豁免旧轮 → 清理数为 0。
    const allExempt = makeFakeSession([
      'user',
      ...Array.from({ length: 40 }, (_, i) => ({ chars: 5000, toolName: i % 2 === 0 ? 'skill' : 'send_message' })),
      'user',
    ])
    const resAll = pruneOldToolResults({ session: allExempt.session, tokenMeter: allExempt.tokenMeter, keepTokens: 0, minPruneTokens: 0 })
    assert.equal(resAll.pruned, 0)
    assert.equal(allExempt.appended.length, 0)

    // 混排：豁免项既不占 2000 token 保护窗，也不占 keepRecent=2 名额；只有最老的 bash#1 被挤出保护窗。
    const mixed = makeFakeSession([
      'user',
      { chars: 3000, toolName: 'bash' }, // bash#1
      { chars: 3000, toolName: 'skill' },
      { chars: 3000, toolName: 'bash' }, // bash#2
      { chars: 3000, toolName: 'send_message' },
      { chars: 3000, toolName: 'bash' }, // bash#3
      'user',
      { chars: 3000, toolName: 'bash' }, // 当前轮 bash#4
    ])
    const oldBashSeqs = mixed.toolResults.filter(item => item.toolName === 'bash').slice(0, 3).map(item => item.seq)
    const resMixed = pruneOldToolResults({ session: mixed.session, tokenMeter: mixed.tokenMeter, keepTokens: 2000, keepRecent: 2, minPruneTokens: 0 })
    assert.equal(resMixed.pruned, 1)
    assert.deepEqual(replacedStartSeqs(mixed.appended), [oldBashSeqs[0]])
    for (const item of mixed.toolResults) {
      if (item.seq === oldBashSeqs[0]) continue
      assert.equal(mixed.session.surface.nodes.includes(item.seq), true, `豁免项与受保护 bash 必须保留：seq=${item.seq}`)
    }
  })

  it('工具名从 surface assistant/message 的 tool-call 块解析（source.callId 兼容；未知名字不豁免）', () => {
    const { session, appended, tokenMeter, toolResults } = makeFakeSession([
      'user',
      { chars: 3000, toolName: 'skill', sourceOnly: true },
      { chars: 3000, toolName: 'team_task_get' },
      { chars: 3000, toolName: 'bash', noAssistant: true }, // 查不到名字 → 非豁免
      'user',
    ])
    const result = pruneOldToolResults({ session, tokenMeter, keepTokens: 0, minPruneTokens: 0 })
    assert.equal(result.pruned, 1)
    assert.deepEqual(replacedStartSeqs(appended), [toolResults[2].seq])
    assert.equal(session.surface.nodes.includes(toolResults[0].seq), true)
    assert.equal(session.surface.nodes.includes(toolResults[1].seq), true)
    assert.equal(session.surface.nodes.includes(toolResults[2].seq), false)
  })

  it('keepRecent 硬上限：默认 100 生效，自定义正整数生效，非法值回退 100，旧调用只传 keepRecent 安全运行', () => {
    // 120 条 × 50 tokens = 6000 tokens（远低于 15K 保护窗）：仅靠 keepRecent=100 硬上限挤出最老 20 条。
    const def = makeFakeSession(['user', ...Array.from({ length: 120 }, () => ({ chars: 600, tokens: 50 })), 'user'])
    const blockedByBatch = pruneOldToolResults({ session: def.session, tokenMeter: def.tokenMeter })
    assert.equal(blockedByBatch.pruned, 0, '超出 20 条但仅 1000 tokens < 默认 8000 起清阈值 → 不清')

    const def2 = makeFakeSession(['user', ...Array.from({ length: 120 }, () => ({ chars: 600, tokens: 50 })), 'user'])
    const resDefault = pruneOldToolResults({ session: def2.session, tokenMeter: def2.tokenMeter, minPruneTokens: 0 })
    assert.equal(resDefault.pruned, 20, '默认 keepRecent=100 硬上限挤出最老 20 条')
    for (const item of def2.toolResults.slice(20)) assert.equal(def2.session.surface.nodes.includes(item.seq), true)
    for (const item of def2.toolResults.slice(0, 20)) assert.equal(def2.session.surface.nodes.includes(item.seq), false)

    const custom = makeFakeSession(['user', ...Array.from({ length: 10 }, () => ({ chars: 600, tokens: 50 })), 'user'])
    const resCustom = pruneOldToolResults({ session: custom.session, tokenMeter: custom.tokenMeter, keepRecent: 5, minPruneTokens: 0 })
    assert.equal(resCustom.pruned, 5)

    for (const bad of [0, -1, 1.5, NaN, Infinity, '10', null, false]) {
      const invalid = makeFakeSession(['user', ...Array.from({ length: 120 }, () => ({ chars: 600, tokens: 50 })), 'user'])
      const res = pruneOldToolResults({ session: invalid.session, tokenMeter: invalid.tokenMeter, keepRecent: bad, minPruneTokens: 0 })
      assert.equal(res.pruned, 20, `非法 keepRecent=${String(bad)} 回退默认 100`)
    }

    // 旧调用只传 keepRecent（不传新参数）也能安全按新逻辑运行（15 条里 keepRecent=5 挤出 10 条，批量足够则清）。
    const legacy = makeFakeSession(['user', ...Array.from({ length: 15 }, () => ({ chars: 3000 })), 'user'])
    const resLegacy = pruneOldToolResults({ session: legacy.session, tokenMeter: legacy.tokenMeter, keepRecent: 5 })
    assert.equal(resLegacy.pruned, 10, '10 条超出 keepRecent=5 的候选累计 10000 tokens >= 8000 → 清 10 条')
  })

  it('tokenMeter 缺失或抛错时按 Math.ceil(chars / 3) 估算保护窗与 shadowedTokenCount', () => {
    const { session, appended, toolResults } = makeFakeSession(['user', { chars: 30000 }, { chars: 30000 }, { chars: 30000 }, 'user'])
    // 每条 30000 字符 → 10000 tokens。默认保护窗 15000：最新 1 条（10000）保护，次新的加上变 20000 > 15000 → 最老 2 条进待清（20000 >= 8000）。
    const res = pruneOldToolResults({ session, tokenMeter: null })
    assert.equal(res.pruned, 2)
    assert.deepEqual(replacedStartSeqs(appended), toolResults.slice(0, 2).map(item => item.seq))
    assert.equal(appended[0].data.shadowedTokenCount, 10000)

    const throwing = makeFakeSession(['user', { chars: 30000 }, { chars: 30000 }, { chars: 30000 }, 'user'])
    const meter = { estimateMessage() { throw new Error('meter down') } }
    assert.equal(pruneOldToolResults({ session: throwing.session, tokenMeter: meter }).pruned, 2)
  })

  it('写入协议：先 prune 影子价格再 replace（带 sourceEventSeqs），占位含 seq 与 kt_recall、保留非文本块、原事件不改、幂等', () => {
    const { session, events, appended, toolResults } = makeFakeSession([
      'user',
      { chars: 2000, image: true },
      { chars: 2000, string: true },
      { chars: 20 }, // 替换后不会更短 → 跳过
      'user',
      { chars: 2000 }, // 当前轮不动
    ])
    const first = pruneOldToolResults({ session, tokenMeter: null, keepTokens: 0, minPruneTokens: 0 })
    assert.equal(first.pruned, 2)
    assert.equal(appended.length, 4)
    const targetSeqs = [toolResults[0].seq, toolResults[1].seq]
    for (let i = 0; i < 2; i += 1) {
      const seq = targetSeqs[i]
      const pruneEvent = appended[i * 2]
      const replaceEvent = appended[i * 2 + 1]
      assert.equal(pruneEvent.type, 'compaction/prune')
      assert.deepEqual(pruneEvent.data.shadowedRange, { start: seq, end: seq })
      assert.deepEqual(pruneEvent.data.shadowedSeqs, [seq])
      assert.equal(pruneEvent.data.shadowedTokenCount, Math.ceil(2000 / 3))
      assert.equal(replaceEvent.type, 'tool/result')
      assert.deepEqual(replaceEvent.opts.surfaceOp, { op: 'replace', startSeq: seq, endSeq: seq })
      assert.deepEqual(replaceEvent.opts.sourceEventSeqs, [seq])
      const content = replaceEvent.data.message.content
      assert.equal(isClearedToolContent(content), true)
      assert.match(content[0].text, /^\[tool output cleared to save context: 2000 chars; original at 〔seq:\d+〕; use kt_recall to inspect\]$/u)
      assert.ok(content[0].text.includes(`〔seq:${seq}〕`))
      assert.ok(content[0].text.includes('kt_recall'))
      const originalContent = events.get(seq).data.message.content
      const originalText = typeof originalContent === 'string' ? originalContent : originalContent[0].text
      assert.equal(originalText.startsWith('AAA'), true, '原事件文本未被修改')
    }
    const firstReplaceContent = appended[1].data.message.content
    assert.equal(firstReplaceContent.length, 2)
    assert.deepEqual(firstReplaceContent[1], { type: 'image', data: 'img-data' })
    assert.deepEqual(appended[3].data.message.content.length, 1, '字符串 content 替换为单文本块数组')
    assert.equal(session.surface.nodes.includes(toolResults[2].seq), true, '过短占位不划算的输出不替换')
    assert.equal(session.surface.nodes.includes(toolResults[3].seq), true, '当前轮不替换')

    const second = pruneOldToolResults({ session, tokenMeter: null, keepTokens: 0, minPruneTokens: 0 })
    assert.equal(second.pruned, 0, '重复调用幂等：已清理占位符不重复替换')
    assert.equal(appended.length, 4)
  })

  it('兼容忽略历史多余参数；缺少 session API 安全跳过', () => {
    const { session, tokenMeter } = makeFakeSession(['user', ...Array.from({ length: 10 }, () => ({ chars: 3000 })), 'user'])
    const result = pruneOldToolResults({
      session,
      tokenMeter,
      keepTokens: 0,
      minPruneTokens: 0,
      autoPruneToolResults: false,
      minChars: 999999,
      maxEvents: 0,
      ageTurns: 99,
    })
    assert.equal(result.pruned, 10, '手动调用不受 autoPruneToolResults / minChars 等历史参数拦截')

    assert.equal(pruneOldToolResults({ session: null }).skipped, 'session API 不可用')
    assert.equal(pruneOldToolResults({ session: {} }).skipped, 'session API 不可用')
  })

  it('失败注入：prune 写入失败时不替换 tool/result；替换失败时保留已写入 prune 并告警', () => {
    const failPrune = makeFakeSession(['user', ...Array.from({ length: 10 }, () => ({ chars: 3000 })), 'user'])
    const appendPrune = failPrune.session.append
    failPrune.session.append = (type, data, opts) => {
      if (type === 'compaction/prune') throw new Error('prune failed')
      return appendPrune(type, data, opts)
    }
    const warnings1 = []
    const res1 = pruneOldToolResults({ session: failPrune.session, tokenMeter: failPrune.tokenMeter, keepTokens: 0, minPruneTokens: 0, warn: m => warnings1.push(m) })
    assert.equal(res1.pruned, 0)
    assert.equal(failPrune.appended.length, 0)
    assert.ok(warnings1.some(m => /prune failed/u.test(m)))

    const failReplace = makeFakeSession(['user', ...Array.from({ length: 10 }, () => ({ chars: 3000 })), 'user'])
    const appendReplace = failReplace.session.append
    failReplace.session.append = (type, data, opts) => {
      if (type === 'tool/result') throw new Error('replace failed')
      return appendReplace(type, data, opts)
    }
    const warnings2 = []
    const res2 = pruneOldToolResults({ session: failReplace.session, tokenMeter: failReplace.tokenMeter, keepTokens: 0, minPruneTokens: 0, warn: m => warnings2.push(m) })
    assert.equal(res2.pruned, 0)
    assert.equal(failReplace.appended.length, 10)
    assert.ok(failReplace.appended.every(entry => entry.type === 'compaction/prune'))
    assert.ok(warnings2.some(m => /replace failed/u.test(m)))
  })
})
