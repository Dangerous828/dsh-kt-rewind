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
    'listCheckpoints', 'rewindTo', 'retryTurn', 'deleteMessage', 'deleteTurn', 'withdrawMessage', 'undo',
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

test('formatTokenCount formats small and large token estimates', () => {
  assert.equal(core.formatTokenCount(51900), '51.9K')
  assert.equal(core.formatTokenCount(950), '950')
  assert.equal(core.formatTokenCount(0), '0')
  assert.equal(core.formatTokenCount(1000), '1K')
  assert.equal(core.formatTokenCount(1500), '1.5K')
  assert.equal(core.formatTokenCount(1250000), '1.3M')
  assert.equal(core.formatTokenCount(undefined), '0')
  assert.equal(core.formatTokenCount(-10), '0')
})

test('contextGuardBannerItems filters by switches, mode, thresholds and dismissed map', () => {
  const figmaAsk = { serverName: 'figma', displayName: 'Figma', mode: 'ask', toolCount: 4, estimatedTokens: 4000, acknowledged: false }
  const heavyAsk = { serverName: 'magpie', displayName: 'Magpie', mode: 'ask', toolCount: 18, estimatedTokens: 20000, acknowledged: false }
  const lightAsk = { serverName: 'tiny', displayName: 'Tiny', mode: 'ask', toolCount: 3, estimatedTokens: 3000, acknowledged: false }
  const autoUnacked = { serverName: 'context7', displayName: 'Context7', mode: 'auto', toolCount: 4, estimatedTokens: 3600, acknowledged: false }
  const autoHeavy = { serverName: 'playwright', displayName: 'Playwright', mode: 'auto', toolCount: 12, estimatedTokens: 12000, acknowledged: false }
  const autoAcked = { serverName: 'github', displayName: 'GitHub', mode: 'auto', toolCount: 30, estimatedTokens: 30000, acknowledged: true }
  const keepHeavy = { serverName: 'jira', displayName: 'Jira', mode: 'keep', toolCount: 40, estimatedTokens: 40000, acknowledged: true }
  const data = {
    enabled: true,
    askOnSession: true,
    minTools: 10,
    servers: [figmaAsk, heavyAsk, lightAsk, autoUnacked, autoHeavy, autoAcked, keepHeavy],
  }
  assert.deepEqual(core.contextGuardBannerItems(data, {}), [heavyAsk, autoHeavy], 'figma 不再特判，ask/auto 都受 minTools 约束')
  assert.deepEqual(core.contextGuardBannerItems(data, undefined), [heavyAsk, autoHeavy])
  assert.deepEqual(core.contextGuardBannerItems(data, { figma: true }), [heavyAsk, autoHeavy])
  assert.deepEqual(core.contextGuardBannerItems(data, new Set(['magpie'])), [autoHeavy])
  assert.deepEqual(core.contextGuardBannerItems({ ...data, minTools: 4 }, {}), [figmaAsk, heavyAsk, autoUnacked, autoHeavy], '阈值降到 4 时 figma 与轻量 auto 才进入')
  assert.deepEqual(core.contextGuardBannerItems({ ...data, minTools: 0 }, {}), [figmaAsk, heavyAsk, lightAsk, autoUnacked, autoHeavy], 'minTools=0 生效，不回落为 10')
  assert.deepEqual(core.contextGuardBannerItems({ ...data, enabled: false }), [])
  assert.deepEqual(core.contextGuardBannerItems({ ...data, askOnSession: false }), [])
  assert.deepEqual(core.contextGuardBannerItems(null), [])
  assert.deepEqual(core.contextGuardBannerItems({ enabled: true, askOnSession: true }), [])
  const unmanagedAsk = { serverName: 'runtime-injected', displayName: 'Runtime', mode: 'ask', toolCount: 50, estimatedTokens: 50000, canManage: false }
  assert.deepEqual(core.contextGuardBannerItems({ enabled: true, askOnSession: true, minTools: 10, servers: [unmanagedAsk, heavyAsk] }, {}), [heavyAsk])
  assert.deepEqual(core.contextGuardBannerItems({ enabled: true, askOnSession: true, minTools: 10, servers: [{ ...heavyAsk, canManage: true }] }, {}), [{ ...heavyAsk, canManage: true }])
})

