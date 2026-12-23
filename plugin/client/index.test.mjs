import test from 'node:test'
import assert from 'node:assert/strict'

await import('./index.js')
const core = globalThis.__ktRewindInternals

test('client core is exposed for tests', () => {
  assert.ok(core, 'globalThis.__ktRewindInternals should be set')
  assert.equal(core.PACKAGE, 'dsh-kt-rewind')
  assert.equal(core.PROJECTION_KEY, 'kt-rewind')
})

test('isRewindMarkerEvent recognizes only plugin replace user/message markers', () => {
  const marker = {
    type: 'user/message',
    seq: 49,
    data: { role: 'user', content: [{ type: 'text', text: '已回退' }], source: { kind: 'plugin:kt-rewind' } },
    surfaceOp: { op: 'replace', startSeq: 12, endSeq: 48 },
  }
  assert.equal(core.isRewindMarkerEvent(marker), true)
  assert.equal(core.isRewindMarkerEvent({ ...marker, type: 'assistant/message' }), false)
  assert.equal(core.isRewindMarkerEvent({ ...marker, data: { ...marker.data, source: { kind: 'user' } } }), false)
  assert.equal(core.isRewindMarkerEvent({ ...marker, surfaceOp: 'append' }), false)
  assert.equal(core.isRewindMarkerEvent({ ...marker, surfaceOp: { op: 'replace', startSeq: 1, endSeq: 2 } }), true)
  assert.equal(core.isRewindMarkerEvent(null), false)
})

test('extractHiddenRanges normalizes, filters and sorts', () => {
  assert.deepEqual(core.extractHiddenRanges(undefined), [])
  assert.deepEqual(core.extractHiddenRanges({}), [])
  assert.deepEqual(core.extractHiddenRanges({ version: 1, hidden: 'nope' }), [])
  const ranges = core.extractHiddenRanges({
    version: 1,
    hidden: [
      { startSeq: 30, endSeq: 40, markerSeq: 50 },
      { startSeq: 5, endSeq: 4, markerSeq: 9 },
      { startSeq: 10, endSeq: 20 },
      { startSeq: 'x', endSeq: 2 },
      null,
      { startSeq: 10, endSeq: 12, markerSeq: 'bad' },
    ],
  })
  assert.deepEqual(ranges, [
    { startSeq: 10, endSeq: 12, markerSeq: undefined },
    { startSeq: 10, endSeq: 20, markerSeq: undefined },
    { startSeq: 30, endSeq: 40, markerSeq: 50 },
  ])
})

test('isSeqHidden uses inclusive range bounds', () => {
  const ranges = [{ startSeq: 10, endSeq: 20, markerSeq: 21 }]
  assert.equal(core.isSeqHidden(ranges, 9), false)
  assert.equal(core.isSeqHidden(ranges, 10), true)
  assert.equal(core.isSeqHidden(ranges, 15.5), true)
  assert.equal(core.isSeqHidden(ranges, 20), true)
  assert.equal(core.isSeqHidden(ranges, 21), false)
  assert.equal(core.isSeqHidden([], 10), false)
  assert.equal(core.isSeqHidden(ranges, undefined), false)
})

test('compact doc definition matches compaction replace events and builds a visible node with document text', () => {
  const event = {
    type: 'user/message', seq: 42,
    surfaceOp: { op: 'replace', startSeq: 2, endSeq: 6 },
    data: { role: 'user', content: [{ type: 'text', text: '## 任务与当前目标\n保留的交接文档' }], source: { kind: 'plugin:kt-rewind-compact' } },
  }
  assert.equal(core.isCompactDocEvent(event), true)
  assert.equal(core.isCompactDocEvent({ ...event, surfaceOp: 'append' }), false)
  assert.equal(core.isCompactDocEvent({ ...event, data: { ...event.data, source: { kind: 'plugin:kt-rewind' } } }), false)
  assert.equal(core.createMarkerDefinition().match(event), null, '旧回退标记定义不匹配压缩文档')
  const definition = core.createCompactDocDefinition()
  assert.equal(definition.kind, 'kt-rewind-compact')
  const match = definition.match(event)
  assert.deepEqual(match, { id: 'kt-rewind-compact:42', role: 'start' })
  const state = definition.start({}, { event })
  assert.equal(state.seq, 42)
  assert.equal(state.startSeq, 2)
  assert.equal(state.endSeq, 6)
  assert.match(state.text, /保留的交接文档/u)
  const node = definition.buildViewNode({ state, start: { location: { kind: 'exact' } }, key: 'k', id: 'kt-rewind-compact:42' })
  assert.equal(node.kind, 'kt-rewind-compact')
  assert.equal(node.anchorSeq, 42)
  assert.equal(node.visibility, 'visible')
  assert.match(node.data.text, /保留的交接文档/u)
})

