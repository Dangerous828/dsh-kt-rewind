// test/preserve-blocks.test.mjs — 用户硬规则原话区块与代码机械实时清单（纯函数）。

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  KT_META_COMMENT_PREFIX,
  renderMetaComment,
  parseMetaFromText,
  stripMetaComment,
  HARD_RULE_PATTERNS,
  isHardRuleUserText,
  collectHardRulesBlock,
  collectMechanicalBlocks,
} from '../lib/preserve-blocks.mjs'

function userEvent(seq, text, kind = 'user', contentBlocks) {
  return {
    seq,
    time: seq * 1000,
    type: 'user/message',
    surfaceOp: 'append',
    data: {
      source: { kind },
      content: contentBlocks ?? [{ type: 'text', text }],
    },
  }
}

function compactEvent(seq, summaryText, meta, kind = 'plugin:kt-rewind-compact') {
  return userEvent(seq, summaryText + (meta !== undefined ? renderMetaComment(meta) : ''), kind)
}

function assistantCallEvent(seq, calls) {
  return {
    seq,
    time: seq * 1000,
    type: 'assistant/message',
    surfaceOp: 'append',
    data: {
      turn: 1,
      step: 1,
      message: {
        role: 'assistant',
        content: calls.map(call => ({
          type: 'tool-call',
          id: call.id,
          name: call.name,
          arguments: typeof call.args === 'string' ? call.args : JSON.stringify(call.args ?? {}),
        })),
      },
    },
  }
}

function toolCallEvent(seq, callId, name, args) {
  return {
    seq,
    time: seq * 1000,
    type: 'tool/call',
    surfaceOp: 'append',
    data: { turn: 1, step: 1, callId, name, arguments: JSON.stringify(args ?? {}) },
  }
}

function toolResultEvent(seq, callId, text, isError = false) {
  return {
    seq,
    time: seq * 1000,
    type: 'tool/result',
    surfaceOp: 'append',
    data: {
      message: {
        role: 'tool',
        toolCallId: callId,
        content: [{ type: 'text', text }],
        source: { kind: 'tool', callId },
        isError,
      },
    },
  }
}

/** 同时构造助手 tool-call + tool/call + tool/result 三件套（模拟真实 surface 上同一调用多处出现）。 */
function fullToolCallEvents(startSeq, callId, name, args, resultText, isError = false) {
  return [
    assistantCallEvent(startSeq, [{ id: callId, name, args }]),
    toolCallEvent(startSeq + 1, callId, name, args),
    toolResultEvent(startSeq + 2, callId, resultText, isError),
  ]
}

describe('元数据注释工具', () => {
  it('renderMetaComment / parseMetaFromText / stripMetaComment round-trip（含嵌套对象）', () => {
    assert.equal(KT_META_COMMENT_PREFIX, '<!-- kt-rewind-meta:')
    const meta = { ruleSeqs: [3, 10, 25], readFiles: ['/a.ts'], modifiedFiles: ['/b.ts'], extra: { nested: { ok: true } } }
    const comment = renderMetaComment(meta)
    assert.equal(comment, '\n\n<!-- kt-rewind-meta:' + JSON.stringify(meta) + ' -->')
    const full = '这是上一轮交接摘要正文。\n第二行' + comment
    assert.deepEqual(parseMetaFromText(full), meta)
    assert.equal(stripMetaComment(full), '这是上一轮交接摘要正文。\n第二行')
  })

  it('多个注释取最后一个；缺失或 JSON 损坏容错返回 null', () => {
    const multi = 'a' + renderMetaComment({ ruleSeqs: [1] }) + '\n正文\n' + renderMetaComment({ ruleSeqs: [7, 9] })
    assert.deepEqual(parseMetaFromText(multi), { ruleSeqs: [7, 9] })
    assert.equal(parseMetaFromText('没有任何注释'), null)
    assert.equal(parseMetaFromText('<!-- kt-rewind-meta:{not valid json} -->'), null)
    assert.equal(parseMetaFromText('<!-- kt-rewind-meta:[1,2] -->'), null)
    assert.equal(parseMetaFromText(''), null)
    assert.equal(parseMetaFromText(null), null)
    assert.equal(stripMetaComment('纯文本正文'), '纯文本正文')
  })
})