test('contextGuardMinTools keeps 0 as a valid threshold and falls back to 10 only for invalid values', () => {
  assert.equal(core.contextGuardMinTools({ minTools: 0 }), 0)
  assert.equal(core.contextGuardMinTools({ minTools: '0' }), 0)
  assert.equal(core.contextGuardMinTools({ minTools: 4 }), 4)
  assert.equal(core.contextGuardMinTools({ minTools: 10 }), 10)
  assert.equal(core.contextGuardMinTools({ minTools: -1 }), 10)
  assert.equal(core.contextGuardMinTools({ minTools: 'abc' }), 10)
  assert.equal(core.contextGuardMinTools({ minTools: null }), 10)
  assert.equal(core.contextGuardMinTools(null), 10)
})

test('contextGuardStatusItems filters acknowledged auto mount states without askOnSession gate', () => {
  const autoIdle = { serverName: 'idle', displayName: 'Idle', mode: 'auto', acknowledged: true, mountedStatus: 'unmounted', activeForSession: false }
  const autoLoading = { serverName: 'loading', displayName: 'Loading', mode: 'auto', acknowledged: true, mountedStatus: 'loading', activeForSession: false }
  const autoConnected = { serverName: 'conn', displayName: 'Conn', mode: 'auto', acknowledged: true, mountedStatus: 'connected', activeForSession: true, toolCount: 12 }
  const autoError = { serverName: 'err', displayName: 'Err', mode: 'auto', acknowledged: true, mountedStatus: 'error', mountError: 'boom' }
  const autoUnacked = { serverName: 'unacked', displayName: 'Unacked', mode: 'auto', acknowledged: false, mountedStatus: 'loading' }
  const keepConnected = { serverName: 'keep', displayName: 'Keep', mode: 'keep', acknowledged: true, mountedStatus: 'connected', activeForSession: true }
  const data = {
    enabled: true,
    askOnSession: false,
    servers: [autoIdle, autoLoading, autoConnected, autoError, autoUnacked, keepConnected],
  }
  assert.deepEqual(core.contextGuardBannerItems(data, {}), [])
  assert.deepEqual(core.contextGuardStatusItems(data, {}), [autoLoading, autoConnected, autoError])
  assert.deepEqual(core.contextGuardStatusItems({ ...data, askOnSession: true }, {}), [autoLoading, autoConnected, autoError])
  assert.deepEqual(core.contextGuardStatusItems({ ...data, enabled: false }, {}), [])
  assert.deepEqual(core.contextGuardStatusItems(data, { 'err:error': true }), [autoLoading, autoConnected])
  assert.deepEqual(core.contextGuardStatusItems(data, new Set(['err:error'])), [autoLoading, autoConnected])
  assert.deepEqual(core.contextGuardStatusItems(data, { 'conn:connected': true }), [autoLoading, autoError])
  assert.deepEqual(core.contextGuardStatusItems(data, new Set(['loading:loading'])), [autoConnected, autoError])
  assert.deepEqual(core.contextGuardStatusItems(null, {}), [])
  assert.deepEqual(core.contextGuardStatusItems({ enabled: true }, {}), [])

  const onlyIdle = { enabled: true, askOnSession: true, servers: [autoIdle] }
  assert.deepEqual(core.contextGuardBannerItems(onlyIdle, {}), [])
  assert.deepEqual(core.contextGuardStatusItems(onlyIdle, {}), [])
})