test('computeHiddenNodeKeys hides nodes by anchorSeq, including old markers covered by a later rewind', () => {
  const nodes = [
    { key: 'user:a', kind: 'user', anchorSeq: 10 },
    { key: 'assistant:1', kind: 'assistant-step', anchorSeq: 12.5 },
    { key: 'tail:1', kind: 'turn-tail', anchorSeq: 20 },
    { key: 'user:b', kind: 'user', anchorSeq: 20.1 },
    { key: 'marker:old', kind: 'kt-rewind-marker', anchorSeq: 15 },
    { key: 'marker:fresh', kind: 'kt-rewind-marker', anchorSeq: 22 },
    { key: 'user:a', kind: 'user', anchorSeq: 10 },
    { key: 'bad', kind: 'user', anchorSeq: Number.NaN },
  ]
  const ranges = core.extractHiddenRanges({ version: 1, hidden: [{ startSeq: 10, endSeq: 20, markerSeq: 21 }] })
  assert.deepEqual(core.computeHiddenNodeKeys(nodes, ranges), ['user:a', 'assistant:1', 'tail:1', 'marker:old'])
  assert.deepEqual(core.computeHiddenNodeKeys(nodes, []), [])
  assert.deepEqual(core.computeHiddenNodeKeys(null, ranges), [])
})

test('buildHideCss escapes attribute selector values and joins rules', () => {
  assert.equal(core.buildHideCss([]), '')
  assert.equal(core.buildHideCss(['plain-key']), '[data-chat-node-key="plain-key"]{display:none !important;}')
  const css = core.buildHideCss(['a"b', 'c\\d', 'line\nbreak'])
  assert.equal(css, [
    '[data-chat-node-key="a\\"b"]{display:none !important;}',
    '[data-chat-node-key="c\\\\d"]{display:none !important;}',
    '[data-chat-node-key="line\\a break"]{display:none !important;}',
  ].join('\n'))
})

test('resolveMessageSeq maps durable messageId to event seq for user and assistant nodes', () => {
  const nodes = [
    { key: 'user:u1', kind: 'user', anchorSeq: 10, data: { messageId: 'm-user', seq: 10, content: [{ type: 'text', text: 'hello' }] } },
    {
      key: 'assistant:t1:1',
      kind: 'assistant-step',
      anchorSeq: 11.2,
      data: {
        finalNode: { kind: 'assistant', messageId: 'm-assistant', seq: 14, blocks: [{ kind: 'text', text: 'world' }] },
        blocks: [{ kind: 'text', text: 'world' }],
      },
    },
    { key: 'assistant:running', kind: 'assistant-step', anchorSeq: 20, data: { blocks: [{ kind: 'text', text: 'partial' }] } },
  ]
  assert.equal(core.resolveMessageSeq(nodes, 'm-user'), 10)
  assert.equal(core.resolveMessageSeq(nodes, 'm-assistant'), 14)
  assert.equal(core.resolveMessageSeq(nodes, 'missing'), undefined)
  assert.equal(core.resolveMessageSeq(nodes, ''), undefined)
})

test('extractNodeText / previewOfNode read user and assistant text', () => {
  const userNode = { kind: 'user', data: { content: [{ type: 'text', text: '第一行' }, { type: 'image', attachment: {} }, { type: 'text', text: '第二行' }] } }
  const assistantNode = { kind: 'assistant-step', data: { finalNode: { blocks: [{ kind: 'reasoning', text: '思考' }, { kind: 'text', text: '回答内容' }] } } }
  assert.equal(core.extractNodeText(userNode), '第一行\n第二行')
  assert.equal(core.extractNodeText(assistantNode), '回答内容')
  assert.equal(core.extractNodeText(null), '')
  assert.equal(core.previewText('  a\n\n b  ', 20), 'a b')
  assert.equal(core.previewText('0123456789', 6), '01234…')
  assert.equal(core.previewOfNode(assistantNode, 2), '回…')
})

