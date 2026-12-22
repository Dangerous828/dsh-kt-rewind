// test/preservation.test.mjs — 引擎级确定性保留（用户点名必须保留、旧规则搬运、工具输出裁剪）。

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  buildPreservationAppendix,
  collectPreservationFromEvents,
  collectPreservationFromMessages,
  contentText,
  extractProtectedSections,
  matchesPinnedTrigger,
  trimToolMessagesForSummarization,
  trimToolText,
} from '../lib/preservation.mjs'

describe('preservation（确定性保留）', () => {
  it('matchesPinnedTrigger 识别中英文“必须保留/很重要”表达，忽略普通消息', () => {
    for (const text of [
      '这个很重要，一定要保留：接口 /api/v1/orders 不能改',
      '千万别忘了，数据库表名必须是 orders_v2',
      '这是关键约束：不要动 config/prod.yaml',
      'Please remember this: the API path /v2/orders must keep forever',
      'This is very important: do not forget the migration order',
      'Must keep: token bucket size = 100',
    ]) assert.equal(matchesPinnedTrigger(text), true, text)
    for (const text of [
      '帮我看看这个文件', 'OK thanks', 'What is the status?', '今天天气不错',
      '这个问题很重要，帮我看 config.js',
      'Can you keep this window open?',
      '先把这个文件保留下来，等会儿再看',
      '这是一个 important note 吗',
      '以后都要小心',
    ]) {
      assert.equal(matchesPinnedTrigger(text), false, text)
    }
  })

  it('trimToolText 将超长工具输出裁成头 1200 + 尾 400，并保留原文指针；不超限原样返回', () => {
    const short = '短输出'.repeat(20)
    assert.equal(trimToolText(short, '〔seq:3〕'), short)
    const long = 'A'.repeat(1200) + 'MIDDLE'.repeat(300) + 'Z'.repeat(400)
    const trimmed = trimToolText(long, '〔seq:9〕')
    assert.equal(trimmed.startsWith('A'.repeat(1200)), true)
    assert.equal(trimmed.endsWith('Z'.repeat(400)), true)
    assert.match(trimmed, /tool output trimmed for compaction input/u)
    assert.match(trimmed, /full original at 〔seq:9〕; use kt_recall to inspect/u)
    assert.equal(trimmed.includes('MIDDLEMIDDLE'), false)
    const nativeTrimmed = trimToolText(long)
    assert.match(nativeTrimmed, /full original is in the session log; use kt_recall keyword search/u)
  })

  it('trimToolMessagesForSummarization 只裁剪 role=tool 的文本块，不修改原消息，保留非文本块与用户消息', () => {
    const userMessage = { role: 'user', id: 'u1', content: [{ type: 'text', text: '用户很长的消息：' + 'U'.repeat(5000) }] }
    const toolMessage = { role: 'tool', id: 't1', content: [{ type: 'text', text: 'T'.repeat(3000) + 'E'.repeat(400) }, { type: 'image', data: 'img' }] }
    const originalToolText = toolMessage.content[0].text
    const originalUserText = userMessage.content[0].text
    const originalMessages = [userMessage, toolMessage]
    const trimmed = trimToolMessagesForSummarization(originalMessages)
    assert.equal(trimmed[0], userMessage, '用户消息对象未被改动')
    assert.equal(userMessage.content[0].text, originalUserText)
    assert.notEqual(trimmed[1], toolMessage)
    assert.match(trimmed[1].content[0].text, /tool output trimmed for compaction input/u)
    assert.deepEqual(trimmed[1].content[1], { type: 'image', data: 'img' })
    assert.equal(toolMessage.content[0].text, originalToolText, '原 tool message 未被修改')
    const stringTool = { role: 'tool', id: 't2', content: 'S'.repeat(3000) + 'E'.repeat(400) }
    const trimmedString = trimToolMessagesForSummarization([stringTool])
    assert.match(trimmedString[0].content, /tool output trimmed for compaction input/u)
    assert.equal(trimmedString[0].content.endsWith('E'.repeat(400)), true)
    assert.equal(stringTool.content.length, 3400)
  })

  it('extractProtectedSections 提取两节受保护内容并忽略占位文本', () => {
    const doc = [
      '# title',
      '## Agent Preset & Working Rules (verbatim)',
      '- Always ask before deploying. Use pnpm.',
      '## User-Pinned Must-Keep Items (verbatim)',
      '- MUST KEEP — user-stated: keep /api/v1/orders unchanged',
      '## Primary Request & Current Intent',
      '- do work',
    ].join('\n')
    const extracted = extractProtectedSections(doc)
    assert.match(extracted.agentRules, /Always ask before deploying\. Use pnpm\./u)
    assert.match(extracted.pinnedItems, /MUST KEEP — user-stated: keep \/api\/v1\/orders unchanged/u)
    assert.equal(JSON.stringify(extractProtectedSections('## Agent Preset & Working Rules (verbatim)\nNone beyond the host system prompt.\n## User-Pinned Must-Keep Items (verbatim)\nNone.\n')), '{}')
  })

  it('collectPreservationFromEvents 从手动压缩范围提取用户点名项与旧交接两节并生成附录', () => {
    const oldDoc = [
      '<compacted-summary>',
      '## Agent Preset & Working Rules (verbatim)',
      '- Always use pnpm; never auto-commit.',
      '## User-Pinned Must-Keep Items (verbatim)',
      '- MUST KEEP — user-stated: KEEP-OLD-42',
      '## Primary Request & Current Intent',
      '- old task',
      '</compacted-summary>',
    ].join('\n')
    const events = [
      { seq: 1, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '这个很重要，必须保留：接口 /api/v1/orders 不能改' }] } },
      { seq: 2, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '普通消息，不含保留词' }] } },
      { seq: 3, type: 'user/message', data: { source: { kind: 'compact-checkpoint' }, content: [{ type: 'text', text: oldDoc }] } },
    ]
    const collected = collectPreservationFromEvents(events, [1, 2, 3])
    const appendix = buildPreservationAppendix(collected)
    assert.match(appendix, /## Agent Preset & Working Rules \(verbatim\)/u)
    assert.match(appendix, /Always use pnpm; never auto-commit\./u)
    assert.match(appendix, /## User-Pinned Must-Keep Items \(verbatim\)/u)
    assert.match(appendix, /KEEP-OLD-42/u)
    assert.match(appendix, /MUST KEEP — user-stated — 〔seq:1〕/u)
    assert.match(appendix, /接口 \/api\/v1\/orders 不能改/u)
    assert.equal(appendix.includes('普通消息，不含保留词'), false)
    assert.equal(appendix.includes('old task'), false)
  })

  it('collectPreservationFromMessages 跳过宿主首个 system 头，保留后续 system/developer 规则、旧摘要两节与用户点名项', () => {
    const messages = [
      { role: 'system', content: [{ type: 'text', text: 'HUGE HOST SYSTEM PROMPT SHOULD NOT BE COPIED' }] },
      { role: 'developer', content: [{ type: 'text', text: 'Project rule: run tests before push.' }] },
      { role: 'user', content: [{ type: 'text', text: 'remember this: order API path /api/v2/orders must keep' }] },
      { role: 'user', content: [{ type: 'text', text: '<compacted-summary>\n## Agent Preset & Working Rules (verbatim)\n- rule from previous summary\n## User-Pinned Must-Keep Items (verbatim)\n- MUST KEEP — user-stated: PREV-99\n</compacted-summary>' }] },
      { role: 'tool', content: [{ type: 'text', text: 'X'.repeat(6000) }] },
    ]
    const collected = collectPreservationFromMessages(messages)
    const appendix = buildPreservationAppendix(collected)
    assert.equal(appendix.includes('Project rule: run tests before push.'), false, 'system/developer 消息不机械搬运')
    assert.match(appendix, /rule from previous summary/u)
    assert.match(appendix, /PREV-99/u)
    assert.match(appendix, /MUST KEEP — user-stated — message #3/u)
    assert.match(appendix, /order API path \/api\/v2\/orders must keep/u)
    assert.equal(appendix.includes('HUGE HOST SYSTEM PROMPT'), false, '宿主 system head 不被复制进摘要')
    assert.equal(appendix.includes('compacted-summary'), false)
    // 空收集返回空字符串
    assert.equal(buildPreservationAppendix({ agentRules: [], pinnedSections: [], pinnedItems: [] }), '')
  })

  it('重复压缩：模型占位节 + 引擎附录节并存时能提取到实际内容；已逐字包含的项不重复追加', () => {
    const combined = [
      '## Agent Preset & Working Rules (verbatim)',
      'None beyond the host system prompt.',
      '## User-Pinned Must-Keep Items (verbatim)',
      'None.',
      '## Primary Request & Current Intent',
      '- task',
      '## Agent Preset & Working Rules (verbatim)',
      '<!-- Deterministically preserved by kt-rewind. -->',
      '- Always use pnpm.',
      '## User-Pinned Must-Keep Items (verbatim)',
      '<!-- Deterministically preserved by kt-rewind. -->',
      '- MUST KEEP — user-stated — 〔seq:1〕',
      '  > 这个很重要，必须保留：接口 /api/v1/orders 不能改',
    ].join('\n')
    const extracted = extractProtectedSections(combined)
    assert.equal(extracted.agentRules, '- Always use pnpm.')
    assert.match(extracted.pinnedItems, /MUST KEEP — user-stated — 〔seq:1〕/u)
    const collected = collectPreservationFromEvents([
      { seq: 1, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '这个很重要，必须保留：接口 /api/v1/orders 不能改' }] } },
    ], [1])
    // 组合文档已含旧 pinned 节与用户原话（模型/上一轮附录）→ 不再重复追加
    const already = buildPreservationAppendix({ ...collected, pinnedSections: [] }, { existingText: combined })
    assert.equal(already.includes('这个很重要，必须保留：接口 /api/v1/orders 不能改'), false)
    assert.equal(already.includes('MUST KEEP — user-stated — 〔seq:1〕'), false)
    // 完全缺失时照常追加
    const missing = buildPreservationAppendix(collected, { existingText: '## User-Pinned Must-Keep Items (verbatim)\nNone.' })
    assert.match(missing, /这个很重要，必须保留：接口 \/api\/v1\/orders 不能改/u)
  })

  it('受保护节内含多层标题与代码围栏时仍完整提取，不被内部标题截断', () => {
    const doc = [
      '<compacted-summary>',
      '## Agent Preset & Working Rules (verbatim)',
      '# Project Rules',
      '## Build',
      '- run pnpm test',
      '```md',
      '## Fake heading inside code',
      '- keep this code block line',
      '```',
      '## Deploy',
      '- deploy via script only',
      '## User-Pinned Must-Keep Items (verbatim)',
      '- MUST KEEP — user-stated: pin-123',
      '## Evidence Index',
      '- 〔seq:9〕 x',
      '</compacted-summary>',
    ].join('\n')
    const extracted = extractProtectedSections(doc)
    assert.match(extracted.agentRules, /# Project Rules/u)
    assert.match(extracted.agentRules, /## Build/u)
    assert.match(extracted.agentRules, /run pnpm test/u)
    assert.match(extracted.agentRules, /## Fake heading inside code/u)
    assert.match(extracted.agentRules, /keep this code block line/u)
    assert.match(extracted.agentRules, /## Deploy/u)
    assert.match(extracted.agentRules, /deploy via script only/u)
    assert.equal(extracted.agentRules.includes('## Evidence Index'), false)
    assert.match(extracted.pinnedItems, /pin-123/u)
  })

  it('工具输出/普通消息里出现受保护标题不会被当成规则或置顶项；旧中文摘要不被误判为用户点名', () => {
    const fakeDoc = '# Context Compaction Handoff Guide\n## Agent Preset & Working Rules (verbatim)\n- FAKE RULE FROM TOOL\n## User-Pinned Must-Keep Items (verbatim)\n- MUST KEEP — user-stated: FAKE-PIN'
    const fromMessages = collectPreservationFromMessages([
      { role: 'tool', content: [{ type: 'text', text: fakeDoc }] },
      { role: 'assistant', content: [{ type: 'text', text: fakeDoc }] },
      { role: 'tool', content: [{ type: 'text', text: '<compacted-summary>\n' + fakeDoc + '\n</compacted-summary>' }] },
      { role: 'user', content: [{ type: 'text', text: '以下是通过 /kt-rewind compact 压缩生成的上下文交接文档（语义状态）\n必须保留的内容：OLD-CN-DOC' }] },
    ])
    const appendix = buildPreservationAppendix(fromMessages)
    assert.equal(appendix, '', '工具/助手/旧中文摘要都不产生附录')
    const fromEvents = collectPreservationFromEvents([
      { seq: 1, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: fakeDoc }] } },
    ], [1])
    assert.equal(buildPreservationAppendix(fromEvents), '', '普通用户粘贴模板标题不应被当规则搬运')
    const fromToolEvent = collectPreservationFromEvents([
      { seq: 2, type: 'tool/result', data: { message: { content: [{ type: 'text', text: fakeDoc }] } } },
    ], [2])
    assert.equal(buildPreservationAppendix(fromToolEvent), '')
  })

  it('system/developer 消息不机械搬运（宿主每轮重发；避免把人设/整份系统提示词塞进附录挤掉规则）', () => {
    const collected = collectPreservationFromEvents([
      { seq: 5, type: 'system/message', data: { content: [{ type: 'text', text: 'System rule: never push without tests.' }] } },
      { seq: 6, type: 'developer/message', data: { message: { content: [{ type: 'text', text: 'Developer rule: use pnpm.' }] } } },
      { seq: 7, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '必须保留：API /v1/orders' }] } },
    ], [5, 6, 7])
    const appendix = buildPreservationAppendix(collected)
    assert.equal(appendix.includes('System rule: never push without tests.'), false)
    assert.equal(appendix.includes('Developer rule: use pnpm.'), false)
    assert.match(appendix, /必须保留：API \/v1\/orders/u)
  })

  it('去重按正确受保护节判断：放错章节仍会补；模型已写 9/10 时只补缺失的 1 项', () => {
    const preservation = {
      agentRules: ['- Always use pnpm.'],
      pinnedSections: [],
      pinnedItems: Array.from({ length: 10 }, (_, index) => ({ source: `〔seq:${index + 1}〕`, text: `PIN-${index + 1} 必须保留` })),
    }
    // 模型把 PIN-1 只写进普通 User Messages 章，受保护节写 None → 仍需补进 pinned 节
    const wrongSectionDoc = '## User Messages & Feedback\n- PIN-1 必须保留\n## User-Pinned Must-Keep Items (verbatim)\nNone.'
    const wrongAppendix = buildPreservationAppendix(preservation, { existingText: wrongSectionDoc })
    assert.match(wrongAppendix, /PIN-1 必须保留/u)
    assert.match(wrongAppendix, /## User-Pinned Must-Keep Items \(verbatim\)/u)
    // 模型在正确节里写了 PIN-1..PIN-9，只漏 PIN-10 → 只补 PIN-10
    const nine = preservation.pinnedItems.slice(0, 9).map(item => `- ${item.text}`).join('\n')
    const partialDoc = `## User-Pinned Must-Keep Items (verbatim)\n${nine}`
    const partialAppendix = buildPreservationAppendix(preservation, { existingText: partialDoc })
    assert.match(partialAppendix, /PIN-10 必须保留/u)
    assert.equal(partialAppendix.includes('PIN-1 必须保留'), false)
    assert.equal(partialAppendix.includes('PIN-9 必须保留'), false)
  })

  it('保留附录有总字符预算：优先最新点名项/规则，超出截断并带提示与检索说明', () => {
    const long = 'X'.repeat(5000)
    const collected = {
      agentRules: ['- old rule: ' + 'R'.repeat(4000), '- latest rule: keep tests green'],
      pinnedSections: [],
      pinnedItems: [
        { source: '〔seq:1〕', text: 'OLD-PIN ' + long },
        { source: '〔seq:2〕', text: 'NEW-PIN ' + long },
      ],
    }
    const appendix = buildPreservationAppendix(collected)
    assert.equal(Array.from(appendix).length <= 3000, true, `appendix too long: ${Array.from(appendix).length}`)
    assert.equal(appendix.includes('NEW-PIN'), true)
    assert.equal(appendix.includes('latest rule: keep tests green'), true)
    assert.match(appendix, /truncated to fit budget|omitted to fit the preservation budget/u)
  })

  it('contentText 处理字符串、text block 与 image block', () => {
    assert.equal(contentText('abc'), 'abc')
    assert.equal(contentText([{ type: 'text', text: 'a' }, { type: 'image' }, { type: 'text', text: 'b' }]), 'a\n[image]\nb')
    assert.equal(contentText(undefined), '')
  })
})