describe('isHardRuleUserText 与 HARD_RULE_PATTERNS', () => {
  it('导出正则数组；覆盖中英文约束词（大小写不敏感）与极短闲聊过滤', () => {
    assert.ok(Array.isArray(HARD_RULE_PATTERNS) && HARD_RULE_PATTERNS.length > 0)
    const yes = [
      '你必须保留这个规则',
      '严禁修改 index.mjs 文件',
      '不要自己派单子代理干活',
      '优先使用最小实现方案',
      '每次都要先跑测试再汇报',
      '记住：只准改这四个文件',
      '分工和派单必须写清楚',
      'You must run tests first',
      'MUST NOT skip verification',
      'Never push without tests',
      'do not edit constants.mjs',
      "don't touch other test files",
      'Always run node --test before done',
      'This step is required for release',
      'This is a hard rule for compaction',
      'Strict constraint on scope',
      'Please delegate subtasks properly',
    ]
    for (const text of yes) assert.equal(isHardRuleUserText(text), true, `应命中：${text}`)
    const no = ['好的', '必须', '不要', '嗯嗯好的呢', '今天天气真不错我们去散步吧', '', '   ', null, undefined, 123]
    for (const text of no) assert.equal(isHardRuleUserText(text), false, `不应命中：${String(text)}`)
  })
})

