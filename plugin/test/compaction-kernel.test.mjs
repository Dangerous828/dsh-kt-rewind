// test/compaction-kernel.test.mjs — 共享进度摘要纯内核测试（切点、分批、序列化、提示词模板）。

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import {
  SUMMARY_MARKERS,
  buildCompactionPrompt,
  composeCompactReplacement,
  groupEventsIntoSummaryBatches,
  planCompact,
  serializeEventsForSummary,
  toolPairsIntact,
} from '../lib/compaction.mjs'

const user = (seq, text, kind = 'user') => ({
  type: 'user/message', seq,
  data: { id: `u${seq}`, role: 'user', content: [{ type: 'text', text }], source: { kind } },
})
const assistant = (seq, text, calls = []) => ({
  type: 'assistant/message', seq,
  data: {
    message: {
      id: `a${seq}`, role: 'assistant',
      content: [
        ...(text ? [{ type: 'text', text }] : []),
        ...calls.map(call => ({ type: 'tool-call', ...call })),
      ],
    },
  },
})
const toolResult = (seq, text, callId) => ({
  type: 'tool/result', seq,
  data: {
    message: {
      role: 'tool',
      ...(callId ? { toolCallId: callId, source: { kind: 'tool', callId } } : {}),
      content: [{ type: 'text', text }],
    },
  },
})
const system = (seq, text = 'SYS') => ({ type: 'system/message', seq, data: { role: 'system', content: [{ type: 'text', text }] } })

const SIX_HEADINGS = [
  '## Goal',
  '## Constraints & Preferences',
  '## Progress',
  '## Key Decisions',
  '## Next Steps',
  '## Critical Context',
]

function retainedSurfaceEvents(events, surface, plan) {
  const bySeq = new Map(events.map(e => [e.seq, e]))
  const startIdx = surface.indexOf(plan.endSeq) + 1
  return surface.slice(startIdx).map(seq => bySeq.get(seq))
}