test('normalizeRemoteOutcome unwraps RemoteResult and inner business result', () => {
  assert.deepEqual(core.normalizeRemoteOutcome({ ok: true, value: { ok: true, affected: 3, text: '原文' } }), { ok: true, value: { ok: true, affected: 3, text: '原文' } })
  assert.deepEqual(core.normalizeRemoteOutcome({ ok: true, value: { ok: false, error: '会话正在生成' } }), { ok: false, error: '会话正在生成' })
  assert.deepEqual(core.normalizeRemoteOutcome({ ok: false, error: { code: 'gateway/denied', message: 'nope' } }), { ok: false, error: 'gateway/denied: nope' })
  assert.deepEqual(core.normalizeRemoteOutcome({ ok: true, value: { affected: 1 } }), { ok: true, value: { affected: 1 } })
  assert.equal(core.normalizeRemoteOutcome(null).ok, false)
  assert.equal(core.normalizeRemoteOutcome({ ok: false, error: 'boom' }).error, 'boom')
})

test('marker definition matches replace marker events and builds a chat view node', () => {
  const definition = core.createMarkerDefinition()
  assert.equal(definition.kind, 'kt-rewind-marker')
  assert.equal(definition.target, 'chat')
  const event = {
    type: 'user/message',
    seq: 49,
    time: 1700000000000,
    data: { role: 'user', content: [{ type: 'text', text: '已回退' }], source: { kind: 'plugin:kt-rewind' } },
    surfaceOp: { op: 'replace', startSeq: 12, endSeq: 48 },
  }
  const match = definition.match(event)
  assert.deepEqual(match, { id: 'kt-rewind:49', role: 'start' })
  assert.equal(definition.match({ ...event, surfaceOp: 'append' }), null)
  const state = definition.start({}, { event, role: 'start', location: { kind: 'session' } })
  assert.deepEqual(state, { seq: 49, startSeq: 12, endSeq: 48, text: '已回退' })
  const viewNode = definition.buildViewNode({
    key: '15:kt-rewind-markerkt-rewind:49',
    id: 'kt-rewind:49',
    state,
    start: { event, role: 'start', location: { kind: 'session' } },
  })
  assert.equal(viewNode.kind, 'kt-rewind-marker')
  assert.equal(viewNode.target, 'chat')
  assert.equal(viewNode.anchorSeq, 49)
  assert.equal(viewNode.groupTree, 'turn')
  assert.equal(viewNode.key, '15:kt-rewind-markerkt-rewind:49')
  assert.equal(viewNode.data.text, '已回退')
  assert.equal(definition.buildViewNode({ state: undefined, start: undefined, key: 'x', id: 'x' }), null)
})

test('remote descriptors expose the ktRewind service methods', () => {
  const names = core.REWIND_INVOCATIONS.map((item) => item.method)
  assert.deepEqual(names, [
    'listCheckpoints', 'rewindTo', 'deleteMessage', 'deleteTurn', 'withdrawMessage', 'undo',
    'handoffSession', 'handoffOptions', 'handoffSessionWithOptions', 'tidyGet', 'tidySavePolicy', 'tidyCall',
  ])
  for (const item of core.REWIND_INVOCATIONS) {
    assert.equal(item.service, 'ktRewind')
    assert.equal(item.namespace, 'ktRewind')
    assert.equal(item.id, 'dsh-kt-rewind#ktRewind/' + item.method)
    assert.equal(item.invocation.kind, 'direct')
    for (const parameter of item.parameters) {
      assert.equal(parameter.codec.mode, 'strict')
      assert.equal(typeof parameter.codec.create().parse, 'function')
      assert.equal(typeof parameter.wire, 'string')
    }
    assert.equal(item.result.mode, 'strict')
    assert.equal(typeof item.result.create().parse, 'function')
  }
  const rewindTo = core.REWIND_INVOCATIONS.find((item) => item.method === 'rewindTo')
  assert.deepEqual(rewindTo.parameters.map((parameter) => parameter.wire), ['sessionId', 'seq'])
  assert.equal(rewindTo.parameters[0].codec.create().parse('s1'), 's1')
  assert.equal(rewindTo.parameters[1].codec.create().parse(12), 12)
  assert.throws(() => rewindTo.parameters[1].codec.create().parse(-1))
  assert.throws(() => rewindTo.parameters[0].codec.create().parse(''))
})