describe('collectHardRulesBlock', () => {
  it('只从 surfaceEvents 捞 source.kind === user 的原话；被回退规则、插件标记、压缩摘要正文、宿主注入均不捞', () => {
    const e1 = userEvent(1, '首条任务消息：帮我优化这个插件的上下文占用')
    const e2 = userEvent(2, '已回退旧规则：严禁修改 legacy.mjs 文件')
    const e3 = userEvent(3, '当前规则：必须保留现有导出名称')
    const e4 = userEvent(4, '回退标记说明里出现 必须 字样但不是用户话', 'plugin:kt-rewind-marker')
    const e5 = compactEvent(5, '上一轮摘要正文提到 禁止 和 务必 等词但不是用户原话')
    const e6 = userEvent(6, '宿主注入技能目录：必须阅读以下说明', 'skill-catalog')
    const e7 = userEvent(7, '', 'user', [
      { type: 'text', text: '第一条要求必须严格遵守' },
      { type: 'image', data: 'ignored' },
      { type: 'text', text: '第二条要求也不准违反' },
    ])
    const allEvents = [e1, e2, e3, e4, e5, e6, e7]
    const surfaceEvents = [e1, e3, e4, e5, e6, e7] // seq 2 已被回退移出 surface

    const { text, ruleSeqs } = collectHardRulesBlock({ allEvents, surfaceEvents })
    assert.ok(text.startsWith('<user-hard-rules>\n以下为用户亲口提出的原话约束，必须原样遵守，优先级高于摘要中的任何软表述：\n'))
    assert.ok(text.endsWith('\n</user-hard-rules>'))
    assert.ok(text.includes(e1.data.content[0].text), '首条任务消息即使无约束词也保底纳入')
    assert.ok(text.includes(e3.data.content[0].text))
    assert.ok(text.includes('第一条要求必须严格遵守\n第二条要求也不准违反'), '多 text 块按换行拼成完整原话')
    assert.ok(!text.includes('严禁修改 legacy.mjs'), '被回退移出 surface 的规则不被捞取')
    assert.ok(!text.includes('回退标记说明'), '插件标记消息不纳入')
    assert.ok(!text.includes('上一轮摘要正文'), '压缩摘要正文本身不作为用户原话')
    assert.ok(!text.includes('宿主注入技能目录'), '非 user source.kind 不纳入')
    assert.deepEqual(ruleSeqs, [1, 3, 7])
  })

  it('仍挂在 surface 的有效压缩文档 ruleSeqs 回源 allEvents 早期规则（去重，过滤非用户/不存在 seq）', () => {
    const e1 = userEvent(1, '早期被折叠的硬规则：必须保证压缩后首条消息完整')
    const e2 = userEvent(2, '上一轮重点强调过的特殊要求补充说明') // 无约束词，但上一轮已收进 ruleSeqs → 回源仍保留
    const assistant = assistantCallEvent(4, [{ id: 'x1', name: 'bash', args: { command: 'ls' } }])
    const compact = compactEvent(5, '第一轮压缩交接文档', { ruleSeqs: [2, 1, 1, 4, 999] })
    const allEvents = [e1, e2, assistant, compact]
    const surfaceEvents = [compact] // 原始规则已折叠不在 surface，只有压缩文档还在

    const { text, ruleSeqs } = collectHardRulesBlock({ allEvents, surfaceEvents })
    assert.ok(text.includes(e1.data.content[0].text))
    assert.ok(text.includes(e2.data.content[0].text))
    assert.ok(!text.includes('第一轮压缩交接文档'))
    assert.deepEqual(ruleSeqs, [1, 2], 'ruleSeqs 回源去重且不包含不存在或非真实用户消息的 seq')

    // 宿主 compact-checkpoint 也识别（kind 含 compact）。
    const hostCompact = userEvent(6, 'host summary' + renderMetaComment({ ruleSeqs: [1] }), 'compact-checkpoint')
    const fromHost = collectHardRulesBlock({ allEvents: [...allEvents, hostCompact], surfaceEvents: [hostCompact] })
    assert.ok(fromHost.text.includes(e1.data.content[0].text))
    assert.deepEqual(fromHost.ruleSeqs, [1])
  })

  it('压缩文档被撤销/回退移出 surface 后，其中的旧 ruleSeqs 不再重复进入', () => {
    const e1 = userEvent(1, '早期硬规则：严禁在压缩后丢失这条约束')
    const compact = compactEvent(5, '被回退的压缩交接文档', { ruleSeqs: [1] })
    const e6 = userEvent(6, '新的约束：只准保留当前 surface 上的规则')
    const allEvents = [e1, compact, e6]
    // surface 上压缩文档已被 replace/回退移除，只剩 seq 6 的真实用户消息（seq 1 已折叠出 surface）。
    const surfaceEvents = [e6]

    const { text, ruleSeqs } = collectHardRulesBlock({ allEvents, surfaceEvents })
    assert.ok(!text.includes('严禁在压缩后丢失这条约束'), '旧压缩文档移出 surface 后不再回源其 ruleSeqs')
    assert.ok(!ruleSeqs.includes(1))
    assert.ok(text.includes(e6.data.content[0].text))
    assert.deepEqual(ruleSeqs, [6])

    // 多个仍有效压缩文档重复引用同一 seq → 去重只出现一次。
    const c1 = compactEvent(7, '文档1', { ruleSeqs: [1] })
    const c2 = compactEvent(8, '文档2', { ruleSeqs: [1] })
    const merged = collectHardRulesBlock({ allEvents, surfaceEvents: [c1, c2, e6] })
    assert.equal(merged.text.split('严禁在压缩后丢失这条约束').length - 1, 1)
    assert.deepEqual(merged.ruleSeqs, [1, 6])
  })

  it('相同原话规范化首尾空白后去重，保留最小原始 seq 供引用', () => {
    const early = userEvent(5, '规则甲：必须统一缩进为两个空格')
    const first = userEvent(1, '任务起点：开发一个上下文管理插件')
    const dupLater = userEvent(10, '\n  规则甲：必须统一缩进为两个空格  \n')
    const other = userEvent(20, '规则乙：严禁把密钥打印到日志输出里')
    const { text, ruleSeqs } = collectHardRulesBlock({
      allEvents: [first, early, dupLater, other],
      surfaceEvents: [first, early, dupLater, other],
    })
    assert.equal(text.split('规则甲：必须统一缩进为两个空格').length - 1, 1, '相同原话只输出一次')
    assert.deepEqual(ruleSeqs, [1, 5, 20], '重复文本只保留最小 seq（5），不重复收录 10')
  })

  it('选取优先级（focus → 首条 → 规则按 seq 降序）与输出顺序（focus 最前，其余 seq 升序）分离，整条装填不剪半句', () => {
    const focusText = '本次重点：必须优先保证回滚数据不丢失'
    const firstText = '第一条用户消息只是普通任务开场白'
    const r2 = '规则二较老：必须保持接口向后兼容' // seq 2，预算不够时被跳过
    const r3 = '规则三中等：严禁删除任何现有测试用例' // seq 3
    const r4 = '规则四最新：不要自己合并其他分支代码' // seq 4，因 seq 最新优先于 seq 2 装入
    const costs = new Map([[focusText, 10], [firstText, 10], [r2, 20], [r3, 20], [r4, 20]])
    const estimateTokens = text => costs.get(text) ?? 0

    const allEvents = [userEvent(1, firstText), userEvent(2, r2), userEvent(3, r3), userEvent(4, r4)]
    const { text, ruleSeqs } = collectHardRulesBlock({ allEvents, surfaceEvents: allEvents, focus: focusText, maxTokens: 60, estimateTokens })

    // 预算 60：focus(10) + first(10) + r4(20) + r3(20) = 60 装入；r2(20) 整条跳过。
    assert.ok(text.includes(focusText), 'focus 原话完整')
    assert.ok(text.includes('本次压缩指定保留重点'), 'focus 标注来源')
    assert.ok(text.includes(firstText))
    assert.ok(text.includes(r4))
    assert.ok(text.includes(r3))
    assert.ok(!text.includes(r2) && !text.includes('规则二较老'), '预算外的规则整条不装，绝不出现半截句子')
    assert.ok(text.indexOf(focusText) < text.indexOf(firstText), 'focus 排最前')
    assert.ok(text.indexOf(firstText) < text.indexOf(r3) && text.indexOf(r3) < text.indexOf(r4), '其余条目按原始 seq 升序输出而非选择顺序')
    assert.ok(text.includes('另有 1 条早期用户规则因预算未展开（原始编号 seq：2，可用 kt_recall 查询原话）。'))
    assert.ok(text.indexOf('另有 1 条') < text.indexOf('</user-hard-rules>'))
    assert.deepEqual(ruleSeqs, [1, 2, 3, 4], 'ruleSeqs 含已装入和未装入的全部候选 seq（不含 focus）')
  })

  it('大规则超预算整条跳过后仍可装入后续更小候选；多条未装入时编号全部列出；默认 estimateTokens 可用', () => {
    const r4 = '规则四最新但非常长：不要自己修改不相关模块'
    const r3 = '规则三超长的一条：严禁跳过任何测试直接提交代码'
    const r2 = '规则二较短：必须写注释' // 长度不同 → 用真实默认估算成本做测试
    const cost = text => Math.ceil(Array.from(text).length / 3)
    // 不设首条（让 seq 2 成为非首条硬规则? 首条仍占一个名额）→ 给首条一个固定短文本并算真实成本。
    const firstText = '第一条开场消息内容' // cost = 3
    const budget = cost(firstText) + cost(r4) + cost(r2) // 恰好够 first + r4 + r2，不够塞下 r3
    const allEvents = [userEvent(1, firstText), userEvent(2, r2), userEvent(3, r3), userEvent(4, r4)]
    const { text, ruleSeqs } = collectHardRulesBlock({ allEvents, surfaceEvents: allEvents, maxTokens: budget })
    assert.ok(text.includes(r4))
    assert.ok(text.includes(r2), '跳过放不下的 r3 后，后面能放下的 r2 仍被装入')
    assert.ok(!text.includes(r3))
    assert.ok(text.includes(`另有 1 条早期用户规则因预算未展开（原始编号 seq：3，可用 kt_recall 查询原话）。`))
    assert.deepEqual(ruleSeqs, [1, 2, 3, 4])

    // 多条未装入编号全部列出（不截断列表）。
    const many = Array.from({ length: 20 }, (_, i) => userEvent(i + 10, `第${i + 10}条规则：必须执行第${i + 10}号检查流程`))
    const manyRes = collectHardRulesBlock({ allEvents: many, surfaceEvents: many, maxTokens: 20 })
    assert.ok(manyRes.text.includes('条早期用户规则因预算未展开（原始编号 seq：'))
    const omittedNums = many.filter(e => !manyRes.text.includes(e.data.content[0].text)).map(e => e.seq)
    assert.ok(omittedNums.length > 0)
    assert.ok(manyRes.text.includes(`另有 ${omittedNums.length} 条早期用户规则因预算未展开（原始编号 seq：${omittedNums.join(', ')}，可用 kt_recall 查询原话）。`))

    // 一条都装不下返回空 text 但保留候选 ruleSeqs。
    const noneFit = collectHardRulesBlock({ allEvents: [userEvent(1, '规则：必须保留')], surfaceEvents: [userEvent(1, '规则：必须保留')], maxTokens: 1 })
    assert.equal(noneFit.text, '')
    assert.deepEqual(noneFit.ruleSeqs, [1])
  })

  it('focus 与首条消息优先占用预算；空 focus 不生成标注；无候选返回空字符串与空数组', () => {
    const focusText = '手填重点：优先保留数据库迁移约束'
    const firstText = '初始任务：写一个插件工具函数'
    const ruleText = '后来的硬规则：严禁改动生产环境配置'
    const estimateTokens = text => (text === focusText || text === firstText ? 10 : 50)
    const allEvents = [userEvent(1, firstText), userEvent(2, ruleText)]
    const { text, ruleSeqs } = collectHardRulesBlock({ allEvents, surfaceEvents: allEvents, focus: `  ${focusText}  `, maxTokens: 20, estimateTokens })
    assert.ok(text.includes(focusText) && text.includes(firstText))
    assert.ok(!text.includes(ruleText))
    assert.ok(text.includes('另有 1 条早期用户规则因预算未展开（原始编号 seq：2，可用 kt_recall 查询原话）。'))
    assert.deepEqual(ruleSeqs, [1, 2])

    const blankFocus = collectHardRulesBlock({ allEvents, surfaceEvents: allEvents, focus: '   ' })
    assert.ok(!blankFocus.text.includes('本次压缩指定保留重点'))

    assert.deepEqual(collectHardRulesBlock({ allEvents: [], surfaceEvents: [] }), { text: '', ruleSeqs: [] })

    const smallTalk = [userEvent(8, '第一条普通任务描述'), userEvent(9, '好的')]
    const chatRes = collectHardRulesBlock({ allEvents: smallTalk, surfaceEvents: smallTalk })
    assert.ok(!chatRes.text.includes('好的'), '非首条且无约束词的极短闲聊不纳入')
    assert.deepEqual(chatRes.ruleSeqs, [8])
  })
})

