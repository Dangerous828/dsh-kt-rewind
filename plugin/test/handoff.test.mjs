// test/handoff.test.mjs — lib/handoff.mjs 纯函数。

import { describe, it, test } from 'node:test'
import assert from 'node:assert/strict'
import {
  currentSurfaceSeqs,
  HANDOFF_DEFAULT_MAX_BYTES,
  buildFallbackHandoff,
  buildHandoffSummaryPrompt,
  checkHandoffSourceHeader,
  clampUtf8Bytes,
  composeHandoffFirstMessage,
  composeHandoffTitle,
  normalizeRequestedTitle,
  redactSecrets,
  transcriptFromEvents,
  truncateChars,
} from '../lib/handoff.mjs'

const user = (text, seq = 1, source = 'user', surfaceOp = 'append') => ({
  type: 'user/message', seq, time: 1000 + seq,
  data: { id: 'u' + seq, role: 'user', content: [{ type: 'text', text }], source: { kind: source } },
  surfaceOp,
})
const assistant = (text, seq = 2, extra = []) => ({
  type: 'assistant/message', seq, time: 1000 + seq,
  data: { turn: 1, step: 1, message: { id: 'a' + seq, role: 'assistant', content: [{ type: 'text', text }, ...extra], source: { kind: 'model' } }, stream: [] },
  surfaceOp: 'append',
})

describe('transcriptFromEvents', () => {
  it('只取真实用户消息与助手文本，跳过注入/标记/忽略记录与工具块', () => {
    const events = [
      { type: 'turn/start', seq: 0, data: {} },
      user('你是运行时注入', 1, 'runtime-context'),
      user('用户第一条', 2),
      assistant('助手第一条', 3, [{ type: 'tool-call', id: 'call-1', name: 'bash', arguments: '{}' }]),
      { type: 'tool/result', seq: 4, data: { message: { role: 'tool', content: [{ type: 'text', text: '工具输出' }] } } },
      { type: 'user/message', seq: 5, data: { id: 'm5', role: 'user', content: [{ type: 'text', text: '已回退' }], source: { kind: 'plugin:kt-rewind' } }, surfaceOp: { op: 'replace', startSeq: 1, endSeq: 2 } },
      { type: 'plugin:kt-rewind/handoff', seq: 6, ignorable: true, data: { to: 'session-new' } },
      user('用户第二条', 7),
      assistant('', 8, [{ type: 'tool-call', id: 'call-2', name: 'read' }]),
    ]
    const transcript = transcriptFromEvents(events)
    assert.match(transcript, /用户：用户第一条/u)
    assert.match(transcript, /助手：助手第一条\n（调用工具 bash）/u)
    assert.match(transcript, /用户：用户第二条/u)
    assert.equal(transcript.includes('运行时注入'), false)
    assert.equal(transcript.includes('已回退'), false)
    assert.equal(transcript.includes('工具输出'), false)
    assert.equal(transcript.includes('用户：') && transcript.includes('session-new'), false)
  })

  it('空会话返回空串；超长时保留最近的尾部并标注省略', () => {
    assert.equal(transcriptFromEvents([]), '')
    assert.equal(transcriptFromEvents([user('', 1)]), '')
    const events = [user('A'.repeat(50), 1), user('B'.repeat(50), 2)]
    const trimmed = transcriptFromEvents(events, { maxChars: 40 })
    assert.match(trimmed, /^（更早的对话已省略）/u)
    assert.equal(trimmed.includes('BBBB'), true)
    assert.equal(trimmed.length < 80, true)
  })
})

