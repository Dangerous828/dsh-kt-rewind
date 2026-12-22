// client/index.js — dsh-kt-rewind（KT Rewind）浏览器半：消息级动作
// （撤回重发 / 删除单条 / 回退到此）、「已回退到此处」分隔条、旧行隐藏与降级。
//
// 无构建步骤：手写 window.__ModuleLoader__.load 客户端包（与底座设置面板同
// 形态），React 经 require('react') 由壳层提供。纯函数集中在文件顶部并通过
// globalThis.__ktRewindInternals 暴露给 node:test（浏览器里无副作用）。
//
// 对照 DSH 0.3.0-rc.4 真实源码：
// - 槽位声明：dsh-client-ui-chat/src/client/contract/slots.ts
//   （conversation.chat.user-actions / assistant-actions / conversation.chat.node）
// - 槽位注册：dsh-client-ui-message-feedback/src/client/index.ts（list 条目 id/order/inject）
// - 会话标准 props：dsh-client-ui-session/src/client/index.ts（sessionId/useProjection/useSession）
// - 分隔条先例：dsh-client-ui-chat/src/client/conversation-nodes/inherited-history.ts
// - 行 DOM 属性：dsh-client-ui-chat/src/client/chat/ChatNodeSeat.tsx（data-chat-node-key）
// - 输入框回填：dsh-client-ui-conversation/src/client/contract/input.ts（SessionInput.setDraft）