test('extractHandoffPrompt reads projection.handoff and rejects invalid shapes', () => {
  assert.equal(core.extractHandoffPrompt(undefined), null)
  assert.equal(core.extractHandoffPrompt({ version: 1, hidden: [] }), null)
  assert.equal(core.extractHandoffPrompt({ handoff: { to: '', seq: 1 } }), null)
  assert.equal(core.extractHandoffPrompt({ handoff: { to: 'session-x', seq: 'bad' } }), null)
  assert.deepEqual(core.extractHandoffPrompt({ handoff: { to: 'session-x', title: '交接 · A', seq: 7, time: 1000, open: true } }), {
    to: 'session-x', title: '交接 · A', seq: 7, time: 1000, open: true,
  })
  assert.deepEqual(core.extractHandoffPrompt({ handoff: { to: 'session-y', seq: 8 } }), {
    to: 'session-y', title: '', seq: 8, time: 0, open: false,
  })
})

test('shouldAutoOpenHandoff honors open flag, window, and handled seq', () => {
  const now = 1_000_000
  const fresh = { to: 's2', title: '', seq: 5, time: now - 10_000, open: true }
  assert.equal(core.shouldAutoOpenHandoff(fresh, now, undefined), true)
  assert.equal(core.shouldAutoOpenHandoff(fresh, now, 4), true)
  assert.equal(core.shouldAutoOpenHandoff(fresh, now, 5), false, 'already handled seq')
  assert.equal(core.shouldAutoOpenHandoff({ ...fresh, open: false }, now, undefined), false)
  assert.equal(core.shouldAutoOpenHandoff({ ...fresh, time: now - 200_000 }, now, undefined), false, 'stale record')
  assert.equal(core.shouldAutoOpenHandoff(null, now, undefined), false)
  assert.equal(core.shouldAutoOpenHandoff({ ...fresh, time: 0 }, now, undefined), false, 'missing timestamp is rejected')
  assert.equal(core.shouldAutoOpenHandoff({ ...fresh, time: now + 5_000 }, now, undefined), true, 'clock skew slightly ahead still eligible')
})

test('lastVisibleUserSeqOf ignores hidden user messages', () => {
  const ranges = [{ startSeq: 10, endSeq: 20, markerSeq: 21 }]
  assert.equal(core.lastVisibleUserSeqOf([5, 12, 25, 15, 30], ranges), 30)
  assert.equal(core.lastVisibleUserSeqOf([5, 12, 15], ranges), 5, 'hidden last user message is skipped')
  assert.equal(core.lastVisibleUserSeqOf([12, 15], ranges), undefined)
  assert.equal(core.lastVisibleUserSeqOf([], ranges), undefined)
  assert.equal(core.lastVisibleUserSeqOf(null, ranges), undefined)
})

test('isHandoffBlockedOrigin blocks subagent and side sessions only', () => {
  assert.equal(core.isHandoffBlockedOrigin('subagent'), true)
  assert.equal(core.isHandoffBlockedOrigin('side'), true)
  assert.equal(core.isHandoffBlockedOrigin('user'), false)
  assert.equal(core.isHandoffBlockedOrigin(undefined), false)
})

test('formatBytesText / shortIdText / formatTimeText helpers', () => {
  assert.equal(core.formatBytesText(0), '0 B')
  assert.equal(core.formatBytesText(1023), '1023 B')
  assert.equal(core.formatBytesText(1024), '1.0 KB')
  assert.equal(core.formatBytesText(1536), '1.5 KB')
  assert.equal(core.formatBytesText(10 * 1024 * 1024), '10.0 MB')
  assert.equal(core.shortIdText('session-12345678-aaaa'), '12345678…')
  assert.equal(core.shortIdText('abcdef', 4), 'abcd…')
  assert.equal(core.formatTimeText(0), '—')
  assert.match(core.formatTimeText(Date.UTC(2026, 11, 22, 0, 30)), /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/u)
})