describe('planCompact token 预算切点（新内核）', () => {
  it('默认 keepTokens=20000；短历史全部装得下预算时不硬压', () => {
    const events = [system(0), user(2, '短问题'), assistant(3, '短回答'), user(4, '再问'), assistant(5, '再答')]
    const surface = [0, 2, 3, 4, 5]
    const plan = planCompact(events, surface)
    assert.equal(plan.ok, false)
    assert.equal(typeof plan.error.code, 'string')
    assert.equal(typeof plan.error.message, 'string')

    // 3 轮各 30000 字符（每轮 > 10000 token）：默认预算 20000 不会全留下
    const bigEvents = [
      system(0),
      user(1, 'u1' + '甲'.repeat(30000)), assistant(2, 'a1' + '乙'.repeat(30000)),
      user(3, 'u3' + '甲'.repeat(30000)), assistant(4, 'a4' + '乙'.repeat(30000)),
      user(5, 'u5' + '甲'.repeat(30000)), assistant(6, 'a6' + '乙'.repeat(30000)),
    ]
    const bigPlan = planCompact(bigEvents, [0, 1, 2, 3, 4, 5, 6])
    assert.equal(bigPlan.ok, true)
    assert.ok(bigPlan.shadowedSeqs.length > 0)
    assert.ok(bigPlan.keptTokens >= 20000 && bigPlan.keptTokens < 21000, `默认预算 20000 生效，实际 ${bigPlan.keptTokens}`)
    assert.equal(bigPlan.keptTurns, 1)
    assert.equal(bigPlan.startSeq, 1)
    assert.equal(bigPlan.endSeq, 4)
  })

  it('从后往前累加 token 到 >= keepTokens，不把保留区起点切在 tool/result，工具配对完整且 shadowedSeqs 为连续 slice', () => {
    const events = [
      system(0),
      user(10, 'u1'), assistant(11, 'call1', [{ id: 'c1', name: 'read', arguments: '{"a":1}' }]), toolResult(12, 'r1', 'c1'), assistant(13, 'done1'),
      user(20, 'u2'), assistant(21, '', [{ id: 'c2a', name: 'read', arguments: '{"p":"a"}' }, { id: 'c2b', name: 'read', arguments: '{"p":"b"}' }]),
      toolResult(22, 'r2a', 'c2a'), toolResult(23, 'r2b', 'c2b'), assistant(24, 'done2'),
      user(30, 'u3'), assistant(31, 'done3'),
    ]
    const surface = [0, 10, 11, 12, 13, 20, 21, 22, 23, 24, 30, 31]
    // 下标: 0:sys, 1:u10, 2:a11, 3:r12, 4:a13, 5:u20, 6:a21, 7:r22, 8:r23, 9:a24, 10:u30, 11:a31
    const weights = new Map([[31, 10], [30, 10], [24, 10], [23, 40], [22, 10], [21, 10], [20, 10], [13, 10]])
    const plan = planCompact(events, surface, { keepTokens: 50, estimateTokens: ev => weights.get(ev.seq) ?? 10 })
    assert.equal(plan.ok, true, plan.error?.message)
    // 自然累加在下标 8（seq 23 tool/result，acc=70>=50）越界 → 切点必须前移/调整到合法 assistant 边界 seq 24（下标 9）
    const retained = retainedSurfaceEvents(events, surface, plan)
    assert.notEqual(retained[0].type, 'tool/result')
    assert.equal(retained[0].type === 'assistant/message' || (retained[0].type === 'user/message' && retained[0].data?.source?.kind === 'user'), true)
    assert.equal(toolPairsIntact(retained), true)
    assert.equal(toolPairsIntact(plan.shadowedSeqs.map(seq => events.find(e => e.seq === seq))), true, '被遮蔽段也保持工具组完整')
    assert.deepEqual(plan.shadowedSeqs, surface.slice(surface.indexOf(plan.startSeq), surface.indexOf(plan.endSeq) + 1), 'shadowedSeqs 严格等于 surface 连续 slice')
    assert.equal(plan.affected, plan.shadowedSeqs.length)
    assert.equal(plan.keptTokens, 30, '保留段 token 数 = 24(10) + 30(10) + 31(10)')
    assert.equal(plan.keptTurns, 1, '保留段内真实用户消息条数')
    assert.equal(plan.turnSplit, undefined)
  })

  it('切点候选只允许真实用户消息或带 text/tool-call 的 assistant（非真实 source.kind=user 的用户注入不作切点）', () => {
    const events = [
      system(0),
      user(10, '真实 u1'),
      assistant(11, 'a1'),
      user(12, '插件注入上下文', 'plugin:skill-catalog'),
      assistant(13, 'a2'),
      user(20, '真实 u2'),
      assistant(21, 'a3'),
    ]
    const surface = [0, 10, 11, 12, 13, 20, 21]
    // 自然预算切在下标 3（seq 12 插件注入，非真实用户）：应调到下一合法候选（下标 4 seq 13 assistant）
    const weights = new Map([[12, 40], [13, 5]])
    const plan = planCompact(events, surface, { keepTokens: 30, estimateTokens: ev => weights.get(ev.seq) ?? 10 })
    assert.equal(plan.ok, true)
    const retained = retainedSurfaceEvents(events, surface, plan)
    assert.equal(retained[0].seq, 13)
    assert.deepEqual(plan.shadowedSeqs, surface.slice(surface.indexOf(plan.startSeq), surface.indexOf(plan.endSeq) + 1))
    assert.deepEqual(plan.shadowedSeqs, [10, 11, 12])
  })

  it('存在更早可压缩轮次时强制保住最近一次真实用户消息整轮（不切进本轮中间，不触发 turnSplit）', () => {
    const big = '长'.repeat(3000)
    const events = [
      system(0),
      user(10, '第一轮问题'), assistant(11, '第一轮回答'),
      user(20, '第二轮问题'), assistant(21, '第二轮回答'),
      user(30, '第三轮超长问题' + big), assistant(31, '第三轮回答' + big, [{ id: 'c9', name: 'bash', arguments: '{"cmd":"ls"}' }]), toolResult(32, '结果' + big, 'c9'), assistant(33, '收尾' + big),
    ]
    const surface = [0, 10, 11, 20, 21, 30, 31, 32, 33]
    const lastUserIdx = surface.indexOf(30)
    const plan = planCompact(events, surface, { keepTokens: 500 }) // 默认估算：尾部远超 500 token，若自然切会落进 seq30 之后
    assert.equal(plan.ok, true)
    assert.equal(plan.turnSplit === undefined || plan.turnSplit === null, true)
    assert.equal(surface.indexOf(plan.endSeq) + 1, lastUserIdx, '保留区起点必须恰好是最近真实用户消息')
    assert.deepEqual(plan.shadowedSeqs, surface.slice(surface.indexOf(plan.startSeq), lastUserIdx))
    assert.ok(!plan.shadowedSeqs.includes(30) && plan.shadowedSeqs.includes(10) && plan.shadowedSeqs.includes(20))
    const retained = retainedSurfaceEvents(events, surface, plan)
    assert.equal(retained[0].seq, 30)
    assert.equal(toolPairsIntact(retained), true)
    assert.equal(plan.keptTurns, 1)
  })

  it('唯一用户轮超出保留预算时在 assistant/message 边界触发 turnSplit，prefixSeqs 与连续 slice 契约严格成立', () => {
    const events = [
      system(0),
      user(10, '唯一一个超长任务：实现完整特性'),
      assistant(11, '开始分析需求'),
      assistant(12, '', [{ id: 'tc1', name: 'read_file', arguments: '{"path":"a.ts"}' }]),
      toolResult(13, '文件内容', 'tc1'),
      assistant(14, '读完文件，开始修改'),
      assistant(15, '继续修改'),
      assistant(16, '继续验证'),
    ]
    const surface = [0, 10, 11, 12, 13, 14, 15, 16]
    // 下标: 1:u10, 2:a11, 3:a12, 4:r13, 5:a14, 6:a15, 7:a16
    // 权重让自然累加越过 lastUserIdx=1 并落在 tool/result seq13（下标 4）
    const weights = new Map([[16, 10], [15, 10], [14, 10], [13, 10]])
    const plan = planCompact(events, surface, { keepTokens: 35, estimateTokens: ev => weights.get(ev.seq) ?? 10 })
    assert.equal(plan.ok, true, plan.error?.message)
    assert.ok(plan.turnSplit && typeof plan.turnSplit === 'object')
    assert.deepEqual(plan.turnSplit, {
      turnStartSeq: 10,
      cutSeq: 14,
      prefixSeqs: [10, 11, 12, 13],
    })
    assert.equal(plan.shadowedSeqs.includes(10), true)
    assert.equal(plan.shadowedSeqs.at(-1), 13)
    assert.deepEqual(plan.shadowedSeqs, surface.slice(surface.indexOf(plan.startSeq), surface.indexOf(plan.endSeq) + 1))
    assert.deepEqual(plan.shadowedSeqs.slice(-plan.turnSplit.prefixSeqs.length), plan.turnSplit.prefixSeqs)
    const retained = retainedSurfaceEvents(events, surface, plan)
    assert.equal(retained[0].seq, 14)
    assert.equal(toolPairsIntact(retained), true)
    assert.equal(typeof plan.keptTokens, 'number')
  })

  it('无更早真实用户但前面有旧 <compacted-summary> 时，turnSplit 的 shadowedSeqs 仍包含旧摘要且 prefixSeqs 精确', () => {
    const oldSummary = {
      type: 'user/message', seq: 5, surfaceOp: { op: 'replace', startSeq: 1, endSeq: 4 },
      data: { role: 'user', source: { kind: 'plugin:kt-rewind-compact' }, content: [{ type: 'text', text: '<compacted-summary>\n## Goal\n旧目标\n</compacted-summary>' }] },
    }
    const events = [
      system(0), oldSummary,
      user(10, '当前唯一真实用户长轮'),
      assistant(11, '步骤一'),
      assistant(12, '步骤二'),
      assistant(13, '步骤三'),
      assistant(14, '步骤四'),
    ]
    const surface = [0, 5, 10, 11, 12, 13, 14]
    const plan = planCompact(events, surface, { keepTokens: 25, estimateTokens: () => 10 })
    assert.equal(plan.ok, true)
    assert.equal(plan.turnSplit.turnStartSeq, 10)
    assert.ok(plan.turnSplit.cutSeq > 10)
    assert.equal(plan.turnSplit.prefixSeqs[0], 10)
    assert.ok(!plan.turnSplit.prefixSeqs.includes(plan.turnSplit.cutSeq))
    assert.deepEqual(plan.shadowedSeqs, surface.slice(surface.indexOf(plan.startSeq), surface.indexOf(plan.endSeq) + 1))
    assert.equal(plan.shadowedSeqs.includes(5), true, '旧压缩摘要一起纳入替换区间')
  })
})