test('contextGuardStatusActions / dismiss / prune: connected status bar can be closed without unloading', () => {
  assert.deepEqual(core.contextGuardStatusActions('connected'), ['unload', 'dismiss'])
  assert.deepEqual(core.contextGuardStatusActions('loading'), ['dismiss'])
  assert.deepEqual(core.contextGuardStatusActions('error'), ['retry', 'dismiss'])
  assert.deepEqual(core.contextGuardStatusActions('unmounted'), [])

  const conn = { serverName: 'magpie', displayName: 'Magpie', mode: 'auto', acknowledged: true, mountedStatus: 'connected', activeForSession: true, toolCount: 3 }
  const data = { enabled: true, askOnSession: false, servers: [conn] }
  const dismissed = core.contextGuardDismissStatus({}, 'magpie', 'connected')
  assert.equal(dismissed['magpie:connected'], true)
  assert.deepEqual(core.contextGuardStatusItems(data, dismissed), [], '关闭后 connected 状态条隐藏，5 秒刷新拿到同一状态仍保持隐藏')
  assert.deepEqual(core.contextGuardStatusItems(data, {}), [conn])

  assert.equal(core.contextGuardPruneDismissed(dismissed, [conn]), dismissed, '状态未变时保留关闭记录')
  assert.deepEqual(core.contextGuardPruneDismissed(dismissed, [{ ...conn, mountedStatus: 'unmounted' }]), {}, '断开后清理')
  assert.deepEqual(core.contextGuardPruneDismissed(dismissed, [{ ...conn, activeForSession: false }]), {}, '本会话失效后清理')
  assert.deepEqual(core.contextGuardPruneDismissed(dismissed, [{ ...conn, mountedStatus: 'error' }]), {}, '出错后清理，恢复连接会重新提示')

  const mixed = { 'magpie:error': true, 'magpie:connected': true, unrelated: true }
  assert.deepEqual(core.contextGuardPruneDismissed(mixed, [conn]), { 'magpie:connected': true, unrelated: true })
  assert.equal(core.contextGuardPruneDismissed(null, [conn]), null)
  assert.equal(core.contextGuardPruneDismissed(mixed, null), mixed)
})

test('contextGuardPendingCount and parseContextGuardTriggers helpers', () => {
  assert.equal(core.contextGuardPendingCount(null), 0)
  assert.equal(core.contextGuardPendingCount({
    servers: [
      { serverName: 'a', mode: 'ask', acknowledged: false },
      { serverName: 'b', mode: 'auto', acknowledged: false },
      { serverName: 'c', mode: 'keep', acknowledged: true },
    ],
  }), 2)
  assert.deepEqual(core.parseContextGuardTriggers(' Figma, figma.com，FIGMA\n'), ['figma', 'figma.com'])
  assert.deepEqual(core.parseContextGuardTriggers(''), [])
  assert.deepEqual(core.parseContextGuardTriggers(null), [])
})

test('mergeTitles merges by id, keeps old entries, skips empty values and never mutates inputs', () => {
  const current = { a: '标题 A', b: '标题 B' }
  const incoming = { b: '标题 B2', c: '标题 C', d: '' }
  const merged = core.mergeTitles(current, incoming)
  assert.deepEqual(merged, { a: '标题 A', b: '标题 B2', c: '标题 C' })
  assert.deepEqual(current, { a: '标题 A', b: '标题 B' }, 'current 不被修改')
  assert.deepEqual(incoming, { b: '标题 B2', c: '标题 C', d: '' }, 'incoming 不被修改')
  assert.notEqual(merged, current)
  assert.deepEqual(core.mergeTitles(null, undefined), {})
  assert.deepEqual(core.mergeTitles(undefined, { a: 'x' }), { a: 'x' })
  assert.deepEqual(core.mergeTitles({ a: 'x' }, null), { a: 'x' })
  assert.deepEqual(core.mergeTitles({ a: 'x' }, { a: '' }), { a: 'x' })
  assert.deepEqual(core.mergeTitles(['bad'], 'bad'), {})
})

test('chunkTitleRequests splits by size (default 100), preserves order and never mutates input', () => {
  const items = Array.from({ length: 410 }, (_, i) => ({ id: `s${i}` }))
  const chunks = core.chunkTitleRequests(items)
  assert.equal(chunks.length, 5)
  assert.deepEqual(chunks.map((c) => c.length), [100, 100, 100, 100, 10])
  assert.deepEqual(chunks.flat(), items)
  assert.deepEqual(chunks[0][0], { id: 's0' })
  assert.equal(items.length, 410, 'input 不被修改')
  assert.deepEqual(core.chunkTitleRequests([1, 2, 3, 4, 5], 2), [[1, 2], [3, 4], [5]])
  assert.deepEqual(core.chunkTitleRequests([], 100), [])
  assert.deepEqual(core.chunkTitleRequests(null), [])
  assert.deepEqual(core.chunkTitleRequests('bad'), [])
  assert.deepEqual(core.chunkTitleRequests([1, 2], 0), [[1, 2]], '非法 size 回退默认 100')
})

