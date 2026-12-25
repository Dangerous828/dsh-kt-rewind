// test/compaction.test.mjs — 压缩交接文档（指南/规划/记录/证据检索/投影折叠）纯函数测试。

import { describe, it, test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import {
  COMPACT_KEEP_TURNS,
  COMPACT_MAX_INPUT_CHARS,
  COMPACT_PREAMBLE,
  buildCompactionPrompt,
  composeCompactReplacement,
  evidenceOfEvent,
  planCompact,
  searchEvidence,
  splitTranscriptIntoChunks,
  transcriptForCompaction, buildManualCompactionLifecycleData } from '../lib/compaction.mjs'
import { isCompactMarkerEvent, isRewindMarkerEvent } from '../lib/truncation-plan.mjs'
import { applyKtRewindProjection, initKtRewindProjection } from '../lib/projection.mjs'

const EXPECTED_SIX_HEADINGS = [
  '## Goal',
  '## Constraints & Preferences',
  '## Progress',
  '## Key Decisions',
  '## Next Steps',
  '## Critical Context',
]

function guideSection(guide, heading) {
  const start = guide.indexOf(`${heading}\n`)
  assert.notEqual(start, -1, `guide missing heading: ${heading}`)
  const rest = guide.slice(start + heading.length + 1)
  const next = rest.search(/^## /mu)
  return next === -1 ? rest : rest.slice(0, next)
}

const user = (seq, text, kind = 'user') => ({
  type: 'user/message', seq,
  data: { id: `u${seq}`, role: 'user', content: [{ type: 'text', text }], source: { kind } },
})
const assistant = (seq, text, calls = []) => ({
  type: 'assistant/message', seq,
  data: { message: { id: `a${seq}`, role: 'assistant', content: [{ type: 'text', text }, ...calls.map(call => ({ type: 'tool-call', ...call }))] } },
})
const toolResult = (seq, text) => ({
  type: 'tool/result', seq,
  data: { message: { role: 'tool', content: [{ type: 'text', text }] } },
})

function fixture() {
  const events = [
    { type: 'system/message', seq: 0, data: { content: [{ type: 'text', text: 'SYS-PROMPT' }] } },
    { type: 'turn/start', seq: 1, data: { turn: 1 } },
    user(2, '第一轮目标：实现 X；不要改 Y'),
    assistant(3, '开始实现 X', [{ id: 'c1', name: 'read_file', arguments: '{"path":"src/x.ts"}' }]),
    toolResult(4, 'x.ts 内容：export const x = 1'),
    user(5, '第二轮：补充约束，版本必须 1.2.3；key sk-abcdefghijklmnop1234'),
    assistant(6, '已记录约束'),
    user(7, '第三轮：继续下一步'),
    assistant(8, '完成第三步'),
  ]
  const surface = [0, 2, 3, 4, 5, 6, 7, 8]
  return { events, surface }
}

describe('planCompact（压缩规划）', () => {
  it('保留 system 与最近 keepTurns 个真实用户轮次，压缩更早的完整区间（含工具结果组）', () => {
    const { events, surface } = fixture()
    const plan = planCompact(events, surface, { keepTurns: 2 })
    assert.equal(plan.ok, true)
    assert.equal(plan.mode, 'compact')
    assert.deepEqual(plan.shadowedSeqs, [2, 3, 4])
    assert.equal(plan.startSeq, 2)
    assert.equal(plan.endSeq, 4)
    assert.equal(plan.affected, 3)
    assert.equal(plan.keptTurns, 2)
    assert.equal(plan.totalTurns, 3)
    // 只保留最近 2 轮：第 1 轮（含其工具结果组）被完整压缩
    const keepOne = planCompact(events, surface, { keepTurns: 1 })
    assert.deepEqual(keepOne.shadowedSeqs, [2, 3, 4, 5, 6])
  })

  it('默认保留 2 轮；keepTurns=0 压缩全部真实对话但仍保留节点 0 与前导上下文', () => {
    const { events, surface } = fixture()
    assert.equal(COMPACT_KEEP_TURNS, 2)
    const all = planCompact(events, [0, 1, ...surface.slice(1)], { keepTurns: 0 })
    // 节点 1 是 turn/start，不属于 surface 节点，不会被纳入前缀；前导系统消息保留
    assert.equal(all.ok, true)
    assert.equal(all.shadowedSeqs[0], 2)
    assert.equal(all.shadowedSeqs.at(-1), 8)
    assert.equal(all.keptTurns, 0)
    // 注入的前导上下文节点保留在区间之前
    const withPreamble = planCompact([{ type: 'system/message', seq: 1, data: { content: [{ type: 'text', text: 'PREAMBLE' }] } }, ...events], [0, 1, 2, 3, 4, 5, 6, 7, 8], { keepTurns: 1 })
    assert.equal(withPreamble.ok, true)
    assert.deepEqual(withPreamble.shadowedSeqs, [2, 3, 4, 5, 6])
  })

  it('已有旧的压缩交接文档时把它一并纳入压缩范围，前导 system 保留', () => {
    const { events, surface } = fixture()
    const oldCompact = {
      type: 'user/message', seq: 1,
      surfaceOp: { op: 'replace', startSeq: 0, endSeq: 0 },
      data: { role: 'user', content: [{ type: 'text', text: '## 任务与当前目标\n旧交接文档' }], source: { kind: 'plugin:kt-rewind-compact' } },
    }
    const withOld = [events[0], oldCompact, ...events.filter(event => event.seq !== 0 && event.seq !== 1)]
    const plan = planCompact(withOld, [0, 1, ...surface.slice(1)], { keepTurns: 2 })
    assert.equal(plan.ok, true)
    assert.equal(plan.startSeq, 1)
    assert.deepEqual(plan.shadowedSeqs, [1, 2, 3, 4])
    const transcript = transcriptForCompaction(withOld, plan.shadowedSeqs)
    assert.match(transcript, /旧交接文档/u)
  })

  it('轮次不足/没有真实用户消息/非法 keep 都结构化拒绝', () => {
    const { events, surface } = fixture()
    const tooFew = planCompact(events, surface, { keepTurns: 3 })
    assert.equal(tooFew.ok, false)
    assert.equal(tooFew.error.code, 'NOTHING_TO_COMPACT')
    assert.equal(planCompact(events, surface, { keepTurns: 99 }).ok, false)
    const noUser = planCompact([events[0], assistant(1, '只有助手')], [0, 1])
    assert.equal(noUser.ok, false)
    assert.equal(noUser.error.code, 'NOTHING_TO_COMPACT')
    assert.equal(planCompact(events, surface, { keepTurns: -1 }).ok, false)
    assert.equal(planCompact(events, []).ok, false)
  })
})

describe('transcriptForCompaction / prompt / replacement', () => {
  it('提取带 seq 的记录：用户/助手/工具调用/工具结果，跳过回退分隔条，脱敏密钥', () => {
    const { events, surface } = fixture()
    const plan = planCompact(events, surface, { keepTurns: 1 })
    const text = transcriptForCompaction(events, plan.shadowedSeqs)
    assert.match(text, /### 〔seq:2〕 用户\n第一轮目标：实现 X/u)
    assert.match(text, /### 〔seq:3〕 助手\n开始实现 X\n\[调用工具 read_file\] \{"path":"src\/x\.ts"\}/u)
    assert.match(text, /### 〔seq:4〕 工具结果\nx\.ts 内容：export const x = 1/u)
    assert.match(text, /### 〔seq:5〕 用户\n第二轮：补充约束，版本必须 1\.2\.3/u)
    assert.equal(text.includes('sk-abcdefghijklmnop1234'), false)
    assert.match(text, /\[已脱敏/u)
    // 回退分隔条不进压缩输入
    const withMarker = [...events, user(9, '此前的对话已在此处回退', 'plugin:kt-rewind')]
    const text2 = transcriptForCompaction(withMarker, [2, 3, 9])
    assert.equal(text2.includes('此前的对话已在此处回退'), false)
  })

  it('transcriptForCompaction 兼容保留；buildCompactionPrompt 使用指南与重点；composeCompactReplacement 用 <compacted-summary> 包裹', () => {
    const { events, surface } = fixture()
    const plan = planCompact(events, surface, { keepTurns: 1 })
    const full = transcriptForCompaction(events, plan.shadowedSeqs)
    assert.match(full, /第一轮目标：实现 X/u)
    assert.match(full, /第二轮：补充约束/u)
    const { system, user } = buildCompactionPrompt({ guide: '# 指南\n必须保留约束', transcript: '〔seq:2〕 用户 你好', focus: '保留所有约束' })
    assert.match(system, /^# 指南/u)
    assert.match(system, /OUTPUT REQUIREMENTS: Output ONLY the Markdown/u)
    assert.match(user, /## Focus for this compaction\n保留所有约束/u)
    assert.match(user, /〔seq:2〕 用户 你好/u)
    const replacement = composeCompactReplacement('## Goal\n做 X')
    assert.equal(replacement.startsWith(COMPACT_PREAMBLE), true)
    assert.match(replacement, /kt_recall/u)
    assert.ok(replacement.includes('<compacted-summary>\n## Goal\n做 X\n</compacted-summary>'))
  })

  it('指南采用 6 节模板与清晰硬规则（不写 AGENTS.md/系统规则、精确标识符与 seq 引用、增量更新、Next Steps 派发主体）', async () => {
    const guide = await readFile(new URL('../docs/compaction-guide.md', import.meta.url), 'utf8')
    const h2Headings = guide.split('\n').map(line => line.trim()).filter(line => line.startsWith('## '))
    assert.deepEqual(h2Headings, EXPECTED_SIX_HEADINGS)

    const constraints = guideSection(guide, '## Constraints & Preferences')
    assert.match(constraints, /Only user-spoken preferences and soft constraints/u)
    assert.match(constraints, /AGENTS\.md/u)

    const nextSteps = guideSection(guide, '## Next Steps')
    assert.match(nextSteps, /send_message/u)
    assert.match(nextSteps, /team_task_create/u)
    assert.match(nextSteps, /subagent/u)
    assert.match(nextSteps, /the main agent only dispatches, coordinates, and verifies/u)
    assert.match(nextSteps, /must NOT edit code itself/u)
    assert.match(nextSteps, /Recent solo edits by the main agent/u)

    assert.match(guide, /PRESERVE all existing information from the previous summary unless contradicted by newer facts/u)
    assert.match(guide, /move items from In Progress to Done when completed/u)
    assert.match(guide, /UPDATE Next Steps/u)
    assert.match(guide, /〔seq:N〕/u)
    assert.match(guide, /kt_recall/u)
  })

  it('buildCompactionPrompt 与 composeCompactReplacement 携带 6 节分工/下一步约束与摘要包装标记', async () => {
    const guide = await readFile(new URL('../docs/compaction-guide.md', import.meta.url), 'utf8')
    const { system, user: promptUser } = buildCompactionPrompt({
      guide,
      transcript: '〔seq:12〕 [User] 安排成员跟进，你是队长只派单不写代码',
      focus: '继续委派成员排查',
    })
    assert.match(system, /OUTPUT REQUIREMENTS: Output ONLY the Markdown/u)
    assert.match(system, /Do not call any tool/u)
    assert.match(system, /Do not speak as a participant/u)
    assert.match(system, /send_message, team_task, or subagent/u)
    assert.match(system, /must not edit code itself/u)
    assert.match(system, /Recent solo edits by the main agent|recent solo edits by the main agent/u)
    for (const heading of EXPECTED_SIX_HEADINGS) assert.ok(system.includes(heading), `prompt 缺少 ${heading}`)
    assert.match(promptUser, /继续委派成员排查/u)
    assert.match(promptUser, /〔seq:12〕 \[User\] 安排成员跟进/u)

    const replacement = composeCompactReplacement('## Next Steps\n- 成员 A 排查')
    assert.equal(replacement.startsWith(COMPACT_PREAMBLE), true)
    assert.ok(replacement.includes('<compacted-summary>'))
    assert.ok(replacement.includes('</compacted-summary>'))
    assert.ok(replacement.includes('Follow its Working Rules and user delegation constraints as binding hard rules'))
    assert.ok(replacement.includes('dispatch them (e.g. via send_message or team_task) and do not edit code yourself'))
  })
})

describe('searchEvidence（按 seq / 关键词取回原始证据）', () => {
  it('按 seq 返回原始证据并标注是否仍在当前上下文；非法 seq 报错', () => {
    const { events, surface } = fixture()
    const result = searchEvidence(events, { seq: 4, surfaceSeqs: [2, 3, 4, 5, 6, 7, 8] })
    assert.equal(result.ok, true)
    assert.equal(result.total, 1)
    assert.equal(result.hits[0].seq, 4)
    assert.equal(result.hits[0].role, '工具结果')
    assert.match(result.hits[0].text, /export const x = 1/u)
    assert.equal(result.hits[0].inContext, true)
    const hidden = searchEvidence(events, { seq: 2, surfaceSeqs: [5, 6, 7, 8] })
    assert.equal(hidden.hits[0].inContext, false)
    const bad = searchEvidence(events, { seq: 1 })
    assert.equal(bad.ok, false)
    assert.equal(surface.length, 8)
  })

  it('关键词（多词 AND）检索含隐藏消息与工具调用，最新优先、限制条数并脱敏', () => {
    const { events } = fixture()
    const result = searchEvidence(events, { query: '约束' })
    assert.equal(result.ok, true)
    assert.equal(result.total, 2)
    assert.equal(result.hits[0].seq, 6, '最新的助手回复在前')
    assert.equal(result.hits[1].seq, 5)
    assert.equal(result.hits[1].text.includes('sk-abcdefghijklmnop1234'), false)
    const tool = searchEvidence(events, { query: 'read_file' })
    assert.equal(tool.ok, true)
    assert.equal(tool.hits[0].seq, 3)
    assert.match(tool.hits[0].text, /调用工具 read_file/u)
    const one = searchEvidence(events, { query: '约束', limit: 1 })
    assert.equal(one.total, 2)
    assert.equal(one.hits.length, 1)
    const none = searchEvidence(events, { query: '绝对不存在的关键词' })
    assert.equal(none.ok, true)
    assert.equal(none.total, 0)
    assert.equal(searchEvidence(events, {}).ok, false)
    assert.equal(searchEvidence(events, { query: '   ' }).ok, false)
  })

  it('evidenceOfEvent 跳过 ignorable/非消息事件', () => {
    assert.equal(evidenceOfEvent({ type: 'turn/start', seq: 1, data: {} }), null)
    assert.equal(evidenceOfEvent({ type: 'user/message', seq: 2, ignorable: true, data: { content: [{ type: 'text', text: 'x' }] } }), null)
    assert.equal(evidenceOfEvent({ type: 'user/message', seq: 3, data: { content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } } }).role, '用户')
  })
})

describe('投影折叠：压缩替换事件与回退标记都产生 hidden 区间', () => {
  it('isCompactMarkerEvent / isRewindMarkerEvent 与 applyKtRewindProjection', () => {
    const compact = {
      type: 'user/message', seq: 12,
      surfaceOp: { op: 'replace', startSeq: 2, endSeq: 6 },
      data: { role: 'user', content: [{ type: 'text', text: '交接文档' }], source: { kind: 'plugin:kt-rewind-compact' } },
    }
    const rewind = {
      type: 'user/message', seq: 20,
      surfaceOp: { op: 'replace', startSeq: 8, endSeq: 9 },
      data: { role: 'user', content: [{ type: 'text', text: '已回退' }], source: { kind: 'plugin:kt-rewind' } },
    }
    assert.equal(isCompactMarkerEvent(compact), true)
    assert.equal(isRewindMarkerEvent(compact), false)
    assert.equal(isCompactMarkerEvent(rewind), false)
    assert.equal(isRewindMarkerEvent(rewind), true)
    assert.equal(isCompactMarkerEvent({ ...compact, surfaceOp: 'append' }), false)
    const state = applyKtRewindProjection(applyKtRewindProjection(initKtRewindProjection(), compact), rewind)
    assert.deepEqual(state.hidden, [
      { startSeq: 2, endSeq: 6, markerSeq: 12 },
      { startSeq: 8, endSeq: 9, markerSeq: 20 },
    ])
  })
})

test('searchEvidence 按 seq 支持 offset/maxChars 分页取回被清理的长工具输出', () => {
  const text = Array.from({ length: 3000 }, (_, i) => String.fromCharCode(0x4e00 + (i % 200))).join('')
  const events = [{ seq: 8, type: 'tool/result', data: { message: { role: 'tool', content: [{ type: 'text', text }] } } }]
  const page1 = searchEvidence(events, { seq: 8, maxChars: 1000 })
  const page2 = searchEvidence(events, { seq: 8, offset: 1000, maxChars: 1000 })
  const page3 = searchEvidence(events, { seq: 8, offset: 2000, maxChars: 1000 })
  assert.equal(page1.ok, true)
  assert.equal(page1.hits[0].text.length, 1001, '前 1000 字 + 截断省略号')
  assert.equal(page2.hits[0].text.startsWith('…'), true)
  assert.equal(page3.hits[0].text.endsWith('…'), false, '最后一页末尾无省略号')
  assert.equal(page1.hits[0].text.slice(0, -1) + page2.hits[0].text.slice(1, -1) + page3.hits[0].text.slice(1), text)
})

describe('审计回归：脱敏匹配、emoji 片段与 nativeCompact 守卫', () => {
  it('关键词在脱敏后的文本上匹配：密钥本身不能作为检索探针', () => {
    const secret = 'sk-abcdefghijklmnop1234'
    const events = [
      { seq: 1, type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text: `配置里的密钥是 ${secret}，请勿泄露` }] } } },
    ]
    const bySecret = searchEvidence(events, { query: secret })
    assert.equal(bySecret.ok, true)
    assert.equal(bySecret.total, 0, '脱敏后密钥串不再可匹配')
    const byWord = searchEvidence(events, { query: '密钥' })
    assert.equal(byWord.ok, true)
    assert.equal(byWord.total, 1)
    assert.equal(byWord.hits[0].text.includes(secret), false)
  })

  it('关键词片段按 Unicode 码点计算：emoji/非 BMP 不切坏代理对，头尾省略号正确', () => {
    const events = [
      { seq: 1, type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text: `${'😀'.repeat(20)}NEEDLE${'😀'.repeat(20)}` }] } } },
    ]
    const result = searchEvidence(events, { query: 'NEEDLE', maxChars: 10 })
    assert.equal(result.ok, true)
    const hit = result.hits[0].text
    assert.equal(hit.isWellFormed(), true, '不含孤立代理项')
    assert.equal(Array.from(hit).length, 12, '10 个码点 + 头尾省略号')
    assert.equal(hit.startsWith('…'), true)
    assert.equal(hit.endsWith('…'), true)
    assert.equal(hit.includes('NEEDLE'), true)

    // 命中在开头：无前缀省略号；命中在结尾：无后缀省略号
    const head = searchEvidence([{ seq: 1, type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text: `NEEDLE${'😀'.repeat(20)}` }] } } }], { query: 'needle', maxChars: 10 })
    assert.equal(head.hits[0].text.startsWith('…'), false)
    assert.equal(head.hits[0].text.endsWith('…'), true)
    assert.equal(head.hits[0].text.isWellFormed(), true)
    const tail = searchEvidence([{ seq: 1, type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text: `${'😀'.repeat(20)}NEEDLE` }] } } }], { query: 'needle', maxChars: 10 })
    assert.equal(tail.hits[0].text.endsWith('…'), false)
    assert.equal(tail.hits[0].text.isWellFormed(), true)
  })

  it('planCompact 只把 surfaceOp=replace 的原生 compact-checkpoint 纳入压缩范围', () => {
    const events = [
      { seq: 1, type: 'system/message', data: { message: { role: 'system', content: [{ type: 'text', text: 'sys' }] } } },
      { seq: 2, type: 'user/message', surfaceOp: { op: 'append' }, data: { source: { kind: 'compact-checkpoint' }, content: [{ type: 'text', text: 'native summary' }] } },
      { seq: 3, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'u1' }] } },
      { seq: 4, type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text: 'a1' }] } } },
      { seq: 5, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'u2' }] } },
      { seq: 6, type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text: 'a2' }] } } },
    ]
    const surface = [1, 2, 3, 4, 5, 6]
    const appendPlan = planCompact(events, surface, { keepTurns: 1 })
    assert.equal(appendPlan.ok, true)
    assert.equal(appendPlan.startIndex, 2)
    assert.equal(appendPlan.startSeq, 3)

    const replaced = events.map(event => event.seq === 2 ? { ...event, surfaceOp: { op: 'replace', startSeq: 1, endSeq: 1 } } : event)
    const replacePlan = planCompact(replaced, surface, { keepTurns: 1 })
    assert.equal(replacePlan.ok, true)
    assert.equal(replacePlan.startIndex, 1)
    assert.equal(replacePlan.startSeq, 2)
  })
})