describe('collectMechanicalBlocks', () => {
  it('read/modified 去重与 modified 优先（改过的不进 read）；path/file_path/filePath 与 str_replace_editor 映射；同 callId 只计一次', () => {
    const assistant = assistantCallEvent(1, [
      { id: 'c1', name: 'read', args: { path: '/src/a.mjs' } },
      { id: 'c2', name: 'read', args: { file_path: '/src/b.mjs' } },
      { id: 'c3', name: 'read', args: { filePath: '/src/c.mjs' } },
    ])
    const surface = [
      assistant,
      // 同一 callId c1 的 tool/call 重复出现，即便名字/参数不同也只计首次一次。
      toolCallEvent(2, 'c1', 'write', { path: '/should/not/count.mjs' }),
      toolResultEvent(3, 'c1', 'file content a'),
      ...fullToolCallEvents(10, 'c4', 'write', { path: '/src/d.mjs' }, 'ok'),
      ...fullToolCallEvents(20, 'c5', 'edit', { path: '/src/a.mjs' }, 'ok'), // a.mjs 改过 → 从 read 移除
      ...fullToolCallEvents(30, 'c6', 'apply_patch', { file_path: '/src/e.patch' }, 'ok'),
      ...fullToolCallEvents(40, 'c7', 'str_replace_editor', { command: 'view', path: '/src/view.mjs' }, 'viewed'),
      ...fullToolCallEvents(50, 'c8', 'str_replace_editor', { command: 'str_replace', path: '/src/b.mjs' }, 'ok'), // b.mjs 改过
      ...fullToolCallEvents(60, 'c9', 'str_replace_editor', { command: 'insert', path: '/src/ins.mjs' }, 'ok'),
      ...fullToolCallEvents(70, 'c10', 'str_replace_editor', { command: 'create', filePath: '/src/new.mjs' }, 'ok'),
      ...fullToolCallEvents(80, 'c11', 'bash', { command: 'cat /src/should-not-count.mjs' }, 'out'), // bash 不猜路径
      ...fullToolCallEvents(90, 'c12', 'read', { path: '' }, 'empty'), // 空路径忽略
      ...fullToolCallEvents(100, 'c13', 'str_replace_editor', { command: 'undo_edit', path: '/src/undo.mjs' }, 'ok'), // 未列入的 command 忽略
    ]
    const result = collectMechanicalBlocks({ surfaceEvents: surface })
    assert.deepEqual(result.modifiedFiles, ['/src/a.mjs', '/src/b.mjs', '/src/d.mjs', '/src/e.patch', '/src/ins.mjs', '/src/new.mjs'])
    assert.deepEqual(result.readFiles, ['/src/c.mjs', '/src/view.mjs'])
    assert.equal(result.filesText.split('/src/c.mjs').length - 1, 1, '去重后每个文件在文本里只出现一次')
    assert.ok(result.filesText.includes('<read-files>\n/src/c.mjs\n/src/view.mjs\n</read-files>'))
    assert.ok(result.filesText.includes('<modified-files>\n' + result.modifiedFiles.join('\n') + '\n</modified-files>'))
    assert.ok(!result.filesText.includes('/should/not/count.mjs'))
    assert.ok(!result.filesText.includes('should-not-count.mjs'))
    assert.equal(result.activeTasksText, '')
    assert.equal(result.text, result.filesText)
  })

  it('prevMechanical 跨轮累积并兼容 surface 压缩文档元数据里的清单，modified 并集从 read 扣除', () => {
    const compact = compactEvent(50, '上轮摘要', {
      readFiles: ['/meta/read.mjs'],
      modifiedFiles: ['/meta/mod.mjs'],
    })
    const editNow = assistantCallEvent(60, [{ id: 'e1', name: 'edit', args: { path: '/prev/changed.mjs' } }])
    const result = collectMechanicalBlocks({
      surfaceEvents: [compact, editNow],
      prevMechanical: { readFiles: ['/prev/read.mjs', '/prev/changed.mjs'], modifiedFiles: ['/prev/mod.mjs'] },
    })
    assert.deepEqual(result.readFiles, ['/meta/read.mjs', '/prev/read.mjs'])
    assert.deepEqual(result.modifiedFiles, ['/meta/mod.mjs', '/prev/changed.mjs', '/prev/mod.mjs'])
    assert.ok(result.filesText.includes('/meta/read.mjs') && result.filesText.includes('/prev/mod.mjs'))

    assert.deepEqual(collectMechanicalBlocks({ surfaceEvents: [] }), {
      readFiles: [],
      modifiedFiles: [],
      activeTasksText: '',
      filesText: '',
      text: '',
    })
  })

  it('超过 maxItems（默认 200）时保留前 N 个并注明总数，绝不截断单个路径字符串', () => {
    const calls = Array.from({ length: 205 }, (_, i) => ({
      id: `r${i}`,
      name: 'read',
      args: { path: `/project/src/modules/feature/components/long_component_name_${String(i).padStart(3, '0')}.mjs` },
    }))
    const result = collectMechanicalBlocks({ surfaceEvents: [assistantCallEvent(1, calls)] })
    assert.equal(result.readFiles.length, 205, '返回的 readFiles 数组保留全量供下一轮元数据继续累积')
    assert.ok(result.filesText.includes('共 205 个，仅列前 200'))
    assert.ok(result.filesText.includes(calls[0].args.path))
    assert.ok(result.filesText.includes(calls[199].args.path))
    assert.ok(!result.filesText.includes('long_component_name_200.mjs'), '第 201 条起不列出')

    const custom = collectMechanicalBlocks({
      surfaceEvents: [assistantCallEvent(1, calls.slice(0, 8))],
      maxItems: 5,
    })
    assert.ok(custom.filesText.includes('共 8 个，仅列前 5'))
    assert.ok(custom.filesText.includes(calls[4].args.path))
    assert.ok(!custom.filesText.includes('long_component_name_005.mjs'))
  })

  it('team_task_create/update(complete/reopen/claim/reassign) 与 subagent 汇总生成 activeTasks，完成项不列，总数受控', () => {
    const surface = [
      ...fullToolCallEvents(1, 'tc1', 'team_task_create', { subject: '实现硬规则保留模块' }, '{"task_id":"task_101"}'),
      ...fullToolCallEvents(10, 'tc2', 'team_task_create', { subject: '实现工具裁剪模块' }, 'created: task_id: task_102'),
      // 只有 tool/call + tool/result 没有 assistant 块的情况也支持，结果拿不到 id 用 callId。
      toolCallEvent(20, 'tc3', 'team_task_create', { subject: '独立验收代码改动' }),
      toolResultEvent(21, 'tc3', 'ok created'),
      ...fullToolCallEvents(30, 'u1', 'team_task_update', { task_id: 'task_101', action: 'claim', owner: 'impl-agent' }, '{}'),
      ...fullToolCallEvents(40, 'u2', 'team_task_update', { taskId: 'task_102', action: 'complete' }, '{}'),
      ...fullToolCallEvents(50, 'u3', 'team_task_update', { task_id: 'tc3', action: 'reassign', owner: 'reviewer-agent' }, '{}'),
      ...fullToolCallEvents(60, 's1', 'subagent', { name: 'worker-a', description: '实现子任务A' }, 'started'),
      ...fullToolCallEvents(70, 's2', 'subagent', { description: '子任务B描述失败项' }, '启动失败：已取消', true),
    ]
    const result = collectMechanicalBlocks({ surfaceEvents: surface })
    assert.ok(result.activeTasksText.startsWith('<active-tasks>\n以下实时任务与协作列表由插件根据最新工具记录生成，与摘要正文不一致时以此列表为准：\n'))
    assert.ok(result.activeTasksText.endsWith('\n</active-tasks>'))
    assert.ok(result.activeTasksText.includes('实现硬规则保留模块') && result.activeTasksText.includes('impl-agent'))
    assert.ok(!result.activeTasksText.includes('实现工具裁剪模块'), 'complete 的任务不列出')
    assert.ok(result.activeTasksText.includes('独立验收代码改动') && result.activeTasksText.includes('reviewer-agent'))
    assert.ok(result.activeTasksText.includes('worker-a'))
    assert.ok(!result.activeTasksText.includes('子任务B描述失败项'), '失败/取消的子代理不列为进行中')
    assert.equal(result.filesText, '')
    assert.equal(result.text, result.activeTasksText)

    const withFiles = collectMechanicalBlocks({
      surfaceEvents: [...surface, ...fullToolCallEvents(300, 'f1', 'read', { path: '/src/x.mjs' }, 'ok')],
    })
    assert.ok(withFiles.filesText !== '' && withFiles.activeTasksText !== '')
    assert.equal(withFiles.text, `${withFiles.filesText}\n\n${withFiles.activeTasksText}`)

    // reopen 后重新出现。
    const reopened = collectMechanicalBlocks({
      surfaceEvents: [...surface, ...fullToolCallEvents(80, 'u4', 'team_task_update', { task_id: 'task_102', action: 'reopen' }, '{}')],
    })
    assert.ok(reopened.activeTasksText.includes('实现工具裁剪模块'), 'reopen 后重新列为未完成')

    // 全部任务 complete/delete 且无活跃子代理 → activeTasksText 为 ''。
    const doneOnly = collectMechanicalBlocks({
      surfaceEvents: [
        ...fullToolCallEvents(1, 'd1', 'team_task_create', { subject: '做完的任务标题' }, '{"taskId":"t_done"}'),
        ...fullToolCallEvents(10, 'd2', 'team_task_update', { task_id: 't_done', action: 'complete' }, '{}'),
        ...fullToolCallEvents(20, 'd3', 'team_task_create', { subject: '被删除的任务标题' }, '{"taskId":"t_del"}'),
        ...fullToolCallEvents(30, 'd4', 'team_task_update', { taskId: 't_del', action: 'delete' }, '{}'),
      ],
    })
    assert.equal(doneOnly.activeTasksText, '')
    assert.equal(doneOnly.text, '')

    // 子代理最多列最近 20 条并注明总数。
    const manySubs = Array.from({ length: 25 }, (_, i) =>
      fullToolCallEvents(100 + i * 10, `sub${i}`, 'subagent', { name: `sub_${String(i).padStart(2, '0')}` }, 'started'),
    ).flat()
    const subsRes = collectMechanicalBlocks({ surfaceEvents: manySubs })
    assert.ok(subsRes.activeTasksText.includes('子代理共 25 个') && subsRes.activeTasksText.includes('仅列最近 20 个'))
    assert.ok(subsRes.activeTasksText.includes('sub_24') && subsRes.activeTasksText.includes('sub_05'))
    assert.ok(!subsRes.activeTasksText.includes('sub_04'))
  })
})
