// 前端渲染层：回退/重试标记的兜底区间、无 anchorSeq 节点的回合兜底、工具现状胶囊的可见性判定。
// 这些纯函数由 client/index.js 暴露在 globalThis.__ktRewindInternals，浏览器里无副作用。
import test from 'node:test'
import assert from 'node:assert/strict'

await import('../client/index.js')
const core = globalThis.__ktRewindInternals

const REWIND_TEXT = '此前的对话已在此处回退；被移除的消息不再属于当前上下文，请不要复述或引用它们。'
const RETRY_TEXT = '本轮已重试：此处之前的一次模型回复与工具过程已被移除，请根据紧随其后的用户问题重新作答，不要复述旧回复。'
const DELETE_TURN_TEXT = '此处的一轮对话（含提问、助手回复与工具过程）已被删除，不再进入当前上下文。'
const loc = (turn, step) => ({ kind: 'step', turn: { turn, step: step || 1 } })
// 与 buildMarkerState（client/index.js）产出的节点 data 同形：{ seq, startSeq, endSeq, text }。
const markerData = (seq, startSeq, endSeq, text) => ({ seq, startSeq, endSeq, text })

test('回退标记把 endSeq 抬到 markerSeq - 1（历史会话无 hide-range 记录时的兜底）', () => {
  const nodes = [
    { key: 'user:a', kind: 'user', anchorSeq: 10, location: loc(1) },
    { key: 'card:err', kind: 'assistant-step', anchorSeq: 14, location: loc(2) },
    { key: 'marker', kind: 'kt-rewind-marker', anchorSeq: 25, location: loc(2), data: markerData(25, 12, 20, REWIND_TEXT) },
  ]
  const out = core.computeEffectiveUiRanges(nodes, [{ startSeq: 12, endSeq: 20, markerSeq: 25 }])
  assert.equal(out.length, 1)
  assert.equal(out[0].startSeq, 12)
  assert.equal(out[0].endSeq, 24, '回退标记之前的残留卡片必须一并隐藏')
  assert.equal(out[0].turn, 2, '回退标记同样写入回合号，兜底该轮没有 anchorSeq 的残留卡片')

  const keys = core.computeHiddenNodeKeys([
    ...nodes,
    { key: 'card:between', kind: 'assistant-step', anchorSeq: 22, location: loc(2) },
  ], out)
  assert.ok(keys.includes('card:between'), '标记之前、旧 endSeq 之后的卡片要隐藏')
  assert.ok(!keys.includes('marker'), '回退分隔条本身保持可见')
})

test('重试标记把 endSeq 抬到 markerSeq - 1', () => {
  const nodes = [
    { key: 'user:a', kind: 'user', anchorSeq: 30, location: loc(3) },
    { key: 'marker', kind: 'kt-rewind-marker', anchorSeq: 40, location: loc(3), data: markerData(40, 30, 34, RETRY_TEXT) },
  ]
  const out = core.computeEffectiveUiRanges(nodes, [{ startSeq: 30, endSeq: 34, markerSeq: 40 }])
  assert.equal(out[0].endSeq, 39, '重试标记之前的旧回复与工具过程必须一并隐藏')
  assert.equal(out[0].turn, 3, '重试是整轮移除，需要回合号兜底')
})

test('非回退/重试/删除类标记不做区间扩展', () => {
  const nodes = [
    { key: 'a', kind: 'user', anchorSeq: 10 },
    { key: 'm', kind: 'kt-rewind-marker', anchorSeq: 25, data: markerData(25, 15, 20, '已回退') },
  ]
  const out = core.computeEffectiveUiRanges(nodes, [{ startSeq: 15, endSeq: 20, markerSeq: 25 }])
  assert.equal(out[0].endSeq, 20)
})