describe('toolPairsIntact / SUMMARY_MARKERS / composeCompactReplacement', () => {
  it('toolPairsIntact 拒绝以 tool 结果开头的段、孤儿结果与未闭合调用，接受平衡段', () => {
    const call = assistant(1, '', [{ id: 'a', name: 'bash', arguments: '{}' }, { id: 'b', name: 'bash', arguments: '{}' }])
    const r1 = toolResult(2, 'out-a', 'a')
    const r2 = toolResult(3, 'out-b', 'b')
    assert.equal(toolPairsIntact([call, r1, r2]), true)
    assert.equal(toolPairsIntact([r1, r2]), false)
    assert.equal(toolPairsIntact([call, r1]), false, '缺一个工具结果')
    assert.equal(toolPairsIntact([call, r1, toolResult(4, 'stray', 'unknown')]), false, '孤儿工具结果')
    assert.equal(toolPairsIntact([{ type: 'user/message', seq: 9, data: { message: { role: 'tool', content: [] } } }]), false, 'role=tool 也算工具结果事件')
  })

  it('SUMMARY_MARKERS 与 composeCompactReplacement 兼容新 6 节、<compacted-summary> 与旧标题', async () => {
    for (const marker of ['<compacted-summary>', '## Goal', '## Next Steps']) {
      assert.ok(SUMMARY_MARKERS.includes(marker), `SUMMARY_MARKERS 缺少 ${marker}`)
    }
    const body = SIX_HEADINGS.map(h => `${h}\n- 内容`).join('\n\n')
    const wrapped = composeCompactReplacement(body)
    assert.ok(wrapped.includes('<compacted-summary>'))
    assert.ok(wrapped.includes('</compacted-summary>'))
    assert.ok(wrapped.includes('context-compaction handoff document generated by /kt-rewind compact'))
    assert.ok(wrapped.includes(body))
    assert.ok(SUMMARY_MARKERS.some(m => wrapped.includes(m)), '包装后的文档能被 SUMMARY_MARKERS 识别')
  })
})