test('settings pure helpers: presets, policy validation, threshold parsing and effect copy', () => {
  assert.equal(core.TIDY_PRESETS.length, 3)
  assert.equal(core.matchTidyPreset(core.TIDY_PRESETS[0].policy), 'balanced')
  assert.equal(core.matchTidyPreset({ ...core.TIDY_PRESETS[0].policy, archiveAfterDays: 21 }), 'custom')
  assert.equal(core.matchTidyPreset(null), 'custom')

  const ok = core.validateTidyPolicyDraft({
    archiveAfterDays: '14', deleteAfterDays: '45', trashRetentionDays: 7, checkIntervalMinutes: '30', autoArchive: true, autoDelete: false,
  })
  assert.equal(ok.ok, true)
  assert.deepEqual(ok.policy, {
    archiveAfterDays: 14, deleteAfterDays: 45, trashRetentionDays: 7, checkIntervalMinutes: 30, autoArchive: true, autoDelete: false,
  })

  const emptyDraft = core.validateTidyPolicyDraft({
    archiveAfterDays: '', deleteAfterDays: '0', trashRetentionDays: '3.5', checkIntervalMinutes: '2000', autoArchive: true, autoDelete: false,
  })
  assert.equal(emptyDraft.ok, false)
  assert.deepEqual(Object.keys(emptyDraft.errors).sort(), ['archiveAfterDays', 'checkIntervalMinutes', 'deleteAfterDays', 'trashRetentionDays'])
  assert.equal(core.isSamePolicy(core.TIDY_PRESETS[0].policy, { ...core.TIDY_PRESETS[0].policy }), true)
  assert.equal(core.isSamePolicy(core.TIDY_PRESETS[0].policy, core.TIDY_PRESETS[1].policy), false)

  assert.deepEqual(core.parseCompactThreshold(''), { ok: true, percent: 0 })
  assert.deepEqual(core.parseCompactThreshold(' 50 '), { ok: true, percent: 50 })
  assert.deepEqual(core.parseCompactThreshold('0'), { ok: true, percent: 0 })
  assert.equal(core.parseCompactThreshold('100').ok, false)
  assert.equal(core.parseCompactThreshold('-1').ok, false)
  assert.equal(core.parseCompactThreshold('4.5').ok, false)

  assert.equal(core.compactThresholdMeta(0).isNative, true)
  assert.equal(core.compactThresholdMeta(0).sliderValue, 80)
  assert.equal(core.compactThresholdMeta(35).tone, 'warn')
  assert.equal(core.compactThresholdMeta(50).tone, 'good')
  assert.equal(core.compactThresholdMeta(75).sliderValue, 75)
  assert.equal(core.compactThresholdMeta(99).sliderValue, 95)

  assert.match(core.describeTidyEffect(core.TIDY_PRESETS[1].policy), /自动物理删除/)
  assert.match(core.describeTidyEffect(core.TIDY_PRESETS[0].policy), /手动确认/)
  assert.match(core.describeTidyEffect(core.TIDY_PRESETS[2].policy), /不会自动/)
})