test('buildPreserveAgentPrompt includes target path, write instructions and user input tail', () => {
  const p = '/Users/someone/.dsh/kt-rewind/compaction-preserve.md'
  const text = core.buildPreserveAgentPrompt(p)
  assert.ok(text.includes(p), '包含传入的 preservePath')
  assert.ok(text.includes('KT Rewind') && text.includes('必须保留的内容'))
  assert.ok(text.includes('文件写入工具') && text.includes('preserveDocSet'), '说明可直接写入的方式')
  assert.ok(text.includes('逐字追加') && text.includes('交接指南'))
  assert.ok(text.includes('先读取') && text.includes('每行一条') && text.includes('回读确认'))
  assert.ok(text.endsWith('\n\n我想加入的规则：\n'), '以用户输入区结尾，光标落在末尾')
  const fallback = core.buildPreserveAgentPrompt('')
  assert.ok(fallback.includes('compaction-preserve.md'))
})

function createMemoryStorage(options = {}) {
  const map = new Map()
  return {
    get length() { return map.size },
    key(i) { return Array.from(map.keys())[i] ?? null },
    getItem(k) { return map.has(k) ? map.get(k) : null },
    setItem(k, v) {
      if (options.failSet) throw new Error('QuotaExceededError')
      map.set(k, String(v))
    },
    removeItem(k) { map.delete(k) },
    dump() { return Object.fromEntries(map) },
  }
}

test('createRequestGate / contextGuardResponseCurrent: only latest request for the current session is accepted', () => {
  const gate = core.createRequestGate()
  const first = gate.next()
  assert.equal(gate.isCurrent(first), true)
  const second = gate.next()
  assert.equal(gate.isCurrent(first), false, '新请求开始后旧请求作废')
  assert.equal(gate.isCurrent(second), true)
  gate.invalidate()
  assert.equal(gate.isCurrent(second), false, '切会话 invalidate 后旧响应作废')

  const fresh = core.createRequestGate()
  const token = fresh.next()
  assert.equal(core.contextGuardResponseCurrent(token, fresh, 's1', 's1'), true)
  assert.equal(core.contextGuardResponseCurrent(token, fresh, 's1', 's2'), false, '会话不一致丢弃')
  assert.equal(core.contextGuardResponseCurrent(999, fresh, 's1', 's1'), false, '旧序号丢弃')
  assert.equal(core.contextGuardResponseCurrent(token, null, 's1', 's1'), false)
  const newer = fresh.next()
  assert.equal(core.contextGuardResponseCurrent(token, fresh, 's1', 's1'), false)
  assert.equal(core.contextGuardResponseCurrent(newer, fresh, 's1', 's1'), true)
})

test('contextGuard closed storage: round-trip all statuses, session isolation, corrupt JSON and quota failures', () => {
  const storage = createMemoryStorage()
  assert.equal(core.contextGuardClosedStorageKey('s1'), 'kt-rewind:cg-dismissed:s1')
  assert.deepEqual(core.readContextGuardClosed('s1', storage), {}, '无记录返回空对象')

  const written = core.writeContextGuardClosed('s1', { 'magpie:connected': true, 'figma:error': true, 'other:loading': true, 'noColon': true, 'off:connected': false }, storage)
  assert.equal(written, true)
  assert.deepEqual(core.readContextGuardClosed('s1', storage), {
    'magpie:connected': true,
    'figma:error': true,
    'other:loading': true,
  }, 'connected/error/loading 全部持久化，非法 key 与 false 被忽略')
  assert.deepEqual(core.readContextGuardClosed('s2', storage), {}, '两个 sessionId 隔离')
  core.writeContextGuardClosed('s2', { 'jira:connected': true }, storage)
  assert.deepEqual(core.readContextGuardClosed('s1', storage)['magpie:connected'], true)
  assert.deepEqual(core.readContextGuardClosed('s2', storage), { 'jira:connected': true })

  assert.equal(core.writeContextGuardClosed('s1', {}, storage), true)
  assert.equal(storage.getItem('kt-rewind:cg-dismissed:s1'), null, '空 map 移除 key')

  storage.setItem('kt-rewind:cg-dismissed:broken', '{bad json')
  assert.deepEqual(core.readContextGuardClosed('broken', storage), {}, '损坏 JSON 回退空对象')
  storage.setItem('kt-rewind:cg-dismissed:array', '[1,2]')
  assert.deepEqual(core.readContextGuardClosed('array', storage), {}, '非对象回退空对象')

  storage.setItem('kt-rewind:cg-connected:legacy', JSON.stringify({ figma: true }))
  assert.deepEqual(core.readContextGuardClosed('legacy', storage), { 'figma:connected': true }, '旧 key 兼容读取')
  core.writeContextGuardClosed('legacy', { 'figma:connected': true }, storage)
  assert.equal(storage.getItem('kt-rewind:cg-connected:legacy'), null, '写入后清理旧 key')

  const failing = createMemoryStorage({ failSet: true })
  assert.equal(core.writeContextGuardClosed('s1', { 'a:connected': true }, failing), false, 'setItem 抛 quota 异常返回 false 不抛出')
  assert.equal(core.writeContextGuardClosed('s1', { 'a:connected': true }, null) === false || core.writeContextGuardClosed('s1', { 'a:connected': true }, { getItem() { return null }, setItem() { throw new Error('quota') } }), true)
})