describe('groupEventsIntoSummaryBatches（原子分批）', () => {
  const weightOf = ev => Number(ev?.data?.weight ?? 10)
  const weightedUser = (seq, text, weight) => ({ ...user(seq, text), data: { ...user(seq, text).data, weight } })
  const weightedAssistant = (seq, text, calls, weight) => ({ ...assistant(seq, text, calls), data: { ...assistant(seq, text, calls).data, weight } })
  const weightedResult = (seq, text, callId, weight) => ({ ...toolResult(seq, text, callId), data: { ...toolResult(seq, text, callId).data, weight } })

  it('按轮次组装入批次，装不下开新批；原子单位绝不拆开，batches.flat() 无损等于输入', () => {
    const events = [
      user(1, 'u1'), assistant(2, 'a1'),
      user(3, 'u2'), assistant(4, '', [{ id: 'c1', name: 'bash', arguments: '{}' }]), toolResult(5, 'r1', 'c1'), assistant(6, 'done'),
      user(7, 'u3'), assistant(8, 'a3'),
      user(9, 'u4'), assistant(10, 'a4'),
    ]
    const seqs = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]
    for (const event of events) event.data.weight = 10
    // 各事件 10 token：exchange1={1,2}(20), exchange2={3,4,5,6}(40), exchange3={7,8}(20), exchange4={9,10}(20)
    const batches50 = groupEventsIntoSummaryBatches(events, seqs, { maxBatchTokens: 50, estimateTokens: weightOf })
    assert.deepEqual(batches50, [[1, 2], [3, 4, 5, 6], [7, 8, 9, 10]])
    assert.deepEqual(batches50.flat(), seqs)
    // max=60 边界恰好 <=：exchange1(20)+exchange2(40)=60 整组装入同批
    const batches60 = groupEventsIntoSummaryBatches(events, seqs, { maxBatchTokens: 60, estimateTokens: weightOf })
    assert.deepEqual(batches60, [[1, 2, 3, 4, 5, 6], [7, 8, 9, 10]])
    assert.deepEqual(batches60.flat(), seqs)
  })

  it('单个超长轮次组按工具调用块等原子单位连续拆子批，工具调用与结果绝不跨批拆开；单原子超预算时独立成批', () => {
    // 一个真实用户轮：user(1, w=30) + 3 个工具块（各 assistant(w=20) + result(w=20) = 40）+ 大原子单位（w=150）+ 收尾（w=20）
    const events = [
      weightedUser(1, 'u-big', 30),
      weightedAssistant(2, '', [{ id: 'k1', name: 't', arguments: '{}' }], 20), weightedResult(3, 'o1', 'k1', 20),
      weightedAssistant(4, '', [{ id: 'k2', name: 't', arguments: '{}' }], 20), weightedResult(5, 'o2', 'k2', 20),
      weightedAssistant(6, '', [{ id: 'k3', name: 't', arguments: '{}' }], 20), weightedResult(7, 'o3', 'k3', 20),
      weightedAssistant(8, '巨大输出', [], 150), weightedAssistant(9, '收尾', [], 20),
    ]
    const seqs = [1, 2, 3, 4, 5, 6, 7, 8, 9]
    const maxBatchTokens = 100
    const batches = groupEventsIntoSummaryBatches(events, seqs, { maxBatchTokens, estimateTokens: weightOf })
    assert.deepEqual(batches.flat(), seqs, '拼接不丢不重顺序一致')
    assert.ok(batches.length >= 3, '超长轮次被拆成多个子批次')
    const bySeq = new Map(events.map(e => [e.seq, e]))
    for (const batch of batches) {
      const batchEvents = batch.map(s => bySeq.get(s))
      assert.equal(toolPairsIntact(batchEvents), true, `批次 ${JSON.stringify(batch)} 内工具配对完整（工具块未拆）`)
    }
    // 含 k2 的 assistant(4) 与其 result(5) 必须在同一批次
    for (const [callSeq, resSeq] of [[2, 3], [4, 5], [6, 7]]) {
      const owners = batches.filter(b => b.includes(callSeq) || b.includes(resSeq))
      assert.equal(owners.length, 1, `工具对 ${callSeq}/${resSeq} 未被拆到不同批次`)
    }
    // 单原子超预算（seq 8，150 > 100）独立成一批
    const giantBatches = batches.filter(b => b.includes(8))
    assert.equal(giantBatches.length, 1)
    assert.deepEqual(giantBatches[0], [8], '超预算单原子独立成批')
    assert.deepEqual(groupEventsIntoSummaryBatches(events, [], { maxBatchTokens }), [])
  })
})