test('没有 anchorSeq 的过程卡按 location.turn 落在被遮蔽轮次时隐藏', () => {
  const nodes = [
    { key: 't21-ai', kind: 'assistant-step', anchorSeq: 1502, location: loc(21) },
    { key: 't22-user', kind: 'user', anchorSeq: 1512, location: loc(22) },
    { key: 't22-err-no-anchor', kind: 'assistant-step', location: loc(22) },
    { key: 't22-fail-no-anchor', kind: 'turn-tail', location: { kind: 'turn', turn: { turn: 22, step: 0 } } },
    { key: 't23-user', kind: 'user', anchorSeq: 1527, location: loc(23) },
    { key: 't23-card-no-anchor', kind: 'assistant-step', location: loc(23) },
    {
      key: 'marker', kind: 'kt-rewind-marker', anchorSeq: 1521, location: { kind: 'session' },
      data: markerData(1521, 1512, 1514, DELETE_TURN_TEXT),
    },
  ]
  const uiRanges = core.computeEffectiveUiRanges(nodes, [{ startSeq: 1512, endSeq: 1514, markerSeq: 1521 }])
  assert.equal(uiRanges[0].turn, 22)
  assert.equal(uiRanges[0].endSeq, 1520, '删除整轮同样抬到 markerSeq - 1')
  const keys = core.computeHiddenNodeKeys(nodes, uiRanges)
  assert.ok(keys.includes('t22-err-no-anchor'), '无 anchorSeq 的失败过程卡要隐藏')
  assert.ok(keys.includes('t22-fail-no-anchor'), '无 anchorSeq 的回合尾部卡片要隐藏')
  assert.ok(!keys.includes('t23-card-no-anchor'), '后续回合的无 anchorSeq 卡片不隐藏')
  assert.ok(!keys.includes('marker'), '分隔条自身不因回合匹配隐藏')
})

test('rewind-to 保留的选中消息与被移除节点同轮时不被回合兜底隐藏', () => {
  const nodes = [
    { key: 't3-user-kept', kind: 'user', anchorSeq: 100, location: loc(3) },
    { key: 't3-ai-removed', kind: 'assistant-step', anchorSeq: 110, location: loc(3) },
    { key: 'marker', kind: 'kt-rewind-marker', anchorSeq: 130, location: loc(3), data: markerData(130, 110, 110, REWIND_TEXT) },
  ]
  const uiRanges = core.computeEffectiveUiRanges(nodes, [{ startSeq: 110, endSeq: 110, markerSeq: 130 }])
  assert.equal(uiRanges[0].endSeq, 129)
  assert.equal(uiRanges[0].turn, 3, '被移除节点所在回合仍写入回合号，用于兜底该轮无 anchorSeq 的残留卡片')
  const keys = core.computeHiddenNodeKeys(nodes, uiRanges)
  assert.ok(keys.includes('t3-ai-removed'), '选中消息之后的回复要隐藏')
  assert.ok(!keys.includes('t3-user-kept'), '「回退到此」必须保留选中的那条消息')
  assert.ok(!keys.includes('marker'), '分隔条保持可见')
})

test('工具现状胶囊只在异常或需要用户处理时出现', () => {
  assert.equal(typeof core.toolStatusPillVisible, 'function', 'toolStatusPillVisible 需要导出供单测')
  const healthy = {
    totalTools: 18, mcpActiveCount: 2, mcpErrorCount: 0, mcpTotalCount: 2, nonMcpToolCount: 16,
    servers: [
      { serverName: 'figma', mountedStatus: 'connected', activeForSession: true, sessionDenied: false, toolCount: 6 },
      { serverName: 'magpie', mountedStatus: 'connected', activeForSession: true, sessionDenied: false, toolCount: 4 },
    ],
    tools: [{ name: 'bash', enabled: true }, { name: 'read', enabled: true }],
  }
  assert.equal(core.toolStatusPillVisible(healthy), false, '正常态不占 dock 行，把这一行留给上下文环形表')
  assert.equal(core.toolStatusPillVisible(null), false)
  assert.equal(core.toolStatusPillVisible(undefined), false)
  assert.equal(core.toolStatusPillVisible({}), false)

  assert.equal(core.toolStatusPillVisible({ ...healthy, mcpErrorCount: 1 }), true, '挂载失败要提示')
  assert.equal(core.toolStatusPillVisible({
    ...healthy,
    servers: [{ serverName: 'figma', mountedStatus: 'mounting', activeForSession: false }],
  }), true, '挂载中要提示')
  assert.equal(core.toolStatusPillVisible({
    ...healthy,
    servers: [{ serverName: 'figma', mountedStatus: 'error', mountError: 'spawn ENOENT' }],
  }), true, 'mountError 要提示')
  assert.equal(core.toolStatusPillVisible({
    ...healthy,
    servers: [{ serverName: 'figma', mountedStatus: 'connected', activeForSession: false, sessionDenied: true }],
  }), true, '本会话收回 MCP 后仍要保留恢复入口')
  assert.equal(core.toolStatusPillVisible({
    ...healthy,
    tools: [{ name: 'bash', enabled: false }],
  }), true, '本会话禁用工具后仍要保留恢复入口')
})