test('pruneContextGuardClosedStorage removes orphan keys and keeps active sessions', () => {
  const storage = createMemoryStorage()
  core.writeContextGuardClosed('keep', { 'a:connected': true }, storage)
  core.writeContextGuardClosed('orphan', { 'b:error': true }, storage)
  storage.setItem('kt-rewind:cg-connected:legacy-orphan', JSON.stringify({ c: true }))
  storage.setItem('unrelated-key', 'x')
  const removed = core.pruneContextGuardClosedStorage(new Set(['keep']), storage)
  assert.deepEqual(removed.sort(), ['kt-rewind:cg-connected:legacy-orphan', 'kt-rewind:cg-dismissed:orphan'])
  assert.deepEqual(core.readContextGuardClosed('keep', storage), { 'a:connected': true })
  assert.equal(storage.getItem('kt-rewind:cg-dismissed:orphan'), null)
  assert.equal(storage.getItem('unrelated-key'), 'x', '不碰其他 key')
  assert.equal(core.removeContextGuardClosed('keep', storage), true)
  assert.deepEqual(core.readContextGuardClosed('keep', storage), {})
  assert.deepEqual(core.pruneContextGuardClosedStorage(['keep'], null), [])
})

test('contextGuardRestartNotice shows once until dismissed when loader cannot hot-enable', () => {
  assert.equal(core.contextGuardRestartNotice({ enabled: true, restartRequired: true, servers: [] }, {}), '已恢复全局挂载，重启 DSH 后生效')
  assert.equal(core.contextGuardRestartNotice({ enabled: true, servers: [{ serverName: 'figma', restartRequired: true }] }, {}), '已恢复全局挂载，重启 DSH 后生效')
  assert.equal(core.contextGuardRestartNotice({ enabled: true, restartRequired: true }, { __restartRequired__: true }), '')
  assert.equal(core.contextGuardRestartNotice({ enabled: false, restartRequired: true }, {}), '')
  assert.equal(core.contextGuardRestartNotice({ enabled: true, servers: [] }, {}), '')
})

test('summarizeBatchOutcome reports failures with counts and only reports success when something succeeded', () => {
  assert.equal(core.summarizeBatchOutcome('restore', 0, 0, []), null)
  assert.equal(core.summarizeBatchOutcome('purge', 2, 2, []).ok, true)
  assert.equal(core.summarizeBatchOutcome('restore', 2, 2, []).message, '已从回收站恢复 2 个对话')
  assert.equal(core.summarizeBatchOutcome('unarchive', 1, 1, []).message, '已撤销归档，找回 1 个对话')
  assert.equal(core.summarizeBatchOutcome('purge', 3, 3, []).message, '已永久清理 3 个回收站条目')
  assert.equal(core.summarizeBatchOutcome('purgeExpired', 2, 2, []).message, '已永久清理 2 个到期条目')

  const allFail = core.summarizeBatchOutcome('purge', 3, 0, ['boom', 'nope', 'bad'])
  assert.equal(allFail.ok, false)
  assert.equal(allFail.failCount, 3)
  assert.equal(allFail.message, '清理失败 3 个：boom')
  const partial = core.summarizeBatchOutcome('restore', 3, 1, ['denied'])
  assert.equal(partial.ok, false)
  assert.equal(partial.failCount, 2)
  assert.ok(partial.message.includes('恢复失败 2 个') && partial.message.includes('成功 1 个') && partial.message.includes('denied'))
  const zeroNoErrors = core.summarizeBatchOutcome('unarchive', 2, 0, [])
  assert.equal(zeroNoErrors.ok, false)
  assert.equal(zeroNoErrors.failCount, 2)
  assert.equal(zeroNoErrors.message, '找回失败 2 个')
})