describe('redactSecrets / clampUtf8Bytes', () => {
  it('脱敏常见密钥、Bearer、口令与私钥块', () => {
    const src = 'key sk-abcdefghijklmnop1234 password=hunter2 Authorization: Bearer abcdefghijklmnop API_KEY=12345678-----BEGIN RSA PRIVATE KEY-----\nsecret-----END RSA PRIVATE KEY-----'
    const out = redactSecrets(src)
    assert.equal(out.includes('sk-abcdefghijklmnop1234'), false)
    assert.equal(out.includes('hunter2'), false)
    assert.equal(out.includes('abcdefghijklmnop'), false)
    assert.equal(out.includes('12345678'), false)
    assert.equal(out.includes('secret'), false)
    assert.match(out, /\[已脱敏/u)
    const personal = redactSecrets('联系 alice@example.com 或手机 13812345678')
    assert.equal(personal.includes('alice@example.com'), false)
    assert.equal(personal.includes('13812345678'), false)
    assert.match(personal, /\[已脱敏：邮箱\]/u)
    assert.match(personal, /\[已脱敏：手机号\]/u)
  })

  it('clampUtf8Bytes 不超过字节上限、保持多字节字符完整并带截断标记', () => {
    const src = '你好世界'.repeat(50)
    const clamped = clampUtf8Bytes(src, 300)
    assert.equal(clamped.truncated, true)
    assert.equal(new TextEncoder().encode(clamped.text).length <= 300, true)
    assert.match(clamped.text, /已截断/u)
    assert.equal(clamped.text.includes('\uFFFD'), false)
    const short = clampUtf8Bytes('短文本', 60)
    assert.deepEqual(short, { text: '短文本', truncated: false })
    assert.equal(truncateChars('abcdef', 4), 'abc…')
  })

  it('截断提示可追溯：写明上限字节数与来源会话 ID', () => {
    const clamped = clampUtf8Bytes('你好世界'.repeat(4000), 4096, { sourceSessionId: 'session-trace-42' })
    assert.equal(clamped.truncated, true)
    assert.equal(new TextEncoder().encode(clamped.text).length <= 4096, true)
    assert.match(clamped.text, /交接正文超过 4096 字节上限，已截断/u)
    assert.match(clamped.text, /原文见来源会话 session-trace-42）/u)
    assert.match(clamped.text, /来源会话 session-trace-42）$/u, '提示落在文本末尾')
    assert.equal(clamped.text.includes('\uFFFD'), false)
  })

  it('没有来源会话 ID 时提示退化为不含 ID 的版本', () => {
    const clamped = clampUtf8Bytes('字'.repeat(2000), 512)
    assert.equal(clamped.truncated, true)
    assert.equal(new TextEncoder().encode(clamped.text).length <= 512, true)
    assert.match(clamped.text, /交接正文超过 512 字节上限，已截断）/u)
    assert.equal(clamped.text.includes('来源会话'), false)
  })

  it('未超限时不加任何截断提示', () => {
    assert.deepEqual(
      clampUtf8Bytes('正常长度', 4096, { sourceSessionId: 'session-trace-42' }),
      { text: '正常长度', truncated: false },
    )
  })

  it('上限小于提示文案字节时不加提示（保持原有边界行为）', () => {
    const clamped = clampUtf8Bytes('字'.repeat(100), 10, { sourceSessionId: 'session-trace-42' })
    assert.equal(clamped.truncated, true)
    assert.equal(new TextEncoder().encode(clamped.text).length <= 10, true)
    assert.equal(clamped.text.includes('截断'), false)
    assert.equal(clamped.text.includes('来源会话'), false)
  })
})

describe('prompt / fallback / first message / title', () => {
  it('摘要提示词包含规范小节、原标题、重点与对话记录', () => {
    const { system, user: prompt } = buildHandoffSummaryPrompt({ title: '原标题', transcript: '用户：hi', focus: '继续写测试' })
    for (const heading of ['## 目标', '## 当前状态', '## 已决事项', '## 关键文件与资料', '## 下一步', '## 建议技能']) {
      assert.ok(system.includes(heading), heading)
    }
    assert.match(prompt, /原标题：原标题/u)
    assert.match(prompt, /下一段对话的重点：继续写测试/u)
    assert.match(prompt, /对话记录：\n用户：hi/u)
  })

  it('降级节选包含降级说明、原标题、重点与记录尾部', () => {
    const fallback = buildFallbackHandoff({ title: 'T', transcript: 'X'.repeat(100) + 'END', focus: 'F', maxChars: 20 })
    assert.match(fallback, /自动摘要不可用/u)
    assert.match(fallback, /原标题：T/u)
    assert.match(fallback, /下一段对话的重点：F/u)
    assert.match(fallback, /END/u)
    assert.equal(fallback.includes('X'.repeat(100)), false)
  })

  it('首条消息：交接 + 下一步任务；仅 task 也可；超长截断；脱敏', () => {
    const full = composeHandoffFirstMessage({ handoff: '## 目标\n完成功能', task: '继续跑测试', maxBytes: 4096 })
    assert.equal(full.truncated, false)
    assert.equal(full.text, '## 交接\n\n## 目标\n完成功能\n\n## 下一步任务\n\n继续跑测试')
    const taskOnly = composeHandoffFirstMessage({ task: '只给任务' })
    assert.equal(taskOnly.text, '## 下一步任务\n\n只给任务')
    const withSource = composeHandoffFirstMessage({ handoff: '## 目标\n完成功能', task: '继续跑测试', sourceSessionId: 'session-abc', maxBytes: 4096 })
    assert.equal(withSource.text, '## 交接\n\n来源会话 ID：session-abc\n\n## 目标\n完成功能\n\n## 下一步任务\n\n继续跑测试')
    const taskWithSource = composeHandoffFirstMessage({ task: '只给任务', sourceSessionId: 'session-xyz' })
    assert.equal(taskWithSource.text, '## 交接\n\n来源会话 ID：session-xyz\n\n## 下一步任务\n\n只给任务')
    const longWithSource = composeHandoffFirstMessage({ handoff: '字'.repeat(8000), sourceSessionId: 'session-keep-id', maxBytes: HANDOFF_DEFAULT_MAX_BYTES })
    assert.equal(longWithSource.truncated, true)
    assert.match(longWithSource.text, /^## 交接\n\n来源会话 ID：session-keep-id\n\n/u, '截断时来源会话 ID 仍保留在开头')
    assert.match(longWithSource.text, /交接正文超过 16384 字节上限，已截断；原文见来源会话 session-keep-id）$/u, '截断提示写明上限与来源会话 ID')
    assert.equal(composeHandoffFirstMessage({ handoff: '  ', task: '' }).text, '')
    const secret = composeHandoffFirstMessage({ handoff: '密码 password=supersecret 结束', maxBytes: 4096 })
    assert.equal(secret.text.includes('supersecret'), false)
    const long = composeHandoffFirstMessage({ handoff: '字'.repeat(8000), maxBytes: HANDOFF_DEFAULT_MAX_BYTES })
    assert.equal(long.truncated, true)
    assert.equal(new TextEncoder().encode(long.text).length <= HANDOFF_DEFAULT_MAX_BYTES, true)
  })

  it('标题：交接 · 原标题；原标题空用时间；超长截断；工具传入标题规范化', () => {
    const now = Date.UTC(2026, 11, 22, 1, 2)
    assert.equal(composeHandoffTitle('老对话', now), '交接 · 老对话')
    assert.equal(composeHandoffTitle('   ', now), '交接 · 2026-12-22 01:02')
    assert.equal(composeHandoffTitle('x'.repeat(300), now).length, 120)
    assert.equal(normalizeRequestedTitle('  新标题  '), '新标题')
    assert.equal(normalizeRequestedTitle('   '), undefined)
    assert.equal(normalizeRequestedTitle(42), undefined)
  })

  it('来源限制：子代理/侧边会话拒绝，普通会话允许', () => {
    assert.equal(checkHandoffSourceHeader({}).ok, true)
    assert.equal(checkHandoffSourceHeader({ origin: 'side' }).ok, false)
    assert.equal(checkHandoffSourceHeader({ origin: 'subagent' }).ok, false)
  })
})

test('currentSurfaceSeqs + surfaceSeqs 过滤：被回退/删除隐藏的消息不进入交接摘要', () => {
  const events = [
    { type: 'user/message', seq: 1, surfaceOp: 'append', data: { role: 'user', content: [{ type: 'text', text: '被删掉的内容' }], source: { kind: 'user' } } },
    { type: 'assistant/message', seq: 2, surfaceOp: 'append', data: { message: { content: [{ type: 'text', text: '被删掉的回复' }] } } },
    { type: 'user/message', seq: 3, surfaceOp: 'append', data: { role: 'user', content: [{ type: 'text', text: '保留的问题' }], source: { kind: 'user' } } },
    { type: 'user/message', seq: 4, surfaceOp: { op: 'replace', startSeq: 1, endSeq: 2 }, data: { role: 'user', content: [{ type: 'text', text: '已回退' }], source: { kind: 'plugin:kt-rewind' } } },
  ]
  const surfaceSeqs = currentSurfaceSeqs(events)
  assert.deepEqual(surfaceSeqs, [4, 3])
  const transcript = transcriptFromEvents(events, { surfaceSeqs })
  assert.equal(transcript.includes('保留的问题'), true)
  assert.equal(transcript.includes('被删掉的内容'), false)
  assert.equal(transcript.includes('已回退'), false)
})