// DSH 把一整个 step run 包在 ChatGroupSeat 里，其根元素只有 data-chat-group-key /
// data-chat-anchor-key / data-chat-turn（ChatGroupSeat.tsx:195-196），没有 data-chat-node-key，
// 所以成员全 display:none 后组头文案（ProcessGroupHeader）仍在流里。整轮被移除时必须
// 按轮号把组容器一起隐藏；只隐藏部分节点的轮次不能连累同轮保留的消息。
test('整轮节点全隐藏时按轮号隐藏工具过程分组容器', () => {
  const nodes = [
    { key: 'user:a', kind: 'user', anchorSeq: 13, location: loc(1) },
    // turn-process 控制行用合成 anchorSeq（controlAnchorSeq - 0.1），仍在轮内
    { key: 'turn-process', kind: 'turn-process', anchorSeq: 12.9, location: { kind: 'turn', turn: { turn: 1 } } },
    { key: 'card:1', kind: 'assistant-step', anchorSeq: 20, location: loc(1) },
    { key: 'tool:1', kind: 'tool-call', anchorSeq: 30, location: loc(1) },
    { key: 'card:2', kind: 'assistant-step', anchorSeq: 687, location: loc(1) },
    { key: 'user:b', kind: 'user', anchorSeq: 700, location: loc(2) },
    { key: 'card:3', kind: 'assistant-step', anchorSeq: 710, location: loc(2) },
  ]
  const uiRanges = core.computeEffectiveUiRanges(nodes, [{ startSeq: 13, endSeq: 687, markerSeq: 693 }])
  const hiddenKeys = core.computeHiddenNodeKeys(nodes, uiRanges)
  const turns = core.computeFullyHiddenTurns(nodes, hiddenKeys, uiRanges)
  assert.ok(turns.has(1), '第 1 轮所有节点都在隐藏集合里')
  assert.ok(!turns.has(2), '第 2 轮仍有可见节点')

  const css = core.buildHideCss(hiddenKeys, turns)
  assert.ok(css.includes('[data-chat-group-key][data-chat-turn="1"]{display:none !important;}'),
    '整轮隐藏时组容器要按轮号一并隐藏，否则旧汇总文案的组头留在界面上')
  assert.ok(css.includes('[data-chat-node-key="user:a"]{display:none !important;}'), '原有的节点级隐藏规则不变')
  assert.ok(!css.includes('[data-chat-group-key][data-chat-turn="2"]'), '未整轮隐藏的轮次不隐藏组容器')
})

test('只隐藏该轮部分节点时不隐藏工具过程分组容器（回退到此保留同轮消息）', () => {
  const nodes = [
    // 第 3 轮：选中消息留在界面上，它之后的回复被移除（回退到此）
    { key: 'user:kept', kind: 'user', anchorSeq: 100, location: loc(3) },
    { key: 'card:kept', kind: 'assistant-step', anchorSeq: 105, location: loc(3) },
    { key: 'card:removed', kind: 'assistant-step', anchorSeq: 110, location: loc(3) },
    { key: 'marker', kind: 'kt-rewind-marker', anchorSeq: 130, location: loc(3), data: markerData(130, 110, 110, REWIND_TEXT) },
    // 第 5 轮：完全不在隐藏区间内
    { key: 'card:visible', kind: 'assistant-step', anchorSeq: 500, location: loc(5) },
  ]
  const uiRanges = core.computeEffectiveUiRanges(nodes, [{ startSeq: 110, endSeq: 110, markerSeq: 130 }])
  const hiddenKeys = core.computeHiddenNodeKeys(nodes, uiRanges)
  assert.ok(hiddenKeys.includes('card:removed'), '移除的卡片要隐藏')
  assert.ok(!hiddenKeys.includes('user:kept'), '同轮选中的消息保留')
  const turns = core.computeFullyHiddenTurns(nodes, hiddenKeys, uiRanges)
  assert.equal(turns.size, 0, '同轮还有保留的消息（含回退分隔条所在轮），不能整轮隐藏')
  assert.ok(!core.buildHideCss(hiddenKeys, turns).includes('[data-chat-group-key]'),
    '部分隐藏不能输出组容器规则，否则会连累同轮保留的消息')
})