test('normalizeHandoffImageType 归一化 jpg/大小写/空格并拒绝 svg、bmp 与空值', () => {
  assert.equal(core.normalizeHandoffImageType('image/jpg'), 'image/jpeg')
  assert.equal(core.normalizeHandoffImageType('  IMAGE/JPEG  '), 'image/jpeg')
  assert.equal(core.normalizeHandoffImageType('IMAGE/PNG'), 'image/png')
  assert.equal(core.normalizeHandoffImageType('image/webp'), 'image/webp')
  assert.equal(core.normalizeHandoffImageType('image/gif'), 'image/gif')
  assert.equal(core.normalizeHandoffImageType('image/svg+xml'), null)
  assert.equal(core.normalizeHandoffImageType('image/bmp'), null)
  assert.equal(core.normalizeHandoffImageType(''), null)
  assert.equal(core.normalizeHandoffImageType(null), null)
  assert.equal(core.normalizeHandoffImageType(undefined), null)
  assert.equal(core.HANDOFF_MAX_IMAGES, 6)
})

test('validateHandoffImageList 校验正常列表、清洗字段并拒绝非数组以外的非法输入', () => {
  assert.deepEqual(core.validateHandoffImageList(null), { ok: true, images: [] })
  assert.deepEqual(core.validateHandoffImageList('bad'), { ok: true, images: [] })

  const ok = core.validateHandoffImageList([
    { name: '  a.png\u0007  ', mediaType: 'image/jpg', data: ' Q U J D\n' },
    { name: '', mediaType: 'image/png', data: 'QUJD' },
    { name: 'x'.repeat(100), mediaType: 'image/webp', data: 'QUJD' },
  ])
  assert.equal(ok.ok, true)
  assert.equal(ok.images[0].mediaType, 'image/jpeg')
  assert.equal(ok.images[0].data, 'QUJD')
  assert.equal(ok.images[0].name, 'a.png')
  assert.equal(ok.images[1].name, 'image-2')
  assert.equal(ok.images[2].name.length, 80)

  const tooMany = core.validateHandoffImageList(Array.from({ length: 7 }, () => ({ name: 'a.png', mediaType: 'image/png', data: 'QUJD' })))
  assert.deepEqual(tooMany, { ok: false, error: '最多只能添加 6 张图片' })

  for (const badData of ['', 'abc', 'QUJD====', '!!!!', 'QUJD-+/']) {
    const bad = core.validateHandoffImageList([{ name: '坏图.png', mediaType: 'image/png', data: badData }])
    assert.equal(bad.ok, false)
    assert.ok(bad.error.includes('坏图.png'))
  }
  const badType = core.validateHandoffImageList([{ name: 'v.svg', mediaType: 'image/svg+xml', data: 'QUJD' }])
  assert.equal(badType.ok, false)
  assert.ok(badType.error.includes('v.svg'))
})