describe('splitTranscriptIntoChunks（超长记录无损分段）', () => {
  it('短文本单段原样返回，空文本返回空数组', () => {
    assert.deepEqual(splitTranscriptIntoChunks('短文本', 60000), ['短文本'])
    assert.deepEqual(splitTranscriptIntoChunks('', 60000), [])
  })

  it('多行中文与 emoji 超预算分段后每段不超预算且拼接完全等于原文', () => {
    const line = '这是第行包含中文与 emoji 🚀🎯 的内容片段\n'
    const text = line.repeat(6000) // 远超 60000 字符，含多字节 emoji
    const chunks = splitTranscriptIntoChunks(text, COMPACT_MAX_INPUT_CHARS)
    assert.ok(chunks.length > 1)
    for (const chunk of chunks) {
      assert.ok(Array.from(chunk).length <= COMPACT_MAX_INPUT_CHARS, `段长 ${Array.from(chunk).length} 超预算`)
      assert.ok(chunk.endsWith('\n'), '多行文本在换行边界断开')
    }
    assert.equal(chunks.join(''), text)
  })

  it('单行无换行超长文本硬切后拼接无损', () => {
    const text = '😀'.repeat(30000) + 'TAIL_END_MARKER' // 单行长串含代理对
    const chunks = splitTranscriptIntoChunks(text, 10000)
    assert.equal(chunks.length, 4)
    for (const chunk of chunks) assert.ok(Array.from(chunk).length <= 10000)
    assert.equal(chunks.join(''), text)
    assert.ok(chunks.at(-1).endsWith('TAIL_END_MARKER'))
  })
})


test('buildManualCompactionLifecycleData 生成官方 start/summary/end 数据（idle turn:null、区间字段完整）', () => {
  const plan = { startSeq: 5, endSeq: 12, shadowedSeqs: [5, 6, 7] }
  assert.deepEqual(buildManualCompactionLifecycleData({ phase: 'start', compactionId: 'c1' }), { compactionId: 'c1', turn: null })
  const sum = buildManualCompactionLifecycleData({ phase: 'summary', compactionId: 'c1', plan, summaryText: '摘要正文', provider: 'p', model: 'm', tokenCount: 100 })
  assert.equal(sum.compactionId, 'c1')
  assert.deepEqual(sum.shadowedRange, { start: 5, end: 12 })
  assert.deepEqual(sum.shadowedSeqs, [5, 6, 7])
  assert.equal(sum.summary[0].text, '摘要正文')
  assert.equal(sum.provider, 'p')
  assert.deepEqual(buildManualCompactionLifecycleData({ phase: 'end', compactionId: 'c1' }), { compactionId: 'c1', turn: null })
  assert.equal(buildManualCompactionLifecycleData({ phase: 'end', compactionId: 'c1', error: 'x' }).error, 'x')
})