describe('serializeEventsForSummary（干净序列化）', () => {
  it('默认完整保留用户原文、工具参数与工具输出；剥离 thinking；图片用 [图片]', () => {
    const longArgs = JSON.stringify({ path: 'src/a.ts', content: '参'.repeat(1000) })
    const longTool = 'TOOL_HEAD_' + 'x'.repeat(15000) + '_TOOL_TAIL'
    const events = [
      { type: 'user/message', seq: 2, data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '完整用户问题 ' + '问'.repeat(2000) }, { type: 'image' }] } },
      { type: 'assistant/message', seq: 3, data: { message: { role: 'assistant', content: [
        { type: 'thinking', thinking: 'SECRET_CHAIN_OF_THOUGHT' },
        { type: 'text', text: '先看文件' },
        { type: 'tool-call', id: 'c1', name: 'write_file', arguments: longArgs },
      ] } } },
      toolResult(4, longTool, 'c1'),
      { type: 'assistant/message', seq: 5, data: { message: { role: 'assistant', content: [{ type: 'reasoning', text: 'HIDDEN_REASONING' }, { type: 'text', text: '做完了' }] } } },
    ]
    const out = serializeEventsForSummary(events, [2, 3, 4, 5])
    assert.ok(out.includes(`〔seq:2〕 [User] ${'完整用户问题 ' + '问'.repeat(2000)}`))
    assert.ok(out.includes('[图片]'))
    assert.ok(out.includes('〔seq:3〕 [Assistant] 先看文件'))
    assert.ok(out.includes(`[Tool call] write_file(${longArgs})`), '工具参数完整 JSON 不截断')
    assert.ok(out.includes(`〔seq:4〕 [Tool result] ${longTool}`), '默认工具输出完整不截断')
    assert.equal(out.includes('trimmed'), false)
    assert.equal(out.includes('omitted'), false)
    assert.equal(out.includes('SECRET_CHAIN_OF_THOUGHT'), false)
    assert.equal(out.includes('HIDDEN_REASONING'), false)
  })

  it('仅当单条工具输出超过 singleToolMaxChars 时按换行保留头 60% + 尾 40% 并带 kt_recall seq 提示，不劈 emoji', () => {
    // 60 行，每行含 emoji 与编号
    const lines = Array.from({ length: 60 }, (_, i) => `LINE_${String(i).padStart(3, '0')}_😀_内容内容内容内容内容`)
    const full = lines.join('\n')
    const singleToolMaxChars = 400
    const events = [toolResult(77, full, 'c77'), user(78, '用户消息即使很长也不按 singleToolMaxChars 截断' + '长'.repeat(2000))]
    const out = serializeEventsForSummary(events, [77, 78], { singleToolMaxChars })
    assert.ok(out.includes('[Tool result] '), '工具结果标签')
    const toolLineBlock = out.split('〔seq:78〕')[0]
    assert.match(toolLineBlock, /\n\.\.\.\[中间省略约 \d+ 字符，完整原文用 kt_recall 查询 seq=77\]\.\.\.\n/u)
    assert.equal(toolLineBlock.isWellFormed(), true, '不含孤立 emoji 代理项')
    assert.ok(toolLineBlock.includes('LINE_000_'), '头部保留开头')
    assert.ok(toolLineBlock.includes('LINE_059_'), '尾部保留末尾')
    assert.equal(toolLineBlock.includes('LINE_030_'), false, '中间部分被省略')
    // 头段与尾段都落在换行边界上：省略标记前后紧邻完整行边界
    const parts = toolLineBlock.split(/\n\.\.\.\[中间省略约 \d+ 字符，完整原文用 kt_recall 查询 seq=77\]\.\.\.\n/u)
    assert.equal(parts.length, 2)
    const head = parts[0].replace(/^〔seq:77〕 \[Tool result\] /u, '')
    const tail = parts[1]
    assert.ok(lines.includes(head.split('\n').at(-1)) && head.split('\n').length > 1, '头部末行是完整原始行')
    assert.ok(lines.includes(tail.split('\n')[0]) && tail.split('\n').length > 1, '尾部首行是完整原始行')
    assert.ok(head.split('\n').length + tail.split('\n').length < lines.length)

    // 用户消息不受 singleToolMaxChars 限制
    assert.ok(out.includes('长'.repeat(2000)))
  })

  it('单行无换行超限时用 Array.from 硬切不劈 emoji 且带 seq 省略标记', () => {
    const full = '😀'.repeat(1000) + 'MID_SECRET' + '😀'.repeat(1000)
    const out = serializeEventsForSummary([toolResult(9, full, 'c9')], [9], { singleToolMaxChars: 300 })
    assert.equal(out.isWellFormed(), true)
    assert.match(out, /\.\.\.\[中间省略约 \d+ 字符，完整原文用 kt_recall 查询 seq=9\]\.\.\./u)
    assert.equal(out.includes('MID_SECRET'), false)
  })
})