test('validateHandoffImageList 限制单张 12MB 与总计 30MB', () => {
  // base64 长度 * 0.75 为字节数；单张 12MB 对应 16777216 字符
  const overSingle = core.validateHandoffImageList([
    { name: 'big.png', mediaType: 'image/png', data: 'A'.repeat(16777216 + 4) },
  ])
  assert.equal(overSingle.ok, false)
  assert.ok(overSingle.error.includes('12MB') && overSingle.error.includes('big.png'))

  const elevenMbB64 = 'A'.repeat(Math.floor((11 * 1024 * 1024) / 0.75 / 4) * 4)
  const underSingle = core.validateHandoffImageList([
    { name: '1.png', mediaType: 'image/png', data: elevenMbB64 },
    { name: '2.png', mediaType: 'image/png', data: elevenMbB64 },
  ])
  assert.equal(underSingle.ok, true, '两张 11MB 合计 22MB 合法')

  const overTotal = core.validateHandoffImageList([
    { name: '1.png', mediaType: 'image/png', data: elevenMbB64 },
    { name: '2.png', mediaType: 'image/png', data: elevenMbB64 },
    { name: '3.png', mediaType: 'image/png', data: elevenMbB64 },
  ])
  assert.equal(overTotal.ok, false)
  assert.ok(overTotal.error.includes('30MB'))
})

test('mergeHandoffImages 按指纹去重并在超限时保留已有图片', () => {
  const make = (id, data) => ({ id, name: id + '.png', mediaType: 'image/png', data })
  const cur = [make('a', 'QUJD'), make('b', 'RUZH')]
  const merged = core.mergeHandoffImages(cur, [
    make('dupA', 'QUJD'),
    make('c', 'TVpX'),
    make('dupC2', 'TVpX'),
    { id: 'empty', data: '' },
  ])
  assert.equal(merged.error, undefined)
  assert.deepEqual(merged.images.map((x) => x.id), ['a', 'b', 'c'])
  assert.equal(cur.length, 2, '不修改原数组')

  assert.deepEqual(core.mergeHandoffImages(null, null), { images: [] })

  const existing = Array.from({ length: 5 }, (_, i) => make('old' + i, 'AAAA' + i))
  const adds = Array.from({ length: 4 }, (_, i) => make('new' + i, 'BBBB' + i))
  const capped = core.mergeHandoffImages(existing, adds)
  assert.equal(capped.images.length, 6)
  assert.equal(capped.error, '最多只能添加 6 张图片')
  assert.deepEqual(capped.images.slice(0, 5).map((x) => x.id), existing.map((x) => x.id), '已添加的 5 张全部保留')
  assert.equal(capped.images[5].id, 'new0')

  const customCap = core.mergeHandoffImages([make('x', '1111')], [make('y', '2222')], 1)
  assert.equal(customCap.images.length, 1)
  assert.equal(customCap.images[0].id, 'x')
  assert.equal(customCap.error, '最多只能添加 1 张图片')
})

test('toolStatusPillInfo 胶囊标签与小圆点状态按可用数/异常数正确切换', () => {
  assert.equal(core.toolStatusPillInfo(null).label, '工具现状')
  assert.equal(core.toolStatusPillInfo({ mcpActiveCount: 3, mcpErrorCount: 0 }).label, '工具现状 3')
  assert.equal(core.toolStatusPillInfo({ mcpActiveCount: 3, mcpErrorCount: 0 }).dotKind, 'active')
  assert.equal(core.toolStatusPillInfo({ mcpActiveCount: 1, mcpErrorCount: 1 }).dotKind, 'error')
})
test('toolServerStatusText 行状态文案优先区分挂载中/失败/已收回/可用/未挂载', () => {
  assert.equal(core.toolServerStatusText({ mountedStatus: 'mounting' }).text, '挂载中')
  assert.equal(core.toolServerStatusText({ mountedStatus: 'error' }).text, '挂载失败')
  assert.equal(core.toolServerStatusText({ sessionDenied: true, activeForSession: false }).text, '本会话已收回')
  assert.equal(core.toolServerStatusText({ activeForSession: true, mountedStatus: 'connected' }).text, '本会话可用')
  assert.equal(core.toolServerStatusText({ mode: 'auto', activeForSession: false }).text, '未挂载')
})

test('computeOverlayStackBottom 默认放在锚点上方 8px，存在更高兄弟横幅时自动抬升到其上方', () => {
  // vh=800, anchorTop=600 -> 默认 bottom = 208
  assert.equal(core.computeOverlayStackBottom(600, [], 800), 208)
  // 忽略高度为 0 的占位兄弟（我们的旧 slot 包壳）
  assert.equal(core.computeOverlayStackBottom(600, [{ top: 590, bottom: 590, height: 0, width: 600 }], 800), 208)
  // 兄弟横幅 bottom=540, top=500 -> 新 bottom 应在 (800 - (500-8)) = 308
  assert.equal(core.computeOverlayStackBottom(600, [{ top: 500, bottom: 540, height: 40, width: 600 }], 800), 308)
})