(function (globalScope) {
  'use strict'

  // ---------------------------------------------------------------------------
  // 纯函数区（可在 Node 下单测；不触碰 window/document）。
  // ---------------------------------------------------------------------------

  var PACKAGE = 'dsh-kt-rewind'
  var PROJECTION_KEY = 'kt-rewind'
  var MARKER_KIND = 'kt-rewind-marker'
  var COMPACT_KIND = 'kt-rewind-compact'
  var PLUGIN_SOURCE_KIND = 'plugin:kt-rewind'
  var COMPACT_SOURCE_KIND = 'plugin:kt-rewind-compact'

  function isFiniteNumber(value) {
    return typeof value === 'number' && isFinite(value)
  }

  function isRewindMarkerEvent(event) {
    return !!(event
      && event.type === 'user/message'
      && event.data
      && event.data.source
      && event.data.source.kind === PLUGIN_SOURCE_KIND
      && event.surfaceOp
      && event.surfaceOp.op === 'replace')
  }

  function isCompactDocEvent(event) {
    return !!(event
      && event.type === 'user/message'
      && event.data
      && event.data.source
      && event.data.source.kind === COMPACT_SOURCE_KIND
      && event.surfaceOp
      && event.surfaceOp.op === 'replace')
  }

  /** 投影 wire 形状 → 规范化区间数组（过滤坏项，按 startSeq 排序）。 */
  function extractHiddenRanges(projection) {
    if (!projection || typeof projection !== 'object') return []
    var list = Array.isArray(projection.hidden) ? projection.hidden : []
    var out = []
    for (var i = 0; i < list.length; i++) {
      var item = list[i]
      if (!item || typeof item !== 'object') continue
      var startSeq = item.startSeq
      var endSeq = item.endSeq
      if (!isFiniteNumber(startSeq) || !isFiniteNumber(endSeq)) continue
      if (endSeq < startSeq) continue
      out.push({
        startSeq: startSeq,
        endSeq: endSeq,
        markerSeq: isFiniteNumber(item.markerSeq) ? item.markerSeq : undefined,
      })
    }
    out.sort(function (a, b) {
      return a.startSeq - b.startSeq || a.endSeq - b.endSeq
    })
    return out
  }

  /** seq 是否落在任一 hidden 区间内（端点包含）。 */
  function isSeqHidden(ranges, seq) {
    if (!Array.isArray(ranges) || !isFiniteNumber(seq)) return false
    for (var i = 0; i < ranges.length; i++) {
      var range = ranges[i]
      if (seq >= range.startSeq && seq <= range.endSeq) return true
    }
    return false
  }

  /** 在给定用户消息 seq 中取未被隐藏的最大 seq（用于判断最后一条可见用户消息）。 */
  function lastVisibleUserSeqOf(userSeqs, ranges) {
    if (!Array.isArray(userSeqs)) return undefined
    var max
    for (var i = 0; i < userSeqs.length; i++) {
      var seq = userSeqs[i]
      if (!isFiniteNumber(seq)) continue
      if (isSeqHidden(ranges, seq)) continue
      if (max === undefined || seq > max) max = seq
    }
    return max
  }

  /**
   * 从 useChat 快照节点（ChatConversationViewNode[]）挑出应隐藏的节点 key。
   * anchorSeq 落在任一 hidden 区间内即隐藏；分隔条节点只在被后来的回退覆盖（其 seq 落在新区间）时隐藏。
   */
  function computeHiddenNodeKeys(nodes, ranges) {
    if (!Array.isArray(nodes) || !Array.isArray(ranges) || ranges.length === 0) return []
    var keys = []
    var seen = Object.create(null)
    for (var i = 0; i < nodes.length; i++) {
      var node = nodes[i]
      if (!node || typeof node.key !== 'string') continue
      if (!isFiniteNumber(node.anchorSeq)) continue
      if (!isSeqHidden(ranges, node.anchorSeq)) continue
      if (seen[node.key] === true) continue
      seen[node.key] = true
      keys.push(node.key)
    }
    return keys
  }

  /** projection.handoff → 规范化提示（无效返回 null）。 */
  function extractHandoffPrompt(projection) {
    if (!projection || typeof projection !== 'object') return null
    var raw = projection.handoff
    if (!raw || typeof raw !== 'object') return null
    if (typeof raw.to !== 'string' || raw.to === '') return null
    if (!isFiniteNumber(raw.seq)) return null
    return {
      to: raw.to,
      title: typeof raw.title === 'string' ? raw.title : '',
      seq: raw.seq,
      time: isFiniteNumber(raw.time) ? raw.time : 0,
      open: raw.open === true,
    }
  }

  /** 交接自动打开窗口（毫秒）；超期的记录不再自动跳转（避免刷新后旧记录反复跳）。 */
  var HANDOFF_OPEN_WINDOW_MS = 120000

  /**
   * 是否应自动打开新会话：open=true、未处理过同一 seq、记录在 120 秒窗口内。
   * @param {{to: string, seq: number, time: number, open: boolean} | null} handoff - 提示。
   * @param {number} now - 当前时间戳。
   * @param {number | undefined} lastSeq - 本标签页已处理过的 seq。
   * @returns {boolean} 是否打开。
   */
  function shouldAutoOpenHandoff(handoff, now, lastSeq) {
    if (!handoff || handoff.open !== true) return false
    if (isFiniteNumber(lastSeq) && lastSeq === handoff.seq) return false
    if (!isFiniteNumber(now)) return false
    if (!isFiniteNumber(handoff.time) || handoff.time <= 0) return false
    if (now - handoff.time > HANDOFF_OPEN_WINDOW_MS) return false
    return true
  }

  /** 子代理/侧边会话不提供交接入口（与 host 的 checkHandoffSourceHeader 同口径）。 */
  function isHandoffBlockedOrigin(origin) {
    return origin === 'subagent' || origin === 'side'
  }

  /** 字节数 → 人类可读文本（与宿主 formatBytes 同口径）。 */
  function formatBytesText(bytes) {
    var value = isFiniteNumber(Number(bytes)) ? Math.max(0, Number(bytes)) : 0
    if (value < 1024) return Math.trunc(value) + ' B'
    var units = ['KB', 'MB', 'GB', 'TB']
    var size = value / 1024
    var unit = 0
    while (size >= 1024 && unit < units.length - 1) { size /= 1024; unit += 1 }
    return (size >= 100 ? size.toFixed(0) : size.toFixed(1)) + ' ' + units[unit]
  }

  /** 会话 id / 回收站 id 的短展示。 */
  function shortIdText(id, length) {
    var text = String(id == null ? '' : id).replace(/^session-/, '')
    var n = isFiniteNumber(length) && length > 0 ? Math.floor(length) : 8
    return text.length > n ? text.slice(0, n) + '…' : text
  }

  /** 时间戳 → 本地化短时间文本。 */
  function formatTimeText(ms) {
    if (!isFiniteNumber(ms) || ms <= 0) return '—'
    try {
      var d = new Date(ms)
      var pad = function (n) { return n < 10 ? '0' + n : String(n) }
      return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes())
    } catch {
      return '—'
    }
  }

  /** CSS 属性选择器字符串值转义（反斜杠 / 引号 / 控制空白）。 */
  function escapeCssAttributeValue(value) {
    return String(value)
      .replace(/\\/g, '\\\\')
      .replace(/"/g, '\\"')
      .replace(/\n/g, '\\a ')
      .replace(/\r/g, '\\d ')
      .replace(/\f/g, '\\c ')
      .split('\u0000').join('\uFFFD')
  }

  /** 生成隐藏旧行的样式表文本；空列表返回空串。 */
  function buildHideCss(keys) {
    if (!Array.isArray(keys) || keys.length === 0) return ''
    var parts = []
    for (var i = 0; i < keys.length; i++) {
      if (typeof keys[i] !== 'string' || keys[i] === '') continue
      parts.push('[data-chat-node-key="' + escapeCssAttributeValue(keys[i]) + '"]{display:none !important;}')
    }
    return parts.join('\n')
  }

  /** 取消息内容里的纯文本（user 的 type:'text' 与 assistant 的 kind:'text' 都兼容）。 */
  function textFromBlocks(blocks) {
    if (!Array.isArray(blocks)) return ''
    var parts = []
    for (var i = 0; i < blocks.length; i++) {
      var block = blocks[i]
      if (!block || typeof block !== 'object') continue
      if ((block.type === 'text' || block.kind === 'text') && typeof block.text === 'string') {
        parts.push(block.text)
      }
    }
    return parts.join('\n').trim()
  }

  /** 从 Chat 节点提取可展示 / 可回填的原文。 */
  function extractNodeText(node) {
    if (!node || typeof node !== 'object') return ''
    var data = node.data || {}
    if (node.kind === 'user' || node.kind === 'steering') return textFromBlocks(data.content)
    if (node.kind === 'assistant-step') {
      if (data.finalNode) return textFromBlocks(data.finalNode.blocks)
      return textFromBlocks(data.blocks)
    }
    if (data.content) return textFromBlocks(data.content)
    if (data.blocks) return textFromBlocks(data.blocks)
    return ''
  }

  /** 单行化 + 截断，仅用于确认弹窗预览。 */
  function previewText(text, maxLen) {
    var limit = isFiniteNumber(maxLen) && maxLen > 0 ? Math.floor(maxLen) : 160
    var normalized = String(text == null ? '' : text).replace(/\s+/g, ' ').trim()
    if (normalized.length <= limit) return normalized
    return normalized.slice(0, limit - 1) + '…'
  }

  function previewOfNode(node, maxLen) {
    return previewText(extractNodeText(node), maxLen)
  }

  /** messageId（槽位 owner 给的是 durable id）→ Chat 节点。 */
  function resolveNodeByMessageId(nodes, messageId) {
    if (!Array.isArray(nodes) || typeof messageId !== 'string' || messageId === '') return undefined
    for (var i = 0; i < nodes.length; i++) {
      var node = nodes[i]
      if (!node || !node.data) continue
      if (node.kind === 'user' && node.data.messageId === messageId) return node
      if (node.kind === 'assistant-step' && node.data.finalNode && node.data.finalNode.messageId === messageId) return node
    }
    return undefined
  }

  /** 节点 → 宿主 remote 需要的事件 seq。 */
  function seqOfNode(node) {
    if (!node || !node.data) return undefined
    if (node.kind === 'user' || node.kind === 'steering') {
      return isFiniteNumber(node.data.seq) ? node.data.seq : undefined
    }
    if (node.kind === 'assistant-step') {
      var finalNode = node.data.finalNode
      return finalNode && isFiniteNumber(finalNode.seq) ? finalNode.seq : undefined
    }
    return undefined
  }

  function resolveMessageSeq(nodes, messageId) {
    return seqOfNode(resolveNodeByMessageId(nodes, messageId))
  }

  function formatRemoteError(error) {
    if (error == null) return '未知错误'
    if (typeof error === 'string') return error
    if (typeof error === 'object') {
      var code = typeof error.code === 'string' ? error.code : ''
      var message = typeof error.message === 'string' ? error.message : ''
      if (code && message) return code + ': ' + message
      if (message) return message
      if (code) return code
      try { return JSON.stringify(error) } catch { return String(error) }
    }
    return String(error)
  }

  /**
   * 归一化两层返回：外层 RemoteResult { ok, value|error }，内层业务
   * { ok:true, affected, text? } | { ok:false, error }。
   */
  function normalizeRemoteOutcome(result) {
    if (result && typeof result === 'object' && result.ok === false) {
      return { ok: false, error: formatRemoteError(result.error) }
    }
    if (!result || typeof result !== 'object' || result.ok !== true) {
      return { ok: false, error: '远端未返回有效结果' }
    }
    var value = result.value
    if (value && typeof value === 'object' && value.ok === false) {
      return { ok: false, error: formatRemoteError(value.error) }
    }
    if (value && typeof value === 'object') return { ok: true, value: value }
    return { ok: true, value: {} }
  }

  /** 回退标记事件 → 节点 payload。 */
  function buildMarkerState(event) {
    if (!isRewindMarkerEvent(event)) return null
    var op = event.surfaceOp || {}
    return {
      seq: isFiniteNumber(event.seq) ? event.seq : 0,
      startSeq: isFiniteNumber(op.startSeq) ? op.startSeq : undefined,
      endSeq: isFiniteNumber(op.endSeq) ? op.endSeq : undefined,
      text: textFromBlocks(event.data && event.data.content),
    }
  }

  /** 压缩交接文档替换事件 → 节点 payload。 */
  function buildCompactDocState(event) {
    if (!isCompactDocEvent(event)) return null
    var op = event.surfaceOp || {}
    return {
      seq: isFiniteNumber(event.seq) ? event.seq : 0,
      startSeq: isFiniteNumber(op.startSeq) ? op.startSeq : undefined,
      endSeq: isFiniteNumber(op.endSeq) ? op.endSeq : undefined,
      text: textFromBlocks(event.data && event.data.content),
    }
  }

  /** 压缩交接文档的自定义会话节点 Definition（让 replace 消息在聊天界面可见）。 */
  function createCompactDocDefinition() {
    return {
      kind: COMPACT_KIND,
      target: 'chat',
      match: function (event) {
        if (!isCompactDocEvent(event) || !isFiniteNumber(event.seq)) return null
        return { id: 'kt-rewind-compact:' + String(event.seq), role: 'start' }
      },
      start: function (_context, match) {
        return buildCompactDocState(match.event)
      },
      update: function (context) {
        return context.state
      },
      buildViewNode: function (context) {
        var state = context.state
        if (!state) return null
        var start = context.start
        return {
          key: context.key,
          kind: COMPACT_KIND,
          id: context.id,
          target: 'chat',
          anchorSeq: state.seq,
          location: start ? start.location : { kind: 'unresolved' },
          visibility: 'visible',
          groupTree: 'turn',
          data: state,
        }
      },
    }
  }

  /** 自定义会话节点 Definition（对照 inherited-history.ts 的形状）。 */
  function createMarkerDefinition() {
    return {
      kind: MARKER_KIND,
      target: 'chat',
      match: function (event) {
        if (!isRewindMarkerEvent(event) || !isFiniteNumber(event.seq)) return null
        return { id: 'kt-rewind:' + String(event.seq), role: 'start' }
      },
      start: function (_context, match) {
        return buildMarkerState(match.event)
      },
      update: function (context) {
        return context.state
      },
      buildViewNode: function (context) {
        var state = context.state
        if (!state) return null
        var start = context.start
        return {
          key: context.key,
          kind: MARKER_KIND,
          id: context.id,
          target: 'chat',
          anchorSeq: state.seq,
          location: start ? start.location : { kind: 'unresolved' },
          visibility: 'visible',
          groupTree: 'turn',
          data: state,
        }
      },
    }
  }

  // --- Typert Remote descriptors（与宿主 typert 清单保持同形；改这里必须同步
  // lib/wire.mjs 的 ktRewind 描述符）。codec 只需 mode:'strict' + create()。---
  var SOURCE_LOCATION = Object.freeze({ file: 'lib/wire.mjs', line: 1, column: 1 })

  function failShape(field, value) {
    throw new Error('client ktRewind: unexpected ' + field + ' value ' + String(value))
  }

  function assertPlain(value, field) {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) failShape(field, value)
    return value
  }

  function parseSessionId(value) {
    if (typeof value === 'string' && value.length > 0) return value
    return failShape('sessionId', value)
  }

  function parseSeq(value) {
    if (typeof value === 'number' && isFinite(value) && Math.floor(value) === value && value >= 0) return value
    return failShape('seq', value)
  }

  function parseRewindResult(value) {
    assertPlain(value, 'rewindResult')
    return value
  }

  function parseCheckpointList(value) {
    assertPlain(value, 'checkpointList')
    if (!Array.isArray(value.rows)) failShape('checkpointList.rows', value.rows)
    return value
  }

  function parseString(value) {
    if (typeof value === 'string') return value
    return failShape('string', value)
  }

  function parseHandoffResult(value) {
    assertPlain(value, 'handoffResult')
    return value
  }

  function parseJsonResult(value) {
    assertPlain(value, 'jsonResult')
    return value
  }

  function strictCodec(typeSymbol, parser) {
    return Object.freeze({
      mode: 'strict',
      typeSymbol: typeSymbol,
      create: function () { return { parse: parser } },
    })
  }

  function param(name, parser) {
    return Object.freeze({
      name: name,
      wire: name,
      source: 'json',
      codec: strictCodec(PACKAGE + '/types#' + name, parser),
    })
  }

  function descriptor(method, parameters, resultTypeSymbol, resultParser) {
    return Object.freeze({
      id: PACKAGE + '#ktRewind/' + method,
      service: 'ktRewind',
      namespace: 'ktRewind',
      method: method,
      invocation: Object.freeze({ kind: 'direct' }),
      parameters: Object.freeze(parameters),
      result: strictCodec(PACKAGE + '/types#' + resultTypeSymbol, resultParser),
      sourceLocation: SOURCE_LOCATION,
    })
  }

  var SESSION_ID_PARAM = param('sessionId', parseSessionId)
  var SEQ_PARAM = param('seq', parseSeq)
  var FOCUS_PARAM = param('focus', parseString)
  var POLICY_PARAM = param('policyJson', parseString)
  var OPTIONS_PARAM = param('optionsJson', parseString)
  var OP_PARAM = param('opJson', parseString)

  var REWIND_INVOCATIONS = Object.freeze([
    descriptor('listCheckpoints', [SESSION_ID_PARAM], 'CheckpointList', parseCheckpointList),
    descriptor('rewindTo', [SESSION_ID_PARAM, SEQ_PARAM], 'RewindResult', parseRewindResult),
    descriptor('deleteMessage', [SESSION_ID_PARAM, SEQ_PARAM], 'RewindResult', parseRewindResult),
    descriptor('deleteTurn', [SESSION_ID_PARAM, SEQ_PARAM], 'RewindResult', parseRewindResult),
    descriptor('withdrawMessage', [SESSION_ID_PARAM, SEQ_PARAM], 'RewindResult', parseRewindResult),
    descriptor('undo', [SESSION_ID_PARAM], 'RewindResult', parseRewindResult),
    descriptor('handoffSession', [SESSION_ID_PARAM, FOCUS_PARAM], 'HandoffResult', parseHandoffResult),
    descriptor('handoffOptions', [SESSION_ID_PARAM], 'JsonResult', parseJsonResult),
    descriptor('handoffSessionWithOptions', [SESSION_ID_PARAM, FOCUS_PARAM, OPTIONS_PARAM], 'HandoffResult', parseHandoffResult),
    descriptor('tidyGet', [], 'JsonResult', parseJsonResult),
    descriptor('tidySavePolicy', [POLICY_PARAM], 'JsonResult', parseJsonResult),
    descriptor('tidyCall', [OP_PARAM], 'JsonResult', parseJsonResult),
  ])

  var core = Object.freeze({
    PACKAGE: PACKAGE,
    PROJECTION_KEY: PROJECTION_KEY,
    MARKER_KIND: MARKER_KIND,
    REWIND_INVOCATIONS: REWIND_INVOCATIONS,
    isRewindMarkerEvent: isRewindMarkerEvent,
    extractHiddenRanges: extractHiddenRanges,
    isSeqHidden: isSeqHidden,
    lastVisibleUserSeqOf: lastVisibleUserSeqOf,
    computeHiddenNodeKeys: computeHiddenNodeKeys,
    extractHandoffPrompt: extractHandoffPrompt,
    shouldAutoOpenHandoff: shouldAutoOpenHandoff,
    isHandoffBlockedOrigin: isHandoffBlockedOrigin,
    formatBytesText: formatBytesText,
    shortIdText: shortIdText,
    formatTimeText: formatTimeText,
    escapeCssAttributeValue: escapeCssAttributeValue,
    buildHideCss: buildHideCss,
    extractNodeText: extractNodeText,
    previewText: previewText,
    previewOfNode: previewOfNode,
    resolveNodeByMessageId: resolveNodeByMessageId,
    seqOfNode: seqOfNode,
    resolveMessageSeq: resolveMessageSeq,
    formatRemoteError: formatRemoteError,
    normalizeRemoteOutcome: normalizeRemoteOutcome,
    buildMarkerState: buildMarkerState,
    createMarkerDefinition: createMarkerDefinition,
    isCompactDocEvent: isCompactDocEvent,
    buildCompactDocState: buildCompactDocState,
    createCompactDocDefinition: createCompactDocDefinition,
    COMPACT_KIND: COMPACT_KIND,
  })

  if (typeof globalScope !== 'undefined' && globalScope) {
    globalScope.__ktRewindInternals = core
  }

  if (typeof window === 'undefined' || !window.__ModuleLoader__ || typeof window.__ModuleLoader__.load !== 'function') {
    // Node 单测环境：不注册客户端插件。
    return
  }

  // ---------------------------------------------------------------------------
  // 浏览器半：React UI + Cordis 插件。
  // ---------------------------------------------------------------------------

  window.__ModuleLoader__.load({
    id: PACKAGE,
    factory: function (require) {
      var module = { exports: {} }
      var exports = module.exports
      var react = require('react')
      var ReactDOM = null
      try { ReactDOM = require('react-dom') } catch { ReactDOM = null }

      var createElement = react.createElement
      var useState = react.useState
      var useEffect = react.useEffect
      var useMemo = react.useMemo
      var useRef = react.useRef
      var useSyncExternalStore = react.useSyncExternalStore
      var createPortal = ReactDOM && typeof ReactDOM.createPortal === 'function' ? ReactDOM.createPortal : null

      var EMPTY_NODES = []

      // --- 旧行隐藏能力自检（模块级 store，overlay 与消息动作共享）。---
      var domSupport = (function () {
        var state = 'unknown' // 'unknown' | 'ok' | 'missing'
        var listeners = new Set()
        return {
          get: function () { return state },
          set: function (next) {
            if (next === state) return
            state = next
            listeners.forEach(function (listener) {
              try { listener() } catch { /* noop */ }
            })
          },
          subscribe: function (listener) {
            listeners.add(listener)
            return function () { listeners.delete(listener) }
          },
        }
      })()

      function useDomSupport() {
        if (typeof useSyncExternalStore === 'function') {
          return useSyncExternalStore(domSupport.subscribe, domSupport.get, domSupport.get)
        }
        var pair = useState(domSupport.get())
        useEffect(function () { return domSupport.subscribe(function () { pair[1](domSupport.get()) }) }, [])
        return pair[0]
      }

      // --- 样式（一次性注入 head，插件卸载时移除）。---
      var STYLES = [
        '.kt-rewind-actions { display: inline-flex; align-items: center; gap: 8px; margin-inline-start: 0; vertical-align: middle; }',
        '.kt-rewind-action-wrap { position: relative; display: inline-flex; width: 28px; height: 28px; }',
        '.kt-rewind-action { appearance: none; border: none; background: transparent; color: var(--dsw-alias-label-tertiary, #adb2b8); display: inline-flex; align-items: center; justify-content: center; width: 28px; height: 28px; padding: 6px; border-radius: 8px; box-sizing: border-box; cursor: pointer; transition: all; }',
        '.kt-rewind-action:hover:not(:disabled), .kt-rewind-action:focus-visible:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover, rgba(127,127,127,0.12)); color: var(--dsw-alias-label-primary, #222); outline: none; }',
        '.kt-rewind-action:disabled { opacity: 0.45; cursor: default; }',
        '.kt-rewind-action[data-danger="1"]:hover:not(:disabled) { color: var(--dsw-alias-state-error-primary, #c0392b); }',
        '.kt-rewind-action-icon { display: block; width: 15px; height: 15px; flex: none; }',
        '.kt-rewind-action-wrap::after { content: attr(data-tip); position: absolute; left: 50%; bottom: calc(100% + 5px); transform: translateX(-50%); padding: 2px 6px; border-radius: 4px; background: var(--dsw-alias-bg-inverse, #1f2328); color: var(--dsw-alias-label-inverse, #fff); font-size: 11px; line-height: 16px; white-space: nowrap; opacity: 0; visibility: hidden; pointer-events: none; transition: opacity 0.12s ease; z-index: 30; }',
        '.kt-rewind-action-wrap:hover::after, .kt-rewind-action-wrap:focus-within::after { opacity: 1; visibility: visible; }',
        '.kt-rewind-degraded { display: inline-block; font-size: 11px; line-height: 16px; padding: 1px 7px; border-radius: 999px; border: 1px solid var(--dsw-alias-border-l2, rgba(127,127,127,0.35)); color: var(--dsw-alias-label-tertiary, #8a8f98); opacity: 0.75; white-space: nowrap; }',
        '.kt-rewind-degraded-notice { font-size: 11px; line-height: 16px; color: var(--dsw-alias-state-warn-primary, #8a5a00); padding: 2px 4px; }',
        '.kt-rewind-modal-backdrop { position: fixed; inset: 0; z-index: 2147483000; display: flex; align-items: center; justify-content: center; padding: 16px; background: rgba(0,0,0,0.42); }',
        '.kt-rewind-modal { width: min(460px, 100%); max-height: 80vh; overflow: auto; box-sizing: border-box; padding: 18px; border-radius: var(--dsw-radius-lg, 10px); background: var(--dsw-alias-bg-base, #fff); color: var(--dsw-alias-label-primary, #1f2328); box-shadow: 0 12px 40px rgba(0,0,0,0.24); font-size: 13px; line-height: 1.55; }',
        '.kt-rewind-modal-title { margin: 0 0 8px; font-size: 15px; font-weight: 600; }',
        '.kt-rewind-modal-text { margin: 0 0 10px; color: var(--dsw-alias-label-secondary, #57606a); }',
        '.kt-rewind-modal-preview { margin: 0 0 10px; padding: 8px 10px; border-radius: var(--dsw-radius-sm, 6px); background: var(--dsw-alias-bg-layer-1, rgba(127,127,127,0.08)); border: 1px solid var(--dsw-alias-border-l1, rgba(127,127,127,0.2)); font-size: 12px; white-space: pre-wrap; overflow-wrap: anywhere; max-height: 140px; overflow: auto; }',
        '.kt-rewind-modal-note { margin: 0 0 12px; font-size: 12px; color: var(--dsw-alias-label-caption, #8a8f98); }',
        '.kt-rewind-modal-error { margin: 0 0 10px; color: var(--dsw-alias-state-error-primary, #c0392b); font-size: 12px; overflow-wrap: anywhere; }',
        '.kt-rewind-modal-textarea { width: 100%; box-sizing: border-box; margin: 0 0 12px; padding: 8px 10px; border-radius: var(--dsw-radius-sm, 6px); border: 1px solid var(--dsw-alias-border-l2, rgba(127,127,127,0.35)); background: var(--dsw-alias-bg-base, #fff); color: inherit; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; line-height: 1.5; resize: vertical; }',
        '.kt-rewind-modal-actions { display: flex; justify-content: flex-end; gap: 8px; }',
        '.kt-rewind-btn { appearance: none; border: 1px solid var(--dsw-alias-border-l2, rgba(127,127,127,0.35)); background: transparent; color: inherit; font: inherit; font-size: 13px; padding: 5px 12px; border-radius: var(--dsw-radius-sm, 6px); cursor: pointer; }',
        '.kt-rewind-btn:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover, rgba(127,127,127,0.12)); }',
        '.kt-rewind-btn:disabled { opacity: 0.55; cursor: default; }',
        '.kt-rewind-btn-primary { border-color: transparent; background: var(--dsw-alias-state-business-primary, #3b6fd8); color: #fff; }',
        '.kt-rewind-btn-primary:hover:not(:disabled) { background: var(--dsw-alias-state-business-primary, #3b6fd8); filter: brightness(1.06); }',
        '.kt-rewind-btn-danger { border-color: transparent; background: var(--dsw-alias-state-error-primary, #c0392b); color: #fff; }',
        '.kt-rewind-btn-danger:hover:not(:disabled) { background: var(--dsw-alias-state-error-primary, #c0392b); filter: brightness(1.06); }',
        '.kt-rewind-menu-item { display: flex; align-items: center; width: 100%; box-sizing: border-box; appearance: none; border: none; background: transparent; color: inherit; font: inherit; font-size: 13px; line-height: 18px; padding: 6px 10px; border-radius: 6px; text-align: left; cursor: pointer; white-space: nowrap; }',
        '.kt-rewind-menu-item:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover, rgba(127,127,127,0.12)); }',
        '.kt-rewind-menu-item:disabled { opacity: 0.45; cursor: default; }',
        '.kt-rewind-modal-wide { width: min(620px, 100%); }',
        '.kt-rewind-tidy { display: flex; flex-direction: column; gap: 14px; font-size: 13px; line-height: 1.55; color: var(--dsw-alias-label-primary, inherit); max-width: 860px; }',
        '.kt-rewind-tidy h3 { margin: 0 0 6px; font-size: 14px; font-weight: 600; }',
        '.kt-rewind-tidy-section { border: 1px solid var(--dsw-alias-border-l1, rgba(127,127,127,0.22)); border-radius: 8px; padding: 12px 14px; }',
        '.kt-rewind-tidy-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 8px 14px; margin: 6px 0 10px; }',
        '.kt-rewind-tidy-field { display: flex; flex-direction: column; gap: 3px; font-size: 12px; color: var(--dsw-alias-label-secondary, inherit); }',
        '.kt-rewind-tidy-input { width: 100%; box-sizing: border-box; padding: 4px 8px; border-radius: 6px; border: 1px solid var(--dsw-alias-border-l2, rgba(127,127,127,0.35)); background: transparent; color: inherit; font: inherit; font-size: 13px; }',
        '.kt-rewind-tidy-check { display: flex; align-items: center; gap: 6px; font-size: 12px; }',
        '.kt-rewind-tidy-actions { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin-top: 6px; }',
        '.kt-rewind-tidy-row { display: flex; align-items: center; justify-content: space-between; gap: 10px; padding: 5px 0; border-top: 1px dashed var(--dsw-alias-border-l1, rgba(127,127,127,0.18)); }',
        '.kt-rewind-tidy-row:first-child { border-top: none; }',
        '.kt-rewind-tidy-meta { color: var(--dsw-alias-label-caption, #8a8f98); font-size: 12px; }',
        '.kt-rewind-tidy-list { margin: 0; padding: 0; list-style: none; max-height: 220px; overflow: auto; }',
        '.kt-rewind-tidy-error { color: var(--dsw-alias-state-error-primary, #c0392b); font-size: 12px; overflow-wrap: anywhere; }',
        '.kt-rewind-tidy-ok { color: var(--dsw-alias-state-success-primary, #1a7f37); font-size: 12px; }',
        '.kt-rewind-tidy-confirm { margin-top: 8px; padding: 8px 10px; border-radius: 6px; background: var(--dsw-alias-bg-layer-1, rgba(127,127,127,0.08)); border: 1px solid var(--dsw-alias-border-l1, rgba(127,127,127,0.2)); }',
        '.kt-rewind-tidy-badge { display: inline-block; font-size: 11px; padding: 0 6px; border-radius: 999px; border: 1px solid var(--dsw-alias-border-l2, rgba(127,127,127,0.35)); color: var(--dsw-alias-label-caption, #8a8f98); margin-left: 6px; }',
      ].join('\n')

      function installStyles() {
        if (typeof document === 'undefined' || !document.head) return function () {}
        var existing = document.querySelector('style[data-kt-rewind-style]')
        if (existing) existing.remove()
        var style = document.createElement('style')
        style.setAttribute('data-kt-rewind-style', '')
        style.textContent = STYLES
        document.head.appendChild(style)
        return function () { if (style.parentNode) style.parentNode.removeChild(style) }
      }

      // --- 轻量 toast（独立于 React 树，行被隐藏后反馈仍可见）。---
      var toastEl = null
      var toastTimer = null
      function showToast(kind, text) {
        if (typeof document === 'undefined' || !document.body) return
        if (!toastEl || !toastEl.isConnected) {
          toastEl = document.createElement('div')
          toastEl.setAttribute('data-kt-rewind-toast', '')
          toastEl.setAttribute('role', 'status')
          toastEl.setAttribute('aria-live', 'polite')
          document.body.appendChild(toastEl)
        }
        toastEl.setAttribute('data-kind', kind)
        toastEl.textContent = text
        var background = kind === 'error' ? '#b42318' : kind === 'warn' ? '#8a5a00' : '#1f2937'
        toastEl.style.cssText = 'position:fixed;left:50%;bottom:24px;transform:translateX(-50%);z-index:2147483001;'
          + 'max-width:min(560px,80vw);padding:8px 14px;border-radius:8px;font-size:13px;line-height:1.5;'
          + 'box-shadow:0 4px 16px rgba(0,0,0,0.18);pointer-events:none;background:' + background + ';color:#fff;'
        if (toastTimer) clearTimeout(toastTimer)
        toastTimer = setTimeout(function () {
          if (toastEl) { toastEl.remove(); toastEl = null }
        }, kind === 'error' ? 6000 : 3500)
      }

      // --- 输入框回填：SessionInput.setDraft（不提交）。---
      function refillDraft(rootCtx, sessionId, text) {
        try {
          var scope = rootCtx.sessions && typeof rootCtx.sessions.scope === 'function'
            ? rootCtx.sessions.scope(sessionId)
            : undefined
          if (!scope) return { ok: false, error: '会话作用域不可用' }
          var conversation = typeof scope.get === 'function' ? scope.get('conversation') : undefined
          if (!conversation && rootCtx && typeof rootCtx.get === 'function') conversation = rootCtx.get('conversation')
          if (!conversation || !conversation.input || typeof conversation.input.for !== 'function') {
            return { ok: false, error: '输入框服务不可用' }
          }
          var input = conversation.input.for(scope)
          if (!input || typeof input.setDraft !== 'function') return { ok: false, error: '输入框不可写' }
          input.setDraft(text)
          try { if (typeof input.focus === 'function') input.focus() } catch { /* focus 失败不影响回填 */ }
          return { ok: true }
        } catch (error) {
          return { ok: false, error: error && error.message ? error.message : String(error) }
        }
      }

      // --- 分隔条渲染器（conversation.chat.node keyed 'kt-rewind-marker'）。---
      function RewindMarkerNodeView(props) {
        var data = (props.node && props.node.data) || {}
        var range = isFiniteNumber(data.startSeq) && isFiniteNumber(data.endSeq)
          ? '原消息 #' + data.startSeq + '–#' + data.endSeq
          : undefined
        var label = typeof data.text === 'string' && data.text.indexOf('已撤销压缩') === 0 ? '已撤销压缩' : '已回退到此处'
        return createElement('div', {
          role: 'separator',
          'aria-label': label,
          'data-kt-rewind-marker': String(data.seq == null ? '' : data.seq),
          title: range,
          style: {
            display: 'flex',
            alignItems: 'center',
            gap: '10px',
            margin: '10px 0',
            color: 'var(--dsw-alias-label-caption, #8a8f98)',
            fontSize: '12px',
            lineHeight: '18px',
            userSelect: 'none',
          },
        },
          createElement('span', { 'aria-hidden': 'true', style: { flex: '1 1 auto', height: '1px', background: 'currentColor', opacity: 0.28 } }),
          createElement('span', { style: { whiteSpace: 'nowrap' } }, label),
          createElement('span', { 'aria-hidden': 'true', style: { flex: '1 1 auto', height: '1px', background: 'currentColor', opacity: 0.28 } }),
        )
      }

      // --- 压缩交接文档渲染器（conversation.chat.node keyed 'kt-rewind-compact'）。---
      function CompactDocNodeView(props) {
        var data = (props.node && props.node.data) || {}
        var seq = data.seq == null ? '' : String(data.seq)
        return createElement('details', {
          open: true,
          'data-kt-rewind-compact-doc': seq,
          style: {
            margin: '10px 0',
            padding: '10px 12px',
            border: '1px solid var(--dsw-alias-border-l1, rgba(127,127,127,0.25))',
            borderRadius: '10px',
            background: 'var(--dsw-alias-bg-l2, transparent)',
          },
        },
          createElement('summary', { style: { cursor: 'pointer', fontSize: '12px', color: 'var(--dsw-alias-label-caption, #8a8f98)', userSelect: 'none' } }, '上下文压缩交接文档'),
          createElement('pre', {
            style: {
              whiteSpace: 'pre-wrap',
              wordBreak: 'break-word',
              margin: '8px 0 0',
              fontFamily: 'inherit',
              fontSize: '13px',
              lineHeight: '20px',
              color: 'var(--dsw-alias-label-primary, inherit)',
            },
          }, typeof data.text === 'string' ? data.text : ''))
      }

      // --- 旧行隐藏宿主（conversation.input.overlay 常驻条目）：注入 style、自检 DOM。---
      function VisibilityHost(props) {
        var useChat = props.useChat
        var useProjection = props.useProjection
        var sessionId = props.sessionId
        var nodes = useChat(function (snapshot) {
          if (!snapshot || !snapshot.nodes || typeof snapshot.nodes.values !== 'function') return EMPTY_NODES
          return snapshot.nodes.values()
        })
        var projection = useProjection(PROJECTION_KEY)
        var ranges = useMemo(function () { return extractHiddenRanges(projection) }, [projection])
        var hiddenKeys = useMemo(function () { return computeHiddenNodeKeys(nodes, ranges) }, [nodes, ranges])
        var css = useMemo(function () { return buildHideCss(hiddenKeys) }, [hiddenKeys])
        var styleRef = useRef(null)
        var support = useDomSupport()
        var handoff = extractHandoffPrompt(projection)

        // 交接自动打开：只处理新鲜记录（120 秒内）且每个 seq 只处理一次（sessionStorage）。
        useEffect(function () {
          if (!handoff || handoff.open !== true) return
          var storageKey = 'kt-rewind:handoff-opened:' + String(sessionId == null ? '' : sessionId)
          var lastSeq
          try {
            var stored = window.sessionStorage.getItem(storageKey)
            lastSeq = stored == null ? undefined : Number(stored)
          } catch {
            lastSeq = undefined
          }
          if (!shouldAutoOpenHandoff(handoff, Date.now(), lastSeq)) return
          try { window.sessionStorage.setItem(storageKey, String(handoff.seq)) } catch { /* noop */ }
          if (typeof props.openSession === 'function') props.openSession(handoff.to)
          else if (runtime && typeof runtime.openSession === 'function') runtime.openSession(handoff.to)
        }, [handoff && handoff.seq, handoff && handoff.to, handoff && handoff.open, sessionId])

        useEffect(function () {
          if (typeof document === 'undefined' || !document.head) return undefined
          var style = document.createElement('style')
          style.setAttribute('data-kt-rewind-hidden', '')
          if (sessionId !== undefined) style.setAttribute('data-session', String(sessionId))
          style.textContent = css
          document.head.appendChild(style)
          styleRef.current = style
          return function () {
            if (style.parentNode) style.parentNode.removeChild(style)
            if (styleRef.current === style) styleRef.current = null
          }
        }, [sessionId])

        useEffect(function () {
          if (styleRef.current) styleRef.current.textContent = css
        }, [css])

        useEffect(function () {
          if (typeof document === 'undefined') return undefined
          if (ranges.length === 0 || hiddenKeys.length === 0) {
            domSupport.set('unknown')
            return undefined
          }
          var cancelled = false
          var timer = null
          function check() {
            if (cancelled) return
            var present = document.querySelector('[data-chat-node-key]') !== null
            if (present) {
              domSupport.set('ok')
              if (timer) { clearTimeout(timer); timer = null }
              return
            }
            if (domSupport.get() !== 'missing' && timer === null) {
              timer = setTimeout(function () {
                timer = null
                if (cancelled) return
                if (document.querySelector('[data-chat-node-key]') === null) domSupport.set('missing')
              }, 700)
            }
          }
          check()
          var observer = typeof MutationObserver === 'function' && document.body
            ? new MutationObserver(function () { if (domSupport.get() !== 'ok') check() })
            : null
          if (observer) observer.observe(document.body, { childList: true, subtree: true })
          return function () {
            cancelled = true
            if (timer) clearTimeout(timer)
            if (observer) observer.disconnect()
          }
        }, [ranges.length, hiddenKeys.length, hiddenKeys.join('\u0000')])

        var degradedNotice = support === 'missing' && hiddenKeys.length > 0
          ? createElement('div', {
            className: 'kt-rewind-degraded-notice',
            role: 'status',
            'data-kt-rewind-degraded-notice': '',
          }, 'KT Rewind：' + hiddenKeys.length + ' 条旧消息未能隐藏（界面已降级为灰显标记）')
          : null
        return createElement(react.Fragment, null,
          degradedNotice,
          createElement(GlobalDialogsHost, {
            onClose: closeGlobalDialog,
            onOpenSession: typeof props.openSession === 'function'
              ? props.openSession
              : function (id) { if (runtime && typeof runtime.openSession === 'function') runtime.openSession(id) },
          }))
      }

      // --- 确认弹窗（portal 到 body；react-dom 不可用时退回内联 fixed）。---
      function DialogShell(props) {
        useEffect(function () {
          if (typeof document === 'undefined') return undefined
          function onKey(event) {
            if (event.key === 'Escape' && !props.pending) {
              event.stopPropagation()
              props.onCancel()
            }
          }
          document.addEventListener('keydown', onKey, true)
          return function () { document.removeEventListener('keydown', onKey, true) }
        }, [props.pending, props.onCancel])

        var node = createElement('div', {
          className: 'kt-rewind-modal-backdrop',
          'data-kt-rewind-dialog': props.kind,
          onMouseDown: function (event) {
            if (event.target === event.currentTarget && !props.pending) props.onCancel()
          },
        }, createElement('div', {
          className: 'kt-rewind-modal',
          role: 'dialog',
          'aria-modal': 'true',
          'aria-label': props.title,
          onMouseDown: function (event) { event.stopPropagation() },
        }, props.children))

        if (createPortal && typeof document !== 'undefined' && document.body) return createPortal(node, document.body)
        return node
      }

      function ConfirmDialog(props) {
        var meta = props.meta
        return createElement(DialogShell, {
          kind: 'confirm',
          title: meta.title,
          pending: props.pending,
          onCancel: props.onCancel,
        },
          createElement('h3', { className: 'kt-rewind-modal-title' }, meta.title),
          createElement('p', { className: 'kt-rewind-modal-text' }, meta.desc),
          createElement('div', { className: 'kt-rewind-modal-preview' },
            props.preview ? props.preview : '（无文本内容）',
            props.seq !== undefined ? createElement('div', { style: { marginTop: '4px', opacity: 0.65 } }, '消息序号 #' + props.seq) : null),
          createElement('p', { className: 'kt-rewind-modal-note' }, '只影响模型可见上下文与界面显示，不修改工作区文件；会话日志只追加不删。'),
          props.error ? createElement('p', { className: 'kt-rewind-modal-error', role: 'alert' }, props.error) : null,
          createElement('div', { className: 'kt-rewind-modal-actions' },
            createElement('button', {
              type: 'button',
              className: 'kt-rewind-btn',
              'data-kt-rewind-dialog-cancel': '',
              disabled: props.pending,
              autoFocus: true,
              onClick: props.onCancel,
            }, '取消'),
            createElement('button', {
              type: 'button',
              className: 'kt-rewind-btn ' + (meta.danger ? 'kt-rewind-btn-danger' : 'kt-rewind-btn-primary'),
              'data-kt-rewind-dialog-confirm': '',
              disabled: props.pending,
              onClick: props.onConfirm,
            }, props.pending ? '处理中…' : meta.confirm)))
      }

      function FallbackCopyDialog(props) {
        var copiedPair = useState(false)
        var copied = copiedPair[0]
        var setCopied = copiedPair[1]
        var textareaRef = useRef(null)

        function copy() {
          var text = props.text
          function fallbackCopy() {
            try {
              var area = textareaRef.current
              if (area) {
                area.focus()
                area.select()
                var ok = document.execCommand && document.execCommand('copy')
                if (ok) { setCopied(true); showToast('ok', '原文已复制到剪贴板') }
                else showToast('warn', '复制失败，请手动全选复制')
              }
            } catch {
              showToast('warn', '复制失败，请手动全选复制')
            }
          }
          if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
            navigator.clipboard.writeText(text).then(function () {
              setCopied(true)
              showToast('ok', '原文已复制到剪贴板')
            }, fallbackCopy)
          } else fallbackCopy()
        }

        return createElement(DialogShell, {
          kind: 'copy',
          title: '请手动复制原文',
          pending: false,
          onCancel: props.onClose,
        },
          createElement('h3', { className: 'kt-rewind-modal-title' }, '请手动复制原文'),
          createElement('p', { className: 'kt-rewind-modal-text' }, '消息已撤回，但未能自动回填输入框' + (props.reason ? '：' + props.reason : '。') + ' 请复制下面的原文，粘贴回输入框后自行编辑发送。'),
          createElement('textarea', {
            ref: textareaRef,
            className: 'kt-rewind-modal-textarea',
            'data-kt-rewind-fallback-text': '',
            readOnly: true,
            rows: 6,
            value: props.text,
            onFocus: function (event) { event.target.select() },
          }),
          createElement('div', { className: 'kt-rewind-modal-actions' },
            createElement('button', {
              type: 'button',
              className: 'kt-rewind-btn kt-rewind-btn-primary',
              'data-kt-rewind-fallback-copy': '',
              onClick: copy,
            }, copied ? '已复制' : '复制原文'),
            createElement('button', {
              type: 'button',
              className: 'kt-rewind-btn',
              'data-kt-rewind-fallback-close': '',
              autoFocus: true,
              onClick: props.onClose,
            }, '关闭')))
      }

      var ACTION_META = {
        withdraw: {
          title: '撤回并重发',
          desc: '将移除这条用户消息及其后续回复，并把原文回填到输入框，由你编辑后自行发送（不会自动发送）。',
          confirm: '确认撤回',
          danger: false,
        },
        delete: {
          title: '删除单条消息',
          desc: '将把这条消息（连同它的工具调用/结果组）从模型可见上下文中移除，后续消息保留。',
          confirm: '确认删除',
          danger: true,
        },
        'delete-turn': {
          title: '删除整轮',
          desc: '将把这条用户消息以及本轮的助手回复、工具调用与结果从模型可见上下文中移除，后续轮次保留。',
          confirm: '确认删除整轮',
          danger: true,
        },
        rewind: {
          title: '回退到此',
          desc: '保留这条消息及其之前的对话，只移除它之后的对话（从模型可见上下文与界面隐藏）。',
          confirm: '确认回退',
          danger: true,
        },
      }

      var ACTION_ICON_PATHS = {
        withdraw: ['M3.2 6.4h6.4a3.4 3.4 0 0 1 0 6.8H6.2', 'M6 3.4 3 6.4l3 3'],
        'delete-turn': ['M4.67 14 1.8 11.13c-.67-.67-.67-1.67 0-2.27l6.4-6.4c.67-.67 1.67-.67 2.27 0l3.73 3.73c.67.67.67 1.67 0 2.27L8.67 14', 'M14.67 14H4.67', 'M3.33 7.33l6 6'],
        delete: ['M2.8 4.4h10.4', 'M6.1 4.4V3.1h3.8v1.3', 'M4.5 4.4l.5 8.2h6l.5-8.2', 'M6.7 6.8v3.7', 'M9.3 6.8v3.7'],
        rewind: ['M3.6 3.2v9.6', 'M13 4.1 7.2 8l5.8 3.9z'],
      }

      function renderActionIcon(action) {
        var paths = ACTION_ICON_PATHS[action] || []
        return createElement('svg', {
          className: 'kt-rewind-action-icon',
          viewBox: '0 0 16 16',
          width: 16,
          height: 16,
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.5,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          'aria-hidden': 'true',
          focusable: 'false',
        }, paths.map(function (d, index) { return createElement('path', { key: index, d: d }) }))
      }

      // --- 消息级动作（user-actions / assistant-actions 共用）。 ---
      function MessageActions(props) {
        var messageId = props.messageId
        var variant = props.variant === 'assistant' ? 'assistant' : 'user'
        var useChat = props.useChat
        var useSession = props.useSession
        var useProjection = props.useProjection

        var chatInfo = useChat(function (snapshot) {
          if (!snapshot || !snapshot.nodes || typeof snapshot.nodes.values !== 'function') return null
          var list = snapshot.nodes.values()
          var found = resolveNodeByMessageId(list, messageId)
          var userSeqs = []
          for (var i = 0; i < list.length; i++) {
            var candidate = list[i]
            if (candidate && candidate.kind === 'user' && candidate.data && isFiniteNumber(candidate.data.seq)) userSeqs.push(candidate.data.seq)
          }
          return { node: found, userSeqs: userSeqs }
        })
        var node = chatInfo ? chatInfo.node : undefined
        var seq = seqOfNode(node)
        var busy = useSession(function (snapshot) {
          return !!(snapshot && (snapshot.running === true
            || (Array.isArray(snapshot.pendingSubmissions) && snapshot.pendingSubmissions.length > 0)
            || snapshot.awaitingFirstTurn === true))
        })
        var projection = useProjection(PROJECTION_KEY)
        var ranges = useMemo(function () { return extractHiddenRanges(projection) }, [projection])
        var lastUserSeq = useMemo(function () {
          return chatInfo && Array.isArray(chatInfo.userSeqs) ? lastVisibleUserSeqOf(chatInfo.userSeqs, ranges) : undefined
        }, [chatInfo, ranges])
        var isLastUserMessage = seq !== undefined && lastUserSeq === seq
        var support = useDomSupport()

        var dialogPair = useState(null)
        var dialog = dialogPair[0]
        var setDialog = dialogPair[1]
        var fallbackPair = useState(null)
        var fallback = fallbackPair[0]
        var setFallback = fallbackPair[1]
        var aliveRef = useRef(true)

        useEffect(function () {
          aliveRef.current = true
          return function () { aliveRef.current = false }
        }, [])

        var hidden = seq !== undefined && isSeqHidden(ranges, seq)

        function openDialog(action) {
          if (seq === undefined || busy) return
          setDialog({
            action: action,
            seq: seq,
            preview: previewOfNode(node, 160),
            localText: extractNodeText(node),
            pending: false,
            error: null,
          })
        }

        function closeDialog() {
          if (dialog && dialog.pending) return
          setDialog(null)
        }

        function confirmDialog() {
          if (!dialog || dialog.pending) return
          var action = dialog.action
          var targetSeq = dialog.seq
          var localText = dialog.localText
          setDialog(function (current) {
            return current ? { action: current.action, seq: current.seq, preview: current.preview, localText: current.localText, pending: true, error: null } : current
          })
          Promise.resolve().then(function () {
            if (action === 'withdraw') return props.withdrawMessage(targetSeq)
            if (action === 'delete') return props.deleteMessage(targetSeq)
            if (action === 'delete-turn') return props.deleteTurn(targetSeq)
            return props.rewindTo(targetSeq)
          }).then(function (raw) {
            if (!aliveRef.current) return
            var outcome = normalizeRemoteOutcome(raw)
            if (!outcome.ok) {
              setDialog(function (current) {
                return current ? { action: current.action, seq: current.seq, preview: current.preview, localText: current.localText, pending: false, error: outcome.error } : current
              })
              return
            }
            var value = outcome.value || {}
            var affected = isFiniteNumber(value.affected) ? value.affected : undefined
            setDialog(null)
            if (action === 'withdraw') {
              var text = typeof value.text === 'string' ? value.text : localText
              var refill = props.refillDraft(text)
              if (refill && refill.ok) {
                showToast('ok', '已撤回，原文已回填到输入框（未发送）')
              } else {
                setFallback({ text: text, reason: refill && refill.error ? refill.error : '输入框不可用' })
                showToast('warn', '已撤回，但未能自动回填输入框，请手动复制原文')
              }
              return
            }
            if (action === 'delete') {
              showToast('ok', '已删除该消息' + (affected !== undefined ? '（影响 ' + affected + ' 条）' : ''))
            } else if (action === 'delete-turn') {
              showToast('ok', '已删除整轮' + (affected !== undefined ? '（影响 ' + affected + ' 条）' : ''))
            } else {
              showToast('ok', '已回退到此消息' + (affected !== undefined ? '（移除其后 ' + affected + ' 条）' : ''))
            }
          }, function (error) {
            if (!aliveRef.current) return
            setDialog(function (current) {
              return current ? { action: current.action, seq: current.seq, preview: current.preview, localText: current.localText, pending: false, error: formatRemoteError(error) } : current
            })
          })
        }

        var actions = variant === 'assistant'
          ? [['delete', '删除单条'], ['rewind', '回退到此']]
          : isLastUserMessage
            ? [['withdraw', '撤回重发'], ['delete-turn', '删除整轮'], ['delete', '删除单条'], ['rewind', '回退到此']]
            : [['delete-turn', '删除整轮'], ['delete', '删除单条'], ['rewind', '回退到此']]

        var actionRow = createElement('span', { className: 'kt-rewind-actions', 'data-kt-rewind-actions': variant },
          actions.map(function (entry) {
            var action = entry[0]
            var label = entry[1]
            var pendingHere = !!(dialog && dialog.pending)
            var disabled = busy || seq === undefined || pendingHere
            var tip = seq === undefined
              ? label + '（未找到该消息在会话日志中的位置）'
              : busy ? label + '（会话正在生成或执行工具，空闲后才能操作）' : label
            return createElement('span', {
              key: action,
              className: 'kt-rewind-action-wrap',
              'data-tip': tip,
            }, createElement('button', {
              type: 'button',
              className: 'kt-rewind-action',
              'data-kt-rewind-action': action,
              'data-danger': action === 'rewind' || action === 'delete' || action === 'delete-turn' ? '1' : undefined,
              'aria-label': label,
              disabled: disabled,
              onClick: function () { openDialog(action) },
            }, pendingHere && dialog && dialog.action === action ? createElement('span', { 'aria-hidden': 'true' }, '…') : renderActionIcon(action)))
          }))

        var degradedBadge = hidden && support === 'missing'
          ? createElement('span', {
            className: 'kt-rewind-degraded',
            'data-kt-rewind-degraded': '',
            title: '该消息已从模型可见上下文移除；当前界面未能隐藏旧行',
          }, '已从上下文移除')
          : null

        var children = []
        if (degradedBadge) children.push(degradedBadge)
        else if (hidden && support === 'ok') children.push(null)
        else children.push(actionRow)

        if (dialog) {
          children.push(createElement(ConfirmDialog, {
            key: 'confirm',
            meta: ACTION_META[dialog.action],
            preview: dialog.preview,
            seq: dialog.seq,
            pending: dialog.pending,
            error: dialog.error,
            onCancel: closeDialog,
            onConfirm: confirmDialog,
          }))
        }
        if (fallback) {
          children.push(createElement(FallbackCopyDialog, {
            key: 'fallback',
            text: fallback.text,
            reason: fallback.reason,
            onClose: function () { setFallback(null) },
          }))
        }
        return createElement(react.Fragment, null, children)
      }

      // --- 全局弹框 store（右键菜单/设置页触发；第一个挂载的 host 渲染）---
      var globalDialogState = null
      var globalDialogListeners = new Set()
      var dialogHosts = []
      function subscribeGlobalDialog(listener) {
        globalDialogListeners.add(listener)
        return function () { globalDialogListeners.delete(listener) }
      }
      function getGlobalDialog() { return globalDialogState }
      function setGlobalDialog(next) {
        globalDialogState = next
        globalDialogListeners.forEach(function (listener) { try { listener() } catch { /* noop */ } })
      }
      function openGlobalDialog(state) { setGlobalDialog(state) }
      function closeGlobalDialog() { setGlobalDialog(null) }
      function useGlobalDialog() {
        if (typeof useSyncExternalStore === 'function') return useSyncExternalStore(subscribeGlobalDialog, getGlobalDialog, getGlobalDialog)
        var pair = useState(getGlobalDialog())
        useEffect(function () { return subscribeGlobalDialog(function () { pair[1](getGlobalDialog()) }) }, [])
        return pair[0]
      }

      var runtime = {
        call: null,
        _openSession: null,
        openSession: function (id) { if (typeof runtime._openSession === 'function') return runtime._openSession(id) },
      }

      function dismissMenu(menuPair) {
        if (menuPair && typeof menuPair[1] === 'function') menuPair[1](false)
      }

      /** 取远端 tidyCall 返回的 {ok, json} 并解析内层 JSON。 */
      function parseTidyInner(raw) {
        var outcome = normalizeRemoteOutcome(raw)
        if (!outcome.ok) return { ok: false, error: outcome.error }
        var value = outcome.value || {}
        if (value.ok === false) return { ok: false, error: value.error || '操作失败' }
        if (typeof value.json === 'string') {
          try { return { ok: true, data: JSON.parse(value.json) } } catch { return { ok: false, error: '响应 JSON 解析失败' } }
        }
        return { ok: true, data: {} }
      }

      function callTidy(method, args) {
        if (typeof runtime.call !== 'function') return Promise.reject(new Error('remote.ktRewind 未挂载'))
        return Promise.resolve().then(function () { return runtime.call(method, args) })
      }

      // --- 弹框：交接（来源会话右击 / 命令由 overlay 处理）---
      function HandoffDialog(props) {
        var state = props.state || {}
        var focusPair = useState('')
        var focus = focusPair[0]
        var setFocus = focusPair[1]
        var pendingPair = useState(false)
        var pending = pendingPair[0]
        var setPending = pendingPair[1]
        var errorPair = useState(null)
        var error = errorPair[0]
        var setError = errorPair[1]
        var optionsPair = useState(null)
        var options = optionsPair[0]
        var setOptions = optionsPair[1]
        var optionsErrorPair = useState(null)
        var optionsError = optionsErrorPair[0]
        var setOptionsError = optionsErrorPair[1]
        var presetPair = useState('')
        var preset = presetPair[0]
        var setPreset = presetPair[1]
        var providerPair = useState('')
        var provider = providerPair[0]
        var setProvider = providerPair[1]
        var modelPair = useState('')
        var model = modelPair[0]
        var setModel = modelPair[1]
        var effortPair = useState('')
        var effort = effortPair[0]
        var setEffort = effortPair[1]
        var teamPair = useState(false)
        var teamEnabled = teamPair[0]
        var setTeamEnabled = teamPair[1]

        function groupsOf(data) {
          var groups = data && data.models && Array.isArray(data.models.groups) ? data.models.groups : []
          var copy = groups.slice()
          var found = false
          for (var index = 0; index < copy.length; index += 1) {
            var group = copy[index]
            if (!group || group.id !== provider) continue
            if (Array.isArray(group.models) && group.models.some(function (entry) { return entry && entry.id === model })) found = true
          }
          if (!found && provider !== '' && model !== '') {
            copy.push({ id: provider, name: provider + '（当前）', models: [{ id: model, name: model + '（当前）' }] })
          }
          return copy
        }

        function findModel(groups, wantedProvider, wantedModel) {
          for (var gi = 0; gi < groups.length; gi += 1) {
            var group = groups[gi]
            if (!group || group.id !== wantedProvider) continue
            if (!Array.isArray(group.models)) continue
            for (var mi = 0; mi < group.models.length; mi += 1) {
              if (group.models[mi] && group.models[mi].id === wantedModel) return group.models[mi]
            }
          }
          return null
        }

        useEffect(function () {
          var cancelled = false
          if (typeof state.sessionId !== 'string' || state.sessionId === '') return undefined
          callTidy('handoffOptions', [state.sessionId]).then(function (raw) {
            if (cancelled) return
            var out = parseTidyInner(raw)
            if (!out.ok) { setOptionsError(out.error || '读取交接选项失败'); return }
            var data = out.data || {}
            var current = data.current || {}
            var groups = data.models && Array.isArray(data.models.groups) ? data.models.groups.slice() : []
            var wantedProvider = current.provider || (data.models && data.models.default && data.models.default.provider) || ''
            var wantedModel = current.model || (data.models && data.models.default && data.models.default.model) || ''
            var found = false
            for (var gi = 0; gi < groups.length; gi += 1) {
              var group = groups[gi]
              if (!group || group.id !== wantedProvider || !Array.isArray(group.models)) continue
              if (group.models.some(function (entry) { return entry && entry.id === wantedModel })) found = true
            }
            if (!found && wantedProvider !== '' && wantedModel !== '') {
              groups.push({ id: wantedProvider, name: wantedProvider + '（当前）', models: [{ id: wantedModel, name: wantedModel + '（当前）' }] })
            }
            var meta = findModel(groups, wantedProvider, wantedModel)
            var efforts = meta && meta.reasoning && Array.isArray(meta.reasoning.efforts) ? meta.reasoning.efforts : []
            var wantedEffort = current.reasoningEffort || (meta && meta.reasoning && meta.reasoning.defaultEffort) || ''
            if (wantedEffort !== '' && !efforts.some(function (entry) { return entry && entry.id === wantedEffort })) {
              efforts = efforts.concat([{ id: wantedEffort, name: wantedEffort + '（当前）' }])
            }
            var presets = Array.isArray(data.presets) ? data.presets.slice() : []
            var wantedPreset = current.agentPreset || ''
            if (wantedPreset === '') {
              var defaultPreset = presets.find(function (entry) { return entry && entry.isDefault === true })
              if (defaultPreset) wantedPreset = defaultPreset.id
            }
            if (wantedPreset !== '' && !presets.some(function (entry) { return entry && entry.id === wantedPreset })) {
              presets.push({ id: wantedPreset, name: wantedPreset + '（当前）' })
            }
            setOptions({ presets: presets, groups: groups, teamAvailable: data.teamAvailable !== false, current: current })
            setProvider(wantedProvider)
            setModel(wantedModel)
            setEffort(wantedEffort)
            setPreset(wantedPreset)
            setTeamEnabled(current.teamEnabled === true && data.teamAvailable !== false)
          }, function (caught) { if (!cancelled) setOptionsError(formatRemoteError(caught)) })
          return function () { cancelled = true }
        }, [state.sessionId])

        function chooseModel(encoded) {
          var pair
          try { pair = JSON.parse(encoded) } catch { pair = null }
          if (!Array.isArray(pair) || pair.length !== 2) return
          var nextProvider = String(pair[0] || '')
          var nextModel = String(pair[1] || '')
          setProvider(nextProvider)
          setModel(nextModel)
          var groups = options ? groupsOf(options) : []
          var meta = findModel(groups, nextProvider, nextModel)
          var efforts = meta && meta.reasoning && Array.isArray(meta.reasoning.efforts) ? meta.reasoning.efforts : []
          var nextEffort = meta && meta.reasoning && meta.reasoning.defaultEffort ? meta.reasoning.defaultEffort : (efforts[0] && efforts[0].id ? efforts[0].id : '')
          setEffort(nextEffort)
        }

        function submit() {
          if (pending) return
          setPending(true)
          setError(null)
          var request
          if (!options) {
            request = callTidy('handoffSession', [state.sessionId, focus.trim()])
          } else {
            var groups = groupsOf(options)
            var meta = findModel(groups, provider, model)
            var efforts = meta && meta.reasoning && Array.isArray(meta.reasoning.efforts) ? meta.reasoning.efforts : []
            var payload = { teamEnabled: options.teamAvailable === false ? false : !!teamEnabled }
            if (preset !== '') payload.agentPreset = preset
            if (provider !== '' && model !== '') {
              payload.provider = provider
              payload.model = model
              if (efforts.length > 0 && effort !== '') payload.reasoningEffort = effort
            }
            request = callTidy('handoffSessionWithOptions', [state.sessionId, focus.trim(), JSON.stringify(payload)])
          }
          request.then(function (raw) {
            var outcome = normalizeRemoteOutcome(raw)
            setPending(false)
            if (!outcome.ok) { setError(outcome.error); return }
            var value = outcome.value || {}
            if (value.ok === false) { setError(value.error || '交接失败'); return }
            props.onClose()
            if (typeof value.warning === 'string' && value.warning !== '') showToast('warn', '已创建交接对话；' + value.warning)
            else showToast('ok', '已创建交接对话并打开')
            if (typeof props.onOpenSession === 'function' && typeof value.sessionId === 'string') props.onOpenSession(value.sessionId)
          }, function (caught) {
            setPending(false)
            setError(formatRemoteError(caught))
          })
        }

        var loading = !options && !optionsError
        var fieldStyle = { marginBottom: '10px' }
        var currentGroups = options ? groupsOf(options) : []
        var currentMeta = options ? findModel(currentGroups, provider, model) : null
        var efforts = currentMeta && currentMeta.reasoning && Array.isArray(currentMeta.reasoning.efforts) ? currentMeta.reasoning.efforts : []
        if (options && effort !== '' && !efforts.some(function (entry) { return entry && entry.id === effort })) efforts = efforts.concat([{ id: effort, name: effort + '（当前）' }])

        var presetNodes = (options ? options.presets : []).map(function (entry) {
          return createElement('option', { key: 'preset-' + entry.id, value: entry.id, disabled: entry.broken === true }, (entry.name ? entry.name + ' · ' : '') + entry.id)
        })
        if (preset === '') presetNodes.unshift(createElement('option', { key: 'preset-default', value: '' }, '默认预设'))
        var modelNodes = currentGroups.map(function (group) {
          var optionNodes = (Array.isArray(group.models) ? group.models : []).map(function (entry) {
            return createElement('option', { key: 'model-' + group.id + '/' + entry.id, value: JSON.stringify([group.id, entry.id]) }, entry.name && entry.name !== entry.id ? entry.name + ' · ' + entry.id : entry.id)
          })
          return createElement('optgroup', { key: 'group-' + group.id, label: group.name || group.id }, optionNodes)
        })
        if (provider === '' || model === '') modelNodes.unshift(createElement('option', { key: 'model-default', value: JSON.stringify([provider, model]) }, '默认模型'))
        var effortNodes = efforts.map(function (entry) {
          return createElement('option', { key: 'effort-' + entry.id, value: entry.id }, entry.name ? entry.name + ' · ' + entry.id : entry.id)
        })
        if (efforts.length === 0) effortNodes.push(createElement('option', { key: 'effort-none', value: '' }, '该模型没有可选的推理等级'))

        return createElement(DialogShell, {
          kind: 'handoff',
          title: '交接为新对话',
          pending: pending,
          onCancel: function () { if (!pending) props.onClose() },
        },
          createElement('h3', { className: 'kt-rewind-modal-title' }, '交接为新对话'),
          createElement('p', { className: 'kt-rewind-modal-text' }, (state.displayTitle || shortIdText(state.sessionId)) + ' 将生成交接摘要，并新建一个同工作区的对话、自动发送首条消息。'),
          loading ? createElement('p', { className: 'kt-rewind-tidy-meta' }, '加载预设/模型选项…') : null,
          optionsError ? createElement('p', { className: 'kt-rewind-tidy-meta' }, '读取预设/模型选项失败（' + optionsError + '）；仍可按来源会话默认选择交接。') : null,
          createElement('label', { className: 'kt-rewind-tidy-field', style: fieldStyle },
            createElement('span', null, '新对话的 Agent 预设'),
            createElement('select', {
              className: 'kt-rewind-tidy-input',
              'data-kt-rewind-handoff-preset': '',
              value: preset,
              disabled: pending || loading,
              onChange: function (event) { setPreset(String(event.target.value || '')) },
            }, presetNodes)),
          createElement('label', { className: 'kt-rewind-tidy-field', style: fieldStyle },
            createElement('span', null, '模型'),
            createElement('select', {
              className: 'kt-rewind-tidy-input',
              'data-kt-rewind-handoff-model': '',
              value: JSON.stringify([provider, model]),
              disabled: pending || loading,
              onChange: function (event) { chooseModel(String(event.target.value || '[]')) },
            }, modelNodes)),
          createElement('label', { className: 'kt-rewind-tidy-field', style: fieldStyle },
            createElement('span', null, '推理等级（effort）'),
            createElement('select', {
              className: 'kt-rewind-tidy-input',
              'data-kt-rewind-handoff-effort': '',
              value: effort,
              disabled: pending || loading || efforts.length === 0,
              onChange: function (event) { setEffort(String(event.target.value || '')) },
            }, effortNodes)),
          createElement('label', { className: 'kt-rewind-tidy-field', style: fieldStyle },
            createElement('input', {
              type: 'checkbox',
              'data-kt-rewind-handoff-team': '',
              checked: teamEnabled,
              disabled: pending || loading || (options && options.teamAvailable === false),
              onChange: function (event) { setTeamEnabled(!!(event.target && event.target.checked)) },
            }),
            createElement('span', null, '为新对话开启团队协作（Agent Teams）' + (options && options.teamAvailable === false ? '（当前部署不支持）' : ''))),
          createElement('label', { className: 'kt-rewind-tidy-field', style: fieldStyle },
            createElement('span', null, '下一段重点（可选）'),
            createElement('textarea', {
              className: 'kt-rewind-modal-textarea',
              rows: 3,
              'data-kt-rewind-handoff-focus': '',
              placeholder: '例如：继续完成对话框清理并跑测试',
              value: focus,
              disabled: pending,
              onChange: function (event) { setFocus(event.target.value) },
            })),
          error ? createElement('p', { className: 'kt-rewind-modal-error', role: 'alert' }, error) : null,
          createElement('div', { className: 'kt-rewind-modal-actions' },
            createElement('button', {
              type: 'button',
              className: 'kt-rewind-btn',
              'data-kt-rewind-handoff-cancel': '',
              disabled: pending,
              onClick: props.onClose,
            }, '取消'),
            createElement('button', {
              type: 'button',
              className: 'kt-rewind-btn kt-rewind-btn-primary',
              'data-kt-rewind-handoff-confirm': '',
              disabled: pending || loading,
              onClick: submit,
            }, pending ? '生成中…' : '生成并打开')))
      }

      // --- 弹框：移入回收站（右键菜单危险操作二次确认）---
      function TidyTrashDialog(props) {
        var pendingPair = useState(false)
        var pending = pendingPair[0]
        var setPending = pendingPair[1]
        var errorPair = useState(null)
        var error = errorPair[0]
        var setError = errorPair[1]
        var state = props.state || {}

        function submit() {
          if (pending) return
          setPending(true)
          setError(null)
          callTidy('tidyCall', [JSON.stringify({ op: 'trash', sessionId: state.sessionId, title: state.displayTitle || '' })]).then(function (raw) {
            var out = parseTidyInner(raw)
            setPending(false)
            if (!out.ok) { setError(out.error); return }
            props.onClose()
            showToast('ok', '已移入回收站')
            if (typeof props.onChanged === 'function') props.onChanged()
          }, function (caught) {
            setPending(false)
            setError(formatRemoteError(caught))
          })
        }

        var bytes = isFiniteNumber(state.bytes) ? state.bytes : 0
        return createElement(DialogShell, {
          kind: 'tidy-trash',
          title: '移入回收站',
          pending: pending,
          onCancel: function () { if (!pending) props.onClose() },
        },
          createElement('h3', { className: 'kt-rewind-modal-title' }, '移入回收站'),
          createElement('p', { className: 'kt-rewind-modal-text' }, (state.displayTitle || shortIdText(state.sessionId)) + '（1 个对话' + (bytes > 0 ? '，约 ' + formatBytesText(bytes) : '') + '）'),
          createElement('p', { className: 'kt-rewind-modal-note' }, '移入回收站后可在保留期内恢复；到期后由回收站清理物理删除。运行中、置顶或受保护的对话不会删除。'),
          error ? createElement('p', { className: 'kt-rewind-modal-error', role: 'alert' }, error) : null,
          createElement('div', { className: 'kt-rewind-modal-actions' },
            createElement('button', {
              type: 'button',
              className: 'kt-rewind-btn',
              'data-kt-rewind-trash-cancel': '',
              disabled: pending,
              onClick: props.onClose,
            }, '取消'),
            createElement('button', {
              type: 'button',
              className: 'kt-rewind-btn kt-rewind-btn-danger',
              'data-kt-rewind-trash-confirm': '',
              disabled: pending,
              onClick: submit,
            }, pending ? '处理中…' : '移入回收站')))
      }

      function GlobalDialogsHost(props) {
        var state = useGlobalDialog()
        var hostRef = useRef(null)
        if (!hostRef.current) hostRef.current = {}
        useEffect(function () {
          var token = hostRef.current
          dialogHosts.push(token)
          return function () {
            var index = dialogHosts.indexOf(token)
            if (index >= 0) dialogHosts.splice(index, 1)
          }
        }, [])
        if (!state) return null
        if (dialogHosts.length > 0 && dialogHosts[0] !== hostRef.current) return null
        if (state.kind === 'handoff') {
          return createElement(HandoffDialog, { state: state, onClose: props.onClose, onOpenSession: props.onOpenSession })
        }
        if (state.kind === 'tidy-trash') {
          return createElement(TidyTrashDialog, { state: state, onClose: props.onClose, onChanged: props.onChanged })
        }
        return null
      }

      // --- 侧栏会话右键菜单条目（sidebar.workspaces.session.menu.item）---
      function useSessionExtraInfo(sessionId) {
        var pair = useState(null)
        var info = pair[0]
        var setInfo = pair[1]
        useEffect(function () {
          var alive = true
          callTidy('tidyCall', [JSON.stringify({ op: 'sessionInfo', sessionId: sessionId })]).then(function (raw) {
            if (!alive) return
            var out = parseTidyInner(raw)
            if (out.ok && out.data && typeof out.data === 'object') setInfo(out.data)
          }, function () { /* 菜单项保持禁用 */ })
          return function () { alive = false }
        }, [sessionId])
        return info
      }

      function HandoffMenuItem(props) {
        var menuPair = typeof props.useMenuOpenState === 'function' ? props.useMenuOpenState() : null
        var info = useSessionExtraInfo(props.sessionId)
        if (info && isHandoffBlockedOrigin(info.origin)) return null
        return createElement('button', {
          type: 'button',
          role: 'menuitem',
          className: 'kt-rewind-menu-item',
          'data-kt-rewind-menu': 'handoff',
          onClick: function () {
            dismissMenu(menuPair)
            openGlobalDialog({ kind: 'handoff', sessionId: props.sessionId, displayTitle: props.displayTitle || '' })
          },
        }, '交接…')
      }

      function ProtectMenuItem(props) {
        var menuPair = typeof props.useMenuOpenState === 'function' ? props.useMenuOpenState() : null
        var info = useSessionExtraInfo(props.sessionId)
        var busyPair = useState(false)
        var busy = busyPair[0]
        var setBusy = busyPair[1]
        var label = info && info.protected ? '取消保护' : '保护对话'

        function click() {
          if (!info || busy) return
          dismissMenu(menuPair)
          setBusy(true)
          var op = info.protected ? 'unprotect' : 'protect'
          callTidy('tidyCall', [JSON.stringify({ op: op, sessionId: props.sessionId })]).then(function (raw) {
            setBusy(false)
            var out = parseTidyInner(raw)
            if (!out.ok) { showToast('error', out.error); return }
            showToast('ok', info.protected ? '已取消保护' : '已保护该对话（不自动归档、永不删除）')
          }, function (caught) {
            setBusy(false)
            showToast('error', formatRemoteError(caught))
          })
        }

        return createElement('button', {
          type: 'button',
          role: 'menuitem',
          className: 'kt-rewind-menu-item',
          'data-kt-rewind-menu': 'protect',
          disabled: busy || !info,
          onClick: click,
        }, busy ? '处理中…' : label)
      }

      function ArchiveMenuItem(props) {
        var menuPair = typeof props.useMenuOpenState === 'function' ? props.useMenuOpenState() : null
        var info = useSessionExtraInfo(props.sessionId)
        var busyPair = useState(false)
        var busy = busyPair[0]
        var setBusy = busyPair[1]
        var archived = !!(info && info.archived)
        var blocked = !!info && !archived && (info.live === true || info.pinned === true)
        var label = archived ? '取消归档' : '立即归档'
        var reason = !info ? '' : blocked ? (info.pinned ? '置顶对话不可归档（先取消置顶）' : '会话正在使用中') : ''

        function click() {
          if (!info || busy || blocked) return
          dismissMenu(menuPair)
          setBusy(true)
          var op = archived ? 'unarchive' : 'archive'
          callTidy('tidyCall', [JSON.stringify({ op: op, sessionId: props.sessionId })]).then(function (raw) {
            setBusy(false)
            var out = parseTidyInner(raw)
            if (!out.ok) { showToast('error', out.error); return }
            showToast('ok', archived ? '已取消归档' : '已归档该对话')
          }, function (caught) {
            setBusy(false)
            showToast('error', formatRemoteError(caught))
          })
        }

        return createElement('button', {
          type: 'button',
          role: 'menuitem',
          className: 'kt-rewind-menu-item',
          'data-kt-rewind-menu': 'archive',
          disabled: busy || !info || blocked,
          title: reason,
          onClick: click,
        }, busy ? '处理中…' : label)
      }

      function TrashMenuItem(props) {
        var menuPair = typeof props.useMenuOpenState === 'function' ? props.useMenuOpenState() : null
        var info = useSessionExtraInfo(props.sessionId)
        var blocked = !!info && (info.live === true || info.pinned === true || info.protected === true)
        var reason = !info ? '' : info.live ? '会话正在使用中' : info.pinned ? '置顶对话不可删除（先取消置顶）' : info.protected ? '受保护的对话永不删除（先取消保护）' : ''

        return createElement('button', {
          type: 'button',
          role: 'menuitem',
          className: 'kt-rewind-menu-item',
          'data-kt-rewind-menu': 'trash',
          disabled: !info || blocked,
          title: reason,
          onClick: function () {
            if (!info || blocked) return
            dismissMenu(menuPair)
            openGlobalDialog({
              kind: 'tidy-trash',
              sessionId: props.sessionId,
              displayTitle: props.displayTitle || '',
              bytes: isFiniteNumber(info.bytes) ? info.bytes : 0,
            })
          },
        }, '移入回收站')
      }

      // --- 设置页「对话整理」标签页（settings.section）---
      function TidyPolicyFields(props) {
        var policy = props.policy || {}
        var onChange = props.onChange
        function numField(key, label) {
          return createElement('label', { key: key, className: 'kt-rewind-tidy-field' },
            createElement('span', null, label),
            createElement('input', {
              type: 'number',
              min: 1,
              className: 'kt-rewind-tidy-input',
              'data-kt-rewind-tidy-field': key,
              value: policy[key] === undefined || policy[key] === null ? '' : String(policy[key]),
              onChange: function (event) { onChange(key, Number(event.target.value)) },
            }))
        }
        function checkField(key, label) {
          return createElement('label', { key: key, className: 'kt-rewind-tidy-check' },
            createElement('input', {
              type: 'checkbox',
              'data-kt-rewind-tidy-field': key,
              checked: policy[key] === true,
              onChange: function (event) { onChange(key, !!event.target.checked) },
            }), label)
        }
        return createElement('div', { className: 'kt-rewind-tidy-grid' },
          numField('archiveAfterDays', '归档阈值（天）'),
          numField('deleteAfterDays', '删除阈值（天）'),
          numField('trashRetentionDays', '回收站保留（天）'),
          numField('checkIntervalMinutes', '自动检查间隔（分钟）'),
          checkField('autoArchive', '自动归档（默认开）'),
          checkField('autoDelete', '自动删除（默认关，仅移入回收站）'))
      }

      function TidySettingsSection() {
        var dataPair = useState(null)
        var data = dataPair[0]
        var setData = dataPair[1]
        var draftPair = useState(null)
        var draft = draftPair[0]
        var setDraft = draftPair[1]
        var wsEditPair = useState(null)
        var wsEdit = wsEditPair[0]
        var setWsEdit = wsEditPair[1]
        var confirmPair = useState(null)
        var confirmState = confirmPair[0]
        var setConfirm = confirmPair[1]
        var busyPair = useState(false)
        var busy = busyPair[0]
        var setBusy = busyPair[1]
        var messagePair = useState(null)
        var message = messagePair[0]
        var setMessage = messagePair[1]
        var errorPair = useState(null)
        var error = errorPair[0]
        var setError = errorPair[1]
        var compactPair = useState(null)
        var compactCfg = compactPair[0]
        var setCompactCfg = compactPair[1]
        var thresholdPair = useState('')
        var thresholdDraft = thresholdPair[0]
        var setThresholdDraft = thresholdPair[1]

        useEffect(function () {
          if (!compactCfg) return
          var current = Number(compactCfg.thresholdPercent) > 0 ? String(compactCfg.thresholdPercent) : ''
          setThresholdDraft(current)
        }, [compactCfg && compactCfg.thresholdPercent])

        function refreshCompact() {
          return callTidy('tidyCall', [JSON.stringify({ op: 'compactSettingsGet' })]).then(function (raw) {
            var out = parseTidyInner(raw)
            if (out.ok && out.data) setCompactCfg(out.data)
          }, function () { /* 开关信息读取失败不阻塞整理页 */ })
        }

        function toggleReplaceNative(next) {
          if (busy) return
          setBusy(true)
          setMessage(null)
          setError(null)
          callTidy('tidyCall', [JSON.stringify({ op: 'compactSettingsSet', replaceNative: next === true })]).then(function (raw) {
            var out = parseTidyInner(raw)
            setBusy(false)
            if (!out.ok) { setError(out.error); return }
            setMessage({ kind: 'ok', text: next === true ? '已接管上下文压缩：原生自动压缩、溢出恢复与 /compact 将按指南文档生成交接文档' : '已关闭接管：恢复 DSH 原生压缩' })
            void refreshCompact()
          }, function (caught) { setBusy(false); setError(formatRemoteError(caught)) })
        }

        function saveThreshold() {
          if (busy) return
          var raw = String(thresholdDraft == null ? '' : thresholdDraft).trim()
          var percent = raw === '' ? 0 : Number(raw)
          if (!Number.isInteger(percent) || percent < 0 || percent > 99) {
            setMessage({ kind: 'error', text: '压缩触发阈值请输入 0–99 的整数（留空表示使用宿主原生阈值）' })
            return
          }
          if (compactCfg && percent === (compactCfg.thresholdPercent || 0)) return
          setBusy(true)
          setMessage(null)
          setError(null)
          callTidy('tidyCall', [JSON.stringify({ op: 'compactSettingsSet', thresholdPercent: percent })]).then(function (res) {
            var out = parseTidyInner(res)
            setBusy(false)
            if (!out.ok) { setError(out.error); return }
            setMessage({ kind: 'ok', text: percent > 0 ? '压缩触发阈值已设为 ' + percent + '%' : '已恢复宿主原生压缩阈值' })
            void refreshCompact()
          }, function (caught) { setBusy(false); setError(formatRemoteError(caught)) })
        }

        function refresh() {
          void refreshCompact()
          return callTidy('tidyGet', []).then(function (raw) {
            var out = parseTidyInner(raw)
            if (!out.ok) { setError(out.error); return }
            var next = out.data || {}
            setError(null)
            setData(next)
            if (next.state && next.state.global) setDraft(Object.assign({}, next.state.global))
          }, function (caught) { setError(formatRemoteError(caught)) })
        }

        useEffect(function () { void refresh() }, [])

        function saveGlobal() {
          if (busy || !draft) return
          setBusy(true)
          setMessage(null)
          setError(null)
          callTidy('tidySavePolicy', [JSON.stringify({ global: draft })]).then(function (raw) {
            var out = parseTidyInner(raw)
            setBusy(false)
            if (!out.ok) { setError(out.error); return }
            setMessage({ kind: 'ok', text: '策略已保存' })
            void refresh()
          }, function (caught) { setBusy(false); setError(formatRemoteError(caught)) })
        }

        function saveWorkspace(workspaceId, patch) {
          if (busy) return
          setBusy(true)
          setMessage(null)
          setError(null)
          // 只保存与当前全局策略不同的字段，未改的项继续跟随全局；全部相同则视为移除覆盖。
          var toSave = patch
          if (patch !== null && data && data.state && data.state.global) {
            var globalPolicy = data.state.global
            var diff = {}
            Object.keys(patch).forEach(function (key) {
              if (patch[key] !== globalPolicy[key]) diff[key] = patch[key]
            })
            toSave = Object.keys(diff).length > 0 ? diff : null
          }
          var payload = { workspaces: {} }
          payload.workspaces[workspaceId] = toSave
          callTidy('tidySavePolicy', [JSON.stringify(payload)]).then(function (raw) {
            var out = parseTidyInner(raw)
            setBusy(false)
            if (!out.ok) { setError(out.error); return }
            setWsEdit(null)
            setMessage({ kind: 'ok', text: patch === null ? '已移除工作区覆盖' : (toSave === null ? '已保存（与全局一致，无覆盖项）' : '工作区覆盖已保存') })
            void refresh()
          }, function (caught) { setBusy(false); setError(formatRemoteError(caught)) })
        }

        function runOp(op, okText) {
          if (busy) return
          setBusy(true)
          setMessage(null)
          setError(null)
          callTidy('tidyCall', [JSON.stringify(op)]).then(function (raw) {
            var out = parseTidyInner(raw)
            if (!out.ok) { setBusy(false); setConfirm(null); setError(out.error); return }
            return refresh().then(function () {
              setBusy(false)
              setConfirm(null)
              setMessage({ kind: 'ok', text: typeof okText === 'function' ? okText(out.data || {}) : okText })
            })
          }, function (caught) { setBusy(false); setError(formatRemoteError(caught)) })
        }

        function purgeAll(ids) {
          if (busy) return
          setBusy(true)
          setMessage(null)
          setError(null)
          var chain = Promise.resolve()
          var purged = 0
          ids.forEach(function (trashId) {
            chain = chain.then(function () {
              return callTidy('tidyCall', [JSON.stringify({ op: 'purge', trashId: trashId })]).then(function (raw) {
                var out = parseTidyInner(raw)
                if (out.ok) purged += 1
              })
            })
          })
          chain.then(function () {
            return refresh().then(function () {
              setBusy(false)
              setConfirm(null)
              setMessage({ kind: 'ok', text: '已永久清理 ' + purged + ' 个回收站条目' })
            })
          }, function (caught) { setBusy(false); setError(formatRemoteError(caught)) })
        }

        function wsTitle(workspaceId) {
          if (!data || !Array.isArray(data.workspaces)) return shortIdText(workspaceId)
          for (var i = 0; i < data.workspaces.length; i++) {
            if (data.workspaces[i].id === workspaceId) return data.workspaces[i].title || data.workspaces[i].path || shortIdText(workspaceId)
          }
          return shortIdText(workspaceId)
        }

        function candidateRow(item) {
          return createElement('li', { key: item.sessionId, className: 'kt-rewind-tidy-row' },
            createElement('span', { className: 'kt-rewind-tidy-meta' }, shortIdText(item.sessionId) + ' · 闲置 ' + Number(item.idleDays || 0).toFixed(1) + ' 天 · ' + formatBytesText(item.bytes) + (item.workspaceId ? ' · ' + wsTitle(item.workspaceId) : '')))
        }

        function confirmBox(kind, lines, confirmLabel, danger, onConfirm) {
          if (!confirmState || confirmState.kind !== kind) return null
          return createElement('div', { className: 'kt-rewind-tidy-confirm', 'data-kt-rewind-tidy-confirm': kind },
            lines.map(function (line, index) { return createElement('div', { key: index }, line) }),
            createElement('div', { className: 'kt-rewind-tidy-actions' },
              createElement('button', {
                type: 'button',
                className: 'kt-rewind-btn ' + (danger ? 'kt-rewind-btn-danger' : 'kt-rewind-btn-primary'),
                'data-kt-rewind-tidy-confirm-yes': kind,
                disabled: busy,
                onClick: onConfirm,
              }, busy ? '处理中…' : confirmLabel),
              createElement('button', {
                type: 'button',
                className: 'kt-rewind-btn',
                'data-kt-rewind-tidy-confirm-no': kind,
                disabled: busy,
                onClick: function () { setConfirm(null) },
              }, '取消')))
        }

        var children = []
        children.push(createElement('h3', { key: 'title' }, '对话整理'))
        if (error) children.push(createElement('p', { key: 'err', className: 'kt-rewind-tidy-error', role: 'alert', 'data-kt-rewind-tidy-error': '' }, error))
        if (message) children.push(createElement('p', { key: 'msg', className: message.kind === 'ok' ? 'kt-rewind-tidy-ok' : 'kt-rewind-tidy-error', 'data-kt-rewind-tidy-message': '' }, message.text))
        if (!data) {
          if (!error) children.push(createElement('p', { key: 'loading', className: 'kt-rewind-tidy-meta' }, '加载中…'))
          return createElement(react.Fragment, null,
            createElement('div', { className: 'kt-rewind-tidy', 'data-kt-rewind-tidy': '' }, children),
            createElement(GlobalDialogsHost, { onClose: closeGlobalDialog, onOpenSession: function (id) { runtime.openSession(id) } }))
        }

        // 上下文压缩：接管开关（替代原生压缩器摘要提示词）
        if (compactCfg) {
          children.push(createElement('div', { key: 'compact', className: 'kt-rewind-tidy-section' },
            createElement('h3', null, '上下文压缩'),
            createElement('label', { className: 'kt-rewind-tidy-field' },
              createElement('input', {
                type: 'checkbox',
                'data-kt-rewind-compact-replace': '',
                checked: compactCfg.replaceNative === true,
                disabled: busy,
                onChange: function (event) { toggleReplaceNative(!!(event && event.target && event.target.checked)) },
              }),
              createElement('span', null, '用本插件替代原生压缩（自动压缩、溢出恢复与 /compact）')),
            createElement('label', { className: 'kt-rewind-tidy-field' },
              createElement('span', null, '触发压缩的上下文占比（%）'),
              createElement('input', {
                type: 'number',
                min: 1,
                max: 99,
                step: 1,
                className: 'kt-rewind-tidy-input',
                'data-kt-rewind-compact-threshold': '',
                placeholder: '留空用原生',
                value: thresholdDraft,
                disabled: busy,
                onChange: function (event) { setThresholdDraft(event && event.target ? String(event.target.value) : '') },
                onBlur: saveThreshold,
                onKeyDown: function (event) { if (event && event.key === 'Enter') { event.preventDefault?.(); saveThreshold() } },
              })),
            createElement('p', { className: 'kt-rewind-tidy-meta' },
              '保留要求文档：' + compactCfg.preservePath + (compactCfg.preserveExists ? '（已存在，会追加到内置指南）' : '（未创建；新建此文件写入必须保留的内容）'))))
        }

        // 全局策略
        if (draft) {
          children.push(createElement('div', { key: 'policy', className: 'kt-rewind-tidy-section' },
            createElement('h3', null, '全局策略'),
            createElement(TidyPolicyFields, {
              policy: draft,
              onChange: function (key, value) {
                setDraft(function (current) {
                  var next = Object.assign({}, current || {})
                  next[key] = value
                  return next
                })
              },
            }),
            createElement('p', { className: 'kt-rewind-tidy-meta' }, '归档候选 = 未归档且闲置超过归档阈值；删除候选 = 已归档且闲置超过删除阈值。使用中、置顶、受保护、当前会话永不自动处理。'),
            createElement('div', { className: 'kt-rewind-tidy-actions' },
              createElement('button', { type: 'button', className: 'kt-rewind-btn kt-rewind-btn-primary', 'data-kt-rewind-tidy-save': '', disabled: busy, onClick: saveGlobal }, busy ? '保存中…' : '保存策略'),
              createElement('button', { type: 'button', className: 'kt-rewind-btn', 'data-kt-rewind-tidy-refresh': '', disabled: busy, onClick: function () { void refresh() } }, '刷新'))))
        }

        // 工作区覆盖
        var wsChildren = [createElement('h3', { key: 'h' }, '工作区覆盖')]
        ;(data.workspaces || []).forEach(function (workspace) {
          var overridden = !!(data.state.workspaces && data.state.workspaces[workspace.id])
          wsChildren.push(createElement('div', { key: workspace.id, className: 'kt-rewind-tidy-row' },
            createElement('span', null, (workspace.title || workspace.path || shortIdText(workspace.id)) + ' ', createElement('span', { className: 'kt-rewind-tidy-meta' }, workspace.count + ' 个会话' + (overridden ? ' · 已覆盖' : ''))),
            createElement('button', {
              type: 'button',
              className: 'kt-rewind-btn',
              'data-kt-rewind-tidy-ws-edit': workspace.id,
              disabled: busy,
              onClick: function () {
                var effective = Object.assign({}, data.state.global)
                var patch = data.state.workspaces && data.state.workspaces[workspace.id]
                if (patch) Object.assign(effective, patch)
                setWsEdit({ workspaceId: workspace.id, title: workspace.title || workspace.path || workspace.id, policy: effective })
              },
            }, overridden ? '编辑覆盖' : '覆盖设置')))
          if (wsEdit && wsEdit.workspaceId === workspace.id) {
            wsChildren.push(createElement('div', { key: workspace.id + ':edit', className: 'kt-rewind-tidy-confirm' },
              createElement(TidyPolicyFields, {
                policy: wsEdit.policy,
                onChange: function (key, value) {
                  setWsEdit(function (current) {
                    if (!current) return current
                    var policy = Object.assign({}, current.policy)
                    policy[key] = value
                    return { workspaceId: current.workspaceId, title: current.title, policy: policy }
                  })
                },
              }),
              createElement('div', { className: 'kt-rewind-tidy-actions' },
                createElement('button', { type: 'button', className: 'kt-rewind-btn kt-rewind-btn-primary', disabled: busy, onClick: function () { saveWorkspace(workspace.id, wsEdit.policy) } }, '保存覆盖'),
                overridden ? createElement('button', { type: 'button', className: 'kt-rewind-btn', disabled: busy, onClick: function () { saveWorkspace(workspace.id, null) } }, '移除覆盖') : null,
                createElement('button', { type: 'button', className: 'kt-rewind-btn', disabled: busy, onClick: function () { setWsEdit(null) } }, '取消'))))
          }
        })
        children.push(createElement('div', { key: 'workspaces', className: 'kt-rewind-tidy-section' }, wsChildren))

        // 待处理（预览 → 确认 → 执行）
        var archivePlan = data.plan && Array.isArray(data.plan.archive) ? data.plan.archive : []
        var deletePlan = data.plan && Array.isArray(data.plan.delete) ? data.plan.delete : []
        var pendingChildren = [
          createElement('h3', { key: 'h' }, '待处理'),
          createElement('div', { key: 'a-row', className: 'kt-rewind-tidy-row' },
            createElement('span', null, '待归档：' + archivePlan.length + ' 个' + (archivePlan.length ? '（' + formatBytesText(data.plan.archiveBytes) + '）' : '')),
            createElement('button', {
              type: 'button', className: 'kt-rewind-btn', 'data-kt-rewind-tidy-archive': '',
              disabled: busy || archivePlan.length === 0,
              onClick: function () { setConfirm({ kind: 'archive', ids: archivePlan.map(function (item) { return item.sessionId }), count: archivePlan.length, bytes: data.plan.archiveBytes || 0 }) },
            }, '归档…')),
          archivePlan.length ? createElement('ul', { key: 'a-list', className: 'kt-rewind-tidy-list' }, archivePlan.slice(0, 50).map(candidateRow)) : null,
          confirmBox('archive', [
            '将调用 DSH 官方归档 ' + (confirmState ? confirmState.count : 0) + ' 个对话（共 ' + formatBytesText(confirmState ? confirmState.bytes : 0) + '）。',
            '归档后侧栏默认隐藏、可随时取消归档，不删除日志。',
          ], '确认归档', false, function () {
            if (!confirmState) return
            runOp({ op: 'batchArchive', sessionIds: confirmState.ids }, function (result) {
              var skipped = Array.isArray(result.skipped) ? result.skipped.length : 0
              return '已归档 ' + (result.count || 0) + ' 个对话' + (skipped ? '，跳过 ' + skipped + ' 个' : '')
            })
          }),
          createElement('div', { key: 'd-row', className: 'kt-rewind-tidy-row' },
            createElement('span', null, '待移入回收站：' + deletePlan.length + ' 个' + (deletePlan.length ? '（' + formatBytesText(data.plan.deleteBytes) + '）' : '')),
            createElement('button', {
              type: 'button', className: 'kt-rewind-btn', 'data-kt-rewind-tidy-trash': '',
              disabled: busy || deletePlan.length === 0,
              onClick: function () { setConfirm({ kind: 'trash', ids: deletePlan.map(function (item) { return item.sessionId }), count: deletePlan.length, bytes: data.plan.deleteBytes || 0 }) },
            }, '移入回收站…')),
          deletePlan.length ? createElement('ul', { key: 'd-list', className: 'kt-rewind-tidy-list' }, deletePlan.slice(0, 50).map(candidateRow)) : null,
          confirmBox('trash', [
            '将把 ' + (confirmState ? confirmState.count : 0) + ' 个已归档对话移入回收站（共 ' + formatBytesText(confirmState ? confirmState.bytes : 0) + '）。',
            '回收站默认保留 ' + data.state.global.trashRetentionDays + ' 天，期间可恢复；到期后物理清理。',
          ], '确认移入回收站', true, function () {
            if (!confirmState) return
            runOp({ op: 'batchTrash', sessionIds: confirmState.ids }, function (result) {
              var skipped = Array.isArray(result.skipped) ? result.skipped.length : 0
              return '已移入回收站 ' + (result.count || 0) + ' 个对话' + (skipped ? '，跳过 ' + skipped + ' 个' : '')
            })
          }),
        ]
        children.push(createElement('div', { key: 'pending', className: 'kt-rewind-tidy-section' }, pendingChildren))

        // 回收站
        var trashItems = Array.isArray(data.trash) ? data.trash : []
        var expiredItems = trashItems.filter(function (item) { return item.expired === true })
        var trashBytes = trashItems.reduce(function (sum, item) { return sum + (isFiniteNumber(item.bytes) ? item.bytes : 0) }, 0)
        var trashChildren = [
          createElement('h3', { key: 'h' }, '回收站'),
          createElement('div', { key: 't-head', className: 'kt-rewind-tidy-row' },
            createElement('span', null, '回收站：' + trashItems.length + ' 个' + (trashItems.length ? '（' + formatBytesText(trashBytes) + '）' : '') + (expiredItems.length ? '，其中 ' + expiredItems.length + ' 个已到期' : '')),
            createElement('span', { className: 'kt-rewind-tidy-actions' },
              expiredItems.length ? createElement('button', {
                type: 'button', className: 'kt-rewind-btn', 'data-kt-rewind-tidy-purge-expired': '', disabled: busy,
                onClick: function () { setConfirm({ kind: 'purgeExpired', ids: expiredItems.map(function (item) { return item.id }), count: expiredItems.length, bytes: expiredItems.reduce(function (sum, item) { return sum + (item.bytes || 0) }, 0) }) },
              }, '清理到期条目…') : null,
              trashItems.length ? createElement('button', {
                type: 'button', className: 'kt-rewind-btn', 'data-kt-rewind-tidy-purge-all': '', disabled: busy,
                onClick: function () { setConfirm({ kind: 'purgeAll', ids: trashItems.map(function (item) { return item.id }), count: trashItems.length, bytes: trashBytes }) },
              }, '清空回收站…') : null)),
          confirmBox('purgeExpired', [
            '将永久删除 ' + (confirmState ? confirmState.count : 0) + ' 个已到期的回收站条目（' + formatBytesText(confirmState ? confirmState.bytes : 0) + '）。',
            '物理删除后无法恢复。',
          ], '永久清理', true, function () {
            runOp({ op: 'purgeExpired' }, function (result) { return '已永久清理 ' + (Array.isArray(result.purged) ? result.purged.length : 0) + ' 个到期条目' })
          }),
          confirmBox('purgeAll', [
            '将清空回收站全部 ' + (confirmState ? confirmState.count : 0) + ' 个条目（' + formatBytesText(confirmState ? confirmState.bytes : 0) + '）。',
            '物理删除后无法恢复。',
          ], '清空回收站', true, function () { if (confirmState) purgeAll(confirmState.ids) }),
          confirmBox('purgeOne', [
            '将永久删除该回收站条目（' + formatBytesText(confirmState ? confirmState.bytes : 0) + '）。',
            '物理删除后无法恢复。',
          ], '永久删除', true, function () { if (confirmState) runOp({ op: 'purge', trashId: confirmState.trashId }, '已永久清理该条目') }),
        ]
        trashItems.slice(0, 50).forEach(function (item) {
          trashChildren.push(createElement('div', { key: item.id, className: 'kt-rewind-tidy-row' },
            createElement('span', null,
              shortIdText(item.sessionId),
              item.title ? ' ' + item.title : '',
              createElement('span', { className: 'kt-rewind-tidy-meta' }, ' · ' + formatBytesText(item.bytes) + ' · ' + formatTimeText(item.trashedAt)),
              item.expired ? createElement('span', { className: 'kt-rewind-tidy-badge' }, '已到期') : null),
            createElement('span', { className: 'kt-rewind-tidy-actions' },
              createElement('button', { type: 'button', className: 'kt-rewind-btn', 'data-kt-rewind-tidy-restore': item.id, disabled: busy, onClick: function () { runOp({ op: 'restore', trashId: item.id }, '已恢复该对话') } }, '恢复'),
              createElement('button', { type: 'button', className: 'kt-rewind-btn', 'data-kt-rewind-tidy-purge-one': item.id, disabled: busy, onClick: function () { setConfirm({ kind: 'purgeOne', trashId: item.id, bytes: item.bytes || 0 }) } }, '永久删除'))))
        })
        children.push(createElement('div', { key: 'trash', className: 'kt-rewind-tidy-section' }, trashChildren))

        // 受保护会话
        var protectedIds = Array.isArray(data.state.protectedSessionIds) ? data.state.protectedSessionIds : []
        if (protectedIds.length > 0) {
          var protectedChildren = [createElement('h3', { key: 'h' }, '受保护的对话（' + protectedIds.length + '）')]
          protectedIds.forEach(function (sessionId) {
            protectedChildren.push(createElement('div', { key: sessionId, className: 'kt-rewind-tidy-row' },
              createElement('span', { className: 'kt-rewind-tidy-meta' }, sessionId),
              createElement('button', { type: 'button', className: 'kt-rewind-btn', disabled: busy, onClick: function () { runOp({ op: 'unprotect', sessionId: sessionId }, '已取消保护') } }, '取消保护')))
          })
          children.push(createElement('div', { key: 'protected', className: 'kt-rewind-tidy-section' }, protectedChildren))
        }

        // 审计
        var audit = Array.isArray(data.audit) ? data.audit : []
        var auditChildren = [createElement('h3', { key: 'h' }, '最近操作')]
        if (audit.length === 0) auditChildren.push(createElement('p', { key: 'empty', className: 'kt-rewind-tidy-meta' }, '暂无记录'))
        audit.slice(0, 15).forEach(function (entry, index) {
          var count = isFiniteNumber(entry.count) ? ' ' + entry.count + ' 个' : ''
          var bytes = isFiniteNumber(entry.bytes) && entry.bytes > 0 ? ' ' + formatBytesText(entry.bytes) : ''
          auditChildren.push(createElement('div', { key: String(entry.at) + ':' + index, className: 'kt-rewind-tidy-row' },
            createElement('span', { className: 'kt-rewind-tidy-meta' }, formatTimeText(entry.at) + ' · ' + String(entry.action || '') + (entry.actor ? ' · ' + entry.actor : '') + count + bytes)))
        })
        children.push(createElement('div', { key: 'audit', className: 'kt-rewind-tidy-section' }, auditChildren))

        return createElement(react.Fragment, null,
          createElement('div', { className: 'kt-rewind-tidy', 'data-kt-rewind-tidy': '' }, children),
          createElement(GlobalDialogsHost, { onClose: closeGlobalDialog, onOpenSession: function (id) { runtime.openSession(id) } }))
      }

      // --- 插件本体。 ---
      var name = PACKAGE
      var inject = ['slots', 'remote', 'sessions', 'uiConversation', 'conversation', 'uiWorkspace']

      async function apply(ctx) {
        function openSessionById(id) {
          try {
            if (ctx.uiWorkspace && typeof ctx.uiWorkspace.openSession === 'function') {
              ctx.uiWorkspace.openSession(id)
              return true
            }
          } catch (error) {
            showToast('error', '打开新会话失败：' + formatRemoteError(error))
            return false
          }
          showToast('warn', '已创建新会话，请在侧栏打开')
          return false
        }
        runtime._openSession = openSessionById

        ctx.effect(function () { return installStyles() }, 'kt-rewind: stylesheet')

        // 分隔条 + 压缩交接文档 Definition / keyed 渲染器（不依赖 remote，宿主缺失时仍可展示）。
        ctx.effect(function () {
          var disposeMarker = ctx.uiConversation.events.register(createMarkerDefinition())
          var disposeCompact = ctx.uiConversation.events.register(createCompactDocDefinition())
          return function () {
            try { disposeCompact() } catch { /* noop */ }
            try { disposeMarker() } catch { /* noop */ }
          }
        }, 'kt-rewind: conversation node definitions')
        ctx.slots.inject('conversation.chat.node', function () {
          var disposeMarkerView = ctx.slots.register({
            name: 'conversation.chat.node',
            key: MARKER_KIND,
          }, RewindMarkerNodeView)
          var disposeCompactView = ctx.slots.register({
            name: 'conversation.chat.node',
            key: COMPACT_KIND,
          }, CompactDocNodeView)
          return function () {
            try { disposeCompactView() } catch { /* noop */ }
            try { disposeMarkerView() } catch { /* noop */ }
          }
        })

        // 旧行隐藏宿主：常驻 composer overlay，负责注入 style 与 DOM 自检。
        ctx.slots.inject('conversation.input.overlay', function () {
          return ctx.slots.register({
            name: 'conversation.input.overlay',
            id: 'kt-rewind-visibility',
            order: 40,
            inject: function () { return { openSession: openSessionById } },
          }, VisibilityHost)
        })

        var mounted = false
        try {
          await ctx.remote.$mount({ package: PACKAGE, descriptors: REWIND_INVOCATIONS })
          mounted = true
        } catch (error) {
          console.error('[kt-rewind] remote mount failed:', error)
        }
        if (!mounted) return

        ctx.inject(['remote.ktRewind'], function (scope) {
          function call(method, args) {
            return Promise.resolve().then(function () {
              var remote = scope.remote.ktRewind
              if (!remote || typeof remote[method] !== 'function') throw new Error('remote.ktRewind.' + method + ' 不可用')
              return remote[method].apply(remote, args)
            })
          }
          runtime.call = call
          function makeInject(sessionId, variant) {
            return {
              variant: variant,
              rewindTo: function (seq) { return call('rewindTo', [sessionId, seq]) },
              deleteMessage: function (seq) { return call('deleteMessage', [sessionId, seq]) },
              deleteTurn: function (seq) { return call('deleteTurn', [sessionId, seq]) },
              withdrawMessage: function (seq) { return call('withdrawMessage', [sessionId, seq]) },
              refillDraft: function (text) { return refillDraft(ctx, sessionId, text) },
            }
          }
          scope.slots.inject('conversation.chat.user-actions', function () {
            return scope.slots.register({
              name: 'conversation.chat.user-actions',
              id: 'kt-rewind',
              order: 30,
              inject: function (sessionId) { return makeInject(sessionId, 'user') },
            }, MessageActions)
          })
          scope.slots.inject('conversation.chat.assistant-actions', function () {
            return scope.slots.register({
              name: 'conversation.chat.assistant-actions',
              id: 'kt-rewind',
              order: 30,
              inject: function (sessionId) { return makeInject(sessionId, 'assistant') },
            }, MessageActions)
          })

          // 侧栏会话右键菜单：交接 / 保护 / 立即归档 / 移入回收站。
          scope.slots.inject('sidebar.workspaces.session.menu.item', function () {
            return scope.slots.register({
              name: 'sidebar.workspaces.session.menu.item',
              id: 'kt-rewind-handoff',
              order: 500,
            }, HandoffMenuItem)
          })
          scope.slots.inject('sidebar.workspaces.session.menu.item', function () {
            return scope.slots.register({
              name: 'sidebar.workspaces.session.menu.item',
              id: 'kt-rewind-protect',
              order: 510,
            }, ProtectMenuItem)
          })
          scope.slots.inject('sidebar.workspaces.session.menu.item', function () {
            return scope.slots.register({
              name: 'sidebar.workspaces.session.menu.item',
              id: 'kt-rewind-archive',
              order: 520,
            }, ArchiveMenuItem)
          })
          scope.slots.inject('sidebar.workspaces.session.menu.item', function () {
            return scope.slots.register({
              name: 'sidebar.workspaces.session.menu.item',
              id: 'kt-rewind-trash',
              order: 530,
            }, TrashMenuItem)
          })

          // 设置页「对话整理」标签页（策略 + 待处理预览 + 回收站 + 审计）。
          scope.slots.inject('settings.section', function () {
            return scope.slots.register({
              name: 'settings.section',
              id: 'kt-rewind-tidy',
              order: 30,
              label: function () { return '对话整理' },
            }, TidySettingsSection)
          })
        })
      }

      exports.name = name
      exports.inject = inject
      exports.apply = apply
      return module.exports
    },
  })
})(typeof globalThis !== 'undefined' ? globalThis : this)