describe('buildCompactionPrompt 三种模式与 6 节指南', () => {
  it('指南文件主输出标题恰好是固定 6 节（含 Progress 三个子标题）', async () => {
    const guide = await readFile(new URL('../docs/compaction-guide.md', import.meta.url), 'utf8')
    const h2 = guide.split('\n').map(l => l.trim()).filter(l => l.startsWith('## '))
    assert.deepEqual(h2, SIX_HEADINGS)
    assert.ok(guide.includes('### Done') && guide.includes('### In Progress') && guide.includes('### Blocked'))
    assert.match(guide, /AGENTS\.md/u)
    assert.match(guide, /〔seq:N〕/u)
  })

  it('initial 模式：6 节模板、不写 AGENTS.md/系统规则、约束偏好只写用户软约束、Next Steps 写派发角色与工具、防串话、忽略 preservationAppendix', () => {
    const { system: sys, user: usr } = buildCompactionPrompt({
      guide: '# 自定义指南',
      transcript: '〔seq:2〕 [User] 你好',
      focus: '重点关注接口',
      preservationAppendix: 'OLD_3000_APPENDIX_MUST_NOT_APPEAR',
    })
    assert.ok(sys.startsWith('# 自定义指南'))
    for (const h of SIX_HEADINGS) assert.ok(sys.includes(h), `initial 缺少标题 ${h}`)
    for (const sub of ['### Done', '### In Progress', '### Blocked']) assert.ok(sys.includes(sub))
    assert.match(sys, /AGENTS\.md/u)
    assert.match(sys, /Constraints & Preferences/u)
    assert.match(sys, /Next Steps/u)
    assert.match(sys, /send_message|team_task|subagent/u)
    assert.match(sys, /OUTPUT REQUIREMENTS: Output ONLY the Markdown/u)
    assert.match(sys, /Do not call any tool|不调用工具/u)
    assert.match(sys, /Do not speak as a participant|不要以对话参与者/u)
    assert.equal((sys + usr).includes('OLD_3000_APPENDIX_MUST_NOT_APPEAR'), false, '不再拼机械保留附录')
    assert.ok(usr.includes('重点关注接口'))
    assert.ok(usr.includes('〔seq:2〕 [User] 你好'))
    assert.equal(usr.includes('<previous-summary>'), false)
  })

  it('update 模式：携带 <previous-summary>、增量保留/迁移 Done/更新 Next Steps 指令与 6 节结构', () => {
    const prev = '## Goal\n旧目标保持'
    const { system: sys, user: usr } = buildCompactionPrompt({
      guide: '# G', transcript: '〔seq:9〕 [User] 新进展', mode: 'update', previousSummary: prev,
    })
    assert.ok(usr.includes(`<previous-summary>\n${prev}\n</previous-summary>`))
    assert.ok(sys.includes('PRESERVE all existing information from the previous summary unless contradicted by newer facts'))
    assert.ok(sys.includes('move items from In Progress to Done when completed'))
    assert.ok(sys.includes('UPDATE Next Steps'))
    for (const h of SIX_HEADINGS) assert.ok(sys.includes(h))
    assert.ok(usr.includes('〔seq:9〕 [User] 新进展'))
  })

  it('turn-prefix 模式：固定三节与严格不推断后文指令', () => {
    const { system: sys, user: usr } = buildCompactionPrompt({
      guide: '# G', transcript: '〔seq:3〕 [Assistant] 前半段进展', mode: 'turn-prefix',
    })
    const combined = `${sys}\n${usr}`
    assert.ok(combined.includes('## Original Request'))
    assert.ok(combined.includes('## Progress So Far'))
    assert.ok(combined.includes('## Context Needed to Continue'))
    assert.ok(combined.includes('Only summarize information explicitly present above. Do not infer or recreate later messages.'))
    assert.ok(combined.includes('〔seq:3〕 [Assistant] 前半段进展'))
    assert.equal(combined.includes('## Constraints & Preferences'), false, 'turn-prefix 不混用 6 节标题')
  })
})