test('filterToolList 按名称与描述做不区分大小写过滤', () => {
  const list = [{ name: 'bash', description: 'Run shell commands' }, { name: 'read', description: 'Read text files' }, { name: 'web_search', description: 'Search web' }]
  assert.equal(core.filterToolList(list, '').length, 3)
  assert.equal(core.filterToolList(list, '  SHELL ').length, 1)
  assert.equal(core.filterToolList(list, 'read')[0].name, 'read')
  assert.equal(core.filterToolList(list, 'nonexistent').length, 0)
})

test('contextGuardConnectedAutoHideKey 只收集未关闭的 connected 服务器并去重排序（轮询不重置计时）', () => {
  const s1 = { serverName: 'magpie', mountedStatus: 'connected' }
  const s2 = { serverName: 'concat', mountedStatus: 'connected' }
  const s3 = { serverName: 'figma', mountedStatus: 'loading' }
  assert.equal(core.contextGuardConnectedAutoHideKey([s1, s3, s2], {}), 'concat,magpie')
  assert.equal(core.contextGuardConnectedAutoHideKey([s2, s1, s1], {}), 'concat,magpie')
  assert.equal(core.contextGuardConnectedAutoHideKey([s1, s2], core.contextGuardDismissStatus({}, 'magpie', 'connected')), 'concat')
  assert.equal(core.contextGuardConnectedAutoHideKey([], {}), '')
})

test('回退标记同样把区间抬到 markerSeq - 1，兜底历史会话残留卡片', () => {
  // 与 buildMarkerState 产出的节点 data 同形：{ seq, startSeq, endSeq, text }。
  const nodes = [{ key: 'a', anchorSeq: 10 }, { key: 'b', anchorSeq: 20 }, { key: 'm', anchorSeq: 25, data: { seq: 25, startSeq: 15, endSeq: 20, text: '此前的对话已在此处回退' } }]
  const ranges = [{ startSeq: 15, endSeq: 20, markerSeq: 25 }]
  assert.deepEqual(core.computeEffectiveUiRanges(nodes, ranges), [{ startSeq: 15, endSeq: 24, markerSeq: 25 }])
})

test('computeEffectiveUiRanges 按回合号隐藏删除整轮的无 anchorSeq 过程卡，排除 marker 自身与同轮保留消息', () => {
  const loc = (n) => ({ kind: 'step', turn: { turn: n, step: 1 } })
  const nodes = [
    { key: 't21-ai', anchorSeq: 1502, location: loc(21) },
    { key: 't22-kept', anchorSeq: 1505, location: loc(22) },
    { key: 't22-user', anchorSeq: 1512, location: loc(22) },
    // 没有 anchorSeq 的失败过程卡：只能靠回合号兜底。
    { key: 't22-fail-no-anchor', location: loc(22) },
    { key: 't22-err', anchorSeq: 1519, location: loc(22) },
    { key: 'marker', anchorSeq: 1521, location: loc(22), data: { seq: 1521, startSeq: 1512, endSeq: 1514, text: '此处的一轮对话（含提问、助手回复与工具过程）已被删除，不再进入当前上下文。' } },
    { key: 't23-user', anchorSeq: 1527, location: loc(23) },
  ]
  const uiRanges = core.computeEffectiveUiRanges(nodes, [{ startSeq: 1512, endSeq: 1514, markerSeq: 1521 }])
  assert.equal(uiRanges[0].turn, 22)
  assert.equal(uiRanges[0].endSeq, 1520, '删除整轮同样抬到 markerSeq - 1')
  const keys = core.computeHiddenNodeKeys(nodes, uiRanges)
  for (const k of ['t22-user', 't22-fail-no-anchor', 't22-err']) assert.ok(keys.includes(k), k)
  for (const k of ['t21-ai', 't22-kept', 'marker', 't23-user']) assert.ok(!keys.includes(k), '不应隐藏 ' + k)
})