test('settings pure helpers: diffs, effective workspace policy, trash remaining days, titles and audit text', () => {
  const base = core.TIDY_PRESETS[0].policy
  const diffs = core.diffPolicyFields({ archiveAfterDays: 14, autoArchive: true, trashRetentionDays: 10 }, base)
  assert.deepEqual(diffs.map((d) => d.key), ['archiveAfterDays', 'trashRetentionDays'])

  const state = {
    global: base,
    workspaces: { 'ws-1': { archiveAfterDays: 7, trashRetentionDays: 3 } },
  }
  const eff = core.effectivePolicyFor(state, 'ws-1')
  assert.equal(eff.archiveAfterDays, 7)
  assert.equal(eff.trashRetentionDays, 3)
  assert.equal(eff.deleteAfterDays, 30)

  const now = 1700000000000
  const DAY = 86400000
  const fresh = core.trashDaysLeft({ trashedAt: now - 0.5 * DAY, workspaceId: 'ws-1' }, state, now)
  assert.equal(fresh.expired, false)
  assert.equal(fresh.daysLeft, 3)
  const expired = core.trashDaysLeft({ trashedAt: now - 5 * DAY, workspaceId: 'ws-1', expired: true }, state, now)
  assert.equal(expired.expired, true)
  assert.equal(expired.daysLeft, 0)

  assert.equal(core.formatRelativeTimeText(now - 5000, now), '刚刚')
  assert.equal(core.formatRelativeTimeText(now - 5 * 60000, now), '5 分钟前')
  assert.equal(core.formatRelativeTimeText(now - 3 * 3600000, now), '3 小时前')
  assert.equal(core.formatRelativeTimeText(now - 2 * DAY, now), '2 天前')

  assert.equal(core.sessionDisplayTitle({ sessionId: 'session-abcdef123456', title: '' }, {}), '对话 · abcdef12…')
  assert.equal(core.sessionDisplayTitle({ sessionId: 'session-abcdef123456', title: ' 真实标题 ' }, {}), ' 真实标题 ')
  assert.equal(core.sessionDisplayTitle({ sessionId: 's1', title: '' }, { s1: '映射标题' }), '映射标题')

  const audit = core.describeAuditEntry({
    at: now - 3 * 60000, action: 'trash-batch', actor: 'auto', count: 3, bytes: 2048,
    items: [{ sessionId: 's1', title: '' }, { sessionId: 's2' }],
  }, { s1: '前端联调会话' }, now)
  assert.equal(audit.title, '将 3 个对话移入回收站')
  assert.equal(audit.preview, '前端联调会话 等')
  assert.equal(audit.tone, 'warn')
  assert.equal(audit.actorLabel, '自动巡检')
  assert.equal(audit.timeText, '3 分钟前')

  const policyAudit = core.describeAuditEntry({ at: now, action: 'policy', workspaceOverrides: 2 }, {})
  assert.equal(policyAudit.preview, '含 2 个工作区独立规则')
  assert.equal(core.describeAuditEntry({ action: 'purge', count: 2 }, {}).tone, 'danger')
})

test('tabSwitchDirection returns direction from tab order and handles edge cases', () => {
  const order = ['compact', 'tidy', 'trash']
  assert.equal(core.tabSwitchDirection('compact', 'tidy', order), 1)
  assert.equal(core.tabSwitchDirection('compact', 'trash', order), 1)
  assert.equal(core.tabSwitchDirection('trash', 'compact', order), -1)
  assert.equal(core.tabSwitchDirection('tidy', 'compact', order), -1)
  assert.equal(core.tabSwitchDirection('tidy', 'tidy', order), 1)
  assert.equal(core.tabSwitchDirection('unknown', 'tidy', order), 1)
})

test('handoff option label helpers never duplicate id or bake （当前） into labels', () => {
  assert.deepEqual(core.presetOptionParts({ id: 'squad', name: '小队模式' }), { label: '小队模式', sub: 'squad' })
  assert.deepEqual(core.presetOptionParts({ id: 'squad', name: 'squad' }), { label: 'squad', sub: '' })
  assert.deepEqual(core.presetOptionParts({ id: 'custom' }), { label: 'custom', sub: '' })
  assert.deepEqual(core.modelOptionParts({ id: 'subq-savant-1.4-free', name: 'subq-savant-1.4-free' }), { label: 'subq-savant-1.4-free', sub: '' })
  assert.deepEqual(core.modelOptionParts({ id: 'm1', name: 'Flash 2.1' }), { label: 'Flash 2.1', sub: 'm1' })
  assert.equal(core.effortLabelText({ id: 'max', name: 'max' }), 'max')
  assert.equal(core.effortLabelText({ id: 'high', name: 'High' }), 'High')
  assert.equal(core.effortLabelText({ id: 'low' }), 'low')
})

test('pickInitialEffort always picks a valid chip from options', () => {
  const list = [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }, { id: 'max', name: 'Max' }]
  assert.equal(core.pickInitialEffort(list, 'max', 'low'), 'max')
  assert.equal(core.pickInitialEffort(list, '', 'low'), 'low')
  assert.equal(core.pickInitialEffort(list, '', ''), 'high')
  assert.equal(core.pickInitialEffort(list, 'missing', 'also-missing'), 'high')
  assert.equal(core.pickInitialEffort([], '', ''), '')
})
